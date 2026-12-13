/**
 * `ark audit --json`, agent-readiness-kit v1.0.0 (`AuditJson`, src/types.ts at a993d17). Its
 * output carries no version, so the shape is the version: exactly v1.0.0's keys. A category
 * finding that fails raises review; one that warns is recorded; one that passes isn't a finding.
 */

import { shapeIs } from "./shape.mjs";

const STATUS = ["pass", "warn", "fail"];

export const arkAudit = Object.freeze({
  format: "agent-readiness-kit/1.0.0",
  read(document, finding) {
    if (!shapeIs(document, ["repoPath", "score", "categories", "missing", "recommendations"])) return null;
    if (!Array.isArray(document.categories) || typeof document.score !== "number") return null;
    const findings = [];
    for (const category of document.categories) {
      if (!shapeIs(category, ["id", "label", "score", "maxScore", "findings"])) return null;
      if (typeof category.id !== "string" || !Array.isArray(category.findings)) return null;
      for (const item of category.findings) {
        if (!shapeIs(item, ["status", "message"], ["files"]) || !STATUS.includes(item.status)) return null;
        if (typeof item.message !== "string") return null;
        if (
          item.files !== undefined &&
          !(Array.isArray(item.files) && item.files.every((f) => typeof f === "string"))
        ) {
          return null;
        }
        if (item.status === "pass") continue;
        findings.push(
          finding({
            id: category.id,
            severity: item.status === "fail" ? "medium" : "low",
            path: item.files?.length === 1 ? item.files[0] : null,
            text: item.message,
            review: item.status === "fail",
          })
        );
      }
    }
    return findings;
  },
});
