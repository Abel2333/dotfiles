import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs/promises";
import { existsSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { testChildEnv } from "./child-env.mjs";

export const extension = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const typeboxValue = createRequire(import.meta.url).resolve("typebox/value");
export const transformPath = createRequire(import.meta.url).resolve.paths("@earendil-works/pi-ai")
  .map(dir => path.resolve(dir, "@earendil-works/pi-ai/dist/api/transform-messages.js"))
  .find(file => existsSync(file));
if (!transformPath) throw new Error("Installed Pi provider transformer is unavailable");

/** Run registered resume tools inside installed Pi with isolated repositories, state and fake providers. */
export async function resumeDriver(t, body, timeout = 60000, inheritedEnv = process.env) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-resume-"));
  t.after(async () => {
    try {
      const records = JSON.parse(await fs.readFile(path.join(root, "agent", "multi-agent", "workspaces.json"), "utf8"));
      for (const record of records) {
        if (record.sourceRoot !== path.join(root, "repo") || !/^\/(?:tmp|var\/tmp)\/pi-multi-agent\/(scratch|worktree)-[a-f0-9-]+$/.test(record.path)) continue;
        await fs.rm(record.path, { recursive: true, force: true });
      }
    } catch (error) { if (error.code !== "ENOENT") throw error; }
    await fs.rm(root, { recursive: true, force: true });
  });
  const output = path.join(root, "result.json");
  const script = path.join(root, "driver.ts");
  await fs.writeFile(script, `
import * as fs from "node:fs";
import * as path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";
import { Value } from ${JSON.stringify(typeboxValue)};
import { transformMessages } from ${JSON.stringify(transformPath)};
import { SessionManager, convertToLlm, createAgentSession, ModelRuntime, SettingsManager, createExtensionRuntime } from "@earendil-works/pi-coding-agent";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { createMultiAgent } from ${JSON.stringify(path.join(extension, "index.ts"))};
import childGuard from ${JSON.stringify(path.join(extension, "child-guard.ts"))};
import { prepareAgentLaunch } from ${JSON.stringify(path.join(extension, "runner.ts"))};
import { startJob, abortJob, readFollowupSource, readResumeSource, getJobResult, releaseUnstartedLeases, releaseUnstartedLease, acquireImplementerLeases, acquireFeasibilityLease } from ${JSON.stringify(path.join(extension, "jobs.ts"))};
import { validateResumeHistory } from ${JSON.stringify(path.join(extension, "resume-history.ts"))};
import { observeResumeWorkspace, borrowResumeWorkspace } from ${JSON.stringify(path.join(extension, "resume-workspace.ts"))};
import { listWorkspaces, prepareWorkspace, cleanupWorkspace, pruneMissingWorkspaces, releasePreparedWorkspaceLease } from ${JSON.stringify(path.join(extension, "workspace.ts"))};
import { collectBranchDelegation, evaluateParentToolCall } from ${JSON.stringify(path.join(extension, "parent-guard.mjs"))};
import { collectSubagentMetrics } from ${JSON.stringify(path.join(extension, "metrics.mjs"))};
import { initializeControl, readControl, saveControlFile } from ${JSON.stringify(path.join(extension, "control.mjs"))};
import { initializeMailbox } from ${JSON.stringify(path.join(extension, "mailbox.mjs"))};
import { watchUntil } from ${JSON.stringify(path.join(extension, "test/rpc-fixture.mjs"))};
import { resolveApprovalRequest } from ${JSON.stringify(path.join(extension, "../security/approval.ts"))};
import { procStartToken, leaseReference } from ${JSON.stringify(path.join(extension, "lease.mjs"))};
import { MULTI_AGENT_LEASE_DIR, worktreeWriterLeasePath } from ${JSON.stringify(path.join(extension, "lease-scope.mjs"))};
const root = ${JSON.stringify(root)};
const repo = path.join(root, "repo");
const agent = path.join(root, "agent");
const now = "2026-01-01T00:00:00.000Z";
const usage = { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 120, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 1 } };
const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 };
function git(args, cwd = repo) {
  const result = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", env: { ...process.env, GIT_AUTHOR_DATE: now, GIT_COMMITTER_DATE: now } });
  assert.equal(result.status, 0, result.stderr); return result.stdout.trim();
}
function save(file, data) { fs.writeFileSync(file, JSON.stringify(data) + "\\n"); }
function saveJob(source) { save(path.join(source.job.jobDir, "job.json"), source.job); }
function saveHistory(source) { fs.writeFileSync(source.job.sessionPath, source.entries.map(e => JSON.stringify(e)).join("\\n") + "\\n"); }
function entry(source, type, values) {
  const e = { type, id: "entry-" + source.entries.length, parentId: source.entries.at(-1).id, timestamp: now, ...values };
  source.entries.push(e); saveHistory(source); return e;
}
function assistant(stopReason = "aborted", content = [{ type: "text", text: "OLD PARTIAL ANSWER" }]) {
  return { role: "assistant", content, api: "openai-completions", provider: "fixture", model: "exact", thinkingLevel: "off", stopReason, usage, timestamp: 2 };
}
const config = role => ({ name: role, description: "fixture", systemPrompt: "Follow the current assignment safely.", filePath: "fixture" });
async function fixture(id, role = "scout", mode = "research", borrowed) {
  if (role === "implementer" && autoGrant) await call("agent_task_authorize", {
    workId: "fixture-work", scopeRevision: "1", title: "Fixture work", objective: "Scoped implementation",
    constraints: [], verification: ["fixture verification"], writeScopes: [{ path: repo, type: "directory" }],
    deploymentTargets: [], workspacePolicy: ["project"],
  });
  const jobDir = path.join(agent, "subagent-sessions", id);
  const sessionDir = path.join(jobDir, "sessions");
  const workspace = borrowed ?? await prepareWorkspace(mode, path.join(repo, "subdir"), "OLD TASK", undefined, id);
  const task = { agent: role, workspace: mode, task: "OLD TASK", summary: "Old task", model: "fixture/exact", thinking: "off" };
  const launch = await prepareAgentLaunch({ jobId: id, jobDir, sessionDir, config: config(role), task, model: task.model, workspace, guardPath: ${JSON.stringify(path.join(extension, "child-guard.ts"))} });
  const sessionPath = path.join(sessionDir, "session.jsonl");
  const entries = [
    { type: "session", version: 3, id, timestamp: now, cwd: workspace.cwd },
    { type: "model_change", id: "model", parentId: null, timestamp: now, provider: "fixture", modelId: "exact" },
    { type: "thinking_level_change", id: "thinking", parentId: "model", timestamp: now, thinkingLevel: "off" },
    { type: "message", id: "question", parentId: "thinking", timestamp: now, message: { role: "user", content: "Task: OLD TASK", timestamp: 1 } },
    { type: "message", id: "partial", parentId: "question", timestamp: now, message: assistant() },
  ];
  const job = { version: 1, id, agent: role, mode, task: task.task, summary: task.summary, model: task.model, thinking: "off",
    state: "aborted", cwd: workspace.cwd, sourceRoot: workspace.sourceRoot, workspace: workspace.record,
    jobDir, sessionDir, sessionPath, createdAt: now, updatedAt: now, endedAt: now,
    transport: "rpc", interruptCapability: 1, leases: workspace.lease ? [leaseReference(workspace.lease)] : [],
    rpcIdentity: { sessionId: id, sessionFile: sessionPath, provider: "fixture", modelId: "exact", thinking: "off" } };
  const live = { jobId: id, state: job.state, updatedAt: now, lastEventAt: now, activitySeq: 1, activity: "aborted", usage: zero };
  const source = { job, live, entries, elapsedMs: 0, supervisorIdentity: "dead", childIdentity: "dead" };
  saveJob(source); saveHistory(source);
  save(path.join(jobDir, "launch.json"), launch);
  save(path.join(jobDir, "live.json"), live);
  save(path.join(jobDir, "process.json"), { jobId: id, phase: "supervisor", supervisorPid: 2147483646, supervisorStartToken: "1", childPid: 2147483647, childStartToken: "1", rpcSessionId: id });
  fs.writeFileSync(path.join(jobDir, "activity.jsonl"), "retained activity\\n");
  initializeControl(jobDir, id);
  const control = readControl(jobDir);
  control.admission = "closed";
  control.executions = [{ id: "pi", pid: 2147483647, start: "1", group: 2147483647, session: 2147483647, phase: "admitted" }];
  control.interruption = { state: "stopped", method: "rpc-clear-queue-abort", requestedAt: now, stoppedAt: now };
  control.stopSeal = { version: 1, generation: control.generation, digest: createHash("sha256").update(JSON.stringify({ jobId: id, generation: control.generation, executions: control.executions })).digest("hex") };
  saveControlFile(path.join(jobDir, "control.json"), control);
  await releasePreparedWorkspaceLease(workspace);
  return source;
}
function complete(source) {
  source.job.state = "completed"; source.live.state = "completed"; source.live.activity = "completed";
  source.entries.at(-1).message.stopReason = "stop";
  saveJob(source); saveHistory(source); save(path.join(source.job.jobDir, "live.json"), source.live);
  const control = readControl(source.job.jobDir);
  delete control.interruption;
  control.completion = { state: "stopped", stoppedAt: now };
  saveControlFile(path.join(source.job.jobDir, "control.json"), control);
  return source;
}
function bytes(source) {
  const result = {};
  const visit = dir => { for (const name of fs.readdirSync(dir).sort()) {
    const file = path.join(dir, name);
    if (fs.lstatSync(file).isDirectory()) visit(file);
    else result[path.relative(source.job.jobDir, file)] = fs.readFileSync(file).toString("base64");
  } }; visit(source.job.jobDir); return result;
}
const manager = SessionManager.inMemory(repo);
const tools = new Map();
const handlers = new Map();
let launches = 0, launchHook, afterStartHook, savedOptions, realStart = false, confirmations = 0, approve = true, autoGrant = true;
const ctx = { cwd: repo, hasUI: true, sessionManager: manager,
  ui: {
    async confirm() { confirmations++; return approve; },
    async editor(_title, prefill) { return prefill; },
    async select(_title, options) { confirmations++; return approve ? options[1] : options[0]; },
  },
  modelRegistry: { find(provider, id) { return { provider, id, reasoning: false }; } } };
function retain(name, source, isError = false) {
  manager.appendMessage({ role: "toolResult", toolCallId: "call-" + source.job.id, toolName: name, content: [], isError, timestamp: 1, details: { action: "start", jobs: [source] } });
}
const input = { jobId: "source", task: "Inspect current files and finish the approved scoped change; rerun relevant verification.", summary: "Resume scoped work" };
const binding = { expectedRevision: 1, requirementIds: ["AC-1"], assignment: "Fresh assignment", constraints: ["Preserve current files"], completionConditions: ["Return verification"] };
const call = (name, value = input, signal) => tools.get(name).execute("call", value, signal, undefined, ctx);
createMultiAgent({ on(name, fn) { handlers.set(name, fn); }, registerTool(tool) { tools.set(tool.name, tool); }, registerCommand() {},
  appendEntry(type, data) { manager.appendCustomEntry(type, data); } }, {
  findAgent: config,
  async startJob(options) {
    savedOptions = options;
    let beforePromise;
    const beforeOnce = () => (beforePromise ??= options.beforeDispatch());
    const hookedOptions = { ...options, beforeDispatch: beforeOnce };
    if (realStart) {
      const snapshot = await startJob({ ...options, beforeDispatch: async () => {
        if (launchHook) await launchHook(hookedOptions);
        await beforeOnce();
      } });
      if (afterStartHook) await afterStartHook(snapshot, options);
      return snapshot;
    }
    try {
      const handled = launchHook ? await launchHook(hookedOptions) : undefined;
      if (handled?.job) { launches++; return handled; }
      await beforeOnce();
      launches++;
      const next = await fixture(options.id, options.task.agent, options.task.workspace, { ...options.workspace, lease: undefined });
      next.job.task = options.task.task; next.job.summary = options.task.summary; next.job.goalBinding = options.task.goalBinding;
      const continuation = options.resume ?? options.followup;
      next.job.continuation = continuation.provenance;
      next.job.leases = [options.feasibilityLease, ...(options.implementerLeases ?? []), options.workspace.lease].filter(Boolean).map(leaseReference);
      next.entries = JSON.parse(JSON.stringify(continuation.bytes.toString("utf8").trimEnd().split("\\n").map(JSON.parse)));
      next.entries[0].id = next.job.id;
      entry(next, "message", { message: { role: "user", content: options.task.task, timestamp: 3 } });
      entry(next, "message", { message: assistant() });
      const launch = await prepareAgentLaunch({ ...options, jobId: next.job.id, jobDir: next.job.jobDir, sessionDir: next.job.sessionDir });
      save(path.join(next.job.jobDir, "launch.json"), launch); saveJob(next);
      if (options.followup) complete(next);
      return next;
    } finally {
      await releaseUnstartedLeases(options.implementerLeases);
      await releasePreparedWorkspaceLease(options.workspace);
      await releaseUnstartedLease(options.feasibilityLease);
    }
  },
});
export default async function() {
  try {
    fs.mkdirSync(path.join(repo, "subdir"), { recursive: true });
    git(["init", "--quiet"]);
    fs.writeFileSync(path.join(repo, "subdir", "tracked.txt"), "baseline\\n");
    git(["add", "."]);
    git(["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "commit", "--quiet", "-m", "fixture"]);
    ${body}
    save(${JSON.stringify(output)}, { ok: true });
  } catch (e) { save(${JSON.stringify(output)}, { error: String(e.stack || e) }); }
}
`);
  const result = spawnSync("pi", ["--no-extensions", "--extension", script, "--list-models"], {
    env: testChildEnv({ PI_CODING_AGENT_DIR: path.join(root, "agent"), PI_OFFLINE: "1" }, inheritedEnv),
    encoding: "utf8", timeout, killSignal: "SIGKILL",
  });
  assert.equal(result.error, undefined, String(result.error));
  assert.equal(result.status, 0, result.stderr);
  let evidence;
  try { evidence = JSON.parse(await fs.readFile(output, "utf8")); }
  catch { throw new Error(result.stderr || result.stdout); }
  if (evidence.error) throw new Error(evidence.error);
}
