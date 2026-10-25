import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import test from "node:test";
import { ScoutRpcExecution } from "../scout-rpc.mjs";
import { initializeControl, requestInterrupt, readControl, withControl } from "../control.mjs";
import { executionProof } from "../execution.mjs";
import { initializeMailbox, readMailbox } from "../mailbox.mjs";
import { watchUntil } from "./rpc-fixture.mjs";

function gate() { let release; const promise = new Promise(resolve => { release = resolve; }); return { promise, release }; }
async function fixture(t, onReady, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-rpc-readiness-"));
  const job = { id: "job", jobDir: root, sessionDir: root, interruptCapability: 1 };
  initializeControl(root, job.id);
  initializeMailbox(root, job.id);
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  const commands = [];
  const state = { sessionId: job.id, sessionFile: path.join(root, "session.jsonl"), model: { provider: "fixture", id: "exact" }, thinkingLevel: "off", isStreaming: false, isCompacting: false, pendingMessageCount: 0 };
  child.stdin = new Writable({ write(chunk, _encoding, callback) {
    const command = JSON.parse(chunk);
    commands.push(command.type);
    queueMicrotask(() => child.stdout.write(JSON.stringify({ type: "response", id: command.id, command: command.type, success: true, data: command.type === "get_state" ? state : command.type === "prompt" && options.handled ? { disposition: "handled" } : undefined }) + "\n"));
    callback();
  } });
  const failures = [];
  const execution = new ScoutRpcExecution({ child, job, launch: { initialPrompt: "must not run" }, onReady, onEvent() {}, onFailure: error => failures.push(error) });
  t.after(() => { child.emit("close"); fs.rmSync(root, { recursive: true, force: true }); });
  return { root, child, commands, failures, execution };
}

test("interrupt while onReady is gated cancels startup and closes idle RPC without an initial prompt", async t => {
  const entered = gate(), release = gate();
  const f = await fixture(t, async () => { entered.release(); await release.promise; });
  const starting = f.execution.start();
  starting.catch(() => {});
  await entered.promise;
  await requestInterrupt(f.root);
  const interrupted = f.execution.interrupt();
  await watchUntil(f.root, () => readMailbox(f.root).admission === "closed" && readControl(f.root).interruption.state === "acknowledged");
  release.release();
  await starting;
  await interrupted;
  assert.equal(f.commands.includes("prompt"), false);
  assert.equal(f.execution.protocol.accounting.size, 0);
  assert.equal(f.child.stdin.writableEnded, true);
  assert.equal(readMailbox(f.root).admission, "closed");
  assert.deepEqual(f.failures, []);
});

test("control polls are bounded and cease after durable interruption while unknown execution stays protected", async t => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const interval = globalThis.setInterval;
  let ticks = 0;
  t.mock.method(globalThis, "setInterval", (callback, delay) => interval(() => { ticks++; callback(); }, delay));
  const entered = gate(), release = gate();
  const f = await fixture(t, async () => { entered.release(); await release.promise; });
  const starting = f.execution.start();
  await entered.promise;
  await withControl(f.root, c => { c.executions.push({ id: "uncertain", phase: "preparing" }); });
  t.mock.timers.tick(249);
  assert.equal(ticks, 0);
  await requestInterrupt(f.root);
  t.mock.timers.tick(1);
  await watchUntil(f.root, () => readControl(f.root).interruption.state === "acknowledged");
  assert.equal(ticks, 1);
  t.mock.timers.tick(30000);
  await watchUntil(f.root, () => readControl(f.root).interruption.state === "unconfirmed");
  assert.equal(ticks, 1);
  assert.equal(executionProof({ id: "job", jobDir: f.root, interruptCapability: 1 }).state, "unverified");
  release.release();
  await starting;
  await watchUntil(f.root, () => readControl(f.root).interruption.lastEvidence.includes("All command preflights"));
  // The pipe boundary confirms that late cooperative cleanup still runs after expiry.
  if (!f.child.stdin.writableEnded) await new Promise(resolve => f.child.stdin.once("finish", resolve));
  assert.equal(f.child.stdin.writableEnded, true);
  assert.equal(readControl(f.root).stopSeal, undefined);
});

test("an earlier runtime failure does not disable discovery of a later durable interrupt", async t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const f = await fixture(t, () => {});
  f.execution.fail(new Error("earlier observation failure"));
  await requestInterrupt(f.root);
  t.mock.timers.tick(250);
  assert.equal(f.execution.interrupting, true);
  await watchUntil(f.root, () => readControl(f.root).interruption.lastEvidence.includes("All command preflights"));
  if (!f.child.stdin.writableEnded) await new Promise(resolve => f.child.stdin.once("finish", resolve));
  assert.equal(f.child.stdin.writableEnded, true);
  assert.equal(f.failures.length, 1);
});

test("natural completion winning before RPC close leaves interruption absent and command accounting settled", async t => {
  const f = await fixture(t, () => {}, { handled: true });
  const ending = gate(), release = gate();
  const end = f.execution.protocol.end.bind(f.execution.protocol);
  t.mock.method(f.execution.protocol, "end", async () => { ending.release(); await release.promise; return end(); });
  const starting = f.execution.start();
  await ending.promise;
  const receipt = await requestInterrupt(f.root);
  assert.equal(receipt.method, "natural");
  assert.equal(receipt.state, "unconfirmed");
  assert.equal(readControl(f.root).interruption, undefined);
  assert.equal(readControl(f.root).admission, "closed");
  release.release();
  await starting;
  assert.equal(f.execution.protocol.accounting.size, 0);
  assert.equal(f.child.stdin.writableEnded, true);
  assert.deepEqual(f.failures, []);
});

test("genuine readiness failures remain failures during interruption", async t => {
  const entered = gate(), release = gate();
  const f = await fixture(t, async () => { entered.release(); await release.promise; throw new Error("readiness disk failure"); });
  const starting = f.execution.start();
  const rejected = assert.rejects(starting, /readiness disk failure/);
  await entered.promise;
  await requestInterrupt(f.root);
  const interrupted = f.execution.interrupt();
  await watchUntil(f.root, () => readControl(f.root).interruption.state === "acknowledged");
  release.release();
  await rejected;
  await interrupted;
  assert.equal(readControl(f.root).interruption.state, "unconfirmed");
  assert.match(f.failures[0].message, /readiness disk failure/);
  assert.equal(f.commands.includes("prompt"), false);
});
