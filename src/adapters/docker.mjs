/**
 * The `docker` adapter: images built from the repository, by Compose services and Dockerfiles.
 *
 * An image is a Compose service with a local `build` (in the root `compose.yaml`, `compose.yml`,
 * `docker-compose.yaml` or `docker-compose.yml`, or their `.override` files), named by its
 * service, or a directory an `include` pattern names that holds a `Dockerfile`, named by its
 * directory's name (`.` at the root). Its build context and Dockerfile are read; nothing is built.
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
 * A file directly at the repository root belongs to no component, as for every adapter.
 *
 * An image depends on the components nested in each directory it reads (whose files would
 * otherwise belong to them alone), on an image another service builds when a `FROM`, a
 * `COPY --from` or a `RUN --mount from` names that service's `image`, and on a service a
 * `service:` named context names. A stage, a remote image and a remote context (a URL or a git
 * repository) are no component and add no edge.
 *
 * Unknown, which plans `full`: a Compose file ci-kit can't read (see src/adapters/yaml.mjs), an
 * `include` or `extends` (which can bring in a build), a merge key or alias in a service, a
 * `dockerfile_inline`, a context, Dockerfile or named context with a variable (`$`) or outside
 * the repository or through a symbolic link, an image reference with a variable when a service
 * names the image it builds (it may be that one), a Dockerfile that isn't there or can't be read
 * (a symbolic link, too large), a `# syntax=` frontend other than Docker's own, a heredoc that
 * isn't closed, an instruction or instruction flag ci-kit doesn't know, an `ONBUILD` (which reads
 * a later build's context), and, with the context at the root, a source with a variable, a quote
 * or a symbolic link.
 */

import { posix } from "node:path";
import {
  ADAPTER_VERSION,
  dedupeEdges,
  expandSources,
  isPlainDir,
  joinPath,
  linkOnPath,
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
  return name.replace(/^(?:docker\.io|index\.docker\.io|registry-1\.docker\.io)\//, "").replace(/^library\//, "");
}

/**
 * A test of image references for the image a service names: by `imageKey`, or, for a name with a
 * variable, by its literal parts, each variable standing for anything (a reference without a tag
 * is tried as `:latest`).
 */
function imageMatcher(name) {
  if (!name.includes("$")) {
    const key = imageKey(name);
    return (ref) => imageKey(ref) === key;
  }
  const pattern = name
    .split(/\$(?:\{[^}]*\}?|[A-Za-z_][A-Za-z0-9_]*|)/)
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  const re = new RegExp(`^${pattern}$`, "i");
  return (ref) => re.test(ref) || re.test(`${ref}:latest`);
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
        if ((fields.get("type") ?? "bind") !== "bind") {
          continue;
        }
        if (fields.has("from")) {
          named(fields.get("from"));
        } else {
          sources.push(fields.get("source") ?? fields.get("src") ?? ".");
        }
      }
    }
  }
  return { images, sources };
}

/**
 * The directories below the root that sources read from a context at the root, or
 * `{ unknown }`. A source that is the root itself, or a wildcard in its first segment, is read as
 * the top-level directories it can match.
 */
function rootSources(reader, sources) {
  const dirs = new Set();
  let top = null;
  const topDirs = () => (top ??= reader.listDirs("").filter((name) => name !== ".git"));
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
    } else if (wild > 0) {
      dirs.add(segments.slice(0, wild).join("/"));
    } else if (reader.listDirs(dirOf(path)).includes(baseOf(path))) {
      dirs.add(path);
    } else if (dirOf(path) !== "") {
      dirs.add(dirOf(path));
    }
  }
  return { dirs: [...dirs] };
}

/** The value at `key` of a Compose mapping, or `{ unknown }` when it is opaque. */
const field = (map, key, where) => {
  const value = map[key];
  return isOpaque(value)
    ? { unknown: `${where}.${key} is ${value[Object.getOwnPropertySymbols(value)[0]]}` }
    : { value };
};
const isMap = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * The images a root Compose file builds: `{ absent }`, `{ unknown }`, or `{ images: [{ name,
 * manifest, context, dockerfile, image, contexts, services }] }`, where `contexts` are the local
 * named contexts' directories and `services` the services `service:` contexts name.
 */
function readCompose(reader, file) {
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
  if (services.value === undefined || services.value === null) {
    return { images: [] };
  }
  if (!isMap(services.value)) {
    return { unknown: "services isn't a mapping" };
  }
  const images = [];
  for (const [name, service] of Object.entries(services.value)) {
    const where = `services.${name}`;
    if (!SERVICE_NAME.test(name)) {
      return { unknown: `the service name ${JSON.stringify(name)} isn't one ci-kit reads` };
    }
    if (!isMap(service)) {
      return { unknown: `${where} isn't a mapping` };
    }
    for (const key of ["extends", "<<"]) {
      if (key in service) {
        return { unknown: `${where} has ${key}, which can bring in a build ci-kit doesn't see` };
      }
    }
    const build = field(service, "build", where);
    const image = field(service, "image", where);
    if (build.unknown || image.unknown) {
      return build.unknown ? build : image;
    }
    const imageName = typeof image.value === "string" && image.value !== "" ? image.value : null;
    if (build.value === undefined || build.value === null) {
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
    const context = values.context ?? ".";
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
    const dockerfile = values.dockerfile ?? "Dockerfile";
    if (typeof dockerfile !== "string") {
      return { unknown: `${where}.build.dockerfile isn't a string` };
    }
    const dockerfilePath = localDir(dockerfile, contextDir.dir, `${where}.build.dockerfile`);
    if (dockerfilePath.unknown) {
      return dockerfilePath;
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
    const contexts = [];
    const named = [];
    for (const entry of entries) {
      if (entry === null || typeof entry[1] !== "string" || isOpaque(entry[1])) {
        return { unknown: `${where}.build.additional_contexts has an entry ci-kit can't read` };
      }
      const value = entry[1];
      if (value.startsWith("service:")) {
        named.push(value.slice("service:".length));
      } else if (!value.startsWith("docker-image://") && !REMOTE.test(value)) {
        // Compose resolves a named context from the project directory, as it does the context.
        const dir = localDir(value, "", `${where}.build.additional_contexts.${entry[0]}`);
        if (dir.unknown) {
          return dir;
        }
        contexts.push(dir.dir);
      }
    }
    images.push({
      name,
      manifest: file,
      context: contextDir.dir,
      dockerfile: dockerfilePath.dir,
      image: imageName,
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

/** The images the root Compose files and the `include` directories build, and what's unknown. */
function readImages(reader, include) {
  const images = [];
  const unknown = [];
  for (const file of COMPOSE_FILES) {
    const got = readCompose(reader, file);
    if (got.unknown) {
      unknown.push({ dir: "", manifest: file, reason: got.unknown });
    } else if (got.images) {
      images.push(...got.images);
    }
  }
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
    images.push({
      name: dir === "" ? "." : baseOf(dir),
      manifest,
      context: dir,
      dockerfile: manifest,
      image: null,
      contexts: [],
      services: [],
    });
  }
  return { images, unknown };
}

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

/** The directories an image reads (see the module comment), or `{ unknown }`. */
function imageDirs(reader, image, dockerfile) {
  const dirs = new Set([image.context]);
  const dockerfileDir = dirOf(image.dockerfile);
  if (image.context === "" || !within(image.context, image.dockerfile)) {
    if (dockerfileDir !== "") {
      dirs.add(dockerfileDir);
    }
  }
  const whole = () => reader.listDirs("").filter((name) => name !== ".git");
  for (const dir of image.contexts) {
    (dir === "" ? whole() : [dir]).forEach((item) => dirs.add(item));
  }
  if (image.context === "") {
    const found = rootSources(reader, dockerfile.sources);
    if (found.unknown) {
      return found;
    }
    found.dirs.forEach((dir) => dirs.add(dir));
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
  return { dirs: [...dirs].sort(compare) };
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
    for (const dir of dirs.dirs) {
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
  const images = [];
  for (const file of COMPOSE_FILES) {
    images.push(...(readCompose(reader, file).images ?? []));
  }
  for (const component of found) {
    if (!COMPOSE_FILES.includes(component.manifest)) {
      images.push({
        name: component.name,
        manifest: component.manifest,
        context: dirOf(component.manifest),
        dockerfile: component.manifest,
        image: null,
        contexts: [],
        services: [],
      });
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
    const own = dirsOf(image);
    for (const from of own) {
      for (const to of targets) {
        if (!own.includes(to)) {
          edges.push({ from, to });
        }
      }
    }
  }
  return { edges: dedupeEdges(edges), unknown };
}

function commands(reader, found) {
  const byDir = new Map();
  for (const component of found) {
    if (!byDir.has(component.dir)) {
      byDir.set(component.dir, []);
    }
    byDir.get(component.dir).push(component);
  }
  const out = {};
  for (const [dir, items] of byDir) {
    const lines = [];
    const services = new Map();
    for (const item of items) {
      if (COMPOSE_FILES.includes(item.manifest)) {
        services.set(item.manifest, [...(services.get(item.manifest) ?? []), item.name]);
      } else {
        const context = dirOf(item.manifest) || ".";
        lines.push(`docker build -f ${shellQuote(item.manifest)} ${shellQuote(context)}`);
      }
    }
    for (const [file, names] of [...services].sort(([a], [b]) => compare(a, b))) {
      lines.push(`docker compose -f ${file} build ${[...new Set(names)].sort(compare).map(shellQuote).join(" ")}`);
    }
    out[dir] = { build: lines.sort(compare).join(" && ") };
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => compare(a, b)));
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
  components,
  dependencies,
  commands,
});
