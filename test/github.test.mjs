import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  api,
  apiApp,
  apiBotUser,
  apiPatch,
  apiPost,
  apiUser,
  changedFilesBetween,
  codeBlock,
  downloadAsset,
  ghAttestationVerify,
  isolatedGitEnv,
  isTransient,
  meteredApi,
  readBlobAtCommit,
  readFileAtCommit,
  readFileViaApi,
  runContext,
  setOutputs,
} from "../src/github.mjs";
import { onDisk } from "./platform.mjs";
import { parseOutputFile } from "./runner.mjs";

/** A git repository with one commit holding `files`; returns its root and commit SHA. */
function repository(files) {
  const root = mkdtempSync(join(tmpdir(), "ci-kit-at-"));
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  git("init", "-q");
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  git("add", ".");
  git("-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-qm", "base");
  return { root, sha: git("rev-parse", "HEAD") };
}

/** Runs `body` with fetch replaced by `respond`, recording each requested URL and its headers. */
async function withFetch(respond, body) {
  const realFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, init) => {
    requests.push({ url: String(url), method: init?.method ?? "GET", headers: init?.headers ?? {} });
    return respond(String(url));
  };
  try {
    await body(requests);
  } finally {
    globalThis.fetch = realFetch;
  }
}

describe("meteredApi", () => {
  it("records each request's status, bytes, time and rate limit, never a token or a query value", async () => {
    const answers = [
      new Response(JSON.stringify({ sha: "a".repeat(40) }), {
        status: 200,
        headers: {
          "x-ratelimit-limit": "5000",
          "x-ratelimit-remaining": "4990",
          "x-ratelimit-used": "10",
          "x-ratelimit-reset": "1796146197",
          "x-ratelimit-resource": "core",
        },
      }),
      new Response(JSON.stringify({ message: "You have exceeded a secondary rate limit" }), {
        status: 403,
        headers: { "retry-after": "60", "x-ratelimit-resource": "Core; injected" },
      }),
    ];
    await withFetch(
      () => answers.shift(),
      async (requests) => {
        const meter = meteredApi();
        const first = await meter.get("/repos/o/r/git/trees/abc?recursive=1", "secret-token");
        assert.deepEqual(first, { sha: "a".repeat(40) });
        await assert.rejects(meter.get("/repos/o/r/git/blobs/abc", "secret-token"), /HTTP 403/);
        assert.equal(requests.length, 2);
        assert.equal(meter.records.length, 2);
        const [ok, limited] = meter.records;
        assert.deepEqual(
          { ...ok, ms: 0 },
          {
            path: "/repos/o/r/git/trees/abc",
            status: 200,
            bytes: JSON.stringify({ sha: "a".repeat(40) }).length,
            ms: 0,
            limit: 5000,
            remaining: 4990,
            used: 10,
            reset: 1796146197,
            resource: "core",
            retryAfter: null,
          }
        );
        assert.equal(limited.status, 403);
        assert.equal(limited.retryAfter, 60);
        assert.equal(limited.resource, null, "an unexpected header value isn't kept");
        assert.doesNotMatch(JSON.stringify(meter.records), /secret-token|recursive/);
      }
    );
  });

  it("refuses the paths api refuses", async () => {
    await assert.rejects(meteredApi().get("/users/x"), /unexpected API path/);
  });

  it("records a request whose body can't be read, keeping an error answer's status", async () => {
    // The status and headers arrive, then the connection drops in the body.
    const cut = (status) => {
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"sha":'));
          controller.error(Object.assign(new TypeError("terminated"), { cause: { code: "UND_ERR_SOCKET" } }));
        },
      });
      return new Response(body, { status, headers: { "x-ratelimit-remaining": "4000", "x-ratelimit-limit": "5000" } });
    };
    const answers = [cut(200), cut(404), new Response("", { status: 200 })];
    await withFetch(
      () => answers.shift(),
      async () => {
        const meter = meteredApi();
        const ok = await meter.get("/repos/o/r/git/blobs/abc").catch((error) => error);
        assert.equal(ok.network, true, "a 200 whose body was cut off is a network failure");
        assert.ok(isTransient(ok));
        const missing = await meter.get("/repos/o/r/git/blobs/def").catch((error) => error);
        assert.equal(missing.status, 404);
        assert.ok(!isTransient(missing));
        const empty = await meter.get("/repos/o/r/git/blobs/fed").catch((error) => error);
        assert.ok(empty instanceof SyntaxError, "an answer that isn't JSON is malformed, not transient");
        assert.ok(!isTransient(empty));
        assert.deepEqual(
          meter.records.map((record) => [record.status, record.bytes, record.remaining]),
          [
            [200, null, 4000],
            [404, null, 4000],
            [200, 0, null],
          ]
        );
      }
    );
  });

  it("passes its signal to fetch: a cancelled request rejects, recorded, and isn't transient", async () => {
    const realFetch = globalThis.fetch;
    const seen = [];
    globalThis.fetch = (url, init) =>
      new Promise((_, reject) => {
        seen.push(init.signal);
        init.signal.addEventListener("abort", () => reject(init.signal.reason));
      });
    try {
      const meter = meteredApi();
      const controller = new AbortController();
      const pending = meter.get("/repos/o/r/git/trees/abc", "t", { signal: controller.signal });
      controller.abort(new Error("deadline"));
      const error = await pending.catch((failure) => failure);
      assert.equal(error.message, "deadline");
      assert.equal(seen[0], controller.signal);
      assert.ok(!isTransient(error));
      assert.equal(meter.records.length, 1);
      assert.equal(meter.records[0].status, 0);
      // A network failure with no signal aborted is transient.
      globalThis.fetch = () => Promise.reject(new TypeError("fetch failed"));
      const network = await meter.get("/repos/o/r/git/trees/abc").catch((failure) => failure);
      assert.equal(network.network, true);
      assert.ok(isTransient(network));
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});

describe("github", () => {
  it("drops a malformed repository or pull request number from the run context", () => {
    const pr = (number) => ({ pull_request: { number, base: { ref: "main" } } });
    const env = { GITHUB_EVENT_NAME: "pull_request", GITHUB_REPOSITORY: "owner/repo" };
    assert.equal(runContext(env, pr(7)).prNumber, 7);
    assert.equal(runContext(env, pr(7)).repository, "owner/repo");
    for (const bad of ["7", 0, -1, 1.5, "../7", null]) {
      assert.equal(runContext(env, pr(bad)).prNumber, null, String(bad));
    }
    for (const bad of ["owner/repo/extra", "owner", "own er/repo", "owner/../x", "https://x/y"]) {
      assert.equal(runContext({ ...env, GITHUB_REPOSITORY: bad }, pr(7)).repository, "", bad);
    }
  });

  it("writes a value with line breaks as a heredoc: the runner reads it back whole, and it adds no key", () => {
    const dir = mkdtempSync(join(tmpdir(), "ci-kit-outputs-"));
    const saved = process.env.GITHUB_OUTPUT;
    process.env.GITHUB_OUTPUT = join(dir, "output");
    try {
      const reason = "first\nmode=full\r\nsecond\rjobs={}\n";
      setOutputs({ reason, mode: "impact" });
      const text = readFileSync(process.env.GITHUB_OUTPUT, "utf8");
      // Read as this platform's runner reads it: the file is framed for it (CR LF on Windows).
      assert.deepEqual(parseOutputFile(text, { windows: process.platform === "win32" }), [
        ["reason", reason],
        ["mode", "impact"],
      ]);
      assert.match(text, /^mode=impact\r?$/m);
    } finally {
      if (saved === undefined) delete process.env.GITHUB_OUTPUT;
      else process.env.GITHUB_OUTPUT = saved;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("prints the outputs outside Actions as plain lines, framed with LF on every platform", () => {
    const saved = process.env.GITHUB_OUTPUT;
    delete process.env.GITHUB_OUTPUT;
    const write = process.stdout.write;
    let printed = "";
    process.stdout.write = (chunk) => {
      printed += chunk;
      return true;
    };
    try {
      setOutputs({ mode: "impact", reason: "a\nb\r" });
    } finally {
      process.stdout.write = write;
      if (saved !== undefined) process.env.GITHUB_OUTPUT = saved;
    }
    const lines = printed.split("\n").slice(0, -1);
    assert.equal(lines[0], "mode=impact");
    assert.match(lines[1], /^reason<<ghadelimiter_[0-9a-f-]{36}$/);
    assert.deepEqual(lines.slice(2, 4), ["a", "b?"]);
    assert.ok(!printed.includes("\r"), "no CR reaches the terminal");
  });

  it("fences a code block so no line can close it", () => {
    assert.deepEqual(codeBlock(["a", "b"]), ["```", "a", "b", "```"]);
    assert.deepEqual(codeBlock([]), ["```", "```"]);
    const lines = ["ok", "x ``` y", "````", "![x](https://example.com/x.png)"];
    const block = codeBlock(lines);
    assert.equal(block[0], "`````");
    assert.equal(block.at(-1), "`````");
    // CommonMark: a closing fence is at least as long as the opening one, so no line of `lines` closes it.
    for (const line of lines) {
      assert.ok(!/^ {0,3}`{5,}\s*$/.test(line));
    }
  });

  it("returns changed file names verbatim: non-ASCII, spaces, tabs and newlines (#15)", () => {
    const { root, sha: base } = repository({ "a.ts": "a" });
    const names = onDisk(["apps/api/\u00e4.ts", "docs/ a b .md", "x\ty.md", "new\nline.md", "\u65e5\u672c.md"]);
    for (const name of names) {
      mkdirSync(join(root, name, ".."), { recursive: true });
      writeFileSync(join(root, name), "x");
    }
    const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
    git("add", ".");
    git("-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-qm", "names");
    const head = git("rev-parse", "HEAD");
    assert.deepEqual(changedFilesBetween(root, base, head).sort(), [...names].sort());
    assert.deepEqual(changedFilesBetween(root, base, head, { threeDot: true }).sort(), [...names].sort());
  });

  // #106, P5: a symbolic link's blob is its target path. Both git readers refuse it by its mode.
  it("refuses a symbolic link at the path in both git readers, never reading its target as text", async () => {
    const { root } = repository({ "package.json": "{}" });
    const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
    for (const [path, target] of [
      [".github/ci-kit.json", '{"jobs":{}}'],
      ["app/package.json", "../package.json"],
    ]) {
      const blob = execFileSync("git", ["hash-object", "-w", "--stdin"], {
        cwd: root,
        input: target,
        encoding: "utf8",
      }).trim();
      git("update-index", "--add", "--cacheinfo", `120000,${blob},${path}`);
    }
    git("-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-qm", "links");
    const sha = git("rev-parse", "HEAD");
    // `notAFile` marks the refusal as a confirmed answer, apart from a read that failed.
    const link = (error) => /is a symbolic link/.test(error.message) && error.notAFile === true;
    await assert.rejects(readFileAtCommit({ root, sha, path: ".github/ci-kit.json" }), link);
    assert.throws(() => readBlobAtCommit(root, sha, "app/package.json"), link);
    assert.equal(readBlobAtCommit(root, sha, "package.json"), "{}");
    assert.equal(readBlobAtCommit(root, sha, "missing.json"), null);
  });

  // #27: git checks a tree or commit it parses against its id, but returns a blob's bytes unchecked.
  it("refuses a blob whose bytes don't match its id in both git readers, and reads non-ASCII text as before", async () => {
    const { root } = repository({ "package.json": '{"name":"a"}', "raw.txt": "caf\u00e9" });
    const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
    const sha = git("rev-parse", "HEAD");
    // Control: the committed bytes read back, through both readers.
    assert.equal(readBlobAtCommit(root, sha, "package.json"), '{"name":"a"}');
    assert.equal((await readFileAtCommit({ root, sha, path: "package.json" })).text, '{"name":"a"}');
    assert.equal(readBlobAtCommit(root, sha, "raw.txt"), "caf\u00e9");
    const oid = git("rev-parse", `${sha}:package.json`);
    const forged = execFileSync("git", ["hash-object", "-w", "--stdin"], {
      cwd: root,
      input: '{"name":"b"}',
      encoding: "utf8",
    }).trim();
    const object = (id) => join(root, ".git", "objects", id.slice(0, 2), id.slice(2));
    chmodSync(object(oid), 0o644);
    copyFileSync(object(forged), object(oid));
    // git itself returns the forged bytes under the committed id.
    assert.equal(git("cat-file", "blob", oid), '{"name":"b"}');
    const mismatch = /doesn't match its blob id/;
    assert.throws(() => readBlobAtCommit(root, sha, "package.json"), mismatch);
    await assert.rejects(readFileAtCommit({ root, sha, path: "package.json" }), mismatch);
  });

  it("isolatedGitEnv drops every GIT_* variable, whatever its case, and turns off lazy fetch and prompts", () => {
    const env = isolatedGitEnv({
      PATH: "/bin",
      GIT_DIR: "/x",
      git_object_directory: "/y",
      GIT_CONFIG_COUNT: "1",
      HOME: "/h",
    });
    assert.deepEqual(env, { PATH: "/bin", HOME: "/h", GIT_NO_LAZY_FETCH: "1", GIT_TERMINAL_PROMPT: "0" });
  });

  // CodeRabbit on #133: the mode lookup reads the path literally, as cat-file does.
  it("reads a regular file whose path has pathspec magic in it, and still refuses a link there", () => {
    const { root } = repository({ "package.json": "{}" });
    const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
    const blob = (text) =>
      execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: root, input: text, encoding: "utf8" }).trim();
    // Git for Windows refuses these names in its own index (core.protectNTFS), but a commit made
    // elsewhere holds them, and the reader only reads the tree.
    const add = (entry) => git("-c", "core.protectNTFS=false", "update-index", "--add", "--cacheinfo", entry);
    add(`100644,${blob('{"name":"colon"}')},:x/package.json`);
    add(`100644,${blob('{"name":"star"}')},a*/package.json`);
    add(`120000,${blob("../package.json")},:l/package.json`);
    git("-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-qm", "magic");
    const sha = git("rev-parse", "HEAD");
    assert.equal(readBlobAtCommit(root, sha, ":x/package.json"), '{"name":"colon"}');
    assert.equal(readBlobAtCommit(root, sha, "a*/package.json"), '{"name":"star"}');
    assert.throws(() => readBlobAtCommit(root, sha, ":l/package.json"), /is a symbolic link/);
  });

  // CodeRabbit on #133: a gitlink whose commit isn't in the clone is a submodule, not a missing file.
  it("refuses a submodule at the path whether or not its commit is in the clone", () => {
    const { root } = repository({ "package.json": "{}" });
    const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
    git("update-index", "--add", "--cacheinfo", `160000,${"e".repeat(40)},app/package.json`);
    git("update-index", "--add", "--cacheinfo", `160000,${git("rev-parse", "HEAD")},web/package.json`);
    git(
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@example.com",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-qm",
      "gitlinks"
    );
    const sha = git("rev-parse", "HEAD");
    const submodule = (error) => /isn't a file/.test(error.message) && error.notAFile === true;
    assert.throws(() => readBlobAtCommit(root, sha, "app/package.json"), submodule);
    assert.throws(() => readBlobAtCommit(root, sha, "web/package.json"), submodule);
    assert.equal(readBlobAtCommit(root, sha, "app/other.json"), null);
    assert.equal(readBlobAtCommit(root, sha, "package.json/x"), null);
  });

  it("ignores replace refs, so nothing written to the clone can swap the config git reads (#15)", async () => {
    const { root, sha } = repository({ ".github/ci-kit.json": '{"version":1,"jobs":{"a":{}}}' });
    const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
    const real = git("rev-parse", `${sha}:.github/ci-kit.json`);
    const fake = execFileSync("git", ["hash-object", "-w", "--stdin"], {
      cwd: root,
      input: "{}",
      encoding: "utf8",
    }).trim();
    git("replace", real, fake);
    assert.equal(git("cat-file", "blob", `${sha}:.github/ci-kit.json`), "{}");
    assert.deepEqual(await readFileAtCommit({ root, sha, path: ".github/ci-kit.json" }), {
      text: '{"version":1,"jobs":{"a":{}}}',
      via: "git",
      blob: real,
    });
  });

  it("passes only full commit SHAs to git diff", () => {
    const sha = "c".repeat(40);
    for (const bad of ["", null, undefined, "0".repeat(40), "--output=/tmp/x", "HEAD", "abc123", `${sha} x`]) {
      assert.equal(changedFilesBetween("/nonexistent", bad, sha), null, String(bad));
      assert.equal(changedFilesBetween("/nonexistent", sha, bad), null, String(bad));
    }
  });

  it("refuses an API path outside /repos/<owner>/<name>/ before any request", async () => {
    for (const bad of [
      "/user",
      "//evil.example/repos/a/b/pulls/1",
      "/repos/a/b/../../user",
      "/repos/a/b/pulls/1#x",
      "/repos/a b/c/pulls/1",
      "/repos/a/b/pulls/1?x=<y>",
      "/repos/a/b/./pulls",
      `/repos/a/b/compare/${"c".repeat(40)}...main/../../user`,
      "/repos/a/b/contents/..",
      "/repos/a/b/contents/./x",
      "/repos/a/b/contents/x?ref=..",
    ]) {
      await assert.rejects(api(bad, "t"), /unexpected API path/, bad);
    }
  });

  it("allows the repository itself, and nothing above it (R15's grants loader reads its id)", async () => {
    await withFetch(
      () => Response.json({ id: 1, full_name: "a/b", default_branch: "main" }),
      async (requests) => {
        assert.equal((await api("/repos/a/b", "t")).id, 1);
        assert.match(requests[0].url, /\/repos\/a\/b$/);
      }
    );
    // Read only: no write method reaches the repository's own route (CodeRabbit).
    await assert.rejects(apiPatch("/repos/a/b", { private: false }, "t"), /unexpected API path/);
    await assert.rejects(apiPost("/repos/a/b?x=1", {}, "t"), /unexpected API path/);
    for (const bad of ["/repos/a", "/repos/a/", "/repos", "/repos/a/b/", "/user", "/users/a"]) {
      await assert.rejects(api(bad, "t"), /unexpected API path/, bad);
    }
  });

  it("reads /user, /apps/{slug} and /users/{slug}[bot] only through their own helpers (R15)", async () => {
    await withFetch(
      (url) => Response.json({ id: 7, type: url.includes("%5Bbot%5D") ? "Bot" : "User" }),
      async (requests) => {
        assert.equal((await apiUser("t")).id, 7);
        assert.equal((await apiApp("docs-bot", "t")).id, 7);
        assert.equal((await apiBotUser("docs-bot", "t")).type, "Bot");
        assert.deepEqual(
          requests.map(({ url }) => new URL(url).pathname),
          ["/user", "/apps/docs-bot", "/users/docs-bot%5Bbot%5D"]
        );
        assert.deepEqual(
          requests.map(({ method }) => method),
          ["GET", "GET", "GET"]
        );
      }
    );
    // A slug that isn't of GitHub's form is refused before any request is built.
    for (const slug of ["", "Docs-Bot", "-bot", "bot-", "a/b", "../user", "a?b", "x".repeat(40), 7, null]) {
      assert.throws(() => apiApp(slug, "t"), /unexpected form/, String(slug));
      assert.throws(() => apiBotUser(slug, "t"), /unexpected form/, String(slug));
    }
    // `api` itself still reaches nothing outside a repository, whatever options it is given.
    const anything = new Proxy({}, { get: (_, key) => (typeof key === "symbol" ? "/user" : undefined) });
    for (const path of ["/user", "/apps/docs-bot", "/users/docs-bot%5Bbot%5D"]) {
      await assert.rejects(api(path, "t"), /unexpected API path/, path);
      await assert.rejects(api(path, "t", anything), /unexpected API path/, path);
    }
  });

  it("allows the three-dot compare of a commit with a branch or another commit", async () => {
    const sha = "c".repeat(40);
    await withFetch(
      () => Response.json({ status: "ahead" }),
      async (requests) => {
        assert.deepEqual(await api(`/repos/a/b/compare/${sha}...main`, "t"), { status: "ahead" });
        assert.deepEqual(await api(`/repos/a/b/compare/${sha}...${"d".repeat(40)}`, "t"), { status: "ahead" });
        assert.deepEqual(await api("/repos/a/b/git/ref/tags/v1.2.3", "t"), { status: "ahead" });
        // A dotted release branch, which the release commands accept.
        assert.deepEqual(await api(`/repos/a/b/compare/${sha}...release/1.4`, "t"), { status: "ahead" });
        assert.equal(requests.length, 4);
      }
    );
  });

  it("allows `..` inside a file name, as the path validators do", async () => {
    await withFetch(
      () => Response.json({ type: "file", encoding: "base64", content: Buffer.from("{}").toString("base64") }),
      async (requests) => {
        const root = mkdtempSync(join(tmpdir(), "ci-kit-no-git-"));
        const args = { root, sha: "b".repeat(40), path: "config/ci..json", repository: "o/r", token: "t" };
        assert.deepEqual(await readFileAtCommit(args), { text: "{}", via: "api", blob: "" });
        assert.match(requests[0].url, /\/contents\/config\/ci\.\.json\?ref=b{40}$/);
      }
    );
  });

  it("reports the contents API's blob id with the file, and none that isn't one (#26)", async () => {
    const content = Buffer.from("x").toString("base64");
    const args = {
      root: mkdtempSync(join(tmpdir(), "ci-kit-no-git-")),
      sha: "b".repeat(40),
      path: "a.yml",
      repository: "o/r",
    };
    await withFetch(
      () => Response.json({ type: "file", encoding: "base64", content, sha: "e".repeat(40) }),
      async () => assert.deepEqual(await readFileAtCommit(args), { text: "x", via: "api", blob: "e".repeat(40) })
    );
    await withFetch(
      () => Response.json({ type: "file", encoding: "base64", content, sha: "HEAD" }),
      async () => assert.equal((await readFileAtCommit(args)).blob, "")
    );
  });

  it("refuses a contents answer for another path: a symbolic link the API followed (#133 review)", async () => {
    const answer = (path) => async () => ({
      type: "file",
      encoding: "base64",
      content: "e30=",
      path,
      sha: "e".repeat(40),
    });
    const args = { sha: "b".repeat(40), path: ".github/ci-kit.json", repository: "o/r" };
    await assert.rejects(
      readFileViaApi({ ...args, get: answer("other.json") }),
      (error) => /another path than \.github\/ci-kit\.json/.test(error.message) && error.notAFile === true
    );
    assert.equal((await readFileViaApi({ ...args, get: answer(".github/ci-kit.json") })).text, "{}");
  });

  it("gives readFileViaApi's caller the exact bytes, which text decoding can't keep (R15)", async () => {
    const raw = Buffer.from([0x7b, 0xff, 0x7d]);
    const read = await readFileViaApi({
      sha: "b".repeat(40),
      path: "a.json",
      repository: "o/r",
      get: async () => ({ type: "file", encoding: "base64", content: raw.toString("base64"), sha: "e".repeat(40) }),
    });
    assert.deepEqual([...read.bytes], [...raw]);
    assert.equal(read.text, "{\ufffd}");
  });

  it("downloads a release asset, following one redirect only to GitHub's asset storage without the token", async () => {
    const storage = "https://release-assets.githubusercontent.com/x?sig=1";
    await withFetch(
      (url) =>
        url.startsWith("https://api.github.com/")
          ? new Response(null, { status: 302, headers: { location: storage } })
          : new Response("bytes"),
      async (requests) => {
        assert.equal((await downloadAsset("/repos/a/b/releases/assets/12", "secret")).toString(), "bytes");
        assert.deepEqual(
          requests.map((r) => r.url),
          ["https://api.github.com/repos/a/b/releases/assets/12", storage]
        );
        assert.equal(requests[0].headers.authorization, "Bearer secret");
        assert.equal(requests[1].headers.authorization, undefined);
      }
    );
    for (const location of ["https://evil.example/x", "http://release-assets.githubusercontent.com/x", ""]) {
      await withFetch(
        () => new Response(null, { status: 302, headers: { location } }),
        async (requests) => {
          await assert.rejects(downloadAsset("/repos/a/b/releases/assets/12", "t"), /redirected somewhere/);
          assert.equal(requests.length, 1);
        }
      );
    }
  });

  it("refuses another asset path, a failed download and an oversized asset", async () => {
    for (const bad of ["/repos/a/b/releases/assets/x", "/repos/a/b/releases/12", "/user"]) {
      await assert.rejects(downloadAsset(bad, "t"), /unexpected release asset path/);
    }
    await withFetch(
      () => new Response("no", { status: 404 }),
      async () => {
        await assert.rejects(downloadAsset("/repos/a/b/releases/assets/1"), (error) => error.status === 404);
      }
    );
    await withFetch(
      () => new Response("12345", { headers: { "content-length": "5" } }),
      async () => {
        await assert.rejects(downloadAsset("/repos/a/b/releases/assets/1", "", { maxBytes: 4 }), /larger than 4/);
      }
    );
    await withFetch(
      () => new Response("12345"),
      async () => {
        await assert.rejects(downloadAsset("/repos/a/b/releases/assets/1", "", { maxBytes: 4 }), /larger than 4/);
      }
    );
    // A stream with no Content-Length is cut off at the cap, not buffered whole first.
    let pulled = 0;
    const endless = new ReadableStream({
      pull(controller) {
        pulled++;
        controller.enqueue(new Uint8Array(1024));
      },
    });
    await withFetch(
      () => new Response(endless),
      async () => {
        await assert.rejects(downloadAsset("/repos/a/b/releases/assets/1", "", { maxBytes: 4096 }), /larger than 4096/);
      }
    );
    assert.ok(pulled <= 8, `read ${pulled} chunks`);
    // A body that won't be read, an oversized one, an error's or a redirect's, is cancelled.
    const cancelled = [];
    const watched = (name, init) =>
      new Response(
        new ReadableStream({
          pull(controller) {
            controller.enqueue(new Uint8Array(1));
          },
          cancel() {
            cancelled.push(name);
          },
        }),
        init
      );
    await withFetch(
      () => watched("oversized", { headers: { "content-length": "99" } }),
      () => assert.rejects(downloadAsset("/repos/a/b/releases/assets/1", "", { maxBytes: 4 }), /larger than 4/)
    );
    await withFetch(
      () => watched("error", { status: 503 }),
      () => assert.rejects(downloadAsset("/repos/a/b/releases/assets/1", ""), (error) => error.status === 503)
    );
    const storage = "https://release-assets.githubusercontent.com/x";
    await withFetch(
      (url) =>
        String(url) === storage
          ? new Response("ok")
          : watched("redirect", { status: 302, headers: { location: storage } }),
      async () => assert.equal(String(await downloadAsset("/repos/a/b/releases/assets/1", "")), "ok")
    );
    assert.deepEqual(cancelled, ["oversized", "error", "redirect"]);
    await withFetch(
      () => new Response(null),
      async () => assert.equal((await downloadAsset("/repos/a/b/releases/assets/1", "")).length, 0)
    );
  });

  describe("gh attestation verify", () => {
    const valid = {
      file: "/tmp/p.tgz",
      repository: "o/r",
      workflow: ".github/workflows/release.yml",
      sourceRef: "refs/tags/v1.2.3",
      sourceDigest: "c".repeat(40),
      predicateType: "https://slsa.dev/provenance/v1",
    };
    const ran = (result) => {
      const calls = [];
      return { calls, run: (cmd, args, options) => (calls.push({ cmd, args, options }), result) };
    };

    const statement = (predicateType, predicate = {}) =>
      JSON.stringify([{ verificationResult: { statement: { predicateType, predicate } } }]);
    const good = { status: 0, stdout: statement("https://slsa.dev/provenance/v1", { builder: 1 }) };

    it("pins the signer workflow, the tag ref, the commit and the predicate, and denies self-hosted runners", () => {
      const { calls, run } = ran(good);
      assert.deepEqual(ghAttestationVerify({ ...valid, run }), { status: "pass", predicates: [{ builder: 1 }] });
      assert.equal(calls[0].cmd, "gh");
      assert.deepEqual(calls[0].args, [
        "attestation",
        "verify",
        "/tmp/p.tgz",
        "--repo",
        "o/r",
        "--signer-workflow",
        "o/r/.github/workflows/release.yml",
        "--source-ref",
        "refs/tags/v1.2.3",
        "--source-digest",
        "c".repeat(40),
        "--predicate-type",
        "https://slsa.dev/provenance/v1",
        "--deny-self-hosted-runners",
        "--format",
        "json",
      ]);
      assert.equal(calls[0].options.env.GH_PROMPT_DISABLED, "1");
    });

    it("verifies an attached bundle instead of GitHub's copy when given one", () => {
      const { calls, run } = ran(good);
      assert.equal(ghAttestationVerify({ ...valid, bundle: "/tmp/b.sigstore.json", run }).status, "pass");
      assert.deepEqual(calls[0].args.slice(-4), ["--bundle", "/tmp/b.sigstore.json", "--format", "json"]);
      assert.throws(() => ghAttestationVerify({ ...valid, bundle: "b.json", run }), /refusing/);
    });

    it("is not verified when gh's answer can't be read or names another predicate", () => {
      for (const stdout of ["", "not json", "[]", "{}", statement("https://cyclonedx.org/bom")]) {
        assert.deepEqual(ghAttestationVerify({ ...valid, ...ran({ status: 0, stdout }) }), {
          status: "unknown",
          why: "gh's answer can't be read",
        });
      }
    });

    it("is not verified without gh or GitHub, and fails a rejection", () => {
      const missing = Object.assign(new Error("spawn gh ENOENT"), { code: "ENOENT" });
      assert.deepEqual(ghAttestationVerify({ ...valid, ...ran({ error: missing }) }), {
        status: "unknown",
        why: "gh isn't installed",
      });
      assert.equal(ghAttestationVerify({ ...valid, ...ran({ error: new Error("x") }) }).why, "gh couldn't run");
      for (const stderr of ["To get started with GitHub CLI, please run:  gh auth login", "HTTP 403: rate limit"]) {
        assert.equal(ghAttestationVerify({ ...valid, ...ran({ status: 1, stderr }) }).status, "unknown", stderr);
      }
      assert.deepEqual(ghAttestationVerify({ ...valid, ...ran({ status: 1, stderr: "no attestations found" }) }), {
        status: "fail",
      });
    });

    it("refuses anything but a repository, a SHA, a release tag ref, a workflow file, a known predicate and a path", () => {
      for (const bad of [
        { repository: "o/r/x" },
        { sourceDigest: "HEAD" },
        { sourceRef: "refs/heads/main" },
        { workflow: "release.sh" },
        { predicateType: "https://example.com/any" },
        { file: "relative.tgz" },
      ]) {
        assert.throws(() => ghAttestationVerify({ ...valid, ...bad, run: () => assert.fail("ran gh") }), /refusing/);
      }
    });
  });

  it("throws, rather than reporting no file, when the commit's tree can't be read", async () => {
    const { root, sha } = repository({ ".github/ci-kit.json": "{}\n" });
    const tree = execFileSync("git", ["rev-parse", `${sha}^{tree}`], { cwd: root, encoding: "utf8" }).trim();
    rmSync(join(root, ".git/objects", tree.slice(0, 2), tree.slice(2)));
    await assert.rejects(readFileAtCommit({ root, sha, path: ".github/ci-kit.json" }), /couldn't read the tree/);
    await assert.rejects(readFileAtCommit({ root, sha, path: ".github/other.json" }), /couldn't read the tree/);
  });

  it("reads a file at a commit from git when the commit is in the clone", async () => {
    const { root, sha } = repository({ ".github/ci-kit.json": '{"version":1,"jobs":{}}\n' });
    writeFileSync(join(root, ".github/ci-kit.json"), "changed in the working tree\n");
    await withFetch(
      () => new Response("{}", { status: 500 }),
      async (requests) => {
        assert.deepEqual(await readFileAtCommit({ root, sha, path: ".github/ci-kit.json" }), {
          text: '{"version":1,"jobs":{}}\n',
          via: "git",
          blob: execFileSync("git", ["rev-parse", `${sha}:.github/ci-kit.json`], {
            cwd: root,
            encoding: "utf8",
          }).trim(),
        });
        assert.equal(await readFileAtCommit({ root, sha, path: ".github/other.json" }), null);
        assert.equal(requests.length, 0);
      }
    );
  });

  it("reads a file at a commit from the contents API when the commit isn't in the clone", async () => {
    const sha = "b".repeat(40);
    const content = Buffer.from('{"version":1,"jobs":{}}').toString("base64");
    const root = mkdtempSync(join(tmpdir(), "ci-kit-no-git-"));
    const args = { root, sha, path: ".github/ci-kit.json", repository: "owner/repo", token: "t" };
    await withFetch(
      () => Response.json({ type: "file", encoding: "base64", content }),
      async (requests) => {
        assert.deepEqual(await readFileAtCommit(args), { text: '{"version":1,"jobs":{}}', via: "api", blob: "" });
        assert.equal(
          requests[0].url,
          `https://api.github.com/repos/owner/repo/contents/.github/ci-kit.json?ref=${sha}`
        );
        assert.equal(requests[0].headers.authorization, "Bearer t");
      }
    );
    // A 404 means no file only once the API confirms it sees the commit.
    await withFetch(
      (url) => (url.includes("/commits/") ? Response.json({ sha }) : new Response("{}", { status: 404 })),
      async (requests) => {
        assert.equal(await readFileAtCommit(args), null);
        assert.equal(requests[1].url, `https://api.github.com/repos/owner/repo/commits/${sha}`);
      }
    );
    await withFetch(
      () => new Response("{}", { status: 404 }),
      async () => assert.rejects(readFileAtCommit(args), /HTTP 404 for \/repos\/owner\/repo\/commits\//)
    );
    for (const [status, pattern] of [
      [500, /HTTP 500 for \/repos\/owner\/repo\/contents\/\.github\/ci-kit\.json$/],
      [403, /HTTP 403/],
    ]) {
      await withFetch(
        () => new Response("{}", { status }),
        async () => assert.rejects(readFileAtCommit(args), pattern)
      );
    }
    // An entry the API names as no file is a confirmed refusal (`notAFile`); a file it won't
    // return inline, or no body, is no answer.
    for (const body of [{ type: "dir" }, { type: "symlink" }, { type: "submodule" }, []]) {
      await withFetch(
        () => Response.json(body),
        async () =>
          assert.rejects(
            readFileAtCommit(args),
            (error) => /isn't a file/.test(error.message) && error.notAFile === true,
            JSON.stringify(body)
          )
      );
    }
    for (const body of [{ type: "file", encoding: "none", content: "" }, null]) {
      await withFetch(
        () => Response.json(body),
        async () =>
          assert.rejects(
            readFileAtCommit(args),
            (error) => /didn't return .* as a base64 file/.test(error.message) && error.notAFile === undefined,
            JSON.stringify(body)
          )
      );
    }
    await assert.rejects(readFileAtCommit({ ...args, repository: "" }), /no repository to ask the API/);
  });

  it("refuses a malformed commit or path before reading anything", async () => {
    await withFetch(
      () => new Response("{}", { status: 200 }),
      async (requests) => {
        const ok = { root: "/nonexistent", sha: "c".repeat(40), path: "a/b.json", repository: "o/r" };
        for (const sha of ["", "HEAD", "--output=/tmp/x", "c".repeat(39), `${"c".repeat(40)}:x`]) {
          await assert.rejects(readFileAtCommit({ ...ok, sha }), /isn't a full SHA/, sha);
        }
        for (const path of ["", "/a", "../a", "a/../b", "a/./b", "a:b", "a b", "a?ref=x", "a#b"]) {
          await assert.rejects(readFileAtCommit({ ...ok, path }), /unexpected repository path/, path);
        }
        assert.equal(requests.length, 0);
      }
    );
  });

  it("requires an https API base", async () => {
    const saved = process.env.GITHUB_API_URL;
    process.env.GITHUB_API_URL = "http://api.example";
    try {
      await assert.rejects(api("/repos/a/b/pulls/1", "t"), /must be https/);
    } finally {
      if (saved === undefined) delete process.env.GITHUB_API_URL;
      else process.env.GITHUB_API_URL = saved;
    }
  });
});
