/**
 * `agent-pr-reviewer-lite --format json`, v1.0.0 (`JsonReport`, src/types.ts at 71965e4, the
 * version the template pins). Its output carries no version, so the shape is the version. Every
 * finding names a file a person should review, so each raises review. Its `owners` are
 * untrusted: the code owners to ask come from the base's CODEOWNERS (`review.required`), never
 * from an imported finding.
 */

import { shapeIs } from "./shape.mjs";

const RISK = ["low", "medium", "high"];

export const prReviewer = Object.freeze({
  format: "agent-pr-reviewer-lite/1.0.0",
  read(document, finding) {
    if (!shapeIs(document, ["risk", "findingCount", "findings", "requiredHumanReview", "ci"])) return null;
    if (!RISK.includes(document.risk) || !Array.isArray(document.findings)) return null;
    if (document.findingCount !== document.findings.length) return null;
    const findings = [];
    for (const item of document.findings) {
      if (!shapeIs(item, ["id", "label", "severity", "file", "reason"], ["requiredReview", "owners"])) return null;
      if (!RISK.includes(item.severity)) return null;
      if (![item.id, item.label, item.file, item.reason].every((value) => typeof value === "string")) return null;
      findings.push(
        finding({
          id: item.id,
          severity: item.severity,
          path: item.file,
          text: `${item.label}: ${item.reason}`,
          review: true,
        })
      );
    }
    // The report as a whole: a risk or a required review with no finding behind it still asks a
    // person to look.
    const labels = document.requiredHumanReview;
    if (!Array.isArray(labels) || !labels.every((label) => typeof label === "string")) return null;
    if (findings.length === 0 && (document.risk !== "low" || labels.length > 0)) {
      findings.push(
        finding({
          id: "report",
          severity: document.risk,
          text: `the report asks for a person's review (risk ${document.risk}${labels.length ? `: ${labels.join(", ")}` : ""})`,
          review: true,
        })
      );
    }
    return findings;
  },
});
