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

/**
 * Every ci-kit release this ci-kit knows, by the full SHA of the commit its signed tag names. A
 * pin's commit is evidence of the release it runs; its comment (`# v2.0.0`) and a tag in its ref
 * are claims anyone can write. A release ships before its commit can be listed, so the next one
 * adds it. `test/pins.test.mjs` holds the table to the repository's signed release tags.
 */
const RELEASE_COMMITS = Object.freeze({
  "7e6239911c51ab9130728a884f7fed8d4cdab54d": "v1.0.0",
  "64120b6dc3f24f4c2f3b48f883327017e9c470b6": "v1.1.0",
  "36aa8af946cec9096617781234c832e92183eca7": "v1.2.0",
  "1953608d39e7492f00084ad3dc493d0153f02ca9": "v1.2.1",
  "6522385e29306252a8c6cf22b91a38eadf976a70": "v1.3.0",
  "1f9d5db08b054abc947f4b5dbdce65edef013b40": "v1.3.1",
  "7fc8dec4ce23c5739fd883adaacd22785ec4a7ba": "v1.3.2",
  dc460b8c7d9d0c6378b19183622977fdecb12221: "v1.4.0",
  "8600f3076d8c06243cb2931a6568e89290848429": "v1.4.1",
  "9cc4555eda5bb90968bea63bd7dc82b1c84dff19": "v1.5.0",
  "7feecea1f88208b820267c157bd2cdc44b4c891a": "v1.6.0",
  "48957f268b1d96efa1ea31fa4c4a7ce92f9ff409": "v1.7.0",
  "9b0f5e248eec933a5e1735150759b1a801acec3c": "v1.8.0",
  "997561f9956683ba732f400d56f2048efc3fd2e3": "v1.9.0",
});

/** The release table, `[[sha, tag]]`, for the tests and the docs. */
export const releaseCommits = () => Object.entries(RELEASE_COMMITS);

/**
 * The ci-kit release whose tag names commit `sha` (`{ tag, major, minor, patch }`), or null when
 * `sha` is no release this ci-kit knows: a later release, a commit between releases, a fork's, or
 * not a full lowercase SHA. Upper case is no evidence: a ref that isn't a commit's own SHA may be read
 * as a branch or a tag of that name, which can point anywhere.
 */
export const knownRelease = (sha) => {
  if (typeof sha !== "string" || !FULL_SHA.test(sha) || !Object.hasOwn(RELEASE_COMMITS, sha)) {
    return null;
  }
  const tag = RELEASE_COMMITS[sha];
  return { tag, ...releaseOf(tag) };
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
