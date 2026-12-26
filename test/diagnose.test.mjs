// CI failure diagnostics (#25, src/diagnose.mjs): a golden diagnosis for each class, a property
// that the diagnoses agree with the judge's own FAIL lines without changing its verdict, the
// redaction of log excerpts, and `ci-kit diagnose` under the convention commands' rules.
// `UPDATE_GOLDEN=1 node --test test/diagnose.test.mjs` rewrites the golden files.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import * as fc from "fast-check";
import { EXIT } from "../src/cli.mjs";
import { runResult } from "../src/commands.mjs";
import { normalizeConfig, workflowPath } from "../src/config.mjs";
import {
  CLASSES,
  TODO,
  diagnoseRun,
  diagnosesMarkdown,
  diagnosesWithin,
  jobsFromApi,
  logExcerpt,
  maskedValues,
  needsFromApi,
  redact,
  redactAligned,
  runDiagnose,
} from "../src/diagnose.mjs";
import { markdownText } from "../src/encode.mjs";
import { summarySize } from "../src/github.mjs";
import { verifyAllSucceeded, verifyResults } from "../src/result.mjs";
import { loadSchema } from "./json-schema.mjs";
import { assertContract, assertGolden, capture, cli } from "./cli-helpers.mjs";
import { CONFIG, FIXTURE, PLANNED, RAW_FIXTURE } from "./helpers.mjs";

const success = { result: "success" };
const skipped = { result: "skipped" };
const READY = { event: "pull_request", baseRef: "develop", draft: false, labels: [] };
const RELEASE = { ...READY, baseRef: "main" };
const DRAFT = { ...READY, draft: true };
const RELEASE_JOBS = CONFIG.release.jobs;
const EXACT = normalizeConfig({ ...RAW_FIXTURE, exactPlan: true });

const plan = (mode, run = []) => ({
  result: "success",
  outputs: { mode, reason: "test", ...Object.fromEntries(PLANNED.map((j) => [j, String(run.includes(j))])) },
});
const needs = (changes, results = {}) => {
  const all = {
    changes,
    build: success,
    ...Object.fromEntries([...PLANNED, ...RELEASE_JOBS].map((job) => [job, skipped])),
    ...results,
  };
  for (const [job, value] of Object.entries(results)) if (value === undefined) delete all[job];
  return all;
};
const ran = (jobs) => Object.fromEntries(jobs.map((job) => [job, success]));
const failed = { result: "failure" };

/** Every class, one case at least, with the state it diagnoses. */
const CASES = {
  pass: { needs: needs(plan("impact", ["worker"]), ran(["worker"])), context: READY },
  "unusable-plan: the plan job failed, every job ran": {
    needs: needs({ result: "failure" }, ran([...PLANNED])),
    context: READY,
  },
  "unusable-plan: outputs that don't fit": {
    needs: needs({ result: "success", outputs: { mode: "impact", reason: "x", worker: "maybe" } }, ran([...PLANNED])),
    context: READY,
  },
  "unusable-plan: a skipping mode on a full branch": {
    needs: needs(plan("impact", ["worker"]), ran(["worker", ...RELEASE_JOBS])),
    context: RELEASE,
  },
  "wiring: a planned job isn't in needs": {
    needs: needs(plan("impact", ["worker"]), { worker: undefined }),
    context: READY,
  },
  "wiring: the plan job isn't in needs": {
    needs: needs(undefined, ran([...PLANNED])),
    context: READY,
  },
  "wiring: a guard that doesn't fail open": {
    needs: needs({ result: "failure" }, ran(["test-api", "test-web", "worker"])),
    context: READY,
  },
  "wiring: a deselected job ran under exactPlan": {
    config: EXACT,
    needs: needs(plan("impact", ["worker"]), ran(["worker", "test-api"])),
    context: READY,
  },
  "wiring: no job results": { needs: null, context: READY },
  "failure: a planned job failed": {
    needs: needs(plan("impact", ["worker"]), { worker: failed }),
    context: READY,
  },
  "failure: a job outside the config": {
    needs: needs(plan("impact", []), { extra: { result: "neutral" } }),
    context: READY,
  },
  "cancellation: a planned job was cancelled": {
    needs: needs(plan("impact", ["worker"]), { worker: { result: "cancelled" } }),
    context: READY,
  },
  "timeout: the jobs API says timed_out": {
    needs: needs(plan("impact", ["worker"]), { worker: failed }),
    context: READY,
    api: [
      ["worker", { conclusions: ["timed_out"], steps: ["Run the worker tests"] }],
      ["changes", { conclusions: ["success"], steps: [null] }],
    ],
  },
  "required-skipped: a planned job skipped": {
    needs: needs(plan("impact", ["worker"])),
    context: READY,
  },
  "required-skipped: an always-run job skipped": {
    needs: needs(plan("impact", []), { build: skipped }),
    context: READY,
  },
  "required-skipped: a release job skipped on a release pull request": {
    needs: needs(plan("full", [...PLANNED]), ran([...PLANNED])),
    context: RELEASE,
  },
  conflict: { needs: needs(plan("conflict")), context: READY },
  draft: { needs: needs(plan("draft"), { build: skipped }), context: DRAFT },
  "no trusted config: a failure and a draft": {
    config: null,
    needs: { changes: { result: "success", outputs: { mode: "draft" } }, build: { result: "failure" } },
    context: DRAFT,
  },
  "no trusted config: require-inventory without a trusted inventory": {
    config: null,
    needs: { changes: plan("impact", []), build: success },
    context: READY,
    inventory: { trusted: null, untrusted: "ci.yml isn't on the base", requireTrusted: true },
  },
  "no trusted config: a conflict and a missing inventory job": {
    config: null,
    needs: { changes: { result: "success", outputs: { mode: "conflict" } }, build: success },
    context: READY,
    inventory: { trusted: { where: "the base's ci.yml", jobs: ["build", "test"] } },
  },
};

const diagnosisOf = (spec) =>
  diagnoseRun(spec.config === undefined ? CONFIG : spec.config, spec.needs, spec.context, {
    api: spec.api ? new Map(spec.api) : null,
    inventory: spec.inventory,
  });

const verdictOf = (spec) => {
  const config = spec.config === undefined ? CONFIG : spec.config;
  return config
    ? verifyResults(config, spec.needs, spec.context)
    : verifyAllSucceeded(spec.needs, spec.context, "no config", spec.inventory ?? {});
};

/** The jobs the judge failed by name: its `FAIL <job>: <result> (…)` lines. */
const failedJobs = (config, verdict, needsValue) => {
  const known = new Set([...Object.keys(needsValue ?? {}), ...(config ? [...PLANNED, "build", ...RELEASE_JOBS] : [])]);
  return verdict.lines
    .map((line) => line.match(/^FAIL ([^\s:]+): /)?.[1])
    .filter((job) => job !== undefined && known.has(job));
};

describe("diagnose: golden diagnostics", () => {
  it("diagnoses each class, with its what-to-do line", () => {
    const golden = {};
    for (const [name, spec] of Object.entries(CASES)) {
      const verdict = verdictOf(spec);
      const result = diagnosisOf(spec);
      golden[name] = { verdict: verdict.ok ? "pass" : "fail", ...result };
    }
    assertGolden("../diagnose/classes", golden);
    const seen = new Set(Object.values(golden).flatMap((entry) => entry.diagnoses.map((item) => item.class)));
    assert.deepEqual([...seen].sort(), [...CLASSES].sort(), "every class has a golden case");
  });

  it("agrees with the judge on every golden case: a failing verdict is always diagnosed", () => {
    for (const [name, spec] of Object.entries(CASES)) {
      const verdict = verdictOf(spec);
      const { diagnoses } = diagnosisOf(spec);
      if (!verdict.ok) assert.ok(diagnoses.length > 0, name);
      const config = spec.config === undefined ? CONFIG : spec.config;
      for (const job of failedJobs(config, verdict, spec.needs)) {
        assert.ok(
          diagnoses.some((item) => item.job === job),
          `${name}: ${job}`
        );
      }
    }
    assert.equal(diagnosisOf(CASES.pass).diagnoses.length, 0);
  });

  it("names every cause's what-to-do line, and the schema lists the same classes and causes", () => {
    const schema = loadSchema("ci-kit.diagnose.v1.json");
    assert.deepEqual(schema.$defs.diagnosis.properties.class.enum, CLASSES);
    assert.deepEqual(schema.$defs.diagnosis.properties.cause.enum, Object.keys(TODO));
  });

  it("writes the diagnoses into the summary as escaped Markdown", () => {
    const result = diagnoseRun(CONFIG, needs(plan("impact", ["worker"]), { worker: failed }), READY, {
      api: new Map([["worker", { conclusions: ["failure"], steps: ["[click](https://example.com) <b>x</b>"] }]]),
    });
    const text = diagnosesMarkdown(result, markdownText).join("\n");
    assert.match(text, /^#### Diagnostics$/m);
    assert.match(text, /^- \*\*failure\*\* worker: worker failed$/m);
    assert.match(text, /What to do: Open the job's log/);
    assert.doesNotMatch(text, /\[click\]\(|<b>/);
    assert.deepEqual(diagnosesMarkdown({ diagnoses: [], notes: [] }, markdownText), []);
  });
});

describe("diagnose: the judge stays the judge", () => {
  const RESULTS = ["success", "failure", "cancelled", "skipped", "missing"];
  const jobsArb = fc.record(
    Object.fromEntries([...PLANNED, "build", ...RELEASE_JOBS, "extra"].map((job) => [job, fc.constantFrom(...RESULTS)]))
  );
  const planArb = fc.oneof(
    fc.record({
      result: fc.constant("success"),
      outputs: fc.record({
        mode: fc.constantFrom("impact", "full", "markdown", "draft", "conflict", "remerge", "bogus"),
        reason: fc.constant("p"),
        ...Object.fromEntries(PLANNED.map((job) => [job, fc.constantFrom("true", "false")])),
      }),
    }),
    fc.record({ result: fc.constantFrom("failure", "cancelled", "skipped") }),
    fc.constant(undefined)
  );
  const contextArb = fc.record({
    event: fc.constantFrom("pull_request", "push", "schedule"),
    baseRef: fc.constantFrom("develop", "main"),
    draft: fc.boolean(),
    labels: fc.constant([]),
  });

  it("diagnoses every job the judge fails, and every failing run, for any results", async () => {
    await fc.assert(
      fc.property(jobsArb, planArb, contextArb, fc.boolean(), (results, changes, context, exact) => {
        const config = exact ? EXACT : CONFIG;
        const value = { changes };
        for (const [job, result] of Object.entries(results)) if (result !== "missing") value[job] = { result };
        if (changes === undefined) delete value.changes;
        const before = JSON.stringify(value);
        const verdict = verifyResults(config, value, context);
        const { diagnoses } = diagnoseRun(config, value, context);
        // Diagnosing reads the needs, never changes them, and the judge's answer stays its own.
        assert.equal(JSON.stringify(value), before);
        assert.deepEqual(verifyResults(config, value, context), verdict);
        if (!verdict.ok) assert.ok(diagnoses.length > 0, verdict.lines.join("\n"));
        for (const job of failedJobs(config, verdict, value)) {
          assert.ok(
            diagnoses.some((item) => item.job === job),
            `${job}\n${verdict.lines.join("\n")}`
          );
        }
        // A job diagnosis is never invented: the judge fails that job too (the plan job aside,
        // which the judge reports on its Plan line).
        const failing = new Set(failedJobs(config, verdict, value));
        for (const item of diagnoses) {
          if (item.job === null || item.job === config.planJob || item.class === "unusable-plan") continue;
          assert.ok(failing.has(item.job), `${item.class} ${item.job}\n${verdict.lines.join("\n")}`);
        }
      }),
      { numRuns: 400, ...(process.env.FC_SEED ? { seed: Number(process.env.FC_SEED) } : {}) }
    );
  });

  it("leaves CI result's exit code and log alone when the diagnostics throw", async () => {
    const out = mkdtempSync(join(tmpdir(), "ci-kit-diag-"));
    const payload = { pull_request: { number: 7, draft: false, base: { ref: "develop" } } };
    const env = { GITHUB_EVENT_NAME: "pull_request", GITHUB_REPOSITORY: "o/r" };
    const run = async (diagnose, value) => {
      const summaryPath = join(out, `summary-${Math.random()}`);
      writeFileSync(summaryPath, "");
      const previous = process.env.GITHUB_STEP_SUMMARY;
      const write = process.stdout.write;
      const logged = [];
      process.env.GITHUB_STEP_SUMMARY = summaryPath;
      process.stdout.write = (chunk) => logged.push(String(chunk)) > 0;
      try {
        const code = await runResult({
          ...(diagnose ? { diagnose } : {}),
          root: FIXTURE,
          configPath: ".github/ci-kit.json",
          configSource: "workspace",
          token: "",
          needsJson: JSON.stringify(value),
          sha: "",
          payload,
          env,
        });
        return { code, log: logged.join(""), summary: readFileSync(summaryPath, "utf8") };
      } finally {
        process.stdout.write = write;
        if (previous === undefined) delete process.env.GITHUB_STEP_SUMMARY;
        else process.env.GITHUB_STEP_SUMMARY = previous;
      }
    };
    const throwing = () => {
      throw new Error("boom");
    };
    for (const value of [
      needs(plan("impact", ["worker"]), ran(["worker"])),
      needs(plan("impact", ["worker"]), { worker: failed }),
      needs({ result: "failure" }),
    ]) {
      const normal = await run(undefined, value);
      const broken = await run(throwing, value);
      assert.equal(broken.code, normal.code);
      assert.equal(broken.log, normal.log);
      assert.match(broken.summary, /the diagnostics couldn't be worked out; the verdict above stands/);
    }
    const failing = await run(undefined, needs(plan("impact", ["worker"]), { worker: failed }));
    assert.equal(failing.code, 1);
    assert.match(failing.summary, /^- \*\*failure\*\* worker: worker failed$/m);
    assert.match(failing.summary, /What to do: /);
    const passing = await run(undefined, needs(plan("impact", ["worker"]), ran(["worker"])));
    assert.equal(passing.code, 0);
    assert.doesNotMatch(passing.summary, /Diagnostics/);
    rmSync(out, { recursive: true, force: true });
  });
});

// Synthetic secrets: shaped like the real thing, valid for nothing.
const SECRETS = {
  classic: `ghp_${"A1b2C3d4E5".repeat(4)}`,
  fineGrained: `github_pat_${"11ABCDEFG0".repeat(3)}_${"x".repeat(40)}`,
  server: `ghs_${"Z9y8X7w6V5".repeat(4)}`,
  npm: `npm_${"a".repeat(36)}`,
  aws: "AKIAIOSFODNN7EXAMPLE",
  slack: "xoxb-123456789012-abcdefghijkl",
  jwt: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ0ZXN0In0.c2lnbmF0dXJlLXZhbHVl",
  bearer: "abcdef0123456789abcdef",
  urlPassword: "hunter2hunter2",
  assigned: "s3cr3t-valu3",
  masked: "my-own-masked-value",
  maskedLine2: "second-line-of-mask",
  pemBody: "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC",
  envToken: "plain-env-token-value",
  quoted: "correct horse battery staple",
  dbPassword: "hunter3hunter3",
};

const SECRET_LOG = [
  "2026-11-30T10:00:00.0000000Z ##[group]Run tests",
  `2026-11-30T10:00:00.0000000Z ::add-mask::${SECRETS.masked}`,
  `2026-11-30T10:00:00.0000000Z ::add-mask::${SECRETS.masked}x%0A${SECRETS.maskedLine2}`,
  `2026-11-30T10:00:01.0000000Z token in output ${SECRETS.classic} and ${SECRETS.server}`,
  `2026-11-30T10:00:01.0000000Z GH_PAT=${SECRETS.fineGrained}`,
  `2026-11-30T10:00:01.0000000Z //registry.npmjs.org/:_authToken=${SECRETS.npm}`,
  `2026-11-30T10:00:01.0000000Z aws ${SECRETS.aws} slack ${SECRETS.slack}`,
  `2026-11-30T10:00:01.0000000Z jwt ${SECRETS.jwt}`,
  `2026-11-30T10:00:01.0000000Z Authorization: Bearer ${SECRETS.bearer}`,
  `2026-11-30T10:00:01.0000000Z cloning https://ci:${SECRETS.urlPassword}@example.com/repo.git`,
  `2026-11-30T10:00:01.0000000Z password=${SECRETS.assigned}`,
  `2026-11-30T10:00:01.0000000Z   GITHUB_TOKEN=${SECRETS.envToken}`,
  `2026-11-30T10:00:01.0000000Z   DB_PASSWORD: "${SECRETS.dbPassword}"`,
  `2026-11-30T10:00:01.0000000Z   client_secret = "${SECRETS.quoted}"`,
  `2026-11-30T10:00:01.0000000Z echo ${SECRETS.masked} and ${SECRETS.maskedLine2}`,
  "-----BEGIN PRIVATE KEY-----",
  SECRETS.pemBody,
  "-----END PRIVATE KEY-----",
  "2026-11-30T10:00:02.0000000Z \u001b[31mexpected 1, got 2\u001b[0m ‮evil",
  "::error::not a command when shown",
  "2026-11-30T10:00:02.0000000Z ##[error]Process completed with exit code 1.",
  "2026-11-30T10:00:03.0000000Z cleanup after the error",
].join("\n");

describe("diagnose: redactAligned hides what either form shows (#128 review)", () => {
  it("hides a secret either aligned form holds, and refuses texts of different lengths", () => {
    // Not a credential: a value the keyword rule masks.
    const value = "not-a-real-value-0123";
    const original = `token\u200b=${value}`;
    const shown = original.replace("\u200b", " ");
    assert.equal(redact(original).includes(value), true, "the original alone shows no assignment");
    assert.ok(!redactAligned(shown, original).includes(value));
    const split = `password=no\u200bt-a-real-value-0123`;
    assert.equal(redactAligned(split.replace("\u200b", " "), split), "password=***");
    assert.equal(redactAligned("plain", "plain"), "plain");
    assert.throws(() => redactAligned("ab", "a"), /same length/);
  });
});

describe("diagnose: log excerpts are redacted", () => {
  it("masks every synthetic secret, and the log's own ::add-mask:: values", () => {
    assert.deepEqual(
      maskedValues(SECRET_LOG).sort(),
      [SECRETS.masked, `${SECRETS.masked}x\n${SECRETS.maskedLine2}`, `${SECRETS.masked}x`, SECRETS.maskedLine2].sort()
    );
    const excerpt = logExcerpt(SECRET_LOG, 100);
    const text = excerpt.join("\n");
    for (const [name, secret] of Object.entries(SECRETS)) {
      assert.ok(!text.includes(secret), `${name} leaked:\n${text}`);
    }
    assert.match(text, /Authorization: Bearer \*\*\*/);
    assert.match(text, /https:\/\/ci:\*\*\*@example\.com|https:\/\/\*\*\*@example\.com/);
    assert.match(text, /password=\*\*\*/);
    assert.match(text, /::add-mask::\*\*\*/);
  });

  it("ends the excerpt at the last error and shows each line as plain text", () => {
    const excerpt = logExcerpt(SECRET_LOG, 4);
    assert.equal(excerpt.length, 4);
    assert.match(excerpt.at(-1), /#\?\[error\]Process completed with exit code 1\.$/);
    for (const line of excerpt) {
      assert.doesNotMatch(line, /[\u0000-\u001f\u007f-\u009f‮]/);
      assert.doesNotMatch(line, /^::|##\[/);
    }
    assert.ok(!excerpt.some((line) => line.includes("cleanup after the error")));
    // Without an error the excerpt is the end of the log; a long line is cut.
    assert.deepEqual(logExcerpt(`a\nb\n${"c".repeat(400)}\n`, 2), ["b", `${"c".repeat(300)}…`]);
  });

  it("redacts without a log's masks too, and keeps ordinary text", () => {
    assert.equal(redact("nothing secret here: 42 tests passed"), "nothing secret here: 42 tests passed");
    assert.equal(redact(`x ${SECRETS.classic} y`), "x *** y");
    assert.equal(redact("value abc", ["abc"]), "value ***");
  });

  it("prints only the redacted excerpt from ci-kit diagnose --log", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ci-kit-diag-"));
    writeFileSync(join(dir, "needs.json"), JSON.stringify(needs(plan("impact", ["worker"]), { worker: failed })));
    writeFileSync(join(dir, "job.log"), SECRET_LOG);
    for (const json of [false, true]) {
      const args = ["--root", FIXTURE, "--needs", "needs.json", "--log", "job.log", ...(json ? ["--json"] : [])];
      const result = await capture(runDiagnose, { argv: args, root: dir, env: {} });
      assert.equal(result.code, EXIT.findings);
      for (const [name, secret] of Object.entries(SECRETS)) {
        assert.ok(!result.out.includes(secret) && !result.err.includes(secret), `${name} leaked (json ${json})`);
      }
      if (json) assertContract("diagnose", result.json);
    }
    // Without --log, no log is read and there is no excerpt.
    const plain = await capture(runDiagnose, {
      argv: ["--root", FIXTURE, "--needs", "needs.json", "--json"],
      root: dir,
      env: {},
    });
    assert.equal(plain.json.excerpt, null);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("ci-kit diagnose", () => {
  const files = () => {
    const dir = mkdtempSync(join(tmpdir(), "ci-kit-diag-"));
    writeFileSync(join(dir, "fail.json"), JSON.stringify(needs(plan("impact", ["worker"]), { worker: failed })));
    writeFileSync(join(dir, "pass.json"), JSON.stringify(needs(plan("impact", ["worker"]), ran(["worker"]))));
    writeFileSync(join(dir, "array.json"), "[]");
    writeFileSync(join(dir, "bad.json"), "{");
    mkdirSync(join(dir, "dir.json"));
    return dir;
  };

  it("diagnoses a saved needs file (golden --json, exit 1) and passes a good one (exit 0)", async () => {
    const dir = files();
    const failing = await capture(runDiagnose, {
      argv: ["--root", FIXTURE, "--needs", "fail.json", "--json"],
      root: dir,
      env: {},
    });
    assert.equal(failing.code, EXIT.findings);
    assertContract("diagnose", failing.json);
    assertGolden("diagnose", failing.json);
    const text = await capture(runDiagnose, { argv: ["--root", FIXTURE, "--needs", "fail.json"], root: dir, env: {} });
    assert.equal(text.code, EXIT.findings);
    assert.match(text.out, /^diagnose: pull_request, 1 diagnosis\(es\), CI result fails$/m);
    assert.match(text.out, /^failure worker: worker failed$/m);
    assert.match(text.out, /^ {2}what to do: Open the job's log/m);
    const passing = await capture(runDiagnose, {
      argv: ["--root", FIXTURE, "--needs", "pass.json", "--json"],
      root: dir,
      env: {},
    });
    assert.equal(passing.code, EXIT.ok);
    assert.equal(passing.json.ok, true);
    assert.deepEqual(passing.json.diagnoses, []);
    // --draft and --branch change the context the judge and the diagnoses read.
    const draft = await capture(runDiagnose, {
      argv: ["--root", FIXTURE, "--needs", "pass.json", "--draft", "--branch", "main", "--label", "x", "--json"],
      root: dir,
      env: {},
    });
    assert.equal(draft.code, EXIT.findings);
    assert.deepEqual(draft.json.context, { event: "pull_request", branch: "main", draft: true, labels: ["x"] });
    assert.ok(draft.json.diagnoses.some((item) => item.class === "draft"));
    // A manual run with pinnedSha isn't judged locally: its sha input isn't known.
    const manual = await capture(runDiagnose, {
      argv: ["--root", FIXTURE, "--needs", "pass.json", "--event", "workflow_dispatch", "--json"],
      root: dir,
      env: {},
    });
    assert.equal(manual.json.verdict, null);
    assert.ok(manual.json.notes.some((note) => /sha input wasn't given/.test(note)));
    rmSync(dir, { recursive: true, force: true });
  });

  it("exits 2 on usage errors, 3 on a config error and 4 on a file it can't read", async () => {
    const dir = files();
    const code = async (argv) => (await capture(runDiagnose, { argv, root: dir, env: {} })).code;
    assert.equal(await code([]), EXIT.usage);
    assert.equal(await code(["--needs"]), EXIT.usage);
    assert.equal(await code(["--needs", "a", "--needs", "b"]), EXIT.usage);
    assert.equal(await code(["--run-id", "0"]), EXIT.usage);
    assert.equal(await code(["--run-id", "12"]), EXIT.usage, "no repository");
    assert.equal(await code(["--needs", "fail.json", "--event", "Push!"]), EXIT.usage);
    assert.equal(await code(["--needs", "fail.json", "--branch", "a b"]), EXIT.usage);
    assert.equal(await code(["--needs", "fail.json", "--label", "x".repeat(51)]), EXIT.usage);
    assert.equal(await code(["--needs", "fail.json", "--config", "../c.json"]), EXIT.usage);
    assert.equal(await code(["--root", FIXTURE, "--needs", "fail.json", "--config", "none.json"]), EXIT.config);
    const unreadableConfig = await capture(runDiagnose, {
      argv: ["--root", dir, "--needs", "fail.json", "--config", "dir.json", "--json"],
      root: dir,
      env: {},
    });
    assert.equal(unreadableConfig.code, EXIT.environment);
    assertContract("diagnose", unreadableConfig.json);
    for (const file of ["none.json", "bad.json", "array.json", "dir.json"]) {
      const result = await capture(runDiagnose, {
        argv: ["--root", FIXTURE, "--needs", file, "--json"],
        root: dir,
        env: {},
      });
      assert.equal(result.code, EXIT.environment, file);
      assertContract("diagnose", result.json);
    }
    assert.equal(await code(["--root", FIXTURE, "--needs", "fail.json", "--log", "none.log"]), EXIT.environment);
    // Through the CLI: a usage error goes to stderr with the shared exit codes.
    const usage = cli(["diagnose", "--needs"]);
    assert.equal(usage.status, EXIT.usage);
    assert.equal(usage.stdout, "");
    assert.match(usage.stderr, /^ci-kit diagnose: --needs needs a value\nusage: ci-kit diagnose /);
    rmSync(dir, { recursive: true, force: true });
  });

  it("reads a run from the jobs API: a timeout, the failed step, the pull request's context", async () => {
    const dir = files();
    const asked = [];
    const job = (name, conclusion, steps = []) => ({ name, status: "completed", conclusion, steps });
    const answers = {
      "/repos/o/r/actions/runs/42": {
        event: "pull_request",
        status: "completed",
        run_attempt: 1,
        head_sha: "a".repeat(40),
        pull_requests: [{ number: 7 }],
      },
      "/repos/o/r/actions/runs/42/jobs": {
        total_count: 9,
        jobs: [
          job("changes", "success"),
          job("build", "success"),
          job("worker", "timed_out", [
            { name: "Set up job", conclusion: "success" },
            { name: "Run the worker tests", conclusion: "failure" },
          ]),
          job("test-api", "cancelled"),
          ...["test-web", "migrations", "e2e", "release-gate"].map((name) => job(name, "skipped")),
          job("result", "failure"),
        ],
      },
      "/repos/o/r/pulls/7": { base: { ref: "develop" }, draft: false, labels: [{ name: "ci:x" }] },
    };
    answers["/repos/o/r/actions/runs/42/attempts/1/jobs"] = answers["/repos/o/r/actions/runs/42/jobs"];
    const get = async (path, token) => {
      asked.push(path);
      assert.equal(token, "t0ken");
      const answer = answers[path.split("?")[0]];
      if (!answer) throw Object.assign(new Error(`HTTP 404 for ${path.split("?")[0]}`), { status: 404 });
      return answer;
    };
    const apiOnly = await capture(runDiagnose, {
      argv: ["--root", FIXTURE, "--run-id", "42", "--repository", "o/r", "--json"],
      root: dir,
      env: { GITHUB_TOKEN: "t0ken" },
      get,
    });
    assert.equal(apiOnly.code, EXIT.findings);
    assertContract("diagnose", apiOnly.json);
    assert.ok(!apiOnly.out.includes("t0ken"));
    assert.deepEqual(apiOnly.json.context, {
      event: "pull_request",
      branch: "develop",
      draft: false,
      labels: ["ci:x"],
    });
    assert.equal(apiOnly.json.verdict, null);
    assert.equal(apiOnly.json.plan.usable, null);
    assert.deepEqual(
      apiOnly.json.diagnoses.map((item) => [item.class, item.job, item.step ?? null]),
      [
        ["cancellation", "test-api", null],
        ["timeout", "worker", "Run the worker tests"],
      ]
    );
    assert.ok(apiOnly.json.notes.some((note) => /no job outputs/.test(note)));
    // Both: the saved needs give the plan, the API the timeout.
    writeFileSync(
      join(dir, "timeout.json"),
      JSON.stringify(needs(plan("impact", ["worker"]), { worker: failed, "test-api": skipped }))
    );
    const both = await capture(runDiagnose, {
      argv: ["--root", FIXTURE, "--run-id", "42", "--needs", "timeout.json", "--json"],
      root: dir,
      env: { GITHUB_TOKEN: "t0ken", GITHUB_REPOSITORY: "o/r" },
      get,
    });
    assert.equal(both.json.verdict.ok, false);
    assert.deepEqual(
      both.json.diagnoses.map((item) => [item.class, item.job]),
      [["timeout", "worker"]]
    );
    // An API error is an environment error, and names no token.
    const missing = await capture(runDiagnose, {
      argv: ["--root", FIXTURE, "--run-id", "43", "--repository", "o/r", "--json"],
      root: dir,
      env: { GITHUB_TOKEN: "t0ken" },
      get,
    });
    assert.equal(missing.code, EXIT.environment);
    assert.match(missing.json.error, /^can't read run 43 from the API \(HTTP 404/);
    assert.ok(asked.every((path) => path.startsWith("/repos/o/r/")));
    rmSync(dir, { recursive: true, force: true });
  });

  it("maps the jobs API's display names to job ids through the workflow", () => {
    const workflow = [
      "on: pull_request",
      "jobs:",
      "  unit:",
      "    name: Unit tests",
      "    strategy:",
      "      matrix:",
      "        os: [a, b]",
      "    runs-on: ubuntu-latest",
      "    steps: [{ run: 'true' }]",
      "  lint:",
      "    runs-on: ubuntu-latest",
      "    steps: [{ run: 'true' }]",
      "",
    ].join("\n");
    const { byJob, notes } = jobsFromApi(
      [
        { name: "Unit tests (a)", status: "completed", conclusion: "success" },
        { name: "Unit tests (b)", status: "completed", conclusion: "timed_out" },
        { name: "lint", status: "in_progress", conclusion: null },
        { name: "someone else", status: "completed", conclusion: "success" },
        { name: "odd", status: "completed", conclusion: "Not A Conclusion" },
      ],
      workflow
    );
    assert.deepEqual(Object.fromEntries(byJob), {
      unit: { conclusions: ["success", "timed_out"], steps: [null, null] },
      lint: { conclusions: ["in_progress"], steps: [null] },
    });
    assert.deepEqual(notes, ["2 job(s) of the run don't match a job of the workflow and were left out"]);
    assert.deepEqual(needsFromApi(byJob, "result"), { unit: { result: "failure" }, lint: { result: "in_progress" } });
    // Without a workflow, a job is matched by its id.
    assert.deepEqual(
      [...jobsFromApi([{ name: "odd", status: "completed", conclusion: "x!" }], null).byJob],
      [["odd", { conclusions: ["unknown"], steps: [null] }]]
    );
  });
});

describe("diagnose: what the jobs API can't tell, and the review's edge cases", () => {
  it("leaves a job the jobs API doesn't name, or hasn't finished, to a note", () => {
    const api = new Map([
      ["changes", { conclusions: ["success"], steps: [null] }],
      ["worker", { conclusions: ["in_progress"], steps: [null] }],
    ]);
    const apiNeeds = needsFromApi(api, "result");
    const result = diagnoseRun(CONFIG, apiNeeds, READY, { api, outputsKnown: false });
    assert.deepEqual(result.diagnoses, []);
    assert.ok(result.notes.some((note) => /^worker haven't finished/.test(note)));
    assert.ok(result.notes.some((note) => /^build, .* aren't among the run's jobs/.test(note)));
    // The plan job itself unnamed: the plan is unknown, not unusable.
    const noPlan = diagnoseRun(CONFIG, { build: { result: "failure" } }, READY, { outputsKnown: false });
    assert.equal(noPlan.plan.usable, null);
    assert.deepEqual(
      noPlan.diagnoses.map((item) => [item.class, item.job]),
      [["failure", "build"]]
    );
    assert.ok(noPlan.notes.some((note) => /plan job changes isn't among the run's jobs/.test(note)));
    // With saved needs, a missing job is still a wiring diagnosis.
    const saved = diagnoseRun(CONFIG, needs(plan("impact", ["worker"]), { worker: undefined }), READY);
    assert.deepEqual(
      saved.diagnoses.map((item) => [item.class, item.cause, item.job]),
      [["wiring", "not-in-needs", "worker"]]
    );
  });

  it("calls a deselected job that was cancelled under exactPlan a cancellation, not a job that ran", () => {
    const value = needs(plan("impact", ["worker"]), { worker: success, "test-api": { result: "cancelled" } });
    assert.equal(verifyResults(EXACT, value, READY).ok, false);
    assert.deepEqual(
      diagnoseRun(EXACT, value, READY).diagnoses.map((item) => [item.class, item.job, item.detail]),
      [
        [
          "cancellation",
          "test-api",
          "test-api was cancelled (deselected by the plan, under exactPlan, so it had to skip)",
        ],
      ]
    );
  });

  it("reports a missing plan job once, as wiring", () => {
    const result = diagnoseRun(CONFIG, needs(undefined, ran([...PLANNED])), READY);
    assert.deepEqual(
      result.diagnoses.map((item) => [item.class, item.job]),
      [["wiring", "changes"]]
    );
    assert.deepEqual(result.plan, { usable: false, mode: null, problems: ["changes isn't in needs"] });
  });

  it("reads at most one byte past 16 MiB, by bytes, whatever the file reports", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "ci-kit-diag-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(join(dir, "pass.json"), JSON.stringify(needs(plan("impact", []))));
    const limit = 16 * 1024 * 1024;
    const log = (file) =>
      capture(runDiagnose, {
        argv: ["--root", FIXTURE, "--needs", "pass.json", "--log", file, "--json"],
        root: dir,
        env: {},
      });
    // Exactly 16 MiB passes; one byte more doesn't.
    writeFileSync(join(dir, "exact.log"), Buffer.alloc(limit, "a\n"));
    assert.equal((await log("exact.log")).code, EXIT.ok);
    // Two-byte characters: fewer characters than the limit, more bytes.
    writeFileSync(join(dir, "wide.log"), "é".repeat(limit / 2 + 1));
    assert.equal((await log("wide.log")).json.error, "wide.log is larger than 16 MiB");
    writeFileSync(join(dir, "wide-exact.log"), "é\n".repeat(limit / 3) + "x".repeat(limit % 3));
    assert.equal((await log("wide-exact.log")).code, EXIT.ok);
    // A device that never ends, and a named pipe with no writer, are refused without waiting.
    if (process.platform !== "win32") {
      assert.equal((await log("/dev/zero")).json.error, "/dev/zero isn't a regular file");
      execFileSync("mkfifo", [join(dir, "pipe.log")]);
      assert.equal((await log("pipe.log")).json.error, "pipe.log isn't a regular file");
      const saved = await capture(runDiagnose, {
        argv: ["--root", FIXTURE, "--needs", "pipe.log", "--json"],
        root: dir,
        env: {},
      });
      assert.equal(saved.code, EXIT.environment);
    }
  });

  it("refuses a file over 16 MiB before reading it", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "ci-kit-diag-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(join(dir, "pass.json"), JSON.stringify(needs(plan("impact", []))));
    writeFileSync(join(dir, "huge.log"), "");
    truncateSync(join(dir, "huge.log"), 16 * 1024 * 1024 + 1);
    const result = await capture(runDiagnose, {
      argv: ["--root", FIXTURE, "--needs", "pass.json", "--log", "huge.log", "--json"],
      root: dir,
      env: {},
    });
    assert.equal(result.code, EXIT.environment);
    assert.equal(result.json.error, "huge.log is larger than 16 MiB");
  });

  it("judges a merge group's impact plan as CI result did, with the base's config", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ci-kit-diag-"));
    const root = join(dir, "repo");
    cpSync(FIXTURE, root, { recursive: true });
    const configFile = join(root, ".github/ci-kit.json");
    writeFileSync(
      configFile,
      JSON.stringify({ ...JSON.parse(readFileSync(configFile, "utf8")), mergeQueue: { plan: "impact" } })
    );
    writeFileSync(join(dir, "queue.json"), JSON.stringify(needs(plan("impact", ["worker"]), ran(["worker"]))));
    const withBranch = await capture(runDiagnose, {
      argv: ["--root", root, "--needs", "queue.json", "--event", "merge_group", "--branch", "develop", "--json"],
      root: dir,
      env: {},
    });
    assert.equal(withBranch.code, EXIT.ok, withBranch.out);
    assertContract("diagnose", withBranch.json);
    assert.equal(withBranch.json.verdict.ok, true);
    assert.equal(withBranch.json.plan.usable, true);
    assert.ok(withBranch.json.notes.some((note) => /as if CI result read the config from its base/.test(note)));
    // Without a branch, the plan can't be scoped: a note says what to pass.
    const noBranch = await capture(runDiagnose, {
      argv: ["--root", root, "--needs", "queue.json", "--event", "merge_group", "--json"],
      root: dir,
      env: {},
    });
    assert.ok(noBranch.json.notes.some((note) => /target branch isn't known.*pass --branch/.test(note)));
    // Unjudged, not failed: a valid impact plan isn't reported as unusable.
    assert.equal(noBranch.code, EXIT.ok);
    assert.equal(noBranch.json.verdict, null);
    assert.equal(noBranch.json.plan.usable, null);
    assert.deepEqual(noBranch.json.diagnoses, []);
    // From the jobs API: the target branch from the merge queue's branch name, and a run still going.
    const sha = "b".repeat(40);
    const get = async (path) =>
      ({
        "/repos/o/r/actions/runs/9": {
          event: "merge_group",
          status: "in_progress",
          head_sha: sha,
          head_branch: `gh-readonly-queue/develop/pr-12-${"c".repeat(40)}`,
          pull_requests: [],
        },
        "/repos/o/r/actions/runs/9/jobs": {
          total_count: 1,
          jobs: [{ name: "changes", status: "completed", conclusion: "success" }],
        },
      })[path.split("?")[0]];
    const api = await capture(runDiagnose, {
      argv: ["--root", root, "--run-id", "9", "--repository", "o/r", "--needs", "queue.json", "--json"],
      root: dir,
      env: { GITHUB_TOKEN: "t" },
      get,
    });
    assert.equal(api.json.context.branch, "develop");
    assert.equal(api.json.verdict.ok, true);
    assert.ok(api.json.notes.includes("run 9 hasn't completed: diagnose it again when it has"));
    const apiOnly = await capture(runDiagnose, {
      argv: ["--root", root, "--run-id", "9", "--repository", "o/r", "--json"],
      root: dir,
      env: { GITHUB_TOKEN: "t" },
      get,
    });
    assert.equal(apiOnly.code, EXIT.findings, "a run that hasn't completed isn't ok");
    assert.deepEqual(apiOnly.json.diagnoses, []);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("diagnose: a failed job the workflow can't place (#134 review)", () => {
  it("counts the finished jobs left out that didn't pass", () => {
    const mapped = jobsFromApi(
      [
        { name: "changes", status: "completed", conclusion: "success" },
        { name: "Build and Test", status: "completed", conclusion: "failure" },
        { name: "Lint (fast)", status: "completed", conclusion: "skipped" },
        { name: "Docs site", status: "in_progress", conclusion: null },
      ],
      null
    );
    assert.deepEqual([...mapped.byJob.keys()], ["changes"]);
    assert.equal(mapped.unplacedFailing, 1);
  });

  it("is incomplete, never ok, when a job that failed is left out and no verdict was saved", async () => {
    // The fixture has no workflow file, so the run's jobs are matched by id: "Build and Test" can't be.
    const runs = {
      "/repos/o/r/actions/runs/77": {
        event: "pull_request",
        head_branch: "feature",
        head_sha: "a".repeat(40),
        status: "completed",
        run_attempt: 1,
        pull_requests: [],
      },
      "/repos/o/r/actions/runs/77/jobs": {
        total_count: 3,
        jobs: [
          { name: "changes", status: "completed", conclusion: "success" },
          { name: "Build and Test", status: "completed", conclusion: "failure" },
          { name: "result", status: "completed", conclusion: "success" },
        ],
      },
    };
    runs["/repos/o/r/actions/runs/77/attempts/1/jobs"] = runs["/repos/o/r/actions/runs/77/jobs"];
    const get = async (path) => {
      const answer = runs[path.split("?")[0]];
      if (!answer) throw Object.assign(new Error(`HTTP 404 for ${path.split("?")[0]}`), { status: 404 });
      return answer;
    };
    const dir = mkdtempSync(join(tmpdir(), "ci-kit-diagnose-unplaced-"));
    const result = await capture(runDiagnose, {
      argv: ["--root", FIXTURE, "--run-id", "77", "--repository", "o/r", "--json"],
      root: dir,
      env: { GITHUB_TOKEN: "t" },
      get,
    });
    rmSync(dir, { recursive: true, force: true });
    assert.equal(result.code, EXIT.findings, JSON.stringify(result.json?.notes ?? result.out));
    assert.equal(result.json.ok, false);
    assert.ok(result.json.notes.some((note) => /1 job\(s\) that didn't pass couldn't be matched/.test(note)));
  });
});

describe("diagnose: a workflow file name GitHub accepts (#134 review)", () => {
  it("reads a workflow whose file name has a space, placing a job by its display name", async () => {
    const root = mkdtempSync(join(tmpdir(), "ci-kit-diagnose-space-"));
    cpSync(FIXTURE, root, { recursive: true });
    const config = JSON.parse(readFileSync(join(root, ".github/ci-kit.json"), "utf8"));
    config.workflow = "./.github/workflows/CI checks.yml";
    writeFileSync(join(root, ".github/ci-kit.json"), JSON.stringify(config));
    mkdirSync(join(root, ".github/workflows"), { recursive: true });
    writeFileSync(
      join(root, ".github/workflows/CI checks.yml"),
      [
        "on: pull_request",
        "jobs:",
        "  worker:",
        "    name: Worker tests",
        "    runs-on: ubuntu-latest",
        "    steps: [{ run: 'true' }]",
        "",
      ].join("\n")
    );
    const runs = {
      "/repos/o/r/actions/runs/78": {
        event: "pull_request",
        head_branch: "feature",
        head_sha: "a".repeat(40),
        status: "completed",
        run_attempt: 1,
        pull_requests: [],
      },
      "/repos/o/r/actions/runs/78/jobs": {
        total_count: 1,
        jobs: [{ name: "Worker tests", status: "completed", conclusion: "failure" }],
      },
    };
    runs["/repos/o/r/actions/runs/78/attempts/1/jobs"] = runs["/repos/o/r/actions/runs/78/jobs"];
    const get = async (path) => {
      const answer = runs[path.split("?")[0]];
      if (!answer) throw Object.assign(new Error(`HTTP 404 for ${path.split("?")[0]}`), { status: 404 });
      return answer;
    };
    const result = await capture(runDiagnose, {
      argv: ["--root", root, "--run-id", "78", "--repository", "o/r", "--json"],
      root,
      env: { GITHUB_TOKEN: "t" },
      get,
    });
    rmSync(root, { recursive: true, force: true });
    const notes = result.json?.notes ?? [];
    assert.ok(!notes.some((note) => /can't be read/.test(note)), notes.join("; "));
    assert.ok(!notes.some((note) => /couldn't be matched|were left out/.test(note)), notes.join("; "));
    assert.ok(
      result.json.diagnoses.some((item) => item.job === "worker"),
      JSON.stringify(result.json.diagnoses)
    );
  });

  it("keeps a workflow path to the checkout: no traversal, absolute path or control character", () => {
    assert.equal(workflowPath("./.github/workflows/CI checks.yml"), ".github/workflows/CI checks.yml");
    for (const bad of ["", "/etc/passwd", "../x.yml", ".github/../x.yml", "a//b.yml", "a\\b.yml", "a\u0001.yml"]) {
      assert.throws(() => workflowPath(bad), /must be a path inside the repository/, JSON.stringify(bad));
    }
  });
});

describe("diagnose: review comments on #86", () => {
  it("tells a rejected plan from a plan job that didn't succeed", () => {
    // The plan job succeeded, but its impact plan doesn't fit a release pull request.
    const value = needs(plan("impact", ["worker"]), ran(["worker"]));
    const result = diagnoseRun(CONFIG, value, RELEASE);
    const skippedJobs = result.diagnoses.filter((item) => item.result === "skipped" && PLANNED.includes(item.job));
    assert.ok(skippedJobs.length > 0);
    for (const item of skippedJobs) assert.equal(item.cause, "rejected-plan");
    // A plan job that failed still points at the guard.
    const failedPlan = diagnoseRun(CONFIG, needs({ result: "failure" }, ran(["worker"])), READY);
    assert.ok(failedPlan.diagnoses.some((item) => item.cause === "no-fail-open"));
  });

  it("keeps a manual run's requirements when the plan's outputs aren't known", () => {
    const manualConfig = normalizeConfig({
      ...RAW_FIXTURE,
      manual: { event: "workflow_dispatch", jobs: [RELEASE_JOBS[0]] },
    });
    const [required, ...others] = RELEASE_JOBS;
    const value = {
      changes: success,
      build: success,
      [required]: skipped,
      ...(others[0] ? { [others[0]]: success } : {}),
    };
    const result = diagnoseRun(manualConfig, value, { ...READY, event: "workflow_dispatch" }, { outputsKnown: false });
    const jobs = result.diagnoses.map((item) => [item.cause, item.job]);
    assert.deepEqual(jobs[0], ["required-skipped", required]);
    if (others[0]) {
      assert.deepEqual(jobs[1], ["manual-ran", others[0]]);
      assert.match(result.diagnoses[1].todo, /manual\.jobs/);
      assert.doesNotMatch(result.diagnoses[1].todo, /exactPlan/);
    }
  });

  it("names the failed step of the matrix leg the diagnosis comes from", () => {
    const { byJob } = jobsFromApi(
      [
        {
          name: "worker",
          status: "completed",
          conclusion: "failure",
          steps: [{ name: "Compile", conclusion: "failure" }],
        },
        {
          name: "worker",
          status: "completed",
          conclusion: "timed_out",
          steps: [{ name: "Integration tests", conclusion: "cancelled" }],
        },
      ],
      null
    );
    const result = diagnoseRun(CONFIG, needs(plan("impact", ["worker"]), { worker: failed }), READY, { api: byJob });
    assert.deepEqual(
      result.diagnoses.map((item) => [item.class, item.step]),
      [["timeout", "Integration tests"]]
    );
    const noStep = new Map([["worker", { conclusions: ["failure", "timed_out"], steps: ["Compile", null] }]]);
    const bare = diagnoseRun(CONFIG, needs(plan("impact", ["worker"]), { worker: failed }), READY, { api: noStep });
    assert.equal(bare.diagnoses[0].step, undefined);
  });

  it("masks a quoted value through its closing quote", () => {
    assert.equal(redact('password="a b \\" c" next'), "password=*** next");
    assert.equal(redact("token: 'two words'"), "token: ***");
    assert.equal(redact('secret="never closed and spaced'), "secret=***");
    assert.equal(redact("password=plainvalue tail"), "password=*** tail");
  });

  it("uses the jobs API with saved needs only for a known attempt, and survives an unreadable pull request", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ci-kit-diag-"));
    writeFileSync(join(dir, "fail.json"), JSON.stringify(needs(plan("impact", ["worker"]), { worker: failed })));
    const asked = [];
    const get = async (path) => {
      asked.push(path);
      const answers = {
        "/repos/o/r/actions/runs/5": {
          event: "pull_request",
          status: "completed",
          run_attempt: 2,
          head_sha: "d".repeat(40),
          pull_requests: [{ number: 3 }],
        },
        "/repos/o/r/actions/runs/5/attempts/2/jobs": {
          total_count: 1,
          jobs: [{ name: "worker", status: "completed", conclusion: "timed_out", steps: [] }],
        },
        "/repos/o/r/actions/runs/5/attempts/1/jobs": {
          total_count: 1,
          jobs: [{ name: "worker", status: "completed", conclusion: "failure", steps: [] }],
        },
      };
      const answer = answers[path.split("?")[0]];
      if (!answer) throw Object.assign(new Error(`HTTP 403 for ${path.split("?")[0]}`), { status: 403 });
      return answer;
    };
    const run = (extra) =>
      capture(runDiagnose, {
        argv: ["--root", FIXTURE, "--run-id", "5", "--repository", "o/r", "--needs", "fail.json", ...extra, "--json"],
        root: dir,
        env: { GITHUB_TOKEN: "t" },
        get,
      });
    // No attempt: the latest attempt's timeout doesn't relabel the saved failure.
    const latest = await run([]);
    assert.equal(latest.code, EXIT.findings);
    assert.deepEqual(
      latest.json.diagnoses.map((item) => [item.class, item.job]),
      [["failure", "worker"]]
    );
    assert.ok(latest.json.notes.some((note) => /has 2 attempts.*pass --attempt/.test(note)));
    assert.ok(latest.json.notes.some((note) => /the token needs pull-requests: read/.test(note)));
    const first = await run(["--attempt", "1"]);
    assert.deepEqual(
      first.json.diagnoses.map((item) => item.class),
      ["failure"]
    );
    assert.ok(
      asked.includes("/repos/o/r/actions/runs/5/attempts/1/jobs?per_page=100&page=1") ||
        asked.some((p) => p.startsWith("/repos/o/r/actions/runs/5/attempts/1/jobs"))
    );
    // The whole context given: the pull request isn't read at all.
    asked.length = 0;
    await run(["--branch", "develop", "--draft", "--label", "x"]);
    assert.ok(!asked.some((path) => path.includes("/pulls/")));
    // --attempt needs --run-id and a number.
    assert.equal(
      (await capture(runDiagnose, { argv: ["--needs", "fail.json", "--attempt", "1"], root: dir, env: {} })).code,
      EXIT.usage
    );
    assert.equal((await run(["--attempt", "0"])).code, EXIT.usage);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("diagnose: follow-up review comments on #86", () => {
  it("never calls an unfinished job one that ran, and lets an ended leg decide over a queued one", () => {
    const manualConfig = normalizeConfig({
      ...RAW_FIXTURE,
      manual: { event: "workflow_dispatch", jobs: [] },
    });
    const value = { changes: success, build: success, e2e: { result: "queued" }, "release-gate": skipped };
    const api = diagnoseRun(manualConfig, value, { ...READY, event: "workflow_dispatch" }, { outputsKnown: false });
    assert.ok(!api.diagnoses.some((item) => item.cause === "ran-deselected"));
    assert.ok(api.notes.some((note) => /^e2e haven't finished/.test(note)));
    assert.deepEqual(
      needsFromApi(new Map([["worker", { conclusions: ["queued", "failure"], steps: [null, "Compile"] }]]), "result"),
      { worker: { result: "failure" } }
    );
    assert.deepEqual(
      needsFromApi(new Map([["worker", { conclusions: ["success", "in_progress"], steps: [null, null] }]]), "result"),
      { worker: { result: "in_progress" } }
    );
  });

  it("takes a ready pull request with no labels from the options, and names what it assumes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ci-kit-diag-"));
    writeFileSync(join(dir, "pass.json"), JSON.stringify(needs(plan("impact", ["worker"]), ran(["worker"]))));
    const asked = [];
    const get = async (path) => {
      asked.push(path);
      const answers = {
        "/repos/o/r/actions/runs/8": {
          event: "pull_request",
          status: "completed",
          run_attempt: 1,
          pull_requests: [{ number: 4 }],
        },
        "/repos/o/r/actions/runs/8/attempts/1/jobs": { total_count: 0, jobs: [] },
      };
      const answer = answers[path.split("?")[0]];
      if (!answer) throw Object.assign(new Error("HTTP 403"), { status: 403 });
      return answer;
    };
    const run = (extra) =>
      capture(runDiagnose, {
        argv: ["--root", FIXTURE, "--run-id", "8", "--repository", "o/r", "--needs", "pass.json", ...extra, "--json"],
        root: dir,
        env: { GITHUB_TOKEN: "t" },
        get,
      });
    const ready = await run(["--branch", "develop", "--ready", "--no-labels"]);
    assert.equal(ready.code, EXIT.ok);
    assert.deepEqual(ready.json.context, { event: "pull_request", branch: "develop", draft: false, labels: [] });
    assert.ok(!asked.some((path) => path.includes("/pulls/")));
    const partly = await run(["--branch", "develop"]);
    assert.ok(
      partly.json.notes.some((note) =>
        /can't be read \(the token needs pull-requests: read\), so this assumes not a draft, no labels:/.test(note)
      )
    );
    const usage = (argv) => capture(runDiagnose, { argv: ["--needs", "pass.json", ...argv], root: dir, env: {} });
    assert.equal((await usage(["--draft", "--ready"])).code, EXIT.usage);
    assert.equal((await usage(["--no-labels", "--label", "x"])).code, EXIT.usage);
    rmSync(dir, { recursive: true, force: true });
  });

  it("reads the jobs of the attempt the run reports, and leaves saved needs alone when it reports none", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ci-kit-diag-"));
    writeFileSync(join(dir, "fail.json"), JSON.stringify(needs(plan("impact", ["worker"]), { worker: failed })));
    let attempt = 1;
    const asked = [];
    const get = async (path) => {
      asked.push(path.split("?")[0]);
      const run = { event: "pull_request", status: "completed", ...(attempt === null ? {} : { run_attempt: attempt }) };
      const answers = {
        "/repos/o/r/actions/runs/6": run,
        // A re-run started after the run was read: the latest jobs are attempt 2's.
        "/repos/o/r/actions/runs/6/jobs": {
          total_count: 1,
          jobs: [{ name: "worker", status: "completed", conclusion: "timed_out", steps: [] }],
        },
        "/repos/o/r/actions/runs/6/attempts/1/jobs": {
          total_count: 1,
          jobs: [
            {
              name: "worker",
              status: "completed",
              conclusion: "failure",
              steps: [{ name: "Build", conclusion: "failure" }],
            },
          ],
        },
      };
      return answers[path.split("?")[0]];
    };
    const run = () =>
      capture(runDiagnose, {
        argv: [
          ...["--root", FIXTURE, "--run-id", "6", "--repository", "o/r", "--needs", "fail.json"],
          ...["--branch", "develop", "--ready", "--no-labels", "--json"],
        ],
        root: dir,
        env: { GITHUB_TOKEN: "t" },
        get,
      });
    const first = await run();
    assert.deepEqual(
      first.json.diagnoses.map((item) => [item.class, item.step ?? null]),
      [["failure", "Build"]]
    );
    assert.ok(asked.includes("/repos/o/r/actions/runs/6/attempts/1/jobs"));
    assert.ok(!asked.includes("/repos/o/r/actions/runs/6/jobs"));
    attempt = null;
    const unknown = await run();
    assert.deepEqual(
      unknown.json.diagnoses.map((item) => [item.class, item.step ?? null]),
      [["failure", null]]
    );
    assert.ok(unknown.json.notes.some((note) => /doesn't say its attempt.*pass --attempt/.test(note)));
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("diagnose: third round of review comments on #86", () => {
  it("masks each part of a value split at a lone carriage return, and overlapping values whole", () => {
    const log = "::add-mask::alpha%0Dbravo\nuses alpha and bravo apart\n";
    assert.deepEqual(maskedValues(log).sort(), ["alpha", "alpha\rbravo", "bravo"].sort());
    assert.equal(redact("uses alpha and bravo apart", maskedValues(log)), "uses *** and *** apart");
    // Hiding "abcdef" first would leave "gh" of the overlapping "efgh" showing.
    assert.equal(redact("x abcdefgh y", ["abcdef", "efgh"]), "x *** y");
    assert.equal(redact("aaaa", ["aa"]), "***");
    assert.equal(redact("no mask here", ["absent"]), "no mask here");
  });

  it("finds masks, mask commands and token shapes all in the original text", () => {
    // A mask that holds `::add-mask::` is hidden whole, not cut at the command.
    const value = "private::add-mask::value";
    const log = `::add-mask::${value.replaceAll("%", "%25")}\nsaw ${value} here\n`;
    // A line that names the command mid-line registers its tail too: more is hidden, never less.
    assert.ok(maskedValues(log).includes(value));
    // The command's tail to the end of the line is hidden as well, wherever the command sits.
    assert.equal(redact(`saw ${value} here`, [value]), "saw ***");
    assert.equal(redact(`saw ${value}\nnext`, [value]), "saw ***\nnext");
    assert.ok(!redact(`saw ${value} here`, maskedValues(log)).includes("private"));
    assert.equal(redact(`::add-mask::${value}`, [value]), "::add-mask::***");
    // A mask over the start of a token doesn't keep the token's pattern from hiding the rest.
    const token = `ghp_${"A".repeat(36)}`;
    assert.equal(redact(`x ${token} y`, [token.slice(0, 10)]), "x *** y");
    // Prefixes stay: the scheme, the keyword, Bearer and its space, the @.
    assert.equal(redact("https://user:pass@host", []), "https://***@host");
    assert.equal(redact("Authorization: Bearer abcdefgh12345", []), "Authorization: Bearer ***");
    assert.equal(redact("aaaaaaaa", ["aaa"]), "***");
  });

  it("calls a saved cancellation that the jobs API shows timed out a timeout, at its step", () => {
    const value = needs(plan("impact", ["worker"]), { worker: { result: "cancelled" } });
    const api = new Map([["worker", { conclusions: ["timed_out", "cancelled"], steps: ["Compile", "Wait"] }]]);
    const found = diagnoseRun(CONFIG, value, READY, { api });
    assert.deepEqual(
      found.diagnoses.map((item) => [item.class, item.job, item.step ?? null]),
      [["timeout", "worker", "Compile"]]
    );
    const plain = diagnoseRun(CONFIG, value, READY, {
      api: new Map([["worker", { conclusions: ["cancelled"], steps: ["Wait"] }]]),
    });
    assert.deepEqual(
      plain.diagnoses.map((item) => [item.class, item.step ?? null]),
      [["cancellation", "Wait"]]
    );
  });

  it("keeps the diagnostics within what the job summary has left, whole lines first", () => {
    const lines = ["", "#### Diagnostics", "", "- **failure** a: x", "  - What to do: y", `- Note: ${"z".repeat(100)}`];
    assert.deepEqual(diagnosesWithin(lines, 1000), lines);
    const cut = diagnosesWithin(lines, 160);
    assert.deepEqual(cut.slice(0, 4), lines.slice(0, 4));
    assert.match(cut.at(-1), /don't fit in the job summary/);
    assert.ok(cut.reduce((sum, line) => sum + Buffer.byteLength(line) + 1, 0) <= 160);
    assert.deepEqual(diagnosesWithin(lines, 20), []);
  });

  it("keeps CI result's summary under 1 MiB when a huge plan problem repeats in the diagnostics", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "ci-kit-diag-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const summaryPath = join(dir, "summary.md");
    const limit = 1024 * 1024;
    const resultInto = async (before, value) => {
      writeFileSync(summaryPath, before);
      const previous = process.env.GITHUB_STEP_SUMMARY;
      const write = process.stdout.write;
      process.env.GITHUB_STEP_SUMMARY = summaryPath;
      process.stdout.write = () => true;
      try {
        await runResult({
          root: FIXTURE,
          configPath: ".github/ci-kit.json",
          configSource: "workspace",
          token: "",
          needsJson: JSON.stringify(value),
          sha: "",
          payload: { pull_request: { number: 7, draft: false, base: { ref: "develop" } } },
          env: { GITHUB_EVENT_NAME: "pull_request", GITHUB_REPOSITORY: "o/r" },
        });
      } finally {
        process.stdout.write = write;
        if (previous === undefined) delete process.env.GITHUB_STEP_SUMMARY;
        else process.env.GITHUB_STEP_SUMMARY = previous;
      }
      return readFileSync(summaryPath, "utf8");
    };
    const text = await resultInto(
      "",
      needs({ result: "success", outputs: { mode: "\\".repeat(300000), reason: "x" } })
    );
    assert.ok(Buffer.byteLength(text) <= limit, `${Buffer.byteLength(text)} bytes`);
    assert.match(text, /^### ci-kit result: fail/);
    assert.match(text, /don't fit in the job summary/);
    // What the step wrote before counts too: with only the verdict's room left, no diagnostics fit.
    const failing = needs(plan("impact", ["worker"]), { worker: failed });
    const alone = await resultInto("", failing);
    assert.match(alone, /\n\n#### Diagnostics/);
    const verdictBytes = Buffer.byteLength(alone.slice(0, alone.indexOf("\n\n#### Diagnostics"))) + 1;
    const full = await resultInto("x".repeat(limit - verdictBytes - 10), failing);
    assert.ok(Buffer.byteLength(full) <= limit, `${Buffer.byteLength(full)} bytes`);
    assert.match(full, /### ci-kit result: fail/);
    assert.doesNotMatch(full, /#### Diagnostics/);
    // The verdict is written exactly as when the diagnostics fit: they only follow it.
    assert.ok(alone.startsWith(full.slice(limit - verdictBytes - 10)));
  });

  it("measures the step's summary, and says so when it can't", (t) => {
    const previous = process.env.GITHUB_STEP_SUMMARY;
    t.after(() => {
      if (previous === undefined) delete process.env.GITHUB_STEP_SUMMARY;
      else process.env.GITHUB_STEP_SUMMARY = previous;
    });
    delete process.env.GITHUB_STEP_SUMMARY;
    assert.equal(summarySize(), 0);
    const dir = mkdtempSync(join(tmpdir(), "ci-kit-diag-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    process.env.GITHUB_STEP_SUMMARY = join(dir, "summary.md");
    assert.equal(summarySize(), null);
    writeFileSync(process.env.GITHUB_STEP_SUMMARY, "é");
    assert.equal(summarySize(), 2);
  });

  it("reads no jobs it can't use, and fails a run whose result job failed on what the API can't show", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ci-kit-diag-"));
    writeFileSync(join(dir, "fail.json"), JSON.stringify(needs(plan("impact", ["worker"]), { worker: failed })));
    const asked = [];
    const get = async (path) => {
      const key = path.split("?")[0];
      asked.push(key);
      if (key === "/repos/o/r/actions/runs/7") return { event: "push", status: "completed", run_attempt: 2 };
      if (key === "/repos/o/r/actions/runs/7/attempts/2/jobs") {
        return {
          total_count: 3,
          jobs: [
            { name: CONFIG.planJob, status: "completed", conclusion: "success", steps: [] },
            { name: "build", status: "completed", conclusion: "success", steps: [] },
            { name: CONFIG.resultJob, status: "completed", conclusion: "failure", steps: [] },
          ],
        };
      }
      throw Object.assign(new Error("HTTP 500"), { status: 500 });
    };
    const run = (extra) =>
      capture(runDiagnose, {
        argv: ["--root", FIXTURE, "--run-id", "7", "--repository", "o/r", "--branch", "main", ...extra, "--json"],
        root: dir,
        env: { GITHUB_TOKEN: "t" },
        get,
      });
    // Saved needs, two attempts and no --attempt: the jobs aren't read, so their failure can't stop it.
    const saved = await run(["--needs", "fail.json"]);
    assert.equal(saved.code, EXIT.findings);
    assert.ok(saved.json.diagnoses.some((item) => item.class === "failure" && item.job === "worker"));
    assert.ok(!asked.some((key) => key.endsWith("/jobs")));
    // From the API alone, CI result's own failure is a failure even with nothing diagnosed.
    const alone = await run([]);
    assert.equal(alone.code, EXIT.findings);
    assert.equal(alone.json.ok, false);
    assert.equal(alone.json.verdict, null);
    assert.ok(
      alone.json.notes.some((note) => /ended failure in this attempt, and the jobs API doesn't show why/.test(note))
    );
    rmSync(dir, { recursive: true, force: true });
  });

  it("holds the contract to a full report or an error", () => {
    assert.throws(() => assertContract("diagnose", { version: "ci-kit.diagnose/v1", ok: true }));
    assert.throws(() => assertContract("diagnose", { version: "ci-kit.diagnose/v1", ok: true, error: "x" }));
    assertContract("diagnose", { version: "ci-kit.diagnose/v1", ok: false, error: "x" });
  });
});

// #134 review: a config whose workflow path starts with ./ still has its workflow read, so the
// run's jobs are matched by name, not by id only.
describe("diagnose: the workflow read (#106, P3)", () => {
  it("reads a ./ workflow path through the checkout reader", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "ci-kit-diag-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const root = join(dir, "repo");
    cpSync(FIXTURE, root, { recursive: true });
    const configFile = join(root, ".github/ci-kit.json");
    const config = JSON.parse(readFileSync(configFile, "utf8"));
    const workflow = config.workflow ?? ".github/workflows/ci.yml";
    mkdirSync(join(root, workflow, ".."), { recursive: true });
    writeFileSync(join(root, workflow), "on: push\njobs:\n  changes:\n    runs-on: ubuntu-latest\n");
    writeFileSync(configFile, JSON.stringify({ ...config, workflow: `./${workflow}` }));
    const get = async (path) =>
      ({
        "/repos/o/r/actions/runs/9": {
          event: "push",
          status: "completed",
          head_sha: "b".repeat(40),
          pull_requests: [],
        },
        "/repos/o/r/actions/runs/9/jobs": {
          total_count: 1,
          jobs: [{ name: "changes", status: "completed", conclusion: "success" }],
        },
      })[path.split("?")[0]];
    const api = await capture(runDiagnose, {
      argv: ["--root", root, "--run-id", "9", "--repository", "o/r", "--json"],
      root: dir,
      env: { GITHUB_TOKEN: "t" },
      get,
    });
    assertContract("diagnose", api.json);
    assert.ok(!api.json.notes.some((note) => /can't be read/.test(note)), JSON.stringify(api.json.notes));
  });
});
