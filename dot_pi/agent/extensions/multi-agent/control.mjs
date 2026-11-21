import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { acquireLease, releaseLease } from "./lease.mjs";
import { readRegularJson } from "./bounded-json.mjs";

/** Atomically persist private control evidence; callers serialize updates with withControl. */
export function saveControlFile(file, value) {
  const temporary = `${file}.${randomUUID()}.tmp`;
  const fd = fs.openSync(temporary, "wx", 0o600);
  try { fs.writeFileSync(fd, JSON.stringify(value) + "\n"); fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
  try { fs.renameSync(temporary, file); }
  finally { fs.rmSync(temporary, { force: true }); }
}

/** Initialize the immutable capability and shared stop gate before any supervisor spawn. */
export function initializeControl(dir, jobId) {
  const file = path.join(dir, "control.json");
  if (fs.existsSync(file)) throw new Error("Control already initialized");
  saveControlFile(file, { version: 1, jobId, generation: randomUUID(), admission: "open", executions: [] });
}

function readStableControlJson(file, cap, allowDisappearance = false) {
  // Atomic replacement can unlink an otherwise valid descriptor during validation.
  // Retry that specific transient condition; never reinterpret vanished control as legacy.
  for (let attempt = 0; attempt < 3; attempt++) {
    try { return readRegularJson(file, cap); }
    catch (error) {
      if (attempt > 0 && error.code === "ENOENT" && !allowDisappearance) {
        throw Object.assign(new Error("Control evidence disappeared during read"), { code: "ERR_CONTROL_UNAVAILABLE" });
      }
      if (error.code !== "ERR_JSON_CHANGED" || attempt === 2) throw error;
    }
  }
}

/** Read validated control evidence with at most three transient-change attempts. Missing legacy capability returns undefined; damaged evidence throws. */
export function readControl(dir) {
  let value;
  try { value = readStableControlJson(path.join(dir, "control.json")); }
  catch (error) { if (error.code === "ENOENT") return undefined; throw error; }
  if (value.version !== 1 || typeof value.jobId !== "string" || !["open", "closed"].includes(value.admission) ||
      !Array.isArray(value.executions) || value.executions.length > 4096) throw new Error("Invalid execution control record");
  return value;
}

/** Serialize stop, approval publication/consumption, completion and execution admission. Callback must be synchronous. */
export async function withControl(dir, operation) {
  if (!path.isAbsolute(dir) || fs.realpathSync(dir) !== dir || !fs.lstatSync(dir).isDirectory()) throw new Error("Invalid control directory");
  for (const name of ["control.lock", "control.lock.recovery"]) {
    try { readStableControlJson(path.join(dir, name), 8192, true); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
  }
  const lease = await acquireLease(path.join(dir, "control.lock"), { name: "execution-control", waitMs: 5000 });
  try {
    const control = readControl(dir);
    const before = JSON.stringify(control);
    const result = operation(control);
    if (result?.then) throw new Error("Control critical section must be synchronous");
    if (control && before !== JSON.stringify(control)) saveControlFile(path.join(dir, "control.json"), control);
    return result;
  } finally { await releaseLease(lease); }
}

/** Fail closed on stopped/damaged capability; legacy approval directories remain compatible. */
export function assertAdmission(dir, signal, required = false) {
  if (signal?.aborted) throw new Error("Operation cancelled");
  const control = readControl(dir);
  if (required && !control) throw new Error("Job stop gate unavailable");
  if (control && control.admission !== "open") throw new Error("Job stop gate is closed");
}

/** Persist an idempotent interrupt request. Authorization runs at the same commit boundary; no goal revision is required. */
export async function requestInterrupt(dir, authorize = () => {}) {
  return withControl(dir, control => {
    if (!control) throw new Error("Legacy job has no cooperative interrupt capability; use explicit abort");
    authorize();
    if (control.interruption) return structuredClone(control.interruption);
    if (control.completion) return { state: control.completion.state === "stopped" ? "stopped" : "unconfirmed", method: "natural", reason: "Completion won before interruption", lastEvidence: control.completion };
    control.admission = "closed";
    control.interruption = { state: "requested", requestedAt: new Date().toISOString(), method: "rpc-clear-queue-abort", lastEvidence: "Durable stop gate closed" };
    return structuredClone(control.interruption);
  });
}

/** Update a retained interrupt receipt without losing earlier acknowledgement/evidence. */
export async function updateInterrupt(dir, patch) {
  return withControl(dir, control => {
    if (control?.interruption) Object.assign(control.interruption, patch);
  });
}
