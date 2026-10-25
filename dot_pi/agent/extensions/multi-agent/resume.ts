import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { historySha256 } from "./continuation-boundary.mjs";
import { readControl } from "./control.mjs";
import { executionProof, processEvidence } from "./execution.mjs";
import { MULTI_AGENT_LEASE_DIR } from "./lease-scope.mjs";
import { readResumeBytes, parseResumeJson, validateResumeHistory } from "./resume-history";
import { observeResumeWorkspace } from "./resume-workspace";
import { THINKING_LEVELS, type JobSnapshot, type LaunchConfig, type LeaseHandle } from "./types";

function json(file: string) { return parseResumeJson(new TextDecoder("utf-8", { fatal: true }).decode(readResumeBytes(file, 1024 * 1024))); }
function leaseJsonIfPresent(file: string) {
  try { return json(file); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    // realpath can report ENOENT for a still-present dangling symlink.
    // Only a vanished directory entry is safe to ignore during this read-only scan.
    try { fs.lstatSync(file); }
    catch (missing) {
      if ((missing as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw missing;
    }
    throw error;
  }
}
function argument(launch: LaunchConfig, flag: string) {
  const indices = launch.args.flatMap((value, i) => value === flag ? [i] : []);
  if (indices.length > 1) throw new Error("Ambiguous frozen resume launch option");
  return indices.length ? launch.args[indices[0] + 1] : undefined;
}

/** Assert that source ownership has been released, without reconciliation or stale-lease recovery. */
export function assertResumeSourceLeases(snapshot: JobSnapshot) {
  const job = snapshot.job;
  if (!Array.isArray(job.leases)) throw new Error("Missing resume source lease metadata");
  for (const ref of job.leases) {
    if (path.dirname(ref.path) !== MULTI_AGENT_LEASE_DIR || !/^[A-Za-z0-9-]+\.lock$/.test(path.basename(ref.path)) ||
        !ref.token || ref.jobId !== job.id) throw new Error("Invalid resume source lease reference");
    for (const file of [ref.path, `${ref.path}.${ref.token}.owner`]) {
      const value = leaseJsonIfPresent(file);
      if (value !== undefined && (value.token === ref.token || value.jobId === job.id)) throw new Error("Unresolved resume source lease ownership");
    }
  }
  let names: string[] = [];
  try { names = fs.readdirSync(MULTI_AGENT_LEASE_DIR); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  if (names.length > 4096) throw new Error("Resume lease bounds exceeded");
  for (const name of names) {
    if (!name.endsWith(".lock")) continue;
    const value = leaseJsonIfPresent(path.join(MULTI_AGENT_LEASE_DIR, name));
    if (value !== undefined && value.jobId === job.id) throw new Error("Unresolved resume source lease ownership");
  }
  for (const name of ["control.lock", "control.lock.recovery", "mailbox.lock", "mailbox.lock.recovery"]) {
    try { fs.lstatSync(path.join(job.jobDir, name)); throw new Error("Unresolved resume source control ownership"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
}

/** Verify every newly acquired resource still belongs to this launcher immediately before dispatch; never recover ownership. */
export function assertResumeLaunchLeases(leases: LeaseHandle[], jobId: string) {
  for (const lease of leases) {
    const record = json(lease.path);
    if (record.token !== lease.token || record.jobId !== jobId || record.ownerPid !== process.pid || record.ownerStartToken !== lease.ownerStartToken ||
        fs.existsSync(`${lease.path}.${lease.token}.owner`) || fs.existsSync(`${lease.path}.recovery`)) throw new Error("Resume launch lease ownership changed");
  }
}

/**
 * Validate stopped execution, frozen launch and current workspace for a retained source.
 * @param snapshot Read-only snapshot whose ID was authorized by a retained launch on the active branch.
 * @returns Private history, exact launch settings, derived workspace and a dispatch comparison fingerprint.
 * @throws On legacy, incomplete, active or ambiguous sources; never reconciles or seals the source.
 */
export function validateCompletedSource(snapshot: JobSnapshot) {
  return validateRetainedSource(snapshot, "completed");
}

/** Validate an interrupted source using the unchanged six-mode resume policy; never mutate it. */
export function validateResumeSource(snapshot: JobSnapshot) {
  return validateRetainedSource(snapshot, "interrupted");
}

function validateRetainedSource(snapshot: JobSnapshot, policy: "completed" | "interrupted") {
  const job = snapshot.job;
  const completed = policy === "completed";
  const dir = job.jobDir;
  const legal = completed ? { reviewer: ["research"], implementer: ["project"] }
    : { scout: ["research"], reviewer: ["research"], implementer: ["project"], feasibility: ["research", "scratch", "worktree"] };
  if (job.version !== 1 || !legal[job.agent]?.includes(job.mode) || job.state !== (completed ? "completed" : "aborted") || job.interruptCapability !== 1 || job.transport !== "rpc" ||
      !job.endedAt || [snapshot.supervisorIdentity, snapshot.childIdentity].some(s => s !== "dead" && s !== "foreign")) {
    throw new Error(completed ? "Follow-up requires a normally completed reviewer/research or implementer/project with verified inactive execution"
      : "Resume requires an explicitly interrupted terminal job with verified inactive execution");
  }
  if (fs.realpathSync(dir) !== dir || !fs.lstatSync(dir).isDirectory() || job.sessionDir !== path.join(dir, "sessions") ||
      fs.realpathSync(job.sessionDir) !== job.sessionDir || !fs.lstatSync(job.sessionDir).isDirectory()) throw new Error("Invalid resume storage directory");
  const storedJob = json(path.join(dir, "job.json"));
  if (JSON.stringify(storedJob) !== JSON.stringify(job)) throw new Error("Resume source changed during read");
  const processRecord = json(path.join(dir, "process.json"));
  const live = json(path.join(dir, "live.json"));
  const launch = json(path.join(dir, "launch.json")) as LaunchConfig;
  const storedControl = json(path.join(dir, "control.json"));
  const control = readControl(dir);
  if (JSON.stringify(storedControl) !== JSON.stringify(control)) throw new Error("Resume control changed during read");
  const validEnding = completed
    ? !control?.interruption && !snapshot.interruption && control?.completion?.state === "stopped"
    : control?.interruption?.state === "stopped" && control.interruption.requestedAt && control.interruption.method !== "natural";
  if (!control || control.jobId !== job.id || control.admission !== "closed" || !control.stopSeal ||
      !validEnding || executionProof(job).state !== "stopped") throw new Error(completed
        ? "Follow-up requires normal completion without interruption and valid closed stop proof"
        : "Resume requires a confirmed stopped interruption and valid closed stop proof");
  if (processRecord.jobId !== job.id || processRecord.phase !== "supervisor" || !Number.isSafeInteger(processRecord.supervisorPid) || processRecord.supervisorPid <= 0 ||
      !processRecord.supervisorStartToken || !Number.isSafeInteger(processRecord.childPid) || processRecord.childPid <= 0 || !processRecord.childStartToken ||
      live.jobId !== job.id || live.state !== job.state) throw new Error("Incomplete resume execution metadata");
  const piExecutions = control.executions.filter((item: any) => item.id === "pi");
  if (piExecutions.length !== 1 || piExecutions[0].pid !== processRecord.childPid || piExecutions[0].start !== processRecord.childStartToken ||
      piExecutions[0].group !== processRecord.childPid || piExecutions[0].session !== processRecord.childPid) throw new Error("Resume stop proof disagrees with supervised Pi identity");
  for (const [pid, start] of [[processRecord.supervisorPid, processRecord.supervisorStartToken], [processRecord.childPid, processRecord.childStartToken]]) {
    const current = processEvidence(pid);
    if (current && current.start === start && !["Z", "X"].includes(current.state)) throw new Error("Resume execution is not inactive");
  }
  const identity = job.rpcIdentity;
  const files = fs.readdirSync(job.sessionDir).filter(name => name.endsWith(".jsonl"));
  if (files.length !== 1 || job.sessionPath !== path.join(job.sessionDir, files[0]) || !identity || identity.sessionId !== job.id || identity.sessionFile !== job.sessionPath ||
      !identity.provider || !identity.modelId || !THINKING_LEVELS.includes(identity.thinking as any)) throw new Error("Missing or ambiguous frozen RPC identity");
  const expectedWritable = job.mode === "project" ? job.sourceRoot : ["scratch", "worktree"].includes(job.mode) ? job.workspace?.path : "";
  if (launch.jobId !== job.id || launch.transport !== "rpc" || launch.cwd !== job.cwd || launch.initialPrompt !== `Task: ${job.task}` ||
      !Array.isArray(launch.args) || !launch.args.every(v => typeof v === "string") || !launch.env ||
      launch.env.PI_MULTI_AGENT_JOB_ID !== job.id || launch.env.PI_MULTI_AGENT_ROLE !== job.agent || launch.env.PI_MULTI_AGENT_MODE !== job.mode ||
      launch.env.PI_MULTI_AGENT_SOURCE_ROOT !== job.sourceRoot || launch.env.PI_MULTI_AGENT_WRITABLE_ROOT !== expectedWritable ||
      launch.env.PI_MULTI_AGENT_CONTROL_DIR !== dir || argument(launch, "--mode") !== "rpc" ||
      argument(launch, "--session-id") !== job.id || argument(launch, "--session-dir") !== job.sessionDir ||
      (job.thinking !== undefined && job.thinking !== identity.thinking) || argument(launch, "--thinking") !== job.thinking) throw new Error("Resume source disagrees with its frozen launch");
  const modelArg = argument(launch, "--model");
  if (launch.expectedIdentity) {
    if (JSON.stringify(launch.expectedIdentity) !== JSON.stringify({ provider: identity.provider, modelId: identity.modelId, thinking: identity.thinking }) ||
        argument(launch, "--provider") !== identity.provider || modelArg !== identity.modelId || job.model !== `${identity.provider}/${identity.modelId}`) throw new Error("Resume frozen model mismatch");
  } else if (modelArg !== job.model || !modelArg) {
    throw new Error("Resume frozen model is ambiguous");
  }
  assertResumeSourceLeases(snapshot);
  const history = validateResumeHistory(job, policy);
  const fork = argument(launch, "--fork");
  if (job.continuation) {
    if (fork !== path.join(dir, "runtime", "source-session.jsonl") || !launch.expectedIdentity || launch.env.PI_MULTI_AGENT_FOLLOWUP !== "1") throw new Error("Resume inherited launch provenance mismatch");
    const raw = new TextDecoder("utf-8", { fatal: true }).decode(readResumeBytes(fork));
    if (!raw.endsWith("\n")) throw new Error("Truncated frozen resume source");
    const inherited = raw.slice(0, -1).split("\n").map(parseResumeJson);
    const [header, ...prefix] = inherited;
    if (header.type !== "session" || header.version !== 3 || header.id !== job.continuation.sourceSessionId || header.cwd !== job.cwd ||
        prefix.length !== job.continuation.inheritedEntries ||
        historySha256(prefix) !== job.continuation.historySha256) throw new Error("Resume frozen inherited history mismatch");
  } else if (fork !== undefined || launch.expectedIdentity || launch.env.PI_MULTI_AGENT_FOLLOWUP === "1") throw new Error("Missing resume inherited provenance");
  const observed = observeResumeWorkspace(job);
  return { snapshot, ...history, workspace: observed.workspace,
    fingerprint: createHash("sha256").update(JSON.stringify([job, processRecord, live, launch, control, observed.fingerprint])).update(history.bytes).digest("hex") };
}
