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

/** The runtime packages of a v2 or v3 lockfile, as `name@version`: no root, dev or link entry. */
export function lockRuntimePackages(lock) {
  if (!lock || typeof lock !== "object" || typeof lock.packages !== "object" || lock.packages === null) {
    throw new Error("package-lock.json has no packages map (lockfileVersion 2 or 3 is needed)");
  }
  const packages = new Set();
  for (const [key, entry] of Object.entries(lock.packages)) {
    if (key === "" || entry?.dev === true || entry?.devOptional === true || entry?.link === true) continue;
    const name = typeof entry?.name === "string" ? entry.name : key.slice(key.lastIndexOf("node_modules/") + 13);
    packages.add(id(name, entry?.version));
  }
  return packages;
}

/** The package names bundled in a tarball: paths under `node_modules/`. */
function bundledNames(paths) {
  const names = new Set();
  for (const path of paths) {
    const match = /^node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(path);
    if (match) names.add(match[1]);
  }
  return names;
}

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
  const components = new Set((sbom.components ?? []).map((c) => id(c?.name, c?.version)));
  if (noRuntimeDependencies && components.size > 0) {
    problems.push(`it lists ${components.size} component(s); this package has no runtime dependencies`);
  }
  let runtime;
  try {
    runtime = lockRuntimePackages(lock);
  } catch (error) {
    return [...problems, error.message];
  }
  const missing = [...runtime].filter((entry) => !components.has(entry));
  const extra = [...components].filter((entry) => !runtime.has(entry));
  if (missing.length > 0) problems.push(`it lacks ${missing.length} runtime package(s) of the lockfile`);
  if (extra.length > 0) problems.push(`it lists ${extra.length} package(s) the lockfile has no runtime entry for`);
  const names = new Set([...components].map((entry) => entry.slice(0, entry.lastIndexOf("@"))));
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
