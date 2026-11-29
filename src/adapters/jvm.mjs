/**
 * The `jvm` adapter: Java and Kotlin builds, Maven (`pom.xml`) and Gradle (`settings.gradle(.kts)`
 * and `build.gradle(.kts)`), read statically. Neither tool runs.
 *
 * Maven. Components are the root `pom.xml`, its `<modules>` (also those inside `<profiles>`: a
 * profile's modules may be built, so they count), transitively, each module's local `<parent>`, and
 * the config's `include` patterns. A component's name is its `artifactId`. A component depends on
 * another when a `<dependency>`, `<plugin>`, `<extension>` or `<parent>` anywhere in its pom names
 * that `artifactId`. `groupId` and `version` are ignored, which can only add impact.
 *
 * Gradle. Components are the projects the root settings file `include`s, and their parent
 * projects, at their default directory (`:libs:core` is `libs/core`) or at the one a literal
 * `project(":x").projectDir = file("dir")` sets. Every `includeBuild` and `buildSrc` is a component
 * too, and every project depends on it. A project's name is its path (`:libs:core`); an included
 * build's is its directory's name. A project depends on another when its build file holds that
 * project's path in a string (`project(":x")`, `evaluationDependsOn(":x")`), or a relative
 * `project("x")`, names it with a type-safe accessor (`projects.libs.core`), or applies a script
 * from its directory. A project depends on any project above it whose build file configures
 * `subprojects` or `allprojects`. Paths and accessors are matched in the file's text, comments
 * included: a false match only adds impact.
 *
 * What the adapter can't read is unknown: XML that isn't well formed or has a DOCTYPE, an
 * `artifactId`, `<module>` or `relativePath` that isn't a literal, a Gradle file that doesn't
 * tokenize, an `include`, `includeBuild` or `project(...)` whose argument isn't a string literal,
 * `includeFlat`, `buildFileName`, a settings script applied from another file, a `projectDir`
 * other than the literal form, an applied script whose path ci-kit can't resolve, a module or
 * included build with no manifest where it points, both the Groovy and the Kotlin form of one
 * file, and a directory two components claim. Settings plugins that add projects are not seen:
 * their files belong to no component, or to a project above them, and plan accordingly.
 */

import { ADAPTER_VERSION, dedupeEdges, expandSources, isPlainDir, joinPath, resolveRel } from "./patterns.mjs";
import { tryRead } from "./reader.mjs";

const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// ---------------------------------------------------------------------------------------------
// A minimal, strict XML reader for pom.xml.

const ENTITIES = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };
const XML_NAME = /[A-Za-z_][\w.:-]*/y;
const XML_ATTRIBUTE = /\s+[A-Za-z_][\w.:-]*\s*=\s*(?:"[^"<]*"|'[^'<]*')/y;
const XML_TAG_END = /\s*(\/?)>/y;
const MAX_XML_DEPTH = 200;

/** Text with its entity and character references decoded, or null for one XML doesn't define. */
function decodeXml(text) {
  let bad = false;
  const out = text.replace(/&([^;\s&<]*)(;?)/g, (all, body, semi) => {
    if (semi === ";" && Object.hasOwn(ENTITIES, body)) {
      return ENTITIES[body];
    }
    const code = /^#[0-9]{1,7}$/.test(body)
      ? parseInt(body.slice(1), 10)
      : /^#x[0-9A-Fa-f]{1,6}$/.test(body)
        ? parseInt(body.slice(2), 16)
        : NaN;
    if (semi === ";" && code > 0 && code <= 0x10ffff) {
      return String.fromCodePoint(code);
    }
    bad = true;
    return "";
  });
  return bad ? null : out;
}

/**
 * A well-formed XML document as `{ root }`, its root element `{ name, children, text }` (`name`
 * without a namespace prefix, `text` the element's own character data), or `{ error }`. A DOCTYPE
 * (and so any entity it would define), an unknown entity, an unclosed construct or a mismatched
 * tag is an error.
 */
export function readXml(text) {
  const top = { qname: null, children: [], text: "" };
  const stack = [top];
  const fail = (error) => ({ error });
  let at = text.startsWith("﻿") ? 1 : 0;
  while (at < text.length) {
    const lt = text.indexOf("<", at);
    const chunk = text.slice(at, lt === -1 ? text.length : lt);
    if (chunk.trim() !== "") {
      if (stack.length === 1) {
        return fail("text outside the root element");
      }
      const decoded = decodeXml(chunk);
      if (decoded === null) {
        return fail("an entity reference XML doesn't define");
      }
      stack.at(-1).text += decoded;
    }
    if (lt === -1) {
      break;
    }
    const closed = (close, what) => {
      const end = text.indexOf(close, lt + 2);
      return end === -1 ? fail(`${what} that isn't closed`) : { end };
    };
    let next;
    if (text.startsWith("<?", lt)) {
      const got = closed("?>", "a processing instruction");
      next = got.error ? got : got.end + 2;
    } else if (text.startsWith("<!--", lt)) {
      const got = closed("-->", "a comment");
      next = got.error ? got : got.end + 3;
    } else if (text.startsWith("<![CDATA[", lt)) {
      const got = closed("]]>", "a CDATA section");
      if (!got.error && stack.length === 1) {
        return fail("text outside the root element");
      }
      if (!got.error) {
        stack.at(-1).text += text.slice(lt + 9, got.end);
      }
      next = got.error ? got : got.end + 3;
    } else if (text.startsWith("<!", lt)) {
      return fail("a DOCTYPE or another declaration");
    } else if (text.startsWith("</", lt)) {
      XML_NAME.lastIndex = lt + 2;
      const name = XML_NAME.exec(text)?.[0];
      const end = text.indexOf(">", lt);
      if (!name || end === -1 || text.slice(lt + 2 + name.length, end).trim() !== "") {
        return fail("a closing tag ci-kit can't read");
      }
      if (stack.length === 1 || stack.at(-1).qname !== name) {
        return fail(`</${name}> doesn't close the open element`);
      }
      stack.pop();
      next = end + 1;
    } else {
      XML_NAME.lastIndex = lt + 1;
      const name = XML_NAME.exec(text)?.[0];
      if (!name) {
        return fail("a tag ci-kit can't read");
      }
      let i = lt + 1 + name.length;
      for (XML_ATTRIBUTE.lastIndex = i; XML_ATTRIBUTE.test(text); XML_ATTRIBUTE.lastIndex = i) {
        i = XML_ATTRIBUTE.lastIndex;
      }
      XML_TAG_END.lastIndex = i;
      const tail = XML_TAG_END.exec(text);
      if (!tail) {
        return fail(`a <${name}> tag ci-kit can't read`);
      }
      if (stack.length === 1 && top.children.length > 0) {
        return fail("more than one root element");
      }
      if (stack.length > MAX_XML_DEPTH) {
        return fail("elements nested too deep");
      }
      const element = { name: name.slice(name.indexOf(":") + 1), qname: name, children: [], text: "" };
      stack.at(-1).children.push(element);
      if (tail[1] !== "/") {
        stack.push(element);
      }
      next = XML_TAG_END.lastIndex;
    }
    if (typeof next !== "number") {
      return next;
    }
    at = next;
  }
  if (stack.length !== 1) {
    return fail(`the <${stack.at(-1).qname}> element isn't closed`);
  }
  return top.children.length === 1 ? { root: top.children[0] } : fail("no root element");
}

const child = (element, name) => element?.children.find((item) => item.name === name);
const childrenOf = (element, name) => element?.children.filter((item) => item.name === name) ?? [];
function descendants(element, names, out = []) {
  for (const item of element.children) {
    if (names.has(item.name)) {
      out.push(item);
    }
    descendants(item, names, out);
  }
  return out;
}
const textOf = (element) => (element === undefined ? null : element.text.trim());
const ARTIFACT = /^[A-Za-z0-9_.-]+$/;
const REFERENCES = new Set(["dependency", "plugin", "extension", "parent"]);

/**
 * `<dir>/pom.xml` as `{ absent }`, `{ unknown }` or `{ pom }`: its artifactId, its module
 * directories (profiles included), its local parent (`{ dir, required }` or null) and the
 * artifactIds it references.
 */
function readPom(reader, dir) {
  const got = tryRead(reader, joinPath(dir, "pom.xml"));
  if (got.absent) {
    return { absent: true };
  }
  if (got.error) {
    return { unknown: got.error };
  }
  const xml = readXml(got.text);
  if (xml.error) {
    return { unknown: `not XML ci-kit can read: ${xml.error}` };
  }
  const project = xml.root;
  if (project.name !== "project") {
    return { unknown: "the root element isn't <project>" };
  }
  const name = textOf(child(project, "artifactId"));
  if (name === null || !ARTIFACT.test(name)) {
    return { unknown: "the artifactId isn't a literal name" };
  }
  // A module or parent path names a directory, or a pom.xml in one.
  const directory = (from, value) =>
    value === "" || value.includes("${") || (/\.xml$/.test(value) && !/(?:^|\/)pom\.xml$/.test(value))
      ? undefined
      : resolveRel(from, value.replace(/(?:^|\/)pom\.xml$/, "") || ".");
  const modules = [];
  const lists = [
    child(project, "modules"),
    ...childrenOf(child(project, "profiles"), "profile").map((p) => child(p, "modules")),
  ];
  for (const module of lists.flatMap((list) => childrenOf(list, "module"))) {
    const target = directory(dir, textOf(module));
    if (target === undefined || target === null || target === dir) {
      return { unknown: `the module ${JSON.stringify(textOf(module))} isn't a directory ci-kit can read` };
    }
    modules.push(target);
  }
  const uses = new Set();
  for (const reference of descendants(project, REFERENCES)) {
    const artifact = textOf(child(reference, "artifactId"));
    if (artifact !== null && !ARTIFACT.test(artifact)) {
      return { unknown: `a <${reference.name}> artifactId that isn't a literal name` };
    }
    if (artifact !== null) {
      uses.add(artifact);
    }
  }
  let parent = null;
  const declared = child(project, "parent");
  if (declared !== undefined) {
    const relative = child(declared, "relativePath");
    const path = relative === undefined ? ".." : textOf(relative);
    // An empty relativePath means the repository, not a local pom.
    const target = path === "" ? null : directory(dir, path);
    if (target === undefined) {
      return { unknown: `the parent's relativePath ${JSON.stringify(path)} isn't one ci-kit can read` };
    }
    // A parent outside the repository is fetched; Maven falls back to fetching a missing one.
    parent = target === null || target === dir ? null : { dir: target, required: relative !== undefined };
  }
  return { pom: { name, modules, parent, uses } };
}

// ---------------------------------------------------------------------------------------------
// Gradle scripts, Groovy or Kotlin.

/**
 * Gradle code as tokens, comments dropped: `{ s, literal }` for a string (`literal` false when it
 * holds a `$` template), `{ id }` for a name or number, `{ p }` for one punctuation character, or
 * `{ error }` when a string or comment isn't closed.
 */
export function tokenizeGradle(text) {
  const tokens = [];
  let i = 0;
  while (i < text.length) {
    const char = text[i];
    if (/\s/.test(char)) {
      i++;
    } else if (text.startsWith("//", i)) {
      const end = text.indexOf("\n", i);
      i = end === -1 ? text.length : end + 1;
    } else if (text.startsWith("/*", i)) {
      const end = text.indexOf("*/", i + 2);
      if (end === -1) {
        return { error: "a comment that isn't closed" };
      }
      i = end + 2;
    } else if (char === '"' || char === "'") {
      const fence = text.startsWith(char.repeat(3), i) ? char.repeat(3) : char;
      let j = i + fence.length;
      let value = "";
      let literal = true;
      while (!text.startsWith(fence, j)) {
        if (j >= text.length || (fence.length === 1 && text[j] === "\n")) {
          return { error: "a string that isn't closed" };
        }
        if (text[j] === "\\" && fence.length === 1) {
          value += text[j + 1] ?? "";
          j += 2;
          continue;
        }
        if (char === '"' && text[j] === "$") {
          literal = false;
        }
        value += text[j++];
      }
      tokens.push({ s: value, literal });
      i = j + fence.length;
    } else if (/[A-Za-z0-9_$]/.test(char)) {
      let j = i + 1;
      while (j < text.length && /[A-Za-z0-9_$]/.test(text[j])) {
        j++;
      }
      tokens.push({ id: text.slice(i, j) });
      i = j;
    } else {
      tokens.push({ p: char });
      i++;
    }
  }
  return { tokens };
}

const isP = (token, p) => token?.p === p;
const isId = (token, id) => token?.id === id;
const isLiteral = (token) => token?.s !== undefined && token.literal;
/** Whether `tokens[i]` is a bare name, not a member (`x.include`). */
const bare = (tokens, i) => !isP(tokens[i - 1], ".");
const PROJECT_PATH = /^:?[A-Za-z0-9_.-]+(?::[A-Za-z0-9_.-]+)*$/;
const QUOTED_PATH = /["'](:[A-Za-z0-9_.-]+(?::[A-Za-z0-9_.-]+)*)["']/g;
const ACCESSOR = /\bprojects((?:\s*\.\s*[A-Za-z_][A-Za-z0-9_]*)+)/g;
const ROOT_PREFIX = /^\$(?:rootDir|\{(?:project\.|rootProject\.)?rootDir\}|\{rootProject\.projectDir\})\//;
const PROJECT_PREFIX = /^\$(?:projectDir|\{(?:project\.)?projectDir\})\//;

/** How Gradle names a project in a type-safe accessor: `:my-libs:core_io` is `myLibs.coreIo`. */
export const accessorOf = (path) =>
  path
    .replace(/^:/, "")
    .split(":")
    .map((segment) => segment.replace(/[-_]+([A-Za-z0-9])/g, (_, char) => char.toUpperCase()))
    .join(".");

/** A call's string-literal arguments, `(`-wrapped or not, or null when one isn't a literal. */
function literalArgs(tokens, at) {
  let i = at + 1;
  const wrapped = isP(tokens[i], "(");
  i += wrapped ? 1 : 0;
  const args = [];
  for (;;) {
    if (!isLiteral(tokens[i])) {
      return null;
    }
    args.push(tokens[i].s);
    i++;
    if (!isP(tokens[i], ",")) {
      break;
    }
    i++;
  }
  return wrapped && !isP(tokens[i], ")") ? null : args;
}

/** `<dir>/<base>.gradle(.kts)`: `{ absent }`, `{ unknown, path }` or `{ path, text, tokens }`. */
function readGradleFile(reader, dir, base) {
  const present = [];
  for (const path of [`${base}.gradle.kts`, `${base}.gradle`].map((name) => joinPath(dir, name))) {
    const got = tryRead(reader, path);
    if (got.error) {
      return { unknown: got.error, path };
    }
    if (!got.absent) {
      present.push({ path, text: got.text });
    }
  }
  if (present.length === 0) {
    return { absent: true };
  }
  const [{ path, text }] = present;
  if (present.length > 1) {
    return { unknown: `both ${base}.gradle and ${base}.gradle.kts`, path };
  }
  const tokenized = tokenizeGradle(text);
  if (tokenized.error) {
    return { unknown: `not Gradle code ci-kit can read: ${tokenized.error}`, path };
  }
  return { path, text, tokens: tokenized.tokens };
}

/** The root settings file: `{ absent }`, `{ unknown, path }` or `{ path, projects, builds }`. */
function readSettings(reader) {
  const file = readGradleFile(reader, "", "settings");
  if (file.absent || file.unknown) {
    return file;
  }
  const { tokens, path } = file;
  const unknown = (reason) => ({ unknown: reason, path });
  const projects = new Map();
  const builds = [];
  const relocated = new Map();
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (isId(token, "include") && bare(tokens, i)) {
      const args = literalArgs(tokens, i);
      if (args === null || args.some((arg) => !PROJECT_PATH.test(arg))) {
        return unknown("an include whose projects aren't string literals");
      }
      for (const arg of args) {
        const segments = arg.replace(/^:/, "").split(":");
        // `include(":a:b")` also makes `:a` a project.
        for (let n = 1; n <= segments.length; n++) {
          const projectPath = `:${segments.slice(0, n).join(":")}`;
          if (!projects.has(projectPath)) {
            projects.set(projectPath, segments.slice(0, n).join("/"));
          }
        }
      }
    } else if (isId(token, "includeBuild") && bare(tokens, i)) {
      const args = literalArgs(tokens, i);
      const dir = args?.length === 1 ? resolveRel("", args[0]) : null;
      if (dir === null) {
        return unknown("an includeBuild whose directory isn't a string literal in the repository");
      }
      builds.push(dir);
    } else if (isId(token, "includeFlat") || isId(token, "buildFileName")) {
      return unknown(`${token.id}, which ci-kit doesn't read`);
    } else if (isId(token, "from") && applies(tokens, i)) {
      // An applied settings script may include projects ci-kit wouldn't see.
      return unknown("a settings script applied from another file, which ci-kit doesn't read");
    } else if (isId(token, "projectDir")) {
      // project(":x").projectDir = file("dir"), and nothing else.
      const projectPath = tokens[i - 3];
      const target = tokens[i + 4];
      const literal =
        isId(tokens[i - 5], "project") &&
        isP(tokens[i - 4], "(") &&
        isLiteral(projectPath) &&
        PROJECT_PATH.test(projectPath.s) &&
        isP(tokens[i - 2], ")") &&
        isP(tokens[i - 1], ".") &&
        isP(tokens[i + 1], "=") &&
        isId(tokens[i + 2], "file") &&
        isP(tokens[i + 3], "(") &&
        isLiteral(target) &&
        isP(tokens[i + 5], ")");
      const dir = literal ? resolveRel("", target.s) : null;
      if (dir === null) {
        return unknown('a projectDir that isn\'t project(":x").projectDir = file("dir")');
      }
      relocated.set(`:${projectPath.s.replace(/^:/, "")}`, dir);
    }
  }
  for (const [projectPath, dir] of relocated) {
    projects.set(projectPath, dir);
  }
  return { path, projects, builds };
}

/** Whether `from` at `tokens[i]` is `apply from: ...` or `apply(from = ...)`. */
const applies = (tokens, i) =>
  (isP(tokens[i + 1], ":") || isP(tokens[i + 1], "=")) &&
  (isId(tokens[i - 1], "apply") || (isP(tokens[i - 1], "(") && isId(tokens[i - 2], "apply")));

/**
 * The repository path of the script an `apply from` names at `tokens[i]`: a literal (relative to
 * the project), `$rootDir/...`, `$projectDir/...`, `file("...")` or `rootProject.file("...")`.
 * Null for anything else, a URL included.
 */
function scriptPath(tokens, i, dir) {
  let base = dir;
  if (isId(tokens[i], "rootProject") && isP(tokens[i + 1], ".") && isId(tokens[i + 2], "file")) {
    base = "";
    i += 2;
  }
  let token = tokens[i];
  if (isId(token, "file") && isP(tokens[i + 1], "(") && isP(tokens[i + 3], ")")) {
    token = tokens[i + 2];
  }
  if (token?.s === undefined) {
    return null;
  }
  let value = token.s;
  if (!token.literal) {
    if (ROOT_PREFIX.test(value)) {
      [value, base] = [value.replace(ROOT_PREFIX, ""), ""];
    } else {
      value = value.replace(PROJECT_PREFIX, "");
    }
    if (value.includes("$")) {
      return null;
    }
  }
  return /^[a-z][a-z0-9+.-]*:/i.test(value) ? null : resolveRel(base, value);
}

/**
 * What a project's build file references: `{ absent }`, `{ unknown, path }` or
 * `{ path, paths, accessors, scripts, configuresBelow }`.
 */
function readBuild(reader, dir, projectPath) {
  const file = readGradleFile(reader, dir, "build");
  if (file.absent || file.unknown) {
    return file;
  }
  const { tokens, text, path } = file;
  const unknown = (reason) => ({ unknown: reason, path });
  const paths = new Set([...text.matchAll(QUOTED_PATH)].map((match) => match[1]));
  const accessors = new Set([...text.matchAll(ACCESSOR)].map((match) => match[1].replace(/\s/g, "").slice(1)));
  const scripts = [];
  let configuresBelow = false;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (isId(token, "project") && isP(tokens[i + 1], "(") && bare(tokens, i)) {
      // project(":x"), project("x"), project(path: ":x") or project(path = ":x"); project() is this one.
      const named = isId(tokens[i + 2], "path") && (isP(tokens[i + 3], ":") || isP(tokens[i + 3], "="));
      const arg = tokens[named ? i + 4 : i + 2];
      if (isP(arg, ")")) {
        continue;
      }
      if (!isLiteral(arg) || !PROJECT_PATH.test(arg.s)) {
        return unknown("a project(...) whose path isn't a string literal");
      }
      paths.add(arg.s.startsWith(":") ? arg.s : `${projectPath}:${arg.s}`);
    } else if (isId(token, "from") && applies(tokens, i)) {
      const script = scriptPath(tokens, i + 2, dir);
      if (script === null) {
        return unknown("an applied script whose path ci-kit can't resolve");
      }
      scripts.push(script);
    } else if ((isId(token, "subprojects") || isId(token, "allprojects")) && bare(tokens, i)) {
      configuresBelow = true;
    }
  }
  return { path, paths, accessors, scripts, configuresBelow };
}

// ---------------------------------------------------------------------------------------------
// The adapter.

const MAVEN = "maven";
const GRADLE = "gradle";
const BUILD = "build";

/** A component's kind, from its public shape: a pom, a project path, or an included build. */
const kindOf = (component) =>
  component.manifest === joinPath(component.dir, "pom.xml") ? MAVEN : component.name.startsWith(":") ? GRADLE : BUILD;

function detect(reader) {
  const files = ["pom.xml", "settings.gradle.kts", "settings.gradle", "build.gradle.kts", "build.gradle"];
  const evidence = files.filter((file) => !tryRead(reader, file).absent);
  const tools = [];
  if (evidence.some((file) => file.includes("gradle"))) {
    tools.push("gradle");
  }
  if (evidence.includes("pom.xml")) {
    tools.push("maven");
  }
  return { detected: evidence.length > 0, tools, evidence };
}

function components(reader, { include = [] } = {}) {
  const unknown = [];
  // dir → component, or null once two components claim it.
  const found = new Map();
  const claim = (component) => {
    if (!found.has(component.dir)) {
      found.set(component.dir, component);
      return;
    }
    const other = found.get(component.dir);
    const by = other === null ? "another component" : `${other.manifest} (${other.name})`;
    unknown.push({ dir: component.dir, manifest: component.manifest, reason: `${by} claims the same directory` });
    found.set(component.dir, null);
  };

  // Maven, breadth first from the root pom and the config's include.
  const members = expandSources(reader, [["the config's include", include]]);
  unknown.push(...members.unknown);
  const queue = [];
  const queued = new Set();
  const required = new Set();
  const absent = [];
  const enqueue = (dir, isRequired) => {
    if (isRequired) {
      required.add(dir);
    }
    if (!queued.has(dir)) {
      queued.add(dir);
      queue.push(dir);
    }
  };
  enqueue("", false);
  members.literal.forEach((dir) => enqueue(dir, true));
  members.globbed.forEach((dir) => enqueue(dir, false));
  for (let at = 0; at < queue.length; at++) {
    const dir = queue[at];
    const manifest = joinPath(dir, "pom.xml");
    if (!isPlainDir(dir)) {
      unknown.push({ dir, manifest, reason: "the directory name isn't one ci-kit reads" });
      continue;
    }
    const got = readPom(reader, dir);
    if (got.absent) {
      absent.push(dir);
    } else if (got.unknown) {
      unknown.push({ dir, manifest, reason: got.unknown });
    } else {
      claim({ name: got.pom.name, dir, manifest });
      got.pom.modules.forEach((module) => enqueue(module, true));
      if (got.pom.parent !== null) {
        enqueue(got.pom.parent.dir, got.pom.parent.required);
      }
    }
  }

  // Gradle: the root settings file's builds and projects.
  const settings = readSettings(reader);
  const gradleDirs = new Set();
  if (settings.unknown) {
    unknown.push({ dir: "", manifest: settings.path, reason: settings.unknown });
  } else if (!settings.absent) {
    const builds = [...settings.builds];
    if (reader.listDirs("").includes("buildSrc") && !builds.includes("buildSrc")) {
      builds.push("buildSrc");
    }
    for (const dir of builds) {
      const fallback = joinPath(dir, "settings.gradle.kts");
      if (dir === "" || !isPlainDir(dir)) {
        unknown.push({ dir, manifest: fallback, reason: "an included build ci-kit can't place" });
        continue;
      }
      gradleDirs.add(dir);
      const files = [readGradleFile(reader, dir, "settings"), readGradleFile(reader, dir, "build")];
      const broken = files.find((file) => file.unknown);
      const present = files.find((file) => !file.absent);
      if (broken !== undefined) {
        unknown.push({ dir, manifest: broken.path, reason: broken.unknown });
      } else if (present !== undefined || dir === "buildSrc") {
        // buildSrc is a build by its name alone; an includeBuild needs a build file.
        claim({
          name: dir.slice(dir.lastIndexOf("/") + 1),
          dir,
          manifest: present?.path ?? joinPath(dir, "build.gradle.kts"),
        });
      } else {
        unknown.push({ dir, manifest: fallback, reason: "no Gradle build where an includeBuild points" });
      }
    }
    for (const [projectPath, dir] of settings.projects) {
      const fallback = joinPath(dir, "build.gradle.kts");
      if (dir === "" || !isPlainDir(dir)) {
        unknown.push({ dir, manifest: fallback, reason: `a directory ci-kit can't place for ${projectPath}` });
        continue;
      }
      gradleDirs.add(dir);
      const build = readBuild(reader, dir, projectPath);
      if (build.unknown) {
        unknown.push({ dir, manifest: build.path, reason: build.unknown });
      } else {
        // A project needs no build file: Gradle builds it with the conventions.
        claim({ name: projectPath, dir, manifest: build.path ?? fallback });
      }
    }
  }

  for (const dir of absent.filter((item) => required.has(item) && !gradleDirs.has(item))) {
    unknown.push({
      dir,
      manifest: joinPath(dir, "pom.xml"),
      reason: "no pom.xml or Gradle project where a module, parent or the config's include points",
    });
  }
  const list = [...found.values()].filter((component) => component !== null).sort((a, b) => compare(a.dir, b.dir));
  return { components: list, unknown };
}

function dependencies(reader, found) {
  const byArtifact = new Map();
  const byPath = new Map();
  const byAccessor = new Map();
  const builds = [];
  const projects = [];
  for (const component of found) {
    const kind = kindOf(component);
    if (kind === MAVEN) {
      byArtifact.set(component.name, [...(byArtifact.get(component.name) ?? []), component.dir]);
    } else if (kind === GRADLE) {
      byPath.set(component.name, component.dir);
      byAccessor.set(accessorOf(component.name), component.dir);
      const build = readBuild(reader, component.dir, component.name);
      projects.push({ component, build: build.absent ? null : build });
    } else {
      builds.push(component.dir);
    }
  }
  // A script belongs to the component with the longest directory that holds it.
  const ownerOf = (path) => {
    let best;
    for (const { dir } of found) {
      if (
        (dir === "" || path === dir || path.startsWith(`${dir}/`)) &&
        (best === undefined || dir.length > best.length)
      ) {
        best = dir;
      }
    }
    return best;
  };
  const edges = [];
  const link = (from, to) => {
    if (to !== undefined && to !== from) {
      edges.push({ from, to });
    }
  };
  for (const component of found.filter((item) => kindOf(item) === MAVEN)) {
    for (const artifact of readPom(reader, component.dir).pom.uses) {
      (byArtifact.get(artifact) ?? []).forEach((to) => link(component.dir, to));
    }
  }
  for (const { component, build } of projects) {
    const from = component.dir;
    builds.forEach((to) => link(from, to));
    for (const other of projects) {
      if (other.build?.configuresBelow && component.name.startsWith(`${other.component.name}:`)) {
        link(from, other.component.dir);
      }
    }
    if (build === null) {
      continue;
    }
    build.paths.forEach((path) => link(from, byPath.get(path)));
    for (const chain of build.accessors) {
      // `projects.libs.core.dependencyProject` names `libs.core`: the longest known prefix.
      const parts = chain.split(".");
      for (let n = parts.length; n > 0; n--) {
        const to = byAccessor.get(parts.slice(0, n).join("."));
        if (to !== undefined) {
          link(from, to);
          break;
        }
      }
    }
    build.scripts.forEach((script) => link(from, ownerOf(script)));
  }
  return { edges: dedupeEdges(edges), unknown: [] };
}

function commands(reader, found) {
  const gradle = tryRead(reader, "gradlew").absent ? "gradle" : "./gradlew";
  const mvn = tryRead(reader, "mvnw").absent ? "mvn" : "./mvnw";
  const out = {};
  for (const component of found) {
    const kind = kindOf(component);
    if (kind === MAVEN) {
      const select = component.dir === "" ? "" : ` -pl ${component.dir} -am`;
      out[component.dir] = { build: `${mvn}${select} verify`, test: `${mvn}${select} test` };
    } else if (kind === GRADLE) {
      out[component.dir] = {
        build: `${gradle} ${component.name}:build`,
        lint: `${gradle} ${component.name}:check`,
        test: `${gradle} ${component.name}:test`,
      };
    } else {
      out[component.dir] = { build: `${gradle} -p ${component.dir} build` };
    }
  }
  return out;
}

export const jvmAdapter = Object.freeze({
  id: "jvm",
  version: ADAPTER_VERSION,
  capabilities: Object.freeze({
    manifests: ["pom.xml", "settings.gradle(.kts)", "build.gradle(.kts)"],
    tools: ["maven", "gradle"],
    members: [
      "Maven modules, also in profiles, and local parents",
      "Gradle include, includeBuild and buildSrc",
      "config include",
    ],
    dependencies: [
      "Maven dependency, plugin, extension and parent artifactIds",
      "Gradle project paths and type-safe accessors",
      "applied scripts",
      "subprojects and allprojects",
    ],
    commands: ["build", "lint", "test"],
  }),
  detect,
  components,
  dependencies,
  commands,
});
