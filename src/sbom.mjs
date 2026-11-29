/**
 * Is a CycloneDX SBOM accurate? It must describe the package (its version, and its name or package
 * URL, the same as the packed package.json), and its components must be exactly the runtime packages of
 * package-lock.json, which must in turn cover every dependency the packed package.json declares
 * and every package bundled in the tarball. `noRuntimeDependencies` adds the rule ci-kit holds
 * itself to: no component at all.
 *
 * Shared by `ci-kit release check` (local readiness), `ci-kit release verify` (the published SBOM
 * against the published tarball) and the release workflow (the SBOM it is about to attach). Pure.
 */

const DECLARED = ["dependencies", "optionalDependencies", "bundleDependencies", "bundledDependencies"];

const id = (name, version) => `${name}@${version}`;

/** The package URL npm gives a package: `pkg:npm/%40scope/name@version`. */
const purl = (name, version) =>
  `pkg:npm/${String(name).split("/").map(encodeURIComponent).join("/")}@${encodeURIComponent(version)}`;

/**
 * Does the SBOM's root component describe the package `name@version`? The version must match, and
 * so must the name or the package URL: npm 10 and 11 name the root component after the directory
 * the SBOM was made in (a temporary one, in the release workflow), and only npm 12 uses the package
 * name. The purl carries the package name in every version.
 */
function describes(root, name, version) {
  if (typeof name !== "string" || typeof version !== "string" || root.version !== version) return false;
  return root.name === name || root.purl === purl(name, version);
}

/**
 * The runtime entries of a v2 or v3 lockfile: no root, dev or link entry. Each has the name it is
 * installed under (the `node_modules/<name>` of its key, an alias for an aliased dependency) and its
 * identity, `name@version` of the package it really is (the entry's `name` for an alias).
 */
export function lockRuntimeEntries(lock) {
  const packages = lock?.packages;
  if (!packages || typeof packages !== "object" || Array.isArray(packages) || !Object.hasOwn(packages, "")) {
    throw new Error("package-lock.json has no packages map with a root entry (lockfileVersion 2 or 3 is needed)");
  }
  const entries = [];
  for (const [key, entry] of Object.entries(packages)) {
    if (key === "" || entry?.dev === true || entry?.devOptional === true || entry?.link === true) continue;
    const installed = key.slice(key.lastIndexOf("node_modules/") + 13);
    const name = typeof entry?.name === "string" ? entry.name : installed;
    entries.push({ installed, id: id(name, entry?.version) });
  }
  return entries;
}

/** The runtime packages of a v2 or v3 lockfile, as `name@version` of the real package. */
export const lockRuntimePackages = (lock) => new Set(lockRuntimeEntries(lock).map((entry) => entry.id));

/**
 * A component's identity, `name@version` of the package it is. npm 10 and 11 name an aliased
 * dependency's component after the alias and npm 12 after the real package; the package URL names
 * the real package in all of them, so it decides when it agrees with the version.
 */
function componentId(component) {
  const match = /^pkg:npm\/([^?#]+)@([^@/?#]+)(?:[?#].*)?$/.exec(component?.purl ?? "");
  if (match) {
    try {
      const name = match[1].split("/").map(decodeURIComponent).join("/");
      const version = decodeURIComponent(match[2]);
      if (version === component.version) return id(name, version);
    } catch {
      // A malformed escape: fall back to the name, which then has to match on its own.
    }
  }
  return id(component?.name, component?.version);
}

/** The package names bundled in a tarball, at every `node_modules/` level, scoped ones included. */
function bundledNames(paths) {
  const names = new Set();
  for (const path of paths) {
    for (const match of path.matchAll(/(?<=^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)(?=\/)/g)) names.add(match[1]);
  }
  return names;
}

/** Whether a CycloneDX component nests other components. */
const nests = (component) => Array.isArray(component?.components) && component.components.length > 0;

/**
 * The problems with `sbom` for the package `pkg` (package.json), checked against `lock`
 * (package-lock.json) and, when given, `tarball` (`readTarball`'s `{ paths, manifest }`). An empty
 * list means it is accurate.
 */
export function sbomProblems({ sbom, pkg, lock, tarball, noRuntimeDependencies = false }) {
  const problems = [];
  if (sbom?.bomFormat !== "CycloneDX" || typeof sbom?.specVersion !== "string") {
    return ["it isn't a CycloneDX document"];
  }
  const root = sbom.metadata?.component ?? {};
  if (!describes(root, pkg?.name, pkg?.version)) {
    problems.push("its metadata.component doesn't name the package.json name and version");
  }
  if (tarball) {
    if (!tarball.manifest) {
      problems.push("the tarball has no package.json");
    } else if (!describes(root, tarball.manifest.name, tarball.manifest.version)) {
      problems.push("its metadata.component doesn't name the tarball's package");
    }
  }
  if (!Array.isArray(sbom.components ?? [])) return [...problems, "its components aren't a list"];
  // npm sbom lists every package at the top level. A nested inventory would be counted as no
  // inventory, so it is a problem, not something to skip.
  if (nests(root) || (sbom.components ?? []).some(nests)) {
    problems.push("it nests components, which npm sbom doesn't: every package must be a top-level component");
  }
  const components = new Set((sbom.components ?? []).map(componentId));
  if (noRuntimeDependencies && components.size > 0) {
    problems.push(`it lists ${components.size} component(s); this package has no runtime dependencies`);
  }
  let entries;
  try {
    entries = lockRuntimeEntries(lock);
  } catch (error) {
    return [...problems, error.message];
  }
  const runtime = new Set(entries.map((entry) => entry.id));
  const missing = [...runtime].filter((entry) => !components.has(entry));
  const extra = [...components].filter((entry) => !runtime.has(entry));
  if (missing.length > 0) problems.push(`it lacks ${missing.length} runtime package(s) of the lockfile`);
  if (extra.length > 0) problems.push(`it lists ${extra.length} package(s) the lockfile has no runtime entry for`);
  // A declared or bundled dependency goes by the name it is installed under, an alias included,
  // and only a lockfile entry the SBOM lists proves that name. A component's own name doesn't: an
  // alias target's component is named `real` though nothing is installed as `real`.
  const names = new Set(entries.filter((entry) => components.has(entry.id)).map((entry) => entry.installed));
  const manifest = tarball?.manifest ?? pkg ?? {};
  const declared = new Set(
    DECLARED.flatMap((field) => {
      const value = manifest[field];
      return Array.isArray(value) ? value : Object.keys(value ?? {});
    })
  );
  const undeclared = [...declared].filter((name) => !names.has(name));
  if (undeclared.length > 0) {
    problems.push(`it lacks ${undeclared.length} declared dependenc(y/ies)`);
  }
  if (tarball) {
    const bundled = [...bundledNames(tarball.paths)].filter((name) => !names.has(name));
    if (bundled.length > 0) problems.push(`it lacks ${bundled.length} package(s) bundled in the tarball`);
  }
  return problems;
}

/** `sbomProblems` as a check result. */
export function checkSbom(input) {
  const problems = sbomProblems(input);
  const count = (input.sbom?.components ?? []).length;
  return problems.length === 0
    ? {
        ok: true,
        detail: `names the package, ${count} component(s), matches the lockfile${input.tarball ? " and the tarball" : ""}`,
      }
    : { ok: false, detail: problems.join("; ") };
}
