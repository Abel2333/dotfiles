import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { PassThrough, Writable } from "node:stream";
import test from "node:test";
import { initializeMailbox, admitMessage, readMailbox, messageEnvelope } from "../mailbox.mjs";
import { ScoutRpcExecution } from "../scout-rpc.mjs";

async function fixture(t) {
  const jobDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-rpc-boundary-"));
  const sessionDir = path.join(jobDir, "sessions");
  fs.mkdirSync(sessionDir);
  initializeMailbox(jobDir, "scout-boundary");
  const state = { sessionId: "scout-boundary", sessionFile: path.join(sessionDir, "session.jsonl"),
    model: { provider: "fixture", id: "exact" }, thinkingLevel: "off", isStreaming: false, isCompacting: false, pendingMessageCount: 0 };
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  const commands = [];
  const failures = [];
  let eventComplete;
  let onState;
  let tick;
  const emit = event => child.stdout.write(JSON.stringify(event) + "\n");
  child.stdin = new Writable({ write(chunk, encoding, callback) {
    const command = JSON.parse(chunk.toString());
    commands.push(command);
    let data;
    if (command.type === "get_state") { onState?.(); data = { ...state }; }
    if (command.type === "prompt") {
      if (commands.filter(item => item.type === "prompt").length === 1) {
        emit({ type: "agent_start" });
        data = { disposition: "started" };
      } else data = { disposition: "queued" };
    }
    emit({ type: "response", id: command.id, command: command.type, success: true, data });
    callback();
  } });
  // Capture the production timer at the clock boundary, then await each asynchronous tick.
  t.mock.method(globalThis, "setInterval", callback => { tick = callback; return undefined; });
  const execution = new ScoutRpcExecution({ child, job: { id: state.sessionId, jobDir, sessionDir },
    launch: { initialPrompt: "Task: inspect" }, onReady: async () => {},
    onEvent: async () => { eventComplete?.(); eventComplete = undefined; }, onFailure: error => failures.push(error) });
  t.after(async () => {
    child.emit("close");
    await execution.finish("Boundary fixture ended");
    child.stdin.destroy(); child.stdout.destroy();
    await fs.promises.rm(jobDir, { recursive: true, force: true });
  });
  await execution.start();
  return { jobDir, state, child, commands, failures, execution,
    tick: () => tick(),
    ledger: () => readMailbox(jobDir),
    send: (messageId, message = "private correction") => admitMessage(jobDir, { messageId, message }, () => ({})),
    event: event => new Promise(resolve => { eventComplete = resolve; emit(event); }),
    onState: callback => { onState = callback; },
  };
}

test("unchanged active ticks avoid mailbox reads and lease writes; admission still wakes dispatch", async t => {
  const f = await fixture(t);
  const effects = { reads: 0, leases: 0 };
  const openSync = fs.openSync;
  const open = fs.promises.open;
  t.mock.method(fs, "openSync", (file, ...args) => {
    if (String(file).startsWith(path.join(f.jobDir, "mailbox."))) effects.reads++;
    return openSync(file, ...args);
  });
  t.mock.method(fs.promises, "open", (file, ...args) => {
    if (String(file).includes("mailbox.lock")) effects.leases++;
    return open(file, ...args);
  });
  syncBuiltinESMExports();
  t.after(() => { fs.openSync = openSync; fs.promises.open = open; syncBuiltinESMExports(); });
  for (let i = 0; i < 20; i++) {
    await f.event({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "x" } });
    await f.tick();
  }
  assert.deepEqual(effects, { reads: 0, leases: 0 });
  await f.send("first");
  await f.send("second");
  await f.tick();
  await f.tick();
  assert.deepEqual(f.ledger().messages.map(item => item.ack), ["queued", "queued"]);
  assert.equal(f.commands.filter(item => item.type === "prompt").length, 3);
  assert.ok(effects.leases > 0);
});

test("stable settled residual queue fails explicitly and finalizes uncertain receipts without replay", async t => {
  const f = await fixture(t);
  await f.send("queued");
  await f.tick();
  f.state.pendingMessageCount = 1;
  await f.event({ type: "agent_settled", aborted: true });
  await f.tick();
  assert.equal(f.failures.length, 1);
  assert.match(f.failures[0].message, /settled.*residual queue/i);
  await f.execution.finish("Runtime failed with residual queue");
  assert.equal(f.ledger().admission, "closed");
  assert.equal(f.ledger().messages[0].progress, "accepted");
  assert.equal(f.ledger().messages[0].outcome, "unknown");
  const commands = f.commands.length;
  await f.tick();
  assert.equal(f.commands.length, commands);
  assert.equal(f.commands.filter(item => item.type === "prompt").length, 2);
});

test("state response overtaken by a new run cannot fail a transient residual queue", async t => {
  const f = await fixture(t);
  f.state.pendingMessageCount = 1;
  await f.event({ type: "agent_settled", aborted: false });
  f.onState(() => { void f.event({ type: "agent_start" }); });
  await f.tick();
  assert.deepEqual(f.failures, []);
  assert.equal(f.child.stdin.writableEnded, false);
  f.onState(undefined);
  f.state.pendingMessageCount = 0;
  await f.event({ type: "agent_settled", aborted: false });
  await f.tick();
  assert.equal(f.child.stdin.writableEnded, true);
});

for (const stopReason of ["error", "aborted"]) {
  test(`failed associated ${stopReason} turn stays failed through retry and compaction without replay`, async t => {
    const f = await fixture(t);
    await f.send("correction");
    await f.tick();
    const envelope = messageEnvelope(f.ledger().messages[0]);
    await f.event({ type: "message_start", message: { role: "user", content: envelope } });
    await f.event({ type: "message_start", message: { role: "assistant" } });
    await f.event({ type: "turn_end", message: { role: "assistant", stopReason } });
    await f.event({ type: "agent_end", willRetry: true });
    await f.event({ type: "auto_retry_start", attempt: 1, maxAttempts: 3, delayMs: 0 });
    await f.tick();
    assert.equal(f.child.stdin.writableEnded, false);
    f.state.isCompacting = true;
    await f.event({ type: "compaction_start", reason: "overflow" });
    await f.tick();
    assert.equal(f.ledger().messages[0].progress, "delivered");
    assert.equal(f.ledger().messages[0].outcome, "failed");
    assert.equal(f.ledger().messages[0].processedAt, undefined);
    await f.event({ type: "compaction_end", reason: "overflow", aborted: false, willRetry: true });
    f.state.isCompacting = false;
    await f.event({ type: "agent_start" });
    await f.event({ type: "message_start", message: { role: "assistant" } });
    await f.event({ type: "turn_end", message: { role: "assistant", stopReason: "stop" } });
    await f.event({ type: "auto_retry_end", success: true, attempt: 1 });
    await f.event({ type: "agent_settled", aborted: false });
    await f.tick();
    assert.equal(f.child.stdin.writableEnded, true);
    assert.equal(f.ledger().messages[0].outcome, "failed");
    assert.equal(f.ledger().messages[0].processedAt, undefined);
    assert.equal(f.commands.filter(item => item.type === "prompt" && item.message === envelope).length, 1);
  });
}

test("settled but compacting state keeps accepted receipts unresolved until compaction ends", async t => {
  const f = await fixture(t);
  await f.send("queued");
  await f.tick();
  f.state.isCompacting = true;
  f.state.pendingMessageCount = 1;
  await f.event({ type: "agent_settled", aborted: false });
  await f.event({ type: "compaction_start", reason: "manual" });
  await f.tick();
  assert.deepEqual(f.failures, []);
  assert.equal(f.child.stdin.writableEnded, false);
  assert.equal(f.ledger().messages[0].progress, "accepted");
  assert.equal(f.ledger().messages[0].outcome, undefined);
  f.state.isCompacting = false;
  f.state.pendingMessageCount = 0;
  await f.event({ type: "compaction_end", reason: "manual", aborted: true, willRetry: false });
  await f.tick();
  assert.equal(f.child.stdin.writableEnded, true);
  assert.equal(f.ledger().messages[0].progress, "accepted");
  assert.equal(f.ledger().messages[0].outcome, "unknown");
});
