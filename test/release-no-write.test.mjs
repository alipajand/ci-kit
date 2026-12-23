/**
 * `ci-kit release check | verify | verify-upgrade` can't write: run each with the real
 * dependencies (no injection), record every HTTP request, every git, npm and gh process and every
 * ref, and assert that nothing could have created a tag, moved a ref, published a package or
 * uploaded a release asset.
 */

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { gzipSync } from "node:zlib";
import { runRelease } from "../src/commands.mjs";
import { READ_ONLY_GIT } from "../src/release.mjs";

const SIGNATURE = readFileSync(join(import.meta.dirname, "fixtures", "release", "v1.3.1.sig"), "utf8");
const OWNER = "63DFB662BD99D9B0D42497BFC64162BF1DC9041E";
const REPO = "o/r";
const TAG = "v1.0.0";
const COMMIT = "c".repeat(40);
const OLD = "b".repeat(40);
const GIT_ENV = {
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
};
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const which = (name) => execFileSync("sh", ["-c", `command -v ${name}`], { encoding: "utf8" }).trim();

function tarball(manifest) {
  const body = Buffer.from(JSON.stringify(manifest));
  const header = Buffer.alloc(512);
  header.write("package/package.json", 0);
  header.write(`${body.length.toString(8).padStart(11, "0")}\0`, 124);
  header.write("0", 156);
  header.write("ustar\0", 257);
  return gzipSync(Buffer.concat([header, body, Buffer.alloc((512 - (body.length % 512)) % 512), Buffer.alloc(1024)]));
}

const SBOM = {
  bomFormat: "CycloneDX",
  specVersion: "1.5",
  metadata: { component: { name: "fixture", version: "1.0.0" } },
  components: [],
};

/** GitHub as the API answers for a published, signed, immutable release. Keyed by path and query. */
function github() {
  const manifest = { name: "fixture", version: "1.0.0", files: ["lib/"] };
  const lock = { lockfileVersion: 3, packages: { "": { name: "fixture", version: "1.0.0" } } };
  const sbom = SBOM;
  const files = {
    "fixture-1.0.0.tgz": tarball(manifest),
    "fixture-1.0.0.cdx.json": Buffer.from(JSON.stringify(sbom)),
  };
  files.SHA256SUMS = Buffer.from(
    Object.entries(files)
      .map(([name, bytes]) => `${sha256(bytes)}  ${name}\n`)
      .join("")
  );
  const names = Object.keys(files);
  const file = (text) => ({ type: "file", encoding: "base64", content: Buffer.from(text).toString("base64") });
  const json = {
    [`/repos/${REPO}/git/ref/tags/${TAG}`]: { object: { type: "tag", sha: "1".repeat(40) } },
    [`/repos/${REPO}/git/tags/${"1".repeat(40)}`]: {
      object: { type: "commit", sha: COMMIT },
      verification: { verified: true, reason: "valid", signature: SIGNATURE },
    },
    [`/repos/${REPO}/compare/${COMMIT}...main`]: { status: "identical" },
    [`/repos/${REPO}/releases/tags/${TAG}`]: {
      tag_name: TAG,
      draft: false,
      immutable: true,
      assets: names.map((name, i) => ({ id: i + 1, name, digest: `sha256:${sha256(files[name])}` })),
    },
    [`/repos/${REPO}/actions/workflows/release.yml/runs?event=push&head_sha=${COMMIT}&per_page=20`]: {
      workflow_runs: [{ id: 1, head_branch: TAG, path: ".github/workflows/release.yml", conclusion: "success" }],
    },
    [`/repos/${REPO}/contents/package-lock.json?ref=${COMMIT}`]: file(JSON.stringify(lock)),
    [`/repos/${REPO}/tags?per_page=100&page=1`]: [
      { name: TAG, commit: { sha: COMMIT } },
      { name: "v0.9.0", commit: { sha: OLD } },
    ],
    [`/repos/${REPO}/compare/${OLD}...${COMMIT}`]: { status: "ahead", ahead_by: 1 },
    [`/repos/${REPO}/contents/.github/release-signers?ref=${OLD}`]: file(`${OWNER}\n`),
  };
  return (url, init) => {
    const { hostname, pathname, search } = new URL(url);
    if (hostname === "release-assets.githubusercontent.com")
      return new Response(files[names[Number(pathname.slice(1)) - 1]]);
    const asset = /^\/repos\/o\/r\/releases\/assets\/(\d+)$/.exec(pathname);
    if (asset) {
      return new Response(null, {
        status: 302,
        headers: { location: `https://release-assets.githubusercontent.com/${asset[1]}` },
      });
    }
    const answer = json[pathname + search];
    return answer === undefined ? Response.json({ message: "Not Found" }, { status: 404 }) : Response.json(answer);
  };
}

// The recording wrappers are #!/bin/sh scripts named git, npm and gh. Windows starts only .exe
// and .com files from PATH (and ci-kit starts npm through npm-cli.js there), so the commands
// would bypass them and nothing would be recorded. The commands' code is the same on every
// platform; this runs on Linux and macOS.
const POSIX_ONLY = process.platform === "win32" && "the recording wrappers are POSIX shell scripts";

describe("ci-kit release can't write", { skip: POSIX_ONLY }, () => {
  let dir;
  let root;
  let log;
  let git;
  const saved = {};
  const requests = [];

  before(() => {
    dir = mkdtempSync(join(tmpdir(), "ci-kit-no-write-"));
    root = join(dir, "work");
    log = join(dir, "calls.log");
    // Logging wrappers for every program the commands may start, ahead of the real ones on PATH.
    const bin = join(dir, "bin");
    mkdirSync(bin);
    for (const [name, real] of [
      ["git", which("git")],
      ["npm", which("npm")],
      ["gh", null],
    ]) {
      const record = `{ printf '%s' ${name}; for a in "$@"; do printf '\\t%s' "$a"; done; printf '\\n'; } >> '${log}'`;
      // The fake gh answers as gh attestation verify --format json does for a good attestation.
      const statement = (type, predicate) =>
        JSON.stringify([{ verificationResult: { statement: { predicateType: type, predicate } } }]);
      const answer = [
        `case "$*" in *cyclonedx*) printf '%s' '${statement("https://cyclonedx.org/bom", SBOM)}';;`,
        `*) printf '%s' '${statement("https://slsa.dev/provenance/v1", {})}';; esac`,
      ].join(" ");
      writeFileSync(join(bin, name), `#!/bin/sh\n${record}\n${real ? `exec '${real}' "$@"` : answer}\n`);
      chmodSync(join(bin, name), 0o755);
    }

    mkdirSync(join(root, "lib"), { recursive: true });
    mkdirSync(join(root, ".github"));
    const pkg = { name: "fixture", version: "1.0.0", files: ["lib/"], repository: "github:o/r" };
    writeFileSync(join(root, "package.json"), `${JSON.stringify(pkg, null, 2)}\n`);
    writeFileSync(
      join(root, "package-lock.json"),
      `${JSON.stringify({ name: "fixture", version: "1.0.0", lockfileVersion: 3, requires: true, packages: { "": { name: "fixture", version: "1.0.0" } } }, null, 2)}\n`
    );
    writeFileSync(join(root, "lib", "index.js"), "export default 1;\n");
    writeFileSync(join(root, "CHANGELOG.md"), "# Changelog\n\n## 1.0.0 (2026-11-28)\n\n- First.\n");
    writeFileSync(join(root, "README.md"), "uses: o/r/plan@<sha> # v1.0.0\n");
    writeFileSync(join(root, ".github", "release-signers"), `${OWNER}\n`);
    git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", env: { ...process.env, ...GIT_ENV } });
    git("init", "-q", "-b", "main");
    git("config", "commit.gpgsign", "false");
    git("config", "user.signingkey", OWNER.slice(-16));
    git("add", ".");
    git("commit", "-qm", "1.0.0");

    for (const key of ["PATH", ...Object.keys(GIT_ENV), "GITHUB_API_URL"]) saved[key] = process.env[key];
    Object.assign(process.env, GIT_ENV, { PATH: `${bin}:${process.env.PATH}` });
    delete process.env.GITHUB_API_URL;
    saved.fetch = globalThis.fetch;
    const answer = github();
    globalThis.fetch = async (url, init = {}) => {
      requests.push({
        url: String(url),
        method: init.method ?? "GET",
        body: init.body,
        auth: init.headers?.authorization,
      });
      return answer(String(url), init);
    };
  });

  after(() => {
    globalThis.fetch = saved.fetch;
    for (const [key, value] of Object.entries(saved)) {
      if (key === "fetch") continue;
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  });

  /** Every ref, the reflog, HEAD, the index and the work tree. */
  const snapshot = () => ({
    refs: git("for-each-ref", "--format=%(refname) %(objectname)"),
    reflog: git("reflog", "--format=%H %gs"),
    head: git("rev-parse", "HEAD"),
    symbolic: spawnSync("git", ["symbolic-ref", "-q", "HEAD"], { cwd: root, encoding: "utf8" }).stdout,
    status: git("status", "--porcelain=v1", "--untracked-files=all", "--ignored"),
    commits: git("rev-list", "--all", "--count"),
    config: git("config", "--local", "--list"),
  });

  /** The calls the wrappers logged since the last read, as [program, ...args]. */
  let seen = 0;
  const calls = () => {
    const lines = readFileSync(log, "utf8").split("\n").filter(Boolean);
    const fresh = lines.slice(seen).map((line) => line.split("\t"));
    seen = lines.length;
    return fresh;
  };

  const run = async (argv) => {
    const out = [];
    const code = await runRelease({
      argv,
      root,
      env: { GITHUB_TOKEN: "test-token" },
      out: (line) => out.push(line),
      writeSummary: () => {},
    });
    return { code, text: out.join("\n") };
  };

  const assertReadOnly = (programs) => {
    for (const [program, ...args] of programs) {
      if (program === "git") {
        // Global options first: --no-replace-objects, then -c core.fsmonitor=false where it is set,
        // then only options that turn a filter driver off.
        assert.equal(args[0], "--no-replace-objects", `git ${args.join(" ")}`);
        let global = 1;
        for (; args[global] === "-c"; global += 2) {
          if (global === 1) assert.equal(args[2], "core.fsmonitor=false", `git ${args.join(" ")}`);
          else assert.match(args[global + 1], /^filter\..*\.(?:clean=|process=|required=false)$/s);
        }
        if (args[global] === "--no-literal-pathspecs") global++;
        const sub = args[global];
        assert.ok(READ_ONLY_GIT.includes(sub), `git ${args.join(" ")}`);
        // config: one value, or the names git status's filter drivers are found by (#147).
        if (sub === "config" && args.at(-2) !== "--get") {
          assert.deepEqual(args.slice(global), ["config", "--list", "--name-only", "-z"]);
        }
      } else if (program === "npm") {
        assert.ok(["pack", "sbom"].includes(args[0]), `npm ${args.join(" ")}`);
        assert.ok(args.includes("--offline"), `npm ${args.join(" ")}`);
        if (args[0] === "pack") assert.ok(args.includes("--ignore-scripts"), `npm ${args.join(" ")}`);
      } else {
        assert.equal(program, "gh");
        assert.deepEqual(args.slice(0, 2), ["attestation", "verify"]);
      }
    }
    for (const request of requests) {
      assert.equal(request.method, "GET", request.url);
      assert.equal(request.body, undefined, request.url);
      assert.ok(
        ["api.github.com", "release-assets.githubusercontent.com"].includes(new URL(request.url).hostname),
        request.url
      );
    }
  };

  it("release check runs only read-only git and offline npm pack and sbom, and calls no network", async () => {
    const before = snapshot();
    calls();
    const { code, text } = await run(["check"]);
    assert.equal(code, 0, text);
    const programs = calls();
    assert.ok(programs.some(([p, a]) => p === "npm" && a === "pack"));
    assert.ok(programs.some(([p, a]) => p === "npm" && a === "sbom"));
    assert.ok(!programs.some(([p]) => p === "gh"));
    assertReadOnly(programs);
    assert.equal(requests.length, 0);
    assert.deepEqual(snapshot(), before);
  });

  it("release verify only reads: GET requests, gh attestation verify, read-only git", async () => {
    const before = snapshot();
    calls();
    const { code, text } = await run(["verify", "--tag", TAG]);
    assert.equal(code, 0, text);
    const programs = calls();
    assert.equal(programs.filter(([p]) => p === "gh").length, 2);
    assert.ok(requests.length > 0);
    assertReadOnly(programs);
    // The token goes to the API only, never to the asset storage the download is redirected to.
    const storage = requests.filter((r) => new URL(r.url).hostname === "release-assets.githubusercontent.com");
    assert.equal(storage.length, 3);
    for (const request of storage) assert.equal(request.auth, undefined);
    for (const request of requests.filter((r) => !storage.includes(r))) assert.equal(request.auth, "Bearer test-token");
    assert.deepEqual(snapshot(), before);
  });

  it("release verify-upgrade only reads too", async () => {
    const before = snapshot();
    calls();
    requests.length = 0;
    const { code, text } = await run(["verify-upgrade", "--from", OLD, "--to", COMMIT]);
    assert.equal(code, 0, text);
    assertReadOnly(calls());
    assert.ok(requests.some((r) => r.url.endsWith(`/compare/${OLD}...${COMMIT}`)));
    assert.deepEqual(snapshot(), before);
  });

  it("has no code path that sends anything but a GET, or starts another program", () => {
    const source = (file) => readFileSync(join(import.meta.dirname, "..", "src", file), "utf8");
    const github = source("github.mjs");
    // github.mjs also has POST and PATCH, for the protected verifier's check run. The release
    // commands reach neither: `api` is a GET with no body (its `options` carry only a signal and an observer), and `downloadAsset` sends no method or body.
    assert.match(
      github,
      /\nexport const api = \(path, token = process\.env\.GITHUB_TOKEN, options = \{\}\) =>\n  request\("GET", path, token, undefined, options\);\n/
    );
    const download = github.slice(github.indexOf("export async function downloadAsset("));
    assert.doesNotMatch(download.slice(0, download.indexOf("\n}\n")), /\bmethod\s*:|\bbody\s*:/);
    const verify = source("release-verify.mjs");
    // So the import line below is all of github.mjs it can use: no apiPost, apiPatch or verifierApi.
    assert.doesNotMatch(verify, /\b(apiPost|apiPatch|verifierApi)\b/);
    assert.doesNotMatch(verify, /node:(child_process|https?|http2|net|tls|dgram|dns)\b|\bfetch\(/);
    assert.match(
      verify,
      /import \{ api, downloadAsset, ghAttestationVerify, readFileAtCommit \} from "\.\/github\.mjs";/
    );
    // It writes two files, both into its own temporary directory, for gh: the downloaded tarball
    // and the downloaded Sigstore bundle.
    assert.deepEqual(verify.match(/\bwriteFileSync\([^)]*\)/g), [
      "writeFileSync(file, tarballBytes)",
      "writeFileSync(bundle, bundleBytes)",
    ]);
  });
});
