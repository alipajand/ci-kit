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
 * its directory. A component also depends on every component whose directory holds its own, and
 * the other way round: MSBuild's default globs and `Directory.Build.props` reach down into nested
 * directories. `Condition` attributes are ignored, which can only add edges.
 *
 * What the adapter can't read is unknown: XML that isn't well formed or has a DOCTYPE, a solution
 * line it doesn't read, a project entry that isn't an MSBuild project file, a reference, package,
 * import or item that holds a property it doesn't know, a wildcard in a reference or import, a
 * reference that leaves the repository, a solution or reference pointing at no project file, an
 * `include` directory with neither, and two project files in one directory.
 */

import { ADAPTER_VERSION, dedupeEdges, expandSources, isPlainDir, joinPath, resolveRel } from "./patterns.mjs";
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
/** Properties that name the project's own directory. */
const OWN_DIR = /^\$\((?:MSBuildThisFileDirectory|MSBuildProjectDirectory)\)\/?/i;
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
 * An MSBuild path, `\` or `/`, from directory `dir`: `{ path, glob }` (a repository path; `glob`
 * when it has a wildcard, `path` then being the directory before it), `{ outside }` when it names
 * a file outside the repository, or `{ unknown }`.
 */
export function msbuildPath(dir, raw) {
  let value = raw.trim().replace(/\\/g, "/");
  if (EXTERNAL.test(value)) {
    return { outside: true };
  }
  value = value.replace(OWN_DIR, "");
  if (/[$@%]\(/.test(value)) {
    return { unknown: `${JSON.stringify(raw.trim())} holds a property ci-kit doesn't read` };
  }
  if (value === "") {
    return { unknown: "an empty path" };
  }
  const wildcard = value.search(/[*?]/);
  const literal = wildcard === -1 ? value : value.slice(0, wildcard).replace(/[^/]*$/, "");
  if (/^\/|^[A-Za-z]:/.test(literal)) {
    return { outside: true };
  }
  const path = literal === "" ? dir : resolveRel(dir, literal);
  if (path === null) {
    return { outside: true };
  }
  return wildcard === -1 ? { path } : { path, glob: true };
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
    const target = msbuildPath(dir, entry);
    if (target.unknown || target.outside || target.glob || !PROJECT_FILE.test(target.path)) {
      return { unknown: `the project ${JSON.stringify(entry)} isn't an MSBuild project file ci-kit can read` };
    }
    projects.push(target.path);
  }
  return { projects };
}

/**
 * An MSBuild project file: `{ absent }`, `{ unknown }` or `{ project }` with the project files it
 * references, the packages it names, its own aliases, and the repository paths it imports or
 * reads (`{ path, glob }`).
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
  const references = [];
  const packages = new Set();
  const aliases = new Set([nameKey(baseName(manifest))]);
  const reads = [];
  const items = (element) => (element.attributes.Include ?? "").split(";").filter((item) => item.trim() !== "");
  for (const element of descendants(xml.root, new Set(["ProjectReference"]))) {
    for (const item of items(element)) {
      const target = msbuildPath(dir, item);
      if (target.unknown || target.outside || target.glob || !PROJECT_FILE.test(target.path)) {
        return { unknown: `the ProjectReference ${JSON.stringify(item.trim())} isn't a project file ci-kit can read` };
      }
      references.push(target.path);
    }
  }
  for (const element of descendants(xml.root, new Set(["PackageReference"]))) {
    for (const item of items(element)) {
      if (/[$@%]\(/.test(item)) {
        return { unknown: `the PackageReference ${JSON.stringify(item.trim())} holds a property ci-kit doesn't read` };
      }
      packages.add(nameKey(item.trim()));
    }
  }
  for (const element of descendants(xml.root, new Set(["PackageId", "AssemblyName"]))) {
    const value = textOf(element);
    if (value !== "" && !value.includes("$(")) {
      aliases.add(nameKey(value));
    }
  }
  for (const element of descendants(xml.root, new Set(["Import"]))) {
    if (element.attributes.Sdk !== undefined && element.attributes.Project === undefined) {
      continue;
    }
    const raw = element.attributes.Project ?? "";
    const target = element.attributes.Sdk !== undefined ? { outside: true } : msbuildPath(dir, raw);
    if (target.unknown || target.glob) {
      return { unknown: `the Import ${JSON.stringify(raw)} isn't a path ci-kit can read` };
    }
    if (target.path !== undefined) {
      reads.push(target);
    }
  }
  const files = [
    ...[...FILE_ITEMS].flatMap((name) => descendants(xml.root, new Set([name])).flatMap(items)),
    ...descendants(xml.root, new Set(["HintPath"])).map(textOf),
  ];
  for (const file of files) {
    const target = msbuildPath(dir, file);
    if (target.unknown) {
      return { unknown: `the item ${JSON.stringify(file.trim())} holds a path ci-kit can't read` };
    }
    if (target.path !== undefined) {
      reads.push(target);
    }
  }
  return { project: { references, packages, aliases, reads } };
}

/** The project and solution files directly in `dir`. */
function filesIn(reader, dir) {
  const names = reader.listFiles(dir);
  return {
    projects: names.filter((name) => PROJECT_FILE.test(name)).map((name) => joinPath(dir, name)),
    solutions: names.filter((name) => SOLUTION_FILE.test(name)).map((name) => joinPath(dir, name)),
  };
}

function detect(reader) {
  let listed;
  try {
    listed = filesIn(reader, "");
  } catch {
    return { detected: false, tools: [], evidence: [] };
  }
  const evidence = [...listed.solutions, ...listed.projects].sort(compare);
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
    if (required && listed.projects.length === 0 && listed.solutions.length === 0) {
      unknown.push({ dir, manifest: dir, reason: "no project or solution file where the config's include points" });
    }
    listed.projects.forEach(enqueue);
    for (const solution of listed.solutions) {
      const got = tryRead(reader, solution);
      const read = got.error ? { unknown: got.error } : readSolution(got.text, solution);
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
    out[component.dir] = {
      build: `dotnet build ${component.manifest}`,
      lint: `dotnet format ${component.manifest} --verify-no-changes`,
      test: `dotnet test ${component.manifest}`,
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
