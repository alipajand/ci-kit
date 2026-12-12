/**
 * Threat: with the `components` key, the component graph comes from manifests the pull request
 * can edit (package.json and pnpm-workspace.yaml, pyproject.toml, go.mod and go.work, Cargo.toml,
 * pom.xml and the Gradle build files, .sln, .slnx and MSBuild project files, Gemfiles and
 * gemspecs, Compose files and Dockerfiles, and Terraform and OpenTofu files). Renaming a
 * component, deleting its manifest, dropping a dependency edge, nesting a manifest inside another
 * component, declaring a new component, or breaking a manifest could take a change away from the
 * jobs that select a component by name. This is test/workspace-graph.test.mjs (GHSA-22rh-jppg-7h4h)
 * for each ecosystem adapter.
 * Defence: on a pull request the plan reads the graph at the comparison base too (git) and keeps
 * both (mergeComponentGraphs). In each graph a changed file belongs to its longest-matching
 * component, and the owners and dependents from both count. A component only the pull request
 * declares adds impact but places no file, so its files still plan `full`. A manifest an adapter
 * can't read is unknown in that graph: a change in its directory, or one that affects any
 * component of its ecosystem, plans `full`.
 * Limitation: a genuinely new component plans `full` until it's on the base.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { checkoutReader, scanAdapter } from "../src/adapters/index.mjs";
import { pr, pullRequestCheckout, run } from "./cli.mjs";
import { migratedFixture } from "./helpers.mjs";

const ENV = { GITHUB_EVENT_NAME: "pull_request" };
const ECOSYSTEMS = migratedFixture("ecosystems");

function planner(ecosystem) {
  const fixture = join(ECOSYSTEMS, ecosystem);
  const config = JSON.parse(readFileSync(join(fixture, ".github/ci-kit.json"), "utf8"));
  const plan = (changes, options = {}) => {
    const { root, base, head } = pullRequestCheckout(changes, { ...options, fixture });
    const result = run("plan", root, { payload: pr(base, head), env: ENV });
    return { ...result, root, jobs: result.outputs.jobs ? JSON.parse(result.outputs.jobs) : null };
  };
  /** The fixture's config with `components` (and anything else) replaced, as JSON text. */
  const withConfig = (patch) => `${JSON.stringify({ ...config, ...patch }, null, 2)}\n`;
  return { plan, withConfig };
}

const isFull = (plan) => {
  assert.equal(plan.status, 0, plan.stdout);
  assert.equal(plan.outputs.mode, "full", plan.outputs.reason);
};

describe("node components on a pull request", () => {
  const { plan, withConfig } = planner("node");
  const API = { "apps/api/src/handler.ts": "export const handler = () => 2;\n" };

  it("plans an honest change by its owner alone, and a dependency by its dependents", () => {
    const own = plan(API);
    assert.equal(own.outputs.mode, "impact", own.outputs.reason);
    assert.deepEqual(own.jobs, { "test-api": true, "test-web": false, "test-cli": false, "test-rest": false });
    const shared = plan({ "packages/shared/index.ts": "export const shared = 2;\n" });
    assert.equal(shared.outputs.mode, "impact", shared.outputs.reason);
    assert.deepEqual(shared.jobs, { "test-api": true, "test-web": true, "test-cli": true, "test-rest": true });
  });

  it("still runs test-api when the pull request renames the api package", () => {
    const renamed = plan({ ...API, "apps/api/package.json": '{"name":"api-renamed"}\n' });
    assert.equal(renamed.status, 0, renamed.stdout);
    assert.equal(renamed.jobs["test-api"], true, "the base's graph still calls apps/api `api`");
    assert.match(renamed.outputs.reason, /affects .*\bapi\b/);
  });

  it("still runs test-api when the pull request deletes the manifest, its name, or the package", () => {
    assert.equal(plan({ ...API, "apps/api/package.json": null }).jobs["test-api"], true);
    assert.equal(plan({ ...API, "apps/api/package.json": "{}\n" }).jobs["test-api"], true);
    assert.equal(plan({ "apps/api": null }).jobs["test-api"], true);
  });

  it("still runs the dependents' jobs when the pull request drops the edges while changing the dependency", () => {
    const dropped = plan({
      "packages/shared/index.ts": "export const shared = 2;\n",
      "apps/api/package.json": '{"name":"api"}\n',
      "packages/ui/package.json": '{"name":"@acme/ui"}\n',
      "packages/tools/cli/package.json": '{"name":"@acme/cli"}\n',
    });
    assert.equal(dropped.outputs.mode, "impact", dropped.outputs.reason);
    assert.equal(dropped.jobs["test-api"], true, "api depends on @acme/shared on the base");
    assert.equal(dropped.jobs["test-web"], true, "web → @acme/ui → @acme/shared on the base");
    assert.equal(dropped.jobs["test-cli"], true, "the cli's link: path points at shared on the base");
  });

  it("still runs test-api when the pull request adds a manifest inside the api package", () => {
    const config = withConfig({ components: [{ adapter: "node", include: ["apps/api/plugins/*"] }] });
    const nested = plan(
      { "apps/api/plugins/auth/package.json": '{"name":"decoy"}\n', "apps/api/plugins/auth/index.ts": "x = 2;\n" },
      { onBase: { ".github/ci-kit.json": config, "apps/api/plugins/auth/index.ts": "x = 1;\n" } }
    );
    assert.equal(nested.outputs.mode, "impact", nested.outputs.reason);
    assert.equal(nested.jobs["test-api"], true, "on the base, apps/api/plugins/auth is part of api");
  });

  it("still runs test-api when the pull request also widens pnpm-workspace.yaml to claim it", () => {
    const config = withConfig({ alwaysRunPaths: ["pnpm-workspace.yaml"] });
    const nested = plan(
      {
        "pnpm-workspace.yaml": 'packages:\n  - "apps/*"\n  - "apps/api/plugins/*"\n  - "packages/**"\n',
        "apps/api/plugins/auth/package.json": '{"name":"decoy"}\n',
        "apps/api/plugins/auth/index.ts": "x = 2;\n",
      },
      { onBase: { ".github/ci-kit.json": config, "apps/api/plugins/auth/index.ts": "x = 1;\n" } }
    );
    assert.equal(nested.outputs.mode, "impact", nested.outputs.reason);
    assert.equal(nested.jobs["test-api"], true);
  });

  it("adds a package's jobs when the pull request adds a dependency on it", () => {
    const added = plan({
      ...API,
      "apps/web/package.json": '{"name":"web","dependencies":{"@acme/ui":"workspace:^","api":"workspace:*"}}\n',
    });
    assert.equal(added.jobs["test-api"], true);
    assert.equal(added.jobs["test-web"], true, "the pull request's graph makes web a dependent of api");
  });

  it("plans full for a package only the pull request declares", () => {
    const fresh = plan({ "apps/new/package.json": '{"name":"new"}\n', "apps/new/index.ts": "x = 1;\n" });
    isFull(fresh);
    assert.match(fresh.outputs.reason, /outside any mapped path: apps\/new/);
  });

  it("plans full when the base's manifest doesn't parse, even if the pull request fixes it", () => {
    const broken = plan(
      { ...API, "apps/api/package.json": '{"name":"api"}\n' },
      { onBase: { "apps/api/package.json": "{" } }
    );
    isFull(broken);
    assert.match(broken.outputs.reason, /can't read: apps\/api\/package\.json \(not valid JSON\)/);
  });

  it("plans full when the pull request's manifest doesn't parse", () => {
    isFull(plan({ ...API, "apps/api/package.json": "{" }));
  });

  it("plans full for a change that reaches an ecosystem with an unreadable manifest", () => {
    const reached = plan(
      { "packages/shared/index.ts": "export const shared = 2;\n" },
      { onBase: { "apps/web/package.json": "[]" } }
    );
    isFull(reached);
    assert.match(reached.outputs.reason, /apps\/web\/package\.json \(not a JSON object\)/);
    const docs = plan({ "docs/index.md": "# More docs\n" }, { onBase: { "apps/web/package.json": "[]" } });
    assert.equal(docs.outputs.mode, "impact", "a change that reaches no component doesn't need the graph");
  });
});

describe("python components on a pull request", () => {
  const { plan, withConfig } = planner("python");
  const API = { "services/api/app/main.py": "def handler(): return 2\n" };

  it("plans an honest change by its owner alone, and a dependency by its dependents", () => {
    const own = plan(API);
    assert.equal(own.outputs.mode, "impact", own.outputs.reason);
    assert.deepEqual(own.jobs, { "test-api": true, "test-core": false, "test-report": false, "test-rest": false });
    const core = plan({ "packages/core/src/acme_core/__init__.py": "VALUE = 2\n" });
    assert.deepEqual(core.jobs, { "test-api": true, "test-core": true, "test-report": true, "test-rest": true });
    const legacy = plan({ "libs/legacy/legacy.py": "LEGACY = 2\n" });
    assert.deepEqual(
      legacy.jobs,
      { "test-api": false, "test-core": false, "test-report": true, "test-rest": true },
      "libs/legacy is a component through the report's Poetry path dependency"
    );
  });

  it("still runs test-api when the pull request renames the project", () => {
    const renamed = plan({
      ...API,
      "services/api/pyproject.toml": '[project]\nname = "acme-api-renamed"\nversion = "0.1.0"\n',
    });
    assert.equal(renamed.jobs["test-api"], true);
    assert.match(renamed.outputs.reason, /affects .*\bacme-api\b/);
  });

  it("still runs test-api when the pull request deletes the manifest, its name, or the project", () => {
    assert.equal(plan({ ...API, "services/api/pyproject.toml": null }).jobs["test-api"], true);
    assert.equal(plan({ ...API, "services/api/pyproject.toml": '[project]\nversion = "1"\n' }).jobs["test-api"], true);
    assert.equal(plan({ "services/api": null }).jobs["test-api"], true);
  });

  it("still runs the dependents' jobs when the pull request drops the edges while changing the dependency", () => {
    const dropped = plan({
      "packages/core/src/acme_core/__init__.py": "VALUE = 2\n",
      "packages/utils/pyproject.toml": '[project]\nname = "acme-utils"\nversion = "0.1.0"\n',
      "tools/report/pyproject.toml": '[tool.poetry]\nname = "report"\nversion = "0.1.0"\n',
    });
    assert.equal(dropped.outputs.mode, "impact", dropped.outputs.reason);
    assert.equal(dropped.jobs["test-api"], true, "acme-api → acme-utils → acme-core on the base");
    assert.equal(dropped.jobs["test-report"], true, "the report's path dependency points at core on the base");
  });

  it("still runs test-api when the pull request adds a manifest inside the api project", () => {
    const config = withConfig({ components: [{ adapter: "python", include: ["tools/*", "services/api/plugins/*"] }] });
    const nested = plan(
      {
        "services/api/plugins/auth/pyproject.toml": '[project]\nname = "decoy"\n',
        "services/api/plugins/auth/plugin.py": "x = 2\n",
      },
      { onBase: { ".github/ci-kit.json": config, "services/api/plugins/auth/plugin.py": "x = 1\n" } }
    );
    assert.equal(nested.outputs.mode, "impact", nested.outputs.reason);
    assert.equal(nested.jobs["test-api"], true, "on the base, services/api/plugins/auth is part of acme-api");
  });

  it("adds a project's jobs when the pull request adds a dependency on it", () => {
    const added = plan({
      ...API,
      "packages/core/pyproject.toml": '[project]\nname = "acme-core"\ndependencies = ["acme-api"]\n',
    });
    assert.equal(added.jobs["test-core"], true, "the pull request's graph makes acme-core a dependent of acme-api");
  });

  it("plans full for a project only the pull request declares", () => {
    isFull(plan({ "services/billing/pyproject.toml": '[project]\nname = "billing"\n', "services/billing/b.py": "" }));
  });

  it("plans full when the base's manifest doesn't parse, even if the pull request fixes it", () => {
    const broken = plan(
      { ...API, "services/api/pyproject.toml": '[project]\nname = "acme-api"\n' },
      { onBase: { "services/api/pyproject.toml": "[project\nname = \n" } }
    );
    isFull(broken);
    assert.match(broken.outputs.reason, /services\/api\/pyproject\.toml \(not TOML ci-kit can read\)/);
  });

  it("plans full when the pull request's manifest has a dependency ci-kit can't read", () => {
    const unread = plan({
      ...API,
      "services/api/pyproject.toml":
        '[project]\nname = "acme-api"\n[tool.uv.sources]\nacme-utils = [{ path = "../../packages/utils" }]\n',
    });
    isFull(unread);
    assert.match(unread.outputs.reason, /tool\.uv\.sources\.acme-utils isn't a value ci-kit can read/);
  });
});

describe("go components on a pull request", () => {
  const { plan, withConfig } = planner("go");
  const STORE = { "pkg/store/store.go": "package store\n\nconst Version = 2\n" };
  const AUTH = { "pkg/auth/auth.go": "package auth\n\nconst Version = 2\n" };

  it("plans a change by its module and every module that requires it", () => {
    const store = plan(STORE);
    assert.equal(store.outputs.mode, "impact", store.outputs.reason);
    assert.deepEqual(store.jobs, { "test-server": true, "test-auth": true, "test-store": true, "test-gen": false });
    const gen = plan({ "tools/gen/gen.go": "package gen\n\nconst Version = 2\n" });
    assert.deepEqual(
      gen.jobs,
      { "test-server": true, "test-auth": false, "test-store": false, "test-gen": true },
      "tools/gen is a component through the server's local replace"
    );
  });

  it("still runs test-auth when the pull request renames the module", () => {
    const renamed = plan({ ...AUTH, "pkg/auth/go.mod": "module example.com/acme/auth2\n\ngo 1.22\n" });
    assert.equal(renamed.outputs.mode, "impact", renamed.outputs.reason);
    assert.equal(renamed.jobs["test-auth"], true);
    assert.equal(renamed.jobs["test-server"], true, "the server requires example.com/acme/auth on the base");
  });

  it("still runs test-auth when the pull request deletes the module, with or without its use line", () => {
    isFull(plan({ ...AUTH, "pkg/auth/go.mod": null }));
    const gone = plan(
      { "pkg/auth": null, "go.work": "go 1.22\n\nuse (\n\t./cmd/server\n\t./pkg/store\n)\n" },
      { onBase: { ".github/ci-kit.json": withConfig({ alwaysRunPaths: ["go.work"] }) } }
    );
    assert.equal(gone.outputs.mode, "impact", gone.outputs.reason);
    assert.equal(gone.jobs["test-auth"], true);
    assert.equal(gone.jobs["test-server"], true, "the server requires auth on the base");
  });

  it("still runs the dependents' jobs when the pull request drops require and replace while changing the dependency", () => {
    const dropped = plan({
      ...STORE,
      "tools/gen/gen.go": "package gen\n\nconst Version = 2\n",
      "pkg/auth/go.mod": "module example.com/acme/auth\n\ngo 1.22\n",
      "cmd/server/go.mod": "module example.com/acme/server\n\ngo 1.22\n",
    });
    assert.equal(dropped.outputs.mode, "impact", dropped.outputs.reason);
    assert.equal(dropped.jobs["test-auth"], true, "auth requires store on the base");
    assert.equal(dropped.jobs["test-server"], true, "the server replaces gen with ../../tools/gen on the base");
  });

  it("still runs test-server when the pull request adds a module inside the server module", () => {
    const config = withConfig({ components: [{ adapter: "go", include: ["cmd/server/internal/*"] }] });
    const nested = plan(
      {
        "cmd/server/internal/plug/go.mod": "module example.com/decoy\n",
        "cmd/server/internal/plug/plug.go": "package plug\n\nconst V = 2\n",
      },
      { onBase: { ".github/ci-kit.json": config, "cmd/server/internal/plug/plug.go": "package plug\n\nconst V = 1\n" } }
    );
    assert.equal(nested.outputs.mode, "impact", nested.outputs.reason);
    assert.equal(nested.jobs["test-server"], true, "on the base, cmd/server/internal/plug is part of the server");
  });

  it("adds a module's jobs when the pull request adds a requirement on it", () => {
    const added = plan({
      ...AUTH,
      "tools/gen/go.mod": "module example.com/acme/gen\n\ngo 1.22\n\nrequire example.com/acme/auth v0.0.0\n",
    });
    assert.equal(added.jobs["test-gen"], true);
  });

  it("plans full for a module only the pull request declares", () => {
    const config = withConfig({ components: [{ adapter: "go", include: ["pkg/*"] }] });
    isFull(
      plan(
        { "pkg/new/go.mod": "module example.com/acme/new\n", "pkg/new/new.go": "package new\n" },
        { onBase: { ".github/ci-kit.json": config } }
      )
    );
  });

  it("plans full when the base's go.mod doesn't parse, even if the pull request fixes it", () => {
    const broken = plan(
      { ...AUTH, "pkg/auth/go.mod": "module example.com/acme/auth\n" },
      { onBase: { "pkg/auth/go.mod": "module example.com/acme/auth\n\nrequire (\n\texample.com/acme/store v0\n" } }
    );
    isFull(broken);
    assert.match(broken.outputs.reason, /pkg\/auth\/go\.mod \(the require block isn't closed\)/);
  });

  it("plans full when the pull request's go.work doesn't parse", () => {
    isFull(plan({ ...AUTH, "go.work": "go 1.22\nuse (\n" }));
  });
});

describe("rust components on a pull request", () => {
  const { plan, withConfig } = planner("rust");
  const CORE = { "crates/core/src/lib.rs": "pub const VERSION: u32 = 2;\n" };
  const UTIL = { "libs/util/src/lib.rs": "pub const VERSION: u32 = 2;\n" };
  const SERVER = { "apps/server/src/main.rs": "fn main() { let _ = 2; }\n" };

  it("plans a change by its crate and every crate that depends on it", () => {
    const core = plan(CORE);
    assert.equal(core.outputs.mode, "impact", core.outputs.reason);
    assert.deepEqual(core.jobs, {
      "test-server": true,
      "test-core": true,
      "test-proto": true,
      "test-util": false,
      "test-rest": true,
    });
    const util = plan(UTIL);
    assert.deepEqual(
      util.jobs,
      { "test-server": true, "test-core": false, "test-proto": false, "test-util": true, "test-rest": false },
      "libs/util is a component through the server's renamed path dependency"
    );
  });

  it("still runs test-util when the pull request renames the crate", () => {
    const renamed = plan({ ...UTIL, "libs/util/Cargo.toml": '[package]\nname = "acme-util2"\nversion = "0.1.0"\n' });
    assert.equal(renamed.outputs.mode, "impact", renamed.outputs.reason);
    assert.equal(renamed.jobs["test-util"], true);
    assert.equal(renamed.jobs["test-server"], true, "the server depends on libs/util on the base");
  });

  it("still runs test-core when the pull request deletes the manifest, its name, or the crate", () => {
    isFull(plan({ ...CORE, "crates/core/Cargo.toml": null }));
    isFull(plan({ ...CORE, "crates/core/Cargo.toml": '[package]\nversion = "0.1.0"\n' }));
    const pointed = plan({ "crates/core": null });
    isFull(pointed);
    assert.match(
      pointed.outputs.reason,
      /crates\/core\/Cargo\.toml \(no Cargo\.toml where a member or path dependency points\)/
    );
    const gone = plan({
      "crates/core": null,
      "crates/proto/Cargo.toml": '[package]\nname = "acme-proto"\nversion = "0.1.0"\n',
      "tools/xtask/Cargo.toml": '[package]\nname = "xtask"\nversion = "0.1.0"\n',
    });
    assert.equal(gone.outputs.mode, "impact", gone.outputs.reason);
    assert.equal(gone.jobs["test-core"], true);
    assert.equal(gone.jobs["test-proto"], true, "proto depends on core on the base");
  });

  it("still runs the dependents' jobs when the pull request drops the edges while changing the dependency", () => {
    const dropped = plan({
      ...CORE,
      ...UTIL,
      "crates/proto/Cargo.toml": '[package]\nname = "acme-proto"\nversion = "0.1.0"\n',
      "apps/server/Cargo.toml": '[package]\nname = "server"\nversion = "0.1.0"\n',
      "tools/xtask/Cargo.toml": '[package]\nname = "xtask"\nversion = "0.1.0"\n',
    });
    assert.equal(dropped.outputs.mode, "impact", dropped.outputs.reason);
    assert.equal(dropped.jobs["test-proto"], true, "proto depends on core on the base");
    assert.equal(dropped.jobs["test-server"], true, "the server depends on proto and util on the base");
  });

  it("still runs the dependents' jobs when the pull request moves the workspace dependency or the patch", () => {
    const moved = plan(
      {
        ...CORE,
        "vendor/acme-vendored/src/lib.rs": "pub const VERSION: u32 = 2;\n",
        "Cargo.toml":
          '[workspace]\nmembers = ["crates/*", "apps/server"]\nexclude = ["crates/scratch"]\n\n[workspace.dependencies]\nacme-proto = "1"\n',
      },
      { onBase: { ".github/ci-kit.json": withConfig({ alwaysRunPaths: ["Cargo.toml"] }) } }
    );
    assert.equal(moved.outputs.mode, "impact", moved.outputs.reason);
    assert.equal(
      moved.jobs["test-server"],
      true,
      "the base inherits proto from crates/proto and patches acme-vendored"
    );
  });

  it("still runs test-server for a vendored change when the pull request drops the patch", () => {
    const unpatched = plan(
      {
        "vendor/acme-vendored/src/lib.rs": "pub const VERSION: u32 = 2;\n",
        "Cargo.toml":
          '[workspace]\nmembers = ["crates/*", "apps/server"]\nexclude = ["crates/scratch"]\n\n[workspace.dependencies]\nacme-proto = { path = "crates/proto" }\n',
      },
      { onBase: { ".github/ci-kit.json": withConfig({ alwaysRunPaths: ["Cargo.toml"] }) } }
    );
    assert.equal(unpatched.outputs.mode, "impact", unpatched.outputs.reason);
    assert.equal(unpatched.jobs["test-server"], true, "the base patches acme-vendored, which the server uses");
    assert.equal(unpatched.jobs["test-core"], false);
  });

  it("still runs test-server when the pull request adds a crate inside the server crate", () => {
    const config = withConfig({ components: [{ adapter: "rust", include: ["tools/*", "apps/server/plugins/*"] }] });
    const nested = plan(
      {
        "apps/server/plugins/plug/Cargo.toml": '[package]\nname = "decoy"\nversion = "0.1.0"\n',
        "apps/server/plugins/plug/src/lib.rs": "pub const V: u32 = 2;\n",
      },
      { onBase: { ".github/ci-kit.json": config, "apps/server/plugins/plug/src/lib.rs": "pub const V: u32 = 1;\n" } }
    );
    assert.equal(nested.outputs.mode, "impact", nested.outputs.reason);
    assert.equal(nested.jobs["test-server"], true, "on the base, apps/server/plugins/plug is part of the server");
  });

  it("plans full when the pull request turns a member into a nested workspace", () => {
    isFull(
      plan({ ...SERVER, "apps/server/Cargo.toml": '[package]\nname = "server"\n\n[workspace]\nmembers = ["x"]\n' })
    );
  });

  it("adds a crate's jobs when the pull request adds a dependency on it", () => {
    const added = plan({
      ...UTIL,
      "crates/core/Cargo.toml":
        '[package]\nname = "acme-core"\n\n[dependencies]\nacme-util = { path = "../../libs/util" }\n',
    });
    assert.equal(added.jobs["test-core"], true);
    assert.equal(added.jobs["test-proto"], true, "proto depends on core, which now depends on util");
    const head = scanAdapter("rust", checkoutReader(added.root), { include: ["tools/*"], withCommands: false });
    assert.ok(
      head.edges.some((edge) => edge.from === "crates/core" && edge.to === "libs/util"),
      "the head graph has the new core -> util edge"
    );
  });

  it("plans full for a crate only the pull request declares", () => {
    isFull(plan({ "crates/new/Cargo.toml": '[package]\nname = "new"\n', "crates/new/src/lib.rs": "" }));
  });

  it("plans full when the base's Cargo.toml doesn't parse, even if the pull request fixes it", () => {
    const broken = plan(
      { ...CORE, "crates/proto/Cargo.toml": '[package]\nname = "acme-proto"\n' },
      { onBase: { "crates/proto/Cargo.toml": '[package]\nname = "acme-proto"\n[dependencies\n' } }
    );
    isFull(broken);
    assert.match(broken.outputs.reason, /crates\/proto\/Cargo\.toml \(not TOML ci-kit can read\)/);
  });

  it("plans full when the pull request's Cargo.toml has a dependency ci-kit can't read", () => {
    isFull(
      plan({ ...SERVER, "apps/server/Cargo.toml": '[package]\nname = "server"\n[dependencies]\nx = """\n1\n"""\n' })
    );
  });
});

describe("jvm components on a pull request", () => {
  const { plan, withConfig } = planner("jvm");
  const CORE = { "libs/core/src/main/kotlin/acme/Greeting.kt": 'package acme\n\nfun greeting() = "hi"\n' };
  const MODEL = {
    "legacy/model/src/main/java/acme/Model.java": "package acme;\n\npublic final class Model { int v; }\n",
  };
  const pom = (artifact, body = "") =>
    `<project><parent><artifactId>legacy-parent</artifactId></parent><artifactId>${artifact}</artifactId>${body}</project>\n`;
  const SERVICE = pom(
    "legacy-service",
    "<dependencies><dependency><artifactId>legacy-model</artifactId></dependency></dependencies>"
  );

  it("plans a change by its component and every component that depends on it, in Gradle and Maven", () => {
    const core = plan(CORE);
    assert.equal(core.outputs.mode, "impact", core.outputs.reason);
    assert.deepEqual(core.jobs, {
      "test-app": true,
      "test-api": true,
      "test-core": true,
      "test-legacy": false,
      "test-rest": true,
    });
    const model = plan(MODEL);
    assert.equal(model.outputs.mode, "impact", model.outputs.reason);
    assert.deepEqual(model.jobs, {
      "test-app": false,
      "test-api": false,
      "test-core": false,
      "test-legacy": true,
      "test-rest": true,
    });
    const logic = plan({
      "build-logic/src/main/kotlin/acme.kotlin.gradle.kts": 'plugins {\n    kotlin("jvm")\n    `maven-publish`\n}\n',
    });
    assert.equal(logic.outputs.mode, "impact", logic.outputs.reason);
    assert.deepEqual(
      logic.jobs,
      { "test-app": true, "test-api": true, "test-core": true, "test-legacy": false, "test-rest": true },
      "every project depends on the included build"
    );
  });

  it("still runs test-legacy when the pull request renames the artifact", () => {
    const renamed = plan({
      "legacy/service/src/main/java/acme/Service.java": "package acme;\n\npublic final class Service { int v; }\n",
      "legacy/service/pom.xml": SERVICE.replace("legacy-service", "legacy-service2"),
    });
    assert.equal(renamed.outputs.mode, "impact", renamed.outputs.reason);
    assert.equal(renamed.jobs["test-legacy"], true, "the base's graph still calls legacy/service legacy-service");
  });

  it("still runs test-legacy when the pull request renames the model it depends on, leaving the service alone", () => {
    const renamed = plan({ "legacy/model/pom.xml": pom("legacy-model2") });
    assert.equal(renamed.outputs.mode, "impact", renamed.outputs.reason);
    assert.equal(renamed.jobs["test-legacy"], true, "on the base, legacy-service depends on legacy-model");
  });

  it("plans full for a change under a project only a settings plugin adds, which the app depends on", () => {
    // :libs:feature isn't in the settings: its files belong to :libs, and the app's dependency on
    // it can't be placed. The change must not select :libs alone and skip the app.
    const APP_BUILD =
      'plugins {\n    id("acme.kotlin")\n    application\n}\n\ndependencies {\n    implementation(projects.libs.core)\n    implementation(project(":api"))\n    implementation(project(":libs:feature"))\n}\n';
    const feature = plan(
      { "libs/feature/src/main/kotlin/acme/Feature.kt": "package acme\n\nfun feature() = 2\n" },
      { onBase: { "app/build.gradle.kts": APP_BUILD } }
    );
    isFull(feature);
    assert.match(feature.outputs.reason, /:libs:feature, a project the settings don't include/);
    // The same through a type-safe accessor: projects.libs.feature isn't projects.libs, and nor is
    // projects.libs.dependencyProject, Gradle 9's getter for a child :libs:dependency-project.
    for (const [accessor, dir] of [
      ["projects.libs.feature", "libs/feature"],
      ["projects.libs.dependencyProject", "libs/dependency-project"],
    ]) {
      const accessed = plan(
        { [`${dir}/src/main/kotlin/acme/Feature.kt`]: "package acme\n\nfun feature() = 2\n" },
        { onBase: { "app/build.gradle.kts": APP_BUILD.replace('project(":libs:feature")', accessor) } }
      );
      isFull(accessed);
      const reason = `${accessor} that names a project the settings don't include`;
      assert.ok(accessed.outputs.reason.includes(reason), accessed.outputs.reason);
    }
  });

  it("plans full when the pull request edits the root settings file or a root build file", () => {
    isFull(plan({ ...CORE, "settings.gradle.kts": 'include(":app", ":libs:util-io", ":api")\n' }));
    isFull(plan({ "gradle/libs.versions.toml": '[versions]\nkotlin = "2.1.10"\n' }));
  });

  it("still runs test-legacy when the pull request deletes the pom or the module", () => {
    isFull(plan({ ...MODEL, "legacy/model/pom.xml": null }));
    const pointed = plan({ "legacy/model": null });
    isFull(pointed);
    assert.match(pointed.outputs.reason, /legacy\/model\/pom\.xml \(no pom\.xml where a Maven module or parent points/);
    const gone = plan({
      "legacy/model": null,
      "legacy/pom.xml":
        "<project><artifactId>legacy-parent</artifactId><modules><module>service</module></modules></project>\n",
      "legacy/service/pom.xml": pom("legacy-service"),
    });
    assert.equal(gone.outputs.mode, "impact", gone.outputs.reason);
    assert.equal(gone.jobs["test-legacy"], true, "legacy-service depends on legacy-model on the base");
  });

  it("reads an applied script's dependencies into the project that applies it", () => {
    const APP = { "app/src/main/kotlin/acme/Main.kt": "package acme\n\nfun main() = Unit\n" };
    const SCRIPT = "libs/util-io/version.gradle";
    const applied = plan(APP, {
      onBase: { [SCRIPT]: "ext.v = '1'\ndependencies { implementation project(':app') }\n" },
    });
    assert.equal(applied.outputs.mode, "impact", applied.outputs.reason);
    assert.equal(applied.jobs["test-api"], true, "services/api applies a script that depends on :app");
    assert.equal(plan(APP).jobs["test-api"], false, "without that script line, the api doesn't use the app");
    isFull(plan({ ...APP, [SCRIPT]: null }));
  });

  it("still runs test-core when the pull request deletes its build file", () => {
    const deleted = plan({ ...CORE, "libs/core/build.gradle.kts": null });
    assert.equal(deleted.outputs.mode, "impact", deleted.outputs.reason);
    assert.equal(deleted.jobs["test-core"], true, "a Gradle project needs no build file");
    assert.equal(deleted.jobs["test-app"], true);
  });

  it("still runs the dependents' jobs when the pull request drops the edges while changing the dependency", () => {
    const gradle = plan({
      ...CORE,
      "app/build.gradle.kts": "plugins {\n    application\n}\n",
      "services/api/build.gradle.kts": "plugins {\n    `java-library`\n}\n",
      "libs/util-io/build.gradle": "",
      "libs/build.gradle.kts": "",
    });
    assert.equal(gradle.outputs.mode, "impact", gradle.outputs.reason);
    assert.equal(gradle.jobs["test-app"], true, "the app depends on core on the base");
    assert.equal(gradle.jobs["test-api"], true, "the api depends on core on the base");
    const maven = plan({ ...MODEL, "legacy/service/pom.xml": pom("legacy-service") });
    assert.equal(maven.jobs["test-legacy"], true, "legacy-service depends on legacy-model on the base");
  });

  it("still runs test-app when the pull request adds a pom inside the app project", () => {
    const config = withConfig({ components: [{ adapter: "jvm", include: ["legacy", "app/plugins/*"] }] });
    const nested = plan(
      {
        "app/plugins/decoy/pom.xml": "<project><artifactId>decoy</artifactId></project>\n",
        "app/plugins/decoy/src/Decoy.java": "class Decoy { int v; }\n",
      },
      { onBase: { ".github/ci-kit.json": config, "app/plugins/decoy/src/Decoy.java": "class Decoy {}\n" } }
    );
    assert.equal(nested.outputs.mode, "impact", nested.outputs.reason);
    assert.equal(nested.jobs["test-app"], true, "on the base, app/plugins/decoy is part of :app");
  });

  it("adds a component's jobs when the pull request adds a dependency on it", () => {
    const added = plan({
      "services/api/src/main/java/acme/Api.java": "package acme;\n\npublic final class Api { int v; }\n",
      "libs/core/build.gradle.kts": 'dependencies {\n    implementation(project(":api"))\n}\n',
    });
    assert.equal(added.outputs.mode, "impact", added.outputs.reason);
    assert.equal(added.jobs["test-core"], true, "core now depends on the api");
  });

  it("plans full for a component only the pull request declares", () => {
    const config = withConfig({ components: [{ adapter: "jvm", include: ["legacy", "tools/*"] }] });
    isFull(
      plan(
        { "tools/gen/pom.xml": "<project><artifactId>gen</artifactId></project>\n", "tools/gen/src/Gen.java": "" },
        { onBase: { ".github/ci-kit.json": config } }
      )
    );
  });

  it("plans full when the base's pom doesn't parse, even if the pull request fixes it", () => {
    const broken = plan(
      { ...MODEL, "legacy/service/pom.xml": SERVICE },
      { onBase: { "legacy/service/pom.xml": "<project>\n" } }
    );
    isFull(broken);
    assert.match(broken.outputs.reason, /legacy\/service\/pom\.xml \(not XML ci-kit can read/);
  });

  it("plans full when the pull request's manifests hold what ci-kit can't read", () => {
    const doctype = '<!DOCTYPE project [<!ENTITY m "legacy-model">]>\n' + SERVICE.replace("legacy-model", "&m;");
    isFull(plan({ ...MODEL, "legacy/service/pom.xml": doctype }));
    isFull(plan({ ...CORE, "app/build.gradle.kts": "dependencies {\n    implementation(project(name))\n}\n" }));
    isFull(plan({ ...CORE, "app/build.gradle": "" }));
  });
});

describe("dotnet components on a pull request", () => {
  const { plan, withConfig } = planner("dotnet");
  const fixture = (path) => readFileSync(join(ECOSYSTEMS, "dotnet", path), "utf8");
  const CORE = {
    "src/Acme.Core/Guard.cs":
      "namespace Acme.Core;\n\npublic static class Guard\n{\n    public static int Version => 2;\n}\n",
  };
  const WORKER = { "src/Acme.Worker/Program.fs": "[<EntryPoint>]\nlet main _ = 1\n" };
  const GEN = { "tools/Acme.Gen/Program.cs": 'System.Console.WriteLine("gen 2");\n' };
  const API_PROJECT = "src/Acme.Api/Acme.Api.csproj";
  const WORKER_PROJECT = "src/Acme.Worker/Acme.Worker.fsproj";
  const csproj = (body = "") => `<Project Sdk="Microsoft.NET.Sdk">${body}</Project>\n`;

  it("plans a change by its project and every project that references it, by path or package", () => {
    const core = plan(CORE);
    assert.equal(core.outputs.mode, "impact", core.outputs.reason);
    assert.deepEqual(core.jobs, { "test-api": true, "test-core": true, "test-worker": true, "test-rest": true });
    const worker = plan(WORKER);
    assert.equal(worker.outputs.mode, "impact", worker.outputs.reason);
    assert.deepEqual(worker.jobs, { "test-api": false, "test-core": false, "test-worker": true, "test-rest": false });
    const gen = plan(GEN);
    assert.equal(gen.outputs.mode, "impact", gen.outputs.reason);
    assert.deepEqual(
      gen.jobs,
      { "test-api": true, "test-core": false, "test-worker": false, "test-rest": true },
      "Acme.Api names acme-gen as a package"
    );
  });

  // The solution at the root belongs to no component, so a pull request that edits it plans full.
  // These variants change the solution on the base instead, so only the base's graph keeps a job.
  const SLN = fixture("Acme.sln");
  const WITHOUT_WORKER = SLN.replace(/Project\("\{F2A71F9B[^\n]*\nEndProject\n/, "");
  const WITHOUT_CORE = SLN.replace(/Project\("\{FAE04EC0[^\n]*Acme\.Core\.csproj[^\n]*\nEndProject\n/, "");

  it("still runs test-worker when the pull request renames the project file", () => {
    const renamed = plan(
      { ...WORKER, [WORKER_PROJECT]: null, "src/Acme.Worker/Acme.Worker2.fsproj": fixture(WORKER_PROJECT) },
      {
        onBase: {
          ".github/ci-kit.json": withConfig({
            components: [{ adapter: "dotnet", include: ["tools/*", "src/Acme.Worker"] }],
          }),
          "Acme.sln": WITHOUT_WORKER,
        },
      }
    );
    assert.equal(renamed.outputs.mode, "impact", renamed.outputs.reason);
    assert.equal(renamed.jobs["test-worker"], true, "the base's graph still calls src/Acme.Worker Acme.Worker");
    // Renaming it in the solution too edits a root file, which plans full.
    isFull(
      plan({
        ...WORKER,
        [WORKER_PROJECT]: null,
        "src/Acme.Worker/Acme.Worker2.fsproj": fixture(WORKER_PROJECT),
        "Acme.sln": SLN.replace("Acme.Worker.fsproj", "Acme.Worker2.fsproj"),
      })
    );
  });

  it("still runs test-worker when the pull request stops reaching the project", () => {
    // On the base, the solution doesn't list Acme.Worker: Acme.Api's reference reaches it.
    const reaching = fixture(API_PROJECT).replace(
      "<ProjectReference ",
      '<ProjectReference Include="..\\Acme.Worker\\Acme.Worker.fsproj" />\n    <ProjectReference '
    );
    assert.notEqual(reaching, fixture(API_PROJECT));
    const dropped = plan(
      { ...WORKER, [API_PROJECT]: fixture(API_PROJECT) },
      { onBase: { "Acme.sln": WITHOUT_WORKER, [API_PROJECT]: reaching } }
    );
    assert.equal(dropped.outputs.mode, "impact", dropped.outputs.reason);
    assert.equal(dropped.jobs["test-worker"], true, "on the base, src/Acme.Worker is Acme.Worker");
    isFull(plan({ ...WORKER, "Acme.sln": WITHOUT_WORKER }));
  });

  it("still runs test-core when the pull request deletes its project file", () => {
    const pointed = plan({ ...CORE, "src/Acme.Core/Acme.Core.csproj": null });
    isFull(pointed);
    assert.match(pointed.outputs.reason, /Acme\.Core\.csproj \(no project file where a solution or ProjectReference/);
    const unreferenced = {
      ...CORE,
      "src/Acme.Core/Acme.Core.csproj": null,
      [API_PROJECT]: csproj(),
      [WORKER_PROJECT]: csproj(),
      "tests/Acme.Api.Tests/Acme.Api.Tests.csproj": csproj(),
      "tools/Acme.Gen/Acme.Gen.csproj": csproj(),
    };
    // On the base, the solution doesn't list Acme.Core: the references reach it.
    const gone = plan(unreferenced, { onBase: { "Acme.sln": WITHOUT_CORE } });
    assert.equal(gone.outputs.mode, "impact", gone.outputs.reason);
    assert.equal(gone.jobs["test-core"], true, "on the base, src/Acme.Core is Acme.Core");
    isFull(plan({ ...unreferenced, "Acme.sln": WITHOUT_CORE }));
  });

  // A reference in build/Refs.props, which Acme.Worker or Acme.Core imports: the file belongs to no
  // component (test-build covers it), so editing it selects no workspace job by itself, and an
  // edge is the only reason a consumer's job runs.
  const REFS = "build/Refs.props";
  const refs = (target) =>
    `<Project>\n  <ItemGroup>\n${target ? `    <ProjectReference Include="$(MSBuildProjectDirectory)\\..\\${target}" />\n` : ""}  </ItemGroup>\n</Project>\n`;
  const importing = (project) =>
    fixture(project)
      .replace(/ *<ProjectReference [^\n]*\n/, "")
      .replace("</Project>", '  <Import Project="..\\..\\build\\Refs.props" />\n</Project>');
  const throughRefs = (project, target) => ({
    ".github/ci-kit.json": withConfig({ jobs: { ...JOBS, "test-build": { paths: ["build/**"] } } }),
    [project]: importing(project),
    [REFS]: refs(target),
  });
  const JOBS = JSON.parse(fixture(".github/ci-kit.json")).jobs;
  const CORE_REF = "Acme.Core\\Acme.Core.csproj";

  it("still runs the dependents' jobs when the pull request drops the references while changing the dependency", () => {
    const onBase = throughRefs(WORKER_PROJECT, CORE_REF);
    // Editing the references alone selects no workspace job: Acme.Worker's own files don't change.
    const alone = plan({ [REFS]: refs() }, { onBase });
    assert.equal(alone.outputs.mode, "impact", alone.outputs.reason);
    assert.equal(alone.jobs["test-worker"], false, alone.outputs.reason);
    const dropped = plan({ ...CORE, [REFS]: refs() }, { onBase });
    assert.equal(dropped.outputs.mode, "impact", dropped.outputs.reason);
    assert.equal(dropped.jobs["test-worker"], true, "Acme.Worker references Acme.Core on the base, and only there");
    // Without the reference on the base, the same change leaves test-worker out.
    const never = plan({ ...CORE, [REFS]: `${refs()}\n` }, { onBase: throughRefs(WORKER_PROJECT) });
    assert.equal(never.jobs["test-worker"], false, never.outputs.reason);
    // A dropped package name: Acme.Api edits its own project, so this only checks the plan stays impact.
    const unpackaged = plan({ ...GEN, [API_PROJECT]: csproj() });
    assert.equal(unpackaged.outputs.mode, "impact", unpackaged.outputs.reason);
    assert.equal(unpackaged.jobs["test-api"], true);
  });

  it("still runs test-core when the pull request adds a project inside Acme.Core", () => {
    const config = withConfig({ components: [{ adapter: "dotnet", include: ["tools/*", "src/Acme.Core/Plugins/*"] }] });
    const nested = plan(
      {
        "src/Acme.Core/Plugins/Decoy/Decoy.csproj": csproj(),
        "src/Acme.Core/Plugins/Decoy/Decoy.cs": "class Decoy { int v; }\n",
      },
      { onBase: { ".github/ci-kit.json": config, "src/Acme.Core/Plugins/Decoy/Decoy.cs": "class Decoy {}\n" } }
    );
    assert.equal(nested.outputs.mode, "impact", nested.outputs.reason);
    assert.equal(nested.jobs["test-core"], true, "on the base, src/Acme.Core/Plugins is part of Acme.Core");
  });

  it("adds a project's jobs when the pull request adds a reference to it", () => {
    // Acme.Core imports build/Refs.props, so the new reference leaves Acme.Core's files alone.
    const onBase = throughRefs("src/Acme.Core/Acme.Core.csproj");
    const before = plan(WORKER, { onBase });
    assert.equal(before.jobs["test-core"], false, before.outputs.reason);
    const added = plan({ ...WORKER, [REFS]: refs("Acme.Worker\\Acme.Worker.fsproj") }, { onBase });
    assert.equal(added.outputs.mode, "impact", added.outputs.reason);
    assert.equal(added.jobs["test-core"], true, "Acme.Core now references Acme.Worker, and only on the head");
  });

  it("plans full for a project only the pull request declares, or a root build file", () => {
    isFull(plan({ "tools/Acme.New/Acme.New.csproj": csproj(), "tools/Acme.New/Program.cs": "" }));
    isFull(plan({ ...WORKER, "Directory.Build.props": "<Project />\n" }));
    isFull(plan({ "global.json": '{ "sdk": { "version": "9.0.200" } }\n' }));
  });

  it("plans full when the base's project file doesn't parse, even if the pull request fixes it", () => {
    const broken = plan(
      { ...WORKER, [WORKER_PROJECT]: fixture(WORKER_PROJECT) },
      { onBase: { [WORKER_PROJECT]: "<Project>\n" } }
    );
    isFull(broken);
    assert.match(broken.outputs.reason, /Acme\.Worker\.fsproj \(not XML ci-kit can read/);
  });

  it("plans full when the pull request's project files hold what ci-kit can't read", () => {
    const property = fixture(API_PROJECT).replace("..\\Acme.Core\\Acme.Core.csproj", "$(CoreDir)\\Acme.Core.csproj");
    isFull(plan({ ...CORE, [API_PROJECT]: property }));
    const wildcard = fixture(API_PROJECT).replace("..\\Acme.Core\\Acme.Core.csproj", "..\\*\\*.csproj");
    isFull(plan({ ...CORE, [API_PROJECT]: wildcard }));
    isFull(plan({ ...CORE, [API_PROJECT]: `<!DOCTYPE Project>\n${fixture(API_PROJECT)}` }));
    const second = plan({
      ...CORE,
      "src/Acme.Core/Acme.Core.Extra.csproj": csproj(),
      [WORKER_PROJECT]: fixture(WORKER_PROJECT).replace("Acme.Core.csproj", "Acme.Core.Extra.csproj"),
    });
    isFull(second);
    assert.match(second.outputs.reason, /is in the same directory/);
  });
});

describe("ruby components on a pull request", () => {
  const { plan, withConfig } = planner("ruby");
  const fixture = (path) => readFileSync(join(ECOSYSTEMS, "ruby", path), "utf8");
  const CORE = {
    "gems/acme-core/lib/acme/core.rb": "module Acme\n  module Core\n    def self.answer = 43\n  end\nend\n",
  };
  const BILLING = { "engines/billing/lib/billing.rb": "module Acme\n  module Billing\n    RATE = 2\n  end\nend\n" };
  const BILLING_SPEC = "engines/billing/acme-billing.gemspec";
  const ADMIN_GEMFILE = "engines/admin/Gemfile";

  it("plans a change by its gem and every component that depends on it", () => {
    const core = plan(CORE);
    assert.equal(core.outputs.mode, "impact", core.outputs.reason);
    assert.deepEqual(core.jobs, { "test-core": true, "test-billing": true, "test-web": true, "test-rest": true });
    const billing = plan(BILLING);
    assert.equal(billing.outputs.mode, "impact", billing.outputs.reason);
    assert.deepEqual(billing.jobs, { "test-core": false, "test-billing": true, "test-web": true, "test-rest": true });
    const web = plan({ "apps/web/app/application.rb": "class Application\nend\n" });
    assert.equal(web.outputs.mode, "impact", web.outputs.reason);
    assert.deepEqual(web.jobs, { "test-core": false, "test-billing": false, "test-web": true, "test-rest": false });
  });

  it("still runs test-billing when the pull request renames the gem", () => {
    const renamed = plan({
      ...BILLING,
      [BILLING_SPEC]: fixture(BILLING_SPEC).replace('"acme-billing"', '"acme-billing2"'),
    });
    assert.equal(renamed.outputs.mode, "impact", renamed.outputs.reason);
    assert.equal(renamed.jobs["test-billing"], true, "the base's graph still calls engines/billing acme-billing");
  });

  it("still runs test-billing and test-core when the pull request deletes their gemspecs", () => {
    const billing = plan({ ...BILLING, [BILLING_SPEC]: null });
    assert.equal(billing.outputs.mode, "impact", billing.outputs.reason);
    assert.equal(billing.jobs["test-billing"], true, "on the base, engines/billing is acme-billing");
    assert.equal(billing.jobs["test-web"], true);
    const core = plan({ ...CORE, "gems/acme-core/acme-core.gemspec": null });
    isFull(core);
    assert.match(core.outputs.reason, /gems\/acme-core \(no gemspec where a Gemfile's path points/);
  });

  // A dependency in gemfiles/<gem>.rb, which the gem's own Gemfile evaluates: the file belongs to
  // no component (test-gemfiles covers it), so editing it selects no workspace job by itself, and
  // an edge is the only reason a dependent's job runs.
  const JOBS = JSON.parse(fixture(".github/ci-kit.json")).jobs;
  const DEPS = (gem) => `gemfiles/${gem}.rb`;
  const deps = (name) => (name ? `gem "${name}"\n` : "# No dependencies.\n");
  const throughGemfile = (dir, gem, name, gemspec = {}) => ({
    ".github/ci-kit.json": withConfig({ jobs: { ...JOBS, "test-gemfiles": { paths: ["gemfiles/**"] } } }),
    [`${dir}/Gemfile`]: `source "https://rubygems.org"\n\ngemspec\neval_gemfile "../../${DEPS(gem)}"\n`,
    [DEPS(gem)]: deps(name),
    ...gemspec,
  });
  // acme-billing's gemspec no longer names acme-core: only gemfiles/billing.rb can.
  const BILLING_NO_CORE = {
    [BILLING_SPEC]: fixture(BILLING_SPEC).replace('  s.add_dependency "acme-core", "~> 1.4"\n', ""),
  };

  it("still runs the dependents' jobs when the pull request drops the dependencies while changing the gem", () => {
    const onBase = throughGemfile("engines/billing", "billing", "acme-core", BILLING_NO_CORE);
    // Editing the dependencies alone selects no workspace job: acme-billing's own files don't change.
    const alone = plan({ [DEPS("billing")]: deps() }, { onBase });
    assert.equal(alone.outputs.mode, "impact", alone.outputs.reason);
    assert.equal(alone.jobs["test-billing"], false, alone.outputs.reason);
    const dropped = plan({ ...CORE, [DEPS("billing")]: deps() }, { onBase });
    assert.equal(dropped.outputs.mode, "impact", dropped.outputs.reason);
    assert.equal(dropped.jobs["test-billing"], true, "acme-billing depends on acme-core on the base, and only there");
    // Without the dependency on the base, the same change leaves test-billing out.
    const never = plan(
      { ...CORE, [DEPS("billing")]: `${deps()}\n` },
      { onBase: throughGemfile("engines/billing", "billing", undefined, BILLING_NO_CORE) }
    );
    assert.equal(never.outputs.mode, "impact", never.outputs.reason);
    assert.equal(never.jobs["test-billing"], false, never.outputs.reason);
  });

  it("still runs test-core when the pull request adds a gem inside acme-core", () => {
    const config = withConfig({ components: [{ adapter: "ruby", include: ["apps/*", "gems/acme-core/plugins/*"] }] });
    const nested = plan(
      {
        "gems/acme-core/plugins/decoy/decoy.gemspec": 'Gem::Specification.new "decoy" do |s|\nend\n',
        "gems/acme-core/plugins/decoy/lib/decoy.rb": "module Decoy\n  V = 1\nend\n",
      },
      { onBase: { ".github/ci-kit.json": config, "gems/acme-core/plugins/decoy/lib/decoy.rb": "module Decoy\nend\n" } }
    );
    assert.equal(nested.outputs.mode, "impact", nested.outputs.reason);
    assert.equal(nested.jobs["test-core"], true, "on the base, gems/acme-core/plugins is part of acme-core");
  });

  it("adds a gem's jobs when the pull request adds a dependency on it", () => {
    // acme-core evaluates gemfiles/core.rb, so the new dependency leaves acme-core's files alone.
    const onBase = throughGemfile("gems/acme-core", "core");
    const before = plan(BILLING, { onBase });
    assert.equal(before.outputs.mode, "impact", before.outputs.reason);
    assert.equal(before.jobs["test-core"], false, before.outputs.reason);
    const added = plan({ ...BILLING, [DEPS("core")]: deps("acme-billing") }, { onBase });
    assert.equal(added.outputs.mode, "impact", added.outputs.reason);
    assert.equal(added.jobs["test-core"], true, "acme-core now depends on acme-billing, and only on the head");
  });

  it("plans full for a gem only the pull request declares, or a root Bundler file", () => {
    isFull(
      plan({
        "engines/fresh/fresh.gemspec": 'Gem::Specification.new "fresh" do |s|\nend\n',
        "engines/fresh/lib/fresh.rb": "",
      })
    );
    isFull(plan({ ...BILLING, "Gemfile.lock": `${fixture("Gemfile.lock")}\n` }));
    isFull(plan({ ...BILLING, "gemfiles/tools.rb": 'gem "acme-lint", path: "../tools/acme-lint"\ngem "rack"\n' }));
    isFull(plan({ ...BILLING, ".bundle/config": '---\nBUNDLE_GEMFILE: "apps/web/Gemfile"\n' }));
  });

  it("plans full when the base's gemspec doesn't parse, even if the pull request fixes it", () => {
    const broken = plan(
      { ...BILLING, [BILLING_SPEC]: fixture(BILLING_SPEC) },
      { onBase: { [BILLING_SPEC]: 'Gem::Specification.new "acme-billing' } }
    );
    isFull(broken);
    assert.match(broken.outputs.reason, /acme-billing\.gemspec \(not Ruby ci-kit can read/);
  });

  it("plans full when the pull request's files hold what ci-kit can't read", () => {
    const computed = fixture(BILLING_SPEC).replace('s.add_dependency "acme-core"', "s.add_dependency CORE");
    isFull(plan({ ...CORE, [BILLING_SPEC]: computed }));
    const hidden = `require_relative "lib/deps"\n${fixture(BILLING_SPEC)}`;
    isFull(
      plan({
        ...CORE,
        [BILLING_SPEC]: hidden,
        "engines/billing/lib/deps.rb": "def deps(s) = s.add_dependency('acme-core')\n",
      })
    );
    isFull(plan({ ...CORE, [ADMIN_GEMFILE]: 'instance_eval File.read("../../Gemfile.shared")\n' }));
    isFull(
      plan({ ...CORE, [ADMIN_GEMFILE]: 'Dir["../../gems/*"].each { |dir| gem File.basename(dir), path: dir }\n' })
    );
  });
});

describe("docker components on a pull request", () => {
  const { plan, withConfig } = planner("docker");
  const fixture = (path) => readFileSync(join(ECOSYSTEMS, "docker", path), "utf8");
  const CORE = { "libs/core/core.go": "package core\n\nfunc Serve() { println(2) }\n" };
  const BASE = { "images/base/Dockerfile": `${fixture("images/base/Dockerfile")}RUN apk add --no-cache curl\n` };
  const API_DOCKERFILE = "services/api/Dockerfile";

  it("plans a change by the images that read it, and a base image by the images built on it", () => {
    const core = plan(CORE);
    assert.equal(core.outputs.mode, "impact", core.outputs.reason);
    assert.deepEqual(core.jobs, { "build-api": true, "build-base": false, "build-web": false, "build-rest": false });
    const ui = plan({ "libs/ui/button.js": 'export const button = () => "Button";\n' });
    assert.equal(ui.outputs.mode, "impact", ui.outputs.reason);
    assert.deepEqual(ui.jobs, { "build-api": false, "build-base": false, "build-web": true, "build-rest": false });
    const base = plan(BASE);
    assert.equal(base.outputs.mode, "impact", base.outputs.reason);
    assert.deepEqual(base.jobs, { "build-api": true, "build-base": true, "build-web": false, "build-rest": true });
    assert.match(base.outputs.reason, /\bmigrate\b/, "jobs/migrate is built FROM acme/base");
    assert.match(base.outputs.reason, /\bworker\b/, "worker is built FROM docker.io/acme/base:1.2");
  });

  it("still runs build-api when the pull request renames the service", () => {
    const renamed = plan({ ...CORE, "compose.yaml": fixture("compose.yaml").replace("  api:\n", "  api2:\n") });
    assert.equal(renamed.status, 0, renamed.stdout);
    assert.equal(renamed.jobs["build-api"], true, "the base's graph still calls libs/core api");
  });

  it("still runs build-api when the pull request drops the COPY or the FROM", () => {
    const copy = plan({
      ...CORE,
      [API_DOCKERFILE]: fixture(API_DOCKERFILE).replace("COPY libs/core ./libs/core\n", ""),
    });
    assert.equal(copy.outputs.mode, "impact", copy.outputs.reason);
    assert.equal(copy.jobs["build-api"], true, "on the base, api reads libs/core");
    const from = plan({
      ...BASE,
      [API_DOCKERFILE]: fixture(API_DOCKERFILE).replace("acme/base:latest", "alpine:3.20"),
    });
    assert.equal(from.outputs.mode, "impact", from.outputs.reason);
    assert.equal(from.jobs["build-api"], true, "on the base, api is built FROM acme/base");
  });

  it("plans full when the pull request deletes the Dockerfile a service builds", () => {
    const gone = plan({ ...CORE, [API_DOCKERFILE]: null });
    isFull(gone);
    assert.match(gone.outputs.reason, /services\/api\/Dockerfile/);
  });

  it("still runs build-api when the pull request adds an image inside a directory api reads", () => {
    const config = withConfig({ components: [{ adapter: "docker", include: ["jobs/*", "libs/core/*"] }] });
    const nested = plan(
      {
        "libs/core/plugins/Dockerfile": "FROM alpine:3.20\nCOPY plugin.go /plugin.go\n",
        "libs/core/plugins/plugin.go": "package plugins\n\nconst V = 2\n",
      },
      { onBase: { ".github/ci-kit.json": config, "libs/core/plugins/plugin.go": "package plugins\n" } }
    );
    assert.equal(nested.outputs.mode, "impact", nested.outputs.reason);
    assert.equal(nested.jobs["build-api"], true, "on the base, libs/core/plugins is part of api");
  });

  it("plans full for an image only the pull request declares, or a root build file", () => {
    isFull(plan({ "jobs/seed/Dockerfile": "FROM alpine:3.20\nCOPY seed.sql /seed.sql\n", "jobs/seed/seed.sql": "" }));
    isFull(plan({ ...CORE, ".dockerignore": `${fixture(".dockerignore")}libs/\n` }));
    isFull(plan({ ...CORE, "compose.override.yaml": "services:\n  api:\n    build:\n      context: ./libs\n" }));
  });

  it("plans full when the base's Compose file doesn't parse, even if the pull request fixes it", () => {
    const broken = plan(
      { ...CORE, "compose.yaml": fixture("compose.yaml") },
      { onBase: { "compose.yaml": "services:\n\tapi: {}\n" } }
    );
    isFull(broken);
    assert.match(broken.outputs.reason, /compose\.yaml \(not YAML ci-kit can read/);
  });

  it("plans full when the pull request's files hold what ci-kit can't read", () => {
    const compose = fixture("compose.yaml");
    isFull(plan({ ...CORE, "compose.yaml": `include:\n  - infra/compose.yaml\n${compose}` }));
    isFull(plan({ ...CORE, "compose.yaml": compose.replace("context: ./web", "context: ${WEB_DIR:-./web}") }));
    isFull(
      plan({
        ...CORE,
        "compose.yaml": compose.replace(
          "    build: ./services/worker\n",
          "    extends:\n      file: common.yaml\n      service: worker\n"
        ),
      })
    );
    isFull(plan({ ...CORE, [API_DOCKERFILE]: `# syntax=acme/frontend:1\n${fixture(API_DOCKERFILE)}` }));
    isFull(
      plan({
        ...CORE,
        [API_DOCKERFILE]: fixture(API_DOCKERFILE).replace("COPY libs/core", "ARG SRC=libs\nCOPY ${SRC}/core"),
      })
    );
    isFull(
      plan({
        ...CORE,
        [API_DOCKERFILE]: fixture(API_DOCKERFILE).replace("FROM acme/base:latest", "ARG BASE\nFROM ${BASE}"),
      })
    );
  });
});

describe("terraform components on a pull request", () => {
  const { plan, withConfig } = planner("terraform");
  const fixture = (path) => readFileSync(join(ECOSYSTEMS, "terraform", path), "utf8");
  const SUBNETS = {
    "modules/subnets/main.tf": fixture("modules/subnets/main.tf").replace("count      = 2", "count      = 3"),
  };
  const POLICY = { "modules/policies/s3-read.json": '{ "Version": "2012-10-17", "Statement": [] }\n' };
  const APP = "modules/app/main.tf";

  it("plans a change by its module and every module that calls it or reads its files", () => {
    const subnets = plan(SUBNETS);
    assert.equal(subnets.outputs.mode, "impact", subnets.outputs.reason);
    assert.deepEqual(subnets.jobs, { "plan-network": true, "plan-app": false, "plan-edge": true, "plan-rest": true });
    const policy = plan(POLICY);
    assert.equal(policy.outputs.mode, "impact", policy.outputs.reason);
    assert.deepEqual(policy.jobs, { "plan-network": false, "plan-app": true, "plan-edge": false, "plan-rest": true });
    const template = plan({ "modules/app/templates/user-data.sh.tpl": "#!/bin/sh\nexec /usr/local/bin/app\n" });
    assert.equal(template.outputs.mode, "impact", template.outputs.reason);
    assert.deepEqual(template.jobs, { "plan-network": false, "plan-app": true, "plan-edge": false, "plan-rest": true });
  });

  it("plans full for a change to the root module, which owns no file", () => {
    isFull(plan({ "variables.tf": fixture("variables.tf").replace("10.0.0.0/16", "10.2.0.0/16") }));
    isFull(plan({ ".terraform.lock.hcl": `${fixture(".terraform.lock.hcl")}\n` }));
  });

  it("still runs plan-app when the pull request drops the file() that reads the policy", () => {
    const dropped = plan({ ...POLICY, [APP]: fixture(APP).replace(/resource "aws_iam_policy"[^]*$/, "") });
    assert.equal(dropped.outputs.mode, "impact", dropped.outputs.reason);
    assert.equal(dropped.jobs["plan-app"], true, "on the base, modules/app reads modules/policies");
  });

  it("plans full when the pull request deletes a module a source points at", () => {
    const gone = plan({ "modules/subnets/README.md": "# subnets\n", "modules/subnets/main.tf": null });
    isFull(gone);
    assert.match(gone.outputs.reason, /modules\/subnets\/main\.tf \(no \.tf or \.tofu file where a module source/);
  });

  it("still runs plan-app when the pull request adds a module inside modules/app", () => {
    const config = withConfig({
      components: [{ adapter: "terraform", include: ["stacks/*", "modules/policies", "modules/app/*"] }],
    });
    const nested = plan(
      {
        "modules/app/templates/main.tf": 'output "tpl" {\n  value = "user-data.sh.tpl"\n}\n',
        "modules/app/templates/user-data.sh.tpl": "#!/bin/sh\nexec /usr/local/bin/app --debug\n",
      },
      { onBase: { ".github/ci-kit.json": config } }
    );
    assert.equal(nested.outputs.mode, "impact", nested.outputs.reason);
    assert.equal(nested.jobs["plan-app"], true, "on the base, modules/app/templates is part of modules/app");
  });

  it("plans full for a module only the pull request declares", () => {
    isFull(plan({ "stacks/staging/main.tf": 'module "network" {\n  source = "../../modules/network"\n}\n' }));
  });

  it("plans full when the base's HCL doesn't parse, even if the pull request fixes it", () => {
    const broken = plan(
      { ...SUBNETS, "modules/network/main.tf": fixture("modules/network/main.tf") },
      { onBase: { "modules/network/main.tf": 'resource "aws_vpc" "this" {\n' } }
    );
    isFull(broken);
    assert.match(broken.outputs.reason, /modules\/network\/main\.tf \(not HCL ci-kit can read/);
  });

  it("plans full when the pull request's files hold what ci-kit can't read", () => {
    isFull(plan({ ...SUBNETS, "main.tf": fixture("main.tf").replace('"./modules/app"', "var.app_source") }));
    isFull(
      plan({
        ...POLICY,
        [APP]: fixture(APP).replace('file("${path.module}/../policies/s3-read.json")', "file(var.policy)"),
      })
    );
    isFull(plan({ ...SUBNETS, "modules/subnets/override.tf.json": '{ "locals": {} }\n' }));
    isFull(
      plan({
        ...SUBNETS,
        "modules/network/main.tf": fixture("modules/network/main.tf").replace('"../subnets"', '"../../../subnets"'),
      })
    );
    isFull(
      plan({
        ...POLICY,
        [APP]: fixture(APP).replace("../policies/s3-read.json", "../../scripts/policy.json"),
        "scripts/policy.json": "{}\n",
      })
    );
  });
});
