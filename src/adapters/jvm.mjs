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
 * from its directory; an applied script is read as part of the build that applies it. A project
 * depends on any project above it whose build file configures `subprojects` or `allprojects`, on
 * a project whose build holds a `project(":it") { }` block, and on everything the root build file
 * names (the root build can configure any project). Paths and accessors are matched in the file's
 * text, comments included: a false match only adds impact.
 *
 * What the adapter can't read is unknown: XML that isn't well formed or has a DOCTYPE, an
 * `artifactId`, `<module>` or `relativePath` that isn't a literal, a Gradle file that doesn't
 * tokenize, an `include`, `includeBuild` or `project(...)` whose argument isn't a string literal,
 * `includeFlat`, `buildFileName`, a settings script applied from another file, a `projectDir`
 * other than the literal form, an applied script whose path ci-kit can't resolve or that isn't
 * there, an `apply` whose argument is a map or whose `from` isn't first, a `configure` block or
 * another project's `allprojects` in a project's build, a module or
 * included build with no manifest where it points, both the Groovy and the Kotlin form of one
 * file, and a directory two components claim. Settings plugins that add projects are not seen:
 * their files belong to no component (and plan full) or to a project above them. A `project(...)`
 * or accessor that names a project the settings don't include is unknown (an accessor may end in
 * one member of the dependency, such as `.path`), so a dependency on such a project can't drop its
 * dependents.
 */

import { ADAPTER_VERSION, dedupeEdges, expandSources, isPlainDir, joinPath, resolveRel } from "./patterns.mjs";
import { tryRead } from "./reader.mjs";

const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// ---------------------------------------------------------------------------------------------
// A minimal, strict XML reader for pom.xml.

const ENTITIES = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };
const XML_NAME = /[A-Za-z_][\w.:-]*/y;
const XML_ATTRIBUTE = /\s+([A-Za-z_][\w.:-]*)\s*=\s*(?:"([^"<]*)"|'([^'<]*)')/y;
const XML_TAG_END = /\s*(\/?)>/y;
const MAX_XML_DEPTH = 200;

/** Whether a character reference names a character XML allows (the Char production). */
const isXmlChar = (code) =>
  code === 0x9 ||
  code === 0xa ||
  code === 0xd ||
  (code >= 0x20 && code <= 0xd7ff) ||
  (code >= 0xe000 && code <= 0xfffd) ||
  (code >= 0x10000 && code <= 0x10ffff);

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
    if (semi === ";" && isXmlChar(code)) {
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
      const attributes = new Set();
      for (XML_ATTRIBUTE.lastIndex = i; ; XML_ATTRIBUTE.lastIndex = i) {
        const attribute = XML_ATTRIBUTE.exec(text);
        if (attribute === null) {
          break;
        }
        // XML allows an attribute once per tag.
        if (attributes.has(attribute[1])) {
          return fail(`a <${name}> tag with an attribute twice`);
        }
        attributes.add(attribute[1]);
        // The value isn't kept, but it must be well formed too.
        if (decodeXml(attribute[2] ?? attribute[3]) === null) {
          return fail("an entity reference XML doesn't define");
        }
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
 * directories (profiles included), the profiles that list each module only a profile lists
 * (`profiles`, dir → ids), every profile id it declares (`profileIds`), its local parent
 * (`{ dir, required }` or null) and the artifactIds it references.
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
  const profiles = new Map();
  // The default modules first (id null), then each profile's: a profile's id is how a command
  // activates it, so one that lists modules needs a literal id.
  const lists = [
    { profile: false, id: null, list: child(project, "modules") },
    ...childrenOf(child(project, "profiles"), "profile").map((p) => ({
      profile: true,
      // Maven names a profile without an id "default".
      id: textOf(child(p, "id")) ?? "default",
      list: child(p, "modules"),
    })),
  ];
  for (const { profile, id, list } of lists) {
    const listed = childrenOf(list, "module");
    if (listed.length > 0 && profile && !ARTIFACT.test(id)) {
      return { unknown: "a profile with modules whose id isn't a literal name" };
    }
    for (const module of listed) {
      const target = directory(dir, textOf(module));
      if (target === undefined || target === null || target === dir) {
        return { unknown: `the module ${JSON.stringify(textOf(module))} isn't a directory ci-kit can read` };
      }
      // A default module needs no profile; one only profiles list needs one of them.
      if (profile && (!modules.includes(target) || profiles.has(target))) {
        profiles.set(target, [...(profiles.get(target) ?? []), id]);
      }
      modules.push(target);
    }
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
  const profileIds = [...new Set(lists.filter((item) => item.profile).map((item) => item.id))];
  return { pom: { name, modules, profiles, profileIds, parent, uses } };
}

// ---------------------------------------------------------------------------------------------
// Gradle scripts, Groovy or Kotlin.

/**
 * Gradle code as tokens, comments dropped: `{ s, literal }` for a string (`literal` false when it
 * holds a `$` template, an escape other than the simple ones and `\uXXXX`, or any backslash in a
 * triple-quoted string, which Groovy and Kotlin read differently), `{ id }` for a name or number,
 * `{ p }` for one punctuation character, or `{ error }` when a string or comment isn't closed. A
 * token that starts a line (after a line break, a line comment or a comment holding one) also has
 * `nl: true`.
 */
const ESCAPES = { t: "\t", b: "\b", n: "\n", r: "\r", "'": "'", '"': '"', "\\": "\\", $: "$" };

export function tokenizeGradle(text) {
  const tokens = [];
  let line = false;
  const push = (token) => {
    tokens.push(line ? { ...token, nl: true } : token);
    line = false;
  };
  let i = 0;
  while (i < text.length) {
    const char = text[i];
    if (/\s/.test(char)) {
      line ||= char === "\n";
      i++;
    } else if (text.startsWith("//", i)) {
      const end = text.indexOf("\n", i);
      line = true;
      i = end === -1 ? text.length : end + 1;
    } else if (text.startsWith("/*", i)) {
      const end = text.indexOf("*/", i + 2);
      if (end === -1) {
        return { error: "a comment that isn't closed" };
      }
      line ||= text.slice(i, end).includes("\n");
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
          const next = text[j + 1] ?? "";
          const unicode = /^u[0-9A-Fa-f]{4}/.exec(text.slice(j + 1, j + 6));
          if (unicode !== null) {
            value += String.fromCharCode(parseInt(unicode[0].slice(1), 16));
            j += 6;
            continue;
          }
          if (Object.hasOwn(ESCAPES, next)) {
            value += ESCAPES[next];
          } else {
            // Not an escape both languages read the same way: keep the text, but not as a literal.
            literal = false;
            value += `\\${next}`;
          }
          j += 2;
          continue;
        }
        if (text[j] === "\\") {
          literal = false;
        }
        if (char === '"' && text[j] === "$") {
          literal = false;
        }
        value += text[j++];
      }
      push({ s: value, literal });
      i = j + fence.length;
    } else if (/[A-Za-z0-9_$]/.test(char)) {
      let j = i + 1;
      while (j < text.length && /[A-Za-z0-9_$]/.test(text[j])) {
        j++;
      }
      push({ id: text.slice(i, j) });
      i = j;
    } else {
      push({ p: char });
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
/** What may follow a type-safe project accessor: a member of the dependency it returns. */
const DEPENDENCY_MEMBERS = new Set(["dependencyProject", "path", "name", "group", "version"]);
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
    // Kotlin allows a trailing comma: `include(":app",)`.
    if (wrapped && isP(tokens[i], ")")) {
      break;
    }
  }
  if (wrapped) {
    return isP(tokens[i], ")") ? args : null;
  }
  // Without parentheses, an operator after the last literal makes the argument an expression.
  const next = tokens[i];
  return next === undefined || next.id !== undefined || isP(next, ";") || isP(next, "}") ? args : null;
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
  // In statement order: a project's default directory is its parent's directory when it's included.
  const projects = new Map();
  const builds = [];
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
            const parent = n === 1 ? "" : projects.get(`:${segments.slice(0, n - 1).join(":")}`);
            projects.set(projectPath, joinPath(parent, segments[n - 1]));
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
    } else if (
      (isId(token, "from") && (applies(tokens, i) || laterFrom(tokens, i))) ||
      (isId(token, "apply") && bare(tokens, i) && (isP(tokens[i + 1], "{") || !applyRead(tokens, i)))
    ) {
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
        isP(tokens[i + 5], ")") &&
        // ...and the statement ends there: `file("apps").resolve("app")` isn't `apps`.
        ends(tokens[i + 6]);
      const dir = literal ? resolveRel("", target.s) : null;
      if (dir === null) {
        return unknown('a projectDir that isn\'t project(":x").projectDir = file("dir")');
      }
      projects.set(`:${projectPath.s.replace(/^:/, "")}`, dir);
    }
  }
  return { path, projects, builds };
}

/**
 * Whether `token` ends a statement: the end of the file, `;`, `}`, or a name that starts the next
 * line. A name on the same line continues the expression (`file("apps") child "app"`, `as String`),
 * and so does `as` on the next one: Kotlin reads `file("apps")\n    as? F ?: file("b")` as one.
 */
const ends = (token) =>
  token === undefined ||
  isP(token, ";") ||
  isP(token, "}") ||
  (token.id !== undefined && token.nl === true && token.id !== "as");

/** Whether `from` at `tokens[i]` is `apply from: ...` or `apply(from = ...)`. */
const applies = (tokens, i) =>
  (isP(tokens[i + 1], ":") || isP(tokens[i + 1], "=")) &&
  (isId(tokens[i - 1], "apply") || (isP(tokens[i - 1], "(") && isId(tokens[i - 2], "apply")));

/** The named arguments of an `apply` ci-kit reads: the others are maps it can't see into. */
const APPLY_KEYS = new Set(["plugin", "from", "to"]);

/**
 * Whether the bare `apply` at `tokens[i]` takes arguments ci-kit reads: `apply plugin: ...`,
 * `apply(from = ...)` and the other named forms, `apply<P>()`, or the plugins block's `apply false`.
 * A map (`apply([from: 'x'])`, `apply(opts)`, `apply(mapOf("from" to "x"))`) may name a script.
 */
function applyRead(tokens, i) {
  const named = (k) => APPLY_KEYS.has(tokens[k]?.id) && (isP(tokens[k + 1], ":") || isP(tokens[k + 1], "="));
  const flag = (k) => isId(tokens[k], "false") || isId(tokens[k], "true");
  const next = tokens[i + 1];
  return (
    named(i + 1) ||
    flag(i + 1) ||
    isP(next, "<") ||
    (isP(next, "(") && (named(i + 2) || (flag(i + 2) && isP(tokens[i + 3], ")"))))
  );
}

/** Whether `from` at `tokens[i]` is an `apply`'s named argument after another: `apply plugin: 'x', from: 'y'`. */
const laterFrom = (tokens, i) =>
  (isP(tokens[i + 1], ":") || isP(tokens[i + 1], "=")) && isP(tokens[i - 1], ",") && inApply(tokens, i);

/** How far back `inApply` looks for the `apply` an argument belongs to. */
const MAX_APPLY_LOOKBACK = 256;

/**
 * Whether the named argument at `tokens[i]`, after a `,`, is one of an `apply` call's: `apply
 * from: 'x', to: p` or `apply(from = "x", to = p)`. A walk back past more tokens than ci-kit looks
 * at counts as one, so a long argument list fails closed.
 */
function inApply(tokens, i) {
  let depth = 0;
  for (let k = i - 1; k >= 0 && k >= i - MAX_APPLY_LOOKBACK; k--) {
    const token = tokens[k];
    if (isP(token, ")") || isP(token, "]")) {
      depth++;
    } else if (isP(token, "(") || isP(token, "[")) {
      if (depth === 0) {
        return isId(tokens[k - 1], "apply");
      }
      depth--;
    } else if (depth === 0 && (isP(token, ";") || isP(token, "{") || isP(token, "}"))) {
      return false;
    } else if (depth === 0 && isId(token, "apply") && bare(tokens, k)) {
      return true;
    }
  }
  return i > MAX_APPLY_LOOKBACK;
}

/**
 * The repository path of the script an `apply from` names at `tokens[i]`: a literal (relative to
 * the project), `$rootDir/...`, `$projectDir/...`, `file("...")` or `rootProject.file("...")`.
 * Null for anything else, a URL included.
 */
function scriptPath(tokens, i, dir, wrapped) {
  let base = dir;
  if (isId(tokens[i], "rootProject") && isP(tokens[i + 1], ".") && isId(tokens[i + 2], "file")) {
    base = "";
    i += 2;
  }
  let token = tokens[i];
  let after = tokens[i + 1];
  if (isId(token, "file") && isP(tokens[i + 1], "(") && isP(tokens[i + 3], ")")) {
    token = tokens[i + 2];
    after = tokens[i + 4];
  }
  // The literal must be the whole path: `"deps-" + flavor + ".gradle"` isn't `deps-`. In
  // apply(from = ...) the argument ends at `)` or `,`; in apply from: ... also at the statement's end.
  if (token?.s === undefined || !(isP(after, ")") || isP(after, ",") || (!wrapped && ends(after)))) {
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

/** The index of the first `)` after `from`, or -1: a scan from `from`, not from the start. */
function closeAfter(tokens, from) {
  for (let n = from + 1; n < tokens.length; n++) {
    if (isP(tokens[n], ")")) return n;
  }
  return -1;
}

/**
 * What one Gradle script references, read in the context of the project at `dir` (`projectPath`,
 * "" for the root): `{ unknown }` or `{ paths, projectRefs, accessors, scripts,
 * configuresBelow, configures }`. `projectRefs` holds the paths `project(...)` calls name, which must be projects.
 */
function scanScript(tokens, text, dir, projectPath) {
  const paths = new Set([...text.matchAll(QUOTED_PATH)].map((match) => match[1]));
  const accessors = new Set([...text.matchAll(ACCESSOR)].map((match) => match[1].replace(/\s/g, "").slice(1)));
  const projectRefs = new Set();
  const scripts = [];
  const configures = new Set();
  let configuresBelow = false;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    // rootProject.project(":x") is project(":x") from the root; another qualifier ci-kit can't place.
    const fromRoot = isId(tokens[i - 2], "rootProject") && bare(tokens, i - 2);
    if (isId(token, "project") && isP(tokens[i + 1], "(") && !bare(tokens, i) && !fromRoot) {
      const close = closeAfter(tokens, i + 1);
      if (close === -1 || isP(tokens[close + 1], "{")) {
        return { unknown: "a project(...) block on another project, whose target ci-kit can't place" };
      }
      // other.project(":x") is :x wherever it's called, and the quoted path is read as a reference;
      // a relative path is the receiver's child, which ci-kit can't place.
      const named = isId(tokens[i + 2], "path") && (isP(tokens[i + 3], ":") || isP(tokens[i + 3], "="));
      const arg = tokens[named ? i + 4 : i + 2];
      if (!isLiteral(arg) || !arg.s.startsWith(":") || !PROJECT_PATH.test(arg.s) || close !== (named ? i + 5 : i + 3)) {
        return { unknown: "a project(...) on another project, whose path ci-kit can't place" };
      }
      // The decoded path: `":li\u0062"` is :lib, which the quoted-path scan can't see.
      paths.add(arg.s);
      projectRefs.add(arg.s);
    } else if (isId(token, "project") && isP(tokens[i + 1], "(")) {
      // project(":x"), project("x"), project(path: ":x") or project(path = ":x"); project() is this one.
      const named = isId(tokens[i + 2], "path") && (isP(tokens[i + 3], ":") || isP(tokens[i + 3], "="));
      const at = named ? i + 4 : i + 2;
      const arg = tokens[at];
      if (isP(arg, ")")) {
        continue;
      }
      // The literal must be the whole path: `project(":lib-" + variant)` isn't `:lib-`.
      const ends = isP(tokens[at + 1], ")") || isP(tokens[at + 1], ",");
      if (!isLiteral(arg) || !PROJECT_PATH.test(arg.s) || !ends) {
        return { unknown: "a project(...) whose path isn't a string literal" };
      }
      const target = arg.s.startsWith(":") ? arg.s : `${fromRoot ? "" : projectPath}:${arg.s}`;
      paths.add(target);
      projectRefs.add(target);
      // project(":x") { ... } configures :x from here.
      const close = closeAfter(tokens, at);
      if (isP(tokens[close + 1], "{")) {
        configures.add(target);
      }
    } else if (
      isId(token, "to") &&
      (isP(tokens[i + 1], ":") || isP(tokens[i + 1], "=")) &&
      (applies(tokens, i) || (isP(tokens[i - 1], ",") && inApply(tokens, i)))
    ) {
      // apply from: 'x', to: project(':app') applies the script to :app, not to this project.
      return { unknown: "an apply with a to target, which ci-kit doesn't place" };
    } else if (isId(token, "apply") && bare(tokens, i) && isP(tokens[i + 1], "{")) {
      return { unknown: "an apply { } block, which ci-kit doesn't read" };
    } else if (isId(token, "apply") && bare(tokens, i) && !applyRead(tokens, i)) {
      return { unknown: "an apply whose arguments ci-kit doesn't read" };
    } else if (isId(token, "from") && applies(tokens, i)) {
      const script = scriptPath(tokens, i + 2, dir, isP(tokens[i - 1], "("));
      if (script === null) {
        return { unknown: "an applied script whose path ci-kit can't resolve" };
      }
      scripts.push(script);
    } else if (isId(token, "from") && laterFrom(tokens, i)) {
      return { unknown: "an apply whose from isn't its first argument, which ci-kit doesn't read" };
    } else if ((isId(token, "subprojects") || isId(token, "allprojects")) && bare(tokens, i)) {
      configuresBelow = true;
    } else if (
      projectPath !== "" &&
      (isId(token, "configure") || isId(token, "subprojects") || isId(token, "allprojects")) &&
      isP(tokens[i - 1], ".")
    ) {
      // rootProject.allprojects { ... } or another project's configure(...): targets ci-kit can't place.
      return { unknown: `a ${token.id} block on another project, whose targets ci-kit doesn't read` };
    } else if (projectPath !== "" && isId(token, "configure") && bare(tokens, i)) {
      return { unknown: "a configure block, whose targets ci-kit doesn't read" };
    }
  }
  return { paths, projectRefs, accessors, scripts, configuresBelow, configures };
}

const MAX_SCRIPTS = 64;

/**
 * What a project's build file and the scripts it applies (transitively, each once) reference:
 * `{ absent }`, `{ unknown, path }` or `{ path, paths, projectRefs, accessors, scripts, configuresBelow,
 * configures }`. An applied script resolves from the project's directory, as Gradle does.
 */
function readBuild(reader, dir, projectPath) {
  const file = readGradleFile(reader, dir, "build");
  if (file.absent || file.unknown) {
    return file;
  }
  const { path } = file;
  const unknown = (reason) => ({ unknown: reason, path });
  const first = scanScript(file.tokens, file.text, dir, projectPath);
  if (first.unknown) {
    return unknown(first.unknown);
  }
  const merged = { path, dir, ...first, scripts: [...first.scripts] };
  const seen = new Set([path]);
  for (let at = 0; at < merged.scripts.length; at++) {
    const script = merged.scripts[at];
    if (seen.has(script)) {
      continue;
    }
    seen.add(script);
    if (seen.size > MAX_SCRIPTS) {
      return unknown("more applied scripts than ci-kit reads");
    }
    const got = tryRead(reader, script);
    if (got.absent || got.error) {
      return unknown(`the applied script ${script} ${got.absent ? "isn't there" : `is ${got.error}`}`);
    }
    const tokenized = tokenizeGradle(got.text);
    if (tokenized.error) {
      return unknown(`the applied script ${script} isn't Gradle code ci-kit can read: ${tokenized.error}`);
    }
    const scanned = scanScript(tokenized.tokens, got.text, dir, projectPath);
    if (scanned.unknown) {
      return unknown(`the applied script ${script} has ${scanned.unknown}`);
    }
    scanned.paths.forEach((item) => merged.paths.add(item));
    scanned.projectRefs.forEach((item) => merged.projectRefs.add(item));
    scanned.accessors.forEach((item) => merged.accessors.add(item));
    scanned.configures.forEach((item) => merged.configures.add(item));
    merged.scripts.push(...scanned.scripts);
    merged.configuresBelow ||= scanned.configuresBelow;
  }
  merged.scripts = [...new Set(merged.scripts)];
  return merged;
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
  // dir → why it must hold a pom: "maven" (a module or an explicit parent) or "include" (the config).
  const required = new Map();
  const absent = [];
  const enqueue = (dir, why) => {
    if (why === "maven" || (why === "include" && !required.has(dir))) {
      required.set(dir, why);
    }
    if (!queued.has(dir)) {
      queued.add(dir);
      queue.push(dir);
    }
  };
  enqueue("", null);
  members.literal.forEach((dir) => enqueue(dir, "include"));
  members.globbed.forEach((dir) => enqueue(dir, null));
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
      got.pom.modules.forEach((module) => enqueue(module, "maven"));
      if (got.pom.parent !== null) {
        enqueue(got.pom.parent.dir, got.pom.parent.required ? "maven" : null);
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
    let rootDirs = [];
    try {
      rootDirs = reader.listDirs("");
    } catch (error) {
      // Without the listing ci-kit can't tell whether there is a buildSrc build.
      unknown.push({ dir: "buildSrc", manifest: "buildSrc/build.gradle.kts", reason: `unreadable: ${error.message}` });
    }
    if (rootDirs.includes("buildSrc") && !builds.includes("buildSrc")) {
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
    // The root build configures the projects (subprojects, allprojects, project(":x") { }).
    const root = readBuild(reader, "", "");
    if (root.unknown) {
      unknown.push({ dir: "", manifest: root.path, reason: root.unknown });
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

  // A Gradle project satisfies the config's include, but not a Maven module or parent.
  for (const dir of absent) {
    const why = required.get(dir);
    if (why === "maven" || (why === "include" && !gradleDirs.has(dir))) {
      unknown.push({
        dir,
        manifest: joinPath(dir, "pom.xml"),
        reason:
          why === "maven"
            ? "no pom.xml where a Maven module or parent points"
            : "no pom.xml or Gradle project where the config's include points",
      });
    }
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
  // A project(...) or accessor that names no project ci-kit found is one a settings plugin may
  // add: its dependents can't be placed, so the build is unknown and a change in the ecosystem
  // plans full. Keyed so the root build, read for every project, is reported once.
  const unknown = new Map();
  const unplaced = (dir, manifest, reason) => unknown.set(`${dir}\0${reason}`, { dir, manifest, reason });
  const references = (from, build) => {
    build.paths.forEach((path) => link(from, byPath.get(path)));
    for (const path of build.projectRefs) {
      if (!byPath.has(path)) {
        unplaced(build.dir, build.path, `a project(...) naming ${path}, a project the settings don't include`);
      }
    }
    for (const chain of build.accessors) {
      // `projects.libs.core.dependencyProject` names `libs.core`: the longest known prefix, followed
      // by at most one member of the dependency. Anything else after it, such as `projects.parent.feature`,
      // may be a project a settings plugin adds, which ci-kit can't place.
      const parts = chain.split(".");
      let n = parts.length;
      let to;
      for (; n > 0 && to === undefined; n--) {
        to = byAccessor.get(parts.slice(0, n).join("."));
      }
      const rest = parts.slice(n + 1);
      if (to === undefined) {
        unplaced(build.dir, build.path, `an accessor projects.${chain} that names no project the settings include`);
      } else if (rest.length > 1 || (rest.length === 1 && !DEPENDENCY_MEMBERS.has(rest[0]))) {
        unplaced(
          build.dir,
          build.path,
          `an accessor projects.${chain} that names a project the settings don't include`
        );
      }
      link(from, to);
    }
    build.scripts.forEach((script) => link(from, ownerOf(script)));
  };
  for (const component of found.filter((item) => kindOf(item) === MAVEN)) {
    for (const artifact of readPom(reader, component.dir).pom.uses) {
      (byArtifact.get(artifact) ?? []).forEach((to) => link(component.dir, to));
    }
  }
  // What the root build references, every project may use: it can configure any of them.
  const root = projects.length > 0 ? readBuild(reader, "", "") : { absent: true };
  // A project depends on each ancestor whose build configures `subprojects` or `allprojects`.
  const configuresBelow = new Map(
    projects.filter(({ build }) => build?.configuresBelow).map(({ component }) => [component.name, component.dir])
  );
  for (const { component, build } of projects) {
    const from = component.dir;
    builds.forEach((to) => link(from, to));
    const segments = component.name.slice(1).split(":");
    for (let n = 1; n < segments.length; n++) {
      link(from, configuresBelow.get(`:${segments.slice(0, n).join(":")}`));
    }
    if (!root.absent && !root.unknown) {
      references(from, root);
    }
    if (build === null || build.unknown) {
      continue;
    }
    references(from, build);
    // project(":x") { ... } here configures :x, so :x depends on this project.
    for (const path of build.configures) {
      const target = byPath.get(path);
      if (target !== undefined) {
        link(target, from);
      }
    }
  }
  return { edges: dedupeEdges(edges), unknown: [...unknown.values()] };
}

/** `to` relative to the directory `from`, both repository paths. */
function relativeTo(from, to) {
  const a = from === "" ? [] : from.split("/");
  const b = to === "" ? [] : to.split("/");
  let common = 0;
  while (common < a.length && common < b.length && a[common] === b[common]) {
    common++;
  }
  return [...a.slice(common).map(() => ".."), ...b.slice(common)].join("/") || ".";
}

// How much the profile search may do, summed over the sets it tries: each pom it visits and each
// id it compares for a clash counts one, rejected sets included.
const MAX_PROFILE_WORK = 200_000;

/** Whether `dir` is in `reactor`'s tree when the profiles in the set `chosen` are active. */
function reachesWith(modulesOf, needs, reactor, dir, chosen) {
  const reached = new Set([reactor]);
  for (const item of reached) {
    for (const module of modulesOf.get(item) ?? []) {
      const { ids } = needs.get(module).find((need) => need.parent === item);
      if (ids.length === 0 || ids.some((id) => chosen.has(id))) {
        reached.add(module);
      }
    }
  }
  return reached.has(dir);
}

/**
 * The smallest set of profile ids that brings `dir` into `reactor`'s tree with no two ids one pom
 * of that build declares (`declaresOf`: each pom's ids, which may be alternatives; the build is
 * the reactor's tree and the local parents of its poms, `parentOf`), the earliest declared on a
 * tie; null when there is none, or finding it would take more than MAX_PROFILE_WORK. A pom outside
 * the build doesn't see `-P`, so its ids don't clash.
 */
function smallestProfiles(modulesOf, needs, declaresOf, parentOf, reactor, dir) {
  const declared = [];
  const tree = new Set([reactor]);
  for (const item of tree) {
    for (const module of modulesOf.get(item) ?? []) {
      tree.add(module);
      declared.push(...needs.get(module).find((need) => need.parent === item).ids);
    }
  }
  const build = new Set(tree);
  for (const item of build) {
    const parent = parentOf.get(item);
    if (parent !== undefined) {
      build.add(parent);
    }
  }
  const declares = [...build].filter((item) => declaresOf.has(item)).map((item) => declaresOf.get(item));
  const ids = [...new Set(declared)];
  let work = MAX_PROFILE_WORK;
  const clashes = (chosen) => {
    work -= declares.length * chosen.length;
    return declares.some((own) => chosen.filter((id) => own.has(id)).length > 1);
  };
  // Sets of ids by size, then in declaration order: the first that reaches `dir` wins.
  const pick = (size, from, chosen) => {
    if (chosen.length === size) {
      work -= tree.size;
      return reachesWith(modulesOf, needs, reactor, dir, new Set(chosen)) ? chosen : null;
    }
    for (let at = from; at <= ids.length - (size - chosen.length) && work > 0; at++) {
      const next = [...chosen, ids[at]];
      const got = clashes(next) ? null : pick(size, at + 1, next);
      if (got) {
        return got;
      }
    }
    return null;
  };
  for (let size = 0; size <= ids.length && work > 0; size++) {
    const got = pick(size, 0, []);
    if (got) {
      return got;
    }
  }
  return null;
}

/**
 * Each Maven component's reactor: the top pom that reaches it through `<modules>`, the root pom
 * when it does, or the component itself when no pom lists it; and the profiles a command
 * activates to reach it (`profiles`, dir → sorted ids, or null). `-P` applies every id to every
 * pom, and profiles can be alternatives that change properties or plugins, so it activates the
 * smallest set of ids that reaches the module down from the reactor without two that one pom
 * declares, the earliest declared on a tie. When there is no such set, or the search would take
 * too long, it is null: ci-kit can't choose the profiles, and gives the module no Maven command.
 */
function reactorsOf(reader, found) {
  const maven = new Set(found.filter((item) => kindOf(item) === MAVEN).map((item) => item.dir));
  // module dir → the poms that list it, in a fixed order, and the profiles they need.
  const listedBy = new Map();
  const needs = new Map();
  const modulesOf = new Map();
  const declaresOf = new Map();
  const parentOf = new Map();
  for (const dir of [...maven].sort(compare)) {
    const { modules, profiles, profileIds, parent } = readPom(reader, dir).pom;
    if (profileIds.length > 1) {
      declaresOf.set(dir, new Set(profileIds));
    }
    if (parent !== null && maven.has(parent.dir)) {
      parentOf.set(dir, parent.dir);
    }
    for (const module of new Set(modules)) {
      if (maven.has(module)) {
        modulesOf.set(dir, [...(modulesOf.get(dir) ?? []), module]);
        listedBy.set(module, [...(listedBy.get(module) ?? []), dir]);
        needs.set(module, [...(needs.get(module) ?? []), { parent: dir, ids: profiles.get(module) ?? [] }]);
      }
    }
  }
  const reactors = new Map();
  const activate = new Map();
  for (const dir of maven) {
    // Breadth first up the aggregators; the root pom wins, else the first top one.
    const seen = new Set([dir]);
    const queue = [dir];
    let top = null;
    for (let at = 0; at < queue.length; at++) {
      const above = listedBy.get(queue[at]) ?? [];
      if (above.length === 0 && top === null) {
        top = queue[at];
      }
      for (const item of above.filter((up) => !seen.has(up))) {
        seen.add(item);
        queue.push(item);
      }
    }
    const reactor = seen.has("") && maven.has("") ? "" : (top ?? dir);
    reactors.set(dir, reactor);
    // Only the poms in the reactor's own tree count: a profile Maven can't find in it is an error.
    activate.set(dir, smallestProfiles(modulesOf, needs, declaresOf, parentOf, reactor, dir)?.sort(compare) ?? null);
  }
  return { reactors, profiles: activate };
}

function commands(reader, found) {
  const gradle = tryRead(reader, "gradlew").absent ? "gradle" : "./gradlew";
  const mvn = tryRead(reader, "mvnw").absent ? "mvn" : "./mvnw";
  const { reactors, profiles } = reactorsOf(reader, found);
  const out = {};
  for (const component of found) {
    const kind = kindOf(component);
    if (kind === MAVEN) {
      // The root reactor selects the module; another reactor needs its pom with -f; a pom no
      // reactor lists builds on its own.
      const reactor = reactors.get(component.dir);
      const select =
        reactor === ""
          ? component.dir === ""
            ? ""
            : ` -pl ${component.dir} -am`
          : reactor === component.dir
            ? ` -f ${joinPath(component.dir, "pom.xml")}`
            : ` -f ${joinPath(reactor, "pom.xml")} -pl ${relativeTo(reactor, component.dir)} -am`;
      const ids = profiles.get(component.dir);
      if (ids === null) {
        continue;
      }
      const flags = `${select}${ids.length > 0 ? ` -P ${ids.join(",")}` : ""}`;
      out[component.dir] = { build: `${mvn}${flags} verify`, test: `${mvn}${flags} test` };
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
