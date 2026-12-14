/**
 * The mutation gate of the MCP server (R17, #30). A tool that changes the repository runs only
 * when every one of these holds, checked in this order, and is refused at the first that doesn't:
 *
 * 1. Mutation is enabled on the server. No command-line flag enables it in this version, so no
 *    mutation tool is listed and a call to one is refused with "mutation is disabled"; only the
 *    tests construct a server with it enabled.
 * 2. The tool names an R15 capability (src/agent/taxonomy.mjs) whose mutation is `local`: the
 *    working tree. A remote mutation (a push, a pull request) and a write outside the tree are
 *    never served, and neither is a hard-denied capability.
 * 3. Every path argument the tool declares resolves inside the root (src/mcp/paths.mjs), through
 *    no symbolic link.
 * 4. The repository is in the state the caller expects: `expectedHead` is the full SHA of HEAD,
 *    and the working tree has no changed or untracked file.
 * 5. R15 allows the capability for those paths: `authorize` answers `{ decision: "allow" }`. The
 *    default asks `ci-kit agent authorize` (the token's identity, the default branch's grants),
 *    for the repository the server's environment names (`GITHUB_REPOSITORY`). Any other answer,
 *    or an error, refuses.
 *
 * This version ships no mutation tool (R16's drafting isn't part of it), so in practice the gate
 * refuses every call; it is here, and tested, so the first mutation tool can't skip it.
 */

import { runAgent } from "../agent/command.mjs";
import { capabilityOf, isHardDenied } from "../agent/taxonomy.mjs";
import { readOnlyGit } from "../release.mjs";
import { PathError, resolveInRoot } from "./paths.mjs";
import { captured } from "./tools.mjs";

const HEAD = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const REPOSITORY = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

/** Why the gate refused: `reason` is one of the steps above, for a client to tell them apart. */
export class GateError extends Error {
  constructor(reason, message) {
    super(message);
    this.reason = reason;
  }
}

/** The message for a mutation tool called on a server where mutation isn't enabled. */
export const mutationDisabled = (name) =>
  new GateError(
    "mutation-disabled",
    `mutation is disabled: ${name} changes the repository, and this version of the server serves no mutation tool`
  );

/**
 * The repository's state, read with git's read-only commands: `{ head, clean }`, `head` "" when
 * git can't say.
 */
export function repositoryState(root, { git = readOnlyGit(root) } = {}) {
  const head = git(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  const status = git(["status", "--porcelain=v1", "--untracked-files=normal"]);
  return {
    head: head.status === 0 ? head.stdout.trim() : "",
    clean: status.status === 0 && status.stdout.trim() === "",
  };
}

/**
 * R15's decision for `capability` on `paths`, from `ci-kit agent authorize --json`: the record's
 * `decision`, or "unknown" when there is no record.
 */
export async function authorizeWithAgent({ capability, paths, repository, root, env, deps = {} }) {
  const argv = ["authorize", "--action", capability, "--repository", repository];
  for (const path of paths) argv.push("--path", path);
  argv.push("--json");
  const { document } = await captured(runAgent, { argv, root, env, ...deps });
  return { decision: document?.authorization?.decision ?? "unknown" };
}

/**
 * Runs the gate for a call of `tool` with `args`: `{ paths }`, the path arguments resolved
 * (`{ name: path or [paths] }`), or throws a GateError. `authorize` and `state` replace the R15
 * decision and the git reads, for tests.
 */
export async function checkMutation(
  tool,
  args,
  { allowMutation = false, root, env = {}, authorize = authorizeWithAgent, state = repositoryState, deps } = {}
) {
  if (allowMutation !== true) throw mutationDisabled(tool.name);
  const capability = capabilityOf(tool.capability);
  if (isHardDenied(tool.capability) || capability?.mutation !== "local") {
    throw new GateError(
      "capability",
      `${tool.name} doesn't name a capability that changes only the working tree; the server serves no other mutation`
    );
  }
  const paths = {};
  const flat = [];
  for (const name of tool.pathArguments ?? []) {
    if (args[name] === undefined) continue;
    const values = Array.isArray(args[name]) ? args[name] : [args[name]];
    const resolved = [];
    for (const value of values) {
      try {
        resolved.push(resolveInRoot(root, value, { kind: "any" }).path);
      } catch (error) {
        if (error instanceof PathError) throw new GateError("path", `${name}: ${error.message}`);
        throw error;
      }
    }
    paths[name] = Array.isArray(args[name]) ? resolved : resolved[0];
    flat.push(...resolved);
  }
  if (typeof args.expectedHead !== "string" || !HEAD.test(args.expectedHead)) {
    throw new GateError(
      "repository-state",
      "expectedHead, the full SHA of the HEAD the change starts from, is required"
    );
  }
  let current;
  try {
    current = state(root);
  } catch {
    current = { head: "", clean: false };
  }
  if (current.head !== args.expectedHead) {
    throw new GateError("repository-state", "HEAD isn't expectedHead: the repository moved since the caller read it");
  }
  if (current.clean !== true) {
    throw new GateError("repository-state", "the working tree has changed or untracked files");
  }
  const repository = env.GITHUB_REPOSITORY ?? "";
  let decision = "unknown";
  if (REPOSITORY.test(repository)) {
    try {
      decision = (await authorize({ capability: tool.capability, paths: flat, repository, root, env, deps }))?.decision;
    } catch {
      decision = "unknown";
    }
  }
  if (decision !== "allow") {
    throw new GateError(
      "authorization",
      REPOSITORY.test(repository)
        ? `R15 doesn't allow ${tool.capability} for this change`
        : "GITHUB_REPOSITORY doesn't name the repository, so R15 can't decide"
    );
  }
  return { paths };
}
