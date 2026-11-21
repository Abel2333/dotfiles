import { initializeControl, readControl, requestInterrupt, withControl, updateInterrupt } from "./control.mjs";
import { executionProof, sealExecutionStop, signalManagedExecutions } from "./execution.mjs";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { validateResumeSource, validateCompletedSource } from "./resume";
import { readSessionBytes } from "./session-history";
import { readResumeBytes, parseResumeJson } from "./resume-history";
import { assertSourceDirectory, validateFollowupSource } from "./continuation";
import { newExecutionEntryFilter } from "./continuation-boundary.mjs";
import { readRegularJson } from "./bounded-json.mjs";
import { initializeMailbox, observeMailbox, admitMessage, finishMailbox } from "./mailbox.mjs";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  listPendingApprovals,
  resolveApprovalRequest,
  type ApprovalResponse,
} from "../security/approval";
import {
  acquireLease,
  leaseReference,
  releaseLease,
  transferLease,
} from "./lease.mjs";
import {
  AGENT_DIR,
  MULTI_AGENT_LEASE_DIR,
  canonicalGitWorktreeRoot,
  worktreeWriterLeasePath,
} from "./lease-scope.mjs";
import { truncateUtf8 } from "./limits.mjs";
import { prepareAgentLaunch } from "./runner";
import { validatePlanGrant } from "./plan-execution.mjs";
import type {
  ActivityEvent,
  AgentConfig,
  DelegatedTask,
  JobLiveSnapshot,
  JobObservation,
  JobResultSnapshot,
  JobSnapshot,
  JobState,
  LaunchConfig,
  LeaseHandle,
  LeaseReference,
  ParentTaskOwner,
  PlanGrant,
  PreparedWorkspace,
  ProcessIdentityState,
  ProcessRecord,
  SubagentJobRecord,
  UsageStats,
} from "./types";
import { TERMINAL_JOB_STATES } from "./types";
import { observeSnapshots, resolveWaitSeconds } from "./wait-policy.mjs";

const JOBS_ROOT = path.join(AGENT_DIR, "subagent-sessions");
const FEASIBILITY_LEASE_PATH = path.join(
  MULTI_AGENT_LEASE_DIR,
  "feasibility.lock",
);
const IMPLEMENTER_CAPACITY_GUARD_PATH = path.join(
  MULTI_AGENT_LEASE_DIR,
  "implementer-capacity.lock",
);
const IMPLEMENTER_CAPACITY_PATH = path.join(
  AGENT_DIR,
  "multi-agent",
  "implementer-capacity.json",
);
const LEGACY_PROJECT_WRITER_PATH = path.join(
  MULTI_AGENT_LEASE_DIR,
  "project-writer.lock",
);
const DEFAULT_MAX_IMPLEMENTERS = 5;
const MAX_CONFIGURED_IMPLEMENTERS = 64;
const IMPLEMENTER_LEASE_WAIT_MS = 1000;
const SUPERVISOR_PATH = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "supervisor.mjs",
);
const ACTIVE_STATES = new Set<JobState>(["queued", "running", "aborting"]);
const CHILD_TERMINATION_GRACE_MS = 5000;
const SUPERVISOR_TERMINATION_GRACE_MS = 6500;
const SESSION_OUTPUT_READ_CAP = 256 * 1024;
const SESSION_JSON_LINE_CAP = 4 * 1024 * 1024;
const ACTIVITY_JSON_LINE_CAP = 64 * 1024;

function ownerPath(jobDir: string): string {
  return path.join(jobDir, "parent-owner.json");
}

function validateParentOwner(owner: ParentTaskOwner | undefined): ParentTaskOwner | undefined {
  if (owner === undefined) return undefined;
  if (owner.version !== 1 || !/^[0-9a-f-]{36}$/i.test(owner.parentTaskId) ||
      !Number.isSafeInteger(owner.parentPid) || owner.parentPid <= 0 ||
      typeof owner.parentStartToken !== "string" || !owner.parentStartToken ||
      typeof owner.sessionId !== "string" || !owner.sessionId ||
      typeof owner.branchId !== "string" || !owner.branchId) {
    throw new Error("Trusted parent owner identity is invalid");
  }
  if (procStartToken(owner.parentPid) !== owner.parentStartToken) {
    throw new Error("Trusted parent owner process identity changed before dispatch");
  }
  return Object.freeze({ ...owner });
}

function emptyUsage(): UsageStats {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cost: 0,
    contextTokens: 0,
    turns: 0,
  };
}

async function atomicWriteJson(
  filePath: string,
  value: unknown,
): Promise<void> {
  await fs.promises.mkdir(path.dirname(filePath), {
    recursive: true,
    mode: 0o700,
  });
  const tmp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  await fs.promises.writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  await fs.promises.rename(tmp, filePath);
}

async function readJson<T>(filePath: string): Promise<T> {
  return JSON.parse(await fs.promises.readFile(filePath, "utf8")) as T;
}

interface ImplementerCapacityRecord {
  version: 1;
  limit: number;
  updatedAt: string;
}

interface LegacyWriterRetirementRecord {
  version: 1;
  name: "project-writer:retired";
  token: string;
  ownerPid: 0;
  retiredProjectWriter: true;
  createdAt: string;
}

function legacyWriterRetirementRecord(): LegacyWriterRetirementRecord {
  return {
    version: 1,
    name: "project-writer:retired",
    token: randomUUID(),
    ownerPid: 0,
    retiredProjectWriter: true,
    createdAt: new Date().toISOString(),
  };
}

function isLegacyWriterRetired(
  value: unknown,
): value is LegacyWriterRetirementRecord {
  if (!value || typeof value !== "object") return false;
  const record = value as Partial<LegacyWriterRetirementRecord>;
  return (
    record.version === 1 &&
    record.name === "project-writer:retired" &&
    record.retiredProjectWriter === true &&
    typeof record.token === "string" &&
    Boolean(record.token)
  );
}

async function publishLegacyWriterRetirement(): Promise<void> {
  await fs.promises.mkdir(path.dirname(LEGACY_PROJECT_WRITER_PATH), {
    recursive: true,
    mode: 0o700,
  });
  const candidate = `${LEGACY_PROJECT_WRITER_PATH}.${process.pid}.${randomUUID()}.candidate`;
  try {
    const handle = await fs.promises.open(candidate, "wx", 0o600);
    try {
      await handle.writeFile(
        `${JSON.stringify(legacyWriterRetirementRecord(), null, 2)}\n`,
        "utf8",
      );
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fs.promises.link(candidate, LEGACY_PROJECT_WRITER_PATH);
  } finally {
    await fs.promises.rm(candidate, { force: true });
  }
}

async function ensureLegacyProjectWriterRetired(
  jobId: string,
  signal?: AbortSignal,
  noRecovery = false,
): Promise<void> {
  for (;;) {
    try {
      const existing = await readJson<unknown>(LEGACY_PROJECT_WRITER_PATH);
      if (isLegacyWriterRetired(existing)) return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      try {
        await publishLegacyWriterRetirement();
        return;
      } catch (publishError) {
        if ((publishError as NodeJS.ErrnoException).code === "EEXIST") {
          continue;
        }
        throw publishError;
      }
    }

    let legacyLease: LeaseHandle;
    try {
      legacyLease = (await acquireLease(LEGACY_PROJECT_WRITER_PATH, {
        name: "project-writer:migration",
        jobId,
        signal,
        waitMs: 0,
        canRecover: noRecovery ? async () => false : canRecoverJobLease,
      })) as LeaseHandle;
    } catch (error) {
      throw new Error(
        `Legacy project writer is still active; wait for it to finish before starting a new implementer: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    let replaced = false;
    try {
      const current = await readJson<{ token?: string }>(
        LEGACY_PROJECT_WRITER_PATH,
      );
      if (current.token !== legacyLease.token) {
        throw new Error(
          "Legacy project writer changed during protocol retirement",
        );
      }
      await atomicWriteJson(
        LEGACY_PROJECT_WRITER_PATH,
        legacyWriterRetirementRecord(),
      );
      replaced = true;
      await fs.promises.rm(
        `${LEGACY_PROJECT_WRITER_PATH}.${legacyLease.token}.owner`,
        { force: true },
      );
      return;
    } finally {
      if (!replaced) {
        await releaseLease(leaseReference(legacyLease));
      }
    }
  }
}

/**
 * Resolve the configured global implementer capacity.
 *
 * @param env Environment containing PI_MULTI_AGENT_MAX_IMPLEMENTERS.
 * @returns A positive implementer limit no greater than the safety cap.
 * @throws When the configured value is not a strict supported integer.
 */
export function configuredImplementerLimit(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = env.PI_MULTI_AGENT_MAX_IMPLEMENTERS;
  if (raw === undefined) return DEFAULT_MAX_IMPLEMENTERS;
  if (!/^[1-9]\d*$/.test(raw)) {
    throw new Error(
      "PI_MULTI_AGENT_MAX_IMPLEMENTERS must be a positive decimal integer",
    );
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value > MAX_CONFIGURED_IMPLEMENTERS) {
    throw new Error(
      `PI_MULTI_AGENT_MAX_IMPLEMENTERS must be between 1 and ${MAX_CONFIGURED_IMPLEMENTERS}`,
    );
  }
  return value;
}

function implementerSlotPath(index: number): string {
  return path.join(
    MULTI_AGENT_LEASE_DIR,
    `implementer-slot-${index + 1}.lock`,
  );
}

function isLeaseContention(error: unknown, namePrefix: string): boolean {
  if (!(error instanceof Error)) return false;
  if (!error.message.startsWith(`Lease ${namePrefix}`)) return false;
  return (
    error.message.includes(" is held") ||
    error.message.includes(" recovery is already in progress") ||
    error.message.includes(" recovery started during acquisition")
  );
}

async function readImplementerCapacity(): Promise<
  ImplementerCapacityRecord | undefined
> {
  try {
    const record = await readJson<ImplementerCapacityRecord>(
      IMPLEMENTER_CAPACITY_PATH,
    );
    if (
      record.version !== 1 ||
      !Number.isSafeInteger(record.limit) ||
      record.limit < 1 ||
      record.limit > MAX_CONFIGURED_IMPLEMENTERS
    ) {
      throw new Error("Invalid implementer capacity record");
    }
    return record;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function reconcileReservedImplementerSlots(noRecovery = false): Promise<boolean> {
  let entries: string[];
  try {
    entries = await fs.promises.readdir(MULTI_AGENT_LEASE_DIR);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }

  let active = false;
  for (const entry of entries) {
    const match = /^implementer-slot-(\d+)\.lock$/.exec(entry);
    if (!match) continue;
    const index = Number(match[1]) - 1;
    let probe: LeaseHandle;
    try {
      probe = (await acquireLease(implementerSlotPath(index), {
        name: `implementer-slot:${index + 1}`,
        waitMs: 0,
        canRecover: noRecovery ? async () => false : canRecoverJobLease,
      })) as LeaseHandle;
    } catch (error) {
      if (isLeaseContention(error, "implementer-slot:")) {
        active = true;
        continue;
      }
      throw error;
    }
    await releaseLease(leaseReference(probe));
  }
  return active;
}

async function ensureImplementerCapacity(
  requested: number,
  noRecovery = false,
): Promise<number> {
  const current = await readImplementerCapacity();
  if (current?.limit === requested) return requested;
  const hasReservedSlot = await reconcileReservedImplementerSlots(noRecovery);
  if (!current && hasReservedSlot) {
    throw new Error(
      "Implementer capacity record is missing while slots are reserved",
    );
  }
  if (current && hasReservedSlot) {
    throw new Error(
      `Implementer active capacity is ${current.limit}; requested ${requested}. Wait for all implementers to finish before changing PI_MULTI_AGENT_MAX_IMPLEMENTERS.`,
    );
  }
  await atomicWriteJson(IMPLEMENTER_CAPACITY_PATH, {
    version: 1,
    limit: requested,
    updatedAt: new Date().toISOString(),
  } satisfies ImplementerCapacityRecord);
  return requested;
}

async function waitForLeaseRetry(
  deadline: number,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) {
    throw new Error("Implementer lease acquisition cancelled");
  }
  const remaining = deadline - Date.now();
  if (remaining <= 0) return;
  await new Promise<void>((resolve, reject) => {
    const finish = () => {
      signal?.removeEventListener("abort", abort);
      resolve();
    };
    const timer = setTimeout(finish, Math.min(50, remaining));
    const abort = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      reject(new Error("Implementer lease acquisition cancelled"));
    };
    signal?.addEventListener("abort", abort, { once: true });
  });
}

async function acquireImplementerSlot(
  jobId: string,
  signal: AbortSignal | undefined,
  waitMs: number,
  noRecovery = false,
): Promise<LeaseHandle> {
  const deadline = Date.now() + Math.max(0, waitMs);
  for (;;) {
    const guard = (await acquireLease(IMPLEMENTER_CAPACITY_GUARD_PATH, {
      name: "implementer-capacity",
      jobId,
      signal,
      waitMs: Math.max(0, deadline - Date.now()),
    })) as LeaseHandle;
    let slot: LeaseHandle | undefined;
    let limit = 0;
    let guardReleaseError: unknown;
    try {
      limit = await ensureImplementerCapacity(configuredImplementerLimit(), noRecovery);
      for (let index = 0; index < limit; index += 1) {
        try {
          slot = (await acquireLease(implementerSlotPath(index), {
            name: `implementer-slot:${index + 1}`,
            jobId,
            signal,
            waitMs: 0,
            canRecover: noRecovery ? async () => false : canRecoverJobLease,
          })) as LeaseHandle;
          break;
        } catch (error) {
          if (!isLeaseContention(error, "implementer-slot:")) throw error;
        }
      }
    } finally {
      try {
        await releaseLease(leaseReference(guard));
      } catch (error) {
        guardReleaseError = error;
      }
      if (guardReleaseError && slot) {
        try {
          await releaseLease(leaseReference(slot));
          slot = undefined;
        } catch (slotReleaseError) {
          throw new AggregateError(
            [guardReleaseError, slotReleaseError],
            "Implementer capacity guard and reserved slot could not be released",
          );
        }
      }
      if (guardReleaseError) throw guardReleaseError;
    }
    if (slot) return slot;
    if (Date.now() >= deadline) {
      throw new Error(`Implementer concurrency limit of ${limit} is reached`);
    }
    await waitForLeaseRetry(deadline, signal);
  }
}

function jobPath(jobDir: string): string {
  return path.join(jobDir, "job.json");
}

function livePath(jobDir: string): string {
  return path.join(jobDir, "live.json");
}

function processPath(jobDir: string): string {
  return path.join(jobDir, "process.json");
}

function activityPath(jobDir: string): string {
  return path.join(jobDir, "activity.jsonl");
}

function launchPath(jobDir: string): string {
  return path.join(jobDir, "launch.json");
}

function readyPath(jobDir: string): string {
  return path.join(jobDir, "launch.ready");
}

function approvalDir(jobDir: string): string {
  return path.join(jobDir, "approvals");
}

function procStartToken(pid: number): string | undefined {
  try {
    const raw = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const end = raw.lastIndexOf(")");
    if (end < 0) return undefined;
    return raw
      .slice(end + 2)
      .trim()
      .split(/\s+/)[19];
  } catch {
    return undefined;
  }
}

async function waitForProcStartToken(
  pid: number,
  timeoutMs = 500,
): Promise<string | undefined> {
  const deadline = Date.now() + timeoutMs;
  let token = procStartToken(pid);
  while (!token && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    token = procStartToken(pid);
  }
  return token;
}

function procCommandLine(pid: number): string | undefined {
  try {
    return fs
      .readFileSync(`/proc/${pid}/cmdline`, "utf8")
      .replace(/\0/g, " ")
      .trim();
  } catch {
    return undefined;
  }
}

function probeProcess(pid: number): "alive" | "dead" | "unverified" {
  if (!Number.isSafeInteger(pid) || pid <= 0) return "dead";
  // A zombie or exiting process cannot execute or own work, even when its
  // parent has not reaped it yet. Treat it as dead instead of unverified so
  // cross-process stop proof can converge.
  try {
    const raw = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const state = raw.slice(raw.lastIndexOf(")") + 2).trim()[0];
    if (state === "Z" || state === "X") return "dead";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ESRCH") return "dead";
  }
  try {
    process.kill(pid, 0);
    return "alive";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return "dead";
    return "unverified";
  }
}

function inspectProcessIdentity(
  pid: number | undefined,
  expectedStartToken: string | undefined,
  commandNeedles: string[],
): ProcessIdentityState {
  if (!pid) return "dead";
  const probe = probeProcess(pid);
  if (probe === "dead") return "dead";
  if (probe === "unverified") return "unverified";
  if (!expectedStartToken) return "unverified";

  const currentToken = procStartToken(pid);
  if (!currentToken) return "unverified";
  if (currentToken !== expectedStartToken) return "foreign";

  const commandLine = procCommandLine(pid);
  if (!commandLine) return "unverified";
  if (commandNeedles.some((needle) => !commandLine.includes(needle))) {
    return "foreign";
  }
  return "owned";
}

function supervisorIdentity(
  record: ProcessRecord | undefined,
  jobDir: string,
): ProcessIdentityState {
  if (!record) return "dead";
  return inspectProcessIdentity(
    record.supervisorPid,
    record.supervisorStartToken,
    record.phase === "launching" ? [] : [SUPERVISOR_PATH, jobDir],
  );
}

function childIdentity(
  record: ProcessRecord | undefined,
): ProcessIdentityState {
  if (!record) return "dead";
  if (record.transport === "rpc") {
    const identity = inspectProcessIdentity(record.childPid, record.childStartToken, []);
    if (identity !== "owned") return identity;
    if (record.rpcSessionId !== record.jobId) return "unverified";
    let fd: number | undefined;
    try {
      fd = fs.openSync(`/proc/${record.childPid}/environ`, "r");
      const buffer = Buffer.alloc(128 * 1024 + 1);
      const length = fs.readSync(fd, buffer, 0, buffer.length, 0);
      if (length === buffer.length) return "unverified";
      const env = buffer.subarray(0, length).toString("utf8").split("\0");
      return env.includes(`PI_MULTI_AGENT_JOB_ID=${record.jobId}`) &&
        env.includes(`PI_MULTI_AGENT_ROLE=${record.role ?? "scout"}`) && env.includes(`PI_MULTI_AGENT_MODE=${record.mode ?? "research"}`) ? "owned" : "foreign";
    } catch { return "unverified"; }
    finally { if (fd !== undefined) fs.closeSync(fd); }
  }
  return inspectProcessIdentity(record.childPid, record.childStartToken, [
    "--session-id",
    record.jobId,
  ]);
}

function signalProcessGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
    return;
  } catch {
    // Fall back to the direct process on platforms without process groups.
  }
  try {
    process.kill(pid, signal);
  } catch {
    // The process may already have exited.
  }
}

async function terminateOwnedChild(
  record: ProcessRecord,
): Promise<ProcessIdentityState> {
  let identity = childIdentity(record);
  if (identity !== "owned" || !record.childPid) return identity;

  signalProcessGroup(record.childPid, "SIGTERM");
  const deadline = Date.now() + CHILD_TERMINATION_GRACE_MS;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    identity = childIdentity(record);
    if (identity !== "owned") return identity;
  }

  identity = childIdentity(record);
  if (identity === "owned") {
    signalProcessGroup(record.childPid, "SIGKILL");
    await new Promise((resolve) => setTimeout(resolve, 100));
    identity = childIdentity(record);
  }
  return identity;
}

async function mutateJob(
  jobDir: string,
  update: (job: SubagentJobRecord) => SubagentJobRecord,
): Promise<SubagentJobRecord> {
  const current = await readJson<SubagentJobRecord>(jobPath(jobDir));
  const next = update(current);
  await atomicWriteJson(jobPath(jobDir), next);
  return next;
}

async function resolveJobDir(reference: string): Promise<string> {
  await fs.promises.mkdir(JOBS_ROOT, { recursive: true, mode: 0o700 });
  const entries = await fs.promises.readdir(JOBS_ROOT, { withFileTypes: true });
  const ids = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name);
  if (ids.includes(reference)) return path.join(JOBS_ROOT, reference);
  const matches = ids.filter((id) => id.startsWith(reference));
  if (matches.length === 0)
    throw new Error(`Unknown subagent job: ${reference}`);
  if (matches.length > 1) {
    throw new Error(`Ambiguous subagent job prefix: ${reference}`);
  }
  return path.join(JOBS_ROOT, matches[0]);
}

async function readProcess(jobDir: string): Promise<ProcessRecord | undefined> {
  try {
    return await readJson<ProcessRecord>(processPath(jobDir));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function findSessionPath(
  sessionDir: string,
): Promise<string | undefined> {
  try {
    const entries = await fs.promises.readdir(sessionDir, {
      withFileTypes: true,
    });
    for (const entry of entries) {
      const candidate = path.join(sessionDir, entry.name);
      if (entry.isFile() && entry.name.endsWith(".jsonl")) return candidate;
      if (entry.isDirectory()) {
        const nested = await findSessionPath(candidate);
        if (nested) return nested;
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}

async function* readBoundedLines(
  filePath: string,
  maxLineBytes: number,
): AsyncGenerator<string> {
  const input = fs.createReadStream(filePath, {
    encoding: "utf8",
    highWaterMark: 64 * 1024,
  });
  let buffered = "";
  let discarding = false;
  for await (let chunk of input) {
    if (discarding) {
      const newline = chunk.indexOf("\n");
      if (newline < 0) continue;
      chunk = chunk.slice(newline + 1);
      discarding = false;
    }
    buffered += chunk;
    const lines = buffered.split("\n");
    buffered = lines.pop() ?? "";
    for (const line of lines) {
      if (Buffer.byteLength(line, "utf8") <= maxLineBytes) yield line;
    }
    if (Buffer.byteLength(buffered, "utf8") > maxLineBytes) {
      buffered = "";
      discarding = true;
    }
  }
  if (!discarding && buffered) yield buffered;
}

function messageText(content: unknown): string {
  if (!Array.isArray(content))
    return typeof content === "string" ? content : "";
  return content
    .filter((part): part is { type: "text"; text: string } =>
      Boolean(
        part &&
        typeof part === "object" &&
        "type" in part &&
        part.type === "text" &&
        "text" in part &&
        typeof part.text === "string",
      ),
    )
    .map((part) => part.text)
    .join("");
}

async function readSessionFinalOutput(
  sessionPath: string | undefined,
  job: SubagentJobRecord,
): Promise<string> {
  if (!sessionPath) return "";
  const isNewEntry = newExecutionEntryFilter(job.continuation, job.id);
  let finalOutput = "";
  try {
    for await (const line of readBoundedLines(
      sessionPath,
      SESSION_JSON_LINE_CAP,
    )) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line);
        if (!isNewEntry(entry)) continue;
        if (entry.type === "message" && entry.message?.role === "assistant") {
          const text = messageText(entry.message.content);
          if (text) {
            finalOutput = truncateUtf8(text, SESSION_OUTPUT_READ_CAP, {
              tailBytes: 64 * 1024,
            });
          }
        }
      } catch {
        // Ignore a trailing line while another process is appending it.
      }
    }
    return finalOutput;
  } catch {
    return "";
  }
}

async function markOrphaned(
  jobDir: string,
  reason: string,
): Promise<SubagentJobRecord> {
  const now = new Date().toISOString();
  if ((readRegularJson(jobPath(jobDir)) as SubagentJobRecord).transport === "rpc") {
    try { await finishMailbox(jobDir, "Supervisor orphaned; uncertain sends are not replayed"); }
    catch { /* A damaged auxiliary ledger must not prevent terminal reconciliation. Admission still fails closed. */ }
  }
  const job = await mutateJob(jobDir, (current) => ({
    ...current,
    state: "orphaned",
    updatedAt: now,
    endedAt: now,
    errorMessage: current.errorMessage || reason,
  }));
  let live: JobLiveSnapshot;
  try {
    live = await readJson<JobLiveSnapshot>(livePath(jobDir));
  } catch {
    live = {
      jobId: job.id,
      state: "orphaned",
      updatedAt: now,
      lastEventAt: now,
      activitySeq: 0,
      activity: "orphaned",
      usage: emptyUsage(),
    };
  }
  await atomicWriteJson(livePath(jobDir), {
    ...live,
    state: "orphaned",
    updatedAt: now,
    lastEventAt: now,
    activity: "orphaned",
    errorMessage: live.errorMessage || reason,
  });
  return job;
}

async function markStartFailed(
  jobDir: string,
  message: string,
): Promise<{ job: SubagentJobRecord; live: JobLiveSnapshot }> {
  const now = new Date().toISOString();
  if ((readRegularJson(jobPath(jobDir)) as SubagentJobRecord).transport === "rpc") {
    try { await finishMailbox(jobDir, "Job failed to start"); }
    catch { /* Preserve the retained failure even when auxiliary receipts cannot be finalized. */ }
  }
  const job = await mutateJob(jobDir, (current) => ({
    ...current,
    state: "failed",
    updatedAt: now,
    endedAt: now,
    errorMessage: message,
  }));
  let live: JobLiveSnapshot;
  try {
    live = await readJson<JobLiveSnapshot>(livePath(jobDir));
  } catch {
    const job = await readJson<SubagentJobRecord>(jobPath(jobDir));
    live = {
      jobId: job.id,
      state: "failed",
      updatedAt: now,
      lastEventAt: now,
      activitySeq: 0,
      activity: "failed",
      usage: emptyUsage(),
    };
  }
  live = {
    ...live,
    state: "failed",
    updatedAt: now,
    lastEventAt: now,
    activity: "failed",
    errorMessage: message,
  };
  await atomicWriteJson(livePath(jobDir), live);
  return { job, live };
}

async function isLegacyProjectWriterPath(filePath: string): Promise<boolean> {
  if (path.basename(filePath) !== "project-writer.lock") return false;
  try {
    const [candidate, canonical] = await Promise.all([
      fs.promises.realpath(filePath),
      fs.promises.realpath(LEGACY_PROJECT_WRITER_PATH),
    ]);
    if (candidate === canonical) return true;
  } catch {
    // Fall back to the persisted suffix for legacy relative paths.
  }
  return path
    .normalize(filePath)
    .endsWith(path.join("multi-agent", "leases", "project-writer.lock"));
}

async function releasePersistedLease(lease: LeaseReference): Promise<void> {
  if (await isLegacyProjectWriterPath(lease.path)) {
    try {
      const current = await readJson<unknown>(LEGACY_PROJECT_WRITER_PATH);
      if (isLegacyWriterRetired(current)) return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  await releaseLease(lease);
}

async function releasePersistedJobLeases(
  job: SubagentJobRecord,
  strict = false,
): Promise<void> {
  if (job.interruptCapability && (await sealExecutionStop(job)).state !== "stopped") {
    if (strict) throw new Error("Managed execution stop is unconfirmed; leases retained");
    return;
  }
  let firstError: unknown;
  for (const lease of [...(job.leases ?? [])].reverse()) {
    try {
      await releasePersistedLease(lease);
    } catch (error) {
      firstError ??= error;
    }
  }
  if (strict && firstError) throw firstError;
}

async function terminateStartingSupervisor(
  pid: number | undefined,
  startToken: string | undefined,
  jobDir: string,
): Promise<void> {
  if (!pid) return;
  let identity = inspectProcessIdentity(pid, startToken, [
    SUPERVISOR_PATH,
    jobDir,
  ]);
  if (identity !== "owned") return;
  signalProcessGroup(pid, "SIGTERM");
  const deadline = Date.now() + SUPERVISOR_TERMINATION_GRACE_MS;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    identity = inspectProcessIdentity(pid, startToken, [
      SUPERVISOR_PATH,
      jobDir,
    ]);
    if (identity !== "owned") return;
  }
  if (
    inspectProcessIdentity(pid, startToken, [SUPERVISOR_PATH, jobDir]) ===
    "owned"
  ) {
    signalProcessGroup(pid, "SIGKILL");
  }
}

function ownedJobLeases(options: {
  workspace: PreparedWorkspace;
  feasibilityLease?: LeaseHandle;
  implementerLeases?: LeaseHandle[];
}): LeaseHandle[] {
  return [
    options.feasibilityLease,
    ...(options.implementerLeases ?? []),
    options.workspace.lease,
  ].filter((lease): lease is LeaseHandle => Boolean(lease));
}

async function releaseOwnedLeases(leases: LeaseHandle[]): Promise<void> {
  let firstError: unknown;
  for (const lease of [...leases].reverse()) {
    try {
      await releaseLease(leaseReference(lease));
    } catch (error) {
      firstError ??= error;
    }
  }
  if (firstError) throw firstError;
}

async function transferOwnedLeases(
  leases: LeaseHandle[],
  ownerPid: number,
  ownerStartToken: string,
): Promise<void> {
  for (const lease of leases) {
    await transferLease(lease, {
      ownerPid,
      ownerStartToken,
      phase: "supervisor",
    });
  }
}

async function canRecoverJobLease(record: {
  jobId?: string;
}): Promise<boolean> {
  if (!record.jobId) return true;
  try {
    const snapshot = await getJobSnapshot(record.jobId);
    return (
      (!snapshot.job.interruptCapability || snapshot.execution?.state === "stopped") &&
      TERMINAL_JOB_STATES.has(snapshot.job.state) &&
      (snapshot.supervisorIdentity === "dead" ||
        snapshot.supervisorIdentity === "foreign") &&
      (snapshot.childIdentity === "dead" ||
        snapshot.childIdentity === "foreign")
    );
  } catch (error) {
    return (
      error instanceof Error &&
      error.message.startsWith("Unknown subagent job:")
    );
  }
}

async function canRecoverWorktreeWriterLease(record: {
  jobId?: string;
}): Promise<boolean> {
  // Cleanup commands transfer this lease to a gated Git PID before execution.
  if (record.jobId?.startsWith("cleanup:")) return true;
  return canRecoverJobLease(record);
}

export async function acquireFeasibilityLease(
  jobId: string,
  signal?: AbortSignal,
  noRecovery = false,
): Promise<LeaseHandle> {
  return (await acquireLease(FEASIBILITY_LEASE_PATH, {
    name: "feasibility",
    jobId,
    signal,
    waitMs: noRecovery ? 0 : 1000,
    canRecover: noRecovery ? async () => false : canRecoverJobLease,
  })) as LeaseHandle;
}

/**
 * Acquire one worktree writer lease and one global implementer capacity slot.
 *
 * @param worktreeRoot Existing Git worktree root or path alias.
 * @param jobId Job that will own both leases.
 * @param signal Optional cancellation signal.
 * @param waitMs Total time allowed for each acquisition phase.
 * @returns Leases in acquisition order: writer first, capacity slot second.
 * @throws When the worktree is busy, capacity is exhausted, or config differs.
 */
export async function acquireImplementerLeases(
  worktreeRoot: string,
  jobId: string,
  signal?: AbortSignal,
  waitMs = IMPLEMENTER_LEASE_WAIT_MS,
  noRecovery = false,
): Promise<LeaseHandle[]> {
  await ensureLegacyProjectWriterRetired(jobId, signal, noRecovery);
  const canonicalRoot = await canonicalGitWorktreeRoot(worktreeRoot);
  const writer = (await acquireLease(worktreeWriterLeasePath(canonicalRoot), {
    name: `worktree-writer:${canonicalRoot}`,
    jobId,
    signal,
    waitMs,
    canRecover: noRecovery ? async () => false : canRecoverWorktreeWriterLease,
  })) as LeaseHandle;
  try {
    const slot = await acquireImplementerSlot(jobId, signal, waitMs, noRecovery);
    return [writer, slot];
  } catch (error) {
    try {
      await releaseLease(leaseReference(writer));
    } catch (releaseError) {
      throw new AggregateError(
        [error, releaseError],
        "Implementer slot acquisition failed and the worktree writer lease could not be released",
      );
    }
    throw error;
  }
}

/** Release an unstarted lease bundle in reverse acquisition order. */
export async function releaseUnstartedLeases(
  leases: LeaseHandle[] | undefined,
): Promise<void> {
  if (leases?.length) await releaseOwnedLeases(leases);
}

export async function releaseUnstartedLease(
  lease: LeaseHandle | undefined,
): Promise<void> {
  if (lease) await releaseLease(leaseReference(lease));
}

export function createJobId(): string {
  return randomUUID();
}

/**
 * Read a retained follow-up source without reconciling lifecycle or leases.
 * @param id Exact branch-authorized source job ID.
 * @returns Validated source bytes, settings and provenance for internal launch preparation.
 * @throws On missing, active, malformed or unsupported source records.
 */
export async function readFollowupSource(id: string) {
  const dir = assertSourceDirectory(JOBS_ROOT, id);
  const stored = JSON.parse(readSessionBytes(jobPath(dir), "legacy-scout", 1024 * 1024).toString("utf8"));
  if (stored.agent !== "scout") return readStrictContinuationSource(id, "completed");
  const snapshot = await getJobSnapshotReadOnly(id);
  if (snapshot.job.id !== id || snapshot.job.agent !== "scout") throw new Error("Source job identity changed");
  return validateFollowupSource(snapshot, JOBS_ROOT);
}

/** Read a branch-authorized interrupted source without lifecycle reconciliation, lease recovery or seal creation. */
export async function readResumeSource(id: string) {
  return readStrictContinuationSource(id, "interrupted");
}

async function readStrictContinuationSource(id: string, policy: "completed" | "interrupted") {
  if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/.test(id)) throw new Error("Invalid resume source ID");
  const dir = path.join(fs.realpathSync(JOBS_ROOT), id);
  if (fs.realpathSync(dir) !== dir || !fs.lstatSync(dir).isDirectory()) throw new Error("Invalid resume source directory");
  const stored = parseResumeJson(new TextDecoder("utf-8", { fatal: true }).decode(readResumeBytes(jobPath(dir), 1024 * 1024)));
  if (stored.id !== id || stored.jobDir !== dir || stored.sessionDir !== path.join(dir, "sessions")) throw new Error("Resume source identity mismatch");
  for (const file of [processPath(dir), livePath(dir)]) parseResumeJson(new TextDecoder("utf-8", { fatal: true }).decode(readResumeBytes(file, 1024 * 1024)));
  const snapshot = await getJobSnapshotReadOnly(id);
  if (snapshot.job.id !== id || snapshot.job.jobDir !== dir) throw new Error("Resume source identity mismatch");
  return policy === "completed" ? validateCompletedSource(snapshot) : validateResumeSource(snapshot);
}

/** Acquire canonical writer protection for a borrowed feasibility worktree without recovering stale owners. */
export async function acquireResumeWorktreeLease(root: string, jobId: string, signal?: AbortSignal): Promise<LeaseHandle> {
  const canonicalRoot = await canonicalGitWorktreeRoot(root);
  return await acquireLease(worktreeWriterLeasePath(canonicalRoot), {
    name: `worktree-writer:${canonicalRoot}`, jobId, signal, waitMs: 0, canRecover: async () => false,
  }) as LeaseHandle;
}

/** Read a messaging source without lifecycle mutation; reject redirected or unbounded metadata. */
export function readMessageSource(id: string): SubagentJobRecord {
  if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/.test(id)) throw new Error("Invalid message job ID");
  const dir = path.join(JOBS_ROOT, id);
  if (fs.realpathSync(dir) !== dir || !fs.lstatSync(dir).isDirectory()) throw new Error("Invalid message source directory");
  const job = readRegularJson(jobPath(dir)) as SubagentJobRecord;
  if (job.id !== id || job.jobDir !== dir || job.sessionDir !== path.join(dir, "sessions") ||
      job.agent !== "scout" || job.mode !== "research" || job.transport !== "rpc") {
    throw new Error("Messaging requires an owned RPC scout/research source");
  }
  const launch = readRegularJson(launchPath(dir)) as LaunchConfig;
  if (launch.jobId !== id || launch.transport !== "rpc" || launch.cwd !== job.cwd ||
      launch.initialPrompt !== `Task: ${job.task}` || launch.env.PI_MULTI_AGENT_SOURCE_ROOT !== job.sourceRoot ||
      launch.env.PI_MULTI_AGENT_JOB_ID !== id || launch.env.PI_MULTI_AGENT_ROLE !== "scout" ||
      launch.env.PI_MULTI_AGENT_MODE !== "research" || job.workspace ||
      fs.realpathSync(job.cwd) !== job.cwd || fs.realpathSync(job.sourceRoot) !== job.sourceRoot ||
      fs.realpathSync(job.sessionDir) !== job.sessionDir) {
    throw new Error("Message source does not match its frozen RPC launch");
  }
  if (job.rpcIdentity && (job.rpcIdentity.sessionId !== id || job.rpcIdentity.sessionFile !== job.sessionPath ||
      path.dirname(job.rpcIdentity.sessionFile) !== job.sessionDir)) throw new Error("Invalid RPC source identity");
  return job;
}

/** Admit under the supervisor's close lease; revalidate source, live identity and synchronous parent authority at commit. */
export async function sendJobMessage(
  source: SubagentJobRecord,
  input: { messageId: string; message: string },
  authorize: (job: SubagentJobRecord, retry: boolean) => object,
) {
  const frozen = (job: SubagentJobRecord) => JSON.stringify([job.id, job.agent, job.mode, job.cwd, job.sourceRoot,
    job.model, job.thinking, job.task, job.goalBinding, job.continuation, job.rpcIdentity]);
  return admitMessage(source.jobDir, input, (retry: boolean, ledger: { jobId: string }) => {
    const job = readMessageSource(source.id);
    if (ledger.jobId !== job.id || frozen(job) !== frozen(source)) throw new Error("Message source changed before admission");
    if (!retry) {
      const record = readRegularJson(processPath(job.jobDir), 8192) as ProcessRecord;
      if (job.state !== "running" || !job.rpcIdentity || record.jobId !== job.id || record.phase !== "supervisor" ||
          supervisorIdentity(record, job.jobDir) !== "owned" || childIdentity(record) !== "owned") {
        throw new Error(`Messaging requires verified live running RPC execution (state=${job.state}, supervisor=${supervisorIdentity(record, job.jobDir)}, child=${childIdentity(record)}, phase=${record.phase})`);
      }
    }
    return authorize(job, retry);
  });
}

export async function startJob(options: {
  id: string;
  config: AgentConfig;
  task: DelegatedTask;
  model: string;
  workspace: PreparedWorkspace;
  feasibilityLease?: LeaseHandle;
  implementerLeases?: LeaseHandle[];
  guardPath: string;
  parentOwner?: ParentTaskOwner;
  planGrant?: PlanGrant;
  followup?: Awaited<ReturnType<typeof readFollowupSource>>;
  resume?: Awaited<ReturnType<typeof readResumeSource>>;
  beforeDispatch?: () => Promise<void>;
}): Promise<JobSnapshot> {
  const id = options.id;
  const parentOwner = validateParentOwner(options.parentOwner);
  const planGrant = options.planGrant === undefined ? undefined : validatePlanGrant(options.planGrant);
  const leases = ownedJobLeases(options);
  const jobDir = path.join(JOBS_ROOT, id);
  const sessionDir = path.join(jobDir, "sessions");
  const now = new Date().toISOString();
  try {
    await fs.promises.mkdir(jobDir, { recursive: true, mode: 0o700 });
  } catch (error) {
    await releaseOwnedLeases(leases);
    throw error;
  }

  const launcherStartToken = procStartToken(process.pid);
  if (!launcherStartToken) {
    await fs.promises.rm(jobDir, { recursive: true, force: true });
    await releaseOwnedLeases(leases);
    throw new Error("Launcher identity could not be verified");
  }

  const job: SubagentJobRecord = {
    version: 1,
    id,
    agent: options.task.agent,
    task: options.task.task,
    summary: options.task.summary,
    mode: options.task.workspace,
    model: options.model,
    thinking: options.task.thinking,
    state: "queued",
    cwd: options.workspace.cwd,
    sourceRoot: options.workspace.sourceRoot,
    jobDir,
    sessionDir,
    createdAt: now,
    updatedAt: now,
    workspace: options.workspace.record,
    leases: leases.map((lease) => leaseReference(lease)) as LeaseReference[],
    goalBinding: options.task.goalBinding,
    planGrant,
    continuation: (options.resume ?? options.followup)?.provenance,
    transport: "rpc",
    interruptCapability: 1,
  };
  const live: JobLiveSnapshot = {
    jobId: id,
    state: "queued",
    updatedAt: now,
    lastEventAt: now,
    activitySeq: 0,
    activity: "queued",
    usage: emptyUsage(),
  };

  try {
    await atomicWriteJson(processPath(jobDir), {
      jobId: id,
      supervisorPid: process.pid,
      supervisorStartToken: launcherStartToken,
      phase: "launching",
      updatedAt: now,
    } satisfies ProcessRecord);
    await atomicWriteJson(jobPath(jobDir), job);
    if (parentOwner) await atomicWriteJson(ownerPath(jobDir), parentOwner);
    await atomicWriteJson(livePath(jobDir), live);
  } catch (error) {
    await fs.promises.rm(jobDir, { recursive: true, force: true });
    await releaseOwnedLeases(leases);
    throw error;
  }

  let logFd: number | undefined;
  let supervisorPid: number | undefined;
  let supervisorStartToken: string | undefined;
  try {
    initializeControl(jobDir, id);
    const launch = await prepareAgentLaunch({
      jobId: id,
      jobDir,
      sessionDir,
      config: options.config,
      task: options.task,
      model: options.model,
      workspace: options.workspace,
      guardPath: options.guardPath,
      planGrant,
      followup: options.followup,
      resume: options.resume,
    });
    await atomicWriteJson(launchPath(jobDir), launch);
    if (job.transport === "rpc") initializeMailbox(jobDir, id);
    // Authorization must survive async runtime/snapshot preparation.
    await options.beforeDispatch?.();

    logFd = fs.openSync(path.join(jobDir, "supervisor.log"), "a", 0o600);
    const supervisor = spawn(process.execPath, [SUPERVISOR_PATH, jobDir], {
      detached: true,
      shell: false,
      stdio: ["ignore", logFd, logFd],
      env: process.env,
    });
    await new Promise<void>((resolve, reject) => {
      supervisor.once("spawn", resolve);
      supervisor.once("error", reject);
    });
    supervisorPid = supervisor.pid;
    supervisorStartToken = supervisorPid
      ? await waitForProcStartToken(supervisorPid)
      : undefined;
    const processRecord: ProcessRecord = {
      jobId: id,
      supervisorPid: supervisorPid!,
      supervisorStartToken,
      phase: "supervisor",
      updatedAt: new Date().toISOString(),
    };
    await atomicWriteJson(processPath(jobDir), processRecord);
    if (!supervisorStartToken) {
      throw new Error(
        "Supervisor identity could not be verified for lease handoff",
      );
    }
    await transferOwnedLeases(
      leases,
      processRecord.supervisorPid,
      supervisorStartToken,
    );
    await fs.promises.writeFile(readyPath(jobDir), "ready\n", {
      encoding: "utf8",
      mode: 0o600,
    });
    supervisor.unref();

    const deadline = Date.now() + 1500;
    let snapshot = await getJobSnapshot(id);
    while (snapshot.job.state === "queued" && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      snapshot = await getJobSnapshot(id);
    }
    return snapshot;
  } catch (error) {
    const cause = error instanceof Error ? error.message : String(error);
    const message = `Failed to start supervisor: ${cause}`;
    await terminateStartingSupervisor(
      supervisorPid,
      supervisorStartToken,
      jobDir,
    );
    let processRecord: ProcessRecord | undefined;
    let processRecoveryVerified = supervisorPid === undefined;
    try {
      processRecord = await readProcess(jobDir);
      if (!supervisorPid) {
        await fs.promises.rm(processPath(jobDir), { force: true });
        processRecord = undefined;
      } else if (processRecord?.phase === "launching") {
        processRecord = {
          jobId: id,
          supervisorPid,
          supervisorStartToken,
          phase: "supervisor",
          updatedAt: new Date().toISOString(),
        };
        await atomicWriteJson(processPath(jobDir), processRecord);
      }
      processRecoveryVerified = true;
      if (processRecord && childIdentity(processRecord) === "owned") {
        await terminateOwnedChild(processRecord);
      }
    } catch {
      // Preserve leases when process recovery is unavailable.
    }
    const fallbackProcessRecord =
      processRecord ??
      (supervisorPid
        ? {
            jobId: id,
            supervisorPid,
            supervisorStartToken,
            phase: "supervisor" as const,
            updatedAt: new Date().toISOString(),
          }
        : undefined);
    const supervisorState = supervisorIdentity(fallbackProcessRecord, jobDir);
    const childState = childIdentity(processRecord);
    const failed = await markStartFailed(jobDir, message);
    if (
      processRecoveryVerified &&
      (!job.interruptCapability || executionProof(job).state === "stopped") &&
      (supervisorState === "dead" || supervisorState === "foreign") &&
      (childState === "dead" || childState === "foreign")
    ) {
      await releaseOwnedLeases(leases);
    }
    try {
      return await getJobSnapshot(id);
    } catch {
      return {
        job: failed.job,
        live: failed.live,
        elapsedMs: 0,
        processAlive: supervisorState === "owned",
        childAlive: childState === "owned",
        supervisorIdentity: supervisorState,
        childIdentity: childState,
      };
    }
  } finally {
    if (logFd !== undefined) {
      try {
        fs.closeSync(logFd);
      } catch {
        // A log descriptor close failure must not hide the retained job ID.
      }
    }
  }
}

/**
 * Read one retained job snapshot without reconciling lifecycle state or leases.
 *
 * Goal audits use this observer so reading/adjudicating goal state cannot stop a
 * child, release a lease, or alter the existing job lifecycle.
 */
export async function getJobSnapshotReadOnly(
  reference: string,
): Promise<JobSnapshot> {
  const jobDir = await resolveJobDir(reference);
  const job = await readJson<SubagentJobRecord>(jobPath(jobDir));
  const messaging = observeMailbox(jobDir, job.transport === "rpc");
  const processRecord = await readProcess(jobDir);
  const supervisorState = supervisorIdentity(processRecord, jobDir);
  const childState = childIdentity(processRecord);
  let live: JobLiveSnapshot;
  try {
    live = await readJson<JobLiveSnapshot>(livePath(jobDir));
  } catch {
    live = {
      jobId: job.id,
      state: job.state,
      updatedAt: job.updatedAt,
      lastEventAt: job.updatedAt,
      activitySeq: 0,
      activity: job.state,
      usage: emptyUsage(),
    };
  }
  live.state = job.state;
  const started = Date.parse(job.startedAt ?? job.createdAt);
  const ended = job.endedAt ? Date.parse(job.endedAt) : Date.now();
  const toolElapsedMs = live.currentTool
    ? Math.max(0, Date.now() - Date.parse(live.currentTool.startedAt))
    : undefined;
  const pendingApprovals = TERMINAL_JOB_STATES.has(job.state)
    ? []
    : await listPendingApprovals(approvalDir(jobDir));
  return {
    job,
    live,
    elapsedMs: Math.max(0, ended - started),
    toolElapsedMs,
    processAlive: supervisorState === "owned",
    childAlive: childState === "owned",
    supervisorIdentity: supervisorState,
    childIdentity: childState,
    pendingApprovals,
    execution: executionProof(job),
    interruption: observeInterruption(job),
    messaging,
  };
}

function observeInterruption(job: SubagentJobRecord) {
  if (!job.interruptCapability) return undefined;
  try { return readControl(job.jobDir)?.interruption; }
  catch { return { state: "unconfirmed", reason: "Control evidence unavailable" }; }
}

/** Request cooperative interruption of a frozen retained launch; caller supplies current-branch authorization. */
export async function interruptJob(id: string, authorize: () => void) {
  if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/.test(id)) throw new Error("Invalid interrupt job ID");
  const dir = path.join(JOBS_ROOT, id);
  if (fs.realpathSync(dir) !== dir || !fs.lstatSync(dir).isDirectory()) throw new Error("Invalid interrupt source directory");
  return requestInterrupt(dir, () => {
    authorize();
    const job = readRegularJson(jobPath(dir)) as SubagentJobRecord;
    const launch = readRegularJson(launchPath(dir)) as LaunchConfig;
    if (job.id !== id || job.jobDir !== dir || job.interruptCapability !== 1 || job.transport !== "rpc" ||
        launch.jobId !== id || launch.transport !== "rpc" || launch.cwd !== job.cwd ||
        launch.env.PI_MULTI_AGENT_JOB_ID !== id || launch.env.PI_MULTI_AGENT_ROLE !== job.agent ||
        launch.env.PI_MULTI_AGENT_MODE !== job.mode || launch.env.PI_MULTI_AGENT_CONTROL_DIR !== dir) {
      throw new Error("Interrupt source does not match its frozen capable launch");
    }
  });
}

async function stopOrphanExecutions(job: SubagentJobRecord) {
  if (!job.interruptCapability) return;
  await withControl(job.jobDir, control => { if (control) control.admission = "closed"; });
  signalManagedExecutions(job, "SIGTERM");
  const deadline = Date.now() + CHILD_TERMINATION_GRACE_MS;
  while (executionProof(job).state === "live" && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
  if (executionProof(job).state === "live") {
    signalManagedExecutions(job, "SIGKILL");
    const deadline = Date.now() + 1000;
    while (executionProof(job).state === "live" && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
  }
  const proof = await sealExecutionStop(job);
  await updateInterrupt(job.jobDir, proof.state === "stopped"
    ? { state: "stopped", method: "orphan-recovery", lastEvidence: "Verified supervised groups quiescent; no work replayed" }
    : { state: "unconfirmed", reason: `Managed execution ${proof.state}; protection retained` });
}

export async function getJobSnapshot(reference: string): Promise<JobSnapshot> {
  const jobDir = await resolveJobDir(reference);
  let job = await readJson<SubagentJobRecord>(jobPath(jobDir));
  let processRecord = await readProcess(jobDir);
  let supervisorState = supervisorIdentity(processRecord, jobDir);
  let childState = childIdentity(processRecord);

  if (
    ACTIVE_STATES.has(job.state) &&
    (supervisorState === "dead" || supervisorState === "foreign")
  ) {
    // Give a normally exiting supervisor one final chance to persist terminal state.
    await new Promise((resolve) => setTimeout(resolve, 100));
    job = await readJson<SubagentJobRecord>(jobPath(jobDir));
    processRecord = await readProcess(jobDir);
    supervisorState = supervisorIdentity(processRecord, jobDir);
    childState = childIdentity(processRecord);

    if (
      ACTIVE_STATES.has(job.state) &&
      (supervisorState === "dead" || supervisorState === "foreign")
    ) {
      let reason = "The detached supervisor is no longer running.";
      if (childState === "owned" && processRecord) {
        childState = await terminateOwnedChild(processRecord);
        reason =
          childState === "dead" || childState === "foreign"
            ? "The detached supervisor exited; its remaining child process was terminated."
            : "The detached supervisor exited, but child termination could not be verified.";
      } else if (childState === "unverified") {
        reason =
          "The detached supervisor exited; the recorded child identity could not be verified, so no signal was sent.";
      }
      job = await markOrphaned(jobDir, reason);
    }
  } else if (
    job.state === "orphaned" &&
    (supervisorState === "dead" || supervisorState === "foreign") &&
    childState === "owned" &&
    processRecord
  ) {
    // Recover child processes left behind by older or interrupted supervisors.
    childState = await terminateOwnedChild(processRecord);
  }

  if (job.interruptCapability && job.state === "orphaned" && (supervisorState === "dead" || supervisorState === "foreign")) {
    await stopOrphanExecutions(job);
  }
  if (
    TERMINAL_JOB_STATES.has(job.state) &&
    (supervisorState === "dead" || supervisorState === "foreign") &&
    (childState === "dead" || childState === "foreign")
  ) {
    await releasePersistedJobLeases(job);
  }

  let live: JobLiveSnapshot;
  try {
    live = await readJson<JobLiveSnapshot>(livePath(jobDir));
  } catch {
    live = {
      jobId: job.id,
      state: job.state,
      updatedAt: job.updatedAt,
      lastEventAt: job.updatedAt,
      activitySeq: 0,
      activity: job.state,
      usage: emptyUsage(),
    };
  }
  live.state = job.state;

  const started = Date.parse(job.startedAt ?? job.createdAt);
  const ended = job.endedAt ? Date.parse(job.endedAt) : Date.now();
  const toolElapsedMs = live.currentTool
    ? Math.max(0, Date.now() - Date.parse(live.currentTool.startedAt))
    : undefined;
  const pendingApprovals = TERMINAL_JOB_STATES.has(job.state)
    ? []
    : await listPendingApprovals(approvalDir(jobDir));
  return {
    job,
    live,
    elapsedMs: Math.max(0, ended - started),
    toolElapsedMs,
    processAlive: supervisorState === "owned",
    childAlive: childState === "owned",
    supervisorIdentity: supervisorState,
    childIdentity: childState,
    pendingApprovals,
    execution: executionProof(job),
    interruption: observeInterruption(job),
    messaging: observeMailbox(jobDir, job.transport === "rpc"),
  };
}

export interface JobListQuery {
  history?: boolean;
  state?: JobState;
  agent?: SubagentJobRecord["agent"];
  session?: string;
  limit?: number;
  offset?: number;
}

/**
 * List retained jobs with active jobs ahead of the five newest terminal jobs.
 * @param query List filters and pagination, or a legacy newest-N limit.
 * @returns Refreshed snapshots in creation order within each view group.
 * @throws If a selected job cannot be inspected.
 * @sideEffects May reconcile orphaned jobs on disk while refreshing snapshots.
 */
export async function listJobSnapshots(
  query: JobListQuery | number = {},
): Promise<JobSnapshot[]> {
  await fs.promises.mkdir(JOBS_ROOT, { recursive: true, mode: 0o700 });
  const entries = await fs.promises.readdir(JOBS_ROOT, { withFileTypes: true });
  const records: SubagentJobRecord[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    try {
      records.push(
        await readJson<SubagentJobRecord>(
          jobPath(path.join(JOBS_ROOT, entry.name)),
        ),
      );
    } catch {
      // Ignore malformed job directories in list output.
    }
  }
  records.sort((left, right) => right.createdAt.localeCompare(left.createdAt));
  if (typeof query === "number") {
    return Promise.all(
      records.slice(0, Math.max(1, query)).map((record) => getJobSnapshot(record.id)),
    );
  }
  const filtered = records.filter(
    (record) =>
      (!query.agent || record.agent === query.agent) &&
      (!query.session ||
        [record.id, record.sessionDir, record.sessionPath].some(
          (value) => value === query.session,
        )),
  );
  const snapshots = await Promise.all(
    filtered.map((record) => getJobSnapshot(record.id)),
  );
  const matching = snapshots.filter(
    (snapshot) => !query.state || snapshot.job.state === query.state,
  );
  const explicit = query.history || query.state || query.agent || query.session;
  const visible = explicit
    ? matching
    : [
        ...matching.filter(
          (snapshot) =>
            !TERMINAL_JOB_STATES.has(snapshot.job.state) ||
            snapshot.pendingApprovals?.length,
        ),
        ...matching
          .filter((snapshot) => TERMINAL_JOB_STATES.has(snapshot.job.state))
          .slice(0, 5),
      ];
  const offset = query.offset ?? 0;
  return visible.slice(
    offset,
    offset + (query.limit ?? (explicit ? 20 : visible.length)),
  );
}

async function sleepWithSignal(
  ms: number,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted)
    throw new Error("Wait cancelled; subagent continues running");
  await new Promise<void>((resolve, reject) => {
    const cleanup = () => signal?.removeEventListener("abort", abort);
    const finish = () => {
      cleanup();
      resolve();
    };
    const timer = setTimeout(finish, ms);
    const abort = () => {
      clearTimeout(timer);
      cleanup();
      reject(new Error("Wait cancelled; subagent continues running"));
    };
    signal?.addEventListener("abort", abort, { once: true });
  });
}

function uniqueSnapshots(snapshots: JobSnapshot[]): JobSnapshot[] {
  const unique = new Map<string, JobSnapshot>();
  for (const snapshot of snapshots) {
    if (!unique.has(snapshot.job.id)) unique.set(snapshot.job.id, snapshot);
  }
  return [...unique.values()];
}

/**
 * Observe one or two retained jobs through one shared polling loop.
 *
 * Observation ends on terminal state, pending approval, inactivity, deadline, or
 * caller cancellation. It never alters child process state.
 */
export async function observeJobs(
  references: string[],
  options: {
    waitSeconds?: number;
    stallSeconds?: number;
    signal?: AbortSignal;
    onUpdate?: (snapshots: JobSnapshot[]) => void;
  } = {},
): Promise<JobObservation> {
  const requested = [...new Set(references)];
  if (requested.length < 1 || requested.length > 2) {
    throw new Error("Observation supports one or two unique job IDs");
  }
  const initialSnapshots = uniqueSnapshots(
    await Promise.all(requested.map((reference) => getJobSnapshot(reference))),
  );
  const waitSeconds = resolveWaitSeconds(
    initialSnapshots.map((snapshot) => snapshot.job.agent),
    options.waitSeconds,
  );
  const jobIds = initialSnapshots.map((snapshot) => snapshot.job.id);

  return (await observeSnapshots({
    initialSnapshots,
    refresh: () => Promise.all(jobIds.map((jobId) => getJobSnapshot(jobId))),
    wait: (ms: number) => sleepWithSignal(ms, options.signal),
    waitSeconds,
    stallSeconds: options.stallSeconds,
    onUpdate: options.onUpdate,
  })) as JobObservation;
}

export async function waitForJob(
  reference: string,
  waitSeconds?: number,
  signal?: AbortSignal,
  onUpdate?: (snapshot: JobSnapshot) => void,
  options: { stallSeconds?: number } = {},
): Promise<JobSnapshot> {
  const observation = await observeJobs([reference], {
    waitSeconds,
    stallSeconds: options.stallSeconds,
    signal,
    onUpdate: (snapshots) => onUpdate?.(snapshots[0]),
  });
  return observation.snapshots[0];
}

async function readActivities(
  jobDir: string,
  cursor: number,
  limit: number,
): Promise<ActivityEvent[]> {
  const events: ActivityEvent[] = [];
  try {
    for await (const line of readBoundedLines(
      activityPath(jobDir),
      ACTIVITY_JSON_LINE_CAP,
    )) {
      if (!line.trim()) continue;
      try {
        const event = JSON.parse(line) as ActivityEvent;
        if (event.seq > cursor) events.push(event);
        if (events.length >= Math.max(1, limit)) break;
      } catch {
        // Ignore a trailing line while the supervisor is appending it.
      }
    }
    return events;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

export async function getJobResult(
  reference: string,
  cursor = 0,
  limit = 100,
): Promise<JobResultSnapshot> {
  const snapshot = await getJobSnapshot(reference);
  const activities = await readActivities(snapshot.job.jobDir, cursor, limit);
  const nextCursor = activities.length
    ? activities[activities.length - 1].seq
    : cursor;
  const sessionPath =
    snapshot.job.sessionPath ??
    (await findSessionPath(snapshot.job.sessionDir));
  const finalOutput = TERMINAL_JOB_STATES.has(snapshot.job.state)
    ? (await readSessionFinalOutput(sessionPath, snapshot.job)) ||
      snapshot.live.latestCompletedOutput
    : undefined;
  return {
    ...snapshot,
    activities,
    nextCursor,
    finalOutput,
  };
}

export async function abortJob(reference: string): Promise<JobSnapshot> {
  const snapshot = await getJobSnapshot(reference);
  const processRecord = await readProcess(snapshot.job.jobDir);

  if (
    processRecord?.phase === "launching" &&
    snapshot.supervisorIdentity === "owned"
  ) {
    throw new Error(`Cannot abort job ${snapshot.job.id} while it is launching`);
  }

  if (snapshot.supervisorIdentity === "owned" && processRecord) {
    try {
      process.kill(processRecord.supervisorPid, "SIGTERM");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
    return getJobSnapshot(snapshot.job.id);
  }

  if (snapshot.job.interruptCapability && (snapshot.supervisorIdentity === "dead" || snapshot.supervisorIdentity === "foreign")) {
    await stopOrphanExecutions(snapshot.job);
    await updateInterrupt(snapshot.job.jobDir, { method: "explicit-abort" });
    return getJobSnapshot(snapshot.job.id);
  }

  if (
    snapshot.childIdentity === "owned" &&
    processRecord &&
    (snapshot.supervisorIdentity === "dead" ||
      snapshot.supervisorIdentity === "foreign")
  ) {
    await terminateOwnedChild(processRecord);
    return getJobSnapshot(snapshot.job.id);
  }

  if (TERMINAL_JOB_STATES.has(snapshot.job.state)) return snapshot;
  throw new Error(
    `Cannot abort job ${snapshot.job.id} because the supervisor identity is ${snapshot.supervisorIdentity} and child identity is ${snapshot.childIdentity}`,
  );
}

export async function cleanupJob(
  reference: string,
): Promise<SubagentJobRecord> {
  const snapshot = await getJobSnapshot(reference);
  if (snapshot.job.interruptCapability && snapshot.execution?.state !== "stopped") {
    throw new Error(`Cannot clean job ${snapshot.job.id}: managed execution stop is unconfirmed`);
  }
  if (!TERMINAL_JOB_STATES.has(snapshot.job.state)) {
    throw new Error(`Cannot clean active job ${snapshot.job.id}`);
  }
  if (
    snapshot.supervisorIdentity === "owned" ||
    snapshot.supervisorIdentity === "unverified"
  ) {
    throw new Error(
      `Cannot clean job ${snapshot.job.id} while its supervisor identity is ${snapshot.supervisorIdentity}`,
    );
  }
  if (
    snapshot.childIdentity === "owned" ||
    snapshot.childIdentity === "unverified"
  ) {
    throw new Error(
      `Cannot clean job ${snapshot.job.id} while its child identity is ${snapshot.childIdentity}`,
    );
  }
  await releasePersistedJobLeases(snapshot.job, true);
  await fs.promises.rm(snapshot.job.jobDir, { recursive: true, force: true });
  return snapshot.job;
}

/**
 * List retained jobs tied to one runtime-owned plan grant.
 *
 * A job freezes the exact immutable snapshot it runs under, while lifecycle
 * operations address the whole work family. Matching either the family key or
 * the snapshot key therefore lets family completion and revocation reach jobs
 * bound to any approved revision, whichever reference the caller holds.
 *
 * Cross-process revocation uses this instead of parent memory so that a job
 * started by another session or an earlier process is still found. Only the
 * job record is read; lifecycle reconciliation happens when each job is
 * inspected.
 *
 * @param key Plan authorization family or snapshot reference key.
 * @returns Retained job records whose frozen grant matches the key.
 */
export async function collectGrantJobs(key: string): Promise<SubagentJobRecord[]> {
  if (!/^[a-f0-9]{64}$/.test(key)) throw new Error("Invalid plan grant key");
  await fs.promises.mkdir(JOBS_ROOT, { recursive: true, mode: 0o700 });
  const entries = await fs.promises.readdir(JOBS_ROOT, { withFileTypes: true });
  const jobs: SubagentJobRecord[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    try {
      const record = await readJson<SubagentJobRecord>(jobPath(path.join(JOBS_ROOT, entry.name)));
      const grant = record?.planGrant;
      if (grant && (grant.familyKey === key || grant.key === key)) jobs.push(record);
    } catch {
      // Malformed or unrelated job directories never grant authority.
    }
  }
  return jobs;
}

/** Report whether a retained job still owns a live or unconfirmed execution. */
function grantJobActive(snapshot: JobSnapshot): boolean {
  return (
    !TERMINAL_JOB_STATES.has(snapshot.job.state) ||
    (snapshot.job.interruptCapability === 1 && snapshot.execution?.state !== "stopped") ||
    snapshot.supervisorIdentity === "owned" || snapshot.supervisorIdentity === "unverified" ||
    snapshot.childIdentity === "owned" || snapshot.childIdentity === "unverified"
  );
}

/**
 * Inspect every retained job associated with one plan grant family.
 *
 * @param key Plan authorization family or snapshot reference key.
 * @returns Active job IDs and associated jobs whose evidence could not be read.
 *   Unreadable jobs fail closed so completion cannot ignore them.
 */
export async function inspectGrantJobs(key: string): Promise<{ active: string[]; unconfirmed: string[] }> {
  const active: string[] = [];
  const unconfirmed: string[] = [];
  for (const record of await collectGrantJobs(key)) {
    try {
      const snapshot = await getJobSnapshot(record.id);
      if (grantJobActive(snapshot)) active.push(record.id);
    } catch {
      unconfirmed.push(record.id);
    }
  }
  return { active, unconfirmed };
}

/**
 * Stop retained executions belonging to one closed plan grant family.
 *
 * Uses the existing control gate, interrupt request and abort/proof path, then
 * waits a bounded time for the supervisor's real stop seal. Other grants and
 * sessions are not touched. A stop that cannot be verified stays unconfirmed
 * instead of being reported as success.
 *
 * @param key Plan authorization family or snapshot reference key.
 * @returns Verified stopped job IDs and unconfirmed stop descriptions.
 */
export async function stopGrantJobs(key: string): Promise<{ stopped: string[]; unconfirmed: string[] }> {
  const stopped: string[] = [];
  const unconfirmed: string[] = [];
  for (const record of await collectGrantJobs(key)) {
    let snapshot: JobSnapshot;
    try {
      snapshot = await getJobSnapshot(record.id);
    } catch {
      unconfirmed.push(`${record.id}:unavailable`);
      continue;
    }
    if (!grantJobActive(snapshot)) continue;
    try {
      // Cooperative interrupt requires the frozen RPC launch contract; other
      // capable jobs still stop through the supervisor abort and proof path.
      if (snapshot.job.interruptCapability && snapshot.job.transport === "rpc") await interruptJob(record.id, () => {});
      let after = await abortJob(record.id);
      const deadline = Date.now() + 15_000;
      let inspectError: unknown;
      while (grantJobActive(after) && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 50));
        try { after = await getJobSnapshot(record.id); } catch (error) { inspectError = error; break; }
      }
      if (grantJobActive(after)) unconfirmed.push(`${record.id}:${after.job.state}/${after.execution?.state ?? "legacy"}/${after.supervisorIdentity}/${after.childIdentity}${inspectError ? `/${inspectError instanceof Error ? inspectError.message : String(inspectError)}` : ""}`);
      else stopped.push(record.id);
    } catch (error) {
      unconfirmed.push(`${record.id}:${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { stopped, unconfirmed };
}

export async function findJobUsingWorkspace(
  workspaceId: string,
  activeOnly = false,
): Promise<JobSnapshot | undefined> {
  const jobs = await listJobSnapshots(Number.MAX_SAFE_INTEGER);
  return jobs.find((snapshot) => {
    if (snapshot.job.workspace?.id !== workspaceId) return false;
    if (!activeOnly) return true;
    return (
      !TERMINAL_JOB_STATES.has(snapshot.job.state) ||
      (snapshot.job.interruptCapability && snapshot.execution?.state !== "stopped") ||
      snapshot.supervisorIdentity === "owned" ||
      snapshot.supervisorIdentity === "unverified" ||
      snapshot.childIdentity === "owned" ||
      snapshot.childIdentity === "unverified"
    );
  });
}

export async function findActiveJobUsingWorkspace(
  workspaceId: string,
): Promise<JobSnapshot | undefined> {
  return findJobUsingWorkspace(workspaceId, true);
}

export async function hasActiveFeasibilityJob(): Promise<boolean> {
  const jobs = await listJobSnapshots(Number.MAX_SAFE_INTEGER);
  return jobs.some(
    (snapshot) =>
      snapshot.job.agent === "feasibility" &&
      (!TERMINAL_JOB_STATES.has(snapshot.job.state) ||
        (snapshot.job.interruptCapability && snapshot.execution?.state !== "stopped")),
  );
}

/** Resolve one pending security request for an active retained job. */
export async function resolveJobApproval(
  reference: string,
  requestId: string,
  decision: "allow" | "deny",
): Promise<ApprovalResponse> {
  const snapshot = await getJobSnapshot(reference);
  if (TERMINAL_JOB_STATES.has(snapshot.job.state)) {
    throw new Error(`Cannot authorize terminal job ${snapshot.job.id}`);
  }
  if (!snapshot.pendingApprovals?.some((request) => request.id === requestId)) {
    throw new Error(
      `No pending approval ${requestId} for job ${snapshot.job.id}`,
    );
  }
  return resolveApprovalRequest(
    approvalDir(snapshot.job.jobDir),
    requestId,
    snapshot.job.id,
    decision,
  );
}

export async function readLaunchConfig(jobDir: string): Promise<LaunchConfig> {
  return readJson<LaunchConfig>(launchPath(jobDir));
}
