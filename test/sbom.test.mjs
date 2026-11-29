import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { checkSbom, lockRuntimePackages, sbomProblems } from "../src/sbom.mjs";

const pkg = { name: "p", version: "1.0.0", dependencies: { a: "^1.0.0" } };
const lock = {
  lockfileVersion: 3,
  packages: {
    "": { name: "p", version: "1.0.0" },
    "node_modules/a": { version: "1.2.0" },
    "node_modules/a/node_modules/@s/b": { version: "2.0.0" },
    "node_modules/aliased": { name: "real", version: "3.0.0" },
    "node_modules/dev": { version: "1.0.0", dev: true },
    "node_modules/opt": { version: "1.0.0", devOptional: true },
    "node_modules/linked": { link: true },
  },
};
const sbom = (components, component = { name: "p", version: "1.0.0" }) => ({
  bomFormat: "CycloneDX",
  specVersion: "1.5",
  metadata: { component },
  components,
});
const RUNTIME = [
  { name: "a", version: "1.2.0" },
  { name: "@s/b", version: "2.0.0" },
  { name: "real", version: "3.0.0" },
];

describe("SBOM accuracy", () => {
  it("takes the runtime packages of the lockfile: no root, dev or link entry", () => {
    assert.deepEqual([...lockRuntimePackages(lock)], ["a@1.2.0", "@s/b@2.0.0", "real@3.0.0"]);
    assert.throws(() => lockRuntimePackages({ lockfileVersion: 1, dependencies: {} }), /packages map/);
    assert.throws(() => lockRuntimePackages(null), /packages map/);
  });

  it("passes an SBOM that names the package and lists exactly the runtime packages", () => {
    assert.deepEqual(sbomProblems({ sbom: sbom(RUNTIME), pkg, lock }), []);
    const tarball = { paths: ["package.json", "index.js"], manifest: pkg };
    assert.deepEqual(checkSbom({ sbom: sbom(RUNTIME), pkg, lock, tarball }), {
      ok: true,
      detail: "names the package, 3 component(s), matches the lockfile and the tarball",
    });
    const none = { packages: { "": { name: "p", version: "1.0.0" } } };
    assert.ok(
      checkSbom({ sbom: sbom([]), pkg: { name: "p", version: "1.0.0" }, lock: none, noRuntimeDependencies: true }).ok
    );
  });

  it("fails a missing, extra or renamed component, and a wrong package", () => {
    const problems = (input) => sbomProblems({ pkg, lock, ...input });
    assert.deepEqual(problems({ sbom: {} }), ["it isn't a CycloneDX document"]);
    assert.match(problems({ sbom: sbom(RUNTIME.slice(1)) }).join(), /lacks 1 runtime package/);
    assert.match(problems({ sbom: sbom([...RUNTIME, { name: "x", version: "1" }]) }).join(), /lists 1 package/);
    assert.match(problems({ sbom: sbom(RUNTIME, { name: "p", version: "1.0.1" }) }).join(), /metadata\.component/);
    assert.match(problems({ sbom: { ...sbom([]), components: {} } }).join(), /aren't a list/);
    assert.match(problems({ sbom: sbom(RUNTIME), lock: {} }).join(), /packages map/);
  });

  it("identifies the package by its purl when npm 10 or 11 names the root component after the directory", () => {
    // npm 11.19.1 in a directory "fx", for the package "@sc/fixture": the name is the directory's.
    const scoped = { name: "@sc/fixture", version: "1.0.0" };
    const none = { packages: { "": scoped } };
    const npm11 = { "bom-ref": "@sc/fixture@1.0.0", name: "fx", version: "1.0.0", purl: "pkg:npm/%40sc/fixture@1.0.0" };
    const tarball = { paths: ["package.json"], manifest: scoped };
    assert.deepEqual(sbomProblems({ sbom: sbom([], npm11), pkg: scoped, lock: none, tarball }), []);
    const plain = { name: "tmp-1", version: "1.0.0", purl: "pkg:npm/p@1.0.0" };
    assert.deepEqual(sbomProblems({ sbom: sbom(RUNTIME, plain), pkg, lock }), []);
    // The purl of another package, or of another version, still fails; so does a bom-ref alone.
    for (const component of [
      { ...npm11, purl: "pkg:npm/%40sc/other@1.0.0" },
      { ...npm11, purl: "pkg:npm/%40sc/fixture@1.0.1" },
      { ...npm11, version: "1.0.1" },
      { name: "fx", version: "1.0.0", "bom-ref": "@sc/fixture@1.0.0" },
    ]) {
      const problems = sbomProblems({ sbom: sbom([], component), pkg: scoped, lock: none, tarball }).join();
      assert.match(problems, /doesn't name the package\.json name and version/);
      assert.match(problems, /tarball's package/);
    }
    assert.match(sbomProblems({ sbom: sbom([], npm11), pkg: {}, lock: none }).join(), /metadata\.component/);
  });

  it("fails a declared or bundled dependency the SBOM leaves out, and a tarball of another package", () => {
    const empty = { packages: { "": {} } };
    assert.match(sbomProblems({ sbom: sbom([]), pkg, lock: empty }).join(), /lacks 1 declared dependenc/);
    const bundled = {
      paths: ["package.json", "node_modules/@s/c/index.js"],
      manifest: { name: "p", version: "1.0.0" },
    };
    assert.match(
      sbomProblems({ sbom: sbom([]), pkg: bundled.manifest, lock: empty, tarball: bundled }).join(),
      /lacks 1 package\(s\) bundled/
    );
    const other = { paths: [], manifest: { name: "q", version: "1.0.0" } };
    assert.match(sbomProblems({ sbom: sbom(RUNTIME), pkg, lock, tarball: other }).join(), /tarball's package/);
    assert.match(sbomProblems({ sbom: sbom(RUNTIME), pkg, lock, tarball: { paths: [] } }).join(), /no package\.json/);
  });

  it("holds a package with no runtime dependencies to an empty component list", () => {
    const verdict = checkSbom({ sbom: sbom(RUNTIME), pkg, lock, noRuntimeDependencies: true });
    assert.equal(verdict.ok, false);
    assert.match(verdict.detail, /lists 3 component\(s\); this package has no runtime dependencies/);
  });
});
