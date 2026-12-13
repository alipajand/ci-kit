// The activity trial's offline parts (#113): the script itself reads the real API and isn't run by
// CI; importing it runs nothing.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  failedReads,
  failedRequests,
  mergedAndClosedSameSecond,
  TRIAL_ORIGIN,
  trialOrigin,
} from "../scripts/activity-trial.mjs";

const at = (type, ms) => ({ type, time: Date.UTC(2026, 11, 1, 10, 0, 0) + ms });

describe("activity trial: a merged pull request's close (#125 review)", () => {
  it("compares the merge with the final close, after a close and a reopen", () => {
    const events = [at("closed", 0), at("reopened", 60_000), at("merged", 120_000), at("closed", 120_400)];
    assert.equal(mergedAndClosedSameSecond(events), true);
  });

  it("is false when the final close is in another second, and null without a merge or a close", () => {
    assert.equal(mergedAndClosedSameSecond([at("merged", 0), at("closed", 1_500)]), false);
    assert.equal(mergedAndClosedSameSecond([at("closed", 0)]), null);
    assert.equal(mergedAndClosedSameSecond([at("merged", 0)]), null);
    // A capped timeline that kept an earlier close and the merge, not the final close: unknown,
    // never a comparison with the earlier close (#126 review).
    const capped = [at("closed", 0), at("reopened", 500), at("merged", 9_000)];
    assert.equal(mergedAndClosedSameSecond(capped), null);
    assert.equal(mergedAndClosedSameSecond([at("merged", 0), at("closed", 400)], { complete: false }), null);
  });
});

describe("activity trial: the API origin (#125 review)", () => {
  it("reads only GitHub.com, and refuses an inherited origin before any request", () => {
    assert.equal(trialOrigin({}), TRIAL_ORIGIN);
    assert.equal(trialOrigin({ GITHUB_API_URL: "" }), TRIAL_ORIGIN);
    assert.equal(trialOrigin({ GITHUB_API_URL: "https://api.github.com/" }), TRIAL_ORIGIN);
    for (const other of [
      "https://ghe.example.com/api/v3",
      "https://api.github.com.example.com",
      "http://api.github.com",
      "https://api.github.com/api/v3",
      "not a url",
    ]) {
      assert.throws(() => trialOrigin({ GITHUB_API_URL: other }), /reads only https:\/\/api\.github\.com/, other);
    }
  });
});

describe("activity trial: importing it (#125 review)", () => {
  it("reads nothing: the trial runs only when invoked", async () => {
    const fetch = globalThis.fetch;
    globalThis.fetch = () => {
      throw new Error("the import made a request");
    };
    try {
      const trial = await import(`../scripts/activity-trial.mjs?import=${Date.now()}`);
      assert.equal(typeof trial.trialOrigin, "function");
    } finally {
      globalThis.fetch = fetch;
    }
  });
});

describe("activity trial: a failed read and a linked invocation (#125 review)", () => {
  it("names every required read that failed, and none of the deliberate error probes", () => {
    const cases = {
      unfiltered: { status: "unknown", reason: "the listing wasn't read to its end (read-failed, HTTP 502)" },
      listAllUnfiltered: { complete: false, reason: "read-failed" },
      smallPages: { complete: false, reason: "cap" },
      mergedTimelines: [{ timeline: "complete" }, { reason: "read-failed" }],
      // The head read's wording as headCheck wraps it (src/agent/replay.mjs) (#125 review).
      headCheckMain: { status: "unknown", reason: "the branch's head wasn't read (a read failed (HTTP 502))" },
      errors: { reason: "read-failed" },
    };
    assert.deepEqual(failedReads(cases), ["unfiltered", "listAllUnfiltered", "mergedTimelines[1]", "headCheckMain"]);
    assert.deepEqual(failedReads({ smallPages: { reason: "cap" }, listAllUnfiltered: { reason: null } }), []);
  });

  it("stops on any failed request, whatever a case keeps of it, but not a 404 or a deliberate probe", () => {
    // The never-used ref's case records only a status and a count: its failed read is still seen.
    const requests = [
      { path: "/repos/acme/app", status: 200 },
      { path: "/repos/acme/app/activity", status: 502, items: null },
      { path: "/repos/acme/app/git/ref/heads/<branch>", status: 404 },
      { path: "/repos/acme/app/activity", status: 422 },
      { path: "/repos/acme/app-does-not-exist/activity", status: 404 },
      { path: "/repos/acme/app/issues/<number>/timeline", status: null },
    ];
    assert.deepEqual(failedRequests(requests, new Set([3, 4])), [
      "/repos/acme/app/activity (502)",
      "/repos/acme/app/issues/<number>/timeline (no answer)",
    ]);
    assert.deepEqual(failedRequests(requests.slice(0, 1), new Set()), []);
  });

  it("runs the trial when invoked through a linked directory, reaching the origin check", (t) => {
    const scripts = dirname(realpathSync(fileURLToPath(new URL("../scripts/activity-trial.mjs", import.meta.url))));
    const base = mkdtempSync(join(tmpdir(), "ci-kit-trial-"));
    t.after(() => rmSync(base, { recursive: true, force: true }));
    const linked = join(base, "scripts");
    try {
      symlinkSync(scripts, linked, "junction");
    } catch (error) {
      return t.skip(`can't make a directory link here (${error.code})`);
    }
    const run = spawnSync(process.execPath, [join(linked, "activity-trial.mjs")], {
      encoding: "utf8",
      env: { ...process.env, GITHUB_API_URL: "https://ghe.example.com/api/v3", GITHUB_TOKEN: "" },
    });
    // The old guard compared a resolved path with the real one: it exited 0 having run nothing.
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /the activity trial reads only https:\/\/api\.github\.com/);
  });
});

// The documented rerun, offline: the README's own command, a stub `gh`, and `fetch` answered in
// the trial's process, so a failed read is followed through the trial's summaries to the record
// (#125 review).
describe("the documented rerun, offline", () => {
  const repository = dirname(dirname(realpathSync(fileURLToPath(import.meta.url))));
  const readme = readFileSync(join(repository, "docs/evidence/activity-trial/README.md"), "utf8");
  const command = /## Running it again[\s\S]*?```bash\n([\s\S]*?)```/.exec(readme)[1];
  const STUB = `
const fail = process.env.TRIAL_STUB_FAIL || null;
globalThis.fetch = async (input) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  const path = decodeURIComponent(url.pathname + url.search);
  const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  if (url.origin !== "https://api.github.com") return json(599, { message: "unexpected origin" });
  if (fail && path.includes(fail)) return json(502, { message: "Bad Gateway" });
  if (path.includes("activity_type=teleport")) return json(422, { message: "Validation Failed" });
  if (path.includes("-does-not-exist")) return json(404, { message: "Not Found" });
  if (/^\\/repos\\/[^/]+\\/[^/]+$/.test(url.pathname)) return json(200, { id: 1, created_at: "2020-01-01T00:00:00Z", default_branch: "main" });
  if (/\\/git\\/ref\\/heads\\//.test(url.pathname)) return json(200, { ref: "refs/heads/main", object: { type: "commit", sha: "${"a".repeat(40)}" } });
  return json(200, []);
};
`;
  const rerun = (t, fail, shell = ["-c"]) => {
    const base = mkdtempSync(join(tmpdir(), "ci-kit-rerun-"));
    t.after(() => rmSync(base, { recursive: true, force: true }));
    const evidence = join(base, "docs/evidence/activity-trial");
    mkdirSync(evidence, { recursive: true });
    writeFileSync(join(evidence, "results.json"), '{"previous":true}\n');
    symlinkSync(join(repository, "scripts"), join(base, "scripts"), "junction");
    const bin = join(base, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "gh"), "#!/bin/sh\necho stub-token\n");
    chmodSync(join(bin, "gh"), 0o755);
    writeFileSync(join(base, "fetch-stub.mjs"), STUB);
    const env = {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      NODE_OPTIONS: `--import=${pathToFileURL(join(base, "fetch-stub.mjs")).href}`,
    };
    delete env.GITHUB_API_URL;
    if (fail) env.TRIAL_STUB_FAIL = fail;
    const run = spawnSync("bash", [...shell, command], { cwd: base, encoding: "utf8", env });
    return { run, record: readFileSync(join(evidence, "results.json"), "utf8"), staged: readdirSync(evidence) };
  };
  const skip = process.platform === "win32" ? "the documented command is a POSIX shell's" : false;

  it("keeps the last record when a read whose case keeps no reason fails", { skip }, (t) => {
    // The never-used ref's case records only a status and a count.
    const { run, record, staged } = rerun(t, "never-used");
    assert.notEqual(run.status, 0);
    assert.match(run.stderr, /the activity trial stopped: .*\/activity \(502\)/);
    assert.equal(record, '{"previous":true}\n');
    assert.deepEqual(staged, ["results.json"]);
  });

  it("never traces the token, even under an inherited set -x", { skip }, (t) => {
    const { run } = rerun(t, null, ["-xc"]);
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stderr, /set \+e \+x/);
    assert.doesNotMatch(run.stderr, /stub-token/);
  });

  it("replaces the record when every read succeeds", { skip }, (t) => {
    // The control: the stub answers the whole trial, so the failure above is the 502's.
    const { run, record, staged } = rerun(t, null);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(JSON.parse(record).repository, "alipajand/ci-kit");
    assert.deepEqual(staged, ["results.json"]);
  });
});
