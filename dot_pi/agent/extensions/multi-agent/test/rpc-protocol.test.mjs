import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import test from "node:test";
import { JsonlDecoder, RpcProtocol } from "../rpc-protocol.mjs";

test("JSONL preserves chunked UTF-8 and Unicode separators; rejects incomplete or oversized records", () => {
  const records = [];
  const decoder = new JsonlDecoder(record => records.push(record));
  const expected = { text: "a\u{1f600}\u2028\u2029b" };
  for (const byte of Buffer.from(JSON.stringify(expected) + "\r\n")) decoder.push(Buffer.from([byte]));
  decoder.end();
  assert.deepEqual(records, [expected]);
  assert.throws(() => new JsonlDecoder(() => {}, 5).push(Buffer.from("123456")), /cap/);
  const broken = new JsonlDecoder(() => {});
  broken.push(Buffer.from("{"));
  assert.throws(() => broken.end(), /Incomplete/);
});

test("control RPC bypasses a stuck prompt, correlates out of order and retains normal accounting", async () => {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  const writes = [];
  child.stdin = new Writable({ write(chunk, _encoding, callback) { writes.push(JSON.parse(chunk)); callback(); } });
  const failures = [];
  const rpc = new RpcProtocol(child, () => {}, error => failures.push(error));
  const respond = (record, data) => child.stdout.write(JSON.stringify({ type: "response", id: record.id, command: record.type, success: true, data }) + "\n");
  const prompt = rpc.command("prompt", { message: "gated input" });
  const clear = rpc.control("clear_queue");
  await assert.rejects(rpc.control("abort"), /pending/);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(writes.map(item => item.type), ["prompt", "clear_queue"]);
  respond(writes[1], { steering: [], followUp: [] });
  await clear;
  const abort = rpc.control("abort");
  await new Promise(resolve => setImmediate(resolve));
  respond(writes[2]);
  await abort;
  assert.equal(rpc.accounting.size, 1);
  await assert.rejects(rpc.end(), /pending/);
  respond(writes[0], { disposition: "started" });
  await prompt;
  assert.equal(rpc.accounting.size, 0);
  await rpc.end();
  assert.deepEqual(failures, []);
});

test("control deadline retains unresolved command identities and never invents settlement", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stdin = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
  const failures = [];
  const rpc = new RpcProtocol(child, () => {}, error => failures.push(error), { commandTimeoutMs: 20 });
  const normal = assert.rejects(rpc.command("prompt", { message: "stuck" }), /timed out/);
  const control = assert.rejects(rpc.control("abort"), /timed out/);
  t.mock.timers.tick(20);
  await Promise.all([normal, control]);
  assert.equal(rpc.accounting.size, 2);
  assert.equal(failures.length, 1);
  await assert.rejects(rpc.end(), /pending/);
});

test("RPC ACK resolves before completion, serializes command correlation, honors backpressure and cancels UI", async () => {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  let release;
  const writes = [];
  child.stdin = new Writable({ highWaterMark: 1, write(chunk, _encoding, callback) {
    writes.push(JSON.parse(chunk)); release = callback;
  } });
  const events = [];
  const failures = [];
  const rpc = new RpcProtocol(child, event => events.push(event), error => failures.push(error));
  const prompt = rpc.command("prompt", { message: "a".repeat(16384), streamingBehavior: "steer" });
  await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(rpc.command("get_state"), /pending/);
  const command = writes[0];
  child.stdout.write(JSON.stringify({ type: "extension_ui_request", id: "ui", method: "confirm" }) + "\n");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(writes.length, 1);
  release();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(writes[1], { type: "extension_ui_response", id: "ui", cancelled: true });
  release();
  child.stdout.write(JSON.stringify({ type: "response", id: command.id, command: "prompt", success: true, data: { disposition: "queued" } }) + "\n");
  assert.deepEqual(await prompt, { disposition: "queued" });
  assert.deepEqual(events, []);
  child.stdout.write('{"type":"agent_settled","aborted":false}\n');
  assert.equal(events[0].type, "agent_settled");
  await rpc.end();
  assert.deepEqual(failures, []);
});
