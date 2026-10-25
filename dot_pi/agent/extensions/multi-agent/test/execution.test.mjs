import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { initializeControl, requestInterrupt, readControl, withControl } from "../control.mjs";
import { managedBashOperations, executionProof, sealExecutionStop, inspectExecution, signalExecution, signalManagedExecutions, processEvidence } from "../execution.mjs";
import { watchUntil } from "./rpc-fixture.mjs";

async function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-managed-execution-"));
  initializeControl(root, "job");
  const job = { id: "job", jobDir: root, interruptCapability: 1 };
  t.after(() => {
    for (const record of readControl(root)?.executions ?? []) signalExecution(record, "SIGKILL");
    fs.rmSync(root, { recursive: true, force: true });
  });
  const operations = managedBashOperations(root, { shell: "/bin/bash", args: ["-c"] });
  return { root, job, operations };
}

async function quiescent(job) {
  // Poll only the explicit kernel evidence; the deadline is a failure bound.
  const deadline = Date.now() + 5000;
  while (executionProof(job).state !== "stopped") {
    if (Date.now() > deadline) throw new Error("Managed group did not quiesce");
    await new Promise(resolve => setImmediate(resolve));
  }
}

test("confirmed spawn failure releases execution protection without mistaking an unknown launch for stop", async t => {
  const f = await fixture(t);
  await assert.rejects(f.operations.exec("touch never", path.join(f.root, "missing"), { env: process.env, onData() {} }), /ENOENT/);
  assert.equal(executionProof(f.job).state, "stopped");
  assert.equal(readControl(f.root).executions[0].phase, "not-spawned");
  assert.equal(inspectExecution({ id: "unknown", phase: "preparing" }), "unverified");
});

test("managed Bash preserves command, cwd, environment, combined output and exit status", async t => {
  const f = await fixture(t);
  const output = [];
  const result = await f.operations.exec("printf '%s:%s' \"$CUSTOM\" \"$PWD\"; printf err >&2; exit 7", f.root, { env: { ...process.env, CUSTOM: "value" }, onData: chunk => output.push(chunk) });
  assert.equal(result.exitCode, 7);
  assert.equal(Buffer.concat(output).toString(), `value:${f.root}err`);
  await quiescent(f.job);
});

test("durable registration precedes user command and closed admission prevents another command", async t => {
  const f = await fixture(t);
  fs.writeFileSync(path.join(f.root, "check.mjs"), `import fs from 'node:fs'; const c=JSON.parse(fs.readFileSync('control.json')); if (!c.executions.some(e=>e.phase==='admitted' && e.pid && e.start && e.group===e.pid)) process.exit(8); fs.writeFileSync('partial', 'keep');`);
  assert.equal((await f.operations.exec(`${process.execPath} check.mjs`, f.root, { env: process.env, onData() {} })).exitCode, 0);
  await quiescent(f.job);
  await requestInterrupt(f.root);
  await assert.rejects(f.operations.exec("touch should-not-exist", f.root, { onData() {} }), /stop gate/);
  assert.equal(fs.existsSync(path.join(f.root, "should-not-exist")), false);
  assert.equal(fs.readFileSync(path.join(f.root, "partial"), "utf8"), "keep");
});

test("shell result and leader exit do not prove descendant quiescence; resistant descendants retain a verifiable guardian", async t => {
  const f = await fixture(t);
  fs.writeFileSync(path.join(f.root, "descendant.mjs"), `import fs from 'node:fs'; process.on('SIGTERM',()=>fs.writeFileSync('term-received','true')); fs.writeFileSync('descendant-ready','true'); fs.watch('.',()=>{});`);
  const result = await f.operations.exec(`${process.execPath} descendant.mjs >/dev/null 2>&1 &`, f.root, { env: process.env, onData() {} });
  assert.equal(result.exitCode, 0);
  await watchUntil(f.root, () => fs.existsSync(path.join(f.root, "descendant-ready")));
  assert.equal(executionProof(f.job).state, "live");
  const record = readControl(f.root).executions[0];
  assert.equal(inspectExecution({ ...record, start: "reused" }), "unverified");
  assert.equal(signalExecution({ ...record, start: "reused" }, "SIGKILL"), false);
  assert.equal(inspectExecution(record), "live");
  assert.equal(signalExecution(record, "SIGTERM"), true);
  await watchUntil(f.root, () => fs.existsSync(path.join(f.root, "term-received")));
  assert.equal(inspectExecution(record), "live");
  assert.equal(signalExecution(record, "SIGKILL"), true);
  await quiescent(f.job);
});

test("signal-aware ordinary descendants stop on cancellation and tool Promise reports aborted", async t => {
  const f = await fixture(t);
  fs.writeFileSync(path.join(f.root, "wait.mjs"), `import fs from 'node:fs'; fs.writeFileSync('ready','true'); fs.watch('.',()=>{});`);
  const controller = new AbortController();
  const pending = f.operations.exec(`${process.execPath} wait.mjs`, f.root, { signal: controller.signal, env: process.env, onData() {} });
  const rejected = assert.rejects(pending, /aborted/);
  await watchUntil(f.root, () => fs.existsSync(path.join(f.root, "ready")));
  controller.abort();
  await rejected;
  await quiescent(f.job);
});

test("managed Bash timeout preserves Pi error semantics and verifies group stop", async t => {
  const f = await fixture(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  fs.writeFileSync(path.join(f.root, "wait.mjs"), `import fs from 'node:fs'; fs.writeFileSync('ready','true'); fs.watch('.',()=>{});`);
  const pending = f.operations.exec(`${process.execPath} wait.mjs`, f.root, { timeout: 1, env: process.env, onData() {} });
  const rejected = assert.rejects(pending, /timeout:1/);
  await watchUntil(f.root, () => fs.existsSync(path.join(f.root, "ready")));
  t.mock.timers.tick(1000);
  await rejected;
  await quiescent(f.job);
});

test("job-control descendants in another PGID retain protection through shell completion", async t => {
  const f = await fixture(t);
  fs.writeFileSync(path.join(f.root, "descendant.mjs"), `import fs from 'node:fs'; process.on('SIGTERM',()=>fs.writeFileSync('term-received','true')); fs.writeFileSync('descendant-ready',String(process.pid)); fs.watch('.',()=>{});`);
  const result = await f.operations.exec(`set -m; ${process.execPath} descendant.mjs >descendant.log 2>&1 &`, f.root, { env: process.env, onData() {} });
  assert.equal(result.exitCode, 0);
  const pid = await watchUntil(f.root, () => fs.existsSync(path.join(f.root, "descendant-ready")) && Number(fs.readFileSync(path.join(f.root, "descendant-ready"))));
  const record = readControl(f.root).executions[0];
  t.after(() => { try { process.kill(pid, "SIGKILL"); } catch {} });
  assert.notEqual(processEvidence(pid).group, record.group);
  assert.equal(processEvidence(pid).session, record.session);
  assert.equal(executionProof(f.job).state, "live");
  assert.equal(signalExecution(record, "SIGTERM"), true);
  await watchUntil(f.root, () => fs.existsSync(path.join(f.root, "term-received")));
  assert.equal(inspectExecution(record), "live");
  assert.equal(signalExecution(record, "SIGKILL"), true);
  await quiescent(f.job);
});

test("verified closed stop seals survive PID reuse while changed or damaged registries stay protected", async t => {
  const f = await fixture(t);
  await f.operations.exec("exit 0", f.root, { env: process.env, onData() {} });
  await quiescent(f.job);
  assert.equal((await sealExecutionStop(f.job)).state, "unverified", "open admission cannot be sealed");
  await requestInterrupt(f.root);
  assert.equal((await sealExecutionStop(f.job)).state, "stopped");
  const saved = readControl(f.root);
  assert(saved.stopSeal.digest);
  const foreignProbe = () => { throw new Error("historical PID must not be probed"); };
  assert.equal(executionProof(f.job, foreignProbe).state, "stopped");
  const kill = t.mock.method(process, "kill", () => { throw new Error("historical PID must not be signalled"); });
  signalManagedExecutions(f.job, "SIGKILL");
  assert.equal(kill.mock.callCount(), 0);
  kill.mock.restore();
  for (const mutate of [
    c => { c.stopSeal.digest = "tampered"; },
    c => { c.generation = "another-generation"; },
    c => { c.admission = "open"; },
    c => { c.executions.push({ id: "unknown", phase: "preparing" }); },
    c => { c.executions[0].start = "changed"; },
    c => { delete c.stopSeal; c.completion = { state: "stopped" }; c.interruption.stoppedAt = "claimed"; },
  ]) {
    await withControl(f.root, c => { for (const key of Object.keys(c)) delete c[key]; Object.assign(c, structuredClone(saved)); mutate(c); });
    assert.equal(executionProof(f.job, () => "unverified").state, "unverified");
    assert.equal((await sealExecutionStop(f.job, () => "unverified")).state, "unverified");
  }
});

test("foreign identity before verified stop cannot acquire a historical seal", async t => {
  const f = await fixture(t);
  await withControl(f.root, c => { c.executions.push({ id: "foreign", pid: process.pid, start: "wrong", group: process.pid, session: process.pid }); });
  await requestInterrupt(f.root);
  assert.equal((await sealExecutionStop(f.job)).state, "unverified");
  assert.equal(readControl(f.root).stopSeal, undefined);
});

test("large real stdout burst and fast command results preserve exact bytes and exit codes", async t => {
  const f = await fixture(t);
  fs.writeFileSync(path.join(f.root, "burst.mjs"), `import fs from 'node:fs'; fs.writeSync(1, Buffer.alloc(2 * 1024 * 1024, 120)); fs.writeSync(1, 'tail'); process.exitCode=9;`);
  const chunks = [];
  assert.equal((await f.operations.exec(`${process.execPath} burst.mjs`, f.root, { env: process.env, onData: chunk => chunks.push(chunk) })).exitCode, 9);
  assert.deepEqual(Buffer.concat(chunks), Buffer.concat([Buffer.alloc(2 * 1024 * 1024, 120), Buffer.from("tail")]));
  for (let code = 0; code < 5; code++) assert.equal((await f.operations.exec(`exit ${code}`, f.root, { env: process.env, onData() {} })).exitCode, code);
  await quiescent(f.job);
});

test("unverified, reused and foreign identity evidence neither signals nor proves stopped", async t => {
  const f = await fixture(t);
  const current = processEvidence(process.pid);
  for (const record of [{ pid: process.pid }, { ...current, start: "wrong" }, { ...current, group: process.pid, session: process.pid, start: "wrong" }, { pid: -1, start: "x" }]) {
    assert.equal(inspectExecution(record), "unverified");
    assert.equal(signalExecution(record, "SIGTERM"), false);
  }
  assert.equal(executionProof({ ...f.job, jobDir: path.join(f.root, "missing") }).state, "unverified");
});
