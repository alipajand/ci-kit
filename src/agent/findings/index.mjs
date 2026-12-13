/**
 * R14's findings importers (#27): pure readers of the JSON other tools print, each pinned to one
 * version of its tool's output, turning it into `findings` for a `ci-kit.contribution/v1`
 * contract. No action imports them; they read no file, environment or network: the caller hands
 * them bytes.
 *
 * A finding is asserted. It can raise what a contribution needs (a person's review, or full
 * verification) and never lower it. Output in a version or shape an importer doesn't know, or that
 * isn't strict JSON, isn't dropped: it becomes one `unknown` finding, which raises review. Imported
 * text is untrusted (a tool can quote repository content): it is redacted as diagnose redacts a
 * log, bounded, kept on one line, and never parsed; every output boundary encodes it again.
 */

import { redact, redactAligned } from "../../diagnose.mjs";
import { sha256, strictJsonCheck } from "../grants.mjs";
import { arkAudit } from "./ark.mjs";
import { contextDoctor } from "./context-doctor.mjs";
import { ciKitDiagnose } from "./diagnose.mjs";
import { ciKitPolicy } from "./policy.mjs";
import { prReviewer } from "./pr-reviewer.mjs";
import { shapeIs } from "./shape.mjs";

export { shapeIs };

/** The tools, by the name `--tool` takes. */
export const IMPORTERS = Object.freeze({
  policy: ciKitPolicy,
  diagnose: ciKitDiagnose,
  ark: arkAudit,
  "context-doctor": contextDoctor,
  "pr-reviewer": prReviewer,
});

export const FINDING_LIMITS = Object.freeze({ findings: 1000, id: 200, path: 1000, text: 500, bytes: 1024 * 1024 });

export const SEVERITIES = Object.freeze(["high", "medium", "low", "info", "unknown"]);

const decoder = new TextDecoder("utf-8", { fatal: true });
// Controls, line breaks and the bidirectional and zero-width characters: replaced, so a finding
// stays one line and can't reorder what a reader sees.
const UNSAFE =
  /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2064\u2066-\u2069\ufeff\u{e0000}-\u{e007f}]/gu;

/** `text` cut between code points, never inside a surrogate pair, to at most `max` UTF-16 units. */
function cut(text, max) {
  let kept = "";
  for (const point of text) {
    if (kept.length + point.length > max) break;
    kept += point;
  }
  return kept;
}

/**
 * Untrusted text, redacted, on one line, cut to `max` characters. A secret is hidden where the text
 * as given or the text with its unsafe characters replaced shows one, both found before either is
 * hidden: a match the original holds stays masked, one an unsafe character splits is joined, and
 * hiding one can't take the keyword another needs (#128 review). The cut text is redacted again,
 * since a cut can end a run where a pattern's boundary now matches. So the result is its own
 * bounded text: an importer's finding reads back as well formed.
 */
export function boundedText(value, max = FINDING_LIMITS.text) {
  // A tag character (two UTF-16 units) becomes one zero-width space first: also unsafe, read the
  // same way by every pattern, and one unit, so each unsafe character is one space and the two
  // forms align one for one for redactAligned.
  const given = String(value ?? "").replace(/[\u{e0000}-\u{e007f}]/gu, "\u200b");
  const text = redactAligned(given.replace(UNSAFE, " "), given);
  if (text.length <= max) return text;
  // Redaction can lengthen a short masked value to `***`: cut again, so the result stays bounded.
  return `${cut(redact(cut(text, max - 1)), max - 1)}…`;
}

/** One finding, every field bounded. `raises` only ever adds. */
export function finding({ tool, format, digest, id, severity, path = null, text, review = false, full = false }) {
  return {
    tool,
    format,
    digest,
    id: boundedText(id, FINDING_LIMITS.id),
    severity: SEVERITIES.includes(severity) ? severity : "unknown",
    path: path === null || path === undefined ? null : boundedText(path, FINDING_LIMITS.path),
    text: boundedText(text),
    raises: { review: review === true, verification: full === true ? "full" : "none" },
  };
}

/** The one finding output an importer can't read becomes: it raises review. */
function unknownFinding(tool, format, digest, why) {
  return finding({
    tool,
    format: "unknown",
    digest,
    id: "unknown-output",
    severity: "unknown",
    text: `${format}: ${why}`,
    review: true,
  });
}

/**
 * The findings in `bytes`, a tool's JSON output: `{ format, digest, findings }`. Never throws for
 * anything in the bytes; an unknown `tool` throws, since the caller chose it.
 */
export function importFindings(tool, bytes) {
  const importer = IMPORTERS[tool];
  if (importer === undefined) throw new Error(`no importer for ${tool}`);
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(0);
  const digest = sha256(data);
  const unknown = (why) => ({
    format: "unknown",
    digest,
    findings: [unknownFinding(tool, importer.format, digest, why)],
  });
  if (data.length > FINDING_LIMITS.bytes) return unknown(`the output is larger than ${FINDING_LIMITS.bytes} bytes`);
  let text;
  try {
    text = decoder.decode(data);
  } catch {
    return unknown("the output isn't UTF-8");
  }
  // Duplicate keys and depth are checked as for a contract; a fraction or an exponent isn't refused,
  // since a tool's report can carry one in a property no importer reads (#128 review). Only the
  // offset is reported, as for a contract: the parser's message can quote a key from the file, with
  // an escape redaction can't read (#128 review).
  const problem = strictJsonCheck(text, { integers: false });
  if (problem) {
    return unknown(`the output isn't strict JSON${problem.offset === null ? "" : ` (at offset ${problem.offset})`}`);
  }
  const document = JSON.parse(text);
  let read;
  try {
    read = importer.read(document, (fields) => finding({ tool, format: importer.format, digest, ...fields }));
  } catch {
    read = null;
  }
  if (!Array.isArray(read)) return unknown(`the output isn't ${importer.format}`);
  const findings = read.slice(0, FINDING_LIMITS.findings);
  if (read.length > FINDING_LIMITS.findings) {
    // The marker carries what the findings it stands for raise: one past the limit that asks for
    // full verification still does (#128 review).
    const dropped = read.slice(FINDING_LIMITS.findings);
    findings.push(
      finding({
        tool,
        format: importer.format,
        digest,
        id: "truncated",
        severity: "unknown",
        text: `${dropped.length} more findings than an import keeps`,
        review: true,
        full: dropped.some((item) => item?.raises?.verification === "full"),
      })
    );
  }
  return { format: importer.format, digest, findings };
}

const DIGEST = /^sha256:[0-9a-f]{64}$/;

/** Why `value` isn't a finding as an importer writes one, or null. */
export function findingProblem(value) {
  if (!shapeIs(value, ["tool", "format", "digest", "id", "severity", "path", "text", "raises"])) return "not a finding";
  // A string, before it is a key: an array or an object would be coerced, or throw (#128 review).
  if (typeof value.tool !== "string" || !Object.hasOwn(IMPORTERS, value.tool)) return "an unknown tool";
  if (value.format !== "unknown" && value.format !== IMPORTERS[value.tool].format) return "an unknown format";
  if (typeof value.digest !== "string" || !DIGEST.test(value.digest)) return "no digest";
  for (const [name, max] of [
    ["id", FINDING_LIMITS.id],
    ["text", FINDING_LIMITS.text],
  ]) {
    if (typeof value[name] !== "string" || value[name].length > max || boundedText(value[name], max) !== value[name]) {
      return `an unbounded ${name}`;
    }
  }
  if (
    value.path !== null &&
    (typeof value.path !== "string" || boundedText(value.path, FINDING_LIMITS.path) !== value.path)
  ) {
    return "an unbounded path";
  }
  if (!SEVERITIES.includes(value.severity)) return "an unknown severity";
  if (!shapeIs(value.raises, ["review", "verification"])) return "no raises";
  if (typeof value.raises.review !== "boolean" || !["full", "none"].includes(value.raises.verification)) {
    return "no raises";
  }
  return null;
}

/**
 * What a list of findings raises: `{ count, review, verification, malformed }`. A finding that
 * isn't one an importer writes, or a list that isn't one, can't be read, so it raises review: an
 * asserted field can add scrutiny and never remove it.
 */
export function raisedBy(findings) {
  if (!Array.isArray(findings)) return { count: 0, review: true, verification: "none", malformed: 1 };
  let review = false;
  let full = false;
  let malformed = 0;
  for (const item of findings) {
    if (findingProblem(item) !== null) {
      malformed++;
      review = true;
      continue;
    }
    review ||= item.raises.review;
    full ||= item.raises.verification === "full";
  }
  return { count: findings.length, review, verification: full ? "full" : "none", malformed };
}
