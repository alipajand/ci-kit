// `ci-kit agent draft` (R16, #29; src/agent/draft.mjs, src/agent/templates.mjs): reviewable drafts
// written from a contribution contract into a directory the caller names. Each kind writes exactly
// its files, the same contract always gives the same bytes, a contract that was edited or rejected
// is refused, a change outside task.scope is refused, and nothing is written through a symbolic
// link or outside the directory.
// `UPDATE_GOLDEN=1 node --test test/agent-draft.test.mjs` rewrites test/fixtures/agent-draft/.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { runAgent } from "../src/agent/command.mjs";
import { buildContribution } from "../src/agent/contribution.mjs";
import { DRAFT_FILES, changeOf, contractProblems, draftFiles, writeDrafts } from "../src/agent/draft.mjs";
import { KINDS } from "../src/agent/taxonomy.mjs";
import { COMMON_CHECKLIST, TEMPLATES, templateOf } from "../src/agent/templates.mjs";
import { EXIT } from "../src/cli.mjs";
import { GIT_ENV, commit, git } from "./agent-history-fixtures.mjs";
import { assertContract, capture, gitRepository } from "./cli-helpers.mjs";

const GOLDEN = join(import.meta.dirname, "fixtures/agent-draft/drafts.json");
const temp = () => mkdtempSync(join(tmpdir(), "ci-kit-draft-"));
const hex = (char) => char.repeat(64);

/** The scope a synthetic contract of each kind declares: inside the kind's envelope. */
const SCOPES = {
  code: ["src/**"],
  "bug-fix": ["src/**", "test/app.test.js"],
  refactor: ["src/**"],
  tests: ["test/**"],
  documentation: ["docs/**"],
  "security-remediation": ["package-lock.json", "package.json"],
  infrastructure: ["infra/**"],
  "database-migration": ["db/migrations/**"],
  ci: [".github/workflows/ci.yml"],
  issue: [],
  review: [],
  adr: ["docs/adr/**"],
  "release-preparation": ["CHANGELOG.md"],
};

/** A contract `agent plan` could have accepted, with fixed derived fields: no package version, no clock. */
function contractOf(kind, { base = "1".repeat(40), branch = "agent/docs/fix", decision = "allow", ...extra } = {}) {
  return buildContribution({
    derived: {
      repository: { name: "acme/app", id: 42 },
      base: { ref: "main", sha: base },
      ciKit: { version: "1.8.0", commit: null },
      taxonomy: { version: "ci-kit.agent-taxonomy/v1", digest: `sha256:${hex("a")}` },
      policies: [
        { kind: "agent-grants", path: ".github/ci-kit-agents.json", source: "base", digest: `sha256:${hex("b")}` },
      ],
      identity: { type: "user", id: 1234567, authenticated: true },
      capabilities: ["draft.local", ...(branch ? ["branch.push-draft", "pr.open-draft"] : [])].map((action) => ({
        contract: "ci-kit.authorization/v1",
        action,
        decision: action === "pr.open-draft" ? decision : "allow",
        digest: `sha256:${hex("c")}`,
      })),
      affected: { workspaces: ["app"], components: [], uncertain: false },
      required: {
        mode: "impact",
        basis: "proven",
        jobs: ["docs", "unit-tests"],
        alwaysRun: ["lint"],
        kindFloor: "plan",
      },
      exclusions: [],
      review: SCOPES[kind].map((path) => ({ path, owners: ["@acme/owners"] })),
      policyChange: kind === "ci",
    },
    task: { issue: { number: 29 }, kind, scope: SCOPES[kind], ...(branch ? { branch } : {}) },
    plan: { provenance: "agent", steps: ["Read the issue.", "Change *only* what it [asks](http://x)."] },
    ...extra,
  });
}

/** The files a kind drafts, without and with a head. */
function expectedFiles(kind, head = false) {
  const template = TEMPLATES[kind];
  if (template.target === "comment") return [DRAFT_FILES.comment];
  return [
    DRAFT_FILES.adr,
    DRAFT_FILES.summary,
    ...(head ? [DRAFT_FILES.patch] : []),
    DRAFT_FILES.pullRequest,
    DRAFT_FILES.notes,
  ]
    .filter((name) => name !== DRAFT_FILES.adr || template.adr)
    .sort();
}

/** `value` with every object's keys in reverse order. */
const reversed = (value) =>
  Array.isArray(value)
    ? value.map(reversed)
    : value && typeof value === "object"
      ? Object.fromEntries(
          Object.keys(value)
            .reverse()
            .map((key) => [key, reversed(value[key])])
        )
      : value;

const draft = (argv, options = {}) => capture(runAgent, { argv: ["draft", ...argv], ...options });

/** A contract file for `kind`, written to a fresh directory: its path. */
function contractFile(contract) {
  const path = join(temp(), "contract.json");
  writeFileSync(path, `${JSON.stringify(contract, null, 2)}\n`);
  return path;
}

/** Every file under `dir`, path to text. */
const filesIn = (dir) =>
  Object.fromEntries(
    readdirSync(dir)
      .sort()
      .map((name) => [name, readFileSync(join(dir, name), "utf8")])
  );

describe("the draft templates", () => {
  it("cover every kind the taxonomy knows, and nothing else", () => {
    assert.deepEqual(
      Object.keys(TEMPLATES),
      KINDS.map((kind) => kind.id)
    );
    for (const kind of KINDS) {
      const template = templateOf(kind.id);
      assert.ok(["pull-request", "comment"].includes(template.target), kind.id);
      // A kind with no path envelope comments; every other kind opens a pull request.
      assert.equal(template.target === "comment", ["issue", "review"].includes(kind.id), kind.id);
      assert.equal(template.adr, ["adr", "ci", "infrastructure", "database-migration"].includes(kind.id), kind.id);
      if (template.adr) assert.equal(typeof template.adrContext, "string", kind.id);
    }
    assert.equal(templateOf("deploy"), undefined);
    assert.equal(templateOf("toString"), undefined);
    assert.ok(Object.isFrozen(TEMPLATES.code.checklist));
  });
});

describe("ci-kit agent draft: the files", () => {
  it("drafts exactly each kind's files, the same bytes every time", () => {
    for (const { id } of KINDS) {
      const contract = contractOf(id);
      assert.deepEqual(contractProblems(contract), [], id);
      const first = draftFiles(contract);
      assert.deepEqual(
        first.map((file) => file.path),
        expectedFiles(id),
        id
      );
      // Deterministic: the same contract, read again with every key in another order, gives the
      // same bytes.
      assert.deepEqual(draftFiles(JSON.parse(JSON.stringify(contract))), first, id);
      assert.deepEqual(draftFiles(reversed(contract)), first, id);
      for (const file of first) {
        assert.ok(file.content.endsWith("\n"), `${id} ${file.path}`);
        assert.doesNotMatch(file.content, /\r|\t/, `${id} ${file.path}`);
        // No clock and no machine: nothing like a date or an absolute path.
        assert.doesNotMatch(file.content, /\b20\d\d-\d\d-\d\d\b|\/(?:Users|home|tmp)\//, `${id} ${file.path}`);
      }
    }
  });

  it("declares the kind and binds the contract in the pull request body, once each", () => {
    for (const { id } of KINDS) {
      const contract = contractOf(id);
      const files = Object.fromEntries(draftFiles(contract).map((file) => [file.path, file.content]));
      const body = files[DRAFT_FILES.pullRequest] ?? files[DRAFT_FILES.comment];
      assert.equal(body.split("\n").filter((line) => line === `ci-kit-contract: ${contract.digest}`).length, 1, id);
      const kinds = body.split("\n").filter((line) => line.startsWith("ci-kit-kind:"));
      assert.deepEqual(kinds, TEMPLATES[id].target === "comment" ? [] : [`ci-kit-kind: ${id}`], id);
      if (TEMPLATES[id].target === "pull-request") {
        for (const item of [...TEMPLATES[id].checklist, ...COMMON_CHECKLIST])
          assert.ok(body.includes(`- [ ] ${item}`), id);
        assert.match(body, /Refs #29\./);
        // Code owners sit in a code block, so a draft never mentions anyone.
        assert.match(body, /^```\n(?:\S+ @acme\/owners\n)+```$/m, id);
      }
    }
  });

  it("encodes asserted text, so the plan can't add a link, a heading or markup", () => {
    const body = draftFiles(contractOf("documentation")).find((file) => file.path === DRAFT_FILES.pullRequest).content;
    assert.match(body, /^2\. Change \\\*only\\\* what it \\\[asks\\\]\\\(http:\/\/x\\\)\\\.$/m);
    assert.doesNotMatch(body, /\[asks\]\(http/);
  });

  it("matches the reviewed templates (golden)", () => {
    const kinds = ["documentation", "ci", "release-preparation", "review"];
    const value = Object.fromEntries(
      kinds.map((kind) => [
        kind,
        Object.fromEntries(draftFiles(contractOf(kind)).map((file) => [file.path, file.content])),
      ])
    );
    const text = `${JSON.stringify(value, null, 2)}\n`;
    if (process.env.UPDATE_GOLDEN) {
      mkdirSync(join(GOLDEN, ".."), { recursive: true });
      writeFileSync(GOLDEN, text);
    }
    assert.equal(text, readFileSync(GOLDEN, "utf8"));
  });
});

describe("ci-kit agent draft: the contract", () => {
  it("refuses a contract that was edited, rejected or isn't one", () => {
    const contract = contractOf("documentation");
    assert.deepEqual(contractProblems(null), ["the contract isn't a JSON object"]);
    assert.deepEqual(contractProblems({ version: "ci-kit.contribution/v2" }), [
      "the contract isn't ci-kit.contribution/v1",
    ]);
    // A derived field edited by hand: the digest no longer covers it.
    const widened = structuredClone(contract);
    widened.task.scope = ["**/*.md"];
    assert.match(contractProblems(widened).join("; "), /digest isn't the digest of its fields/);
    const lowered = structuredClone(contract);
    lowered.verification.required.jobs = [];
    assert.match(contractProblems(lowered).join("; "), /digest/);
    // A schema problem names where.
    const extra = { ...structuredClone(contract), surprise: true };
    assert.match(contractProblems(extra)[0], /^the contract at/);
    // A denied capability: agent plan rejected the contract.
    assert.match(
      contractProblems(contractOf("documentation", { decision: "deny" })).join("; "),
      /records pr\.open-draft as deny/
    );
    // An unknown kind, an ambiguous scope, a branch that isn't plain, an unknown identity and an
    // unbounded plan, each with a digest that covers it.
    const resign = (edit) => {
      const value = structuredClone(contract);
      edit(value);
      return buildContribution({
        derived: {
          ...value,
          identity: value.agent.identity,
          required: value.verification.required,
          review: value.review.required,
          independent: value.review.independent,
          ownerReview: value.review.ownerReview,
          policyChange: value.review.policyChange,
        },
        task: value.task,
        plan: value.plan,
      });
    };
    assert.match(contractProblems(resign((v) => (v.task.kind = "deploy"))).join(";"), /kind the taxonomy knows/);
    assert.match(contractProblems(resign((v) => (v.task.scope = ["docs/*"]))).join(";"), /ambiguous/);
    assert.match(contractProblems(resign((v) => (v.task.branch = "a b"))).join(";"), /plain branch/);
    assert.match(contractProblems(resign((v) => (v.agent.identity = "unknown"))).join(";"), /identity is unknown/);
    assert.match(contractProblems(resign((v) => (v.plan = { provenance: "agent", steps: ["a‮b"] }))).join(";"), /plan/);
  });

  it("writes nothing for a refused contract: exit 1, with the problems", async () => {
    const out = join(temp(), "drafts");
    const edited = structuredClone(contractOf("documentation"));
    edited.task.scope = ["**"];
    const result = await draft(["--contract", contractFile(edited), "--out", out, "--json"]);
    assert.equal(result.code, EXIT.findings);
    assertContract("agent-draft", result.json);
    assert.equal(result.json.ok, false);
    assert.equal(result.json.contract, null);
    assert.deepEqual(result.json.files, []);
    assert.ok(result.json.problems.length > 0);
    assert.equal(existsSync(out), false);
    const text = await draft(["--contract", contractFile(edited), "--out", out]);
    assert.equal(text.code, EXIT.findings);
    assert.match(text.out, /^draft: refused, nothing written\n {2}problem: /);
  });

  it("takes strict arguments and a strict JSON contract", async () => {
    const usage = await draft(["--out", temp()]);
    assert.equal(usage.code, EXIT.usage);
    assert.match(usage.err, /needs --contract/);
    assert.match(usage.err, /ci-kit agent draft --contract <contract\.json> --out <dir>/);
    assert.equal((await draft(["--contract", "x.json"])).code, EXIT.usage);
    assert.equal((await draft(["--contract", "x.json", "--out", "y", "--push"])).code, EXIT.usage);
    const duplicate = join(temp(), "contract.json");
    writeFileSync(duplicate, '{"version": 1, "version": 2}');
    assert.equal((await draft(["--contract", duplicate, "--out", temp()])).code, EXIT.usage);
    const missing = await draft(["--contract", join(temp(), "absent.json"), "--out", temp()]);
    assert.equal(missing.code, EXIT.environment);
    assert.match((await capture(runAgent, { argv: [] })).err, /authorize, check, plan, findings, draft or publish/);
  });
});

describe("ci-kit agent draft: writing", () => {
  it("writes the drafts, then leaves them alone: idempotent, and --force replaces an edited one", async () => {
    const contract = contractFile(contractOf("documentation"));
    const out = join(temp(), "drafts");
    const dry = await draft(["--contract", contract, "--out", out, "--dry-run", "--json"]);
    assert.equal(dry.code, EXIT.ok);
    assertContract("agent-draft", dry.json);
    assert.equal(dry.json.dryRun, true);
    assert.ok(dry.json.files.every((file) => file.action === "create" && file.written === false));
    assert.equal(existsSync(out), false);

    const first = await draft(["--contract", contract, "--out", out, "--json"]);
    assert.equal(first.code, EXIT.ok);
    assertContract("agent-draft", first.json);
    assert.deepEqual(
      first.json.files.map((file) => [file.path, file.action, file.written]),
      expectedFiles("documentation").map((path) => [path, "create", true])
    );
    assert.deepEqual(Object.keys(filesIn(out)), expectedFiles("documentation"));
    const bytes = filesIn(out);

    const again = await draft(["--contract", contract, "--out", out, "--json"]);
    assert.equal(again.code, EXIT.ok);
    assert.ok(again.json.files.every((file) => file.action === "unchanged" && file.written === false));
    assert.deepEqual(filesIn(out), bytes);
    assert.deepEqual(
      again.json.files.map((file) => file.digest),
      first.json.files.map((file) => file.digest)
    );

    // A person edits a draft: it is kept, unless --force.
    writeFileSync(join(out, DRAFT_FILES.pullRequest), "edited\n");
    const kept = await draft(["--contract", contract, "--out", out, "--json"]);
    assert.equal(kept.code, EXIT.ok);
    assert.equal(kept.json.files.find((file) => file.path === DRAFT_FILES.pullRequest).action, "kept");
    assert.match(kept.json.notes.join("\n"), /kept; --force replaces them/);
    assert.equal(readFileSync(join(out, DRAFT_FILES.pullRequest), "utf8"), "edited\n");
    const forced = await draft(["--contract", contract, "--out", out, "--force"]);
    assert.equal(forced.code, EXIT.ok);
    assert.match(
      forced.out,
      /^draft: drafted \(documentation\)\n {2}unchanged change-summary\.md\n {2}replaced pull-request\.md/
    );
    assert.deepEqual(filesIn(out), bytes);
  });

  it("makes no network call", async () => {
    const requests = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      requests.push(String(url));
      throw new Error("no network in this test");
    };
    try {
      const out = join(temp(), "drafts");
      const result = await draft(["--contract", contractFile(contractOf("code")), "--out", out], {
        env: { GITHUB_TOKEN: "unused" },
      });
      assert.equal(result.code, EXIT.ok);
    } finally {
      globalThis.fetch = realFetch;
    }
    assert.deepEqual(requests, []);
  });

  it("refuses paths that escape the directory: `..`, absolute, through a symbolic link", () => {
    const parent = temp();
    const dir = join(parent, "drafts");
    const files = [{ path: "pull-request.md", content: "x\n" }];
    assert.throws(() => writeDrafts(dir, [{ path: "../escape.md", content: "x\n" }]), { code: "EUNSAFE" });
    assert.throws(() => writeDrafts(dir, [{ path: "/escape.md", content: "x\n" }]), { code: "EUNSAFE" });
    assert.throws(() => writeDrafts(dir, [{ path: "a/../../escape.md", content: "x\n" }]), { code: "EUNSAFE" });
    assert.equal(existsSync(join(parent, "escape.md")), false);
    // A symbolic link below the directory, on the way to a file.
    mkdirSync(dir);
    const elsewhere = temp();
    symlinkSync(elsewhere, join(dir, "sub"));
    assert.throws(() => writeDrafts(dir, [{ path: "sub/pull-request.md", content: "x\n" }]), { code: "EUNSAFE" });
    assert.deepEqual(readdirSync(elsewhere), []);
    // The directory itself a symbolic link.
    const link = join(parent, "link");
    symlinkSync(elsewhere, link);
    assert.throws(() => writeDrafts(link, files), { code: "EUNSAFE" });
    assert.deepEqual(readdirSync(elsewhere), []);
    // A file where the directory should be.
    writeFileSync(join(parent, "file"), "");
    assert.throws(() => writeDrafts(join(parent, "file"), files), { code: "ENOTDIR" });
  });

  it("refuses a symbolic link at a draft's name or as --out: exit 4, nothing written through it", async () => {
    const contract = contractFile(contractOf("documentation"));
    const elsewhere = temp();
    const victim = join(elsewhere, "victim.md");
    writeFileSync(victim, "mine\n");
    const out = temp();
    symlinkSync(victim, join(out, DRAFT_FILES.pullRequest));
    for (const force of [[], ["--force"]]) {
      const result = await draft(["--contract", contract, "--out", out, "--json", ...force]);
      assert.equal(result.code, EXIT.environment);
      assertContract("agent-draft", result.json);
      assert.equal(result.json.ok, false);
      assert.match(result.json.error, /symbolic link/);
      assert.equal(readFileSync(victim, "utf8"), "mine\n");
    }
    // Staged in full before anything is published: no other draft was written either.
    assert.deepEqual(readdirSync(out), [DRAFT_FILES.pullRequest]);

    const link = join(temp(), "link");
    symlinkSync(elsewhere, link);
    const linked = await draft(["--contract", contract, "--out", link]);
    assert.equal(linked.code, EXIT.environment);
    assert.match(linked.out, /error: .*is a symbolic link; nothing is written through one/);
    assert.deepEqual(readdirSync(elsewhere), ["victim.md"]);
  });
});

/** A clone with a base commit and a branch that changes files inside and outside docs/. */
function clone() {
  const root = gitRepository({
    "README.md": "# app\n",
    "docs/guide.md": "# Guide\n\nOne.\nTwo.\nThree.\n",
    "docs/old.md": "# Old\n",
    "docs/empty.md": "",
    "src/app.js": "export {};\n",
  });
  const base = git(root, "rev-parse", "HEAD");
  git(root, "switch", "-qc", "agent/docs/fix");
  writeFileSync(join(root, "docs/guide.md"), "# Guide\n\nOne.\n2.\nThree.\n");
  writeFileSync(join(root, "docs/new.md"), "# New\n");
  writeFileSync(join(root, "docs/blank.md"), "");
  writeFileSync(join(root, "docs/image.png"), Buffer.from([0x89, 0x50, 0x00, 0x01]));
  git(root, "rm", "-q", "docs/old.md", "docs/empty.md");
  const inside = commit(root, {}, "inside");
  // The mode in the index and on disk, so a later `git add -A` keeps it (Windows has no mode bits).
  chmodSync(join(root, "docs/new.md"), 0o755);
  git(root, "update-index", "--chmod=+x", "docs/new.md");
  git(root, "commit", "-qm", "mode");
  const modes = git(root, "rev-parse", "HEAD");
  const outside = commit(root, { "src/app.js": "export const x = 1;\n" }, "outside");
  return { root, base, inside, modes, outside };
}

describe("ci-kit agent draft --head: the change", () => {
  it("writes a patch git applies to the base, giving the head's tree, and lists every path", async () => {
    const r = clone();
    const contract = contractOf("documentation", { base: r.base });
    const out = join(temp(), "drafts");
    const result = await draft(
      ["--contract", contractFile(contract), "--out", out, "--head", r.modes, "--root", r.root, "--json"],
      { root: temp() }
    );
    assert.equal(result.code, EXIT.ok, result.out);
    assertContract("agent-draft", result.json);
    assert.equal(result.json.head, r.modes);
    assert.deepEqual(Object.keys(filesIn(out)), expectedFiles("documentation", true));
    const patch = readFileSync(join(out, DRAFT_FILES.patch), "utf8");
    assert.match(
      patch,
      /^diff --git a\/docs\/blank\.md b\/docs\/blank\.md\nnew file mode 100644\nindex 0{40}\.\.[0-9a-f]{40}\n/m
    );
    assert.match(patch, /^deleted file mode 100644\n/m);
    assert.match(patch, /^Binary files \/dev\/null and b\/docs\/image\.png differ$/m);
    assert.match(patch, /^new file mode 100755$/m);
    assert.match(patch, /^@@ -1,5 \+1,5 @@\n # Guide\n \n One\.\n-Two\.\n\+2\.\n Three\.$/m);
    const summary = readFileSync(join(out, DRAFT_FILES.summary), "utf8");
    assert.match(
      summary,
      /^A docs\/blank\.md\nD docs\/empty\.md\nM docs\/guide\.md\nA docs\/image\.png \(binary: not in the patch\)\nA docs\/new\.md\nD docs\/old\.md$/m
    );

    // Applied to the base (the binary file aside), the patch gives the head's text files.
    const check = temp();
    git(check, "init", "-q");
    execFileSync("git", ["-C", check, "fetch", "-q", r.root, r.base], { env: GIT_ENV });
    git(check, "checkout", "-q", r.base);
    const text = patch.replace(/^diff --git a\/docs\/image\.png[^]*?differ\n/m, "");
    execFileSync("git", ["-C", check, "apply", "--index", "-"], { input: text, env: GIT_ENV });
    for (const path of ["docs/guide.md", "docs/new.md", "docs/blank.md"]) {
      assert.equal(git(check, "rev-parse", `:${path}`), git(r.root, "rev-parse", `${r.modes}:${path}`), path);
    }
    assert.equal(git(check, "ls-files", "-s", "docs/new.md").split(" ")[0], "100755");
    assert.equal(existsSync(join(check, "docs/old.md")), false);

    // The same head again: the same bytes.
    const again = await draft([
      "--contract",
      contractFile(contract),
      "--out",
      out,
      "--head",
      r.modes,
      "--root",
      r.root,
      "--json",
    ]);
    assert.ok(again.json.files.every((file) => file.action === "unchanged"));
  });

  it("refuses a change outside task.scope, a link, no change, or a head not on the base", () => {
    const r = clone();
    const contract = contractOf("documentation", { base: r.base });
    assert.match(changeOf(r.root, contract, r.outside).problems.join(";"), /paths outside task\.scope: src\/app\.js/);
    assert.match(changeOf(r.root, contract, r.base).problems.join(";"), /changes nothing/);
    assert.match(changeOf(r.root, contract, "no-such-rev").problems.join(";"), /isn't a commit/);
    assert.match(
      changeOf(r.root, contractOf("documentation", { base: "2".repeat(40) }), r.inside).problems.join(";"),
      /base isn't a commit in the clone/
    );
    git(r.root, "switch", "-q", "--orphan", "elsewhere");
    const orphan = commit(r.root, { "docs/x.md": "x\n" }, "orphan");
    assert.match(changeOf(r.root, contract, orphan).problems.join(";"), /doesn't descend/);
    git(r.root, "switch", "-q", "agent/docs/fix");
    git(r.root, "reset", "-q", "--hard", r.inside);
    symlinkSync("guide.md", join(r.root, "docs/link.md"));
    const link = commit(r.root, {}, "link");
    assert.match(changeOf(r.root, contract, link).problems.join(";"), /symbolic link, submodule or type change/);
  });

  it("refuses --head for a kind that changes no path, and writes nothing for a refused change", async () => {
    const r = clone();
    const out = join(temp(), "drafts");
    const review = await draft([
      "--contract",
      contractFile(contractOf("review", { base: r.base })),
      "--out",
      out,
      "--head",
      r.inside,
      "--root",
      r.root,
    ]);
    assert.equal(review.code, EXIT.findings);
    assert.match(review.out, /kind review changes no path/);
    const outside = await draft([
      "--contract",
      contractFile(contractOf("documentation", { base: r.base })),
      "--out",
      out,
      "--head",
      r.outside,
      "--root",
      r.root,
      "--json",
    ]);
    assert.equal(outside.code, EXIT.findings);
    assert.equal(outside.json.head, null);
    assert.equal(existsSync(out), false);
  });
});
