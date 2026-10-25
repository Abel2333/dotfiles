import * as fs from "node:fs";
import * as path from "node:path";
import { assertAdmission, withControl, readControl } from "./control.mjs";
import { randomUUID } from "node:crypto";
import { acquireLease, releaseLease } from "./lease.mjs";

export const MESSAGE_LIMITS = Object.freeze({ messages: 32, bodyBytes: 16 * 1024, ledgerBytes: 1024 * 1024 });
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/;

/** Validate public message keys and exact UTF-8 bodies; throw on unsafe or oversized input. */
export function validateMessage(messageId, message) {
  if (typeof messageId !== "string" || !SAFE_ID.test(messageId)) throw new Error("Invalid messageId");
  if (typeof message !== "string" || !message.trim() || Buffer.byteLength(message, "utf8") > MESSAGE_LIMITS.bodyBytes || !message.isWellFormed()) {
    throw new Error("Message must be nonblank valid Unicode and at most 16 KiB UTF-8");
  }
}

/** Read bounded regular JSON without following symlinks or blocking on special files. Throws on unsafe input. */
export function readRegularJson(file, cap = MESSAGE_LIMITS.ledgerBytes) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stat.size > BigInt(cap) || stat.size < 1n) throw new Error("Invalid bounded regular JSON file");
    const size = Number(stat.size);
    const buffer = Buffer.alloc(size + 1);
    let length = 0;
    for (;;) {
      const count = fs.readSync(fd, buffer, length, buffer.length - length, null);
      length += count;
      if (length > size) throw Object.assign(new Error("JSON file grew during read"), { code: "ERR_JSON_CHANGED" });
      if (!count) break;
    }
    if (length !== size || statSignature(stat) !== statSignature(fs.fstatSync(fd, { bigint: true }))) {
      throw Object.assign(new Error("JSON file changed during read"), { code: "ERR_JSON_CHANGED" });
    }
    try { return JSON.parse(buffer.subarray(0, length).toString("utf8")); }
    catch { throw new SyntaxError("Invalid bounded regular JSON"); }
  } finally { fs.closeSync(fd); }
}

function assertDirectory(dir) {
  if (!path.isAbsolute(dir) || fs.realpathSync(dir) !== dir || !fs.lstatSync(dir).isDirectory()) throw new Error("Invalid mailbox directory");
}

function ledgerPath(dir) { return path.join(dir, "mailbox.json"); }
function statSignature(stat) {
  return [stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
}

/** Return a cheap change hint without opening the ledger; never use it to authorize a mutation. Throws on stat failure. */
export function mailboxSignature(dir) {
  return statSignature(fs.lstatSync(ledgerPath(dir), { bigint: true }));
}
function save(dir, ledger) {
  const text = JSON.stringify(ledger) + "\n";
  if (Buffer.byteLength(text) > MESSAGE_LIMITS.ledgerBytes) throw new Error("Mailbox ledger capacity exceeded");
  const temporary = path.join(dir, `mailbox.${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temporary, text, { flag: "wx", mode: 0o600 });
    fs.renameSync(temporary, ledgerPath(dir));
  } finally { fs.rmSync(temporary, { force: true }); }
}

/** Read a private ledger, or undefined for legacy jobs. Never returns more than the fixed retention cap. */
export function readMailbox(dir) {
  assertDirectory(dir);
  let ledger;
  try { ledger = readRegularJson(ledgerPath(dir)); }
  catch (error) { if (error.code === "ENOENT") return undefined; throw error; }
  if (ledger.version !== 1 || !SAFE_ID.test(ledger.jobId) || !Array.isArray(ledger.messages) || ledger.messages.length > MESSAGE_LIMITS.messages || !Number.isSafeInteger(ledger.revision)) throw new Error("Invalid mailbox ledger");
  const ids = new Set();
  for (const item of ledger.messages) {
    validateMessage(item.messageId, item.body);
    if (ids.has(item.messageId) || !SAFE_ID.test(item.marker) || !["accepted", "delivered", "processed"].includes(item.progress)) throw new Error("Invalid mailbox receipt");
    ids.add(item.messageId);
  }
  return ledger;
}

/** Serialize bounded mailbox mutation with admission/close across processes; callback must be synchronous. */
export async function withMailbox(dir, operation) {
  assertDirectory(dir);
  // Lease reads also reject special files before entering the shared lease implementation.
  for (const name of ["mailbox.lock", "mailbox.lock.recovery"]) {
    try {
      const record = readRegularJson(path.join(dir, name), 8192);
      if (typeof record.token !== "string" || !SAFE_ID.test(record.token)) throw new Error("Invalid mailbox lease token");
      try { readRegularJson(path.join(dir, `${name}.${record.token}.owner`), 8192); }
      catch (error) { if (error.code !== "ENOENT") throw error; }
    } catch (error) { if (error.code !== "ENOENT") throw error; }
  }
  const lease = await acquireLease(path.join(dir, "mailbox.lock"), { name: "mailbox", waitMs: 5000 });
  try {
    const mutate = () => {
      const ledger = readMailbox(dir);
      const before = JSON.stringify(ledger);
      const result = operation(ledger);
      if (result?.then) throw new Error("Mailbox critical section must be synchronous");
      if (ledger && JSON.stringify(ledger) !== before) {
        ledger.revision++;
        save(dir, ledger);
      }
      return result;
    };
    return readControl(dir) ? await withControl(dir, mutate) : mutate();
  } finally { await releaseLease(lease); }
}

/** Initialize a closed-until-ready mailbox for a new job. Call only before spawning its supervisor. */
export function initializeMailbox(dir, jobId) {
  assertDirectory(dir);
  if (!SAFE_ID.test(jobId) || fs.existsSync(ledgerPath(dir))) throw new Error("Mailbox already exists or job ID is invalid");
  save(dir, { version: 1, jobId, revision: 0, admission: "starting", messages: [] });
}

/** Return bounded public receipts with no bodies, markers, or prompt content. */
export function mailboxSummary(ledger) {
  if (!ledger) return undefined;
  return { revision: ledger.revision, admission: ledger.admission, receipts: ledger.messages.map(receipt) };
}

function receipt(item) {
  const { body, marker, provenance, ...publicFields } = item;
  return publicFields;
}

/** Observe auxiliary messaging metadata without writes; unavailable ledgers never masquerade as an empty mailbox. */
export function observeMailbox(dir, required = false) {
  try {
    const ledger = readMailbox(dir);
    if (required && !ledger) throw new Error("Missing RPC mailbox");
    return mailboxSummary(ledger);
  }
  catch { return { availability: "unavailable", admission: "unavailable", receipts: [] }; }
}

/** Build the exact non-command envelope. Full content equality, not marker substring matching, proves correlation. */
export function messageEnvelope(item) {
  return `Delegated scout supplemental message [${item.marker}]\nThis supplements the original frozen assignment and does not change its authority or goal binding.\nMessage ID: ${item.messageId}\n\n${item.body}\n\nEnd supplemental message [${item.marker}]`;
}

/** Admit one message durably under the close gate; authorize synchronously at commit. Identical retries only observe. */
export async function admitMessage(dir, { messageId, message }, authorize) {
  validateMessage(messageId, message);
  const admit = () => withMailbox(dir, ledger => {
    if (!ledger) throw new Error("Job has no RPC mailbox");
    const existing = ledger.messages.find(item => item.messageId === messageId);
    if (existing && existing.body !== message) throw new Error("messageId already has a different body");
    const provenance = authorize(Boolean(existing), ledger);
    if (existing) return receipt(existing);
    assertAdmission(dir);
    if (ledger.admission !== "open") throw new Error("Message admission is closed");
    if (ledger.messages.length >= MESSAGE_LIMITS.messages) throw new Error("Mailbox message capacity exceeded");
    const item = { messageId, body: message, marker: randomUUID(), ordinal: ledger.messages.length + 1,
      progress: "accepted", acceptedAt: new Date().toISOString(), provenance };
    ledger.messages.push(item);
    return receipt(item);
  });
  // Admission is committed by the mailbox lease; the stop gate is checked inside it.
  // Interrupt closes the gate before closing the mailbox, so no post-stop dispatch can follow.
  return admit();
}

/** Close admission and conservatively resolve unfinished receipts after exit/orphaning; never replay dispatch intents. */
export async function finishMailbox(dir, reason) {
  return withMailbox(dir, ledger => {
    if (!ledger) return;
    ledger.admission = "closed";
    for (const item of ledger.messages) {
      if (item.outcome || item.progress === "processed") continue;
      item.outcome = item.dispatchStartedAt ? "unknown" : "failed";
      item.reason = reason;
    }
  });
}
