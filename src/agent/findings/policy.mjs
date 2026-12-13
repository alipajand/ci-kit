/**
 * `ci-kit policy check --json`, `ci-kit.policy/v1` (#24). A required check that fails or is
 * unknown raises review; a recommended one that fails is recorded and raises nothing; a check
 * that passes isn't a finding. A report that couldn't run (`error`), or isn't ok with no check to
 * say why, is unknown and raises review.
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
    // A report whose check couldn't run (`error`, its checks empty) is unknown, as diagnose's is:
    // it raises review, never reads as a clean report (#128 review).
    if (document.error !== undefined && document.error !== null) {
      return [
        finding({ id: "error", severity: "unknown", text: `policy check failed: ${document.error}`, review: true }),
      ];
    }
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
    // A report that isn't ok but names no failing or unknown check still raises review.
    if (document.ok === false && findings.length === 0) {
      findings.push(
        finding({
          id: "not-ok",
          severity: "unknown",
          text: "policy check reported a failure no check names",
          review: true,
        })
      );
    }
    return findings;
  },
});
