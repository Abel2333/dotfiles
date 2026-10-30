import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { testChildEnv } from "./child-env.mjs";
import { createPlanAuthorization } from "../plan-authorization.mjs";
import {
  checkPlanGrantNativeWrite,
  createPlanGrant,
  gitCommonDirOf,
  readPlanGrantContext,
  validatePlanGrant,
  writePlanGrantContext,
} from "../plan-execution.mjs";

const EXTENSION_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const GUARD_PATH = path.join(EXTENSION_ROOT, "child-guard.ts");
const FIXED_CLOCK = () => "2026-01-01T00:00:00.000Z";

function git(cwd, args) {
  const result = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function fixture(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "plan-execution-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const storeDir = path.join(root, "store");
  fs.mkdirSync(storeDir, { mode: 0o700 });
  const projectRoot = path.join(root, "repo");
  fs.mkdirSync(path.join(projectRoot, "src"), { recursive: true });
  git(projectRoot, ["init", "--quiet"]);
  fs.writeFileSync(path.join(projectRoot, "tracked.txt"), "baseline\n");
  git(projectRoot, ["add", "."]);
  git(projectRoot, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "fixture"]);
  const brief = {
    workId: "scoped", projectRoot, scopeRevision: "1", title: "Scoped", objective: "Scoped writes",
    constraints: [], verification: ["node --test"],
    writeScopes: [{ path: path.join(projectRoot, "src"), type: "directory" }],
    deploymentTargets: [{ path: path.join(projectRoot, "deploy.txt"), type: "file" }],
    workspacePolicy: ["project", "worktree"],
  };
  const manager = createPlanAuthorization({ storeDir, confirm: async () => true, clock: FIXED_CLOCK });
  const request = { kind: "light", brief };
  return { root, storeDir, projectRoot, brief, manager, request };
}

test("grant references freeze the approved scope and exclude parent-only deployment targets", async t => {
  const f = fixture(t);
  const record = await f.manager.authorize(f.request);
  const grant = createPlanGrant(record, { mode: "project", cwd: f.projectRoot, sourceRoot: f.projectRoot, writableRoot: f.projectRoot }, f.storeDir);
  assert.equal(grant.key, record.reference.key);
  assert.equal(grant.decisionId, record.decisionId);
  assert.equal(grant.digest, record.digest);
  assert.deepEqual(grant.writeScopes, [{ path: path.join(f.projectRoot, "src"), type: "directory" }]);
  assert.equal(grant.gitCommonDir, gitCommonDirOf(f.projectRoot));
  assert.equal(Object.hasOwn(grant, "deploymentTargets"), false);
  assert.throws(() => validatePlanGrant({ ...grant, deploymentTargets: [] }), /schema/);
  assert.throws(() => validatePlanGrant({ ...grant, approved: true }), /schema/);
  assert.throws(() => createPlanGrant(record, { mode: "project", cwd: f.root, sourceRoot: f.root, writableRoot: f.root }, f.storeDir), /approved project/);
});

test("same-repository worktrees map relative paths; unrelated worktrees are rejected", async t => {
  const f = fixture(t);
  const record = await f.manager.authorize(f.request);
  const worktree = path.join(f.root, "linked");
  git(f.projectRoot, ["worktree", "add", "--detach", worktree, "HEAD"]);
  const grant = createPlanGrant(record, {
    mode: "worktree", cwd: worktree, sourceRoot: f.projectRoot, writableRoot: worktree,
    record: { mode: "worktree", path: worktree, sourceRoot: f.projectRoot, gitCommonDir: path.join(f.projectRoot, ".git") },
  }, f.storeDir);
  const runtime = path.join(f.root, "runtime");
  const contextPath = await writePlanGrantContext(runtime, { jobId: "job", role: "implementer", mode: "worktree", grant });
  const context = readPlanGrantContext(contextPath, runtime, {
    jobId: "job", role: "implementer", mode: "worktree", sourceRoot: f.projectRoot, writableRoot: worktree,
  });
  assert(context);
  assert.equal(await checkPlanGrantNativeWrite({ context, target: path.join(worktree, "src", "mapped.mjs"), tool: "write" }), null);
  assert.match(await checkPlanGrantNativeWrite({ context, target: path.join(worktree, "other.mjs"), tool: "write" }), /outside authorized scopes/);

  const projectGrant = createPlanGrant(record, {
    mode: "project", cwd: worktree, sourceRoot: worktree, writableRoot: worktree,
  }, f.storeDir);
  assert.equal(projectGrant.workspace, "worktree", "policy follows the actual checkout rather than the launch mode");
  const projectRuntime = path.join(f.root, "runtime-linked-project");
  const projectPath = await writePlanGrantContext(projectRuntime, { jobId: "project-job", role: "implementer", mode: "project", grant: projectGrant });
  const expectedProject = { jobId: "project-job", role: "implementer", mode: "project", sourceRoot: worktree, writableRoot: worktree };
  const projectContext = readPlanGrantContext(projectPath, projectRuntime, expectedProject);
  assert(projectContext);
  assert.equal(await checkPlanGrantNativeWrite({ context: projectContext, target: path.join(worktree, "src", "project.mjs"), tool: "write" }), null);
  const forgedPolicyRuntime = path.join(f.root, "runtime-policy");
  const forgedPolicyPath = await writePlanGrantContext(forgedPolicyRuntime, {
    jobId: "project-job", role: "implementer", mode: "project", grant: { ...projectGrant, workspace: "project" },
  });
  assert.equal(readPlanGrantContext(forgedPolicyPath, forgedPolicyRuntime, expectedProject), undefined);

  const other = path.join(f.root, "other-repo");
  fs.mkdirSync(other);
  git(other, ["init", "--quiet"]);
  fs.writeFileSync(path.join(other, "file"), "x");
  git(other, ["add", "."]);
  git(other, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "other"]);
  const forged = { ...grant, writableRoot: fs.realpathSync.native(other) };
  const forgedPath = await writePlanGrantContext(path.join(f.root, "runtime-other"), { jobId: "job", role: "implementer", mode: "worktree", grant: forged });
  const forgedContext = readPlanGrantContext(forgedPath, path.join(f.root, "runtime-other"), {
    jobId: "job", role: "implementer", mode: "worktree", sourceRoot: f.projectRoot, writableRoot: other,
  });
  assert(forgedContext);
  assert.match(await checkPlanGrantNativeWrite({ context: forgedContext, target: path.join(other, "src", "x"), tool: "write" }), /identity does not match/);
});

test("child native admission re-reads the record, excludes deployment targets and fails closed", async t => {
  const f = fixture(t);
  const record = await f.manager.authorize(f.request);
  const grant = createPlanGrant(record, { mode: "project", cwd: f.projectRoot, sourceRoot: f.projectRoot, writableRoot: f.projectRoot }, f.storeDir);
  const runtime = path.join(f.root, "runtime");
  const contextPath = await writePlanGrantContext(runtime, { jobId: "job", role: "implementer", mode: "project", grant });
  const identity = { jobId: "job", role: "implementer", mode: "project", sourceRoot: f.projectRoot, writableRoot: f.projectRoot };
  const context = readPlanGrantContext(contextPath, runtime, identity);
  assert.equal(await checkPlanGrantNativeWrite({ context, target: path.join(f.projectRoot, "src", "a.mjs"), tool: "edit" }), null);
  assert.match(await checkPlanGrantNativeWrite({ context, target: path.join(f.projectRoot, "other.mjs"), tool: "write" }), /outside authorized scopes/);
  assert.match(await checkPlanGrantNativeWrite({ context, target: path.join(f.projectRoot, "deploy.txt"), tool: "write" }), /outside authorized scopes/);
  fs.symlinkSync(f.root, path.join(f.projectRoot, "src", "link"));
  assert.match(await checkPlanGrantNativeWrite({ context, target: path.join(f.projectRoot, "src", "link", "x"), tool: "write" }), /Symlink/);
  fs.unlinkSync(path.join(f.projectRoot, "src", "link"));
  await f.manager.revoke(record.reference);
  assert.match(await checkPlanGrantNativeWrite({ context, target: path.join(f.projectRoot, "src", "a.mjs"), tool: "write" }), /No active authorization/);
  fs.writeFileSync(path.join(f.storeDir, `${grant.key}.json`), "{\"version\":1}");
  assert.match(await checkPlanGrantNativeWrite({ context, target: path.join(f.projectRoot, "src", "a.mjs"), tool: "write" }), /unavailable|record|Cannot read/);
});

test("a real Pi child enforces the propagated grant for native writes", async t => {
  const f = fixture(t);
  const record = await f.manager.authorize(f.request);
  const grant = createPlanGrant(record, { mode: "project", cwd: f.projectRoot, sourceRoot: f.projectRoot, writableRoot: f.projectRoot }, f.storeDir);
  const jobDir = path.join(f.root, "agent", "subagent-sessions", "child-guard");
  const runtime = path.join(jobDir, "runtime");
  fs.mkdirSync(runtime, { recursive: true });
  const contextPath = await writePlanGrantContext(runtime, { jobId: "child-guard", role: "implementer", mode: "project", grant });
  const output = path.join(f.root, "guard-result.json");
  const driver = path.join(f.root, "guard-driver.ts");
  fs.writeFileSync(driver, `
import * as fs from "node:fs";
import childGuard from ${JSON.stringify(GUARD_PATH)};
let handler;
childGuard({ on(name, fn) { if (name === "tool_call") handler = fn; } });
if (!handler) throw new Error("tool_call handler was not registered");
const root = ${JSON.stringify(f.projectRoot)};
const result = {};
result.inside = await handler({ toolName: "write", input: { path: "src/allowed.mjs" } }, { cwd: root });
result.outside = await handler({ toolName: "write", input: { path: "outside.mjs" } }, { cwd: root });
result.deploy = await handler({ toolName: "edit", input: { path: "deploy.txt" } }, { cwd: root });
result.shell = await handler({ toolName: "bash", input: { command: "node --test" } }, { cwd: root });
fs.writeFileSync(${JSON.stringify(output)}, JSON.stringify(result));
export default function() {}
`);
  const env = testChildEnv({
    PI_CODING_AGENT_DIR: path.join(f.root, "agent"),
    PI_OFFLINE: "1",
    PI_MULTI_AGENT_ROLE: "implementer",
    PI_MULTI_AGENT_MODE: "project",
    PI_MULTI_AGENT_JOB_ID: "child-guard",
    PI_MULTI_AGENT_SOURCE_ROOT: f.projectRoot,
    PI_MULTI_AGENT_WRITABLE_ROOT: f.projectRoot,
    PI_MULTI_AGENT_RUNTIME_ROOT: runtime,
    PI_PLAN_GRANT_CONTEXT_PATH: contextPath,
    PI_PLAN_GRANT_STORE_DIR: f.storeDir,
  });
  const run = () => {
    const child = spawnSync("pi", ["--no-extensions", "--extension", driver, "--list-models"], { env, encoding: "utf8", timeout: 30_000 });
    assert.equal(child.status, 0, child.stderr || child.stdout);
    return JSON.parse(fs.readFileSync(output, "utf8"));
  };
  const first = run();
  assert.equal(first.inside, undefined, "approved native path is admitted");
  assert.match(first.outside.reason, /Plan authorization denied|outside the assigned workspace/);
  assert.match(first.deploy.reason, /Plan authorization denied|outside authorized scopes/);
  assert.equal(first.shell, undefined, "shell execution keeps its existing separate contract");
  await f.manager.revoke(record.reference);
  const revoked = run();
  assert.match(revoked.inside.reason, /Plan authorization denied|No active authorization/);
});
