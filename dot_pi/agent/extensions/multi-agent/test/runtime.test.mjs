import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { testChildEnv } from "./child-env.mjs";

const EXTENSION_ROOT = path.dirname(
  path.dirname(fileURLToPath(import.meta.url)),
);
const INDEX_PATH = path.join(EXTENSION_ROOT, "index.ts");

function usage(input, output, cacheRead, cacheWrite, cost, contextTokens, turns) {
  return { input, output, cacheRead, cacheWrite, cost, contextTokens, turns };
}

async function createCompletedJob(root, id, agent, model, output, liveUsage) {
  const agentDir = path.join(root, "agent");
  const jobDir = path.join(agentDir, "subagent-sessions", id);
  const sessionDir = path.join(jobDir, "sessions");
  const sessionPath = path.join(sessionDir, "session.jsonl");
  const now = "2026-01-01T00:00:00.000Z";
  await fs.promises.mkdir(sessionDir, { recursive: true });
  await fs.promises.writeFile(
    sessionPath,
    `${JSON.stringify({
      type: "message",
      message: {
        role: "assistant",
        content: [{ type: "text", text: output }],
      },
    })}\n`,
  );
  await fs.promises.writeFile(
    path.join(jobDir, "job.json"),
    `${JSON.stringify({
      version: 1,
      id,
      agent,
      task: `Task for ${id}`,
      summary: `Summary for ${id}`,
      mode: "research",
      model,
      state: "completed",
      cwd: root,
      sourceRoot: root,
      jobDir,
      sessionDir,
      sessionPath,
      createdAt: now,
      startedAt: now,
      updatedAt: now,
      endedAt: now,
    })}\n`,
  );
  await fs.promises.writeFile(
    path.join(jobDir, "live.json"),
    `${JSON.stringify({
      jobId: id,
      state: "completed",
      updatedAt: now,
      lastEventAt: now,
      activitySeq: 1,
      activity: "completed",
      usage: liveUsage,
    })}\n`,
  );
  return { jobDir, sessionPath };
}

async function runDriver(root, source) {
  const driver = path.join(root, "runtime-driver.ts");
  await fs.promises.writeFile(driver, source);
  const result = spawnSync(
    "pi",
    ["--no-extensions", "--extension", driver, "--list-models"],
    {
      env: testChildEnv({
        PI_CODING_AGENT_DIR: path.join(root, "agent"),
        PI_OFFLINE: "1",
      }),
      encoding: "utf8",
      timeout: 30000,
    },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
}

test("public subagent handlers expose compact results, wait_many, stats, and preflight", { concurrency: 1 }, async (t) => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-ma-runtime-"));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }));
  const firstId = "runtime-first-0000-0000-0000-000000000000";
  const secondId = "runtime-second-0000-0000-0000-000000000000";
  const output = `HEAD-${"x".repeat(300_000)}-TAIL`;
  const first = await createCompletedJob(
    root,
    firstId,
    "scout",
    "model-a",
    output,
    usage(7, 8, 9, 10, 1.5, 111, 2),
  );
  await createCompletedJob(
    root,
    secondId,
    "reviewer",
    "model-b",
    "SECOND",
    usage(20, 30, 40, 50, 2.5, 222, 3),
  );
  const resultPath = path.join(root, "result.json");
  const source = `
import * as fs from "node:fs";
import multiAgent from ${JSON.stringify(INDEX_PATH)};
const firstId = ${JSON.stringify(firstId)};
const secondId = ${JSON.stringify(secondId)};
const resultPath = ${JSON.stringify(resultPath)};
const registeredTools = new Map();
const eventHandlers = new Map();
multiAgent({
  on(name, handler) { eventHandlers.set(name, handler); },
  registerTool(tool) { registeredTools.set(tool.name, tool); },
  registerCommand() {},
});
const registeredTool = registeredTools.get("subagent");
const startupTool = registeredTools.get("subagent_start");
const manyStartupTool = registeredTools.get("subagent_start_many");
const metricsTool = registeredTools.get("subagent_metrics");
const toolEntry = (id, action, jobs, toolName = "subagent") => ({
  type: "message",
  id,
  timestamp: "2026-01-01T00:00:00.000Z",
  message: {
    role: "toolResult",
    toolCallId: id,
    toolName,
    content: [],
    details: { action, jobs: jobs.map((jobId) => ({ job: { id: jobId } })) },
  },
});
const branch = [
  {
    type: "message",
    id: "parent-usage",
    timestamp: "2026-01-01T00:00:01.000Z",
    message: {
      role: "assistant",
      usage: {
        input: 100,
        output: 200,
        cacheRead: 300,
        cacheWrite: 400,
        totalTokens: 500,
        cost: { total: 3.5 },
      },
    },
  },
  toolEntry("start", "start", [firstId]),
  toolEntry("start-many", "start", [secondId], "subagent_start_many"),
  toolEntry("status", "status", [firstId]),
  toolEntry("wait", "wait", [firstId, secondId]),
  toolEntry("result", "result", [firstId]),
];
const ctx = {
  cwd: ${JSON.stringify(root)},
  hasUI: false,
  isIdle: () => true,
  hasPendingMessages: () => false,
  model: { provider: "test", id: "parent" },
  ui: { confirm: async () => false, setStatus() {} },
  sessionManager: { getBranch: () => branch },
};
const text = (result) => result.content.find((item) => item.type === "text")?.text ?? "";
const status = await registeredTool.execute("status", { action: "status", jobId: firstId }, undefined, undefined, ctx);
const summary = await registeredTool.execute("summary", { action: "result", jobId: firstId }, undefined, undefined, ctx);
branch.push({
  type: "message",
  id: "persisted-summary",
  message: {
    role: "toolResult",
    toolCallId: "summary",
    toolName: "subagent",
    content: summary.content,
    isError: false,
    details: summary.details,
  },
});
const full = await registeredTool.execute("full", { action: "result", jobId: firstId, view: "full" }, undefined, undefined, ctx);
const singleWait = await registeredTool.execute("wait", { action: "wait", jobId: firstId, waitSeconds: 300, stallSeconds: 0 }, undefined, undefined, ctx);
const persistentCtx = { ...ctx, mode: "rpc" };
const parkedWait = await registeredTool.execute("parked", { action: "wait", jobId: firstId }, undefined, undefined, persistentCtx);
const parkedMany = await registeredTool.execute("parked-many", { action: "wait_many", jobIds: [firstId, secondId] }, undefined, undefined, persistentCtx);
const zeroWait = await registeredTool.execute("wait-zero", { action: "wait", jobId: firstId, waitSeconds: 0, stallSeconds: 0 }, undefined, undefined, ctx);
let updateCount = 0;
const manyWait = await registeredTool.execute("many", { action: "wait_many", jobIds: [firstId, firstId, secondId] }, undefined, () => { updateCount += 1; }, ctx);
branch.push({
  type: "message",
  id: "persisted-many-wait",
  message: {
    role: "toolResult",
    toolCallId: "many",
    toolName: "subagent",
    content: manyWait.content,
    isError: false,
    details: manyWait.details,
  },
});
const repeatManyWait = await registeredTool.execute("repeat-many", { action: "wait_many", jobIds: [firstId, secondId] }, undefined, undefined, ctx);
const deliveredBranch = branch.slice();
branch.pop();
const siblingWait = await registeredTool.execute("sibling-wait", { action: "wait", jobId: secondId }, undefined, undefined, ctx);
branch.splice(0, branch.length, ...deliveredBranch);
const reloadedTools = new Map();
multiAgent({ on() {}, registerTool(tool) { reloadedTools.set(tool.name, tool); }, registerCommand() {} });
const reloadedWait = await reloadedTools.get("subagent").execute("reloaded-wait", { action: "wait", jobId: secondId }, undefined, undefined, ctx);
const stats = await registeredTool.execute("stats", { action: "stats" }, undefined, undefined, ctx);
const metrics = await metricsTool.execute("metrics", { limit: 2 }, undefined, undefined, ctx);
let metricsPathError = "";
try {
  await metricsTool.execute("metrics-path", { path: "/etc/passwd" }, undefined, undefined, ctx);
} catch (error) {
  metricsPathError = error instanceof Error ? error.message : String(error);
}
const jobsRoot = ${JSON.stringify(path.join(root, "agent", "subagent-sessions"))};
const beforeMissingModel = fs.readdirSync(jobsRoot).sort();
let missingModel = "";
try {
  await startupTool.execute("missing-model", {
    agent: "scout",
    task: "Inspect the repository without changing files.",
    summary: "Missing model",
  }, undefined, undefined, ctx);
} catch (error) {
  missingModel = error instanceof Error ? error.message : String(error);
}
let blankModel = "";
try {
  await startupTool.execute("blank-model", {
    agent: "scout",
    task: "Inspect the repository without changing files.",
    summary: "Blank model",
    model: "   ",
  }, undefined, undefined, ctx);
} catch (error) {
  blankModel = error instanceof Error ? error.message : String(error);
}
const afterMissingModel = fs.readdirSync(jobsRoot).sort();
const beforeInvalidThinking = fs.readdirSync(jobsRoot).sort();
let invalidThinking = "";
try {
  await startupTool.execute("invalid-thinking", {
    agent: "scout",
    task: "Inspect the repository without changing files.",
    summary: "Invalid thinking",
    model: "test/parent",
    thinking: "turbo",
  }, undefined, undefined, ctx);
} catch (error) {
  invalidThinking = error instanceof Error ? error.message : String(error);
}
const afterInvalidThinking = fs.readdirSync(jobsRoot).sort();
const beforeParallelInvalidThinking = fs.readdirSync(jobsRoot).sort();
let parallelInvalidThinking = "";
try {
  await manyStartupTool.execute("parallel-invalid-thinking", {
    tasks: [
      {
        agent: "scout",
        task: "Inspect the repository without changing files.",
        summary: "Invalid parallel thinking",
        model: "test/parent",
        thinking: "turbo",
      },
      {
        agent: "reviewer",
        task: "Review the repository without changing files.",
        summary: "Valid parallel thinking",
        model: "test/parent",
        thinking: "low",
      },
    ],
  }, undefined, undefined, ctx);
} catch (error) {
  parallelInvalidThinking = error instanceof Error ? error.message : String(error);
}
const afterParallelInvalidThinking = fs.readdirSync(jobsRoot).sort();
const beforePreflight = fs.readdirSync(jobsRoot).sort();
let preflight = "";
try {
  await startupTool.execute("preflight", {
    agent: "implementer",
    task: "Please run git commit -m finish after testing.",
    summary: "Commit work",
    model: "test/parent",
  }, undefined, undefined, ctx);
} catch (error) {
  preflight = error instanceof Error ? error.message : String(error);
}
const afterPreflight = fs.readdirSync(jobsRoot).sort();
fs.writeFileSync(resultPath, JSON.stringify({
  schema: JSON.stringify(registeredTool.parameters),
  startupSchema: JSON.stringify(startupTool.parameters),
  manyStartupSchema: JSON.stringify(manyStartupTool.parameters),
  statusText: text(status),
  statusSessionPath: status.details.jobs[0].job.sessionPath,
  summaryText: text(summary),
  fullText: text(full),
  resultOutput: summary.details.resultOutput,
  summaryDetailsBytes: Buffer.byteLength(JSON.stringify(summary.details), "utf8"),
  singleWait: singleWait.details.observation,
  parkedWait: { terminate: parkedWait.terminate, registration: parkedWait.details.waitRegistration },
  parkedMany: { terminate: parkedMany.terminate, registration: parkedMany.details.waitRegistration },
  zeroWait: zeroWait.details.observation,
  manyWait: manyWait.details.observation,
  manyWaitText: text(manyWait),
  manyDeliveryIds: manyWait.details.deliveredCompletedJobIds,
  repeatManyWaitText: text(repeatManyWait),
  repeatManyDeliveryIds: repeatManyWait.details.deliveredCompletedJobIds,
  siblingDeliveryIds: siblingWait.details.deliveredCompletedJobIds,
  reloadedDeliveryIds: reloadedWait.details.deliveredCompletedJobIds,
  manyJobs: manyWait.details.jobs.map((snapshot) => snapshot.job.id),
  updateCount,
  statsText: text(stats),
  stats: stats.details.stats,
  statsHasUsage: Object.hasOwn(stats, "usage"),
  registeredToolNames: [...registeredTools.keys()].sort(),
  metricsText: text(metrics),
  metrics: metrics.details,
  metricsSchema: JSON.stringify(metricsTool.parameters),
  metricsPathError,
  missingModel,
  blankModel,
  beforeMissingModel,
  afterMissingModel,
  invalidThinking,
  beforeInvalidThinking,
  afterInvalidThinking,
  parallelInvalidThinking,
  beforeParallelInvalidThinking,
  afterParallelInvalidThinking,
  preflight,
  beforePreflight,
  afterPreflight,
}));
`;
  await runDriver(root, source);
  const result = JSON.parse(await fs.promises.readFile(resultPath, "utf8"));

  assert.match(result.schema, /wait_many/);
  assert.match(result.schema, /stallSeconds/);
  assert.match(result.schema, /jobIds/);
  assert.match(result.schema, /"summary"/);
  assert.match(result.schema, /"full"/);
  assert.match(result.schema, /stats/);
  assert.doesNotMatch(result.schema, /thinking/);
  const schema = JSON.parse(result.schema);
  const startupSchema = JSON.parse(result.startupSchema);
  const manyStartupSchema = JSON.parse(result.manyStartupSchema);
  assert.equal(schema.required.includes("action"), true);
  assert.equal(schema.properties.action.enum.includes("start"), false);
  for (const field of ["agent", "task", "summary", "model", "thinking", "workspace", "goalBinding", "tasks"]) {
    assert.equal(Object.hasOwn(schema.properties, field), false, field);
  }
  assert.ok(startupSchema.properties.thinking);
  assert.ok(startupSchema.required.includes("model"));
  assert.ok(manyStartupSchema.properties.tasks.items.properties.thinking);
  assert.ok(manyStartupSchema.properties.tasks.items.required.includes("model"));
  assert.equal(Object.hasOwn(schema.properties, "goalOperation"), false);
  assert.equal(Object.hasOwn(schema.properties, "goalEvidence"), false);
  assert.doesNotMatch(result.statusText, /sessions|sessionPath/);
  assert.equal(result.statusSessionPath, first.sessionPath);
  assert.match(result.summaryText, /final output summary:/);
  assert.match(result.summaryText, /HEAD-/);
  assert.match(result.summaryText, /-TAIL$/);
  assert.doesNotMatch(result.summaryText, /sessions/);
  assert.ok(result.fullText.length > result.summaryText.length);
  assert.match(result.resultOutput, /HEAD-/);
  assert.match(result.resultOutput, /-TAIL$/);
  assert.ok(result.summaryDetailsBytes <= 256 * 1024);
  assert.deepEqual(result.singleWait, {
    reason: "terminal",
    stalledJobIds: [],
    pendingApprovalJobIds: [],
    waitSeconds: 300,
    stallSeconds: 0,
  });
  assert.equal(result.parkedWait.terminate, undefined);
  assert.equal(result.parkedWait.registration, undefined);
  assert.equal(result.parkedMany.terminate, undefined);
  assert.equal(result.parkedMany.registration, undefined);
  assert.deepEqual(result.zeroWait, {
    reason: "terminal",
    stalledJobIds: [],
    pendingApprovalJobIds: [],
    waitSeconds: 300,
    stallSeconds: 0,
  });
  assert.deepEqual(result.manyWait, {
    reason: "terminal",
    stalledJobIds: [],
    pendingApprovalJobIds: [],
    waitSeconds: 300,
    stallSeconds: 600,
  });
  assert.deepEqual(result.manyJobs, [firstId, secondId]);
  assert.deepEqual(result.manyDeliveryIds, [secondId]);
  assert.match(result.manyWaitText, new RegExp(`Completed result for job=${secondId}`));
  assert.doesNotMatch(result.manyWaitText, new RegExp(`Completed result for job=${firstId}`));
  assert.doesNotMatch(result.manyWaitText, /request result|action=result/);
  assert.deepEqual(result.repeatManyDeliveryIds, []);
  assert.doesNotMatch(result.repeatManyWaitText, /Completed result for job=|request result/);
  assert.deepEqual(result.siblingDeliveryIds, [secondId]);
  assert.deepEqual(result.reloadedDeliveryIds, []);
  assert.equal(result.updateCount, 1);
  assert.match(result.statsText, /Subagent stats: 2\/2 retained job\(s\) from this active branch\./);
  assert.deepEqual(result.registeredToolNames, [
    "agent_authorization",
    "agent_goal",
    "agent_goal_abandon",
    "agent_goal_complete",
    "agent_goal_reaccept",
    "agent_goal_record",
    "agent_goal_revise",
    "agent_goal_set",
    "agent_plan_authorize",
    "agent_task_authorize",
    "subagent",
    "subagent_followup",
    "subagent_followup_bound",
    "subagent_interrupt",
    "subagent_metrics",
    "subagent_send",
    "subagent_start",
    "subagent_start_bound",
    "subagent_start_many",
    "subagent_start_many_bound",
  ].concat(["subagent_resume", "subagent_resume_bound"]).sort());
  assert.match(result.metricsText, /Subagent metrics: returned 2\/2 selected job\(s\), matched 2\./);
  assert.equal(result.metrics.selection.sample.returned, 2);
  const metricsSchema = JSON.parse(result.metricsSchema);
  assert.equal(Object.hasOwn(metricsSchema.properties, "storeRoot"), false);
  assert.equal(Object.hasOwn(metricsSchema.properties, "now"), false);
  assert.equal(Object.hasOwn(metricsSchema.properties, "path"), false);
  assert.match(result.metricsPathError, /Unsupported metrics parameter: path/);
  assert.equal(result.stats.child.usage.input, 27);
  assert.equal(result.stats.child.usage.turns, 5);
  assert.equal(result.stats.parent.usage.input, 100);
  assert.equal(result.statsHasUsage, false);
  assert.match(result.missingModel, /requires an explicit model/);
  assert.equal(result.blankModel, result.missingModel);
  assert.deepEqual(result.afterMissingModel, result.beforeMissingModel);
  assert.match(result.invalidThinking, /unsupported thinking level/);
  assert.deepEqual(result.afterInvalidThinking, result.beforeInvalidThinking);
  assert.match(result.parallelInvalidThinking, /unsupported thinking level/);
  assert.deepEqual(result.afterParallelInvalidThinking, result.beforeParallelInvalidThinking);
  assert.match(result.preflight, /cannot request Git mutation/);
  assert.deepEqual(result.afterPreflight, result.beforePreflight);
});

test("public result handlers withhold running progress but retain diagnostics and terminal errors", { concurrency: 1 }, async (t) => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-ma-result-content-"));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }));
  const completedId = "content-completed-0000-0000-0000-000000000000";
  const failedId = "content-failed-0000-0000-0000-000000000000";
  const completed = await createCompletedJob(
    root,
    completedId,
    "scout",
    "model",
    "HEAD-output-TAIL",
    usage(1, 2, 3, 4, 0.5, 5, 6),
  );
  const now = "2026-01-01T00:00:00.000Z";
  await fs.promises.writeFile(
    path.join(completed.jobDir, "activity.jsonl"),
    `${JSON.stringify({ seq: 1, timestamp: now, type: "tool_start", toolName: "bash", summary: "git status" })}\n${JSON.stringify({ seq: 2, timestamp: now, type: "assistant_message", summary: "verified result" })}\n`,
  );
  const failed = await createCompletedJob(
    root,
    failedId,
    "reviewer",
    "model",
    "FAILED-output",
    usage(7, 8, 9, 10, 1.5, 11, 12),
  );
  const error = `worker failure ${"x".repeat(1000)}\nsecond line`;
  const failedJobPath = path.join(failed.jobDir, "job.json");
  const failedJob = JSON.parse(await fs.promises.readFile(failedJobPath, "utf8"));
  failedJob.state = "failed";
  failedJob.errorMessage = error;
  await fs.promises.writeFile(failedJobPath, `${JSON.stringify(failedJob)}\n`);
  const failedLivePath = path.join(failed.jobDir, "live.json");
  const failedLive = JSON.parse(await fs.promises.readFile(failedLivePath, "utf8"));
  failedLive.state = "failed";
  failedLive.errorMessage = error;
  await fs.promises.writeFile(failedLivePath, `${JSON.stringify(failedLive)}\n`);

  const resultPath = path.join(root, "result-content.json");
  await runDriver(
    root,
    `
import * as fs from "node:fs";
import multiAgent from ${JSON.stringify(INDEX_PATH)};
const completedId = ${JSON.stringify(completedId)};
const failedId = ${JSON.stringify(failedId)};
const resultPath = ${JSON.stringify(resultPath)};
const registeredTools = new Map();
multiAgent({
  on() {},
  registerTool(tool) { registeredTools.set(tool.name, tool); },
  registerCommand() {},
});
const registeredTool = registeredTools.get("subagent");
const ctx = {
  cwd: ${JSON.stringify(root)},
  hasUI: false,
  model: { provider: "test", id: "parent" },
  ui: { confirm: async () => false },
  sessionManager: { getBranch: () => [] },
};
const text = (result) => result.content.find((item) => item.type === "text")?.text ?? "";
const summary = await registeredTool.execute("summary", { action: "result", jobId: completedId }, undefined, undefined, ctx);
const full = await registeredTool.execute("full", { action: "result", jobId: completedId, view: "full" }, undefined, undefined, ctx);
const failedStatus = await registeredTool.execute("failed-status", { action: "status", jobId: failedId }, undefined, undefined, ctx);
const failedResult = await registeredTool.execute("failed-result", { action: "result", jobId: failedId }, undefined, undefined, ctx);
const jobDir = ${JSON.stringify(completed.jobDir)};
const jobPath = jobDir + "/job.json";
const runningJob = JSON.parse(fs.readFileSync(jobPath, "utf8"));
fs.writeFileSync(jobPath, JSON.stringify({ ...runningJob, state: "running" }));
const livePath = jobDir + "/live.json";
const live = JSON.parse(fs.readFileSync(livePath, "utf8"));
fs.writeFileSync(livePath, JSON.stringify({ ...live, partialAssistantOutput: "HEAD-output-TAIL" }));
// An unverifiable live supervisor avoids orphan recovery without spawning a child.
fs.writeFileSync(jobDir + "/process.json", JSON.stringify({ supervisorPid: process.pid }));
const runningSummary = await registeredTool.execute("running-summary", { action: "result", jobId: completedId }, undefined, undefined, ctx);
const runningFull = await registeredTool.execute("running-full", { action: "result", jobId: completedId, view: "full", cursor: 1 }, undefined, undefined, ctx);
const runningWait = await registeredTool.execute("running-wait", { action: "status", jobId: completedId }, undefined, undefined, ctx);
fs.writeFileSync(resultPath, JSON.stringify({
  runningSummaryText: text(runningSummary),
  runningSummaryDetails: runningSummary.details,
  runningFullText: text(runningFull),
  runningWaitText: text(runningWait),
  summaryText: text(summary),
  fullText: text(full),
  failedStatusText: text(failedStatus),
  failedResultText: text(failedResult),
}));
`,
  );
  const result = JSON.parse(await fs.promises.readFile(resultPath, "utf8"));

  for (const text of [result.summaryText, result.fullText]) {
    assert.match(text, /activity cursor: 2/);
    assert.match(text, /recent activity:\n1 tool_start bash git status/);
    assert.match(text, /2 assistant_message verified result/);
    assert.match(text, /HEAD-output-TAIL$/);
  }
  assert.match(result.failedStatusText, /state=failed/);
  assert.match(result.failedStatusText, /error=worker failure/);
  assert.equal(result.failedStatusText.split("\n").length, 1);
  assert.ok(Buffer.byteLength(result.failedStatusText, "utf8") < 900);
  assert.doesNotMatch(result.failedStatusText, /x{300}/);
  assert.match(result.failedResultText, /error=worker failure/);
  assert.match(result.runningSummaryText, /state=running/);
  assert.doesNotMatch(result.runningSummaryText, /HEAD-output|activity cursor|recent activity|usage=/);
  assert.equal(result.runningSummaryDetails.resultOutput, undefined);
  assert.equal(result.runningSummaryDetails.activities, undefined);
  assert.equal(result.runningSummaryDetails.deliveredCompletedJobIds, undefined);
  assert.match(result.runningFullText, /HEAD-output-TAIL/);
  assert.match(result.runningFullText, /activity cursor: 2/);
  assert.match(result.runningFullText, /2 assistant_message verified result/);
  assert.doesNotMatch(result.runningFullText, /1 tool_start/);
  assert.match(result.runningWaitText, new RegExp(`job=${completedId} agent=scout state=running`));
});

// Tool registration is the session-wide exposure path: every new session that
// loads the extension receives these promptGuidelines.
test("registered lifecycle and startup tools expose fixed delegation guidance", { concurrency: 1 }, async (t) => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-ma-guidelines-"));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }));
  await fs.promises.mkdir(path.join(root, "agent"), { recursive: true });
  const resultPath = path.join(root, "guidelines.json");
  await runDriver(
    root,
    `
import * as fs from "node:fs";
import multiAgent from ${JSON.stringify(INDEX_PATH)};
const resultPath = ${JSON.stringify(resultPath)};
const registeredTools = new Map();
multiAgent({
  on() {},
  registerTool(tool) { registeredTools.set(tool.name, tool); },
  registerCommand() {},
});
const registeredTool = registeredTools.get("subagent");
fs.writeFileSync(resultPath, JSON.stringify({
  guidelines: registeredTool.promptGuidelines,
  description: registeredTool.description,
  startupGuidelines: registeredTools.get("subagent_start").promptGuidelines,
  toolNames: [...registeredTools.keys()].sort(),
}));
`,
  );
  const result = JSON.parse(await fs.promises.readFile(resultPath, "utf8"));
  assert.deepEqual(result.toolNames, [
    "agent_authorization",
    "agent_goal",
    "agent_goal_abandon",
    "agent_goal_complete",
    "agent_goal_reaccept",
    "agent_goal_record",
    "agent_goal_revise",
    "agent_goal_set",
    "agent_plan_authorize",
    "agent_task_authorize",
    "subagent",
    "subagent_followup",
    "subagent_followup_bound",
    "subagent_interrupt",
    "subagent_metrics",
    "subagent_send",
    "subagent_start",
    "subagent_start_bound",
    "subagent_start_many",
    "subagent_start_many_bound",
  ].concat(["subagent_resume", "subagent_resume_bound"]).sort());
  assert.ok(Array.isArray(result.guidelines));
  const delegationDefault = result.guidelines.find(
    (line) => /dedicated startup tool/.test(line) && /subagent_start/.test(line),
  );
  assert.ok(
    delegationDefault,
    "a lifecycle guideline must select delegation for its value and identify fixed startup tools",
  );
  assert.match(delegationDefault, /parallelism, context isolation, or independent review/);
  assert.match(delegationDefault, /complexity or file count alone/);
  const verification = result.guidelines.join(" ");
  assert.match(verification, /parent independently executes key final acceptance checks/);
  assert.match(verification, /including uncommitted changes/);
  assert.match(verification, /Child logs are evidence, not parent execution/);
  assert.match(verification, /Unrun required checks remain explicit gaps/);
  for (const guidance of [result.description, result.guidelines.join(" "), result.startupGuidelines.join(" ")]) {
    assert.match(guidance, /subagent_followup\b/);
    assert.match(guidance, /subagent_followup_bound\b/);
    assert.match(guidance, /owned completed scout/);
    assert.match(guidance, /single-task/);
    assert.match(guidance, /fresh.*explicit model/i);
    assert.match(guidance, /follow-up.*inherit.*frozen.*model/i);
  }
  for (const guidance of [result.description, result.guidelines.join(" ")]) {
    assert.match(guidance, /subagent_resume\b/);
    assert.match(guidance, /subagent_resume_bound\b/);
    assert.match(guidance, /confirmed interrupted/);
    assert.match(guidance, /current-branch.*ownership/);
    assert.match(guidance, /resume.*inherit.*verified frozen.*model, thinking and workspace/i);
    assert.match(guidance, /fresh current goalBinding/);
  }
  const noDuplicate = result.guidelines.find((line) =>
    /do not duplicate broad exploration/i.test(line),
  );
  assert.ok(noDuplicate, "a guideline must forbid duplicate exploration");
  assert.match(noDuplicate, /action=wait/);
  assert.match(noDuplicate, /action=result/);
  assert.match(noDuplicate, /parent read\/bash/);
});

test("parent guard defaults to strict and agent-mode exposes the direct escape", { concurrency: 1 }, async (t) => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-ma-parent-mode-"));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }));
  await createCompletedJob(
    root,
    "review-job",
    "reviewer",
    "model-a",
    "review output",
    usage(1, 2, 3, 4, 0.5, 10, 1),
  );
  const resultPath = path.join(root, "parent-mode.json");
  await runDriver(
    root,
    `
import * as fs from "node:fs";
import multiAgent from ${JSON.stringify(INDEX_PATH)};
process.env.PI_MULTI_AGENT_ROLE = "";
let toolHandler;
let resultHandler;
const commands = {};
const notices = [];
multiAgent({
  on(name, handler) {
    if (name === "tool_call") toolHandler = handler;
    if (name === "tool_result") resultHandler = handler;
  },
  sendMessage() { throw new Error("Advisories must not schedule messages or turns"); },
  registerTool() {},
  registerCommand(name, command) { commands[name] = command; },
});
let branch = [
  { type: "message", id: "user", message: { role: "user", content: "review" } },
  { type: "message", id: "start", message: { role: "toolResult", toolCallId: "review-start", toolName: "subagent", details: { action: "start", jobs: [{ job: { id: "review-job", agent: "reviewer", state: "completed" } }] } } },
];
const ctx = {
  cwd: ${JSON.stringify(root)},
  ui: { notify(message, level) { notices.push({ message, level }); } },
  sessionManager: { getBranch() { return branch; } },
};
const terminalWrite = (await toolHandler({ toolName: "edit", input: { path: "src/file.ts" } }, ctx)) ?? null;
branch.push({ type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "pending-review", name: "subagent_start", arguments: { agent: "reviewer", task: "review" } }] } });
const strict = await toolHandler({ toolName: "edit", input: { path: "src/file.ts" } }, ctx);
const activeRead = (await toolHandler({ toolName: "read", input: { path: "src/file.ts" } }, ctx)) ?? null;
const plansWrite = (await toolHandler({ toolName: "write", input: { path: "plans/note.md" } }, ctx)) ?? null;
await commands["agent-mode"].handler("", ctx);
await commands["agent-mode"].handler("direct", ctx);
const direct = await toolHandler({ toolName: "edit", input: { path: "src/file.ts" } }, ctx);
await commands["agent-mode"].handler("strict", ctx);
branch = [
  { type: "message", id: "feasibility-user", message: { role: "user", content: "check" } },
  { type: "message", id: "feasibility-start", message: { role: "toolResult", toolCallId: "feasibility-start", toolName: "subagent", details: { action: "start", jobs: [{ job: { id: "feasibility-job", agent: "feasibility", state: "completed" } }] } } },
];
const explorationCalls = [];
const advisoryResults = [];
const deniedResults = [];
const sourceResult = { toolName: "read", input: { path: "src/file.ts" }, isError: false, content: [{ type: "text", text: "source evidence" }], structuredContent: { source: true }, details: { retained: true }, usage: { input: 1 } };
for (let index = 0; index < 12; index += 1) {
  const outcome = await toolHandler({ toolName: "read", input: { path: "src/file.ts" } }, ctx);
  explorationCalls.push(outcome ?? null);
  deniedResults.push((await resultHandler({ ...sourceResult, isError: true }, ctx)) ?? null);
  const update = await resultHandler(sourceResult, ctx);
  advisoryResults.push(update ? { ...sourceResult, ...update } : null);
}
fs.writeFileSync(${JSON.stringify(resultPath)}, JSON.stringify({
  commandNames: Object.keys(commands).sort(),
  strict,
  terminalWrite,
  activeRead,
  advisoryResults,
  deniedResults,
  plansWrite,
  direct: direct ?? null,
  explorationCalls,
  notices,
}));
`,
  );
  const result = JSON.parse(await fs.promises.readFile(resultPath, "utf8"));
  assert.ok(result.commandNames.includes("agent-mode"));
  assert.ok(result.commandNames.includes("agent-task"));
  assert.equal(result.strict.block, true);
  assert.equal(result.plansWrite, null);
  assert.equal(result.direct, null);
  assert.equal(result.terminalWrite.block, true);
  assert.equal(result.activeRead, null);
  assert.deepEqual(result.explorationCalls, Array(12).fill(null));
  assert.deepEqual(result.deniedResults, Array(12).fill(null));
  assert.equal(result.advisoryResults.filter(Boolean).length, 1);
  const advisory = result.advisoryResults[4];
  assert.equal(advisory.content[0].text, "source evidence");
  assert.match(advisory.content[1].text, /targeted scout/i);
  assert.deepEqual(advisory.structuredContent, { source: true });
  assert.deepEqual(advisory.details, { retained: true });
  assert.deepEqual(advisory.usage, { input: 1 });
  assert.equal(advisory.isError, false);
  assert.match(result.notices[0].message, /Parent agent mode: strict/);
  assert.match(result.notices[1].message, /set to direct/);
});
