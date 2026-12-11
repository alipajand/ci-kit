/**
 * `ci-kit diagnose --json`, `ci-kit.diagnose/v1` (#25). Every diagnosis raises review. One that
 * says the run didn't verify what was planned (an unusable plan, broken wiring, a required job
 * skipped) also raises full verification. A diagnosis that couldn't be made (`error`) is unknown.
 */

import { shapeIs } from "./shape.mjs";

const CLASSES = [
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
      if (!shapeIs(item, ["class", "cause", "job", "result", "detail", "todo"], ["problems", "step"])) return null;
      if (!CLASSES.includes(item.class) || typeof item.cause !== "string" || typeof item.detail !== "string")
        return null;
      if (item.job !== null && typeof item.job !== "string") return null;
      findings.push(
        finding({
          id: `${item.class}/${item.cause}`,
          severity: item.class === "draft" ? "info" : "high",
          text: `${item.job === null ? "the run" : item.job}: ${item.detail}`,
          review: true,
          full: UNVERIFIED.includes(item.class),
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
