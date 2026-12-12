/**
 * `ci-kit policy check --json`, `ci-kit.policy/v1` (#24). A required check that fails or is
 * unknown raises review; a recommended one that fails is recorded and raises nothing; a check
 * that passes isn't a finding.
 */

import { isObject } from "./shape.mjs";

// `ci-kit.policy/v1` is additive: a newer 1.x report can carry a check id or a property this
// version of ci-kit doesn't know (the schema's description). A known id or not, a check that
// fails or is unknown is a finding, and every property beyond the four read here is ignored.
const ID = /^[a-z][a-z0-9-]{0,63}$/;

export const ciKitPolicy = Object.freeze({
  format: "ci-kit.policy/v1",
  read(document, finding) {
    if (document?.version !== "ci-kit.policy/v1" || !Array.isArray(document.checks)) return null;
    const findings = [];
    for (const check of document.checks) {
      if (!isObject(check) || typeof check.id !== "string" || !ID.test(check.id)) return null;
      if (!["required", "recommended"].includes(check.level)) return null;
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
