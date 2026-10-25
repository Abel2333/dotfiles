import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import test from "node:test";
import { waitForManagedResult } from "../execution-output.mjs";

function fixture(t) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  const chunks = [];
  let done = false;
  const result = waitForManagedResult(child, chunk => chunks.push(chunk));
  result.then(() => { done = true; }, () => { done = true; });
  return { child, result, chunks, done: () => done };
}

test("shell result drains buffered output and rearms quiet grace on every late chunk", async t => {
  const f = fixture(t);
  f.child.stdout.write("before");
  f.child.emit("message", { type: "result", exitCode: 7 });
  await Promise.resolve();
  assert.equal(f.done(), false);
  t.mock.timers.tick(90);
  f.child.stderr.write("late");
  t.mock.timers.tick(90);
  await Promise.resolve();
  assert.equal(f.done(), false);
  f.child.stdout.write("tail");
  t.mock.timers.tick(100);
  assert.deepEqual(await f.result, { exitCode: 7 });
  assert.equal(Buffer.concat(f.chunks).toString(), "beforelatetail");
});

test("exit before buffered result IPC is harmless, and large bursts drain exactly through close", async t => {
  const f = fixture(t);
  f.child.emit("exit", 0);
  f.child.emit("message", { type: "result", exitCode: 19 });
  const burst = Buffer.alloc(4 * 1024 * 1024, 113);
  f.child.stdout.write(burst);
  f.child.stderr.write(Buffer.from("stderr-tail"));
  f.child.emit("close", 0);
  assert.deepEqual(await f.result, { exitCode: 19 });
  assert.deepEqual(Buffer.concat(f.chunks), Buffer.concat([burst, Buffer.from("stderr-tail")]));
});

test("missing result rejects after IPC disconnect and a quiet drain even if inherited pipes stay open", async t => {
  const f = fixture(t);
  const rejected = assert.rejects(f.result, /before result/);
  f.child.emit("exit", 1);
  t.mock.timers.tick(1000);
  await Promise.resolve();
  assert.equal(f.done(), false, "exit alone cannot outrun result IPC");
  f.child.emit("disconnect");
  t.mock.timers.tick(90);
  f.child.stderr.write("buffered-error");
  t.mock.timers.tick(90);
  await Promise.resolve();
  assert.equal(f.done(), false);
  t.mock.timers.tick(10);
  await rejected;
  assert.equal(Buffer.concat(f.chunks).toString(), "buffered-error");
});

test("missing result rejects only when wrapper close confirms IPC and output drained", async t => {
  const f = fixture(t);
  const rejected = assert.rejects(f.result, /before result/);
  f.child.emit("exit", 1);
  t.mock.timers.tick(1000);
  await Promise.resolve();
  assert.equal(f.done(), false);
  f.child.emit("close", 1);
  await rejected;
});
