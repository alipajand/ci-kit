/**
 * `ci-kit upgrade --to vX.Y.Z`: moves the workflows' ci-kit pins to that release's commit, only
 * after verifying the release (#21, #32). There is no option to skip the verification.
 *
 * 1. The pins: every `uses: <owner>/<name>/<action>@<ref>` of the ci-kit repository in
 *    .github/workflows. `--repository` names which; without it, the one repository the pins name.
 *    Pins of another repository are listed and left alone.
 * 2. The tag: GitHub's ref for `--to`, an annotated tag, and the commit it points at.
 * 3. The verification, read-only, through src/release-verify.mjs:
 *    - from each old pin that is a release commit: `upgradeVerify` (the new commit is the tag's,
 *      a newer release, a descendant of the old pin, and the release passes `releaseVerify`,
 *      with the signers the old pin's .github/release-signers names, or `--signers`);
 *    - when no old pin can vouch for the release (only the all-zero template placeholder, or a
 *      ref that isn't a SHA): `releaseVerify` with `--signers`, which is then required.
 *    `releaseVerify` checks the tag's signature and commit, the release (published, immutable,
 *    from release.yml at the tag), every asset's SHA-256 against SHA256SUMS and the release's
 *    own digests, the SBOM, and the provenance and SBOM attestations (`gh attestation verify`).
 * 4. The write, only when every check passed: each pin's SHA and its `# vX.Y.Z` comment, nothing
 *    else on the line. A check that failed exits 1, one that couldn't run exits 4, and neither
 *    writes anything. `--dry-run` runs the verification and shows the diff without writing.
 *
 * Before step 2, an upgrade from 1.x to 2.0 or later is checked offline for what 2.0 changes (#44,
 * `majorUpgradeCheck`): a config without `version`, which 2.0 refuses, stops the upgrade (exit 3)
 * until `ci-kit migrate`'s change is merged, and each plan or result step that omits
 * `config-source` (now `base`) or sets `workspace` (now a lint finding) gets a note.
 *
 * Network: GET requests through src/github.mjs (`api`, `downloadAsset`, `readFileAtCommit`) and
 * `gh attestation verify`, with GITHUB_TOKEN when it's set. The token is never printed.
 */

import { resolve } from "node:path";
import { DEFAULT_CONFIG_PATH, loadConfig, repositoryPath } from "./config.mjs";
import { configSourceSteps } from "./lint.mjs";
import {
  EXIT,
  STDIO,
  applyWrites,
  contractOf,
  jsonText,
  parseArgs,
  planWrite,
  printable,
  readTarget,
  usageText,
} from "./cli.mjs";
import {
  ZERO_SHA,
  findPins,
  isCiKitRepository,
  knownRelease,
  majorOf,
  releaseTagOf,
  repin,
  workflowFiles,
} from "./pins.mjs";
import { SIGNERS_PATH, isReleaseTag, loadSigners, renderReport, verdictOf } from "./release.mjs";
import { releaseVerify, remoteDeps, upgradeVerify } from "./release-verify.mjs";

export const UPGRADE_USAGE = usageText(
  "ci-kit upgrade --to <vX.Y.Z> [--repository <owner/name>] [--branch <name>] [--signers <file>] [--config <path>] [--root <dir>] [--dry-run] [--json]"
);

const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const FULL_SHA = /^[0-9a-f]{40}$/;
const same = (a, b) => a.toLowerCase() === b.toLowerCase();

/**
 * What 2.0 changes for a repository upgrading from 1.x (#44): `{ blocking, notes }`. Only when
 * `tag` is 2.0 or later and some pin may be 1.x: one whose commit is no 2.x release ci-kit knows
 * (`knownRelease`). Its `# vX.Y.Z` comment is no evidence: a 1.x commit commented `# v2.0.0`
 * still runs 1.x, and skipping the check for it would hide the config 2.0 refuses (`release` reads
 * a pin's commit, `knownRelease` unless a test gives another table). `blocking` is why the upgrade must wait: the config at `configPath` has no
 * `version`, which 2.0 refuses. With `config-source: base`, now the default, the pull request
 * that moves the pins is planned and judged by the base's copy of the config, so the migration
 * must be merged first, while CI still runs 1.x. `notes` names each plan or result step whose
 * meaning changes: one that omits `config-source` (2.0 reads the base's config) and one that sets
 * `workspace` (2.0's lint reports it, `workspace-config`). It reads the checkout's files only, so it
 * can't see whether the migration is merged: a config that has `version` here gets a note saying the
 * base branch's copy is what counts, and a step whose `config` input names another file is noted too.
 */
export function majorUpgradeCheck({
  root,
  tag,
  pins,
  texts,
  configPath = DEFAULT_CONFIG_PATH,
  release = knownRelease,
}) {
  const major = majorOf(tag);
  // A pin's release by evidence: its commit, or an exact ci-kit release tag this ci-kit knows.
  const releaseOfPin = (pin) => release(pin.sha) ?? (pin.sha === null ? releaseTagOf(pin.repository, pin.ref) : null);
  if (major === null || major < 2 || !pins.some((pin) => (releaseOfPin(pin)?.major ?? 1) < 2)) {
    return { blocking: null, notes: [] };
  }
  const notes = [];
  let blocking = null;
  let text = null;
  try {
    text = readTarget(root, configPath);
  } catch (problem) {
    notes.push(`${configPath} can't be read (${problem.code ?? "error"}): 2.0 needs its "version" key, so check it`);
  }
  if (text === null && notes.length === 0) {
    // Nothing to check isn't a pass: the path may be mistyped, or the workflow may read another file.
    notes.push(
      `${configPath} isn't in this checkout, so its "version" key wasn't checked: name the config the plan reads with --config`
    );
  }
  if (text !== null) {
    let raw;
    let parsed = true;
    try {
      raw = JSON.parse(text);
    } catch {
      parsed = false;
      notes.push(`${configPath} is not valid JSON: ci-kit validate says where`);
    }
    if (parsed && (raw === null || typeof raw !== "object" || Array.isArray(raw))) {
      notes.push(`${configPath} is not a JSON object, which ${tag} refuses: ci-kit validate says where`);
    }
    if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
      if (!Object.hasOwn(raw, "version")) {
        blocking =
          `${configPath} has no "version" key, which ${tag} refuses, failing every pull request's plan and CI result. ` +
          `Run ci-kit migrate, merge that change while CI still runs 1.x, then upgrade (docs/MIGRATING-2.0.md)`;
      } else {
        // This reads the checkout. What plans the upgrade's own pull request is the base branch's copy.
        notes.push(
          `${configPath} has "version" in this checkout. ${tag} plans and judges the pull request that moves the pins ` +
            `with the base branch's copy: if "version" was added on this branch, merge that change first, while CI still runs 1.x`
        );
      }
    }
  }
  for (const [path, workflow] of texts) {
    for (const step of configSourceSteps(workflow)) {
      const named = step.config === null ? null : step.config.replace(/^(?:\.\/)+/, "");
      if (step.configUnread) {
        notes.push(
          `${path}:${step.configLine}: ci-kit can't read which config this ${step.name} step reads (its config input), ` +
            `so it may not be ${configPath}, the one checked here: check that file has "version" too`
        );
      } else if (named !== null && named !== configPath.replace(/^(?:\.\/)+/, "")) {
        notes.push(
          `${path}:${step.configLine}: this ${step.name} step reads its config from ${named}, not ${configPath}, ` +
            `which is the one checked here: run this again with --config ${named}`
        );
      }
      if (step.uncertain) {
        notes.push(
          `${path}:${step.line}: ci-kit can't read this ${step.name} step's config-source; check it reads base`
        );
      } else if (step.given === null) {
        notes.push(
          `${path}:${step.line}: this ${step.name} step gives no config-source, which reads the checkout in 1.x and ` +
            `the pull request's base commit from 2.0.0: a pull request's own config change applies once it's merged`
        );
      } else if (step.given === "workspace") {
        notes.push(
          `${path}:${step.line}: this ${step.name} step sets config-source: workspace, which 2.0's ci-kit lint reports ` +
            `(workspace-config): remove it, or keep it with # ci-kit-ignore: workspace-config <reason>`
        );
      }
    }
  }
  return { blocking, notes };
}

/** The commit annotated tag `tag` of `repository` points at: `{ commit }` or `{ status, detail }`. */
async function tagCommit(get, repository, tag) {
  const failed = (error) =>
    error?.status === 404
      ? { status: "fail", detail: `${tag} isn't a tag of ${repository} (or isn't visible to the token)` }
      : { status: "unknown", detail: `couldn't read ${tag}: ${error?.status ? `HTTP ${error.status}` : "no answer"}` };
  let ref;
  try {
    ref = await get(`/repos/${repository}/git/ref/tags/${tag}`);
  } catch (error) {
    return failed(error);
  }
  if (ref?.object?.type !== "tag" || !FULL_SHA.test(ref.object.sha ?? "")) {
    return { status: "fail", detail: `${tag} is a lightweight tag, which can't be signed` };
  }
  let object;
  try {
    object = await get(`/repos/${repository}/git/tags/${ref.object.sha}`);
  } catch (error) {
    return failed(error);
  }
  return object?.object?.type === "commit" && FULL_SHA.test(object.object.sha ?? "")
    ? { commit: object.object.sha }
    : { status: "fail", detail: `${tag} doesn't point at a commit` };
}

/**
 * `deps` (the remote reads, src/release-verify.mjs's `remoteDeps` shape) and `env` stand in for
 * the real ones in tests, and `writeHooks` is passed to applyWrites (a test makes a write fail).
 */
export async function runUpgrade({
  argv = [],
  root: cwd = process.cwd(),
  out = STDIO.out,
  err = STDIO.err,
  env = process.env,
  deps,
  writeHooks = {},
} = {}) {
  const { options, error } = parseArgs(argv, {
    values: ["root", "to", "repository", "branch", "signers", "config"],
    flags: ["dry-run", "json"],
  });
  const usage = (message) => {
    err(`ci-kit upgrade: ${printable(message)}`);
    err(UPGRADE_USAGE);
    return EXIT.usage;
  };
  if (error) return usage(error);
  if (!isReleaseTag(options.to)) return usage("--to must be a release tag, vX.Y.Z");
  if (options.repository !== undefined && !REPOSITORY.test(options.repository)) {
    return usage("--repository must be <owner>/<name>");
  }
  if (options.branch !== undefined && !/^[A-Za-z0-9_.][A-Za-z0-9_./-]{0,199}$/.test(options.branch)) {
    return usage("--branch isn't a plain branch name");
  }
  let configPath;
  try {
    configPath = repositoryPath(options.config ?? DEFAULT_CONFIG_PATH);
  } catch {
    return usage("--config must be a plain path inside the repository");
  }
  const tag = options.to;
  const branch = options.branch ?? "main";
  const dryRun = options["dry-run"] === true;
  const root = options.root === undefined ? cwd : resolve(cwd, options.root);
  const document = { version: contractOf("upgrade"), dryRun, tag, repository: null, commit: null };

  // What 2.0 changes, from majorUpgradeCheck: its notes come first in every report after the pins.
  let changes = [];
  const finish = (code, given, lines = []) => {
    const fields = { ...given, notes: [...changes, ...(given.notes ?? [])] };
    if (options.json) {
      out(jsonText({ ...document, ok: code === EXIT.ok, ...fields }));
    } else {
      // A diff is one string of many lines: each line is made printable on its own, so the unified
      // diff keeps its line breaks and no line can carry a control character or a command marker.
      for (const line of lines) for (const part of String(line).split(/\r?\n/)) out(printable(part));
      if (fields.error) err(`ci-kit upgrade: ${printable(fields.error)}`);
      for (const note of fields.notes ?? []) out(`note: ${printable(note)}`);
    }
    return code;
  };
  const stop = (code, message, fields = {}, lines = []) =>
    finish(code, { checks: [], files: [], other: [], notes: [], ...fields, error: printable(message) }, lines);

  // 1. The pins.
  let texts;
  try {
    texts = new Map(
      workflowFiles(root).map((path) => {
        try {
          return [path, readTarget(root, path)];
        } catch (problem) {
          throw Object.assign(problem, { workflow: path });
        }
      })
    );
  } catch (problem) {
    // The reader's message names the file; any other error is named here.
    const where = problem.workflow ?? "the workflows";
    return stop(
      EXIT.environment,
      problem.code === "EUNSAFE" ? problem.message : `${where} can't be read (${problem.code ?? "error"})`
    );
  }
  const pins = [...texts].flatMap(([path, text]) => findPins(text, isCiKitRepository).map((pin) => ({ ...pin, path })));
  const named = [...new Set(pins.map((pin) => pin.repository.toLowerCase()))];
  if (options.repository === undefined && named.length > 1) {
    return usage(`the workflows pin ci-kit from ${named.length} repositories: pass --repository <owner>/<name>`);
  }
  const repository =
    options.repository ?? pins.find((pin) => same(pin.repository, named[0] ?? ""))?.repository ?? undefined;
  if (repository === undefined) {
    return finish(EXIT.ok, {
      checks: [],
      files: [],
      other: [],
      notes: ["no workflow pins a ci-kit action: nothing to upgrade"],
    });
  }
  document.repository = repository;
  const targets = pins.filter((pin) => same(pin.repository, repository));
  const other = pins
    .filter((pin) => !same(pin.repository, repository))
    .map(({ path, line, repository: name }) => ({ path, line, repository: name }));

  if (targets.length === 0) {
    return finish(EXIT.ok, {
      checks: [],
      files: [],
      other,
      notes: [`no workflow pins ${repository}: nothing to upgrade`],
    });
  }

  // What 2.0 changes, offline, before anything is read from GitHub.
  const major = majorUpgradeCheck({ root, tag, pins: targets, texts, configPath });
  changes = major.notes;
  if (major.blocking) {
    return stop(EXIT.config, major.blocking, { other, notes: ["nothing was written"] });
  }

  let signers;
  if (options.signers !== undefined) {
    try {
      signers = loadSigners(root, options.signers);
    } catch (problem) {
      return stop(EXIT.config, `the --signers file can't be used (${printable(problem.message).slice(0, 200)})`, {
        other,
      });
    }
  }
  const remote = deps ?? remoteDeps({ token: env.GITHUB_TOKEN, root });

  // 2. The tag.
  const resolved = await tagCommit(remote.get, repository, tag);
  if (!resolved.commit) {
    const results = [
      { id: "to-tag", title: "the tag names a commit", status: resolved.status, detail: resolved.detail },
    ];
    return finish(
      resolved.status === "fail" ? EXIT.findings : EXIT.environment,
      { checks: [{ from: null, results }], files: [], other, notes: ["nothing was written"] },
      renderReport({ heading: `ci-kit upgrade to ${tag} of ${repository}`, results }).lines
    );
  }
  const commit = resolved.commit;
  document.commit = commit;
  // A pin written as a ci-kit release tag stays one, unless the config asks for SHAs (read before
  // anything is pending: with it, a tag pin at the target still moves to the SHA).
  let requireSha = false;
  try {
    requireSha = loadConfig(root, configPath).lint.requireSha === true;
  } catch {
    // No config, or one that doesn't load (lint reports it): the pins keep the form they have.
  }
  // A pin at the target's own tag, of ci-kit itself, is there already, unless SHAs are required; a
  // fork's tag is moved to the SHA. A tag pin whose commit ci-kit knows vouches for that release.
  const atTarget = (pin) =>
    !requireSha && pin.sha === null && pin.ref === tag && releaseTagOf(pin.repository, pin.ref) !== null;
  const pending = targets.filter((pin) => pin.sha !== commit && !atTarget(pin));
  const commitOf = (pin) => pin.sha ?? releaseTagOf(pin.repository, pin.ref)?.sha ?? null;
  if (pending.length === 0) {
    return finish(EXIT.ok, {
      checks: [],
      files: [],
      other,
      notes: [`every ${repository} pin is already ${commit.slice(0, 12)} (${tag}): nothing to verify or write`],
    });
  }

  // 3. The verification.
  const vouching = [...new Set(pending.map(commitOf).filter((sha) => sha !== null && sha !== ZERO_SHA))].sort();
  const unvouched = pending.filter((pin) => commitOf(pin) === null || commitOf(pin) === ZERO_SHA);
  if (unvouched.length > 0 && signers === undefined) {
    const first = unvouched[0];
    return stop(
      EXIT.environment,
      `${unvouched.length} pin(s) (${first.path}:${first.line}) aren't a release commit that could name the expected signers: pass --signers <file>`,
      { checks: [], other }
    );
  }
  const checks = [];
  for (const from of vouching) {
    const upgraded = await upgradeVerify({
      repository,
      from,
      to: commit,
      branch,
      signers,
      signersPath: SIGNERS_PATH,
      deps: remote,
    });
    const results = [...upgraded.results];
    if (upgraded.tag !== undefined && upgraded.tag !== tag) {
      results.push({
        id: "to-tag",
        title: "the verified release is the one asked for",
        status: "fail",
        detail: `${commit.slice(0, 12)} verified as ${upgraded.tag}, not ${tag}`,
      });
    }
    checks.push({ from, results });
  }
  if (vouching.length === 0) {
    const verified = await releaseVerify({ repository, tag, branch, signers, expectCommit: commit, deps: remote });
    checks.push({ from: null, results: verified.results });
  }
  const all = checks.flatMap((check) => check.results);
  const { failed, unknown } = verdictOf(all);
  const report = checks.flatMap(({ from, results }) =>
    renderReport({
      heading: `ci-kit upgrade ${from ? from.slice(0, 12) : "(no release pin)"} → ${tag} (${commit.slice(0, 12)}) of ${repository}`,
      results,
    }).lines.concat([""])
  );
  if (failed > 0 || unknown > 0) {
    return finish(
      failed > 0 ? EXIT.findings : EXIT.environment,
      {
        checks,
        files: [],
        other,
        notes: [
          failed > 0
            ? `${failed} check(s) failed: nothing was written`
            : `${unknown} check(s) couldn't be verified: nothing was written`,
        ],
      },
      report
    );
  }

  // 4. The write.
  let files;
  try {
    const plans = [...texts]
      .map(([path, text]) => {
        const lines = pending.filter((pin) => pin.path === path).map((pin) => pin.line);
        return lines.length === 0
          ? null
          : // `expect`: the text read before the verification, which takes seconds. A workflow saved
            // since then stops the upgrade before any file is written (applyWrites checks again).
            planWrite(root, path, repin(text, lines, { sha: commit, tag, shaOnly: requireSha }), {
              replace: true,
              expect: text,
            });
      })
      .filter(Boolean);
    files = applyWrites(root, plans, { dryRun, ...writeHooks });
  } catch (problem) {
    // The files written before the failure stay in the report, so a caller can tell a partial
    // upgrade from none.
    const done = problem.files ?? [];
    const wrote = done.filter((file) => file.written);
    const notes =
      wrote.length > 0
        ? [
            `partially applied: ${wrote.length} workflow(s) written before the failure: ${wrote.map((file) => file.path).join(", ")}`,
          ]
        : ["nothing was written"];
    return stop(EXIT.environment, problem.message, { checks, other, files: done, notes }, [
      ...wrote.map((file) => `wrote ${file.path}`),
    ]);
  }
  const moved = `${pending.length} pin(s) in ${files.length} workflow(s)`;
  const notes = [
    dryRun ? `dry run: ${moved} would move to ${tag}; nothing was written` : `${moved} moved to ${tag}`,
    ...(other.length > 0 ? [`${other.length} pin(s) of another repository left alone`] : []),
  ];
  return finish(EXIT.ok, { checks, files, other, notes }, [
    ...report,
    ...files.flatMap((file) => [`${file.written ? "wrote" : "would write"} ${file.path}`, file.diff.trimEnd()]),
  ]);
}
