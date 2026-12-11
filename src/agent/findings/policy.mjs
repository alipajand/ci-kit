/**
 * `ci-kit policy check --json`, `ci-kit.policy/v1` (#24). A required check that fails or is
 * unknown raises review; a recommended one that fails is recorded and raises nothing; a check
 * that passes isn't a finding.
 */

import { shapeIs } from "./shape.mjs";

const IDS = [
  "config",
  "pull-request",
  "required-check",
  "no-planned-required",
  "code-owner-review",
  "codeowners",
  "config-source",
  "pinned-actions",
  "fork-secrets",
];

export const ciKitPolicy = Object.freeze({
  format: "ci-kit.policy/v1",
  read(document, finding) {
    if (document?.version !== "ci-kit.policy/v1" || !Array.isArray(document.checks)) return null;
    const findings = [];
    for (const check of document.checks) {
      if (!shapeIs(check, ["id", "level", "status", "detail"])) return null;
      if (!IDS.includes(check.id) || !["required", "recommended"].includes(check.level)) return null;
      if (!["pass", "fail", "unknown"].includes(check.status) || typeof check.detail !== "string") return null;
      if (check.status === "pass") continue;
      const required = check.level === "required";
      findings.push(
        finding({
          id: check.id,
          severity: check.status === "unknown" ? "unknown" : required ? "high" : "low",
          text: `${check.level} check ${check.status === "fail" ? "fails" : "is unknown"}: ${check.detail}`,
          review: required || check.status === "unknown",
        })
      );
    }
    return findings;
  },
});
