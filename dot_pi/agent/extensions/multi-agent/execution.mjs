import * as fs from "node:fs";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { readControl, withControl, assertAdmission } from "./control.mjs";
import { waitForManagedResult } from "./execution-output.mjs";

/** Read Linux process identity and group evidence. Missing processes return undefined; inaccessible evidence throws. */
export function processEvidence(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error("Invalid process ID");
  try {
    const raw = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = raw.slice(raw.lastIndexOf(")") + 2).trim().split(/\s+/);
    return { pid, state: fields[0], ppid: Number(fields[1]), group: Number(fields[2]), session: Number(fields[3]), start: fields[19] };
  } catch (error) { if (error.code === "ENOENT" || error.code === "ESRCH") return undefined; throw error; }
}

/** List live members of an execution session; inaccessible kernel evidence throws. */
export function sessionMembers(session) {
  return fs.readdirSync("/proc").filter(name => /^\d+$/.test(name)).map(name => processEvidence(Number(name)))
    .filter(member => member && member.session === session && !["Z", "X"].includes(member.state));
}

function anchored(record) {
  const leader = processEvidence(record?.pid);
  return record.group === record.pid && record.session === record.pid && leader && leader.start === record.start && leader.group === record.pid && leader.session === record.pid && !["Z", "X"].includes(leader.state);
}

/** Inspect an anchored detached session, including ordinary job-control groups. Unknown/reused identities never prove stop. */
export function inspectExecution(record) {
  try {
    if (record?.phase === "not-spawned" && record.pid === undefined && record.reason === "spawn-failed") return "stopped";
    if (!record?.pid || !record.start || record.group !== record.pid || record.session !== record.pid) return "unverified";
    const leader = processEvidence(record.pid);
    if (leader && (leader.start !== record.start || leader.group !== record.group || leader.session !== record.session)) return "unverified";
    if (sessionMembers(record.session).length) return "live";
    return "stopped";
  } catch { return "unverified"; }
}

/** Signal verified session members while keeping the leader alive as the identity anchor.
 * Revalidate a live member before each group signal; members sharing the anchor group
 * receive individual signals. Returns false on inaccessible or changed evidence.
 */
export function signalSessionMembers(record, signal) {
  if (!["SIGTERM", "SIGKILL"].includes(signal)) throw new Error("Unsupported execution signal");
  try {
    if (!anchored(record)) return false;
    const groups = new Set();
    for (const member of sessionMembers(record.session)) {
      if (member.pid === record.pid) continue;
      if (!anchored(record)) return false;
      const current = processEvidence(member.pid);
      if (!current || current.start !== member.start || current.session !== record.session || current.group !== member.group) continue;
      try {
        if (member.group === record.group) process.kill(member.pid, signal);
        else if (!groups.has(member.group)) { process.kill(-member.group, signal); groups.add(member.group); }
      } catch (error) { if (error.code !== "ESRCH") throw error; }
    }
    return true;
  } catch { return false; }
}

/** Request termination only through a verified identity. Guardians retain the session anchor until all members stop. */
export function signalExecution(record, signal) {
  if (!["SIGTERM", "SIGKILL"].includes(signal)) throw new Error("Unsupported execution signal");
  try {
    if (!anchored(record)) return false;
    if (record.guardian === true) process.kill(record.pid, signal === "SIGKILL" ? "SIGUSR2" : signal);
    else {
      if (!signalSessionMembers(record, signal) || !anchored(record)) return false;
      process.kill(record.pid, signal);
    }
    return true;
  } catch { return false; }
}

function registryDigest(control) {
  return createHash("sha256").update(JSON.stringify({ jobId: control.jobId, generation: control.generation, executions: control.executions })).digest("hex");
}
function sealed(control) {
  return control.admission === "closed" && typeof control.generation === "string" &&
    control.stopSeal?.version === 1 && control.stopSeal.generation === control.generation &&
    control.stopSeal.digest === registryDigest(control);
}
function observe(control, inspect = inspectExecution) {
  if (control.stopSeal) {
    if (!sealed(control)) return { state: "unverified" };
    return { state: "stopped", groups: control.executions.map(record => ({ id: record.id, state: "stopped" })) };
  }
  const groups = control.executions.map(record => ({ id: record.id, state: inspect(record) }));
  return { state: groups.some(g => g.state === "unverified") ? "unverified" : groups.some(g => g.state === "live") ? "live" : "stopped", groups };
}

/** Persist a stop seal under the control lock only after closed admission and kernel quiescence.
 * Optional inspect supplies a process-evidence boundary for deterministic tests. Returns proof;
 * damaged control rejects and live/unverified registries remain unsealed and protected.
 */
export async function sealExecutionStop(job, inspect = inspectExecution) {
  if (!job.interruptCapability) return { state: "legacy" };
  return withControl(job.jobDir, control => {
    if (!control || control.jobId !== job.id || control.admission !== "closed") return { state: "unverified" };
    const proof = observe(control, inspect);
    if (proof.state === "stopped" && !control.stopSeal) {
      control.generation ??= randomUUID();
      control.stopSeal = { version: 1, generation: control.generation, digest: registryDigest(control) };
    }
    return proof;
  });
}

/** Observe managed tool groups. A missing/damaged new-capability ledger retains protection. */
export function executionProof(job, inspect = inspectExecution) {
  if (!job.interruptCapability) return { state: "legacy" };
  try {
    const control = readControl(job.jobDir);
    if (!control || control.jobId !== job.id) throw new Error("Missing control");
    return observe(control, inspect);
  } catch { return { state: "unverified" }; }
}

/** Terminate verified managed groups for explicit abort/orphan recovery only; callers must recheck proof before release. */
export function signalManagedExecutions(job, signal) {
  if (!job.interruptCapability) return;
  const control = readControl(job.jobDir);
  if (!control || control.jobId !== job.id || sealed(control)) return;
  for (const record of control.executions) signalExecution(record, signal);
}

/** Provide the supported Bash operations seam with registration-before-execution and a pinned group guardian. */
export function managedBashOperations(dir, shellConfig) {
  return { async exec(command, cwd, { onData, signal, timeout, env }) {
    if (timeout !== undefined && (!Number.isFinite(timeout) || timeout <= 0 || timeout * 1000 > 2147483647)) throw new Error("Invalid timeout");
    assertAdmission(dir, signal);
    const config = typeof shellConfig === "function" ? shellConfig() : shellConfig;
    const id = randomUUID();
    let child;
    let record;
    // Persist the intent before spawn. If the parent dies in the handshake, no user command can run.
    await withControl(dir, control => {
      assertAdmission(dir, signal);
      if (!control || control.executions.length >= 4096) throw new Error("Managed execution capacity unavailable");
      control.executions.push({ id, phase: "preparing" });
    });
    child = spawn(process.execPath, [fileURLToPath(new URL("./execution-wrapper.mjs", import.meta.url)), dir, id], {
      cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    const result = waitForManagedResult(child, onData);
    const ready = new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", () => reject(new Error("Managed shell handshake exited")));
      child.on("message", message => {
        if (message.type === "ready") resolve(message);
      });
    });
    // Attach immediately: an early spawn failure must not create an unhandled rejection.
    result.catch(() => {});
    let timer;
    let timedOut = false;
    // Match Pi's local Bash cancellation: its tool AbortSignal/timeout kills the owned group.
    // Cooperative RPC itself never escalates a noncooperative tool or a transport failure.
    const abort = () => { if (record) signalExecution(record, "SIGKILL"); };
    try {
      await ready;
      await withControl(dir, control => {
        assertAdmission(dir, signal);
        record = control.executions.find(item => item.id === id);
        if (!record || inspectExecution(record) !== "live") throw new Error("Managed shell identity unavailable");
        record.phase = "admitted";
      });
      assertAdmission(dir, signal);
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) throw new Error("aborted");
      child.send({ type: "execute", command, shellConfig: config });
      if (timeout !== undefined) timer = setTimeout(() => { timedOut = true; abort(); }, timeout * 1000);
      const value = await result;
      if (signal?.aborted) throw new Error("aborted");
      if (timedOut) throw new Error(`timeout:${timeout}`);
      return value;
    } catch (error) {
      if (!child.pid) await withControl(dir, control => {
        const item = control?.executions.find(item => item.id === id);
        if (item?.phase === "preparing") Object.assign(item, { phase: "not-spawned", reason: "spawn-failed" });
      });
      if (signal?.aborted) throw new Error("aborted");
      if (timedOut) throw new Error(`timeout:${timeout}`);
      throw error;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      child.stdout.removeListener("data", onData);
      child.stderr.removeListener("data", onData);
      child.stdout.resume(); child.stderr.resume();
      if (child.connected) child.disconnect();
      child.unref();
    }
  } };
}
