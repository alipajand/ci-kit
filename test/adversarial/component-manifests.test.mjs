/**
 * Threat: with the `components` key, the docker and terraform adapters read files the pull
 * request can edit: Compose files, Dockerfiles and Terraform or OpenTofu modules. A hostile pull
 * request could point a build context, a `COPY`, a module source or a `file()` outside the
 * repository, put a symbolic link where a manifest or a module directory should be, or write a
 * manifest the adapter can't read, hoping the adapter guesses, follows the link, or drops the
 * component and its jobs.
 * Defence: the adapters read statically, through a reader that never follows a symbolic link
 * (src/adapters/reader.mjs). A path that leaves the repository, a link, and anything they can't
 * read is unknown, which plans `full`; a path outside the repository that names no file the pull
 * request can change (an absolute `file("/etc/hosts")`) adds nothing. On a pull request the
 * base's graph is read too, so fixing the base's broken file on the head doesn't narrow the plan.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { checkoutReader, commitReader, scanAdapter } from "../../src/adapters/index.mjs";
import { pr, pullRequestCheckout, run } from "../cli.mjs";
import { migratedFixture } from "../helpers.mjs";

const ECOSYSTEMS = migratedFixture("ecosystems");
const ENV = { GITHUB_EVENT_NAME: "pull_request" };

const plan = (ecosystem, changes, options = {}) => {
  const { root, base, head } = pullRequestCheckout(changes, { ...options, fixture: join(ECOSYSTEMS, ecosystem) });
  return run("plan", root, { payload: pr(base, head), env: ENV });
};
const isFull = (result, reason) => {
  assert.equal(result.status, 0, result.stdout);
  assert.equal(result.outputs.mode, "full", result.outputs.reason);
  assert.match(result.outputs.reason, reason);
};

/** The fixture as a git repository whose head replaces `links` (path → target) with symbolic links. */
function withLinks(ecosystem, links) {
  const root = mkdtempSync(join(tmpdir(), "ci-kit-links-"));
  cpSync(join(ECOSYSTEMS, ecosystem), root, { recursive: true });
  for (const [path, target] of Object.entries(links)) {
    rmSync(join(root, path), { recursive: true, force: true });
    symlinkSync(target, join(root, path));
  }
  const git = (...args) =>
    execFileSync(
      "git",
      ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args],
      {
        cwd: root,
        encoding: "utf8",
      }
    ).trim();
  git("init", "-q");
  git("add", ".");
  git("commit", "-qm", "links");
  return { root, sha: git("rev-parse", "HEAD") };
}
const include = { docker: ["jobs/*"], terraform: ["stacks/*", "modules/policies"] };
const unknownIn = (ecosystem, reader) =>
  scanAdapter(ecosystem, reader, { include: include[ecosystem] }).unknown.map((item) => `${item.dir}: ${item.reason}`);

describe("adversarial: docker and terraform manifests", () => {
  const CORE = { "libs/core/core.go": "package core\n\nfunc Serve() { println(3) }\n" };
  const SUBNETS = { "modules/subnets/outputs.tf": 'output "count" {\n  value = 2\n}\n' };

  it("plans full when a build context, a COPY or a Dockerfile leaves the repository", () => {
    const service = (build) => `services:\n  api:\n    build:\n${build}`;
    isFull(
      plan("docker", { ...CORE, "compose.yaml": service("      context: ../../etc\n") }),
      /outside the repository/
    );
    isFull(
      plan("docker", {
        ...CORE,
        "compose.yaml": service("      context: web\n      dockerfile: ../../../Dockerfile\n"),
      }),
      /outside the repository/
    );
    isFull(
      plan("docker", {
        ...CORE,
        "services/api/Dockerfile": "FROM alpine\nCOPY ../../etc/passwd /p\nCOPY libs/core /c\n",
      }),
      /a source outside the context/
    );
  });

  it("plans full when a module source or a file read leaves the repository's modules", () => {
    isFull(
      plan("terraform", {
        ...SUBNETS,
        "modules/network/main.tf": 'module "subnets" {\n  source = "../../../../subnets"\n}\n',
      }),
      /is outside the repository/
    );
    isFull(
      plan("terraform", {
        ...SUBNETS,
        "modules/app/main.tf": 'locals {\n  key = file("${path.module}/../../secrets/key.pem")\n}\n',
        "secrets/key.pem": "x\n",
      }),
      /reads "\.\/\.\.\/\.\.\/secrets\/key\.pem" outside every module/
    );
  });

  it("never follows a symbolic link, in the checkout or at a commit", () => {
    const docker = withLinks("docker", { "services/api/Dockerfile": "/etc/hosts", "libs/ui": "/etc" });
    const terraform = withLinks("terraform", {
      "modules/subnets/main.tf": "/etc/hosts",
      "modules/policies": "../../../etc",
    });
    for (const reader of [checkoutReader(docker.root), commitReader(docker.root, docker.sha)]) {
      const unknown = unknownIn("docker", reader).join("\n");
      assert.match(unknown, /services\/api\/Dockerfile is (?:or passes through )?a symbolic link/);
      assert.match(unknown, /libs\/ui/);
    }
    for (const reader of [checkoutReader(terraform.root), commitReader(terraform.root, terraform.sha)]) {
      const unknown = unknownIn("terraform", reader).join("\n");
      assert.match(unknown, /modules\/subnets: a module file that is a symbolic link/);
      assert.match(unknown, /modules\/policies/);
    }
  });

  it("plans full for a manifest it can't read, on the head or only on the base", () => {
    isFull(
      plan("docker", { ...CORE, "compose.yaml": "services:\n  api: [\n" }),
      /compose\.yaml \(not YAML ci-kit can read/
    );
    isFull(
      plan("docker", CORE, { onBase: { "services/api/Dockerfile": "FROM alpine\nRUN <<EOF\nmake\n" } }),
      /services\/api\/Dockerfile \(a heredoc \(<<EOF\) that isn't closed/
    );
    isFull(
      plan("terraform", { ...SUBNETS, "modules/subnets/main.tf": 'resource "x" "y" {\n' }),
      /not HCL ci-kit can read/
    );
    isFull(
      plan("terraform", SUBNETS, { onBase: { "modules/subnets/extra.tf": 'locals {\n  a = "unclosed\n}\n' } }),
      /modules\/subnets\/extra\.tf \(not HCL ci-kit can read/
    );
  });

  it("adds nothing for a path outside the repository that no pull request can change", () => {
    const outside = plan("terraform", {
      "modules/app/main.tf":
        'locals {\n  hosts = file("/etc/hosts")\n  up = file("${path.module}/../../../outside.txt")\n}\n',
    });
    assert.equal(outside.status, 0, outside.stdout);
    assert.equal(outside.outputs.mode, "impact", outside.outputs.reason);
  });
});
