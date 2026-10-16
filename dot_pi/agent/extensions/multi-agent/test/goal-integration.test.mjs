import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const EXTENSION_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const INDEX_PATH = path.join(EXTENSION_ROOT, "index.ts");
const RUNNER_PATH = path.join(EXTENSION_ROOT, "runner.ts");
const CHILD_GUARD_PATH = path.join(EXTENSION_ROOT, "child-guard.ts");

async function runDriver(root, source) {
  const driver = path.join(root, "goal-driver.ts");
  const output = path.join(root, "goal-result.json");
  await fs.promises.writeFile(driver, source.replaceAll("__OUTPUT__", JSON.stringify(output)));
  const result = spawnSync(
    "pi",
    ["--no-extensions", "--extension", driver, "--list-models"],
    {
      env: {
        ...process.env,
        TMPDIR: "/tmp",
        PI_CODING_AGENT_DIR: path.join(root, "agent"),
        PI_OFFLINE: "1",
        PI_MULTI_AGENT_ROLE: "",
        PI_MULTI_AGENT_MODE: "",
        PI_MULTI_AGENT_RUNTIME_ROOT: "",
        PI_MULTI_AGENT_GOAL_CONTEXT_PATH: "",
      },
      encoding: "utf8",
      timeout: 30000,
    },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(
    fs.existsSync(output),
    true,
    result.stderr || result.stdout || "offline Pi driver did not create its result artifact",
  );
  const parsed = JSON.parse(await fs.promises.readFile(output, "utf8"));
  if (parsed.driverError) {
    throw new Error(parsed.driverError);
  }
  return parsed;
}

test("registered goal adapter supports direct evidence, branch state, reminders, and frozen child binding", { concurrency: 1 }, async (t) => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-ma-goal-integration-"));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }));
  const result = await runDriver(
    root,
    `
import * as fs from "node:fs";
import * as path from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import multiAgent from ${JSON.stringify(INDEX_PATH)};
import childGuard, { checkMutableBash } from ${JSON.stringify(CHILD_GUARD_PATH)};
import { prepareAgentLaunch } from ${JSON.stringify(RUNNER_PATH)};

const root = ${JSON.stringify(root)};
const output = __OUTPUT__;
try {
const manager = SessionManager.inMemory(root);
const handlers = new Map();
const commands = {};
const tools = new Map();
const notices = [];
process.env.PI_MULTI_AGENT_GOAL_REMINDER_TURNS = "2";
const api = {
  on(name, handler) {
    const values = handlers.get(name) ?? [];
    values.push(handler);
    handlers.set(name, values);
  },
  registerTool(value) { tools.set(value.name, value); },
  registerCommand(name, value) { commands[name] = value; },
  appendEntry(customType, data) { manager.appendCustomEntry(customType, data); },
};
multiAgent(api);
const goalToolName = (operation) => operation === "get" ? "agent_goal" : "agent_goal_" + operation;
const tool = tools.get(goalToolName("get"));
const ctx = {
  cwd: root,
  hasUI: false,
  model: { provider: "test", id: "parent" },
  ui: {
    confirm: async () => false,
    notify(message, level) { notices.push({ message, level }); },
  },
  sessionManager: manager,
};
const invoke = async (name, event) => {
  let value;
  for (const handler of handlers.get(name) ?? []) {
    const next = await handler(event, ctx);
    if (next !== undefined) value = next;
  }
  return value;
};
const text = (result) => result.content.find((item) => item.type === "text")?.text ?? "";
const goalEntries = () => manager.getBranch().filter((entry) => entry.type === "custom" && entry.customType === "multi-agent-goal");
const clean = (value) => Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined));
const goalRequest = (params) => {
  const operation = params.goalOperation;
  let payload;
  if (operation === "set") {
    payload = clean({ goalId: params.goalId, objective: params.goalObjective, constraints: params.goalConstraints, requirements: params.goalRequirements, planReference: params.goalPlanReference });
  } else if (operation === "get") {
    payload = clean({ finalAudit: params.goalFinalAudit });
  } else if (operation === "revise") {
    payload = clean({ expectedRevision: params.goalExpectedRevision, objective: params.goalObjective, constraints: params.goalConstraints, requirements: params.goalRequirements, planReference: params.goalPlanReference });
  } else if (operation === "record") {
    payload = clean({ expectedRevision: params.goalExpectedRevision, jobId: params.goalJobId, disposition: params.goalDisposition, evidence: params.goalEvidence });
  } else if (operation === "reaccept") {
    payload = clean({ expectedRevision: params.goalExpectedRevision, jobId: params.goalJobId, evidence: params.goalEvidence });
  } else if (operation === "complete") {
    payload = { expectedRevision: params.goalExpectedRevision };
  } else {
    payload = { expectedRevision: params.goalExpectedRevision, reason: params.goalAbandonReason };
  }
  return { operation, payload };
};
const call = (id, params) => {
  const request = goalRequest(params);
  const target = tools.get(goalToolName(request.operation));
  if (!target) throw new Error("missing fixed goal tool for " + request.operation);
  return target.execute(id, request.payload, undefined, undefined, ctx);
};

await invoke("session_start", { type: "session_start", reason: "startup" });
await commands["agent-mode"].handler("direct", ctx);
const noGoalDirectContext = await invoke("context", {
  type: "context",
  messages: [{ role: "user", content: "no goal", timestamp: 0 }],
});
const beforeGoalEntry = manager.appendMessage({ role: "user", content: "direct task", timestamp: 1 });
const set = await call("goal-set", {
  goalOperation: "set",
  goalId: "goal-direct",
  goalObjective: "Complete a direct task with current evidence.",
  goalConstraints: ["Use deterministic local commands."],
  goalRequirements: [
    { id: "AC-1", description: "Record file evidence." },
    { id: "AC-2", description: "Record test evidence." },
  ],
});
const setGoalLeaf = manager.getLeafId();
const projectionBeforeCompact = manager.buildSessionProjection().messages;
manager.appendCompaction("compacted", setGoalLeaf, 1);
const projectionAfterCompact = manager.buildSessionProjection().messages;
const writesBeforeAudit = goalEntries().length;
const initialContext = await invoke("context", {
  type: "context",
  messages: [{ role: "user", content: "continue", timestamp: 2 }],
});
const retryContext = await invoke("context", {
  type: "context",
  messages: initialContext.messages,
});
await invoke("turn_end", {
  type: "turn_end",
  message: { role: "assistant", stopReason: "error" },
});
await invoke("session_compact", { type: "session_compact", reason: "manual", willRetry: false });
const audit = await call("goal-audit", { goalOperation: "get", goalFinalAudit: true });
const writesAfterAudit = goalEntries().length;
const providerRetryContext = await invoke("context", {
  type: "context",
  messages: retryContext.messages,
});
await commands["agent-mode"].handler("strict", ctx);
await invoke("turn_end", {
  type: "turn_end",
  message: { role: "assistant", stopReason: "stop" },
});
const ordinaryContext = await invoke("context", {
  type: "context",
  messages: [{ role: "user", content: "ordinary", timestamp: 3 }],
});
await invoke("turn_end", {
  type: "turn_end",
  message: { role: "assistant", stopReason: "stop" },
  toolResults: [{ toolName: "subagent", details: { action: "status" } }],
});
const secondOrdinaryContext = await invoke("context", {
  type: "context",
  messages: [{ role: "user", content: "ordinary two", timestamp: 4 }],
});
await invoke("turn_end", {
  type: "turn_end",
  message: { role: "assistant", stopReason: "stop" },
});
const thirdOrdinaryContext = await invoke("context", {
  type: "context",
  messages: [{ role: "user", content: "ordinary three", timestamp: 5 }],
});
await invoke("turn_end", {
  type: "turn_end",
  message: { role: "assistant", stopReason: "stop" },
});
const fallbackContext = await invoke("context", {
  type: "context",
  messages: [{ role: "user", content: "fallback due", timestamp: 6 }],
});
await invoke("turn_end", {
  type: "turn_end",
  message: { role: "assistant", stopReason: "stop" },
});
let completionBeforeEvidence = "";
try {
  await call("goal-complete-missing", {
    goalOperation: "complete",
    goalExpectedRevision: 1,
  });
} catch (error) {
  completionBeforeEvidence = error instanceof Error ? error.message : String(error);
}
const revised = await call("goal-revise", {
  goalOperation: "revise",
  goalExpectedRevision: 1,
  goalObjective: "Complete the revised direct task with current evidence.",
  goalConstraints: ["Use deterministic local commands."],
  goalRequirements: [
    { id: "AC-1", description: "Record file evidence." },
    { id: "AC-2", description: "Record test evidence." },
  ],
});
await call("goal-record-file", {
  goalOperation: "record",
  goalExpectedRevision: 2,
  goalEvidence: {
    requirementIds: ["AC-1"],
    reference: "artifact:output.txt",
  },
});
await call("goal-record-test", {
  goalOperation: "record",
  goalExpectedRevision: 2,
  goalEvidence: {
    requirementIds: ["AC-2"],
    reference: "node --test test/direct.test.mjs: pass",
  },
});
const completed = await call("goal-complete", {
  goalOperation: "complete",
  goalExpectedRevision: 2,
});
const completedLeaf = manager.getLeafId();
manager.branch(beforeGoalEntry);
await invoke("session_tree", {
  type: "session_tree",
  oldLeafId: completedLeaf,
  newLeafId: beforeGoalEntry,
});
const beforeGoal = await call("goal-before-branch", { goalOperation: "get" });
manager.branch(completedLeaf);
await invoke("session_tree", {
  type: "session_tree",
  oldLeafId: beforeGoalEntry,
  newLeafId: completedLeaf,
});
const restored = await call("goal-restored-branch", { goalOperation: "get" });

const startsBeforeDelegated = manager.getEntries().filter((entry) => entry.type === "message" && entry.message?.toolName === "subagent" && entry.message?.details?.action === "start").length;
const delegatedSet = await call("goal-delegated-set", {
  goalOperation: "set",
  goalId: "goal-delegated",
  goalObjective: "Adjudicate one delegated result.",
  goalConstraints: ["Keep job ownership branch-local."],
  goalRequirements: [{ id: "R-1", description: "Accept explicit delegated evidence." }],
});
const binding = {
  version: 1,
  goalId: "goal-delegated",
  goalRevision: 1,
  requirementIds: ["R-1"],
  assignment: "Inspect exactly one assigned result.",
  constraints: ["Do not expand scope."],
  completionConditions: ["Cite the result and stop."],
};
const jobId = "goal-job-0000-0000-0000-000000000000";
const jobDir = path.join(root, "agent", "subagent-sessions", jobId);
const sessionDir = path.join(jobDir, "sessions");
fs.mkdirSync(sessionDir, { recursive: true });
const now = "2026-01-01T00:00:00.000Z";
fs.writeFileSync(path.join(jobDir, "job.json"), JSON.stringify({
  version: 1,
  id: jobId,
  agent: "reviewer",
  task: "Inspect result",
  summary: "Inspect result",
  mode: "research",
  model: "test/model",
  state: "completed",
  cwd: root,
  sourceRoot: root,
  jobDir,
  sessionDir,
  createdAt: now,
  updatedAt: now,
  endedAt: now,
  goalBinding: binding,
}));
fs.writeFileSync(path.join(jobDir, "live.json"), JSON.stringify({
  jobId,
  state: "completed",
  updatedAt: now,
  lastEventAt: now,
  activitySeq: 0,
  activity: "completed",
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
}));
manager.appendMessage({
  role: "toolResult",
  toolCallId: "delegated-start",
  toolName: "subagent",
  content: [{ type: "text", text: "started" }],
  isError: false,
  timestamp: 4,
  details: { action: "start", jobs: [{ job: { id: jobId, agent: "reviewer", state: "completed" } }] },
});
const jobBeforeGoalAudit = fs.readFileSync(path.join(jobDir, "job.json"), "utf8");
const delegatedReadOnlyAudit = await call("goal-delegated-get", { goalOperation: "get" });
const jobAfterGoalAudit = fs.readFileSync(path.join(jobDir, "job.json"), "utf8");
let foreignJobError = "";
try {
  await call("goal-foreign-job", {
    goalOperation: "record",
    goalExpectedRevision: 1,
    goalJobId: "foreign-job",
    goalDisposition: "accepted",
  });
} catch (error) {
  foreignJobError = error instanceof Error ? error.message : String(error);
}
let delegatedCompletionBeforeRecord = "";
try {
  await call("goal-delegated-complete-missing", {
    goalOperation: "complete",
    goalExpectedRevision: 1,
  });
} catch (error) {
  delegatedCompletionBeforeRecord = error instanceof Error ? error.message : String(error);
}
const delegatedRecorded = await call("goal-delegated-record", {
  goalOperation: "record",
  goalExpectedRevision: 1,
  goalJobId: jobId,
  goalDisposition: "accepted",
  goalEvidence: {
    requirementIds: ["R-1"],
    reference: "finding:goal-job",
  },
});
const delegatedCompleted = await call("goal-delegated-complete", {
  goalOperation: "complete",
  goalExpectedRevision: 1,
});

const abandonedSet = await call("goal-abandon-set", {
  goalOperation: "set",
  goalId: "goal-abandon",
  goalObjective: "Exercise explicit abandon without touching jobs.",
  goalConstraints: ["Leave existing jobs alone."],
  goalRequirements: [{ id: "A-1", description: "Record abandonment explicitly." }],
});
const abandoned = await call("goal-abandon", {
  goalOperation: "abandon",
  goalExpectedRevision: 1,
  goalAbandonReason: "User changed direction.",
});

const launchJobDir = path.join(root, "launch-job");
const launch = await prepareAgentLaunch({
  jobId: "launch-goal-job",
  jobDir: launchJobDir,
  sessionDir: path.join(launchJobDir, "sessions"),
  config: { name: "reviewer", description: "test", systemPrompt: "role prompt", filePath: "test" },
  task: {
    agent: "reviewer",
    task: "Full original assignment remains available in frozen context.",
    summary: "Frozen goal assignment",
    model: "test/model",
    workspace: "research",
    goalBinding: binding,
  },
  model: "test/model",
  workspace: { mode: "research", cwd: root, sourceRoot: root },
  guardPath: ${JSON.stringify(CHILD_GUARD_PATH)},
});
const frozenPath = launch.env.PI_MULTI_AGENT_GOAL_CONTEXT_PATH;
const frozen = JSON.parse(fs.readFileSync(frozenPath, "utf8"));
const frozenMode = fs.statSync(frozenPath).mode & 0o777;
const frozenMutationReason = await checkMutableBash(
  "rm " + JSON.stringify(frozenPath),
  root,
  root,
  path.dirname(frozenPath),
  [frozenPath],
);
const frozenMoveReason = await checkMutableBash(
  "mv " + JSON.stringify(frozenPath) + " " + JSON.stringify(path.join(path.dirname(frozenPath), "moved.json")),
  root,
  root,
  path.dirname(frozenPath),
  [frozenPath],
);
const frozenAncestorRemovalReason = await checkMutableBash(
  "rm -rf " + JSON.stringify(path.dirname(frozenPath)),
  root,
  root,
  path.dirname(frozenPath),
  [frozenPath],
);
const frozenWriteReason = await checkMutableBash(
  "printf replacement > " + JSON.stringify(frozenPath),
  root,
  root,
  path.dirname(frozenPath),
  [frozenPath],
);
const runtimeCacheWriteReason = await checkMutableBash(
  "printf cache > " + JSON.stringify(path.join(path.dirname(frozenPath), "cache", "state")),
  root,
  root,
  path.dirname(frozenPath),
  [frozenPath],
);
const frozenAfterMutationChecks = JSON.parse(fs.readFileSync(frozenPath, "utf8"));
const childHandlers = new Map();
Object.assign(process.env, launch.env);
childGuard({
  on(name, handler) {
    const values = childHandlers.get(name) ?? [];
    values.push(handler);
    childHandlers.set(name, values);
  },
});
const childContext = { cwd: root };
const invokeChild = async (name, event) => {
  let value;
  for (const handler of childHandlers.get(name) ?? []) {
    const next = await handler(event, childContext);
    if (next !== undefined) value = next;
  }
  return value;
};
const childFirst = await invokeChild("context", {
  type: "context",
  messages: [{ role: "user", content: "child work", timestamp: 5 }],
});
const childRetry = await invokeChild("context", {
  type: "context",
  messages: childFirst.messages,
});
await invokeChild("turn_end", {
  type: "turn_end",
  message: { role: "assistant", stopReason: "error" },
});
await invokeChild("session_compact", {
  type: "session_compact",
  reason: "recovery",
  willRetry: false,
});
const childProviderRetry = await invokeChild("context", {
  type: "context",
  messages: childRetry.messages,
});
await invokeChild("turn_end", {
  type: "turn_end",
  message: { role: "assistant", stopReason: "stop" },
});
const childOrdinary = await invokeChild("context", {
  type: "context",
  messages: [{ role: "user", content: "ordinary child", timestamp: 6 }],
});

fs.writeFileSync(output, JSON.stringify({
  schema: JSON.stringify(tool.parameters),
  executionMode: tool.executionMode,
  noGoalDirectContextIsUndefined: noGoalDirectContext === undefined,
  setStatus: set.details.state.status,
  auditText: text(audit),
  writesBeforeAudit,
  writesAfterAudit,
  initialReminderCount: initialContext.messages.filter((message) => message.customType === "multi-agent-goal-reminder").length,
  retryReminderCount: retryContext.messages.filter((message) => message.customType === "multi-agent-goal-reminder").length,
  providerRetryReminderCount: providerRetryContext.messages.filter((message) => message.customType === "multi-agent-goal-reminder").length,
  providerRetryReminder: providerRetryContext.messages.find((message) => message.customType === "multi-agent-goal-reminder")?.content,
  ordinaryContextIsUndefined: ordinaryContext === undefined,
  secondOrdinaryContextIsUndefined: secondOrdinaryContext === undefined,
  thirdOrdinaryContextIsUndefined: thirdOrdinaryContext === undefined,
  fallbackReminderCount: fallbackContext.messages.filter((message) => message.customType === "multi-agent-goal-reminder").length,
  completionBeforeEvidence,
  revisedRevision: revised.details.state.revision,
  completedStatus: completed.details.state.status,
  beforeGoalText: text(beforeGoal),
  restoredStatus: restored.details.state.status,
  projectionHasGoalBeforeCompact: projectionBeforeCompact.some((message) => message.customType === "multi-agent-goal"),
  projectionHasGoalAfterCompact: projectionAfterCompact.some((message) => message.customType === "multi-agent-goal"),
  directStartEntries: manager.getEntries().filter((entry) => entry.type === "message" && entry.message?.toolName === "subagent" && entry.message?.details?.action === "start").length,
  startsBeforeDelegated,
  notices,
  foreignJobError,
  delegatedReadOnlyAudit: text(delegatedReadOnlyAudit),
  jobUnchangedByAudit: jobBeforeGoalAudit === jobAfterGoalAudit,
  delegatedCompletionBeforeRecord,
  delegatedRecordStatus: delegatedRecorded.details.state.requirements[0].status,
  delegatedCompletedStatus: delegatedCompleted.details.state.status,
  abandonedSetStatus: abandonedSet.details.state.status,
  abandonedStatus: abandoned.details.state.status,
  planExists: fs.existsSync(path.join(root, "plans", "plan.md")),
  todoExists: fs.existsSync(path.join(root, "todo.md")),
  frozenPath,
  frozen,
  frozenMode,
  frozenMutationReason,
  frozenMoveReason,
  frozenAncestorRemovalReason,
  frozenWriteReason,
  runtimeCacheWriteReason,
  frozenAfterMutationChecks,
  launchGoalEnv: launch.env.PI_MULTI_AGENT_GOAL_CONTEXT_PATH,
  launchInitialTask: launch.args.at(-1),
  launchPrompt: fs.readFileSync(path.join(launchJobDir, "runtime", "prompt.md"), "utf8"),
  childFirstCount: childFirst.messages.filter((message) => message.customType === "multi-agent-goal-reminder").length,
  childRetryCount: childRetry.messages.filter((message) => message.customType === "multi-agent-goal-reminder").length,
  childProviderRetryCount: childProviderRetry.messages.filter((message) => message.customType === "multi-agent-goal-reminder").length,
  childReminder: childFirst.messages.at(-1)?.content,
  childProviderRetryReminder: childProviderRetry.messages.at(-1)?.content,
  childOrdinaryIsUndefined: childOrdinary === undefined,
}));
} catch (error) {
  fs.writeFileSync(output, JSON.stringify({
    driverError: error instanceof Error ? error.message + String.fromCharCode(10) + (error.stack ?? "") : String(error),
  }));
}
`,
  );

  const querySchema = JSON.parse(result.schema);
  assert.deepEqual(Object.keys(querySchema.properties).sort(), ["finalAudit"]);
  assert.equal(querySchema.additionalProperties, false);
  assert.equal(Object.hasOwn(querySchema.properties, "request"), false);
  assert.equal(Object.hasOwn(querySchema.properties, "operation"), false);
  assert.doesNotMatch(result.schema, /revalidateFromRevision/);
  assert.equal(result.executionMode, "sequential");
  assert.equal(result.noGoalDirectContextIsUndefined, true);
  assert.equal(result.setStatus, "active");
  assert.match(result.auditText, /completion audit/);
  assert.equal(result.writesAfterAudit, result.writesBeforeAudit);
  assert.equal(result.initialReminderCount, 1);
  assert.equal(result.retryReminderCount, 1);
  assert.equal(result.providerRetryReminderCount, 1);
  assert.match(result.providerRetryReminder, /goal created/);
  assert.match(result.providerRetryReminder, /compaction recovery/);
  assert.match(result.providerRetryReminder, /explicit final audit/);
  assert.equal(result.ordinaryContextIsUndefined, true);
  assert.equal(result.secondOrdinaryContextIsUndefined, true);
  assert.equal(result.thirdOrdinaryContextIsUndefined, true);
  assert.equal(result.fallbackReminderCount, 1);
  assert.match(result.completionBeforeEvidence, /pending requirements=AC-1,AC-2/);
  assert.equal(result.revisedRevision, 2);
  assert.equal(result.completedStatus, "completed");
  assert.match(result.beforeGoalText, /No goal exists/);
  assert.equal(result.restoredStatus, "completed");
  assert.equal(result.projectionHasGoalBeforeCompact, false);
  assert.equal(result.projectionHasGoalAfterCompact, false);
  assert.equal(result.directStartEntries, 1, "only the explicit delegated fixture establishes job ownership");
  assert.equal(result.startsBeforeDelegated, 0, "goal-only direct work must not start a child");
  assert.equal(result.notices.length, 2);
  assert.match(result.notices[0].message, /set to direct/);
  assert.match(result.notices[1].message, /set to strict/);
  assert.match(result.foreignJobError, /not owned by this branch/);
  assert.match(result.delegatedReadOnlyAudit, /unadjudicated results=.*goal-job/);
  assert.equal(result.jobUnchangedByAudit, true);
  assert.match(result.delegatedCompletionBeforeRecord, /unadjudicated results=.*goal-job/);
  assert.equal(result.delegatedRecordStatus, "satisfied");
  assert.equal(result.delegatedCompletedStatus, "completed");
  assert.equal(result.abandonedSetStatus, "active");
  assert.equal(result.abandonedStatus, "abandoned");
  assert.equal(result.planExists, false);
  assert.equal(result.todoExists, false);
  assert.equal(result.frozenPath, result.launchGoalEnv);
  assert.equal(result.frozen.assignment, "Full original assignment remains available in frozen context.");
  assert.deepEqual(result.frozen.binding.requirementIds, ["R-1"]);
  assert.equal(result.frozen.role, "reviewer");
  assert.equal(result.frozen.workspace, "research");
  assert.equal(result.frozenMode, 0o400);
  assert.match(result.frozenMutationReason, /immutable/);
  assert.match(result.frozenMoveReason, /immutable/);
  assert.match(result.frozenAncestorRemovalReason, /immutable/);
  assert.match(result.frozenWriteReason, /immutable/);
  assert.equal(result.runtimeCacheWriteReason, null);
  assert.equal(result.frozenAfterMutationChecks.assignment, "Full original assignment remains available in frozen context.");
  assert.match(result.launchInitialTask, /^Task: Full original assignment/);
  assert.match(result.launchPrompt, /role prompt/);
  assert.equal(result.childFirstCount, 1);
  assert.equal(result.childRetryCount, 1);
  assert.equal(result.childProviderRetryCount, 1);
  assert.match(result.childReminder, /Delegated assignment reminder/);
  assert.match(result.childReminder, /Role: reviewer; workspace: research/);
  assert.match(result.childReminder, /Inspect exactly one assigned result/);
  assert.match(result.childProviderRetryReminder, /initial frozen assignment/);
  assert.match(result.childProviderRetryReminder, /compaction recovery/);
  assert.equal(result.childOrdinaryIsUndefined, true);
});

test("registered goal adapter rejects paused record and completion on inherited siblings", { concurrency: 1 }, async (t) => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-ma-goal-identity-"));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }));
  const result = await runDriver(
    root,
    `
import * as fs from "node:fs";
import * as path from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import multiAgent from ${JSON.stringify(INDEX_PATH)};

const root = ${JSON.stringify(root)};
const output = __OUTPUT__;
try {
process.env.PI_MULTI_AGENT_GOAL_REMINDER_TURNS = "0";
const manager = SessionManager.inMemory(root);
const handlers = new Map();
const tools = new Map();
const api = {
  on(name, handler) {
    const values = handlers.get(name) ?? [];
    values.push(handler);
    handlers.set(name, values);
  },
  registerTool(value) { tools.set(value.name, value); },
  registerCommand() {},
  appendEntry(customType, data) { manager.appendCustomEntry(customType, data); },
};
multiAgent(api);
const goalToolName = (operation) => operation === "get" ? "agent_goal" : "agent_goal_" + operation;
const tool = tools.get(goalToolName("get"));
const ctx = {
  cwd: root,
  hasUI: false,
  model: { provider: "test", id: "parent" },
  ui: { confirm: async () => false, notify() {} },
  sessionManager: manager,
};
const invoke = async (name, event) => {
  let value;
  for (const handler of handlers.get(name) ?? []) {
    const next = await handler(event, ctx);
    if (next !== undefined) value = next;
  }
  return value;
};
const clean = (value) => Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined));
const goalRequest = (params) => {
  const operation = params.goalOperation;
  let payload;
  if (operation === "set") {
    payload = clean({ goalId: params.goalId, objective: params.goalObjective, constraints: params.goalConstraints, requirements: params.goalRequirements, planReference: params.goalPlanReference });
  } else if (operation === "get") {
    payload = clean({ finalAudit: params.goalFinalAudit });
  } else if (operation === "revise") {
    payload = clean({ expectedRevision: params.goalExpectedRevision, objective: params.goalObjective, constraints: params.goalConstraints, requirements: params.goalRequirements, planReference: params.goalPlanReference });
  } else if (operation === "record") {
    payload = clean({ expectedRevision: params.goalExpectedRevision, jobId: params.goalJobId, disposition: params.goalDisposition, evidence: params.goalEvidence });
  } else if (operation === "complete") {
    payload = { expectedRevision: params.goalExpectedRevision };
  } else {
    payload = { expectedRevision: params.goalExpectedRevision, reason: params.goalAbandonReason };
  }
  return { operation, payload };
};
const call = (id, params) => {
  const request = goalRequest(params);
  const target = tools.get(goalToolName(request.operation));
  if (!target) throw new Error("missing fixed goal tool for " + request.operation);
  return target.execute(id, request.payload, undefined, undefined, ctx);
};
const goalEntries = () => manager.getBranch().filter((entry) => entry.type === "custom" && entry.customType === "multi-agent-goal");
const latestGoal = () => goalEntries().at(-1)?.data;
const deferred = () => {
  let resolve;
  const promise = new Promise((finish) => { resolve = finish; });
  return { promise, resolve };
};
const consumeReminder = async (timestamp) => {
  const context = await invoke("context", {
    type: "context",
    messages: [{ role: "user", content: "continue", timestamp }],
  });
  await invoke("turn_end", {
    type: "turn_end",
    message: { role: "assistant", stopReason: "stop" },
  });
  return context;
};

await invoke("session_start", { type: "session_start", reason: "startup" });
await call("set-branch-goal", {
  goalOperation: "set",
  goalId: "branch-goal",
  goalObjective: "Preserve the initiating branch during delegated acceptance.",
  goalConstraints: ["Reject branch-switched writes."],
  goalRequirements: [{ id: "AC-1", description: "Record one accepted delegated result." }],
});
await consumeReminder(1);
const jobId = "branch-goal-job-0000-0000-0000-000000000000";
const jobDir = path.join(root, "agent", "subagent-sessions", jobId);
const sessionDir = path.join(jobDir, "sessions");
const now = "2026-01-01T00:00:00.000Z";
const binding = {
  version: 1,
  goalId: "branch-goal",
  goalRevision: 1,
  requirementIds: ["AC-1"],
  assignment: "Review the assigned result only.",
  constraints: ["Keep the assignment frozen."],
  completionConditions: ["Return a cited result."],
};
fs.mkdirSync(sessionDir, { recursive: true });
fs.writeFileSync(path.join(jobDir, "job.json"), JSON.stringify({
  version: 1,
  id: jobId,
  agent: "reviewer",
  task: "Review one result",
  summary: "Review result",
  mode: "research",
  model: "test/model",
  state: "completed",
  cwd: root,
  sourceRoot: root,
  jobDir,
  sessionDir,
  createdAt: now,
  updatedAt: now,
  endedAt: now,
  goalBinding: binding,
}));
fs.writeFileSync(path.join(jobDir, "live.json"), JSON.stringify({
  jobId,
  state: "completed",
  updatedAt: now,
  lastEventAt: now,
  activitySeq: 0,
  activity: "completed",
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
}));
manager.appendMessage({
  role: "toolResult",
  toolCallId: "branch-start",
  toolName: "subagent",
  content: [{ type: "text", text: "started" }],
  isError: false,
  timestamp: 2,
  details: { action: "start", jobs: [{ job: { id: jobId, agent: "reviewer", state: "completed" } }] },
});
const sharedRecordLeaf = manager.getLeafId();
manager.appendMessage({ role: "user", content: "primary record path", timestamp: 3 });
const primaryRecordLeaf = manager.getLeafId();

const jobPath = path.join(jobDir, "job.json");
const originalReadFile = fs.promises.readFile.bind(fs.promises);
const pauses = [];
fs.promises.readFile = async (...args) => {
  const pause = pauses[0];
  if (pause && path.resolve(String(args[0])) === pause.path) {
    pauses.shift();
    pause.started.resolve();
    await pause.release.promise;
  }
  return originalReadFile(...args);
};
const pauseJobRead = () => {
  const started = deferred();
  const release = deferred();
  pauses.push({ path: path.resolve(jobPath), started, release });
  return { started, release };
};

const recordPause = pauseJobRead();
const staleRecord = call("stale-record", {
  goalOperation: "record",
  goalExpectedRevision: 1,
  goalJobId: jobId,
  goalDisposition: "accepted",
  goalEvidence: { requirementIds: ["AC-1"], reference: "finding:branch-record" },
});
await recordPause.started.promise;
manager.branch(sharedRecordLeaf);
recordPause.release.resolve();
let staleRecordError = "";
try {
  await staleRecord;
} catch (error) {
  staleRecordError = error instanceof Error ? error.message : String(error);
}
const recordSiblingState = latestGoal();
const recordSiblingEntryCount = goalEntries().length;
const recordSiblingContext = await invoke("context", {
  type: "context",
  messages: [{ role: "user", content: "sibling ordinary", timestamp: 4 }],
});

manager.branch(primaryRecordLeaf);
const validRecord = await call("valid-record", {
  goalOperation: "record",
  goalExpectedRevision: 1,
  goalJobId: jobId,
  goalDisposition: "accepted",
  goalEvidence: { requirementIds: ["AC-1"], reference: "finding:primary-record" },
});
await consumeReminder(5);
const completeBaseLeaf = manager.getLeafId();
manager.appendMessage({ role: "user", content: "primary complete path", timestamp: 6 });
const primaryCompleteLeaf = manager.getLeafId();

const completePause = pauseJobRead();
const staleComplete = call("stale-complete", {
  goalOperation: "complete",
  goalExpectedRevision: 1,
});
await completePause.started.promise;
manager.branch(completeBaseLeaf);
completePause.release.resolve();
let staleCompleteError = "";
try {
  await staleComplete;
} catch (error) {
  staleCompleteError = error instanceof Error ? error.message : String(error);
}
const completeSiblingState = latestGoal();
const completeSiblingEntryCount = goalEntries().length;
const completeSiblingContext = await invoke("context", {
  type: "context",
  messages: [{ role: "user", content: "completed sibling ordinary", timestamp: 7 }],
});

manager.branch(primaryCompleteLeaf);
const abandoned = await call("close-branch-goal", {
  goalOperation: "abandon",
  goalExpectedRevision: 1,
  goalAbandonReason: "Close the original branch goal.",
});
let sameGoalIdError = "";
try {
  await call("reuse-branch-goal", {
    goalOperation: "set",
    goalId: "branch-goal",
    goalObjective: "Attempt to recreate a closed goal identity.",
    goalConstraints: ["Keep IDs unique in the branch lineage."],
    goalRequirements: [{ id: "AC-1", description: "Do not alias old jobs." }],
  });
} catch (error) {
  sameGoalIdError = error instanceof Error ? error.message : String(error);
}
const replacement = await call("set-replacement-goal", {
  goalOperation: "set",
  goalId: "replacement-goal",
  goalObjective: "Require a new identity for new evidence.",
  goalConstraints: ["Keep IDs unique in the branch lineage."],
  goalRequirements: [{ id: "AC-1", description: "Do not alias old jobs." }],
});
let oldJobForReplacementError = "";
try {
  await call("old-job-replacement", {
    goalOperation: "record",
    goalExpectedRevision: 1,
    goalJobId: jobId,
    goalDisposition: "accepted",
    goalEvidence: { requirementIds: ["AC-1"], reference: "finding:old-job" },
  });
} catch (error) {
  oldJobForReplacementError = error instanceof Error ? error.message : String(error);
}
fs.promises.readFile = originalReadFile;
fs.writeFileSync(output, JSON.stringify({
  staleRecordError,
  recordSiblingStatus: recordSiblingState?.status,
  recordSiblingEvidence: recordSiblingState?.evidence?.length,
  recordSiblingEntryCount,
  recordSiblingNoReminder: recordSiblingContext === undefined,
  validRecordStatus: validRecord.details.state.requirements[0].status,
  staleCompleteError,
  completeSiblingStatus: completeSiblingState?.status,
  completeSiblingEvidence: completeSiblingState?.evidence?.length,
  completeSiblingEntryCount,
  completeSiblingNoReminder: completeSiblingContext === undefined,
  abandonedStatus: abandoned.details.state.status,
  sameGoalIdError,
  replacementStatus: replacement.details.state.status,
  oldJobForReplacementError,
}));
} catch (error) {
  fs.writeFileSync(output, JSON.stringify({
    driverError: error instanceof Error ? error.message + String.fromCharCode(10) + (error.stack ?? "") : String(error),
  }));
}
`,
  );

  assert.match(result.staleRecordError, /no longer active/);
  assert.equal(result.recordSiblingStatus, "active");
  assert.equal(result.recordSiblingEvidence, 0);
  assert.equal(result.recordSiblingEntryCount, 1);
  assert.equal(result.recordSiblingNoReminder, true);
  assert.equal(result.validRecordStatus, "satisfied");
  assert.match(result.staleCompleteError, /no longer active/);
  assert.equal(result.completeSiblingStatus, "active");
  assert.equal(result.completeSiblingEvidence, 1);
  assert.equal(result.completeSiblingEntryCount, 2);
  assert.equal(result.completeSiblingNoReminder, true);
  assert.equal(result.abandonedStatus, "abandoned");
  assert.match(result.sameGoalIdError, /already exists.*branch lineage/);
  assert.equal(result.replacementStatus, "active");
  assert.match(result.oldJobForReplacementError, /has no binding for current goal replacement-goal/);
});
