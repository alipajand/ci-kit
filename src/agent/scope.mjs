/**
 * R15's restricted scope language (docs/design/R15-agent-capability-engine.md, "Restricted scope
 * language"): the four forms a grant, a deny list, a kind's envelope or a contribution's scope is
 * written in, chosen so that containment and intersection are decided by string comparison, with
 * no reference to the files that exist.
 *
 * | Form             | Text           | Means                                                   |
 * | ---------------- | -------------- | ------------------------------------------------------- |
 * | `exact`          | `a/b/c.ext`    | exactly that path                                       |
 * | `subtree`        | `a/b/**`       | every path under the directory `a/b` (not `a/b` itself) |
 * | `subtree-suffix` | `a/b/**\/*.ext` | every path under `a/b` whose last segment ends in `.ext` |
 * | `suffix`         | `**\/*.ext`     | every path whose last segment ends in `.ext`            |
 *
 * Literal segments only: no `*`, `?`, `[`, `]`, `{`, `}` or `\`, no `.` or `..` segment, no leading
 * `/`, no empty segment, no control, bidirectional or HFS-ignored character, no `.git` segment and
 * no name Windows reads as another (the taxonomy's `isAmbiguousPath`), and NFC already: an entry
 * that isn't NFC is rejected, not normalized. A suffix starts with `.` and has at least one more
 * character. Anything else is ambiguous and rejected, never interpreted.
 *
 * Case. An allow entry matches a path exactly as written: a grant never reaches a name it doesn't
 * spell. A deny entry, and every always-denied addition, matches by the taxonomy's folded key
 * (`pathKey`), so `docs/EVIDENCE/x` can't slip past a deny of `docs/evidence/**` on a checkout
 * that folds case. Allowing less and denying more are both the safe direction.
 *
 * Containment of one entry in a list is decided entry by entry: an exact entry by membership, any
 * other by one entry of the list that contains it. That is complete, not only sound: a directory or
 * suffix entry holds names no finite set of other entries covers unless one of them covers it all
 * (test/agent-scope.test.mjs checks it against sampled paths).
 *
 * Pure and dependency-free. A path that is ambiguous is in no allow scope and in every deny.
 */

import { isAmbiguousPath, pathKey } from "./taxonomy.mjs";

/** The longest scope entry accepted, in UTF-16 code units. */
export const MAX_ENTRY_LENGTH = 1024;

const WILDCARD = /[*?[\]{}\\]/u;
const SUFFIX = /^\.[^/]+$/u;

/** A literal part (a path or directory) that no form or class makes ambiguous. */
const literal = (text) =>
  typeof text === "string" &&
  text.length > 0 &&
  !WILDCARD.test(text) &&
  text === text.normalize("NFC") &&
  !isAmbiguousPath(text);

/** A suffix: `.` and at least one more literal character, valid as the end of a file name. */
const suffixOk = (suffix) =>
  SUFFIX.test(suffix) && !WILDCARD.test(suffix) && literal(`x${suffix}`) && suffix === suffix.normalize("NFC");

/**
 * The parsed form of one scope entry: `{ form, text, path?, dir?, suffix? }`, or `{ error }` when
 * the entry is ambiguous. `text` is the entry as given (it is already canonical when valid).
 */
export function parseEntry(text) {
  if (typeof text !== "string") {
    return { error: "a scope entry must be a string" };
  }
  if (text.length === 0 || text.length > MAX_ENTRY_LENGTH) {
    return { error: `a scope entry must have 1 to ${MAX_ENTRY_LENGTH} characters` };
  }
  if (text.startsWith("**/*")) {
    const suffix = text.slice(4);
    return suffixOk(suffix) ? { form: "suffix", text, suffix } : { error: "an ambiguous suffix entry" };
  }
  const nested = text.indexOf("/**/*");
  if (nested !== -1) {
    const dir = text.slice(0, nested);
    const suffix = text.slice(nested + 5);
    return literal(dir) && suffixOk(suffix)
      ? { form: "subtree-suffix", text, dir, suffix }
      : { error: "an ambiguous directory-and-suffix entry" };
  }
  if (text.endsWith("/**")) {
    const dir = text.slice(0, -3);
    return literal(dir) ? { form: "subtree", text, dir } : { error: "an ambiguous directory entry" };
  }
  return literal(text) ? { form: "exact", text, path: text } : { error: "an ambiguous path entry" };
}

/**
 * A list of scope entries, parsed: `{ entries, problems }`. `entries` holds each valid entry once,
 * sorted by its text, so the same set gives the same list whatever its order. `problems` lists
 * `{ index, entry, error }` for each rejected one; a caller that finds any rejects the whole list.
 */
export function parseScope(list) {
  if (!Array.isArray(list)) {
    return { entries: [], problems: [{ index: -1, entry: list, error: "a scope must be a list" }] };
  }
  const problems = [];
  const byText = new Map();
  list.forEach((text, index) => {
    const parsed = parseEntry(text);
    if (parsed.error) {
      problems.push({ index, entry: text, error: parsed.error });
    } else {
      byText.set(parsed.text, parsed);
    }
  });
  const entries = [...byText.keys()].sort().map((text) => Object.freeze(byText.get(text)));
  return { entries: Object.freeze(entries), problems };
}

const lastSegment = (path) => path.slice(path.lastIndexOf("/") + 1);
const under = (dir, ancestor) => dir === ancestor || dir.startsWith(`${ancestor}/`);

/** The entry with every literal part folded by the taxonomy's key, for deny matching. */
function folded(entry) {
  const key = (text) => (text === undefined ? undefined : pathKey(text));
  return { form: entry.form, path: key(entry.path), dir: key(entry.dir), suffix: key(entry.suffix) };
}

/** Whether `path` is in `entry`, compared as written. `path` must be a valid, NFC path. */
function contains(entry, path) {
  switch (entry.form) {
    case "exact":
      return path === entry.path;
    case "subtree":
      return path.startsWith(`${entry.dir}/`);
    case "subtree-suffix":
      return path.startsWith(`${entry.dir}/`) && lastSegment(path).endsWith(entry.suffix);
    case "suffix":
      return lastSegment(path).endsWith(entry.suffix);
    default:
      return false;
  }
}

/** Whether `path` is a path the scope language can place: a string, NFC and not ambiguous. */
export const isScopePath = (path) =>
  typeof path === "string" && path.length > 0 && path === path.normalize("NFC") && !isAmbiguousPath(path);

/** Whether `path` is in some entry of the allow list `entries`, compared as written. */
export function allows(entries, path) {
  return isScopePath(path) && entries.some((entry) => contains(entry, path));
}

/**
 * Whether `path` is in some entry of the deny list `entries`, compared by folded key. A path the
 * language can't place is denied by every list, an empty one included.
 */
export function denies(entries, path) {
  if (typeof path !== "string" || isAmbiguousPath(path)) {
    return true;
  }
  const key = pathKey(path);
  return entries.some((entry) => contains(folded(entry), key));
}

/**
 * Whether `path` is inside `scope` (`{ allow, deny }`, parsed entry lists): in an allow entry and
 * in no deny entry. An empty allow list grants nothing.
 */
export const inScope = ({ allow, deny }, path) => allows(allow, path) && !denies(deny, path);

/** Whether every path in entry `a` is in entry `b`, compared as written. */
export function entryWithin(a, b) {
  switch (a.form) {
    case "exact":
      return contains(b, a.path);
    case "subtree":
      return b.form === "subtree" && under(a.dir, b.dir);
    case "subtree-suffix":
      if (b.form === "subtree") return under(a.dir, b.dir);
      if (b.form === "subtree-suffix") return under(a.dir, b.dir) && a.suffix.endsWith(b.suffix);
      return b.form === "suffix" && a.suffix.endsWith(b.suffix);
    case "suffix":
      return b.form === "suffix" && a.suffix.endsWith(b.suffix);
    default:
      return false;
  }
}

/** Whether entry `a` and entry `b` share a path, compared by folded key (for deny lists). */
export function entriesIntersect(a, b) {
  const x = folded(a);
  const y = folded(b);
  if (x.form === "exact") return contains(y, x.path);
  if (y.form === "exact") return contains(x, y.path);
  const nested = () => under(x.dir, y.dir) || under(y.dir, x.dir);
  const suffixes = () => x.suffix.endsWith(y.suffix) || y.suffix.endsWith(x.suffix);
  if (x.form === "subtree") return y.form === "suffix" || nested();
  if (y.form === "subtree") return x.form === "suffix" || nested();
  if (x.form === "subtree-suffix" && y.form === "subtree-suffix") return nested() && suffixes();
  return suffixes();
}

/**
 * Whether every path an entry of `entries` holds is inside `scope` (`{ allow, deny }`): each entry
 * is contained in an allow entry and shares no path with any deny entry. An empty `entries` is
 * never within a scope: a contribution that names nothing is decided as `empty-scope`, not allowed.
 * Returns `{ within, outside }`, `outside` holding the texts of the entries that aren't, sorted.
 */
export function scopeWithin(entries, { allow, deny }) {
  const outside = entries
    .filter(
      (entry) =>
        !allow.some((granted) => entryWithin(entry, granted)) || deny.some((denied) => entriesIntersect(entry, denied))
    )
    .map((entry) => entry.text)
    .sort();
  return { within: entries.length > 0 && outside.length === 0, outside };
}
