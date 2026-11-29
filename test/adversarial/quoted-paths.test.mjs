/**
 * Threat: a file name with non-ASCII characters, a tab or a newline. Plain `git diff --name-only`
 * quotes such a name (`"apps/api/\303\244.ts"`), so the planner sees a path no glob or workspace
 * matches. That mostly failed toward `full`, but a config author couldn't write a glob for it,
 * and it hid which workspace a change was in.
 * Defence: the plan reads names with `git diff -z`, verbatim (#15).
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { changedFilesBetween } from "../../src/github.mjs";
import { CONFIG } from "../helpers.mjs";
import { onDisk } from "../platform.mjs";
import { fixtureRepository, plan } from "./attack.mjs";

describe("adversarial: unusual file names", () => {
  it("a change to apps/api/ä.ts is planned for the api workspace", () => {
    const repo = fixtureRepository();
    const head = repo.commit({ "apps/api/ä.ts": "export {};\n" });
    const files = changedFilesBetween(repo.root, repo.base, head);
    assert.deepEqual(files, ["apps/api/ä.ts"]);
    const planned = plan(CONFIG, files);
    assert.equal(planned.mode, "impact");
    assert.equal(planned.jobs["test-api"], true);
  });

  it("names with a tab, a newline or a leading space reach the planner as they are", () => {
    const repo = fixtureRepository();
    const names = ["apps/web/a\tb.tsx", "apps/web/new\nline.tsx", "apps/web/ lead.tsx"];
    // Windows can't hold a tab or a newline in a file name: there the commit has the others.
    const written = onDisk(names);
    const head = repo.commit(Object.fromEntries(written.map((name) => [name, "x"])));
    assert.deepEqual(changedFilesBetween(repo.root, repo.base, head).sort(), [...written].sort());
    assert.equal(plan(CONFIG, names).jobs["test-web"], true);
  });
});
