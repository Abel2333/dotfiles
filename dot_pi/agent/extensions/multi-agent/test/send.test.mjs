import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { rpcFixture, watchUntil } from "./rpc-fixture.mjs";

const extension = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

async function driver(f, body) {
  const output = path.join(f.root, "result.json");
  const script = path.join(f.root, "driver.ts");
  fs.writeFileSync(script, `
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { Value } from 'typebox/value';
import { createMultiAgent } from ${JSON.stringify(path.join(extension, "index.ts"))};
import childGuard from ${JSON.stringify(path.join(extension, "child-guard.ts"))};
import { getJobSnapshot, getJobSnapshotReadOnly, getJobResult } from ${JSON.stringify(path.join(extension, "jobs.ts"))};
import { acquireLease, releaseLease } from ${JSON.stringify(path.join(extension, "lease.mjs"))};
import { readMailbox } from ${JSON.stringify(path.join(extension, "mailbox.mjs"))};
export default async function() {
try {
const root = ${JSON.stringify(f.root)};
const jobDir = ${JSON.stringify(f.jobDir)};
const manager = SessionManager.inMemory(root);
const tools = new Map();
const ctx = { cwd: root, hasUI: false, sessionManager: manager };
createMultiAgent({ on() {}, registerTool(tool) { tools.set(tool.name, tool); }, registerCommand() {}, appendEntry(type, data) { manager.appendCustomEntry(type, data); } });
const call = (name, value) => tools.get(name).execute('call', value, undefined, undefined, ctx);
const source = JSON.parse(fs.readFileSync(path.join(jobDir, 'job.json'), 'utf8'));
const retain = (name = 'subagent_start', details = { action: 'start', jobs: [{ job: source }] }) => manager.appendMessage({ role: 'toolResult', toolCallId: 'launch', toolName: name, content: [], isError: false, timestamp: 1, details });
const input = { jobId: source.id, messageId: 'public', message: 'public correction' };
${body}
fs.writeFileSync(${JSON.stringify(output)}, JSON.stringify({ ok: true }));
} catch(error) { fs.writeFileSync(${JSON.stringify(output)}, JSON.stringify({ error: String(error.stack || error) })); }
}
`);
  const result = spawnSync("pi", ["--no-extensions", "--extension", script, "--list-models"], {
    env: { ...f.env, PI_MULTI_AGENT_ROLE: "" }, encoding: "utf8", timeout: 20000,
  });
  assert.equal(result.error, undefined, String(result.error));
  assert.equal(result.status, 0, result.stderr);
  assert(fs.existsSync(output), result.stderr + result.stdout);
  const evidence = readResult(output);
  assert.equal(evidence.error, undefined, evidence.error);
}
function readResult(file) { return JSON.parse(fs.readFileSync(file, "utf8")); }

test("registered send: closed schema, raw launch ownership, live execution, current branch and unchanged bound authority", { timeout: 30000 }, async t => {
  const f = await rpcFixture(t);
  await f.wait("tool-entered");
  await driver(f, `
    const tool = tools.get('subagent_send');
    assert.equal(tool.parameters.additionalProperties, false);
    assert(Value.Check(tool.parameters, input));
    for (const extra of [{ mode: 'rpc' }, { model: 'other' }, { path: root }, { workspace: 'project' }, { goalBinding: {} }]) {
      assert.equal(Value.Check(tool.parameters, { ...input, ...extra }), false);
      await assert.rejects(call('subagent_send', { ...input, ...extra }), /fixed send/);
    }
    retain('subagent_send', { action: 'start', jobs: [{ job: source }] });
    await assert.rejects(call('subagent_send', input), /owned/);
    retain();
    await assert.rejects(call('subagent_send', { ...input, jobId: 'foreign' }), /owned/);
    const sourcePath = path.join(jobDir, 'job.json');
    const processPath = path.join(jobDir, 'process.json');
    const sourceBytes = fs.readFileSync(sourcePath, 'utf8');
    const processBytes = fs.readFileSync(processPath, 'utf8');
    for (const patch of [{ agent: 'reviewer' }, { mode: 'project' }, { transport: 'json' }, { state: 'completed' }, { state: 'aborting' }, { rpcIdentity: undefined }]) {
      fs.writeFileSync(sourcePath, JSON.stringify({ ...source, ...patch }));
      await assert.rejects(call('subagent_send', input));
    }
    fs.writeFileSync(sourcePath, sourceBytes);
    for (const patch of [{ supervisorStartToken: 'wrong' }, { childStartToken: 'wrong' }, { childStartToken: undefined }, { jobId: 'foreign' }, { rpcSessionId: 'foreign' }]) {
      fs.writeFileSync(processPath, JSON.stringify({ ...JSON.parse(processBytes), ...patch }));
      await assert.rejects(call('subagent_send', input), /verified live/);
    }
    fs.writeFileSync(processPath, processBytes);
    const branch = manager.getBranch.bind(manager);
    manager.getBranch = () => [...branch(), { type: 'custom', id: 'poison', customType: 'multi-agent-goal', get data() { throw new Error('ordinary send consulted goal'); } }];
    const first = await call('subagent_send', input);
    assert.equal(first.details.receipt.progress, 'accepted');
    assert.equal(first.details.action, undefined);
    manager.getBranch = branch;
    await assert.rejects(call('subagent_send', { ...input, message: 'conflict' }), /different body/);
    const goalInput = { goalId: 'send-goal', objective: 'Inspect', constraints: [], requirements: [{ id: 'AC-1', description: 'Inspect' }] };
    await call('agent_goal_set', goalInput);
    const binding = { version: 1, goalId: 'send-goal', goalRevision: 1, requirementIds: ['AC-1'], assignment: 'Inspect', constraints: ['Read only'], completionConditions: ['Return evidence'] };
    fs.writeFileSync(sourcePath, JSON.stringify({ ...source, goalBinding: binding }));
    const goalBefore = (await call('agent_goal', {})).details.state;
    await call('subagent_send', { ...input, messageId: 'bound' });
    const goalAfter = (await call('agent_goal', {})).details.state;
    assert.deepEqual(goalAfter, goalBefore);
    const gate = await acquireLease(path.join(jobDir, 'mailbox.lock'), { name: 'mailbox' });
    const pending = call('subagent_send', { ...input, messageId: 'stale' });
    const rejected = assert.rejects(pending, /revision/);
    await call('agent_goal_revise', { expectedRevision: 1, objective: 'Inspect again', constraints: [], requirements: [{ id: 'AC-1', description: 'Inspect' }] });
    await releaseLease(gate);
    await rejected;
    assert.equal(readMailbox(jobDir).messages.some(m => m.messageId === 'stale'), false);
    // A retry is read-only even if the goal has since moved.
    assert.equal((await call('subagent_send', { ...input, messageId: 'bound' })).details.receipt.messageId, 'bound');
    fs.writeFileSync(sourcePath, sourceBytes);
    const sourceGate = await acquireLease(path.join(jobDir, 'mailbox.lock'), { name: 'mailbox' });
    const sourceChanged = call('subagent_send', { ...input, messageId: 'changed-source' });
    const sourceRejected = assert.rejects(sourceChanged, /source/);
    fs.writeFileSync(sourcePath, JSON.stringify({ ...source, task: 'replaced task' }));
    await releaseLease(sourceGate);
    await sourceRejected;
    fs.writeFileSync(sourcePath, sourceBytes);
    const branchGate = await acquireLease(path.join(jobDir, 'mailbox.lock'), { name: 'mailbox' });
    const changed = call('subagent_send', { ...input, messageId: 'changed-branch' });
    const branchRejected = assert.rejects(changed, /branch/);
    manager.resetLeaf();
    await releaseLease(branchGate);
    await branchRejected;
    for (const role of ['scout', 'reviewer', 'feasibility', 'implementer']) {
      process.env.PI_MULTI_AGENT_ROLE = role;
      let handler;
      childGuard({ on(name, fn) { if (name === 'tool_call') handler = fn; } });
      assert.equal((await handler({ toolName: 'subagent_send', input }, ctx)).block, true);
    }
  `);
  f.mark("tool-release");
  await f.closed;
});

test("registered send: terminal identical retry is read-only, new ID rejects, observations expose receipts without bodies", { timeout: 30000 }, async t => {
  const f = await rpcFixture(t);
  await f.wait("tool-entered");
  await driver(f, `retain(); await call('subagent_send', input);`);
  f.mark("tool-release");
  await f.closed;
  await driver(f, `
    retain();
    const before = fs.readFileSync(path.join(jobDir, 'mailbox.json'), 'utf8');
    const observed = await call('subagent_send', input);
    assert.equal(observed.details.receipt.progress, 'processed');
    assert.equal(fs.readFileSync(path.join(jobDir, 'mailbox.json'), 'utf8'), before);
    await assert.rejects(call('subagent_send', { ...input, messageId: 'new' }), /running/);
    for (const action of ['status', 'result']) {
      const result = await call('subagent', { action, jobId: source.id });
      assert.equal(result.details.jobs[0].messaging.receipts[0].progress, 'processed');
      assert.equal(JSON.stringify(result).includes('public correction'), false);
    }
  `);
});

test("registered observation survives unavailable mailbox metadata and orphan reconciliation; sending fails closed", { timeout: 30000 }, async t => {
  const f = await rpcFixture(t, { noTool: true });
  await f.closed;
  await driver(f, `
    await call('agent_goal_set', { goalId: 'observe-goal', objective: 'Inspect', constraints: [], requirements: [{ id: 'AC-1', description: 'Inspect' }] });
    source.goalBinding = { version: 1, goalId: 'observe-goal', goalRevision: 1, requirementIds: ['AC-1'], assignment: 'Inspect', constraints: [], completionConditions: ['Return evidence'] };
    fs.writeFileSync(path.join(jobDir, 'job.json'), JSON.stringify(source));
    retain();
    const mailboxPath = path.join(jobDir, 'mailbox.json');
    const original = JSON.parse(fs.readFileSync(mailboxPath, 'utf8'));
    const corruptions = [
      JSON.stringify({ ...original, version: 999 }),
      JSON.stringify({ ...original, messages: [{ messageId: 'bad', body: 'PRIVATE-BODY', marker: 'marker', progress: 'PRIVATE-PROGRESS' }] }),
      '{"private":"PRIVATE-PARSE-FRAGMENT",',
      'unsafe-symlink', 'missing',
    ];
    for (const corruption of corruptions) {
      fs.rmSync(mailboxPath, { force: true });
      if (corruption === 'unsafe-symlink') fs.symlinkSync('/dev/null', mailboxPath);
      else if (corruption !== 'missing') fs.writeFileSync(mailboxPath, corruption);
      const readonly = await getJobSnapshotReadOnly(source.id);
      assert.equal(readonly.messaging.availability, 'unavailable');
      const audit = (await call('agent_goal', {})).details.audit;
      assert.equal(audit.observations[0].messaging.availability, 'unavailable');
      assert.deepEqual(audit.unavailableJobIds, []);
      for (const action of ['status', 'result', 'list', 'wait']) {
        const result = await call('subagent', { action, jobId: source.id, waitSeconds: 0, view: 'full' });
        const observed = result.details.jobs.find(item => item.job.id === source.id);
        assert.equal(observed.messaging.availability, 'unavailable');
        assert.equal(observed.messaging.admission, 'unavailable');
        assert.doesNotMatch(JSON.stringify(result), /PRIVATE-/);
        if (action === 'result') assert.match(result.content[0].text, /answer 1/);
      }
      await assert.rejects(call('subagent_send', { ...input, messageId: 'new' }), error => {
        assert.doesNotMatch(error.message, /PRIVATE-/);
        return true;
      });
      if (!['unsafe-symlink', 'missing'].includes(corruption)) assert.equal(fs.readFileSync(mailboxPath, 'utf8'), corruption);
    }
    fs.writeFileSync(mailboxPath, corruptions[2]);
    fs.writeFileSync(path.join(jobDir, 'job.json'), JSON.stringify({ ...source, state: 'running', endedAt: undefined }));
    const reconciled = await call('subagent', { action: 'result', jobId: source.id, view: 'full' });
    assert.equal(reconciled.details.jobs[0].job.state, 'orphaned');
    assert.equal(reconciled.details.jobs[0].messaging.availability, 'unavailable');
    assert.match(reconciled.content[0].text, /answer 1/);
    assert.doesNotMatch(JSON.stringify(reconciled), /PRIVATE-/);
    await assert.rejects(call('subagent_send', { ...input, messageId: 'new' }));
  `);
});

test("supervisor crash reconciles owned child and uncertain receipts without reopening or replay", { timeout: 30000 }, async t => {
  const f = await rpcFixture(t);
  await f.wait("tool-entered");
  await driver(f, `retain(); await call('subagent_send', input);`);
  await f.receipt("public", item => item.ack === "queued");
  f.supervisor.kill("SIGKILL");
  await f.closed;
  await driver(f, `
    const snapshot = await getJobSnapshot(source.id);
    assert.equal(snapshot.job.state, 'orphaned');
    assert.equal(snapshot.messaging.admission, 'closed');
    assert.equal(snapshot.messaging.receipts[0].progress, 'accepted');
    assert.equal(snapshot.messaging.receipts[0].outcome, 'unknown');
    assert.notEqual(snapshot.childIdentity, 'owned');
    retain();
    await assert.rejects(call('subagent_send', { ...input, messageId: 'new' }), /running/);
  `);
});
