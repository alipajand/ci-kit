import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { checkout } from "../scripts/graph-trial.mjs";

describe("graph trial: the planner's checkout (#26)", () => {
  const root = mkdtempSync(join(tmpdir(), "ci-kit-trial-test-"));
  const made = [];
  after(() => {
    rmSync(root, { recursive: true, force: true });
    for (const dir of made) {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();

  it("writes the head as a checkout does: export-ignore and export-subst don't apply", () => {
    git("init", "-q");
    const files = {
      // An export attribute would drop the manifest the adapters read, and rewrite another.
      ".gitattributes": "web/package.json export-ignore\nweb/VERSION export-subst\n",
      "web/package.json": '{ "name": "web" }\n',
      "web/VERSION": "$Format:%H$\n",
    };
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(root, dirname(path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    git("add", ".");
    git("-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "commit", "-qm", "head");
    const sha = git("rev-parse", "HEAD");
    const dir = checkout(root, sha);
    made.push(dir);
    assert.equal(readFileSync(join(dir, "web/package.json"), "utf8"), files["web/package.json"]);
    assert.equal(readFileSync(join(dir, "web/VERSION"), "utf8"), files["web/VERSION"]);
    assert.ok(existsSync(join(dir, ".gitattributes")));
    assert.throws(() => checkout(root, "main"), /full commit SHA/);
  });
});
