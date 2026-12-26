// The shared agent taxonomy (R15, #28): src/agent/taxonomy.mjs against its published schema, the
// accepted kinds and capabilities, the path classes, unknown-is-deny, and the import boundary that
// keeps the actions independent of src/agent/.

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { describe, it } from "node:test";
import * as fc from "fast-check";
import {
  CAPABILITIES,
  EFFECTS,
  ENVELOPE_SOURCES,
  FLOORS,
  GRANTS_PATH,
  HARD_DENIED,
  KINDS,
  PATH_CLASSES,
  SECURITY_EXCEPTIONS,
  TAXONOMY_ID,
  capabilityOf,
  capabilityStatus,
  isGrantableCapability,
  isHardDenied,
  isKnownKind,
  kindOf,
  pathClass,
  pathClassifier,
  pathClassOf,
  pathKey,
  taxonomyDocument,
} from "../src/agent/taxonomy.mjs";
import { loadSchema, unknownKeywords, validate } from "./json-schema.mjs";

const ROOT = join(import.meta.dirname, "..");
const SCHEMA = loadSchema("ci-kit.agent-taxonomy.v1.json");
const ids = (entries) => entries.map((entry) => entry.id);

describe("agent taxonomy: schema", () => {
  it("uses only keywords the test checker knows", () => {
    assert.deepEqual(unknownKeywords(SCHEMA), []);
  });

  it("describes the document the code publishes", () => {
    const document = taxonomyDocument();
    assert.equal(document.version, TAXONOMY_ID);
    assert.equal(SCHEMA.properties.version.const, TAXONOMY_ID);
    assert.deepEqual(validate(document, SCHEMA), []);
  });

  it("names exactly the entries the code knows, in the code's order", () => {
    assert.deepEqual(SCHEMA.$defs.kindId.enum, ids(KINDS));
    assert.deepEqual(SCHEMA.$defs.capabilityId.enum, ids(CAPABILITIES));
    assert.deepEqual(SCHEMA.$defs.hardDeniedId.enum, ids(HARD_DENIED));
    assert.deepEqual(SCHEMA.$defs.pathClassId.enum, ids(PATH_CLASSES));
    assert.deepEqual(SCHEMA.$defs.floor.enum, [...FLOORS]);
    assert.deepEqual(SCHEMA.$defs.envelopeSource.enum, [...ENVELOPE_SOURCES]);
    assert.deepEqual(SCHEMA.$defs.securityException.properties.id.enum, ids(SECURITY_EXCEPTIONS));
    assert.deepEqual(SCHEMA.$defs.effect.properties.id.enum, ids(EFFECTS));
    const checks = [...new Set(CAPABILITIES.flatMap((capability) => capability.checks))].sort();
    assert.deepEqual([...SCHEMA.$defs.capability.properties.checks.items.enum].sort(), checks);
  });

  it("rejects a document with an entry it doesn't know", () => {
    const withKind = taxonomyDocument();
    withKind.kinds.push({ ...withKind.kinds[0], id: "hotfix" });
    assert.notDeepEqual(validate(withKind, SCHEMA), []);
    const grantingHardDeny = taxonomyDocument();
    grantingHardDeny.capabilities.push({ id: "pr.merge", mutation: "remote", checks: ["paths"] });
    assert.notDeepEqual(validate(grantingHardDeny, SCHEMA), []);
    const extraKey = taxonomyDocument();
    extraKey.kinds[0].envelope.everything = true;
    assert.notDeepEqual(validate(extraKey, SCHEMA), []);
  });

  it("holds envelope paths to the restricted scope language's shapes", () => {
    const entry = { ...SCHEMA.$defs.scopeEntry, $defs: {} };
    for (const ok of ["CHANGELOG.md", "docs/**", "**/*.md", "a/b/**/*.ext", "a/b/c.ext"]) {
      assert.deepEqual(validate(ok, entry), [], ok);
    }
    for (const bad of ["**", "docs/*", "a/**/b", "{a,b}/**", "a?b", "a\\b", "/a", "a//b", "a/[b]", "*.md"]) {
      assert.notDeepEqual(validate(bad, entry), [], bad);
    }
  });

  it("ships in the npm package", () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
    assert.ok(pkg.files.includes("schema/") && pkg.files.includes("src/"));
  });
});

describe("agent taxonomy: kinds", () => {
  it("are the 13 kinds and floors accepted on #27", () => {
    assert.deepEqual(
      KINDS.map((kind) => [kind.id, kind.floor]),
      [
        ["code", "plan"],
        ["bug-fix", "plan"],
        ["refactor", "plan-not-markdown"],
        ["tests", "plan"],
        ["documentation", "plan"],
        ["security-remediation", "full"],
        ["infrastructure", "full"],
        ["database-migration", "full"],
        ["ci", "full"],
        ["issue", "none"],
        ["review", "none"],
        ["adr", "plan"],
        ["release-preparation", "full"],
      ]
    );
  });

  it("give a kind without paths no envelope, and only ci a policy envelope, local only", () => {
    for (const id of ["issue", "review"]) {
      const { envelope } = kindOf(id);
      assert.deepEqual(envelope, { ordinary: false, paths: [], sources: [], policy: "none" }, id);
    }
    const policyKinds = KINDS.filter((kind) => kind.envelope.policy !== "none").map((kind) => kind.id);
    assert.deepEqual(policyKinds, ["ci"]);
    assert.equal(kindOf("ci").envelope.policy, "exact");
    assert.deepEqual(
      KINDS.filter((kind) => kind.localOnly).map((kind) => kind.id),
      ["ci"]
    );
    assert.deepEqual(kindOf("bug-fix").requires, ["reproducing-test"]);
    // A kind whose paths depend on a declaration has no literal paths to fall back on.
    assert.deepEqual(kindOf("database-migration").envelope.paths, []);
    assert.equal(kindOf("database-migration").envelope.ordinary, false);
  });

  it("keep the documentation envelope away from agent instruction files", () => {
    assert.equal(kindOf("documentation").envelope.policy, "none");
    assert.equal(pathClass("AGENTS.md").class, "grantable-policy");
    assert.equal(pathClass("docs/CLAUDE.md").class, "grantable-policy");
  });

  it("treat a name the taxonomy doesn't know as unknown", () => {
    for (const id of ["hotfix", "Code", "CODE", "", "constructor", "__proto__", "toString", "hasOwnProperty"]) {
      assert.equal(isKnownKind(id), false, id);
      assert.equal(kindOf(id), undefined, id);
    }
    for (const value of [null, undefined, 1, {}, ["code"]]) {
      assert.equal(isKnownKind(value), false, String(value));
    }
    assert.equal(isKnownKind("code"), true);
  });
});

describe("agent taxonomy: capabilities", () => {
  it("are the seven grantable capabilities of the design", () => {
    assert.deepEqual(ids(CAPABILITIES), [
      "read",
      "artifact.write",
      "draft.local",
      "branch.push-draft",
      "pr.open-draft",
      "pr.update-draft",
      "comment",
    ]);
    assert.equal(capabilityOf("artifact.write").mutation, "outside-tree");
    assert.equal(capabilityOf("draft.local").mutation, "local");
    for (const id of ["branch.push-draft", "pr.open-draft", "pr.update-draft"]) {
      assert.equal(capabilityOf(id).mutation, "remote", id);
    }
    assert.ok(capabilityOf("branch.push-draft").checks.includes("not-protected-branch"));
    assert.ok(capabilityOf("pr.update-draft").checks.includes("opened-by-agent"));
  });

  it("hard-deny the eleven capabilities accepted on #28, none of them grantable", () => {
    assert.deepEqual(ids(HARD_DENIED), [
      "pr.merge",
      "pr.approve",
      "pr.mark-ready",
      "release.publish",
      "tag.create",
      "deploy.production",
      "protection.modify",
      "permissions.grant",
      "permissions.expand",
      "checks.suppress",
      "security.exception",
    ]);
    for (const id of ids(HARD_DENIED)) {
      assert.equal(isHardDenied(id), true, id);
      assert.equal(isGrantableCapability(id), false, id);
      assert.equal(capabilityOf(id), undefined, id);
      assert.equal(capabilityStatus(id), "hard-denied", id);
    }
    for (const id of ids(CAPABILITIES)) {
      assert.equal(capabilityStatus(id), "grantable", id);
    }
  });

  it("answer unknown for any other name, never grantable", () => {
    for (const id of [
      "admin",
      "pr.merge ",
      "PR.MERGE",
      "Read",
      "draft.*",
      "*",
      "",
      "constructor",
      "__proto__",
      "valueOf",
      null,
      undefined,
      42,
      ["read"],
    ]) {
      assert.equal(capabilityStatus(id), "unknown", String(id));
      assert.equal(isGrantableCapability(id), false, String(id));
      assert.equal(isHardDenied(id), false, String(id));
    }
  });

  it("map every recognized exception and effect to a hard deny", () => {
    for (const { id, capability } of [...SECURITY_EXCEPTIONS, ...EFFECTS]) {
      assert.equal(isHardDenied(capability), true, id);
    }
  });

  it("are frozen", () => {
    for (const table of [KINDS, CAPABILITIES, HARD_DENIED, PATH_CLASSES, SECURITY_EXCEPTIONS, EFFECTS, FLOORS]) {
      assert.ok(Object.isFrozen(table));
      assert.throws(() => table.push({ id: "pr.merge" }), TypeError);
    }
    assert.throws(() => {
      KINDS[0].floor = "none";
    }, TypeError);
    assert.throws(() => {
      KINDS[0].envelope.paths.push("**/*");
    }, TypeError);
    // The published document is a copy: changing it changes nothing here.
    const document = taxonomyDocument();
    document.hardDenied.length = 0;
    assert.equal(isHardDenied("pr.merge"), true);
  });
});

describe("agent taxonomy: path classes", () => {
  const classOf = (path, context) => pathClass(path, context).class;

  it("read each base workflow on its own in pathClassifier, and agree with pathClass for one", () => {
    // Prevents: one workflow ending inside a quoted scalar hiding the next one's local actions.
    const open = 'jobs:\n  a:\n    steps:\n      - run: "echo\n';
    const uses = "jobs:\n  b:\n    steps:\n      - uses: ./tools/setup\n";
    const classify = pathClassifier({ workflowTexts: [open, uses] });
    assert.equal(classify("tools/setup/run.sh").class, "grantable-policy");
    assert.equal(classify("tools/other.sh").class, "ordinary");
    for (const path of ["tools/setup/run.sh", "SECURITY.md", ".github/ci-kit.json", "src/a.mjs", "a/../b"]) {
      assert.deepEqual(pathClassifier({ workflowTexts: [uses] })(path), pathClass(path, { workflowText: uses }), path);
    }
    // One file whose local actions can't be known makes the whole base unknown.
    const opaque = "jobs:\n  a:\n    steps:\n      - uses: ${{ x }}\n";
    assert.equal(pathClassifier({ workflowTexts: [uses, opaque] })("src/a.mjs").reason, "base-policy-unknown");
    assert.throws(() => pathClassifier({ workflowTexts: "x" }), TypeError);
    assert.throws(() => pathClassifier({ workflowTexts: [1] }), TypeError);
    assert.throws(() => pathClassifier()(7), TypeError);
  });

  it("are three, strictest first, and only ordinary paths are remotely mutable", () => {
    assert.deepEqual(PATH_CLASSES, [
      { id: "always-denied", local: "denied", remote: "denied" },
      { id: "grantable-policy", local: "exact-grant", remote: "denied" },
      { id: "ordinary", local: "grant", remote: "grant" },
    ]);
    assert.equal(pathClassOf("ordinary").remote, "grant");
    assert.equal(pathClassOf("public"), undefined);
    assert.equal(pathClassOf("__proto__"), undefined);
  });

  it("deny every effective grants location, at any case", () => {
    for (const path of [GRANTS_PATH, ".GITHUB/CI-KIT-AGENTS.JSON", ".github/Ci-Kit-Agents.json"]) {
      assert.deepEqual(pathClass(path), { class: "always-denied", reason: "grants", capability: "permissions.grant" });
    }
    const context = { grantsPaths: ["policy/agents.json"] };
    assert.equal(pathClass("Policy/Agents.json", context).reason, "grants");
    assert.equal(classOf("policy/agents.json"), "ordinary");
    // An extra location is an exact path, never a glob.
    assert.equal(classOf("policy/x.json", { grantsPaths: ["policy/*.json"] }), "ordinary");
    // Compared in one Unicode normalization form: NFD and NFC name one file on some file systems.
    const nfc = "pol\u00edcy/agents.json";
    assert.equal(classOf(nfc.normalize("NFD"), { grantsPaths: [nfc] }), "always-denied");
  });

  it("deny CODEOWNERS, the authorization policy, security policies and scanner exception files", () => {
    const cases = [
      ["CODEOWNERS", "codeowners", "protection.modify"],
      [".github/CODEOWNERS", "codeowners", "protection.modify"],
      ["docs/codeowners", "codeowners", "protection.modify"],
      [".github/ci-kit-policy.json", "authorization-policy", "protection.modify"],
      ["SECURITY.md", "security-policy", "security.exception"],
      ["security.md", "security-policy", "security.exception"],
      [".github/SECURITY.md", "security-policy", "security.exception"],
      ["docs/Security.md", "security-policy", "security.exception"],
      [".github/zizmor.yml", "scanner-exception-file", "security.exception"],
      ["zizmor.yaml", "scanner-exception-file", "security.exception"],
      [".github/codeql/codeql-config.yml", "scanner-exception-file", "security.exception"],
      [".github/codeql-config.yaml", "scanner-exception-file", "security.exception"],
    ];
    for (const [path, reason, capability] of cases) {
      assert.deepEqual(pathClass(path), { class: "always-denied", reason, capability }, path);
    }
    // Only the listed locations: a CODEOWNERS file elsewhere is not GitHub's.
    assert.equal(classOf("src/CODEOWNERS"), "ordinary");
    assert.equal(classOf("docs/guides/SECURITY.md"), "ordinary");
  });

  it("place workflows, local actions, the config and agent instructions in the policy class", () => {
    const cases = [
      [".github/workflows/ci.yml", "workflow"],
      [".GitHub/Workflows/CI.yml", "workflow"],
      [".github/actions/setup/action.yml", "local-action"],
      ["tools/deploy/action.yaml", "local-action"],
      [".github/ci-kit.json", "config"],
      [".GITHUB/CI-KIT.JSON", "config"],
      ["AGENTS.md", "agent-instruction"],
      ["packages/api/agents.md", "agent-instruction"],
      [".claude/settings.json", "agent-instruction"],
      [".github/copilot-instructions.md", "agent-instruction"],
      ["agent-pr-reviewer-lite.config.json", "reviewer-config"],
    ];
    for (const [path, reason] of cases) {
      assert.deepEqual(pathClass(path), { class: "grantable-policy", reason, capability: null }, path);
    }
  });

  it("read the config path and local uses from the trusted base's workflows", () => {
    const context = {
      configPath: "./ci/ci-kit.json",
      workflowText: "jobs:\n  a:\n    steps:\n      - uses: ./tools/check\n      - uses: actions/checkout@v4\n",
    };
    assert.equal(pathClass("ci/ci-kit.json", context).reason, "config");
    assert.equal(pathClass("CI/CI-KIT.json", context).reason, "config");
    // The default location stays policy when the workflows name another.
    assert.equal(pathClass(".github/ci-kit.json", context).reason, "config");
    assert.equal(pathClass("tools/check/index.mjs", context).reason, "local-action");
    assert.equal(classOf("tools/check/index.mjs"), "ordinary");
    assert.equal(classOf("actions/checkout/x.js", context), "ordinary");
  });

  it("put a path in the strictest class it matches", () => {
    // `uses: ./` makes the whole repository a local action: every path is policy, and the
    // always-denied paths stay always denied.
    const everything = { workflowText: "      - uses: ./\n" };
    assert.equal(classOf("src/index.mjs", everything), "grantable-policy");
    assert.equal(classOf("SECURITY.md", everything), "always-denied");
    assert.equal(classOf(".github/ci-kit-agents.json", everything), "always-denied");
    assert.equal(
      classOf(".github/codeql/x.yml", { workflowText: "      - uses: ./.github/codeql\n" }),
      "always-denied"
    );
    assert.equal(classOf(".github/CODEOWNERS", { configPath: ".github/CODEOWNERS" }), "always-denied");
  });

  it("deny a path whose class can't be decided", () => {
    const ambiguous = [
      "",
      "/SECURITY.md",
      ".github\\ci-kit-agents.json",
      "docs/../SECURITY.md",
      "./SECURITY.md",
      "docs//a.md",
      "docs/",
      "a\nb.md",
      "a\u0000b",
      "docs/\u202eom.md",
      "docs/a\u200b.md",
      "\ufeffREADME.md",
      // HFS+ ignores these when it compares names (git's is_hfs_dotgit list).
      ".g\u200cithub/ci-kit-agents.json",
      "SECURITY\u206a.md",
      // The repository's git directory, at any case and under its Windows aliases.
      ".git/hooks/pre-commit",
      ".GIT/config",
      "sub/.git/config",
      ".git./hooks/post-checkout",
      ".git /config",
      ".gıt/config",
      "C:/repo/SECURITY.md",
      "GIT~1/config",
      // Names Windows reads as another file.
      "SECURITY.md.",
      "SECURITY.md ",
      "docs. /a.md",
      "SECURITY.md::$DATA",
      "CODEOW~1",
      ".github/CI-KIT~1.JSO",
      "SECURI~1.MD",
    ];
    for (const path of ambiguous) {
      assert.deepEqual(
        pathClass(path),
        { class: "always-denied", reason: "ambiguous-path", capability: null },
        JSON.stringify(path)
      );
    }
  });

  it("fold case the way a case-insensitive file system does", () => {
    // Each upper-cases to a protected name though it doesn't lower-case to one.
    assert.equal(classOf("ſecurity.md"), "always-denied");
    assert.equal(classOf(".github/ci-kit-agentſ.json"), "always-denied");
    assert.equal(classOf("CODEOWNERſ"), "always-denied");
    assert.equal(classOf(".github/workflows/\u212aeep.yml"), "grantable-policy");
    assert.equal(classOf("AGENTſ.md"), "grantable-policy");
    // Composed and decomposed forms are one name.
    assert.equal(classOf("docs/caf\u00e9.md"), "ordinary");
    assert.equal(pathClass("sub/a\u0301/action.yml").class, pathClass("sub/\u00e1/action.yml").class);
    // A local action named by the base's workflows in another case or form is still policy.
    assert.equal(
      classOf("Tools/Ünit/run.sh", { workflowText: "      - uses: ./tools/u\u0308nit\n" }),
      "grantable-policy"
    );
    // A local action whose name only folds in more than one round (ẞ to ß to ss) still matches,
    // though policyPatterns lower-cased it before the classifier folded it.
    assert.equal(classOf("tools/ẞ/run.sh", { workflowText: "      - uses: ./tools/ẞ\n" }), "grantable-policy");
    assert.equal(classOf("tools/ss/run.sh", { workflowText: "      - uses: ./tools/ẞ\n" }), "grantable-policy");
    assert.equal(classOf("tools/ẞ/run.sh", { workflowText: "      - uses: ./tools/SS\n" }), "grantable-policy");
    // Other look-alikes are other names on every file system, so they stay ordinary.
    assert.equal(classOf("\uff33ECURITY.md"), "ordinary");
  });

  it("fold every code point to a key that is stable and blind to case", () => {
    // pathClass compares folded keys; a fold that changed again, or differed after a lower- or
    // upper-casing, would split one name a case-insensitive file system treats as one.
    for (let cp = 0; cp <= 0x10ffff; cp++) {
      if (cp >= 0xd800 && cp <= 0xdfff) {
        continue;
      }
      const char = String.fromCodePoint(cp);
      const key = pathKey(char);
      assert.equal(pathKey(key), key, `U+${cp.toString(16)} is stable`);
      assert.equal(pathKey(char.toLowerCase()), key, `U+${cp.toString(16)} lower-cased`);
      assert.equal(pathKey(char.toUpperCase()), key, `U+${cp.toString(16)} upper-cased`);
    }
  });

  it("deny every path when the base's local actions can't all be resolved", () => {
    const unknown = { class: "always-denied", reason: "base-policy-unknown", capability: null };
    for (const workflowText of [
      "      - uses: ./${{ matrix.action }}\n",
      "      - uses: ${{ matrix.action }}\n",
      "      - &step uses: ./tools/a\n",
      "      - { uses: ./tools/a }\n",
      '      - "uses" : ./tools/a\n',
    ]) {
      assert.deepEqual(pathClass("src/index.mjs", { workflowText }), unknown, workflowText);
      assert.deepEqual(pathClass("tools/a/run.sh", { workflowText }), unknown, workflowText);
    }
    // A quoted key that decodes to `uses`, or that can't be decoded, in a flow or block mapping.
    for (const workflowText of [
      '      - { "us\\u0065s": "./tools/a" }\n',
      '      - { "us\\x65s": "./tools/a" }\n',
      '      - name: a\n        "us\\u0065s": ./tools/a\n',
      "      - { 'uses': ./tools/a }\n",
      '      - { name: a, "\\q": b }\n',
    ]) {
      assert.deepEqual(pathClass("README.md", { workflowText }), unknown, workflowText);
    }
    // A local reference policyPatterns would cut short at white space or `@`: GitHub reads
    // `./tools/b@v1` as the directory `tools/b@v1`, which policyPatterns would leave unlisted.
    assert.deepEqual(pathClass("tools/my dir/x.sh", { workflowText: '      - uses: "./tools/my dir"\n' }), unknown);
    for (const workflowText of [
      "      - uses: ./tools/b@v1 # a version on a local action\n",
      "      - uses: ./tools/a@b\n",
      "      - uses: $/tools/a@b\n",
    ]) {
      assert.deepEqual(pathClass("tools/a@b/run.sh", { workflowText }), unknown, workflowText);
      assert.deepEqual(pathClass("README.md", { workflowText }), unknown, workflowText);
    }
    // A path that can't be placed at all says so first.
    assert.equal(pathClass(".git/config", { workflowText: "      - uses: ./${{ x }}\n" }).reason, "ambiguous-path");
    // Comments, `run:` scripts and other quoted keys leave it known.
    for (const workflowText of [
      "    # Example: { uses: ./tools/a }\n      - uses: ./tools/b\n",
      '      - run: |\n          echo { "us\\u0065s": 1 }\n',
      '      - uses: ./tools/b\n        with: { "args": "x", \'mode\': y }\n',
    ]) {
      assert.equal(classOf("README.md", { workflowText }), "ordinary", workflowText);
    }
    // Resolved references, local and remote, leave the inventory known.
    const known = "      - uses: ./tools/a\n      - uses: actions/checkout@" + "a".repeat(40) + "\n";
    assert.equal(classOf("src/index.mjs", { workflowText: known }), "ordinary");
    assert.equal(classOf("tools/a/run.sh", { workflowText: known }), "grantable-policy");
  });

  it("give a short-name shape one answer across case variants", () => {
    // `ßßßß~1` folds to `ssssssss~1`, which has no 8.3 shape; its upper case is the same name.
    for (const name of ["ßßßß~1", "SSSSSSSS~1", "ssssssss~1"]) {
      assert.equal(classOf(name), "ordinary", name);
    }
    for (const name of ["ßßß~1", "SSSSSS~1", "Securi~1.md"]) {
      assert.equal(classOf(name), "always-denied", name);
    }
  });

  it("place a path and its case variants in one class (property)", async () => {
    await fc.assert(
      fc.property(
        fc.string({ unit: "grapheme", minLength: 1, maxLength: 12 }),
        fc.constantFrom("", "docs/", ".github/", "sub/"),
        (name, dir) => {
          const path = `${dir}${name}`;
          const placed = pathClass(path, { workflowText: `      - uses: ./${dir}${name}\n` }).class;
          for (const variant of [path.toLowerCase(), path.toUpperCase(), path.normalize("NFD")]) {
            assert.equal(
              pathClass(variant, { workflowText: `      - uses: ./${dir}${name}\n` }).class,
              placed,
              JSON.stringify(variant)
            );
          }
        }
      )
    );
  });

  it("classify ordinary paths as ordinary", () => {
    for (const path of ["README.md", "src/index.mjs", "docs/guide.md", "test/a.test.mjs", ".github/dependabot.yml"]) {
      assert.deepEqual(pathClass(path), { class: "ordinary", reason: "ordinary", capability: null }, path);
    }
  });

  it("refuse a context it can't trust", () => {
    assert.throws(() => pathClass(undefined), TypeError);
    assert.throws(() => pathClass(1), TypeError);
    assert.throws(() => pathClass("a", { configPath: "../ci-kit.json" }), /invalid config path/);
    assert.throws(() => pathClass("a", { configPath: "" }), /invalid config path/);
    assert.throws(() => pathClass("a", { configPath: 7 }), /invalid config path/);
    assert.throws(() => pathClass("a", { workflowText: null }), TypeError);
    assert.throws(() => pathClass("a", { grantsPaths: "agents.json" }), TypeError);
    assert.throws(() => pathClass("a", { grantsPaths: ["../agents.json"] }), TypeError);
  });
});

// The actions run without agent functionality (docs/design/README.md, acceptance requirements).
// Walk each action's static and dynamic imports and require that none reaches src/agent/, or the
// MCP server in src/mcp/ (R17), which imports it.
describe("agent taxonomy: import boundary", () => {
  const ACTIONS = ["plan", "result", "merge-conflict", "lint", "verify", "policy"];
  const AGENT = join(ROOT, "src/agent") + "/";
  const MCP = join(ROOT, "src/mcp") + "/";
  const IMPORT =
    /(?:\bimport\s*(?:[\w*{}\s,$]+?\s*from\s*)?|\bexport\s*[\w*{}\s,$]+?\s*from\s*|\bimport\s*\(\s*)["']([^"']+)["']/g;

  function reachable(entry) {
    const seen = new Set();
    const pending = [entry];
    while (pending.length > 0) {
      const file = pending.pop();
      if (seen.has(file)) {
        continue;
      }
      seen.add(file);
      const text = readFileSync(file, "utf8");
      for (const [, specifier] of text.matchAll(IMPORT)) {
        if (specifier.startsWith(".")) {
          const target = resolve(dirname(file), specifier);
          assert.ok(existsSync(target), `${relative(ROOT, file)} imports ${specifier}, which doesn't exist`);
          pending.push(target);
        }
      }
    }
    return [...seen];
  }

  it("keeps every action free of src/agent/ and src/mcp/", () => {
    for (const action of ACTIONS) {
      const files = reachable(join(ROOT, action, "index.mjs"));
      // The walk follows the action into the code it runs, so an empty walk can't pass.
      assert.ok(files.includes(join(ROOT, "src/commands.mjs")), `${action} reaches src/commands.mjs`);
      assert.deepEqual(
        files.filter((file) => file.startsWith(AGENT) || file.startsWith(MCP)).map((file) => relative(ROOT, file)),
        [],
        action
      );
    }
  });

  it("finds no import an action could reach that the walk can't follow", () => {
    // A computed specifier (`import(name)`, a template literal) or `require` would hide an edge
    // from the walk above, so none may appear in code an action reaches.
    // A literal specifier is a whole argument: a quoted string, then the closing parenthesis.
    const HIDDEN = /\bimport\s*\((?!\s*(?:"[^"\n]*"|'[^'\n]*')\s*\))|\brequire\s*\(|\bcreateRequire\b/;
    for (const action of ACTIONS) {
      for (const file of reachable(join(ROOT, action, "index.mjs"))) {
        const code = readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
        assert.doesNotMatch(code, HIDDEN, relative(ROOT, file));
      }
    }
    assert.match("const m = await import(name);", HIDDEN);
    assert.match("const m = await import(`./agent/${x}.mjs`);", HIDDEN);
    assert.match('const t = require("./agent/taxonomy.mjs");', HIDDEN);
    assert.match("const m = await import( name);", HIDDEN);
    assert.match('const m = await import( "../src/commands.mjs".replace("commands", "agent/taxonomy"));', HIDDEN);
    assert.match('const m = await import("./a.mjs" + suffix);', HIDDEN);
    assert.doesNotMatch('const m = await import("./agent/taxonomy.mjs");', HIDDEN);
    assert.doesNotMatch('const m = await import( "./agent/taxonomy.mjs");', HIDDEN);
    assert.doesNotMatch('const m = await import(\n  "./agent/taxonomy.mjs"\n);', HIDDEN);
  });

  it("would see an import of src/agent/ in any form", () => {
    const specifiers = (text) => [...text.matchAll(IMPORT)].map((match) => match[1]);
    const forms = [
      'import { pathClass } from "./agent/taxonomy.mjs";',
      "import * as taxonomy from './agent/taxonomy.mjs';",
      'import taxonomy, {\n  KINDS,\n  pathClass,\n} from "./agent/taxonomy.mjs";',
      'import "./agent/taxonomy.mjs";',
      'export { KINDS } from "./agent/taxonomy.mjs";',
      'export * from "./agent/taxonomy.mjs";',
      'const taxonomy = await import("./agent/taxonomy.mjs");',
      'const taxonomy = await import(\n  "./agent/taxonomy.mjs"\n);',
    ];
    for (const form of forms) {
      assert.deepEqual(specifiers(form), ["./agent/taxonomy.mjs"], form);
    }
    const files = reachable(join(ROOT, "src/agent/taxonomy.mjs"));
    for (const file of ["src/plan.mjs", "src/policy.mjs", "src/settings.mjs", "src/verify.mjs", "src/github.mjs"]) {
      assert.ok(files.includes(join(ROOT, file)), file);
    }
  });
});
