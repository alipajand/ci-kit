/**
 * The `dotnet` adapter: .NET (C#, F#, Visual Basic) and other MSBuild projects, read statically.
 * Neither `dotnet` nor MSBuild runs, and no property or target is evaluated.
 *
 * Components are the MSBuild project files (`*.csproj`, `*.fsproj`, `*.vbproj` and any other
 * `*.<x>proj`) that a solution at the repository root lists (`.sln` or `.slnx`), the project files
 * at the root, the project and solution files in each directory of the config's `include`, and
 * every project a component reaches through a `<ProjectReference>`, transitively. A component's
 * name is its project file's name without the extension (`Acme.Core` for `Acme.Core.csproj`).
 *
 * A component depends on another when it has a `<ProjectReference>` to it, a `<PackageReference>`
 * naming it (by project name, `PackageId` or `AssemblyName`, case ignored as NuGet does, even when
 * the package would come from a feed: counting it only adds impact), an `<Import>` of a file in
 * its directory, or a file item (`Compile`, `Content`, `None` and the like, and a `HintPath`) in
 * its directory. A project is read with its imports inside the repository and its nearest
 * `Directory.Build.props` and `Directory.Build.targets`, transitively: items resolve from the
 * project's directory, imports and `$(MSBuildThisFileDirectory)` from the importing file's. A component also depends on every component whose directory holds its own, and
 * the other way round: MSBuild's default globs and `Directory.Build.props` reach down into nested
 * directories. `Condition` attributes are ignored, which can only add edges.
 *
 * What the adapter can't read is unknown: XML that isn't well formed or has a DOCTYPE, a solution
 * line it doesn't read, a project entry that isn't an MSBuild project file, a reference, package,
 * import or item that holds a property it doesn't know, a wildcard in a reference or import, a
 * reference that leaves the repository, a `PackageId` or `AssemblyName` with a property other than
 * `$(MSBuildProjectName)`, a property such as `DirectoryBuildTargetsPath` that chooses a file
 * MSBuild imports by itself, an imported file that isn't MSBuild it can read, more
 * than `MAX_IMPORTS` imported files, a solution or reference pointing at no project file, a project
 * file or solution that is a symbolic link, an `include` directory with neither, and two project
 * files in one directory.
 */

import {
  ADAPTER_VERSION,
  dedupeEdges,
  expandSources,
  isPlainDir,
  joinPath,
  resolveRel,
  shellQuote,
} from "./patterns.mjs";
import { tryRead } from "./reader.mjs";
import { descendants, readXml, textOf } from "./xml.mjs";

const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

const PROJECT_FILE = /\.[A-Za-z]+proj$/;
const SOLUTION_FILE = /\.slnx?$/;
const SOLUTION_FOLDER = "2150E333-8FDC-42A3-9474-1A3956D46DE8";
const SLN_PROJECT = /^Project\("\{([0-9A-Fa-f-]+)\}"\)\s*=\s*"[^"]*"\s*,\s*"([^"]*)"\s*,\s*"\{[0-9A-Fa-f-]+\}"$/;
/** Properties that name a directory outside the repository: the SDK, MSBuild, NuGet's cache. */
const EXTERNAL =
  /^\$\((?:MSBuildExtensionsPath(?:32|64)?|MSBuildToolsPath|MSBuildBinPath|MSBuildSDKsPath|MSBuildFrameworkToolsPath|VSToolsPath|NuGetPackageRoot)\)/i;
/** Properties that may follow an external prefix: they name a version, not a place. */
const VERSION_PROPERTY = /\$\((?:MSBuildToolsVersion|VisualStudioVersion)\)/gi;
/** The directory of the file being read, with its trailing separator. */
const THIS_DIR = /^\$\(MSBuildThisFileDirectory\)\/*/i;
/** The project's directory, without a trailing separator: only a separator or the end may follow. */
const PROJECT_DIR = /^\$\(MSBuildProjectDirectory\)(?:\/+|$)/i;
const PROPERTY = /[$@%]\(/;
const MAX_IMPORTS = 64;
/**
 * Properties that choose a file MSBuild imports by itself: setting one in a project or a file it
 * imports moves `Directory.Build.props` or `.targets`, or adds an import ci-kit doesn't follow.
 */
const IMPORT_PATHS = new Set([
  "DirectoryBuildPropsPath",
  "DirectoryBuildTargetsPath",
  "CustomBeforeDirectoryBuildProps",
  "CustomAfterDirectoryBuildProps",
  "CustomBeforeDirectoryBuildTargets",
  "CustomAfterDirectoryBuildTargets",
  "CustomBeforeMicrosoftCommonProps",
  "CustomAfterMicrosoftCommonProps",
  "CustomBeforeMicrosoftCommonTargets",
  "CustomAfterMicrosoftCommonTargets",
  "ForceImportBeforeCppTargets",
  "ForceImportAfterCppTargets",
]);
/** Items whose `Include` names files the build reads. */
const FILE_ITEMS = new Set([
  "Compile",
  "Content",
  "None",
  "EmbeddedResource",
  "AdditionalFiles",
  "Page",
  "Resource",
  "ApplicationDefinition",
  "Analyzer",
]);

const dirOf = (path) => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");
const baseName = (path) => path.slice(path.lastIndexOf("/") + 1).replace(/\.[^.]+$/, "");
const nameKey = (name) => name.toLowerCase();

/**
 * Every element below `element` named one of `names`, in any case: MSBuild's item, property and
 * metadata names ignore case, so `<projectreference>` is a `<ProjectReference>`.
 */
function named(element, names) {
  const keys = new Set([...names].map(nameKey));
  const out = [];
  const walk = (node) => {
    for (const item of node.children) {
      if (keys.has(nameKey(item.name))) {
        out.push(item);
      }
      walk(item);
    }
  };
  walk(element);
  return out;
}

/** A path's `%XX` escapes decoded (`%2D` is `-`, `%3B` a `;` inside one item), or null for a control character. */
function unescapeMsbuild(value) {
  const out = value.replace(/%([0-9A-Fa-f]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  return /[\x00-\x1f\x7f]/.test(out) ? null : out;
}

/**
 * An MSBuild path, `\` or `/`, from directory `dir`: `{ path, glob }` (a repository path; `glob`
 * when it has a wildcard, `path` then being the directory before it), `{ outside, glob }` when it
 * names a file outside the repository, or `{ unknown }`. `$(MSBuildThisFileDirectory)` is
 * `thisDir`, the directory of the file being read, and `$(MSBuildProjectDirectory)` is
 * `projectDir`; both default to `dir`. `escaped` decodes MSBuild's `%XX` escapes (a solution's
 * paths aren't escaped).
 */
export function msbuildPath(dir, raw, { thisDir = dir, projectDir = dir, escaped = true } = {}) {
  const trimmed = raw.trim();
  let value = trimmed.replace(/\\/g, "/");
  const unread = { unknown: `${JSON.stringify(trimmed)} holds a property ci-kit doesn't read` };
  const external = EXTERNAL.exec(value);
  if (external) {
    // Outside the repository, unless a property after the prefix could lead anywhere. A wildcard
    // there is still a wildcard, which an `<Import>` refuses.
    const rest = value.slice(external[0].length);
    if (PROPERTY.test(rest.replace(VERSION_PROPERTY, ""))) {
      return unread;
    }
    return /[*?]/.test(rest) ? { outside: true, glob: true } : { outside: true };
  }
  let base = dir;
  if (THIS_DIR.test(value)) {
    [value, base] = [value.replace(THIS_DIR, ""), thisDir];
  } else if (PROJECT_DIR.test(value)) {
    [value, base] = [value.replace(PROJECT_DIR, ""), projectDir];
  }
  // Anything else, `$(MSBuildProjectDirectory).Shared/x` included, is a property ci-kit doesn't read.
  if (PROPERTY.test(value)) {
    return unread;
  }
  if (value === "") {
    return { unknown: "an empty path" };
  }
  const wildcard = value.search(/[*?]/);
  const glob = wildcard !== -1;
  let literal = glob ? value.slice(0, wildcard).replace(/[^/]*$/, "") : value;
  if (escaped) {
    literal = unescapeMsbuild(literal);
    if (literal === null) {
      return { unknown: `${JSON.stringify(trimmed)} escapes a control character` };
    }
    literal = literal.replace(/\\/g, "/");
  }
  const path = /^\/|^[A-Za-z]:/.test(literal) ? null : literal === "" ? base : resolveRel(base, literal);
  if (path === null) {
    return glob ? { outside: true, glob } : { outside: true };
  }
  return glob ? { path, glob } : { path };
}

/**
 * A solution's project files, as repository paths, `{ projects }`, or `{ unknown }`: `.sln` text
 * (`Project("{type}") = "name", "path", "{id}"`, solution folders skipped) or `.slnx` XML
 * (`<Project Path="...">`).
 */
export function readSolution(text, path) {
  const dir = dirOf(path);
  const entries = [];
  if (path.endsWith(".slnx")) {
    const xml = readXml(text);
    if (xml.error) {
      return { unknown: `not XML ci-kit can read: ${xml.error}` };
    }
    if (xml.root.name !== "Solution") {
      return { unknown: "the root element isn't <Solution>" };
    }
    for (const project of descendants(xml.root, new Set(["Project"]))) {
      if (typeof project.attributes.Path !== "string") {
        return { unknown: "a <Project> without a Path" };
      }
      entries.push(project.attributes.Path);
    }
  } else {
    const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
    if (!lines.some((line) => /^Microsoft Visual Studio Solution File, Format Version /.test(line.trim()))) {
      return { unknown: "not a Visual Studio solution file" };
    }
    for (const line of lines.map((item) => item.trim()).filter((item) => item.startsWith("Project("))) {
      const match = line.match(SLN_PROJECT);
      if (!match) {
        return { unknown: "a Project line ci-kit can't read" };
      }
      if (match[1].toUpperCase() !== SOLUTION_FOLDER) {
        entries.push(match[2]);
      }
    }
  }
  const projects = [];
  for (const entry of entries) {
    const target = msbuildPath(dir, entry, { escaped: false });
    if (target.unknown || target.outside || target.glob || !PROJECT_FILE.test(target.path)) {
      return { unknown: `the project ${JSON.stringify(entry)} isn't an MSBuild project file ci-kit can read` };
    }
    projects.push(target.path);
  }
  return { projects };
}

/**
 * Reads one MSBuild file's root `element` into `project` for the project in `projectDir`;
 * `thisDir` is the file's own directory. Items resolve from the project's directory and imports
 * from the file's, as MSBuild resolves them. Local imports are appended to `imports`. Returns
 * null, or why ci-kit can't read the file.
 */
function scanMsbuild(element, projectDir, thisDir, project, imports) {
  const options = { thisDir, projectDir };
  const items = (item) => (item.attributes.Include ?? "").split(";").filter((part) => part.trim() !== "");
  for (const reference of named(element, new Set(["ProjectReference"]))) {
    for (const item of items(reference)) {
      const target = msbuildPath(projectDir, item, options);
      if (target.unknown || target.outside || target.glob || !PROJECT_FILE.test(target.path)) {
        return `the ProjectReference ${JSON.stringify(item.trim())} isn't a project file ci-kit can read`;
      }
      project.references.push(target.path);
    }
  }
  for (const reference of named(element, new Set(["PackageReference"]))) {
    for (const item of items(reference)) {
      const name = PROPERTY.test(item) ? null : unescapeMsbuild(item.trim());
      if (name === null) {
        return `the PackageReference ${JSON.stringify(item.trim())} holds a property ci-kit doesn't read`;
      }
      project.packages.add(nameKey(name));
    }
  }
  for (const alias of named(element, new Set(["PackageId", "AssemblyName"]))) {
    // `$(MSBuildProjectName)` is the project file's name; any other property could make the alias
    // a name a PackageReference uses, which ci-kit wouldn't see. MSBuild decodes `%XX` in the
    // value, as a PackageReference's name is decoded, so `Acme%2ECore` is `Acme.Core`.
    const raw = textOf(alias).trim();
    const parts = raw.split(/\$\(MSBuildProjectName\)/i);
    if (PROPERTY.test(parts.join(""))) {
      return `the ${alias.name} ${JSON.stringify(raw)} holds a property ci-kit doesn't read`;
    }
    const decoded = parts.map(unescapeMsbuild);
    if (decoded.includes(null)) {
      return `the ${alias.name} ${JSON.stringify(raw)} escapes a control character`;
    }
    const value = decoded.join(project.name);
    if (value !== "") {
      project.aliases.add(nameKey(value));
    }
  }
  const [chooser] = named(element, IMPORT_PATHS);
  if (chooser !== undefined) {
    return `the property ${chooser.name} chooses a file MSBuild imports, which ci-kit doesn't follow`;
  }
  for (const item of named(element, new Set(["Import"]))) {
    const raw = item.attributes.Project ?? "";
    if (item.attributes.Sdk !== undefined) {
      // An SDK's file, relative to the SDK: outside, unless a property could lead anywhere or a
      // wildcard expands to files ci-kit doesn't list.
      if (PROPERTY.test(raw) || /[*?]/.test(raw)) {
        return `the Import ${JSON.stringify(raw)} isn't a path ci-kit can read`;
      }
      continue;
    }
    // `Project="a.props;b.props"` imports both: split before `%3B` is decoded inside one name.
    const parts = raw.split(";").filter((part) => part.trim() !== "");
    for (const part of parts.length > 0 ? parts : [raw]) {
      const target = msbuildPath(thisDir, part, options);
      if (target.unknown || target.glob) {
        return `the Import ${JSON.stringify(raw)} isn't a path ci-kit can read`;
      }
      if (target.path !== undefined) {
        project.reads.push(target);
        imports.push(target.path);
      }
    }
  }
  const files = [
    ...[...FILE_ITEMS].flatMap((name) => named(element, new Set([name])).flatMap(items)),
    ...named(element, new Set(["HintPath"])).map(textOf),
  ];
  for (const file of files) {
    const target = msbuildPath(projectDir, file, options);
    if (target.unknown) {
      return `the item ${JSON.stringify(file.trim())} holds a path ci-kit can't read`;
    }
    if (target.path !== undefined) {
      project.reads.push(target);
    }
  }
  return null;
}

/**
 * An MSBuild project file: `{ absent }`, `{ unknown }` or `{ project }` with the project files it
 * references, the packages it names, its own aliases, and the repository paths it imports or
 * reads (`{ path, glob }`). The files it imports, and the nearest `Directory.Build.props` and
 * `Directory.Build.targets` above it (MSBuild imports them by itself), are read as part of it,
 * transitively, each once. An imported file that isn't there is skipped: its import can only
 * be conditional.
 */
function readProject(reader, manifest) {
  const got = tryRead(reader, manifest);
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
  if (xml.root.name !== "Project") {
    return { unknown: "the root element isn't <Project>" };
  }
  const dir = dirOf(manifest);
  const name = baseName(manifest);
  const project = { name, references: [], packages: new Set(), aliases: new Set([nameKey(name)]), reads: [] };
  const imports = [];
  const reason = scanMsbuild(xml.root, dir, dir, project, imports);
  if (reason !== null) {
    return { unknown: reason };
  }
  for (const name of ["Directory.Build.props", "Directory.Build.targets"]) {
    for (let at = dir; ; at = dirOf(at)) {
      const path = joinPath(at, name);
      const found = tryRead(reader, path);
      if (found.error) {
        return { unknown: `${path} is ${found.error}` };
      }
      if (!found.absent) {
        project.reads.push({ path });
        imports.push(path);
        break;
      }
      if (at === "") {
        break;
      }
    }
  }
  const seen = new Set([manifest]);
  for (let at = 0; at < imports.length; at++) {
    const path = imports[at];
    if (seen.has(path)) {
      continue;
    }
    seen.add(path);
    if (seen.size > MAX_IMPORTS + 1) {
      return { unknown: "more imported files than ci-kit reads" };
    }
    const file = tryRead(reader, path);
    if (file.absent) {
      continue;
    }
    const imported = file.error ? { error: file.error } : readXml(file.text);
    if (imported.error) {
      return { unknown: `the imported ${path} isn't a file ci-kit can read: ${imported.error}` };
    }
    if (imported.root.name !== "Project") {
      return { unknown: `the imported ${path} isn't an MSBuild file: its root element isn't <Project>` };
    }
    const why = scanMsbuild(imported.root, dir, dirOf(path), project, imports);
    if (why !== null) {
      return { unknown: `in the imported ${path}, ${why}` };
    }
  }
  return { project };
}

const isManifest = (name) => PROJECT_FILE.test(name) || SOLUTION_FILE.test(name);

/** The project and solution files directly in `dir`, and the symbolic links named like one. */
function filesIn(reader, dir) {
  const names = reader.listFiles(dir);
  return {
    projects: names.filter((name) => PROJECT_FILE.test(name)).map((name) => joinPath(dir, name)),
    solutions: names.filter((name) => SOLUTION_FILE.test(name)).map((name) => joinPath(dir, name)),
    links: reader
      .listLinks(dir)
      .filter(isManifest)
      .map((name) => joinPath(dir, name)),
  };
}

function detect(reader) {
  let listed;
  try {
    listed = filesIn(reader, "");
  } catch {
    return { detected: false, tools: [], evidence: [] };
  }
  const evidence = [...listed.solutions, ...listed.projects, ...listed.links].sort(compare);
  for (const file of ["global.json", "Directory.Build.props", "Directory.Packages.props"]) {
    if (evidence.length > 0 && !tryRead(reader, file).absent) {
      evidence.push(file);
    }
  }
  const detected = evidence.length > 0;
  return { detected, tools: detected ? ["dotnet"] : [], evidence };
}

function components(reader, { include = [] } = {}) {
  const unknown = [];
  const members = expandSources(reader, [["the config's include", include]]);
  unknown.push(...members.unknown);

  // The project files to read: the root's and the included directories', and their solutions'.
  const queue = [];
  const queued = new Set();
  const enqueue = (manifest) => {
    if (!queued.has(manifest)) {
      queued.add(manifest);
      queue.push(manifest);
    }
  };
  const sources = [
    ["", false],
    ...members.literal.map((dir) => [dir, true]),
    ...members.globbed.map((dir) => [dir, false]),
  ];
  for (const [dir, required] of sources) {
    if (!isPlainDir(dir)) {
      unknown.push({ dir, manifest: dir, reason: "the directory name isn't one ci-kit reads" });
      continue;
    }
    let listed;
    try {
      listed = filesIn(reader, dir);
    } catch (error) {
      unknown.push({ dir, manifest: dir || ".", reason: `unreadable: ${error.message}` });
      continue;
    }
    for (const link of listed.links) {
      unknown.push({ dir, manifest: link, reason: "a symbolic link, which ci-kit doesn't follow" });
    }
    if (required && listed.projects.length === 0 && listed.solutions.length === 0 && listed.links.length === 0) {
      unknown.push({ dir, manifest: dir, reason: "no project or solution file where the config's include points" });
    }
    listed.projects.forEach(enqueue);
    for (const solution of listed.solutions) {
      const got = tryRead(reader, solution);
      const read = got.error
        ? { unknown: got.error }
        : got.absent
          ? { unknown: "the solution isn't there any more" }
          : readSolution(got.text, solution);
      if (read.unknown) {
        unknown.push({ dir, manifest: solution, reason: read.unknown });
      } else {
        read.projects.forEach(enqueue);
      }
    }
  }

  // dir → component, or null once two project files claim it.
  const found = new Map();
  for (let at = 0; at < queue.length; at++) {
    const manifest = queue[at];
    const dir = dirOf(manifest);
    if (!isPlainDir(dir)) {
      unknown.push({ dir, manifest, reason: "the directory name isn't one ci-kit reads" });
      continue;
    }
    const got = readProject(reader, manifest);
    if (got.absent) {
      unknown.push({ dir, manifest, reason: "no project file where a solution or ProjectReference points" });
      continue;
    }
    if (got.unknown) {
      unknown.push({ dir, manifest, reason: got.unknown });
      continue;
    }
    if (found.has(dir)) {
      const other = found.get(dir);
      const by = other === null ? "another project file" : other.manifest;
      unknown.push({ dir, manifest, reason: `${by} is in the same directory` });
      found.set(dir, null);
    } else {
      found.set(dir, { name: baseName(manifest), dir, manifest });
    }
    got.project.references.forEach(enqueue);
  }
  const list = [...found.values()].filter((component) => component !== null).sort((a, b) => compare(a.dir, b.dir));
  return { components: list, unknown };
}

function dependencies(reader, found) {
  const byManifest = new Map(found.map((component) => [component.manifest, component.dir]));
  const projects = found.map((component) => ({ component, project: readProject(reader, component.manifest).project }));
  const byName = new Map();
  for (const { component, project } of projects) {
    for (const alias of project.aliases) {
      byName.set(alias, [...(byName.get(alias) ?? []), component.dir]);
    }
  }
  const holds = (dir, path) => dir === "" || path === dir || path.startsWith(`${dir}/`);
  /** The component that owns `path`: the one with the longest directory that holds it. */
  const ownerOf = (path) => {
    let best;
    for (const { dir } of found) {
      if (holds(dir, path) && (best === undefined || dir.length > best.length)) {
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
  for (const { component, project } of projects) {
    const from = component.dir;
    project.references.forEach((manifest) => link(from, byManifest.get(manifest)));
    for (const name of project.packages) {
      (byName.get(name) ?? []).forEach((to) => link(from, to));
    }
    for (const read of project.reads) {
      link(from, ownerOf(read.path));
      if (read.glob) {
        // A wildcard reaches every component below where it starts.
        found.filter((other) => holds(read.path, other.dir)).forEach((other) => link(from, other.dir));
      }
    }
    for (const other of found) {
      if (other.dir !== from && (holds(other.dir, from) || holds(from, other.dir))) {
        link(from, other.dir);
      }
    }
  }
  return { edges: dedupeEdges(edges), unknown: [] };
}

function commands(reader, found) {
  const out = {};
  for (const component of found) {
    // A path that starts with `-` would read as a switch, and one that starts with `@` as a
    // response file: `./-Tools.csproj` is the same file.
    const manifest = shellQuote(/^[-@]/.test(component.manifest) ? `./${component.manifest}` : component.manifest);
    out[component.dir] = {
      build: `dotnet build ${manifest}`,
      lint: `dotnet format ${manifest} --verify-no-changes`,
      test: `dotnet test ${manifest}`,
    };
  }
  return out;
}

export const dotnetAdapter = Object.freeze({
  id: "dotnet",
  version: ADAPTER_VERSION,
  capabilities: Object.freeze({
    manifests: ["*.sln", "*.slnx", "*.csproj", "*.fsproj", "*.vbproj", "*.<x>proj"],
    tools: ["dotnet", "msbuild"],
    members: ["root solutions and project files", "ProjectReference, transitively", "config include"],
    dependencies: [
      "ProjectReference",
      "PackageReference by project name, PackageId or AssemblyName",
      "Import and file items in a component",
      "nested project directories",
    ],
    commands: ["build", "lint", "test"],
  }),
  detect,
  components,
  dependencies,
  commands,
});
