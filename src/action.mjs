/** Shared entry for the JavaScript actions: runs one command with the action's inputs. */

import { resolve } from "node:path";
import { runLint, runMergeConflict, runPlan, runPolicyStep, runResult, runVerify } from "./commands.mjs";
import { DEFAULT_CONFIG_PATH } from "./config.mjs";
import { DEFAULT_CONFIG_SOURCE } from "./config-source.mjs";
import { errorText, escapeData, eventPayload, input, presentInput } from "./github.mjs";

export function runAction(command) {
  const root = resolve(process.env.GITHUB_WORKSPACE || process.cwd());
  const configPath = input("config", DEFAULT_CONFIG_PATH);
  const token = input("token", process.env.GITHUB_TOKEN ?? "");
  const configSource = input("config-source", DEFAULT_CONFIG_SOURCE);
  const run = async () => {
    switch (command) {
      case "plan":
        // The actions read the head's graph from its commit, never the working tree (#106, P1).
        return runPlan({ root, configPath, configSource, token, payload: eventPayload(), headSource: "commit" });
      case "result":
        return runResult({
          root,
          configPath,
          configSource,
          token,
          needsJson: input("needs"),
          sha: input("sha"),
          planEvidence: input("plan-evidence", "off"),
          planAuthenticity: input("plan-authenticity", "off"),
          bootstrap: input("bootstrap", "allow"),
          runEvidence: input("run-evidence", "off"),
          runEvidencePath: input("run-evidence-path", ""),
          payload: eventPayload(),
          headSource: "commit",
        });
      case "merge-conflict":
        return runMergeConflict({ token, fail: input("fail", "true") === "true", payload: eventPayload() });
      case "lint":
        return runLint({ root, configPath });
      case "verify":
        return runVerify({
          configPath,
          token,
          payload: eventPayload(),
          checkName: input("check-name", "ci-kit verify"),
          appId: input("app-id", ""),
          approve: input("approve-policy", ""),
          headSha: input("head-sha", ""),
        });
      case "policy":
        return runPolicyStep({
          token,
          repository: input("repository"),
          branch: input("branch"),
          configPath,
          check: input("check"),
          policyPath: input("policy"),
          policyRepository: input("policy-repository"),
          policyRef: input("policy-ref"),
          // An empty value from the workflow is refused, never read as the default (full).
          details: presentInput("details", "full"),
          payload: eventPayload(),
        });
      default:
        throw new Error(`unknown command ${command}`);
    }
  };
  run().then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      process.stdout.write(
        `::error::${escapeData(errorText(error instanceof Error ? error.message : String(error)))}\n`
      );
      process.exitCode = 1;
    }
  );
}
