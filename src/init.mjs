/**
 * `ci-kit init`: the starter `.github/ci-kit.json` and `.github/workflows/ci.yml` from
 * templates/, written where they're absent (#21). A file that exists is left alone; with `--force`
 * one that differs from the template is replaced, after its diff is shown. `--dry-run` writes
 * nothing. Running it twice writes nothing the second time.
 *
 * The config's `workspaces` is discovery's suggestion when it has one (`ci-kit discover`), so a
 * repository whose root declares its JavaScript workspaces starts with them; otherwise the
 * template's. Everything else is the template as published, but for its ci-kit pins: the
 * template's all-zero placeholder becomes this release's tag (`alipajand/ci-kit/plan@v2.1.0`),
 * immutable, which lint takes as pinned. A repository whose policy requires SHAs sets
 * `lint.requireSha` and runs `ci-kit upgrade`.
 */

import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { EXIT, STDIO, applyWrites, contractOf, jsonText, parseArgs, planWrite, printable, usageText } from "./cli.mjs";
import { DEFAULT_CONFIG_PATH } from "./config.mjs";
import { discoverRepository } from "./discover.mjs";
import { OWN_TAG } from "./pins.mjs";

const TEMPLATES = join(import.meta.dirname, "../templates");
export const INIT_FILES = [DEFAULT_CONFIG_PATH, ".github/workflows/ci.yml"];
export const INIT_USAGE = usageText("ci-kit init [--root <dir>] [--force] [--dry-run] [--json]");

const WORKSPACES_LINE = /^ {2}"workspaces": \[.*\],$/m;

/** What init's pins are, in its notes. */
export const PINS_NOTE =
  `the ci-kit actions are pinned to release tag ${OWN_TAG}, which is immutable; to pin commit SHAs instead, ` +
  `set "lint": { "requireSha": true } in the config and run ci-kit upgrade --to ${OWN_TAG} --signers <file>`;

/** The template's text for `path`. */
export const templateText = (path) => readFileSync(join(TEMPLATES, path), "utf8");

// A ci-kit pin on the template's all-zero placeholder, and its placeholder comment.
const PLACEHOLDER_PIN =
  /(alipajand\/ci-kit\/[a-z-]+)@0{40} # vX\.Y\.Z: replace with a release (?:tag or )?commit SHA$/gm;

/** The starter workflow: the template, its ci-kit actions pinned to this release's tag. */
export const starterWorkflow = () => templateText(INIT_FILES[1]).replace(PLACEHOLDER_PIN, `$1@${OWN_TAG}`);

/**
 * The starter config for `root`: the template, with `workspaces` set to discovery's suggestion
 * when it has a non-empty one. Returns `{ text, workspaces }`, `workspaces` saying where the value
 * came from.
 */
export function starterConfig(root, { discover = discoverRepository } = {}) {
  const template = templateText(DEFAULT_CONFIG_PATH);
  if (!WORKSPACES_LINE.test(template)) {
    throw new Error("the template config has no one-line workspaces key");
  }
  let suggestion = null;
  try {
    suggestion = discover(root).suggestion.workspaces;
  } catch {
    suggestion = null;
  }
  if (!Array.isArray(suggestion) || suggestion.length === 0) {
    return { text: template, workspaces: { from: "template", basis: "discovery has no suggestion" } };
  }
  return {
    // A function, so a `$&` or `$'` in a directory name is text, not a replacement pattern.
    text: template.replace(WORKSPACES_LINE, () => `  "workspaces": ${JSON.stringify(suggestion)},`),
    workspaces: { from: "discovery", basis: "the root's declared JavaScript workspaces" },
  };
}

const VERB = {
  create: ["create", "would create"],
  overwrite: ["overwrite", "would overwrite"],
  unchanged: ["unchanged", "unchanged"],
  kept: [
    "kept (differs from the template; --force replaces it)",
    "kept (differs from the template; --force replaces it)",
  ],
};

export function runInit({ argv = [], root: cwd = process.cwd(), out = STDIO.out, err = STDIO.err, discover } = {}) {
  const { options, error } = parseArgs(argv, { values: ["root"], flags: ["force", "dry-run", "json"] });
  if (error) {
    err(`ci-kit init: ${printable(error)}`);
    err(INIT_USAGE);
    return EXIT.usage;
  }
  const root = options.root === undefined ? cwd : resolve(cwd, options.root);
  const dryRun = options["dry-run"] === true;
  let files;
  let workspaces;
  try {
    const config = starterConfig(root, discover ? { discover } : {});
    workspaces = config.workspaces;
    const plans = [
      planWrite(root, INIT_FILES[0], config.text, { replace: options.force === true }),
      planWrite(root, INIT_FILES[1], starterWorkflow(), { replace: options.force === true }),
    ];
    files = applyWrites(root, plans, { dryRun });
  } catch (problem) {
    const detail =
      problem.code === "EUNSAFE" ? problem.message : `can't read or write the files (${problem.code ?? "error"})`;
    if (options.json) {
      // The files written before the failure, so a reader knows what changed.
      const done = problem.files ?? [];
      out(
        jsonText({ version: contractOf("init"), ok: false, dryRun, files: done, error: printable(detail), notes: [] })
      );
    } else {
      for (const file of (problem.files ?? []).filter((done) => done.written))
        out(printable(`init: ${VERB[file.action][0]} ${file.path}`));
      err(`ci-kit init: ${printable(detail)}`);
    }
    return EXIT.environment;
  }

  const notes = [`workspaces: from the ${workspaces.from} (${workspaces.basis})`, PINS_NOTE];
  if (options.json) {
    out(jsonText({ version: contractOf("init"), ok: true, dryRun, files, notes }));
    return EXIT.ok;
  }
  for (const file of files) {
    out(printable(`init: ${VERB[file.action][dryRun ? 1 : 0]} ${file.path}`));
    // A new file's diff is its whole content: shown in a dry run, which is for looking.
    if (file.diff && (file.action !== "create" || dryRun)) {
      for (const line of file.diff.trimEnd().split("\n")) out(printable(line));
    }
  }
  const written = files.filter((file) => file.written).length;
  out(dryRun ? "init: dry run, nothing written." : `init: ${written} file(s) written.`);
  for (const note of notes) out(`note: ${printable(note)}`);
  return EXIT.ok;
}
