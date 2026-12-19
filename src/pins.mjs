/**
 * The ci-kit actions a repository's workflows pin: `uses: <owner>/<name>/<action>@<ref>` lines,
 * read line by line so a rewrite (`ci-kit upgrade`, `repin`) changes only the ref and its comment and keeps
 * everything else on the line, indentation, quotes and line ending included.
 */

import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

export const ZERO_SHA = "0".repeat(40);
const FULL_SHA = /^[0-9a-f]{40}$/;

// A `uses:` line: its lead (indentation, `- `, `uses:` and spacing), an optional quote, the ref,
// the closing quote, and any trailing spaces and comment.
const USES = /^(\s*(?:-\s+)?uses:[ \t]*)(["']?)([^\s"'#]+)(["']?)([ \t]*)(#.*)?$/;
// A line that opens a block scalar (`run: |`, `- name: >-`, `- |`): its lead, a dash, and the key.
const BLOCK = /^(\s*)(-\s+)?([^\s#'"][^#]*?:\s+|"[^"]*":\s+|'[^']*':\s+)?[|>][1-9+-]{0,2}\s*(?:#.*)?$/;
// `<owner>/<name>` or `<owner>/<name>/<path>`, then `@<ref>`.
const ACTION_REF = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)((?:\/[A-Za-z0-9_.-]+)*)@(.+)$/;

/**
 * The workflow names under `root`, sorted: every `.github/workflows/*.yml` and `*.yaml` entry that
 * isn't a directory. A link, a FIFO or another entry that isn't a regular file is listed too, so
 * the reader that reads it next refuses it and names it, instead of the entry being skipped
 * unseen (#134 review).
 */
export function workflowFiles(root) {
  const dir = join(root, ".github/workflows");
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => !entry.isDirectory() && /\.ya?ml$/.test(entry.name))
    .map((entry) => `.github/workflows/${entry.name}`)
    .sort();
}

/**
 * The `uses:` lines of `text`, outside block scalars, that name an action of a repository `matches` accepts (given
 * `owner`, `name`): [{ line (1-based), repository, path, ref, sha (a full SHA, or null), comment }].
 */
export function findPins(text, matches) {
  const pins = [];
  // While inside a block scalar (a `run: |` script, say), the column its lines are deeper than:
  // they are text, and a `uses:` among them is no action.
  let block = -1;
  text.split("\n").forEach((raw, index) => {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    const indent = line.length - line.trimStart().length;
    if (block >= 0 && (line.trim() === "" || indent > block)) return;
    block = -1;
    const opener = BLOCK.exec(line);
    if (opener) {
      // Under a key, the text is deeper than the key; under a bare `- |`, deeper than the dash.
      block = opener[3] ? opener[1].length + (opener[2]?.length ?? 0) : opener[1].length;
      return;
    }
    const uses = USES.exec(line);
    if (!uses || uses[2] !== uses[4]) return;
    const action = ACTION_REF.exec(uses[3]);
    if (!action || !matches(action[1], action[2])) return;
    pins.push({
      line: index + 1,
      repository: `${action[1]}/${action[2]}`,
      path: action[3],
      ref: action[4],
      sha: FULL_SHA.test(action[4]) ? action[4] : null,
      comment: uses[6] ?? "",
    });
  });
  return pins;
}

/**
 * The major version of the first release tag `text` names (`v2.0.0`, or `# v1.9.0` in a pin's
 * comment, gives 2 and 1), or null when it names none.
 */
export const majorOf = (text) => {
  const match = /(?:^|[^\w.])v(\d+)\.\d+\.\d+(?![\w.])/.exec(text ?? "");
  return match ? Number(match[1]) : null;
};

/**
 * The one release `text` names (`# v1.9.0` gives `{ major: 1, minor: 9, patch: 0 }`), or null when
 * it names none or more than one: `# moved off v2.0.0, runs v1.9.0` doesn't say which one runs.
 */
export const releaseOf = (text) => {
  const found = [...(text ?? "").matchAll(/(?:^|[^\w.])v(\d+)\.(\d+)\.(\d+)(?![\w.])/g)].map((match) =>
    match.slice(1, 4).map(Number)
  );
  if (new Set(found.map((version) => version.join("."))).size !== 1) {
    return null;
  }
  const [major, minor, patch] = found[0];
  return { major, minor, patch };
};

/** Whether an `<owner>/<name>` is ci-kit, under any owner (a fork included). */
export const isCiKitRepository = (_owner, name) => name.toLowerCase() === "ci-kit";

/**
 * `text` with the pins at `lines` (1-based) moved to `sha`, each comment set to `# <tag>`: a
 * leading version (`# v1.2.3`, `# vX.Y.Z: replace with a release commit SHA`) is replaced, any
 * other comment kept after the tag. Every other byte stays.
 */
export function repin(text, lines, { sha, tag }) {
  const wanted = new Set(lines);
  return text
    .split("\n")
    .map((raw, index) => {
      if (!wanted.has(index + 1)) return raw;
      const cr = raw.endsWith("\r") ? "\r" : "";
      const line = cr ? raw.slice(0, -1) : raw;
      const uses = USES.exec(line);
      const action = uses && ACTION_REF.exec(uses[3]);
      if (!action) return raw;
      const rest = (uses[6] ?? "")
        .replace(/^#\s*/, "")
        .replace(/^v?(?:\d+\.\d+\.\d+[\w.+-]*|X\.Y\.Z)(?::\s*replace with a release commit SHA)?\s*/, "")
        .trim();
      const comment = `# ${tag}${rest ? ` ${rest}` : ""}`;
      return `${uses[1]}${uses[2]}${action[1]}/${action[2]}${action[3]}@${sha}${uses[4]}${uses[5] || " "}${comment}${cr}`;
    })
    .join("\n");
}
