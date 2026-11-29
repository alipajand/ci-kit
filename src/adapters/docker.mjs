/**
 * The `docker` adapter: images built from the repository, by Compose services and Dockerfiles.
 *
 * An image is a Compose service with a local `build` (in the root `compose.yaml`, `compose.yml`,
 * `docker-compose.yaml` or `docker-compose.yml`, merged with its `.override` file as Compose
 * merges them; an override file alone only when there is no first file), named by its service,
 * or a directory an `include` pattern names that holds a `Dockerfile`, named by its directory's
 * name (`.` at the root). Its build context and Dockerfile are read; nothing is built.
 *
 * An image is one component for each directory its build reads, all under the image's name:
 * - its build context: every file there can reach the build, so the whole directory is the image's.
 *   A context at the repository root owns no file, so then the `COPY` and `ADD` sources and the
 *   `RUN --mount=type=bind` sources are read instead: each source directory below the root is a
 *   component (a file's directory, for a file), a wildcard is read up to its first wildcard
 *   segment (one in the first segment matches every top-level directory it can), and a source
 *   that is the context itself (`COPY . .`) is every top-level directory;
 * - the Dockerfile's directory, when the Dockerfile is outside the context;
 * - each local named context (`additional_contexts`).
 * A file directly at the repository root belongs to no component, as for every adapter: the root
 * files a build reads are the image's inputs instead (its Compose files, a Dockerfile and
 * `.dockerignore` at the root, and root files a context at the root copies), and an image that
 * reads only root files is a component at the root, which owns no file.
 *
 * An image depends on the components nested in each directory it reads (whose files would
 * otherwise belong to them alone), on an image another service builds when a `FROM`, a
 * `COPY --from` or a `RUN --mount from` (a bind or a cache mount) names that service's `image`,
 * and on a service a `service:` named context names. A stage, a remote image and a remote context
 * (a URL or a git repository) are no component and add no edge.
 *
 * Unknown, which plans `full`: a Compose file ci-kit can't read (see src/adapters/yaml.mjs), two
 * override files, an `include` or `extends` (which can bring in a build), a merge key or alias in
 * a service or a service that is one, a `dockerfile_inline`, a context, Dockerfile or named
 * context with a variable (`$`) or outside the repository or through a symbolic link, a
 * `service:` context with a variable, an image reference with a variable when a service names the
 * image it builds (it may be that one), a Dockerfile that isn't there or can't be read (a symbolic
 * link, too large), a `# syntax=` frontend other than Docker's own, a heredoc that isn't closed,
 * an instruction or instruction flag ci-kit doesn't know, an `ONBUILD` (which reads a later
 * build's context), a directory the reader can't list, and, with the context at the root, a source
 * with a variable, a quote or a symbolic link.
 */

import { posix } from "node:path";
import {
  ADAPTER_VERSION,
  dedupeEdges,
  dedupeInputs,
  expandSources,
  guarded,
  isPlainDir,
  joinPath,
  linkOnPath,
  operand,
  resolveRel,
  shellQuote,
} from "./patterns.mjs";
import { tryRead } from "./reader.mjs";
import { isOpaque, readYaml } from "./yaml.mjs";

/** The Compose files ci-kit reads, at the repository root. */
export const COMPOSE_FILES = Object.freeze([
  "compose.yaml",
  "compose.yml",
  "docker-compose.yaml",
  "docker-compose.yml",
  "compose.override.yaml",
  "compose.override.yml",
  "docker-compose.override.yaml",
  "docker-compose.override.yml",
]);
const PRIMARY_FILES = COMPOSE_FILES.slice(0, 4);
const OVERRIDE_FILES = COMPOSE_FILES.slice(4);

/** Docker's own Dockerfile frontends, which read only the build's contexts. */
const OFFICIAL_SYNTAX =
  /^(?:docker\.io\/)?docker\/dockerfile(?:-upstream)?(?::[A-Za-z0-9._-]+)?(?:@sha256:[0-9a-f]{64})?$/;
const INSTRUCTIONS = new Set([
  "ADD",
  "ARG",
  "CMD",
  "COPY",
  "ENTRYPOINT",
  "ENV",
  "EXPOSE",
  "FROM",
  "HEALTHCHECK",
  "LABEL",
  "MAINTAINER",
  "RUN",
  "SHELL",
  "STOPSIGNAL",
  "USER",
  "VOLUME",
  "WORKDIR",
]);
const COPY_FLAGS = new Set([
  "from",
  "chown",
  "chmod",
  "link",
  "parents",
  "exclude",
  "keep-git-dir",
  "checksum",
  "unpack",
]);
const RUN_FLAGS = new Set(["mount", "network", "security", "device"]);
const REMOTE = /^(?:[A-Za-z][A-Za-z0-9+.-]*:\/\/|git@|github\.com\/)/;
const SERVICE_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const HEREDOC = /<<(-?)(["']?)([A-Za-z_][A-Za-z0-9_]*)\2/g;

const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const dirOf = (path) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");
const baseOf = (path) => path.slice(path.lastIndexOf("/") + 1);
const within = (dir, path) => dir === "" || path === dir || path.startsWith(`${dir}/`);

/**
 * An image reference without its registry default, tag or digest: `acme/base:1` and
 * `docker.io/acme/base@sha256:...` are both `acme/base`, and `library/x` is `x`.
 */
export function imageKey(ref) {
  let name = ref.toLowerCase().replace(/@.*$/, "");
  const slash = name.lastIndexOf("/");
  const colon = name.lastIndexOf(":");
  if (colon > slash) {
    name = name.slice(0, colon);
  }
  return bare(name);
}

/** Docker Hub's own registry spellings. */
const HUB_HOSTS = ["docker.io", "index.docker.io", "registry-1.docker.io"];

/** A reference without Docker Hub's own registry spellings or `library/`. */
const bare = (ref) =>
  ref.replace(/^(?:docker\.io|index\.docker\.io|registry-1\.docker\.io)\//i, "").replace(/^library\//i, "");

/**
 * The literal parts of a reference with variables, split where each variable stands: `$NAME`, a
 * lone `$`, or `${...}` up to its balanced `}`, so a nested default (`${TAG:-${DEFAULT:-1}}`) is
 * one variable. An unclosed `${` runs to the end.
 */
function literalParts(ref) {
  const parts = [""];
  for (let i = 0; i < ref.length;) {
    if (ref[i] !== "$") {
      parts[parts.length - 1] += ref[i++];
      continue;
    }
    if (ref[i + 1] === "{") {
      let depth = 0;
      let at = i + 1;
      for (; at < ref.length; at++) {
        if (ref[at] === "{") {
          depth++;
        } else if (ref[at] === "}" && --depth === 0) {
          break;
        }
      }
      i = at + 1;
    } else {
      i += 1 + (/^[A-Za-z_][A-Za-z0-9_]*/.exec(ref.slice(i + 1))?.[0].length ?? 0);
    }
    parts.push("");
  }
  return parts;
}

/**
 * A test of image references for the image a service names: by `imageKey`, or, for a name with a
 * variable, by its literal parts, each variable standing for anything. Docker Hub's spellings are
 * one registry there too: a reference is tried bare and under each Hub host, with and without
 * `library/`, each also as `:latest` (a reference without a tag), so a variable registry
 * (`${PREFIX:-index}.docker.io/library/app`) matches `FROM app`, and
 * `docker.io/acme/base:${TAG}` and `${REGISTRY}/acme/base` both match `FROM acme/base:1`.
 */
function imageMatcher(name) {
  if (!name.includes("$")) {
    const key = imageKey(name);
    return (ref) => imageKey(ref) === key;
  }
  const pattern = literalParts(bare(name))
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  const re = new RegExp(`^${pattern}$`, "i");
  return (ref) => {
    const short = bare(ref);
    const paths = [short, `library/${short}`];
    return [...paths, ...HUB_HOSTS.flatMap((host) => paths.map((path) => `${host}/${path}`))].some(
      (candidate) => re.test(candidate) || re.test(`${candidate}:latest`)
    );
  };
}

/** `--name=value` flags at the start of `words`: `{ flags: [[name, value]], rest }`. */
function takeFlags(words) {
  const flags = [];
  let at = 0;
  while (at < words.length && words[at].startsWith("--")) {
    const eq = words[at].indexOf("=");
    flags.push(eq === -1 ? [words[at].slice(2), true] : [words[at].slice(2, eq), words[at].slice(eq + 1)]);
    at++;
  }
  return { flags, rest: words.slice(at) };
}

/** A `RUN --mount` value as its `key=value` fields, or null when it holds a quote. */
function mountFields(spec) {
  if (/["']/.test(spec)) {
    return null;
  }
  const fields = new Map();
  for (const part of spec.split(",")) {
    const eq = part.indexOf("=");
    fields.set((eq === -1 ? part : part.slice(0, eq)).trim().toLowerCase(), eq === -1 ? "" : part.slice(eq + 1).trim());
  }
  return fields;
}

/**
 * A Dockerfile, read statically: `{ unknown: reason }`, or `{ images, sources, varSources }`:
 * the image references (`FROM`, `COPY --from`, `RUN --mount from`) that aren't one of its stages,
 * and the paths it reads from the build context (`COPY` and `ADD` sources without `--from`, and
 * `RUN --mount=type=bind` sources), as written. Remote `ADD` sources and heredocs aren't paths.
 */
export function readDockerfile(text) {
  const lines = text.replace(/^﻿/, "").split(/\r?\n/);
  let escape = "\\";
  let at = 0;
  // Parser directives: `# key=value` lines before anything else.
  const seen = new Set();
  for (; at < lines.length; at++) {
    const directive = lines[at].match(/^#\s*([A-Za-z]+)\s*=\s*(.*?)\s*$/);
    if (!directive) {
      break;
    }
    const key = directive[1].toLowerCase();
    if (seen.has(key)) {
      return { unknown: `the ${key} directive is given twice` };
    }
    seen.add(key);
    if (key === "escape") {
      if (directive[2] !== "\\" && directive[2] !== "`") {
        return { unknown: "an escape directive that isn't \\ or `" };
      }
      escape = directive[2];
    } else if (key === "syntax" && !OFFICIAL_SYNTAX.test(directive[2])) {
      return { unknown: `a # syntax= frontend other than Docker's own (${directive[2]})` };
    }
  }
  const images = [];
  const sources = [];
  const stages = new Set();
  const isStage = (ref) => stages.has(ref.toLowerCase()) || /^\d+$/.test(ref);
  const named = (ref) => {
    if (!isStage(ref) && ref.toLowerCase() !== "scratch") {
      images.push(ref);
    }
  };
  while (at < lines.length) {
    // One instruction: its lines joined across escaped line ends, skipping comment and blank lines
    // inside it.
    if (/^\s*(?:#|$)/.test(lines[at])) {
      at++;
      continue;
    }
    let logical = "";
    for (;;) {
      const line = lines[at++];
      const trimmed = line.replace(/\s+$/, "");
      if (trimmed.endsWith(escape) && at < lines.length) {
        logical += trimmed.slice(0, -1);
        while (at < lines.length && /^\s*(?:#|$)/.test(lines[at])) {
          at++;
        }
        if (at < lines.length) {
          continue;
        }
      } else {
        logical += line;
      }
      break;
    }
    const words = logical.trim().split(/\s+/);
    const keyword = words.shift().toUpperCase();
    if (!INSTRUCTIONS.has(keyword)) {
      return {
        unknown:
          keyword === "ONBUILD"
            ? "an ONBUILD instruction, which reads the context of a later build"
            : `an instruction ci-kit doesn't know (${keyword.slice(0, 40)})`,
      };
    }
    if (["RUN", "COPY", "ADD"].includes(keyword)) {
      // Each heredoc's body follows the instruction, up to its delimiter line.
      for (const [, strip, , word] of logical.matchAll(HEREDOC)) {
        let closed = false;
        while (at < lines.length) {
          const line = lines[at++];
          if ((strip ? line.replace(/^\t+/, "") : line) === word) {
            closed = true;
            break;
          }
        }
        if (!closed) {
          return { unknown: `a heredoc (<<${word}) that isn't closed` };
        }
      }
    }
    if (keyword === "FROM") {
      const { rest } = takeFlags(words);
      if (rest.length === 0) {
        return { unknown: "a FROM without an image" };
      }
      named(rest[0]);
      if (rest.length >= 3 && rest[1].toLowerCase() === "as") {
        stages.add(rest[2].toLowerCase());
      }
    } else if (keyword === "COPY" || keyword === "ADD") {
      const { flags, rest } = takeFlags(words);
      const bad = flags.find(([name]) => !COPY_FLAGS.has(name));
      if (bad) {
        return { unknown: `a ${keyword} flag ci-kit doesn't know (--${bad[0]})` };
      }
      let args = rest;
      const body = logical.trim().slice(logical.trim().indexOf(rest[0] ?? "\0"));
      if (body.startsWith("[")) {
        try {
          args = JSON.parse(body);
        } catch {
          args = null;
        }
        if (!Array.isArray(args) || !args.every((arg) => typeof arg === "string")) {
          return { unknown: `a ${keyword} in JSON form that isn't a list of strings` };
        }
      }
      if (args.length < 2) {
        return { unknown: `a ${keyword} without a source and a destination` };
      }
      const from = flags.find(([name]) => name === "from");
      if (from) {
        named(String(from[1]));
        continue;
      }
      for (const source of args.slice(0, -1)) {
        if (source.startsWith("<<") || (keyword === "ADD" && REMOTE.test(source))) {
          continue;
        }
        sources.push(source);
      }
    } else if (keyword === "RUN") {
      const { flags } = takeFlags(words);
      for (const [name, value] of flags) {
        if (!RUN_FLAGS.has(name)) {
          return { unknown: `a RUN flag ci-kit doesn't know (--${name})` };
        }
        if (name !== "mount") {
          continue;
        }
        const fields = mountFields(String(value));
        if (fields === null) {
          return { unknown: "a RUN --mount with a quote" };
        }
        if (fields.has("from")) {
          // A bind or cache mount from an image or stage reads that, not the context.
          named(fields.get("from"));
        } else if ((fields.get("type") ?? "bind") === "bind") {
          sources.push(fields.get("source") ?? fields.get("src") ?? ".");
        }
      }
    }
  }
  return { images, sources };
}

/**
 * What sources read from a context at the root: `{ dirs, files }`, the directories below the root
 * and the files directly at it, or `{ unknown }`. A source that is the root itself, or a wildcard
 * in its first segment, is read as the top-level directories (and, for a one-segment wildcard,
 * the root files) it can match.
 */
function rootSources(reader, sources) {
  const dirs = new Set();
  const files = new Set();
  let top = null;
  let rootFiles = null;
  const topDirs = () => (top ??= reader.listDirs("").filter((name) => name !== ".git"));
  const topFiles = () => (rootFiles ??= reader.listFiles(""));
  for (const source of sources) {
    if (source.includes("$")) {
      return { unknown: `a source with a variable (${JSON.stringify(source)}) from a context at the root` };
    }
    if (/["']/.test(source)) {
      return { unknown: `a source with a quote (${JSON.stringify(source)})` };
    }
    const clean = posix.normalize(`./${source.replace(/^\/+/, "")}`).replace(/\/+$/, "");
    if (clean === ".." || clean.startsWith("../")) {
      return { unknown: `a source outside the context (${JSON.stringify(source)})` };
    }
    const path = clean === "." ? "" : clean;
    const segments = path === "" ? [] : path.split("/");
    const wild = segments.findIndex((segment) => /[*?[\\]/.test(segment));
    const link = linkOnPath(reader, segments.slice(0, wild === -1 ? segments.length : wild).join("/"));
    if (link !== null) {
      return { unknown: `a source through a symbolic link (${link}) from a context at the root` };
    }
    if (path === "") {
      topDirs().forEach((dir) => dirs.add(dir));
      topFiles().forEach((file) => files.add(file));
    } else if (wild === 0) {
      const segment = segments[0];
      const re = /[[\\]/.test(segment)
        ? /^/
        : new RegExp(
            `^${segment
              .replace(/[.+^$(){}|[\]\\]/g, "\\$&")
              .replace(/\*+/g, "[^/]*")
              .replace(/\?/g, "[^/]")}$`
          );
      topDirs()
        .filter((dir) => re.test(dir))
        .forEach((dir) => dirs.add(dir));
      if (segments.length === 1) {
        topFiles()
          .filter((file) => re.test(file))
          .forEach((file) => files.add(file));
      }
    } else if (wild > 0) {
      dirs.add(segments.slice(0, wild).join("/"));
    } else if (reader.listDirs(dirOf(path)).includes(baseOf(path))) {
      dirs.add(path);
    } else if (dirOf(path) !== "") {
      dirs.add(dirOf(path));
    } else {
      // A file at the root, which no component owns: an input of the image.
      files.add(path);
    }
  }
  return { dirs: [...dirs], files: [...files] };
}

/** The value at `key` of a Compose mapping, or `{ unknown }` when it is opaque. */
const field = (map, key, where) => {
  const value = map[key];
  return isOpaque(value)
    ? { unknown: `${where}.${key} is ${value[Object.getOwnPropertySymbols(value)[0]]}` }
    : { value };
};
/** A mapping, and not an opaque value (an alias or a tag), which reads as one. */
const isMap = (value) => value !== null && typeof value === "object" && !Array.isArray(value) && !isOpaque(value);

/**
 * One root Compose file's services as written: `{ absent }`, `{ unknown }`, or `{ services }`, a
 * Map of service name → `{ build, image }`, where `build` is null (no build) or `{ context,
 * dockerfile, contexts }` as written (`contexts` the named contexts' `[name, value]` pairs) and
 * `image` is the image the service names, or null.
 */
function parseCompose(reader, file) {
  const got = tryRead(reader, file);
  if (got.absent || got.error) {
    return got.absent ? { absent: true } : { unknown: got.error };
  }
  const parsed = readYaml(got.text);
  if (parsed.error) {
    return { unknown: `not YAML ci-kit can read (${parsed.error})` };
  }
  const top = parsed.value ?? Object.create(null);
  if (!isMap(top)) {
    return { unknown: "not a Compose mapping" };
  }
  for (const key of ["include", "<<"]) {
    if (key in top) {
      return { unknown: `a top-level ${key}, which ci-kit doesn't follow` };
    }
  }
  const services = field(top, "services", "");
  if (services.unknown) {
    return services;
  }
  const out = new Map();
  if (services.value === undefined || services.value === null) {
    return { services: out };
  }
  if (!isMap(services.value)) {
    return { unknown: "services isn't a mapping" };
  }
  for (const name of Object.keys(services.value)) {
    const where = `services.${name}`;
    if (!SERVICE_NAME.test(name)) {
      return { unknown: `the service name ${JSON.stringify(name)} isn't one ci-kit reads` };
    }
    const service = field(services.value, name, "services");
    if (service.unknown) {
      return service;
    }
    if (!isMap(service.value)) {
      return { unknown: `${where} isn't a mapping` };
    }
    for (const key of ["extends", "<<"]) {
      if (key in service.value) {
        return { unknown: `${where} has ${key}, which can bring in a build ci-kit doesn't see` };
      }
    }
    const build = field(service.value, "build", where);
    const image = field(service.value, "image", where);
    if (build.unknown || image.unknown) {
      return build.unknown ? build : image;
    }
    const imageName = typeof image.value === "string" && image.value !== "" ? image.value : null;
    if (build.value === undefined || build.value === null) {
      out.set(name, { build: null, image: imageName });
      continue;
    }
    const spec = typeof build.value === "string" ? { context: build.value } : build.value;
    if (!isMap(spec)) {
      return { unknown: `${where}.build isn't a path or a mapping` };
    }
    if ("<<" in spec || "dockerfile_inline" in spec) {
      return { unknown: `${where}.build has ${"<<" in spec ? "a merge key" : "dockerfile_inline"}` };
    }
    const values = {};
    for (const key of ["context", "dockerfile", "additional_contexts"]) {
      const got = field(spec, key, `${where}.build`);
      if (got.unknown) {
        return got;
      }
      values[key] = got.value;
    }
    const extra = values.additional_contexts ?? [];
    let entries;
    if (Array.isArray(extra)) {
      entries = extra.map((item) =>
        typeof item === "string" && item.includes("=")
          ? [item.slice(0, item.indexOf("=")), item.slice(item.indexOf("=") + 1)]
          : null
      );
    } else if (isMap(extra)) {
      entries = Object.entries(extra);
    } else {
      return { unknown: `${where}.build.additional_contexts isn't a list or a mapping` };
    }
    if (entries.some((entry) => entry === null || typeof entry[1] !== "string")) {
      return { unknown: `${where}.build.additional_contexts has an entry ci-kit can't read` };
    }
    out.set(name, {
      build: { context: values.context, dockerfile: values.dockerfile, contexts: entries },
      image: imageName,
    });
  }
  return { services: out };
}

/** A service from a later Compose file merged into the same service from earlier ones, as Compose does. */
function mergeService(base, over) {
  if (base === undefined) {
    return over;
  }
  const build =
    base.build && over.build
      ? {
          context: over.build.context ?? base.build.context,
          dockerfile: over.build.dockerfile ?? base.build.dockerfile,
          contexts: [...new Map([...base.build.contexts, ...over.build.contexts])],
        }
      : (over.build ?? base.build);
  return { build, image: over.image ?? base.image };
}

/**
 * The images one Compose project builds, its files' services merged in order: `{ images }` or
 * `{ unknown }`. An image is `{ name, manifest, files, context, dockerfile, image, contexts,
 * services }`: `manifest` is the project's first file and `files` all of them, `contexts` the
 * local named contexts' directories, and `services` the services `service:` contexts name.
 */
function projectImages(files, parsed) {
  const merged = new Map();
  for (const file of files) {
    for (const [name, service] of parsed.get(file)) {
      merged.set(name, mergeService(merged.get(name), service));
    }
  }
  const images = [];
  for (const [name, service] of merged) {
    const where = `services.${name}`;
    if (service.build === null) {
      continue;
    }
    const context = service.build.context ?? ".";
    if (typeof context !== "string") {
      return { unknown: `${where}.build.context isn't a string` };
    }
    if (REMOTE.test(context)) {
      // Built from a remote repository: no file here is in its context.
      continue;
    }
    const contextDir = localDir(context, "", `${where}.build.context`);
    if (contextDir.unknown) {
      return contextDir;
    }
    const dockerfile = service.build.dockerfile ?? "Dockerfile";
    if (typeof dockerfile !== "string") {
      return { unknown: `${where}.build.dockerfile isn't a string` };
    }
    const dockerfilePath = localDir(dockerfile, contextDir.dir, `${where}.build.dockerfile`);
    if (dockerfilePath.unknown) {
      return dockerfilePath;
    }
    const contexts = [];
    const named = [];
    for (const [key, value] of service.build.contexts) {
      if (value.startsWith("service:")) {
        const target = value.slice("service:".length);
        if (target.includes("$")) {
          return { unknown: `${where}.build.additional_contexts.${key} names a service with a variable` };
        }
        named.push(target);
      } else if (!value.startsWith("docker-image://") && !REMOTE.test(value)) {
        // Compose resolves a named context from the project directory, as it does the context.
        const dir = localDir(value, "", `${where}.build.additional_contexts.${key}`);
        if (dir.unknown) {
          return dir;
        }
        contexts.push(dir.dir);
      }
    }
    images.push({
      name,
      manifest: files[0],
      files,
      context: contextDir.dir,
      dockerfile: dockerfilePath.dir,
      image: service.image,
      contexts,
      services: named,
    });
  }
  return { images };
}

/** A local path from Compose, resolved from `base`: `{ dir }` or `{ unknown }`. */
function localDir(value, base, where) {
  if (value.includes("$")) {
    return { unknown: `${where} has a variable` };
  }
  const dir = resolveRel(base, value);
  if (dir === null) {
    return { unknown: `${where} is outside the repository or not a relative path` };
  }
  return isPlainDir(dir) ? { dir } : { unknown: `${where} isn't a path ci-kit reads` };
}

/** The root Compose files that are there (readable or not), in `COMPOSE_FILES` order. */
const presentCompose = (reader) => COMPOSE_FILES.filter((file) => !tryRead(reader, file).absent);

/**
 * The images the root Compose files build, and what's unknown. Each first file (`compose.yaml`
 * and the like) is a project, merged with the override file when there is one, as `docker
 * compose` reads them; an override file is a project of its own only when no first file is there.
 * Two override files are unknown: Compose reads one of them by default, and the other with `-f`.
 */
function composeImages(reader) {
  const parsed = new Map();
  const unknown = [];
  const present = presentCompose(reader);
  for (const file of present) {
    const got = parseCompose(reader, file);
    if (got.unknown) {
      unknown.push({ dir: "", manifest: file, reason: got.unknown });
    } else {
      parsed.set(file, got.services);
    }
  }
  const primaries = present.filter((file) => PRIMARY_FILES.includes(file));
  const overrides = present.filter((file) => OVERRIDE_FILES.includes(file));
  if (overrides.length > 1) {
    unknown.push({
      dir: "",
      manifest: overrides[1],
      reason: `two Compose override files (${overrides.join(", ")}), of which Compose reads one`,
    });
    return { images: [], unknown };
  }
  const projects =
    primaries.length > 0 ? primaries.map((file) => [file, ...overrides]) : overrides.map((file) => [file]);
  const images = [];
  for (const files of projects) {
    if (!files.every((file) => parsed.has(file))) {
      continue;
    }
    const got = projectImages(files, parsed);
    if (got.unknown) {
      unknown.push({ dir: "", manifest: files[files.length - 1], reason: got.unknown });
    } else {
      images.push(...got.images);
    }
  }
  return { images, unknown };
}

/** The images the root Compose files and the `include` directories build, and what's unknown. */
function readImages(reader, include) {
  const { images, unknown } = composeImages(reader);
  const members = expandSources(reader, [["the config's include", include]]);
  unknown.push(...members.unknown);
  const required = new Set(members.literal);
  for (const dir of [...members.literal, ...members.globbed]) {
    const manifest = joinPath(dir, "Dockerfile");
    if (!isPlainDir(dir)) {
      unknown.push({ dir, manifest, reason: "the directory name isn't one ci-kit reads" });
      continue;
    }
    const got = tryRead(reader, manifest);
    if (got.absent) {
      if (required.has(dir)) {
        unknown.push({ dir, manifest, reason: "no Dockerfile in a directory the config's include names" });
      }
      continue;
    }
    images.push(dockerfileImage(dir === "" ? "." : baseOf(dir), manifest));
  }
  return { images, unknown };
}

/** The image a Dockerfile builds with its own directory as the context. */
const dockerfileImage = (name, manifest) => ({
  name,
  manifest,
  files: [],
  context: dirOf(manifest),
  dockerfile: manifest,
  image: null,
  contexts: [],
  services: [],
});

/** An image's Dockerfile, read: `{ dockerfile }` or `{ unknown }` with where. */
function dockerfileOf(reader, image) {
  const got = tryRead(reader, image.dockerfile);
  if (got.absent) {
    return { unknown: "no Dockerfile where the build points" };
  }
  if (got.error) {
    return { unknown: got.error };
  }
  return { dockerfile: readDockerfile(got.text) };
}

/**
 * What an image reads (see the module comment): `{ dirs, inputs }`, its directories and the files
 * at the repository root it reads (its Compose files, a Dockerfile or `.dockerignore` there, and
 * root files a context at the root copies), or `{ unknown }`.
 */
function imageDirs(reader, image, dockerfile) {
  const dirs = new Set([image.context]);
  const inputs = new Set(image.files);
  const dockerfileDir = dirOf(image.dockerfile);
  if (dockerfileDir === "") {
    inputs.add(image.dockerfile);
    inputs.add(`${image.dockerfile}.dockerignore`);
  } else if (image.context === "" || !within(image.context, image.dockerfile)) {
    dirs.add(dockerfileDir);
  }
  const whole = () => reader.listDirs("").filter((name) => name !== ".git");
  for (const dir of image.contexts) {
    if (dir === "") {
      whole().forEach((item) => dirs.add(item));
      reader.listFiles("").forEach((file) => inputs.add(file));
    } else {
      dirs.add(dir);
    }
  }
  if (image.context === "") {
    inputs.add(".dockerignore");
    const found = rootSources(reader, dockerfile.sources);
    if (found.unknown) {
      return found;
    }
    found.dirs.forEach((dir) => dirs.add(dir));
    found.files.forEach((file) => inputs.add(file));
  }
  // A context at the repository root owns no file: its sources are the image's directories.
  dirs.delete("");
  const bad = [...dirs].find((dir) => !isPlainDir(dir));
  if (bad !== undefined) {
    return { unknown: `${bad} isn't a directory ci-kit reads` };
  }
  // A context through a symbolic link reads files elsewhere, which no component here would own.
  for (const dir of [image.context, ...dirs]) {
    const link = linkOnPath(reader, dir);
    if (link !== null) {
      return { unknown: `${link} is a symbolic link, which ci-kit doesn't follow` };
    }
  }
  return { dirs: [...dirs].sort(compare), inputs: [...inputs].sort(compare) };
}

function detect(reader) {
  const evidence = ["Dockerfile", ...COMPOSE_FILES, ".dockerignore", "docker-bake.hcl"].filter(
    (file) => !tryRead(reader, file).absent
  );
  const detected = evidence.some((file) => file === "Dockerfile" || COMPOSE_FILES.includes(file));
  return { detected, tools: detected ? ["docker"] : [], evidence: detected ? evidence : [] };
}

function components(reader, { include = [] } = {}) {
  const { images, unknown } = readImages(reader, include);
  const found = [];
  for (const image of images) {
    const where = { dir: image.context, manifest: image.dockerfile };
    const read = dockerfileOf(reader, image);
    const parsed = read.dockerfile;
    if (read.unknown || parsed.unknown) {
      unknown.push({ ...where, reason: read.unknown ?? parsed.unknown });
      continue;
    }
    const dirs = imageDirs(reader, image, parsed);
    if (dirs.unknown) {
      unknown.push({ ...where, reason: dirs.unknown });
      continue;
    }
    // An image that reads only root files is a component at the root, which owns no file and
    // carries them as inputs.
    for (const dir of dirs.dirs.length > 0 ? dirs.dirs : dirs.inputs.length > 0 ? [""] : []) {
      found.push({ name: image.name, dir, manifest: image.manifest });
    }
  }
  const seen = new Set();
  const unique = found.filter((item) => {
    const key = `${item.name}\0${item.dir}\0${item.manifest}`;
    return seen.has(key) ? false : (seen.add(key), true);
  });
  return {
    components: unique.sort(
      (a, b) => compare(a.dir, b.dir) || compare(a.name, b.name) || compare(a.manifest, b.manifest)
    ),
    unknown,
  };
}

function dependencies(reader, found) {
  const edges = [];
  const inputs = [];
  const unknown = [];
  // A directory nested in another: the outer image's build reads the inner one's files too.
  for (const outer of found) {
    for (const inner of found) {
      if (outer.dir !== "" && inner.dir !== outer.dir && inner.dir.startsWith(`${outer.dir}/`)) {
        edges.push({ from: outer.dir, to: inner.dir });
      }
    }
  }
  // An image built from another service's image, or with it as a named context.
  const names = new Set(found.map((component) => `${component.name}\0${component.manifest}`));
  const images = [...composeImages(reader).images];
  const seenFiles = new Set();
  for (const component of found) {
    if (!COMPOSE_FILES.includes(component.manifest) && !seenFiles.has(component.manifest)) {
      seenFiles.add(component.manifest);
      images.push(dockerfileImage(component.name, component.manifest));
    }
  }
  const built = images.filter((image) => names.has(`${image.name}\0${image.manifest}`));
  // Each image's component directories: an edge joins them, as the image's home (its context)
  // may be the repository root, where no component is.
  const dirsOf = (image) =>
    found
      .filter((component) => component.name === image.name && component.manifest === image.manifest)
      .map((component) => component.dir);
  // The images services name, each as a test of a reference: an image name with a variable
  // (`${REGISTRY}/acme/base:${TAG}`) matches any reference its literal parts fit.
  const named = [];
  const byService = new Map();
  for (const image of built) {
    if (image.image !== null) {
      named.push({ matches: imageMatcher(image.image), dirs: dirsOf(image) });
    }
    if (COMPOSE_FILES.includes(image.manifest)) {
      byService.set(image.name, [...(byService.get(image.name) ?? []), ...dirsOf(image)]);
    }
  }
  for (const image of built) {
    const parsed = dockerfileOf(reader, image).dockerfile;
    if (!parsed || parsed.unknown) {
      continue;
    }
    const own = dirsOf(image);
    const read = imageDirs(reader, image, parsed);
    for (const path of read.inputs ?? []) {
      own.forEach((dir) => inputs.push({ dir, path }));
    }
    const variable = parsed.images.find((ref) => ref.includes("$"));
    if (variable !== undefined && named.length > 0) {
      unknown.push({
        dir: image.context,
        manifest: image.dockerfile,
        reason: `an image with a variable (${JSON.stringify(variable)}), which may be one another service builds`,
      });
    }
    const targets = [
      ...parsed.images
        .filter((ref) => !ref.includes("$"))
        .flatMap((ref) => named.filter((item) => item.matches(ref)).flatMap((item) => item.dirs)),
      ...image.services.flatMap((service) => byService.get(service) ?? []),
    ];
    for (const from of own) {
      for (const to of targets) {
        if (!own.includes(to)) {
          edges.push({ from, to });
        }
      }
    }
  }
  return { edges: dedupeEdges(edges), inputs: dedupeInputs(inputs), unknown };
}

function commands(reader, found) {
  // `docker compose` reads a first file with its override file, when there is one.
  const overrides = presentCompose(reader).filter((file) => OVERRIDE_FILES.includes(file));
  const filesOf = (manifest) =>
    PRIMARY_FILES.includes(manifest) && overrides.length === 1 ? [manifest, overrides[0]] : [manifest];
  const byDir = new Map();
  for (const component of found) {
    if (!byDir.has(component.dir)) {
      byDir.set(component.dir, []);
    }
    byDir.get(component.dir).push(component);
  }
  const out = new Map();
  for (const [dir, items] of byDir) {
    const lines = [];
    const services = new Map();
    for (const item of items) {
      if (COMPOSE_FILES.includes(item.manifest)) {
        services.set(item.manifest, [...(services.get(item.manifest) ?? []), item.name]);
      } else {
        lines.push(`docker build -f ${shellQuote(item.manifest)} ${shellQuote(operand(dirOf(item.manifest) || "."))}`);
      }
    }
    for (const [file, names] of [...services].sort(([a], [b]) => compare(a, b))) {
      const flags = filesOf(file)
        .map((name) => `-f ${name}`)
        .join(" ");
      lines.push(`docker compose ${flags} build ${[...new Set(names)].sort(compare).map(shellQuote).join(" ")}`);
    }
    out.set(dir, { build: lines.sort(compare).join(" && ") });
  }
  // From entries, so a directory named `__proto__` stays a key of its own.
  return Object.fromEntries([...out].sort(([a], [b]) => compare(a, b)));
}

export const dockerAdapter = Object.freeze({
  id: "docker",
  version: ADAPTER_VERSION,
  capabilities: Object.freeze({
    manifests: ["compose.yaml", "docker-compose.yml", "Dockerfile"],
    tools: ["docker"],
    members: ["Compose services with a local build", "config include"],
    dependencies: [
      "build context",
      "COPY and ADD sources",
      "RUN --mount=type=bind sources",
      "named contexts",
      "FROM and --from images other services build",
    ],
    commands: ["build"],
  }),
  detect,
  components: guarded(components, "Dockerfile"),
  dependencies: guarded(dependencies, "Dockerfile"),
  commands,
});
