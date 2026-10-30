import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { testChildEnv } from "./child-env.mjs";
import { createPlanAuthorization } from "../plan-authorization.mjs";
import { createPlanGrant } from "../plan-execution.mjs";
import { initializeControl, readControl } from "../control.mjs";
import { procStartToken } from "../lease.mjs";

const EXTENSION_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const SUPERVISOR_PATH = path.join(EXTENSION_ROOT, "supervisor.mjs");
const JOBS_PATH = path.join(EXTENSION_ROOT, "jobs.ts");
const PLAN_AUTH_PATH = path.join(EXTENSION_ROOT, "plan-authorization.mjs");
const INDEX_PATH = path.join(EXTENSION_ROOT, "index.ts");
const FIXED_CLOCK = () => "2026-01-01T00:00:00.000Z";

async function waitFor(check, timeout = 20_000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() >= deadline) throw new Error("Timed out waiting for a real process handshake");
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

function processAlive(pid) {
  try {
    const raw = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    return raw.slice(raw.lastIndexOf(")") + 2).trim().split(/\s+/)[0] !== "Z";
  } catch {
    return false;
  }
}

/**
 * Start a production supervisor with an offline long-running child.
 *
 * This is a real detached supervisor and real process group, not a parent
 * memory stub, so revocation and stop proof are exercised across processes.
 */
async function startOwnedFixture(t, options) {
  const now = new Date().toISOString();
  const jobDir = path.join(options.agentDir, "subagent-sessions", options.id);
  const sessionDir = path.join(jobDir, "sessions");
  fs.mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
  const marker = path.join(jobDir, "child.pid");
  const job = {
    version: 1, id: options.id, agent: "implementer", task: "Owned work", summary: "Owned work",
    mode: "project", model: "test/model", state: "queued", cwd: options.projectRoot,
    sourceRoot: options.projectRoot, jobDir, sessionDir, createdAt: now, updatedAt: now,
    transport: "json", interruptCapability: 1,
    ...(options.planGrant ? { planGrant: options.planGrant } : {}),
  };
  fs.writeFileSync(path.join(jobDir, "job.json"), `${JSON.stringify(job)}\n`);
  fs.writeFileSync(path.join(jobDir, "live.json"), JSON.stringify({
    jobId: job.id, state: "queued", updatedAt: now, lastEventAt: now, activitySeq: 0, activity: "queued",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
  }));
  fs.writeFileSync(path.join(jobDir, "launch.json"), JSON.stringify({
    jobId: job.id, transport: "json", command: process.execPath,
    args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(marker)},String(process.pid));setInterval(()=>{},1000);`, "--", "--session-id", job.id],
    cwd: options.projectRoot, env: {},
  }));
  initializeControl(jobDir, job.id);
  const log = fs.openSync(path.join(jobDir, "supervisor.log"), "a", 0o600);
  const supervisor = spawn(process.execPath, [SUPERVISOR_PATH, jobDir], {
    detached: true, stdio: ["ignore", log, log],
    env: testChildEnv({ PI_CODING_AGENT_DIR: options.agentDir, PI_OFFLINE: "1" }),
  });
  await new Promise((resolve, reject) => { supervisor.once("spawn", resolve); supervisor.once("error", reject); });
  const supervisorStartToken = await waitFor(() => procStartToken(supervisor.pid));
  fs.writeFileSync(path.join(jobDir, "process.json"), JSON.stringify({
    jobId: job.id, supervisorPid: supervisor.pid, supervisorStartToken, phase: "supervisor", updatedAt: now,
  }));
  fs.writeFileSync(path.join(jobDir, "launch.ready"), "ready\n");
  await waitFor(() => fs.existsSync(marker)).catch(error => {
    const logs = (() => { try { return fs.readFileSync(path.join(jobDir, "supervisor.log"), "utf8"); } catch { return "(no log)"; } })();
    const evidence = (() => { try { return fs.readdirSync(jobDir).join(","); } catch { return "(no dir)"; } })();
    const read = name => { try { return fs.readFileSync(path.join(jobDir, name), "utf8"); } catch { return "(missing)"; } };
    throw new Error(`${error.message}; supervisor: ${logs}; files: ${evidence}; activity: ${read("activity.jsonl")}; live: ${read("live.json")}; jobState: ${read("job.json")}`);
  });
  const childPid = Number(fs.readFileSync(marker, "utf8"));
  await waitFor(() => {
    try { return JSON.parse(fs.readFileSync(path.join(jobDir, "job.json"), "utf8")).state === "running"; } catch { return false; }
  });
  fs.closeSync(log);
  t.after(async () => {
    try { process.kill(supervisor.pid, "SIGKILL"); } catch {}
    try { process.kill(-childPid, "SIGKILL"); } catch {}
    try { process.kill(childPid, "SIGKILL"); } catch {}
  });
  return {
    jobDir, supervisorPid: supervisor.pid, childPid,
    job: () => JSON.parse(fs.readFileSync(path.join(jobDir, "job.json"), "utf8")),
    control: () => readControl(jobDir),
  };
}

function runRevoker(t, options) {
  const driver = path.join(options.root, `revoker-${options.mode}.ts`);
  const output = path.join(options.root, `revoker-${options.mode}.json`);
  fs.writeFileSync(driver, `
import * as fs from "node:fs";
import { createPlanAuthorization } from ${JSON.stringify(PLAN_AUTH_PATH)};
import { collectGrantJobs, getJobSnapshot, stopGrantJobs } from ${JSON.stringify(JOBS_PATH)};
const output = ${JSON.stringify(output)};
try {
  const manager = createPlanAuthorization({ storeDir: ${JSON.stringify(options.storeDir)} });
  await manager.revoke({ key: ${JSON.stringify(options.key)} });
  const result = { state: (await manager.status({ key: ${JSON.stringify(options.key)} })).state, jobs: [], stopped: [], unconfirmed: [] };
  if (${JSON.stringify(options.mode)} === "stop") {
    for (const job of await collectGrantJobs(${JSON.stringify(options.key)})) {
      const before = await getJobSnapshot(job.id);
      result.jobs.push({ id: job.id, state: before.job.state });
    }
    const stops = await stopGrantJobs(${JSON.stringify(options.key)});
    result.stopped = stops.stopped;
    result.unconfirmed = stops.unconfirmed;
  }
  fs.writeFileSync(output, JSON.stringify({ ok: true, result }));
} catch (error) { fs.writeFileSync(output, JSON.stringify({ error: String(error.stack || error) })); }
export default function() {}
`);
  const child = spawnSync("pi", ["--no-extensions", "--extension", driver, "--list-models"], {
    env: testChildEnv({ PI_CODING_AGENT_DIR: options.agentDir, PI_OFFLINE: "1" }),
    encoding: "utf8", timeout: 60_000,
  });
  assert.equal(child.error, undefined, String(child.error));
  assert.equal(child.status, 0, child.stderr || child.stdout);
  const evidence = JSON.parse(fs.readFileSync(output, "utf8"));
  if (evidence.error) throw new Error(evidence.error);
  return evidence.result;
}

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "plan-revocation-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const agentDir = path.join(root, "agent");
  const storeDir = path.join(root, "store");
  fs.mkdirSync(storeDir, { mode: 0o700 });
  const projectRoot = path.join(root, "repo");
  fs.mkdirSync(path.join(projectRoot, "src"), { recursive: true });
  const git = args => {
    const result = spawnSync("git", ["-C", projectRoot, ...args], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  };
  git(["init", "--quiet"]);
  fs.writeFileSync(path.join(projectRoot, "tracked.txt"), "baseline\n");
  git(["add", "."]);
  git(["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "fixture"]);
  const brief = {
    workId: "revoked-work", projectRoot, scopeRevision: "1", title: "Revoked work", objective: "Stop owned execution",
    constraints: [], verification: ["node --test"], writeScopes: [{ path: path.join(projectRoot, "src"), type: "directory" }],
    deploymentTargets: [], workspacePolicy: ["project"],
  };
  return { root, agentDir, storeDir, projectRoot, brief };
}

test("a separate process closes admission and an owned supervisor observes the closure", async t => {
  const f = setup(t);
  const manager = createPlanAuthorization({ storeDir: f.storeDir, confirm: async () => true, clock: FIXED_CLOCK });
  const record = await manager.authorize({ kind: "light", brief: f.brief });
  const grant = createPlanGrant(record, { mode: "project", cwd: f.projectRoot, sourceRoot: f.projectRoot, writableRoot: f.projectRoot }, f.storeDir);
  const owned = await startOwnedFixture(t, { agentDir: f.agentDir, projectRoot: f.projectRoot, id: "owned-grant-job", planGrant: grant });
  assert.equal(processAlive(owned.childPid), true);

  const result = runRevoker(t, { root: f.root, agentDir: f.agentDir, storeDir: f.storeDir, key: grant.key, mode: "record" });
  assert.equal(result.state, "revoked");
  assert.deepEqual(result.jobs, [], "record-only revoke does not need parent memory");

  const terminal = await waitFor(() => {
    const job = owned.job();
    if (!["aborted", "failed", "completed", "orphaned"].includes(job.state)) return undefined;
    const control = owned.control();
    return control.stopSeal ? { job, control } : undefined;
  });
  assert.equal(terminal.job.state, "aborted");
  assert.equal(terminal.control.admission, "closed");
  assert.equal(processAlive(owned.childPid), false, "the supervised child was stopped");
});

test("revocation stops only jobs associated with that grant and leaves unrelated process ownership running", async t => {
  const f = setup(t);
  const manager = createPlanAuthorization({ storeDir: f.storeDir, confirm: async () => true, clock: FIXED_CLOCK });
  const record = await manager.authorize({ kind: "light", brief: f.brief });
  const grant = createPlanGrant(record, { mode: "project", cwd: f.projectRoot, sourceRoot: f.projectRoot, writableRoot: f.projectRoot }, f.storeDir);
  const owned = await startOwnedFixture(t, { agentDir: f.agentDir, projectRoot: f.projectRoot, id: "associated-job", planGrant: grant });
  const unrelated = await startOwnedFixture(t, { agentDir: f.agentDir, projectRoot: f.projectRoot, id: "unrelated-job" });

  const result = runRevoker(t, { root: f.root, agentDir: f.agentDir, storeDir: f.storeDir, key: grant.key, mode: "stop" });
  assert.equal(result.state, "revoked");
  assert.deepEqual(result.jobs.map(job => job.id), ["associated-job"], JSON.stringify(result));
  assert.deepEqual(result.stopped, ["associated-job"], JSON.stringify(result));
  assert.deepEqual(result.unconfirmed, [], JSON.stringify(result));

  await waitFor(() => {
    if (!["aborted", "failed", "completed", "orphaned"].includes(owned.job().state)) return false;
    return Boolean(owned.control().stopSeal);
  });
  assert.equal(owned.control().admission, "closed");
  assert.equal(processAlive(owned.childPid), false);

  assert.equal(unrelated.job().state, "running");
  assert.equal(processAlive(unrelated.childPid), true, "an unrelated owned execution continues");
});

/**
 * Exercise the public completion command against real retained supervisors.
 *
 * The driver reuses an already approved scope without a window, verifies that
 * this family's live execution blocks completion, stops only that family, and
 * then completes while the unrelated family keeps running.
 */
function runCompletionDriver(t, options) {
  const driver = path.join(options.root, "completion-driver.ts");
  const output = path.join(options.root, "completion-result.json");
  fs.writeFileSync(driver, `
import * as fs from "node:fs";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createMultiAgent } from ${JSON.stringify(INDEX_PATH)};
import { collectGrantJobs, stopGrantJobs } from ${JSON.stringify(JOBS_PATH)};
const output = ${JSON.stringify(output)};
try {
  const session = SessionManager.inMemory(${JSON.stringify(options.projectRoot)});
  const tools = new Map(), commands = new Map();
  let selects = 0;
  const ui = { async select() { selects += 1; return "Approve"; }, async editor() { throw new Error("unexpected editor"); }, notify() {}, setStatus() {}, setWidget() {} };
  const ctx = { cwd: ${JSON.stringify(options.projectRoot)}, hasUI: true, mode: "tui", sessionManager: session, isIdle: () => true, hasPendingMessages: () => false, model: { provider: "test", id: "parent" }, ui };
  createMultiAgent({ on() {}, registerTool(tool) { tools.set(tool.name, tool); }, registerCommand(name, command) { commands.set(name, command); }, appendEntry() {} }, {
    findAgent(agent) { return { name: agent, description: "fixture", systemPrompt: "fixture", filePath: "fixture" }; },
    async hasActiveFeasibilityJob() { return false; }, async acquireFeasibilityLease() { return undefined; },
    async acquireImplementerLeases() { return []; },
    async prepareWorkspace(mode, cwd) { return { mode, cwd, sourceRoot: ${JSON.stringify(options.projectRoot)}, writableRoot: ${JSON.stringify(options.projectRoot)} }; },
    async releasePreparedWorkspaceLease() {}, async releaseUnstartedLeases() {}, async releaseUnstartedLease() {},
  });
  const result = { windows: 0, associated: [], rejected: false, stopped: [], unconfirmed: [], completed: false };
  await tools.get("agent_task_authorize").execute("call", ${JSON.stringify(options.brief)}, undefined, undefined, ctx);
  result.windows = selects;
  result.associated = (await collectGrantJobs(${JSON.stringify(options.familyKey)})).map(job => job.id);
  try { await commands.get("agent-task").handler("complete", ctx); } catch (error) { result.rejected = /active or unconfirmed/.test(String(error)); }
  const stops = await stopGrantJobs(${JSON.stringify(options.familyKey)});
  result.stopped = stops.stopped; result.unconfirmed = stops.unconfirmed;
  await commands.get("agent-task").handler("complete", ctx);
  result.completed = true;
  fs.writeFileSync(output, JSON.stringify({ ok: true, result }));
} catch (error) { fs.writeFileSync(output, JSON.stringify({ error: String(error.stack || error) })); }
export default function() {}
`);
  const child = spawnSync("pi", ["--no-extensions", "--extension", driver, "--list-models"], {
    env: testChildEnv({ PI_CODING_AGENT_DIR: options.agentDir, PI_OFFLINE: "1" }),
    encoding: "utf8", timeout: 120_000,
  });
  assert.equal(child.error, undefined, String(child.error));
  assert.equal(child.status, 0, child.stderr || child.stdout);
  assert.ok(fs.existsSync(output), child.stderr || child.stdout);
  const evidence = JSON.parse(fs.readFileSync(output, "utf8"));
  if (evidence.error) throw new Error(evidence.error);
  return evidence.result;
}

test("completion waits for this family's execution and leaves another family running", async t => {
  const f = setup(t);
  const agentDir = path.join(f.root, "agent");
  const storeDir = path.join(agentDir, "multi-agent", "plan-approvals");
  fs.mkdirSync(storeDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(storeDir, 0o700);
  const projectRoot = fs.realpathSync.native(f.projectRoot);
  const briefFor = workId => ({
    ...f.brief, workId, projectRoot,
    writeScopes: f.brief.writeScopes.map(scope => ({ ...scope, path: fs.realpathSync.native(scope.path) })),
  });
  const manager = createPlanAuthorization({ storeDir, confirm: async () => true, clock: FIXED_CLOCK });
  const first = await manager.authorize({ kind: "light", brief: briefFor("complete-first") });
  const other = await manager.authorize({ kind: "light", brief: { ...briefFor("complete-other"), objective: "Other owned work" } });
  const grantFor = record => createPlanGrant(record, { mode: "project", cwd: projectRoot, sourceRoot: projectRoot, writableRoot: projectRoot }, storeDir);
  const associated = await startOwnedFixture(t, { agentDir, projectRoot, id: "complete-associated", planGrant: grantFor(first) });
  const unrelated = await startOwnedFixture(t, { agentDir, projectRoot, id: "complete-unrelated", planGrant: grantFor(other) });
  assert.equal(processAlive(associated.childPid), true);
  assert.equal(processAlive(unrelated.childPid), true);

  const result = runCompletionDriver(t, { root: f.root, agentDir, projectRoot, brief: briefFor("complete-first"), familyKey: first.familyReference.key });
  assert.equal(result.windows, 0, "an active grant is reused without another window");
  assert.deepEqual(result.associated, ["complete-associated"]);
  assert.equal(result.rejected, true, "the associated live execution blocks completion");
  assert.deepEqual(result.stopped, ["complete-associated"]);
  assert.deepEqual(result.unconfirmed, []);
  assert.equal(result.completed, true);

  assert.equal(unrelated.job().state, "running");
  assert.equal(processAlive(unrelated.childPid), true, "another family's execution keeps running");
});

test("family revocation reaches jobs bound to an earlier approved revision", async t => {
  const f = setup(t);
  const agentDir = path.join(f.root, "agent");
  const storeDir = path.join(agentDir, "multi-agent", "plan-approvals");
  fs.mkdirSync(storeDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(storeDir, 0o700);
  const projectRoot = fs.realpathSync.native(f.projectRoot);
  const added = path.join(projectRoot, "docs");
  fs.mkdirSync(added, { recursive: true });
  const brief = {
    ...f.brief,
    projectRoot,
    writeScopes: f.brief.writeScopes.map(scope => ({ ...scope, path: fs.realpathSync.native(scope.path) })),
  };
  const manager = createPlanAuthorization({ storeDir, confirm: async () => true, clock: FIXED_CLOCK });
  const first = await manager.authorize({ kind: "light", brief });
  const second = await manager.authorize({ kind: "light", brief: { ...brief, scopeRevision: "2", writeScopes: [...brief.writeScopes, { path: added, type: "directory" }] } });
  assert.notEqual(first.reference.key, second.reference.key);
  assert.equal(first.familyReference.key, second.familyReference.key);
  const grantFor = record => createPlanGrant(record, { mode: "project", cwd: projectRoot, sourceRoot: projectRoot, writableRoot: projectRoot }, storeDir);
  const earlier = await startOwnedFixture(t, { agentDir, projectRoot, id: "revision-one-job", planGrant: grantFor(first) });
  const later = await startOwnedFixture(t, { agentDir, projectRoot, id: "revision-two-job", planGrant: grantFor(second) });
  const unrelated = await startOwnedFixture(t, { agentDir, projectRoot, id: "revision-unrelated-job" });
  // Approving a new revision does not stop the earlier in-flight execution.
  assert.equal(earlier.job().state, "running");
  assert.equal(processAlive(earlier.childPid), true);

  const result = runRevoker(t, { root: f.root, agentDir, storeDir, key: first.familyReference.key, mode: "stop" });
  assert.equal(result.state, "revoked");
  assert.deepEqual([...result.jobs.map(job => job.id)].sort(), ["revision-one-job", "revision-two-job"]);
  assert.deepEqual([...result.stopped].sort(), ["revision-one-job", "revision-two-job"], JSON.stringify(result));
  assert.deepEqual(result.unconfirmed, []);
  for (const fixture of [earlier, later]) {
    await waitFor(() => {
      if (!["aborted", "failed", "completed", "orphaned"].includes(fixture.job().state)) return false;
      return Boolean(fixture.control().stopSeal);
    });
    assert.equal(fixture.control().admission, "closed");
    assert.equal(processAlive(fixture.childPid), false);
  }
  assert.equal(unrelated.job().state, "running");
  assert.equal(processAlive(unrelated.childPid), true);
});
