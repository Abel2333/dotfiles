import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import test from "node:test";

const EXTENSION_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const INDEX_PATH = path.join(EXTENSION_ROOT, "index.ts");
const require = createRequire(import.meta.url);
const TYPEBOX_VALUE_PATH = require.resolve("typebox/value");

function resolvePiAiApiPath(name) {
  const shim = spawnSync("which", ["pi"], { encoding: "utf8" }).stdout.trim();
  const source = fs.readFileSync(shim, "utf8");
  const target = /^# aube-bin-shim v2 target=(.+)$/m.exec(source)?.[1];
  if (!target) throw new Error("Could not resolve the active pi runtime");
  const cliPath = path.resolve(path.dirname(shim), target);
  const packageRoot = path.resolve(path.dirname(cliPath), "../..");
  const store = path.resolve(packageRoot, "../../../..");
  const entry = fs.readdirSync(store).find((item) => item.startsWith("@earendil-works+pi-ai@"));
  if (!entry) throw new Error("Could not resolve the active pi-ai runtime");
  return path.join(store, entry, "node_modules", "@earendil-works", "pi-ai", "dist", "api", `${name}.js`);
}

const STRICT_SCHEMA_PATH = resolvePiAiApiPath("constrained-sampling");
const RESPONSES_TOOLS_PATH = resolvePiAiApiPath("openai-responses-shared");

async function runDriver(root, source) {
  const driver = path.join(root, "startup-contract-driver.ts");
  const output = path.join(root, "startup-contract-result.json");
  await fsp.writeFile(driver, source.replaceAll("__OUTPUT__", JSON.stringify(output)));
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
      timeout: 30_000,
    },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(
    fs.existsSync(output),
    true,
    result.stderr || result.stdout || `offline Pi driver did not write its result: ${driver}`,
  );
  const parsed = JSON.parse(await fsp.readFile(output, "utf8"));
  if (parsed.driverError) throw new Error(parsed.driverError);
  return parsed;
}

test("fixed startup public contract rejects legacy mode mixing and preserves valid Unicode bindings", { concurrency: 1 }, async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "pi-ma-start-contract-"));
  if (!process.env.PI_KEEP_STARTUP_CONTRACT_FIXTURE) {
    t.after(() => fsp.rm(root, { recursive: true, force: true }));
  }
  const result = await runDriver(
    root,
    `
import * as fs from "node:fs";
import * as path from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { Value } from ${JSON.stringify(TYPEBOX_VALUE_PATH)};
import multiAgent, { createMultiAgent } from ${JSON.stringify(INDEX_PATH)};

const root = ${JSON.stringify(root)};
const output = __OUTPUT__;
try {
const manager = SessionManager.inMemory(root);
const tools = new Map();
const api = {
  on() {},
  registerTool(tool) { tools.set(tool.name, tool); },
  registerCommand() {},
  appendEntry(customType, data) { manager.appendCustomEntry(customType, data); },
};
const calls = { workspace: 0, start: 0 };
const now = "2026-01-01T00:00:00.000Z";
const fakeStart = async (options) => {
  calls.start += 1;
  const jobDir = path.join(root, "agent", "subagent-sessions", options.id);
  const sessionDir = path.join(jobDir, "sessions");
  fs.mkdirSync(sessionDir, { recursive: true });
  const job = {
    version: 1,
    id: options.id,
    agent: options.task.agent,
    task: options.task.task,
    summary: options.task.summary,
    mode: options.task.workspace,
    model: options.model,
    state: "completed",
    cwd: root,
    sourceRoot: root,
    jobDir,
    sessionDir,
    createdAt: now,
    startedAt: now,
    updatedAt: now,
    endedAt: now,
    goalBinding: options.task.goalBinding,
  };
  const live = {
    jobId: options.id,
    state: "completed",
    updatedAt: now,
    lastEventAt: now,
    activitySeq: 0,
    activity: "completed",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
  };
  fs.writeFileSync(path.join(jobDir, "job.json"), JSON.stringify(job));
  fs.writeFileSync(path.join(jobDir, "live.json"), JSON.stringify(live));
  return {
    job,
    live,
    elapsedMs: 0,
    supervisorIdentity: "dead",
    childIdentity: "dead",
    pendingApprovals: [],
  };
};
createMultiAgent(api, {
  findAgent(agent) {
    return { name: agent, description: "fixture", systemPrompt: "fixture", filePath: "fixture" };
  },
  async hasActiveFeasibilityJob() { return false; },
  async prepareWorkspace(mode, cwd) {
    calls.workspace += 1;
    return { mode, cwd, sourceRoot: cwd, writableRoot: mode === "project" ? cwd : undefined };
  },
  startJob: fakeStart,
});
const lifecycle = tools.get("subagent");
const goalTools = {
  get: tools.get("agent_goal"),
  set: tools.get("agent_goal_set"),
  record: tools.get("agent_goal_record"),
  complete: tools.get("agent_goal_complete"),
};
const goal = goalTools.get;
const startupNames = [
  "subagent_start",
  "subagent_start_many",
  "subagent_start_bound",
  "subagent_start_many_bound",
  "subagent_followup",
  "subagent_followup_bound",
  "subagent_resume",
  "subagent_resume_bound",
];
const startupTools = startupNames.map((name) => tools.get(name));
if (!lifecycle || Object.values(goalTools).some((tool) => !tool) || startupTools.some((tool) => !tool)) {
  throw new Error("expected lifecycle, fixed goal tools, and all fixed startup tools");
}
const { makeStrictJsonSchema } = await import(${JSON.stringify(STRICT_SCHEMA_PATH)});
const { convertResponsesTools } = await import(${JSON.stringify(RESPONSES_TOOLS_PATH)});
const prepare = (tool, input) => tool.prepareArguments ? tool.prepareArguments(input) : input;
const rawValid = (tool, input) => Value.Check(tool.parameters, prepare(tool, input));
const strictEvidence = startupTools.map((tool) => {
  const strictSchema = makeStrictJsonSchema(tool.parameters);
  const converted = convertResponsesTools([tool], { strict: true, supportsStrictMode: true })[0];
  return {
    name: tool.name,
    strictObjectRoot: strictSchema.type === "object",
    convertedStrict: converted.strict === true,
    rawObjectRoot: tool.parameters.type === "object",
    rawClosed: tool.parameters.additionalProperties === false,
    rawHasForbiddenObjectUnion: /anyOf|oneOf|allOf/.test(JSON.stringify(tool.parameters)),
  };
});
const lifecycleStrictSchema = makeStrictJsonSchema(lifecycle.parameters);
const lifecycleConverted = convertResponsesTools([lifecycle], { strict: true, supportsStrictMode: true })[0];
const ordinaryInput = {
  agent: "scout",
  task: "Inspect only the startup contract.",
  summary: "Inspect startup contract",
  model: "test/model",
};
const manyInput = {
  tasks: [{
    agent: "reviewer",
    task: "Review only the startup contract.",
    summary: "Review startup contract",
    model: "test/model",
  }],
};
const binding = {
  expectedRevision: 1,
  requirementIds: ["AC-1"],
  assignment: "Inspect only the assigned startup contract.",
  constraints: ["Remain read-only."],
  completionConditions: ["Return one cited result."],
};
const boundInput = { ...ordinaryInput, goalBinding: binding };
const boundManyInput = { tasks: [{ ...manyInput.tasks[0], goalBinding: binding }] };
const strictInputs = [
  { tool: startupTools[0], input: { ...ordinaryInput, thinking: null, workspace: null } },
  { tool: startupTools[1], input: { tasks: [{ ...manyInput.tasks[0], thinking: null, workspace: null }] } },
  { tool: startupTools[2], input: { ...boundInput, thinking: null, workspace: null } },
  { tool: startupTools[3], input: { tasks: [{ ...boundManyInput.tasks[0], thinking: null, workspace: null }] } },
].map(({ tool, input }) => {
  const strictSchema = makeStrictJsonSchema(tool.parameters);
  const requiredNullInput = tool.name.includes("_many")
    ? { tasks: [{ ...input.tasks[0], model: null }] }
    : { ...input, model: null };
  return {
    name: tool.name,
    strictValid: Value.Check(strictSchema, input),
    normalizesToRaw: rawValid(tool, input),
    requiredNullRejected: !Value.Check(strictSchema, requiredNullInput),
  };
});
const unicodeSchemaInputs = (() => {
  const supplementary = "😀";
  const boundary = {
    ...boundInput,
    goalBinding: {
      ...binding,
      assignment: supplementary.repeat(1024),
      constraints: Array.from({ length: 8 }, () => supplementary.repeat(256)),
      completionConditions: Array.from({ length: 8 }, () => supplementary.repeat(256)),
    },
  };
  return {
    ascii201: rawValid(startupTools[2], {
      ...boundInput,
      goalBinding: { ...binding, completionConditions: ["a".repeat(201)] },
    }),
    chinese201: rawValid(startupTools[2], {
      ...boundInput,
      goalBinding: { ...binding, completionConditions: ["汉".repeat(201)] },
    }),
    supplementaryBoundary: rawValid(startupTools[2], boundary),
    supplementaryAssignmentOver: rawValid(startupTools[2], {
      ...boundary,
      goalBinding: { ...boundary.goalBinding, assignment: supplementary.repeat(1025) },
    }),
    supplementaryCompletionOver: rawValid(startupTools[2], {
      ...boundInput,
      goalBinding: { ...binding, completionConditions: [supplementary.repeat(257)] },
    }),
  };
})();
const strictLifecycleInput = Object.fromEntries(
  Object.keys(lifecycle.parameters.properties)
    .filter((key) => key !== "action")
    .map((key) => [key, null]),
);
strictLifecycleInput.action = "list";
const mixedFields = {
  action: "start",
  agent: "scout",
  task: "Inspect one boundary.",
  summary: "Inspect boundary",
  model: "test/model",
  tasks: [manyInput.tasks[0]],
};
const rejectedRawShapes = {
  legacyStart: rawValid(lifecycle, mixedFields),
  ordinaryWithBinding: rawValid(startupTools[0], boundInput),
  singleWithTasks: rawValid(startupTools[0], { ...ordinaryInput, tasks: manyInput.tasks }),
  manyWithSingleFields: rawValid(startupTools[1], { ...manyInput, agent: "scout" }),
  manyWithImplementer: rawValid(startupTools[1], {
    tasks: [{ ...manyInput.tasks[0], agent: "implementer" }],
  }),
  manyWithFeasibility: rawValid(startupTools[3], {
    tasks: [{ ...boundManyInput.tasks[0], agent: "feasibility" }],
  }),
  manyWithWritableWorkspace: rawValid(startupTools[1], {
    tasks: [{ ...manyInput.tasks[0], workspace: "project" }],
  }),
  boundMissingBinding: rawValid(startupTools[2], ordinaryInput),
  boundManyMissingBinding: rawValid(startupTools[3], manyInput),
};
const lifecycleFields = ["agent", "task", "summary", "model", "thinking", "workspace", "goalBinding", "tasks"]
  .filter((key) => Object.hasOwn(lifecycle.parameters.properties, key));
const callStartup = async (tool, id, input) => {
  const prepared = prepare(tool, input);
  if (!Value.Check(tool.parameters, prepared)) throw new Error("fixture input failed raw validation");
  return tool.execute(id, prepared, undefined, undefined, ctx);
};
const ctx = {
  cwd: root,
  hasUI: false,
  model: { provider: "test", id: "parent" },
  ui: { confirm: async () => false, notify() {} },
  sessionManager: manager,
};
const ordinaryWithoutGoal = await callStartup(startupTools[0], "ordinary-no-goal", ordinaryInput);
const beforeMissingGoal = { ...calls };
let missingGoal = "";
try {
  await callStartup(startupTools[2], "bound-missing-goal", boundInput);
} catch (error) {
  missingGoal = error instanceof Error ? error.message : String(error);
}
const afterMissingGoal = { ...calls };
const beforeInvalid = { ...calls };
await goalTools.set.execute("goal-set", {
  goalId: "goal-contract",
  objective: "Validate one frozen startup binding.",
  constraints: ["Keep runtime fixtures local."],
  requirements: [{ id: "AC-1", description: "Validate one bound startup result." }],
}, undefined, undefined, ctx);
let staleBound = "";
try {
  await callStartup(startupTools[2], "bound-stale", {
    ...boundInput,
    goalBinding: { ...binding, expectedRevision: 2 },
  });
} catch (error) {
  staleBound = error instanceof Error ? error.message : String(error);
}
const afterInvalid = { ...calls };
const bound = await callStartup(startupTools[2], "bound-valid", boundInput);
manager.appendMessage({
  role: "toolResult",
  toolCallId: "bound-valid",
  toolName: "subagent_start_bound",
  content: [{ type: "text", text: "started" }],
  isError: false,
  timestamp: 1,
  details: bound.details,
});
const boundJobId = bound.details.jobs[0].job.id;
await goalTools.record.execute("goal-record", {
  expectedRevision: 1,
  jobId: boundJobId,
  disposition: "accepted",
  evidence: { requirementIds: ["AC-1"], reference: "fixture:bound-start" },
}, undefined, undefined, ctx);
await goalTools.complete.execute("goal-complete", {
  expectedRevision: 1,
}, undefined, undefined, ctx);
const ordinaryCompletedGoal = await callStartup(startupTools[0], "ordinary-completed", ordinaryInput);
fs.writeFileSync(output, JSON.stringify({
  toolNames: [...tools.keys()].sort(),
  strictEvidence,
  strictInputs,
  lifecycle: {
    rawClosed: lifecycle.parameters.additionalProperties === false,
    actionRequired: lifecycle.parameters.required.includes("action"),
    actionHasStart: lifecycle.parameters.properties.action.enum.includes("start"),
    startupFields: lifecycleFields,
    strictValid: Value.Check(lifecycleStrictSchema, strictLifecycleInput),
    normalizesToRaw: rawValid(lifecycle, strictLifecycleInput),
    requiredNullRejected: !Value.Check(lifecycleStrictSchema, { ...strictLifecycleInput, action: null }),
    convertedStrict: lifecycleConverted.strict === true,
  },
  rejectedRawShapes,
  unicodeSchemaInputs,
  ordinaryWithoutGoal: ordinaryWithoutGoal.details.jobs.length,
  missingGoal,
  beforeMissingGoal,
  afterMissingGoal,
  staleBound,
  beforeInvalid,
  afterInvalid,
  boundGoalBinding: bound.details.jobs[0].job.goalBinding,
  ordinaryCompletedGoal: ordinaryCompletedGoal.details.jobs.length,
  calls,
}));
} catch (error) {
  fs.writeFileSync(output, JSON.stringify({
    driverError: error instanceof Error ? error.message + "\\n" + (error.stack ?? "") : String(error),
  }));
}
export default function() {}
`,
  );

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
  assert.deepEqual(
    result.strictEvidence.map((item) => item.name),
    [
      "subagent_start",
      "subagent_start_many",
      "subagent_start_bound",
      "subagent_start_many_bound",
      "subagent_followup",
      "subagent_followup_bound",
      "subagent_resume",
      "subagent_resume_bound",
    ],
  );
  for (const item of result.strictEvidence) {
    assert.equal(item.strictObjectRoot, true, item.name);
    assert.equal(item.convertedStrict, true, item.name);
    assert.equal(item.rawObjectRoot, true, item.name);
    assert.equal(item.rawClosed, true, item.name);
    assert.equal(item.rawHasForbiddenObjectUnion, false, item.name);
  }
  for (const item of result.strictInputs) {
    assert.equal(item.strictValid, true, item.name);
    assert.equal(item.normalizesToRaw, true, item.name);
    assert.equal(item.requiredNullRejected, true, item.name);
  }
  assert.deepEqual(result.lifecycle, {
    rawClosed: true,
    actionRequired: true,
    actionHasStart: false,
    startupFields: [],
    strictValid: true,
    normalizesToRaw: true,
    requiredNullRejected: true,
    convertedStrict: true,
  });
  assert.deepEqual(result.rejectedRawShapes, {
    legacyStart: false,
    ordinaryWithBinding: false,
    singleWithTasks: false,
    manyWithSingleFields: false,
    manyWithImplementer: false,
    manyWithFeasibility: false,
    manyWithWritableWorkspace: false,
    boundMissingBinding: false,
    boundManyMissingBinding: false,
  });
  assert.deepEqual(result.unicodeSchemaInputs, {
    ascii201: true,
    chinese201: true,
    supplementaryBoundary: true,
    supplementaryAssignmentOver: false,
    supplementaryCompletionOver: false,
  });
  assert.equal(result.ordinaryWithoutGoal, 1);
  assert.match(result.missingGoal, /requires an active branch goal/);
  assert.deepEqual(result.afterMissingGoal, result.beforeMissingGoal);
  assert.match(result.staleBound, /not expected revision 2/);
  assert.deepEqual(result.afterInvalid, result.beforeInvalid);
  assert.equal(result.boundGoalBinding.goalId, "goal-contract");
  assert.equal(result.boundGoalBinding.goalRevision, 1);
  assert.deepEqual(result.boundGoalBinding.requirementIds, ["AC-1"]);
  assert.equal(result.ordinaryCompletedGoal, 1);
  assert.equal(result.calls.workspace, 3);
  assert.equal(result.calls.start, 3);
});
