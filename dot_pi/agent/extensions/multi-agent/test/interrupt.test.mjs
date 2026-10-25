import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { rpcFixture, watchUntil } from "./rpc-fixture.mjs";
import { readControl, requestInterrupt, withControl } from "../control.mjs";
import { executionProof, inspectExecution } from "../execution.mjs";
import { resolveApprovalRequest, waitForApprovalResponse } from "../../security/approval.ts";

const extension = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
function publicCall(f, body) {
  const output = path.join(f.root, "interrupt-result.json");
  const script = path.join(f.root, "interrupt-driver.ts");
  fs.writeFileSync(script, `
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import childGuard from ${JSON.stringify(path.join(extension, "child-guard.ts"))};
import { createMultiAgent } from ${JSON.stringify(path.join(extension, "index.ts"))};
import { getJobSnapshot, getJobSnapshotReadOnly, cleanupJob, abortJob, acquireImplementerLeases, acquireFeasibilityLease } from ${JSON.stringify(path.join(extension, "jobs.ts"))};
import { transferLease, leaseReference } from ${JSON.stringify(path.join(extension, "lease.mjs"))};
import { collectBranchDelegation } from ${JSON.stringify(path.join(extension, "parent-guard.mjs"))};
export default async function() {
try {
const jobDir = ${JSON.stringify(f.jobDir)};
const source = JSON.parse(fs.readFileSync(path.join(jobDir, 'job.json'), 'utf8'));
const manager = SessionManager.inMemory(${JSON.stringify(f.root)});
const ctx = { cwd: ${JSON.stringify(f.root)}, hasUI: false, sessionManager: manager };
const tools = new Map();
createMultiAgent({ on() {}, registerTool(t) { tools.set(t.name, t); }, registerCommand() {}, appendEntry(type, data) { manager.appendCustomEntry(type, data); } });
const call = (name, value) => tools.get(name).execute('call', value, undefined, undefined, ctx);
const retain = (name = 'subagent_start') => manager.appendMessage({ role: 'toolResult', toolCallId: 'launch', toolName: name, content: [], isError: false, timestamp: 1, details: { action: 'start', jobs: [{ job: source }] } });
${body}
fs.writeFileSync(${JSON.stringify(output)}, JSON.stringify({ ok: true }));
} catch(error) { fs.writeFileSync(${JSON.stringify(output)}, JSON.stringify({ error: String(error.stack || error) })); }
}`);
  const result = spawnSync("pi", ["--no-extensions", "--extension", script, "--list-models"], {
    env: { ...f.env, PI_MULTI_AGENT_ROLE: "", PI_MULTI_AGENT_CONTROL_DIR: "" }, encoding: "utf8", timeout: 20000,
  });
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert(fs.existsSync(output), result.stderr + result.stdout);
  const evidence = JSON.parse(fs.readFileSync(output, "utf8"));
  assert.equal(evidence.error, undefined, evidence.error);
}

for (const role of ["scout", "reviewer", "implementer", "feasibility"]) {
  test(`public interrupt: ${role} cooperates through installed Pi, retains partial artifacts without automatic resume`, { timeout: 20000 }, async t => {
    const f = await rpcFixture(t, { control: true, cooperative: true, role });
    await f.wait("tool-entered");
    fs.writeFileSync(path.join(f.root, "partial-work"), "keep");
    publicCall(f, `
      assert.equal(tools.get('subagent_interrupt').parameters.additionalProperties, false);
      retain('subagent_interrupt');
      await assert.rejects(call('subagent_interrupt', { jobId: source.id }), /owned/);
      retain();
      for (const extra of [{ pid: 1 }, { signal: 'SIGKILL' }, { task: 'new' }, { model: 'new' }, { path: '/' }]) {
        await assert.rejects(call('subagent_interrupt', { jobId: source.id, ...extra }), /fixed interrupt/);
      }
      await call('agent_goal_set', { goalId: 'stop-goal', objective: 'Stop', constraints: [], requirements: [{ id: 'AC-1', description: 'Stop' }] });
      const jobPath = path.join(jobDir, 'job.json');
      fs.writeFileSync(jobPath, JSON.stringify({ ...source, goalBinding: { version: 1, goalId: 'stale-goal', goalRevision: 999, requirementIds: ['OLD'], assignment: 'old', constraints: [], completionConditions: [] } }));
      const before = (await call('agent_goal', {})).details.state;
      const receipt = await call('subagent_interrupt', { jobId: source.id });
      assert.equal(receipt.details.receipt.state, 'requested');
      assert.deepEqual((await call('agent_goal', {})).details.state, before);
      assert.equal(tools.has('subagent_resume'), true);
      assert.equal(tools.has('subagent_resume_bound'), true);
      assert.equal(fs.readdirSync(path.dirname(jobDir)).length, 1);
      process.env.PI_MULTI_AGENT_ROLE = source.agent;
      const hooks = [];
      childGuard({ on(name, hook) { if (name === 'tool_call') hooks.push(hook); } });
      assert(hooks.length);
      for (const hook of hooks) assert.equal((await hook({ toolName: 'subagent_interrupt', input: { jobId: source.id } }, ctx))?.block, true);
      process.env.PI_MULTI_AGENT_ROLE = '';
    `);
    await f.wait("tool-aborted");
    assert.equal(await f.closed, 0, f.logs());
    const control = readControl(f.jobDir);
    assert.equal(control.interruption.state, "stopped", JSON.stringify(control));
    assert.equal(control.interruption.ackKind, "rpc-idle");
    assert.equal(f.job().state, "aborted");
    assert.equal(executionProof(f.job()).state, "stopped");
    assert.equal(fs.readFileSync(path.join(f.root, "partial-work"), "utf8"), "keep");
    const before = fs.readFileSync(path.join(f.jobDir, "control.json"), "utf8");
    publicCall(f, `retain(); const result = await call('subagent_interrupt', { jobId: source.id }); assert.equal(result.details.receipt.state, 'stopped'); await assert.rejects(call('subagent_followup', { jobId: source.id, task: 'resume', summary: 'resume' }));`);
    assert.equal(fs.readFileSync(path.join(f.jobDir, "control.json"), "utf8"), before);
  });
}

test("verified stop remains distinct from lease cleanup failure", { timeout: 20000 }, async t => {
  const f = await rpcFixture(t, { control: true, cooperative: true, lease: true });
  await f.wait("tool-entered");
  const lease = path.join(f.root, "writer.lock");
  const value = JSON.parse(fs.readFileSync(lease, "utf8"));
  fs.writeFileSync(lease, JSON.stringify({ ...value, token: "another-owner" }));
  await requestInterrupt(f.jobDir);
  await f.closed;
  const receipt = readControl(f.jobDir).interruption;
  assert.equal(receipt.state, "stopped");
  assert.match(receipt.cleanupError, /ownership token changed/);
  assert.equal(executionProof(f.job()).state, "stopped");
  assert.equal(fs.existsSync(lease), true);
});

test("queued interruption closes admission before readiness without spawning or signalling a launcher", { timeout: 20000 }, async t => {
  const f = await rpcFixture(t, { control: true, ready: false, lease: true });
  publicCall(f, `retain(); const receipt = await call('subagent_interrupt', { jobId: source.id }); assert.equal(receipt.details.receipt.state, 'requested');`);
  assert.equal(readControl(f.jobDir).executions.length, 0);
  f.ready();
  await f.closed;
  assert.equal(f.job().state, "aborted");
  assert.equal(readControl(f.jobDir).interruption.state, "stopped");
  assert.equal(readControl(f.jobDir).executions.length, 0);
  assert.equal(fs.existsSync(path.join(f.root, "writer.lock")), false);
});

test("installed Pi interruption during readiness suppresses initial task, exits idle and releases leases", { timeout: 20000 }, async t => {
  const f = await rpcFixture(t, { control: true, readiness: true, lease: true });
  await f.wait("readiness-entered");
  await requestInterrupt(f.jobDir);
  await watchUntil(f.jobDir, () => f.ledger().admission === "closed");
  f.mark("readiness-release");
  assert.equal(await f.closed, 0, f.logs());
  assert.equal(fs.existsSync(path.join(f.root, "context-1")), false);
  assert.equal(fs.existsSync(path.join(f.root, "tool-entered")), false);
  assert.equal(readControl(f.jobDir).interruption.state, "stopped");
  assert(readControl(f.jobDir).stopSeal);
  assert.equal(fs.existsSync(path.join(f.root, "writer.lock")), false);
});

test("job-control descendant after natural shell completion retains writer protection until explicit abort", { timeout: 20000 }, async t => {
  const f = await rpcFixture(t, { control: true, role: "implementer", lease: true,
    bash: "set -m; node descendant.mjs >descendant.log 2>&1 &",
    setup(root) { fs.writeFileSync(path.join(root, "descendant.mjs"), `import fs from 'node:fs'; process.on('SIGTERM',()=>fs.writeFileSync('term-received','true')); fs.writeFileSync('descendant-ready','true'); fs.watch('.',()=>{});`); },
  });
  await f.wait("descendant-ready");
  await f.closed;
  assert.equal(f.job().state, "completed", f.logs());
  assert.equal(executionProof(f.job()).state, "live");
  assert.equal(readControl(f.jobDir).stopSeal, undefined);
  assert.equal(fs.existsSync(path.join(f.root, "writer.lock")), true);
  publicCall(f, `retain(); const before = await getJobSnapshot(source.id); assert.equal(before.execution.state, 'live'); await assert.rejects(cleanupJob(source.id), /unconfirmed/); await abortJob(source.id);`);
  publicCall(f, `const after = await getJobSnapshot(source.id); assert.equal(after.execution.state, 'stopped');`);
  assert.equal(executionProof(f.job()).state, "stopped");
  assert(readControl(f.jobDir).stopSeal);
  assert.equal(fs.existsSync(path.join(f.root, "writer.lock")), false);
});

test("interrupt during initial preflight accounts for the late prompt before stopped", { timeout: 20000 }, async t => {
  const f = await rpcFixture(t, { control: true, preflight: true });
  await f.wait("input-entered");
  await requestInterrupt(f.jobDir);
  await watchUntil(f.jobDir, () => readControl(f.jobDir).interruption?.state === "acknowledged");
  assert.equal(executionProof(f.job()).state, "live");
  f.mark("input-release");
  assert.equal(await f.closed, 0, f.logs());
  assert.equal(readControl(f.jobDir).interruption.state, "stopped");
  assert.equal(fs.existsSync(path.join(f.root, "tool-entered")), false);
});

test("natural completion wins without rewriting output or enabling interrupted follow-up", { timeout: 20000 }, async t => {
  const f = await rpcFixture(t, { control: true, noTool: true });
  await f.closed;
  assert.equal(f.job().state, "completed", f.logs());
  const before = fs.readFileSync(path.join(f.jobDir, "job.json"), "utf8");
  publicCall(f, `retain(); const receipt = (await call('subagent_interrupt', { jobId: source.id })).details.receipt; assert.equal(receipt.state, 'stopped'); assert.equal(receipt.method, 'natural');`);
  assert.equal(readControl(f.jobDir).interruption, undefined);
  assert.equal(fs.readFileSync(path.join(f.jobDir, "job.json"), "utf8"), before);
});

test("legacy RPC rejects cooperative interruption without signalling or changing state", { timeout: 20000 }, async t => {
  const f = await rpcFixture(t);
  await f.wait("tool-entered");
  publicCall(f, `retain(); await assert.rejects(call('subagent_interrupt', { jobId: source.id }), /Legacy/);`);
  assert.equal(f.job().state, "running");
  f.mark("tool-release");
  await f.closed;
});

test("RPC implementer file approval remains pending and stop beats simultaneous and late allow", { timeout: 20000 }, async t => {
  const f = await rpcFixture(t, { control: true, role: "implementer", bash: "echo allowed > partial-write", approval: true });
  await f.wait("context-1");
  const approvals = path.join(f.jobDir, "approvals");
  await watchUntil(f.jobDir, () => fs.existsSync(approvals));
  const request = await watchUntil(approvals, () => {
    const name = fs.readdirSync(approvals).find(name => name.endsWith(".request.json"));
    return name && JSON.parse(fs.readFileSync(path.join(approvals, name), "utf8"));
  });
  assert.equal(request.jobId, f.job().id);
  await requestInterrupt(f.jobDir);
  await assert.rejects(resolveApprovalRequest(approvals, request.id, request.jobId, "allow"), /stop gate/);
  fs.writeFileSync(path.join(approvals, `${request.id}.response.json`), JSON.stringify({ version: 1, requestId: request.id, jobId: request.jobId, inputDigest: request.inputDigest, decision: "allow" }));
  await assert.rejects(waitForApprovalResponse(approvals, request), /stop gate/);
  await f.closed;
  assert.equal(fs.existsSync(path.join(f.root, "partial-write")), false);
  assert.equal(readControl(f.jobDir).interruption.state, "stopped", f.logs());
});

for (const role of ["implementer", "feasibility"]) {
  test(`installed Pi managed Bash: ${role} cancels an ordinary descendant and preserves its partial file`, { timeout: 20000 }, async t => {
    const f = await rpcFixture(t, { control: true, role, mode: role === "feasibility" ? "scratch" : "project", bash: "node wait.mjs", lease: true,
      setup(root) {
        fs.writeFileSync(path.join(root, "wait.mjs"), `import fs from 'node:fs'; fs.writeFileSync('partial','keep'); fs.writeFileSync('bash-ready','true'); fs.watch('.',()=>{});`);
      },
    });
    await f.wait("bash-ready");
    const records = readControl(f.jobDir).executions;
    assert.equal(records.length, 2);
    assert(records.every(record => inspectExecution(record) === "live"));
    publicCall(f, `retain(); await call('subagent_interrupt', { jobId: source.id });`);
    await f.closed;
    assert.equal(readControl(f.jobDir).interruption.state, "stopped", f.logs());
    assert.equal(executionProof(f.job()).state, "stopped");
    assert.equal(fs.readFileSync(path.join(f.root, "partial"), "utf8"), "keep");
    assert.equal(fs.existsSync(path.join(f.root, "writer.lock")), false);
  });
}

test("installed Pi reviewer uses managed static Bash without gaining write or message rights", { timeout: 20000 }, async t => {
  const f = await rpcFixture(t, { control: true, role: "reviewer", bash: "pwd" });
  await f.closed;
  assert.equal(f.job().state, "completed", f.logs());
  assert.equal(readControl(f.jobDir).executions.length, 2);
  assert.equal(executionProof(f.job()).state, "stopped");
  publicCall(f, `retain(); await assert.rejects(call('subagent_send', { jobId: source.id, messageId: 'no', message: 'new work' }), /scout/);`);
});

test("orphan recovery stops registered Bash groups without replay or discarding partial work", { timeout: 20000 }, async t => {
  const f = await rpcFixture(t, { control: true, role: "implementer", bash: "node wait.mjs", lease: true,
    setup(root) { fs.writeFileSync(path.join(root, "wait.mjs"), `import fs from 'node:fs'; fs.writeFileSync('partial','keep'); fs.writeFileSync('bash-ready','true'); fs.watch('.',()=>{});`); },
  });
  await f.wait("bash-ready");
  f.supervisor.kill("SIGKILL");
  await f.closed;
  publicCall(f, `const snapshot = await getJobSnapshot(source.id); assert.equal(snapshot.job.state, 'orphaned'); assert.equal(snapshot.execution.state, 'stopped');`);
  assert.equal(executionProof(f.job()).state, "stopped");
  assert.equal(fs.existsSync(path.join(f.root, "writer.lock")), false);
  assert.equal(fs.readFileSync(path.join(f.root, "partial"), "utf8"), "keep");
});

test("historical sealed stop survives simulated PID reuse in snapshots, parent guard and lease recovery", { timeout: 20000 }, async t => {
  const f = await rpcFixture(t, { control: true, noTool: true, role: "implementer", lease: true });
  await f.closed;
  assert(readControl(f.jobDir).stopSeal);
  assert.equal(fs.existsSync(path.join(f.root, "writer.lock")), false);
  publicCall(f, `
    retain();
    const nodeFs = (await import('node:fs')).default;
    const { syncBuiltinESMExports } = await import('node:module');
    const originalRead = nodeFs.readFileSync;
    const originalKill = process.kill;
    const control = JSON.parse(originalRead(path.join(jobDir, 'control.json'), 'utf8'));
    const pids = new Set(control.executions.map(record => record.pid));
    let signals = 0;
    nodeFs.readFileSync = function(file, ...args) {
      const match = /^\\/proc\\/(\\d+)\\/stat$/.exec(String(file));
      if (match && pids.has(Number(match[1]))) {
        const pid = Number(match[1]);
        const fields = Array(20).fill('0');
        fields[0] = 'S'; fields[2] = String(pid); fields[3] = String(pid); fields[19] = 'foreign-reused-token';
        return pid + ' (foreign) ' + fields.join(' ');
      }
      return originalRead.call(this, file, ...args);
    };
    process.kill = function(pid, signal) { if (pids.has(Math.abs(pid)) && signal !== 0) { signals++; throw new Error('foreign process signalled'); } return originalKill.call(this, pid, signal); };
    syncBuiltinESMExports();
    try {
      const snapshot = await getJobSnapshot(source.id);
      assert.equal(snapshot.execution.state, 'stopped');
      assert.equal((await getJobSnapshotReadOnly(source.id)).execution.state, 'stopped');
      manager.appendMessage({ role: 'toolResult', toolCallId: 'status', toolName: 'subagent', timestamp: 2, content: [], details: { action: 'status', jobs: [snapshot] } });
      assert.equal(collectBranchDelegation(manager.getBranch()).activeJobs.length, 0);
      const stale = await acquireFeasibilityLease(source.id);
      await transferLease(stale, { ownerPid: 2147483647, ownerStartToken: 'dead', phase: 'supervisor' });
      const replacement = await acquireFeasibilityLease('replacement');
      assert.notEqual(replacement.token, stale.token);
      await abortJob(source.id);
      assert.equal(signals, 0);
    } finally { nodeFs.readFileSync = originalRead; process.kill = originalKill; syncBuiltinESMExports(); }
  `);
});

test("unknown registered execution protects terminal jobs across observation, cleanup and parent guard", { timeout: 20000 }, async t => {
  const f = await rpcFixture(t, { control: true, noTool: true, role: "implementer" });
  await f.closed;
  await withControl(f.jobDir, control => { control.executions.push({ id: "unknown", pid: process.pid, start: "wrong", group: process.pid, session: process.pid }); });
  publicCall(f, `
    retain();
    const snapshot = await getJobSnapshot(source.id);
    assert.equal(snapshot.execution.state, 'unverified');
    await assert.rejects(cleanupJob(source.id), /unconfirmed/);
    manager.appendMessage({ role: 'toolResult', toolCallId: 'status', toolName: 'subagent', timestamp: 2, content: [], details: { action: 'status', jobs: [snapshot] } });
    assert.equal(collectBranchDelegation(manager.getBranch()).activeJobs.length, 1);
    const lease = await acquireFeasibilityLease(source.id);
    await transferLease(lease, { ownerPid: 2147483647, ownerStartToken: 'dead', phase: 'supervisor' });
    fs.writeFileSync(path.join(jobDir, 'job.json'), JSON.stringify({ ...source, leases: [leaseReference(lease)] }));
    await assert.rejects(acquireFeasibilityLease('replacement'), /held|recover/);
    assert.equal(fs.existsSync(lease.path), true);
  `);
  assert.equal(executionProof(f.job()).state, "unverified");
});

test("noncooperative tool remains protected after deadline until explicit abort", { timeout: 45000 }, async t => {
  const f = await rpcFixture(t, { control: true, role: "implementer", lease: true });
  await f.wait("tool-entered");
  const lease = f.job().leases[0];
  await requestInterrupt(f.jobDir);
  await watchUntil(f.jobDir, () => readControl(f.jobDir).interruption?.state === "unconfirmed", 35000);
  assert.equal(executionProof(f.job()).state, "live");
  assert.equal(fs.existsSync(lease.path), true);
  publicCall(f, `retain(); const snapshot = await getJobSnapshot(source.id); assert.equal(snapshot.interruption.state, 'unconfirmed'); assert.equal(snapshot.execution.state, 'live'); await assert.rejects(cleanupJob(source.id), /unconfirmed/); await abortJob(source.id);`);
  await f.closed;
  assert.equal(readControl(f.jobDir).interruption.state, "stopped", f.logs());
  publicCall(f, `await getJobSnapshot(source.id);`);
  assert.equal(fs.existsSync(lease.path), false);
});
