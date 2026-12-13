// The 1.x deprecation notice for a config without `version` (#44): the plan step and `ci-kit
// validate` say that 2.0 will require the key, and nothing else changes.

import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { LEGACY_CONFIG_NOTICE, isLegacyConfig, normalizeConfig } from "../src/config.mjs";
import { pr, pullRequestCheckout, run } from "./cli.mjs";
import { cli } from "./cli-helpers.mjs";

const PR_ENV = { GITHUB_EVENT_NAME: "pull_request" };
const CONFIG_PATH = ".github/ci-kit.json";

/** A pull request checkout whose config is the fixture's, with or without `"version": 1`. */
function checkout({ versioned }) {
  const { root, base, head } = pullRequestCheckout({ "apps/web/b.tsx": "export const b = 2;\n" });
  if (versioned) {
    const raw = JSON.parse(readFileSync(join(root, CONFIG_PATH), "utf8"));
    writeFileSync(join(root, CONFIG_PATH), JSON.stringify({ version: 1, ...raw }, null, 2));
  }
  return { root, base, head };
}

describe("the 1.x notice for a config without version (#44)", () => {
  it("marks a legacy config without changing what any output sees", () => {
    const raw = { jobs: { test: { paths: ["**"] } } };
    const legacy = normalizeConfig(raw);
    const versioned = normalizeConfig({ version: 1, ...raw });
    assert.equal(isLegacyConfig(legacy), true);
    assert.equal(isLegacyConfig(versioned), false);
    assert.equal(isLegacyConfig(undefined), false);
    // Not enumerable: the keys, and so every JSON output and digest, are a versioned config's.
    assert.deepEqual(Object.keys(legacy).sort(), Object.keys(versioned).sort());
    assert.equal(JSON.stringify(legacy).includes("legacy"), false);
  });

  it("the plan step logs a notice for a legacy config, and the plan is the same as a versioned one's", () => {
    const legacy = checkout({ versioned: false });
    const planned = run("plan", legacy.root, { payload: pr(legacy.base, legacy.head), env: PR_ENV });
    assert.equal(planned.status, 0, planned.stderr);
    const notices = planned.stdout.split("\n").filter((line) => line.startsWith("::notice::This ci-kit config has no"));
    assert.equal(notices.length, 1, planned.stdout);
    assert.match(
      notices[0],
      /ci-kit 2\.0 is planned to require it \(#44\): add "version": 1 once ci-kit validate shows no warnings/
    );

    const versioned = checkout({ versioned: true });
    const plain = run("plan", versioned.root, { payload: pr(versioned.base, versioned.head), env: PR_ENV });
    assert.equal(plain.status, 0, plain.stderr);
    assert.doesNotMatch(plain.stdout, /has no "version" key/);
    assert.deepEqual(plain.outputs.jobs, planned.outputs.jobs);
    assert.equal(plain.outputs.mode, planned.outputs.mode);
  });

  it("with config-source base, it says the base's copy is read, even when the change adds version (review)", () => {
    const raw = JSON.parse(readFileSync(join(checkout({ versioned: false }).root, CONFIG_PATH), "utf8"));
    const added = JSON.stringify({ version: 1, ...raw }, null, 2);
    const { root, base, head } = pullRequestCheckout({ [CONFIG_PATH]: added });
    const args = ["--config-source", "base"];
    const planned = run("plan", root, { payload: pr(base, head), env: PR_ENV, args });
    assert.equal(planned.status, 0, planned.stderr);
    const notices = planned.stdout.split("\n").filter((line) => line.startsWith("::notice::This ci-kit config has no"));
    assert.equal(notices.length, 1, planned.stdout);
    assert.ok(
      notices[0].endsWith(
        ` The plan reads the base's copy of ${CONFIG_PATH}, so "version" added by this change applies once it's merged.`
      ),
      notices[0]
    );
    // Read from the workspace, the notice has no such sentence.
    const legacy = checkout({ versioned: false });
    const workspace = run("plan", legacy.root, { payload: pr(legacy.base, legacy.head), env: PR_ENV });
    assert.doesNotMatch(workspace.stdout, /the base's copy of/);
  });

  it("validate says it in its text output only; its JSON document is unchanged", () => {
    const { root } = checkout({ versioned: false });
    const text = cli(["validate", "--root", root]);
    assert.equal(text.status, 0, text.stderr);
    assert.ok(text.stdout.includes(`validate: ${LEGACY_CONFIG_NOTICE}`), text.stdout);
    const json = JSON.parse(cli(["validate", "--root", root, "--json"]).stdout);
    assert.equal(JSON.stringify(json).includes("2.0"), false);
    const versioned = checkout({ versioned: true });
    assert.doesNotMatch(cli(["validate", "--root", versioned.root]).stdout, /has no "version" key/);
  });
});
