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

  it("rejects a lockfile whose packages aren't a map with a root entry", () => {
    for (const bad of [
      { lockfileVersion: 3, packages: [] },
      { lockfileVersion: 3, packages: {} },
    ]) {
      assert.throws(() => lockRuntimePackages(bad), /packages map with a root entry/);
      const verdict = checkSbom({
        sbom: sbom([]),
        pkg: { name: "p", version: "1.0.0" },
        lock: bad,
        noRuntimeDependencies: true,
      });
      assert.equal(verdict.ok, false);
    }
  });

  it("identifies an aliased dependency by its purl, as npm 10, 11 and 12 write it", () => {
    // `"aliased": "npm:real@3.0.0"`: npm 10 and 11 name the component "aliased", npm 12 "real"; the purl is real's.
    const manifest = { name: "p", version: "1.0.0", dependencies: { aliased: "npm:real@3.0.0" } };
    const aliasLock = { packages: { "": { name: "p" }, "node_modules/aliased": { name: "real", version: "3.0.0" } } };
    const purl = "pkg:npm/real@3.0.0";
    for (const name of ["aliased", "real"]) {
      assert.deepEqual(
        sbomProblems({ sbom: sbom([{ name, version: "3.0.0", purl }]), pkg: manifest, lock: aliasLock }),
        [],
        name
      );
    }
    // A purl of another package, or of another version than the component's, doesn't stand in for it.
    const wrong = sbomProblems({
      sbom: sbom([{ name: "aliased", version: "3.0.0", purl: "pkg:npm/other@3.0.0" }]),
      pkg: manifest,
      lock: aliasLock,
    }).join();
    assert.match(wrong, /lacks 1 runtime package/);
    const skew = sbomProblems({
      sbom: sbom([{ name: "aliased", version: "3.0.0", purl: "pkg:npm/real@9.9.9" }]),
      pkg: manifest,
      lock: aliasLock,
    }).join();
    assert.match(skew, /lacks 1 runtime package/);
    // The component's name doesn't prove an installed name: with `real` declared but installed only
    // as `aliased`, a component named `real` with real's purl leaves `real` undeclared.
    const declaresReal = { name: "p", version: "1.0.0", dependencies: { real: "^3.0.0" } };
    const misnamed = sbomProblems({
      sbom: sbom([{ name: "real", version: "3.0.0", purl }]),
      pkg: declaresReal,
      lock: aliasLock,
    });
    assert.deepEqual(misnamed, ["it lacks 1 declared dependenc(y/ies)"]);
    const broken = sbomProblems({
      sbom: sbom([{ name: "real", version: "3.0.0", purl: "pkg:npm/%E0%A4%A@3.0.0" }]),
      pkg: manifest,
      lock: aliasLock,
    });
    assert.deepEqual(broken, [], "a malformed purl falls back to the name");
    // Scoped purls are decoded.
    const scoped = { packages: { "": {}, "node_modules/@s/b": { version: "2.0.0" } } };
    assert.deepEqual(
      sbomProblems({
        sbom: sbom([{ name: "b", version: "2.0.0", purl: "pkg:npm/%40s/b@2.0.0?x=1" }]),
        pkg: { name: "p", version: "1.0.0" },
        lock: scoped,
      }),
      []
    );
  });

  it("checks packages bundled at every node_modules level", () => {
    const nested = {
      paths: ["package.json", "node_modules/a/index.js", "node_modules/a/node_modules/@s/b/index.js"],
      manifest: { name: "p", version: "1.0.0" },
    };
    const onlyA = { packages: { "": {}, "node_modules/a": { version: "1.0.0" } } };
    const problems = sbomProblems({
      sbom: sbom([{ name: "a", version: "1.0.0" }]),
      pkg: nested.manifest,
      lock: onlyA,
      tarball: nested,
    });
    assert.match(problems.join(), /lacks 1 package\(s\) bundled in the tarball/);
    const both = { packages: { ...onlyA.packages, "node_modules/a/node_modules/@s/b": { version: "2.0.0" } } };
    const components = [
      { name: "a", version: "1.0.0" },
      { name: "@s/b", version: "2.0.0" },
    ];
    assert.deepEqual(sbomProblems({ sbom: sbom(components), pkg: nested.manifest, lock: both, tarball: nested }), []);
  });

  it("fails a nested component inventory instead of counting it as none", () => {
    const none = { packages: { "": {} } };
    const pkg0 = { name: "p", version: "1.0.0" };
    const underRoot = sbom([], { name: "p", version: "1.0.0", components: [{ name: "x", version: "1" }] });
    const underComponent = sbom([{ name: "a", version: "1.2.0", components: [{ name: "x", version: "1" }] }]);
    for (const document of [underRoot, underComponent]) {
      const verdict = checkSbom({ sbom: document, pkg: pkg0, lock: none, noRuntimeDependencies: true });
      assert.equal(verdict.ok, false);
      assert.match(verdict.detail, /nests components/);
    }
    assert.ok(checkSbom({ sbom: sbom([], { name: "p", version: "1.0.0", components: [] }), pkg: pkg0, lock: none }).ok);
  });

  it("holds a package with no runtime dependencies to an empty component list", () => {
    const verdict = checkSbom({ sbom: sbom(RUNTIME), pkg, lock, noRuntimeDependencies: true });
    assert.equal(verdict.ok, false);
    assert.match(verdict.detail, /lists 3 component\(s\); this package has no runtime dependencies/);
  });
});
