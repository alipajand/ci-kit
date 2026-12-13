/**
 * The repository settings CI result's verdict relies on, assessed from what the API returned.
 * Pure: `readSettings` in github.mjs does the reading, and hands over each answer as
 * `{ value }` or `{ unknown: why }`.
 *
 * A setting the token couldn't read is reported as unknown, never as compliant. A required check
 * that is unknown keeps the verdict from being "compliant", the same as one that fails.
 */

import { globToRegExp } from "./glob.mjs";

export const STATUSES = ["pass", "fail", "unknown", "note"];

/** Where GitHub looks for CODEOWNERS, in its order. */
export const CODEOWNERS_PATHS = [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"];

/**
 * The owners CODEOWNERS gives `path`: the last matching line wins, as GitHub reads it. Patterns
 * follow gitignore rules closely enough for policy files: a leading `/` anchors to the root, a
 * trailing `/` matches a directory's contents, a pattern without a `/` matches at any depth.
 */
export function ownersFor(codeowners, path) {
  return ownerLine(codeowners, path).owners;
}

/** The CODEOWNERS line that gives `path` its owners (1-based, 0 for none) and those owners. */
export function ownerLine(codeowners, path) {
  let found = { line: 0, owners: [] };
  codeowners.split("\n").forEach((raw, index) => {
    const line = raw.replace(/\s+#.*$/, "").trim();
    if (!line || line.startsWith("#")) {
      return;
    }
    const [pattern, ...names] = line.split(/\s+/);
    if (codeownersMatch(pattern, path)) {
      found = { line: index + 1, owners: names };
    }
  });
  return found;
}

/**
 * The owners GitHub can assign to `path`: the owners of its line, less those GitHub's CODEOWNERS
 * errors flag (an owner that doesn't exist or can't write gets no review request). An error on the
 * line that names no owner (a pattern GitHub rejects, say), or one with no line number, leaves
 * `unsure` set: GitHub may ignore the whole line.
 */
export function assignableOwners(codeowners, path, errors) {
  const { line, owners } = ownerLine(codeowners, path);
  const source = codeowners.split("\n")[line - 1] ?? "";
  let unsure = false;
  const flagged = new Set();
  for (const error of errors) {
    if (!Number.isInteger(error?.line)) {
      // An error GitHub doesn't place on a line may be about this one.
      unsure = true;
      continue;
    }
    if (error.line !== line || line <= 0) {
      continue;
    }
    const at = Number.isInteger(error.column) && error.column > 0 ? source.slice(error.column - 1) : "";
    const token = at.split(/\s/)[0];
    if (/owner/i.test(error.kind ?? "") && owners.includes(token)) {
      flagged.add(token);
    } else {
      unsure = true;
    }
  }
  return { line, owners: owners.filter((owner) => !flagged.has(owner)), unsure };
}

function codeownersMatch(pattern, path) {
  return codeownersMatcher(pattern)(path);
}

const matchers = new Map();

/**
 * A CODEOWNERS pattern as a test of a path, its regular expressions built once: for a caller that
 * tests one pattern against many paths (governance's last-match scan, #129 review).
 */
export function codeownersMatcher(pattern) {
  let matcher = matchers.get(pattern);
  if (matcher) return matcher;
  const anchored = pattern.startsWith("/");
  const glob = pattern.replace(/^\//, "");
  const globs = [];
  const one = (g) => {
    const floating = !anchored && !g.replace(/\/\*\*$/, "").includes("/");
    globs.push(...(floating ? [g, `**/${g}`] : [g]));
  };
  if (glob.endsWith("/")) {
    one(`${glob}**`);
  } else if (!glob.endsWith("*")) {
    // `docs` matches the file `docs` and everything under the directory `docs`.
    one(`${glob}/**`);
    one(glob);
  } else {
    one(glob);
  }
  const regexes = globs.map((g) => globToRegExp(g));
  matcher = (path) => regexes.some((regex) => regex.test(path));
  if (matchers.size < 10_000) matchers.set(pattern, matcher);
  return matcher;
}

const has = (rules, type) => rules.find((rule) => rule.type === type);

/**
 * What the default rules and classic protection say about one setting. `fromRules` and
 * `fromClassic` return true (satisfied), false (read, not satisfied) or undefined (not set there).
 */
function combine(settings, fromRules, fromClassic) {
  const rules = settings.rules;
  const classic = settings.classic;
  if (rules.value && fromRules(rules.value) === true) {
    return { status: "pass", where: "rulesets" };
  }
  if (classic.value && fromClassic(classic.value) === true) {
    return { status: "pass", where: "branch protection" };
  }
  if (rules.value && classic.value !== undefined && classic.unknown === undefined) {
    return { status: "fail" };
  }
  const unread = [
    rules.unknown && `rules: ${rules.unknown}`,
    classic.unknown && `branch protection: ${classic.unknown}`,
  ]
    .filter(Boolean)
    .join("; ");
  return { status: "unknown", why: unread };
}

const describe = (found, pass, fail) => {
  if (found.status === "pass") {
    return `${pass} (${found.where})`;
  }
  if (found.status === "fail") {
    return fail;
  }
  return `couldn't read it (${found.why})`;
};

/**
 * The checks, in order. `settings` holds `rules` (the rules that apply to the branch: an array),
 * `classic` (classic branch protection, or null when the branch has none), `rulesets` (each
 * ruleset's detail, for bypass actors), `codeowners` ({ path, text } or null) and `writers` (the
 * number of people who can push). `expect` names the branch, the required check and the policy
 * paths CODEOWNERS must cover.
 */
export function assessSettings(settings, expect) {
  const findings = [];
  const add = (id, level, found, detail) => findings.push({ id, level, status: found.status ?? found, detail });

  const pullRequest = combine(
    settings,
    (rules) => (has(rules, "pull_request") ? true : undefined),
    (classic) => Boolean(classic.required_pull_request_reviews)
  );
  add(
    "pull-request",
    "required",
    pullRequest,
    describe(pullRequest, `${expect.branch} requires a pull request`, `${expect.branch} accepts direct pushes`)
  );

  const contexts = (rules) =>
    rules
      .filter((rule) => rule.type === "required_status_checks")
      .flatMap((rule) => rule.parameters?.required_status_checks ?? [])
      .map((check) => check.context);
  const classicContexts = (classic) => [
    ...(classic.required_status_checks?.contexts ?? []),
    ...(classic.required_status_checks?.checks ?? []).map((check) => check.context),
  ];
  const check = combine(
    settings,
    (rules) => (contexts(rules).includes(expect.check) ? true : undefined),
    (classic) => classicContexts(classic).includes(expect.check)
  );
  add(
    "required-check",
    "required",
    check,
    describe(check, `"${expect.check}" is a required check`, `"${expect.check}" isn't a required check`)
  );

  const codeOwners = combine(
    settings,
    // Every applicable rule counts: GitHub applies the strictest of them.
    (rules) =>
      rules.some((rule) => rule.type === "pull_request" && rule.parameters?.require_code_owner_review)
        ? true
        : undefined,
    (classic) => Boolean(classic.required_pull_request_reviews?.require_code_owner_reviews)
  );
  add(
    "code-owner-review",
    "required",
    codeOwners,
    describe(
      codeOwners,
      "pull requests need a code owner's approval",
      "code-owner review is off, so a pull request can change the workflow that judges it"
    )
  );

  if (settings.codeowners.unknown) {
    add("codeowners", "required", "unknown", `couldn't read CODEOWNERS (${settings.codeowners.unknown})`);
  } else if (!settings.codeowners.value) {
    add("codeowners", "required", "fail", `no CODEOWNERS file (${CODEOWNERS_PATHS.join(", ")})`);
  } else {
    const { path, text } = settings.codeowners.value;
    // GitHub uses the first CODEOWNERS it finds, so a pull request that adds one where GitHub looks
    // first replaces this one: those locations need an owner too.
    const replacing = CODEOWNERS_PATHS.slice(0, CODEOWNERS_PATHS.indexOf(path) + 1);
    const paths = [...new Set([...expect.policyPaths, ...replacing, path])];
    const uncovered = paths.filter((file) => ownersFor(text, file).length === 0);
    const errors = settings.codeownersErrors?.value?.errors;
    if (uncovered.length > 0) {
      add("codeowners", "required", "fail", `${path} gives no owner to ${uncovered.join(", ")}`);
    } else if (!Array.isArray(errors)) {
      const why = settings.codeownersErrors?.unknown ?? "no answer";
      add("codeowners", "required", "unknown", `couldn't check that GitHub can assign ${path}'s owners (${why})`);
    } else {
      const assigned = paths.map((file) => ({ file, ...assignableOwners(text, file, errors) }));
      const none = assigned.filter((entry) => entry.owners.length === 0).map((entry) => entry.file);
      const unsure = assigned.filter((entry) => entry.owners.length > 0 && entry.unsure);
      if (none.length > 0) {
        add(
          "codeowners",
          "required",
          "fail",
          `GitHub can assign no owner of ${none.join(", ")} (see ${path}'s errors)`
        );
      } else if (unsure.length > 0) {
        const lines = [...new Set(unsure.map((entry) => entry.line))].join(", ");
        add(
          "codeowners",
          "required",
          "unknown",
          `GitHub reports an error on ${path} line ${lines}, which owns a policy file`
        );
      } else {
        add("codeowners", "required", "pass", `${path} gives every policy file an owner GitHub can assign`);
      }
    }
  }

  // The workflow, the config and the check name come from the checkout: it must match the branch.
  const local = Object.entries(expect.files ?? {});
  if (settings.branchFiles?.unknown) {
    add(
      "checkout",
      "required",
      "unknown",
      `couldn't read ${expect.branch}'s copies to compare (${settings.branchFiles.unknown})`
    );
  } else {
    const differ = local.filter(([file, text]) => settings.branchFiles?.value?.[file] !== text).map(([file]) => file);
    add(
      "checkout",
      "required",
      differ.length === 0 ? "pass" : "fail",
      differ.length === 0
        ? `the checkout's workflow and config match ${expect.branch}`
        : `the checkout's ${differ.join(", ")} differ from ${expect.branch}'s: run ci-kit settings on a checkout of ${expect.branch}`
    );
  }

  for (const [id, type, classicKey, pass, fail] of [
    ["no-force-push", "non_fast_forward", "allow_force_pushes", "force pushes are blocked", "force pushes are allowed"],
    ["no-deletion", "deletion", "allow_deletions", "the branch can't be deleted", "the branch can be deleted"],
  ]) {
    const found = combine(
      settings,
      (rules) => (has(rules, type) ? true : undefined),
      (classic) => classic[classicKey]?.enabled === false
    );
    add(id, "required", found, describe(found, pass, fail));
  }

  const strict = combine(
    settings,
    (rules) =>
      rules.some(
        (rule) => rule.type === "required_status_checks" && rule.parameters?.strict_required_status_checks_policy
      )
        ? true
        : undefined,
    (classic) => Boolean(classic.required_status_checks?.strict)
  );
  add(
    "up-to-date",
    "recommended",
    strict,
    describe(
      strict,
      "a pull request must be up to date with the branch before it merges",
      "a pull request can merge without testing on the branch's latest commit"
    )
  );

  const signed = combine(
    settings,
    (rules) => (has(rules, "required_signatures") ? true : undefined),
    (classic) => Boolean(classic.required_signatures?.enabled)
  );
  add(
    "signed-commits",
    "recommended",
    signed,
    describe(signed, "commits must be signed", "unsigned commits can merge")
  );

  if (settings.rulesets.unknown) {
    add("bypass", "note", "unknown", `couldn't read the rulesets' bypass lists (${settings.rulesets.unknown})`);
  } else {
    const actors = settings.rulesets.value.flatMap((ruleset) =>
      (ruleset.bypass_actors ?? []).map((actor) => `${actor.actor_type}${actor.actor_id ? ` ${actor.actor_id}` : ""}`)
    );
    const hidden = settings.rulesets.value.filter((ruleset) => !Array.isArray(ruleset.bypass_actors));
    if (hidden.length > 0) {
      add("bypass", "note", "unknown", `${hidden.length} ruleset(s) don't show their bypass list to this token`);
    } else {
      add(
        "bypass",
        "note",
        "note",
        actors.length === 0 ? "no ruleset has bypass actors" : `bypass actors: ${actors.join(", ")}`
      );
    }
  }

  if (settings.writers.unknown) {
    add("maintainers", "note", "unknown", `couldn't count who can push (${settings.writers.unknown})`);
  } else if (settings.writers.value === 1) {
    add(
      "maintainers",
      "note",
      "note",
      "one person can push. Code-owner review blocks their own pull requests unless the ruleset lets them bypass it, " +
        "or the required check comes from a workflow they don't edit in the pull request (docs/TRUST_MODEL.md, Solo maintainers)"
    );
  } else {
    add("maintainers", "note", "note", `${settings.writers.value} people can push`);
  }

  const required = findings.filter((finding) => finding.level === "required");
  const failed = required.filter((finding) => finding.status === "fail").length;
  const unknown = required.filter((finding) => finding.status === "unknown").length;
  return { findings, compliant: failed === 0 && unknown === 0, failed, unknown };
}
