/**
 * `ci-kit diagnose --json`, `ci-kit.diagnose/v1` (#25). Every diagnosis raises review. One that
 * says the run didn't verify what was planned (an unusable plan, broken wiring, a required job
 * skipped) also raises full verification. A diagnosis that couldn't be made (`error`) is unknown.
 */

import { isObject } from "./shape.mjs";

// `ci-kit.diagnose/v1` is additive: a newer 1.x document can carry a class, a cause or a property
// this version doesn't know. An unknown class raises review and full verification, since what it
// says about the run can't be read; properties beyond those read here are ignored.
const KNOWN = [
  "unusable-plan",
  "wiring",
  "failure",
  "cancellation",
  "timeout",
  "required-skipped",
  "conflict",
  "draft",
];
const UNVERIFIED = ["unusable-plan", "wiring", "required-skipped"];
const NAME = /^[a-z][a-z0-9-]{0,63}$/;

export const ciKitDiagnose = Object.freeze({
  format: "ci-kit.diagnose/v1",
  read(document, finding) {
    if (document?.version !== "ci-kit.diagnose/v1" || typeof document.ok !== "boolean") return null;
    if (document.error !== undefined && document.error !== null) {
      return [finding({ id: "error", severity: "unknown", text: `diagnose failed: ${document.error}`, review: true })];
    }
    const diagnoses = document.diagnoses ?? [];
    if (!Array.isArray(diagnoses)) return null;
    const findings = [];
    for (const item of diagnoses) {
      if (!isObject(item) || typeof item.class !== "string" || !NAME.test(item.class)) return null;
      if (typeof item.cause !== "string" || !NAME.test(item.cause) || typeof item.detail !== "string") return null;
      if (item.job !== null && typeof item.job !== "string") return null;
      const known = KNOWN.includes(item.class);
      findings.push(
        finding({
          id: `${item.class}/${item.cause}`,
          severity: !known ? "unknown" : item.class === "draft" ? "info" : "high",
          text: `${item.job === null ? "the run" : item.job}: ${item.detail}`,
          review: true,
          full: !known || UNVERIFIED.includes(item.class),
        })
      );
    }
    if (document.ok === false && findings.length === 0) {
      findings.push(
        finding({
          id: "not-ok",
          severity: "unknown",
          text: "diagnose reported a failure it didn't diagnose",
          review: true,
        })
      );
    }
    return findings;
  },
});
