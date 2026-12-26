// R15's restricted scope language (src/agent/scope.mjs): the four forms, what it rejects, and
// containment and intersection decided by string comparison, checked against sampled paths.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as fc from "fast-check";
import {
  MAX_ENTRY_LENGTH,
  allows,
  denies,
  entriesIntersect,
  entryWithin,
  inScope,
  isScopePath,
  parseEntry,
  parseScope,
  scopeWithin,
} from "../src/agent/scope.mjs";
import { pathKey } from "../src/agent/taxonomy.mjs";

const entry = (text) => {
  const parsed = parseEntry(text);
  assert.equal(parsed.error, undefined, `${text}: ${parsed.error}`);
  return parsed;
};
const list = (...texts) => texts.map(entry);

describe("agent scope: the four forms", () => {
  it("parses exact, subtree, subtree-suffix and suffix entries", () => {
    assert.deepEqual(parseEntry("docs/a.md"), { form: "exact", text: "docs/a.md", path: "docs/a.md" });
    assert.deepEqual(parseEntry("docs/**"), { form: "subtree", text: "docs/**", dir: "docs" });
    assert.deepEqual(parseEntry("docs/guides/**/*.md"), {
      form: "subtree-suffix",
      text: "docs/guides/**/*.md",
      dir: "docs/guides",
      suffix: ".md",
    });
    assert.deepEqual(parseEntry("**/*.test.mjs"), { form: "suffix", text: "**/*.test.mjs", suffix: ".test.mjs" });
    assert.deepEqual(parseEntry("README"), { form: "exact", text: "README", path: "README" });
  });

  it("rejects every other entry as ambiguous, never interpreting it", () => {
    const rejected = [
      "",
      "x".repeat(MAX_ENTRY_LENGTH + 1),
      "/docs/**",
      "docs//a.md",
      "docs/./a.md",
      "../docs/**",
      "docs/../a.md",
      "docs/",
      "docs/*",
      "docs/*.md",
      "*.md",
      "**",
      "**/*",
      "**/*md",
      "**/*.",
      "**/*.md/x",
      "docs/**/*",
      "docs/**/*.md/**",
      "docs/**/a.md",
      "docs/**/**",
      "a/**/b/**",
      "docs/a?.md",
      "docs/[ab].md",
      "docs/{a,b}.md",
      "docs\\a.md",
      "docs/a\u0000.md",
      "docs/‮a.md",
      "docs/a​.md",
      "docs/café.md", // not NFC: rejected, not normalized
      ".git/**",
      "sub/.GIT/hooks/**",
      "SECURITY.md.",
      "SECURI~1.MD",
      "docs/a:b.md",
      "**/*.md.",
      "**/*.m d ",
    ];
    for (const text of rejected) {
      assert.ok(parseEntry(text).error, JSON.stringify(text));
    }
    for (const value of [undefined, null, 7, ["docs/**"], { dir: "docs" }]) {
      assert.ok(parseEntry(value).error);
    }
  });

  it("parses a list once per entry, sorted, and reports each rejected entry", () => {
    const { entries, problems } = parseScope(["src/**", "docs/**", "src/**", "*.md", "**/*.md"]);
    assert.deepEqual(
      entries.map((e) => e.text),
      ["**/*.md", "docs/**", "src/**"]
    );
    assert.deepEqual(
      problems.map((p) => [p.index, p.entry]),
      [[3, "*.md"]]
    );
    assert.ok(Object.isFrozen(entries) && entries.every(Object.isFrozen));
    assert.equal(parseScope("docs/**").problems.length, 1);
    assert.deepEqual(parseScope(["b/**", "a/**"]).entries, parseScope(["a/**", "b/**"]).entries);
  });
});

describe("agent scope: membership", () => {
  const allow = list("docs/**", "src/**/*.mjs", "**/*.md", "LICENSE");

  it("allows a path an entry holds, as written", () => {
    for (const path of ["docs/a/b.txt", "src/x/y.mjs", "src/y.mjs", "README.md", "a/b/c.md", "LICENSE", "docs/.md"]) {
      assert.ok(allows(allow, path), path);
    }
    for (const path of ["docs", "src/y.js", "README.MD", "Docs/a.txt", "license", "LICENSE/x", "srcx/y.mjs"]) {
      assert.ok(!allows(allow, path), path);
    }
  });

  it("allows nothing it can't place, and nothing from an empty list", () => {
    for (const path of ["", "/docs/a", "docs/../a.md", "docs/a‮.md", ".git/config", "docs/café.md", 7, null]) {
      assert.ok(!allows(allow, path), JSON.stringify(path));
    }
    assert.ok(!allows([], "docs/a.md"));
    assert.ok(!isScopePath("docs/café.md") && isScopePath("docs/café.md"));
  });

  it("denies by folded key, so case and form variants can't slip past a deny", () => {
    const deny = list("docs/evidence/**", "**/*.pem");
    for (const path of [
      "docs/evidence/a.json",
      "docs/EVIDENCE/a.json",
      "DOCS/Evidence/x",
      "keys/a.PEM",
      "a/ſecret.pem",
    ]) {
      assert.ok(denies(deny, path), path);
    }
    assert.ok(!denies(deny, "docs/evidences/a.json"));
    // A path the language can't place is denied by every list, an empty one too.
    // A decomposed accent isn't NFC, so the language can't place it either (CodeRabbit).
    for (const path of ["", "docs/../x", ".git/config", "a\u0000b", 7, "docs/cafe\u0301.md"]) {
      assert.ok(denies([], path), JSON.stringify(path));
    }
  });

  it("folds the Greek final sigma by one key, so a deny suffix can't miss it (CodeRabbit)", () => {
    for (const suffix of ["Σ", "σ", "ς"]) {
      const deny = list(`**/*.${suffix}`);
      for (const path of ["docs/a.Σ", "docs/a.σ", "docs/a.ς"]) {
        assert.ok(denies(deny, path), `${suffix} ${path}`);
        assert.ok(!inScope({ allow: list("docs/**"), deny }, path), `${suffix} ${path}`);
        assert.equal(scopeWithin(list(path), { allow: list("docs/**"), deny }).within, false, `${suffix} ${path}`);
      }
    }
    assert.equal(pathKey("a.Σ"), pathKey("a.σ"));
    assert.equal(pathKey("aΣ"), pathKey("aσ"));
  });

  it("puts deny before allow, and grants nothing from an empty allow list", () => {
    const scope = { allow: list("docs/**"), deny: list("docs/evidence/**") };
    assert.ok(inScope(scope, "docs/a.md"));
    assert.ok(!inScope(scope, "docs/evidence/a.md"));
    assert.ok(!inScope(scope, "docs/Evidence/a.md"));
    assert.ok(!inScope({ allow: [], deny: [] }, "docs/a.md"));
    assert.ok(!inScope({ allow: list("docs/**"), deny: list("docs/**") }, "docs/a.md"));
  });
});

describe("agent scope: containment and intersection", () => {
  it("decides containment of one entry in another by prefix and suffix", () => {
    const within = [
      ["docs/a.md", "docs/a.md"],
      ["docs/a.md", "docs/**"],
      ["docs/a.md", "docs/**/*.md"],
      ["docs/a.md", "**/*.md"],
      ["docs/a/**", "docs/**"],
      ["docs/**", "docs/**"],
      ["docs/a/**/*.md", "docs/**"],
      ["docs/a/**/*.md", "docs/**/*.md"],
      ["docs/**/*.test.md", "docs/**/*.md"],
      ["docs/**/*.md", "**/*.md"],
      ["**/*.test.md", "**/*.md"],
    ];
    const outside = [
      ["docs/a.md", "docs/b.md"],
      ["docs/a.md", "doc/**"],
      ["docs/a.md", "Docs/**"],
      ["docs/**", "docs/a/**"],
      ["docs/**", "docs/**/*.md"],
      ["docs/**", "**/*.md"],
      ["docs/**", "docs/a.md"],
      ["docs/**/*.md", "docs/a/**"],
      ["docs/**/*.md", "docs/**/*.test.md"],
      ["**/*.md", "docs/**"],
      ["**/*.md", "**/*.test.md"],
      ["docsx/**", "docs/**"],
    ];
    for (const [a, b] of within) assert.ok(entryWithin(entry(a), entry(b)), `${a} within ${b}`);
    for (const [a, b] of outside) assert.ok(!entryWithin(entry(a), entry(b)), `${a} not within ${b}`);
  });

  it("decides intersection by folded key", () => {
    const meet = [
      ["docs/**", "docs/a/**"],
      ["docs/a/**", "docs/**"],
      ["docs/**", "**/*.md"],
      ["docs/**", "docs/**/*.md"],
      ["docs/a/**", "docs/**/*.md"],
      ["docs/**/*.md", "**/*.test.md"],
      ["docs/a/**/*.md", "docs/**/*.md"],
      ["**/*.md", "**/*.test.md"],
      ["docs/a.md", "**/*.MD"],
      ["DOCS/**", "docs/a.md"],
    ];
    const apart = [
      ["docs/**", "src/**"],
      ["docs/**", "docsx/**"],
      ["docs/**/*.md", "src/**/*.md"],
      ["docs/**/*.md", "**/*.txt"],
      ["docs/**/*.md", "docs/**/*.txt"],
      ["**/*.md", "**/*.txt"],
      ["docs/a.md", "docs/b.md"],
      ["docs/a.md", "src/**"],
    ];
    for (const [a, b] of meet) assert.ok(entriesIntersect(entry(a), entry(b)), `${a} meets ${b}`);
    for (const [a, b] of apart) assert.ok(!entriesIntersect(entry(a), entry(b)), `${a} apart from ${b}`);
  });

  it("holds a scope within a grant only when every entry is allowed and none meets a deny", () => {
    const grant = { allow: list("docs/**", "**/*.md"), deny: list("docs/evidence/**") };
    assert.deepEqual(scopeWithin(list("docs/guides/**", "README.md"), grant), { within: true, outside: [] });
    assert.deepEqual(scopeWithin(list("docs/**", "src/**", "README.md"), grant), {
      within: false,
      outside: ["docs/**", "src/**"],
    });
    assert.deepEqual(scopeWithin(list("docs/Evidence/a.json"), grant).within, false);
    // An empty scope is never within: an empty request is decided as empty-scope, never allowed.
    assert.deepEqual(scopeWithin([], grant), { within: false, outside: [] });
  });
});

// Sampled checks of the decision procedures against the meaning of each form.
describe("agent scope: decisions agree with sampled paths (property)", () => {
  const segment = fc.constantFrom("a", "b", "docs", "src", "x.md", "y.test.md", "z.txt");
  const dir = fc
    .array(fc.constantFrom("a", "b", "docs", "src"), { minLength: 1, maxLength: 3 })
    .map((s) => s.join("/"));
  const suffix = fc.constantFrom(".md", ".test.md", ".txt", ".mjs");
  const anEntry = fc.oneof(
    fc.array(segment, { minLength: 1, maxLength: 4 }).map((s) => s.join("/")),
    dir.map((d) => `${d}/**`),
    fc.tuple(dir, suffix).map(([d, s]) => `${d}/**/*${s}`),
    suffix.map((s) => `**/*${s}`)
  );
  const aPath = fc.array(segment, { minLength: 1, maxLength: 5 }).map((s) => s.join("/"));

  /** Paths the entry holds that no other entry in a small sample is built to hold. */
  const witnesses = (e) => {
    const fresh = "q7";
    if (e.form === "exact") return [e.path];
    if (e.form === "subtree") return [`${e.dir}/${fresh}`, `${e.dir}/${fresh}/${fresh}.md`, `${e.dir}/a/${fresh}.txt`];
    if (e.form === "subtree-suffix") return [`${e.dir}/${fresh}${e.suffix}`, `${e.dir}/a/${fresh}${e.suffix}`];
    return [`${fresh}${e.suffix}`, `a/${fresh}${e.suffix}`];
  };
  const holds = (e, path) => allows([e], path);

  it("containment is sound and complete", async () => {
    await fc.assert(
      fc.property(anEntry, anEntry, fc.array(aPath, { maxLength: 20 }), (a, b, paths) => {
        const x = entry(a);
        const y = entry(b);
        const sample = [...paths, ...witnesses(x)];
        if (entryWithin(x, y)) {
          for (const path of sample) if (holds(x, path)) assert.ok(holds(y, path), `${path}: ${a} within ${b}`);
        } else {
          assert.ok(
            witnesses(x).some((path) => holds(x, path) && !holds(y, path)),
            `${a} not within ${b} needs a witness`
          );
        }
      }),
      { numRuns: 2000 }
    );
  });

  it("intersection is sound and complete", async () => {
    await fc.assert(
      fc.property(anEntry, anEntry, fc.array(aPath, { maxLength: 20 }), (a, b, paths) => {
        const x = entry(a);
        const y = entry(b);
        const inBoth = (path) => denies([x], path) && denies([y], path);
        const sample = [...paths, ...witnesses(x), ...witnesses(y)];
        if (!entriesIntersect(x, y)) {
          for (const path of sample) assert.ok(!inBoth(path), `${path} is in ${a} and ${b}`);
        } else {
          // A shared path: the deeper of the two shapes, built from both.
          const candidates = [...witnesses(x), ...witnesses(y)];
          if (x.dir && y.dir) {
            const deeper = x.dir.length >= y.dir.length ? x.dir : y.dir;
            const tail =
              x.suffix && y.suffix
                ? x.suffix.length >= y.suffix.length
                  ? x.suffix
                  : y.suffix
                : (x.suffix ?? y.suffix ?? "");
            candidates.push(`${deeper}/q7${tail}`);
          }
          if (x.suffix && y.suffix) {
            const longer = x.suffix.length >= y.suffix.length ? x.suffix : y.suffix;
            candidates.push(`${x.dir ?? y.dir ?? "a"}/q7${longer}`, `q7${longer}`);
          }
          if (x.dir && y.form === "suffix") candidates.push(`${x.dir}/q7${y.suffix}`);
          if (y.dir && x.form === "suffix") candidates.push(`${y.dir}/q7${x.suffix}`);
          assert.ok(candidates.some(inBoth), `${a} meets ${b} needs a shared path`);
        }
      }),
      { numRuns: 2000 }
    );
  });

  it("a deny holds a path and its case variants alike", async () => {
    await fc.assert(
      fc.property(anEntry, aPath, (a, path) => {
        const deny = [entry(a)];
        for (const variant of [path.toUpperCase(), path.toLowerCase()]) {
          assert.equal(denies(deny, variant), denies(deny, path), variant);
        }
        assert.equal(denies(deny, path), denies(deny, pathKey(path)));
      }),
      { numRuns: 1000 }
    );
  });
});
