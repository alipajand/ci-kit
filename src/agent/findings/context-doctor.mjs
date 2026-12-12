/**
 * agent-context-doctor v1.0.0's JSON report (`AuditResult`, src/types.ts at 0855961). Its output
 * carries no version, so the shape is the version. An issue of high or medium severity raises
 * review, whether or not a baseline already recorded it; a low one is recorded.
 */

import { shapeIs } from "./shape.mjs";

const SEVERITY = ["high", "medium", "low"];
const ISSUE_OPTIONAL = ["line", "endLine", "evidence", "files", "fingerprint", "inBaseline"];

export const contextDoctor = Object.freeze({
  format: "agent-context-doctor/1.0.0",
  read(document, finding) {
    if (!shapeIs(document, ["repoPath", "files", "summary", "score", "issues"], ["baseline"])) return null;
    if (!Array.isArray(document.files) || !Array.isArray(document.issues)) return null;
    const findings = [];
    for (const issue of document.issues) {
      if (!shapeIs(issue, ["id", "severity", "category", "file", "message", "recommendation"], ISSUE_OPTIONAL))
        return null;
      if (!SEVERITY.includes(issue.severity)) return null;
      if (![issue.id, issue.file, issue.message].every((value) => typeof value === "string")) return null;
      findings.push(
        finding({
          id: issue.id,
          severity: issue.severity,
          path: issue.file,
          text: issue.message,
          review: issue.severity !== "low",
        })
      );
    }
    return findings;
  },
});
