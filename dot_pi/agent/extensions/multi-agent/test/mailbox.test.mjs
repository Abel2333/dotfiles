import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { syncBuiltinESMExports } from "node:module";
import fsMutable from "node:fs";
import { initializeMailbox, readMailbox, readRegularJson, admitMessage, withMailbox, finishMailbox, mailboxSummary, MESSAGE_LIMITS } from "../mailbox.mjs";
import { acquireLease, releaseLease } from "../lease.mjs";

async function fixture(t) {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-mailbox-"));
  t.after(() => fs.promises.rm(dir, { recursive: true, force: true }));
  initializeMailbox(dir, "scout-job");
  await withMailbox(dir, ledger => { ledger.admission = "open"; });
  return dir;
}
const authority = () => ({ parentSessionId: "parent", jobId: "scout-job" });
const send = (dir, messageId = "one", message = "correction") => admitMessage(dir, { messageId, message }, authority);

test("durable idempotency, closed retries, conflict and capacity reject without evicting receipts", async t => {
  const dir = await fixture(t);
  const first = await send(dir);
  assert.equal(first.progress, "accepted");
  assert.deepEqual(await send(dir), first);
  await assert.rejects(send(dir, "one", "conflict"), /different body/);
  await assert.rejects(send(dir, "../bad"), /messageId/);
  await assert.rejects(send(dir, "unicode", "\u{1f600}".repeat(4097)), /16 KiB/);
  for (let i = 1; i < MESSAGE_LIMITS.messages; i++) await send(dir, `id-${i}`);
  await assert.rejects(send(dir, "overflow"), /capacity/);
  await finishMailbox(dir, "closed");
  const retry = await send(dir);
  assert.equal(retry.acceptedAt, first.acceptedAt);
  assert.equal(retry.outcome, "failed");
  await assert.rejects(send(dir, "new"), /closed/);
  assert.equal(readMailbox(dir).messages.length, 32);
  assert.equal(JSON.stringify(mailboxSummary(readMailbox(dir))).includes("correction"), false);
});

test("serialized send-first/close-first preserves all earlier admissions and rechecks authority inside gate", async t => {
  const dir = await fixture(t);
  await send(dir);
  await finishMailbox(dir, "close-first");
  await assert.rejects(send(dir, "later"), /closed/);
  assert.equal(readMailbox(dir).messages.length, 1);
  const gate = await acquireLease(path.join(dir, "mailbox.lock"), { name: "mailbox" });
  let authorized = true;
  const pending = admitMessage(dir, { messageId: "one", message: "correction" }, () => {
    assert.equal(authorized, true, "branch changed during async preparation");
    return authority();
  });
  const rejected = assert.rejects(pending, /branch changed/);
  authorized = false;
  await releaseLease(gate);
  await rejected;
});

test("send and close in separate processes share one atomic admission fence in both orders", async t => {
  const module = new URL("../mailbox.mjs", import.meta.url).href;
  for (const order of ["send-first", "close-first"]) {
    const dir = await fixture(t);
    const child = spawn(process.execPath, ["--input-type=module", "-e", `
      import * as fs from 'node:fs';
      import { admitMessage, withMailbox } from ${JSON.stringify(module)};
      const entered = () => { fs.writeSync(1, 'entered\\n'); fs.readSync(0, Buffer.alloc(1), 0, 1, null); };
      if (${JSON.stringify(order)} === 'send-first') {
        await admitMessage(${JSON.stringify(dir)}, { messageId: 'race', message: 'correction' }, () => { entered(); return {}; });
      } else {
        await withMailbox(${JSON.stringify(dir)}, ledger => { entered(); ledger.admission = 'closed'; });
      }
    `], { stdio: ["pipe", "pipe", "pipe"] });
    t.after(() => child.kill("SIGKILL"));
    const closed = new Promise(resolve => child.once("close", resolve));
    await new Promise(resolve => child.stdout.once("data", resolve));
    const competing = order === "send-first" ? finishMailbox(dir, "normal close") : assert.rejects(send(dir, "race"), /closed/);
    child.stdin.end("x");
    await competing;
    assert.equal(await closed, 0);
    assert.equal(readMailbox(dir).messages.length, order === "send-first" ? 1 : 0);
    assert.equal(readMailbox(dir).admission, "closed");
  }
});

test("cross-process closing lease excludes admission, and dead-owner recovery never replays uncertain intent", async t => {
  const dir = await fixture(t);
  await send(dir);
  const module = new URL("../mailbox.mjs", import.meta.url).href;
  const leaseModule = new URL("../lease.mjs", import.meta.url).href;
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { acquireLease } from ${JSON.stringify(leaseModule)};
    import { withMailbox } from ${JSON.stringify(module)};
    await withMailbox(${JSON.stringify(dir)}, l => { l.messages[0].dispatchStartedAt = 'intent'; });
    await acquireLease(${JSON.stringify(path.join(dir, "mailbox.lock"))}, { name: 'mailbox' });
    process.send('locked'); setInterval(() => {}, 1000);
  `], { stdio: ["ignore", "ignore", "pipe", "ipc"] });
  t.after(() => child.kill("SIGKILL"));
  await new Promise((resolve, reject) => { child.once("message", resolve); child.once("error", reject); });
  const closing = finishMailbox(dir, "supervisor crash");
  child.kill("SIGKILL");
  await new Promise(resolve => child.once("close", resolve));
  await closing;
  const item = readMailbox(dir).messages[0];
  assert.equal(item.progress, "accepted");
  assert.equal(item.outcome, "unknown");
  await assert.rejects(send(dir, "after-crash"), /closed/);
});

test("ledger reads reject symlinks, FIFO, devices and oversized JSON without blocking", async t => {
  for (const kind of ["symlink", "fifo", "oversized", "device"]) {
    const dir = await fixture(t);
    const file = path.join(dir, "mailbox.json");
    fs.unlinkSync(file);
    if (kind === "symlink") fs.symlinkSync("/dev/null", file);
    if (kind === "device") fs.symlinkSync("/dev/zero", file);
    if (kind === "fifo") assert.equal(spawnSync("mkfifo", [file]).status, 0);
    if (kind === "oversized") fs.writeFileSync(file, "x".repeat(MESSAGE_LIMITS.ledgerBytes + 1));
    assert.throws(() => readMailbox(dir));
    await assert.rejects(send(dir));
  }
});

test("bounded JSON reads allocate for the observed size and reject concurrent growth or replacement bytes", async t => {
  const dir = await fixture(t);
  const file = path.join(dir, "bounded.json");
  fs.writeFileSync(file, '{}');
  const allocate = Buffer.alloc;
  const sizes = [];
  t.mock.method(Buffer, 'alloc', (size, ...args) => { sizes.push(size); return allocate(size, ...args); });
  assert.deepEqual(readRegularJson(file), {});
  assert.deepEqual(sizes, [3]);
  const read = fsMutable.readSync;
  t.after(() => { fsMutable.readSync = read; syncBuiltinESMExports(); });
  for (const replacement of ['{}' + ' '.repeat(20), '[]', '0']) {
    fs.writeFileSync(file, '{}');
    fs.utimesSync(file, 1, 1);
    let changed = false;
    t.mock.method(fsMutable, 'readSync', (...args) => {
      const count = read(...args);
      if (!changed) {
        changed = true;
        fs.writeFileSync(file, replacement);
        fs.utimesSync(file, 2, 2);
      }
      return count;
    });
    syncBuiltinESMExports();
    assert.throws(() => readRegularJson(file), /changed|grew/);
    fsMutable.readSync = read;
    syncBuiltinESMExports();
  }
});

test("serialized ledger byte cap rejects escape-heavy bodies without modifying durable history", async t => {
  const dir = await fixture(t);
  const body = "\u0001".repeat(MESSAGE_LIMITS.bodyBytes);
  let count = 0;
  for (; count < 32; count++) {
    try { await send(dir, `escaped-${count}`, body); }
    catch (error) { assert.match(error.message, /ledger capacity/); break; }
  }
  assert(count > 0 && count < 32);
  assert.equal(readMailbox(dir).messages.length, count);
});
