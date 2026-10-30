import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import test from "node:test";
import { testChildEnv } from "./child-env.mjs";

const EXTENSION_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const INDEX_PATH = path.join(EXTENSION_ROOT, "index.ts");
const RUNNER_PATH = path.join(EXTENSION_ROOT, "runner.ts");
const CHILD_GUARD_PATH = path.join(EXTENSION_ROOT, "child-guard.ts");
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
  const driver = path.join(root, "goal-api-driver.ts");
  const output = path.join(root, "goal-api-result.json");
  await fsp.writeFile(
    driver,
    source.replaceAll("__OUTPUT__", JSON.stringify(output)),
  );
  const result = spawnSync(
    "pi",
    ["--no-extensions", "--extension", driver, "--list-models"],
    {
      env: testChildEnv({
        TMPDIR: "/tmp",
        PI_CODING_AGENT_DIR: path.join(root, "agent"),
        PI_OFFLINE: "1",
      }),
      encoding: "utf8",
      timeout: 30_000,
    },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(
    fs.existsSync(output),
    true,
    result.stderr || result.stdout || "offline Pi driver did not write its result",
  );
  const parsed = JSON.parse(await fsp.readFile(output, "utf8"));
  if (parsed.driverError) throw new Error(parsed.driverError);
  return parsed;
}

test("registered fixed goal tools expose closed strict operation roots", { concurrency: 1 }, async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "pi-ma-fixed-goal-tools-"));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const result = await runDriver(
    root,
    `
import * as fs from "node:fs";
import * as path from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import multiAgent from ${JSON.stringify(INDEX_PATH)};
import childGuard from ${JSON.stringify(CHILD_GUARD_PATH)};
import { prepareAgentLaunch } from ${JSON.stringify(RUNNER_PATH)};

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
multiAgent(api);
const goalToolNames = [
  "agent_goal",
  "agent_goal_set",
  "agent_goal_revise",
  "agent_goal_record",
  "agent_goal_reaccept",
  "agent_goal_complete",
  "agent_goal_abandon",
];
const goalTools = Object.fromEntries(goalToolNames.map((name) => [name, tools.get(name)]));
if (Object.values(goalTools).some((tool) => !tool)) {
  throw new Error("expected all fixed goal tool registrations");
}
const { Value } = await import(${JSON.stringify(TYPEBOX_VALUE_PATH)});
const { makeStrictJsonSchema } = await import(${JSON.stringify(STRICT_SCHEMA_PATH)});
const { convertResponsesTools } = await import(${JSON.stringify(RESPONSES_TOOLS_PATH)});
const prepare = (tool, input) => tool.prepareArguments ? tool.prepareArguments(input) : input;
const rawValid = (tool, input) => Value.Check(tool.parameters, prepare(tool, input));
const registeredStrictEvidence = [...tools.values()].map((tool) => {
  const strictSchema = makeStrictJsonSchema(tool.parameters);
  const converted = convertResponsesTools([tool], { strict: true, supportsStrictMode: true })[0];
  return {
    name: tool.name,
    rawObjectRoot: tool.parameters.type === "object",
    rawHasForbiddenObjectUnion: /anyOf|oneOf|allOf/.test(JSON.stringify(tool.parameters)),
    strictObjectRoot: strictSchema.type === "object",
    convertedStrict: converted.strict === true,
  };
});
const definition = {
  objective: "Keep accepted evidence explicit.",
  constraints: ["Use deterministic fixtures."],
  requirements: [{ id: "R-1", description: "Keep one requirement." }],
};
const rawInputs = {
  agent_goal: {},
  agent_goal_set: { goalId: "fixed-goal", ...definition },
  agent_goal_revise: { expectedRevision: 1, ...definition },
  agent_goal_record: { expectedRevision: 1 },
  agent_goal_reaccept: {
    expectedRevision: 2,
    jobId: "old-job",
    evidence: { requirementIds: ["R-1"], reference: "artifact:old" },
  },
  agent_goal_complete: { expectedRevision: 1 },
  agent_goal_abandon: { expectedRevision: 1, reason: "Stop this goal." },
};
const strictInputs = {
  agent_goal: { finalAudit: null },
  agent_goal_set: { goalId: null, ...definition, planReference: null },
  agent_goal_revise: { expectedRevision: 1, ...definition, planReference: null },
  agent_goal_record: { expectedRevision: 1, jobId: null, disposition: null, evidence: null },
  agent_goal_reaccept: {
    expectedRevision: 2,
    jobId: "old-job",
    evidence: {
      id: null,
      requirementIds: ["R-1"],
      reference: "artifact:old",
      description: null,
    },
  },
  agent_goal_complete: { expectedRevision: 1 },
  agent_goal_abandon: { expectedRevision: 1, reason: "Stop this goal." },
};
const requiredNullInputs = {
  agent_goal_set: { ...strictInputs.agent_goal_set, objective: null },
  agent_goal_revise: { ...strictInputs.agent_goal_revise, expectedRevision: null },
  agent_goal_record: { ...strictInputs.agent_goal_record, expectedRevision: null },
  agent_goal_reaccept: { ...strictInputs.agent_goal_reaccept, expectedRevision: null },
  agent_goal_complete: { ...strictInputs.agent_goal_complete, expectedRevision: null },
  agent_goal_abandon: { ...strictInputs.agent_goal_abandon, expectedRevision: null },
};
const fields = Object.fromEntries(goalToolNames.map((name) => {
  const tool = goalTools[name];
  const strictSchema = makeStrictJsonSchema(tool.parameters);
  const converted = convertResponsesTools([tool], { strict: true, supportsStrictMode: true })[0];
  return [name, {
    rootType: tool.parameters.type,
    rawClosed: tool.parameters.additionalProperties === false,
    rawFields: Object.keys(tool.parameters.properties).sort(),
    rawRequired: (tool.parameters.required ?? []).sort(),
    rawHasForbiddenObjectUnion: /anyOf|oneOf|allOf/.test(JSON.stringify(tool.parameters)),
    strictRootType: strictSchema.type,
    strictRequired: (strictSchema.required ?? []).sort(),
    strictValid: Value.Check(strictSchema, strictInputs[name]),
    strictNormalizesToRaw: rawValid(tool, strictInputs[name]),
    convertedStrict: converted.strict === true,
  }];
}));
const query = goalTools.agent_goal;
const ctx = {
  cwd: root,
  hasUI: false,
  model: { provider: "test", id: "parent" },
  ui: { confirm: async () => false, notify() {} },
  sessionManager: manager,
};
const neededOnlyQuery = await query.execute("query-needed-only", prepare(query, {}), undefined, undefined, ctx);
const syntheticAllPayloadQuery = {
  finalAudit: false,
  operation: "get",
  request: { operation: "get" },
  set: rawInputs.agent_goal_set,
  revise: rawInputs.agent_goal_revise,
  record: rawInputs.agent_goal_record,
  reaccept: rawInputs.agent_goal_reaccept,
  complete: rawInputs.agent_goal_complete,
  abandon: rawInputs.agent_goal_abandon,
};
const operationFields = ["set", "get", "revise", "record", "reaccept", "complete", "abandon"];
const mutationOtherOperationsRejected = Object.fromEntries(goalToolNames
  .filter((name) => name !== "agent_goal")
  .map((name) => {
    const own = name.slice("agent_goal_".length);
    return [name, operationFields
      .filter((operation) => operation !== own)
      .every((operation) => !rawValid(goalTools[name], { ...rawInputs[name], [operation]: {} }))];
  }));
const strictRequiredNullRejected = Object.fromEntries(Object.entries(requiredNullInputs)
  .map(([name, input]) => [name, !Value.Check(makeStrictJsonSchema(goalTools[name].parameters), input)]));
process.env.PI_MULTI_AGENT_ROLE = "scout";
process.env.PI_MULTI_AGENT_MODE = "research";
process.env.PI_MULTI_AGENT_WRITABLE_ROOT = "";
let childHandler;
childGuard({ on(name, handler) { if (name === "tool_call") childHandler = handler; } });
const childGoalBlocks = Object.fromEntries(await Promise.all(goalToolNames.map(async (name) => [
  name,
  await childHandler({ toolName: name, input: {} }, { cwd: root }),
])));
const launch = await prepareAgentLaunch({
  jobId: "fixed-goal-child",
  jobDir: path.join(root, "child"),
  sessionDir: path.join(root, "child", "sessions"),
  config: { name: "scout", description: "test", systemPrompt: "test", filePath: "test" },
  task: { agent: "scout", task: "inspect", summary: "Inspect", model: "test/model", workspace: "research" },
  model: "test/model",
  workspace: { mode: "research", cwd: root, sourceRoot: root },
  guardPath: ${JSON.stringify(CHILD_GUARD_PATH)},
});
fs.writeFileSync(output, JSON.stringify({
  toolNames: [...tools.keys()].sort(),
  registeredStrictEvidence,
  fields,
  rawInputsValid: Object.fromEntries(goalToolNames.map((name) => [name, rawValid(goalTools[name], rawInputs[name])])),
  queryNeededOnlyText: neededOnlyQuery.content.find((item) => item.type === "text")?.text ?? "",
  queryRejectsEvidence: rawValid(query, { evidence: { requirementIds: ["R-1"], reference: "artifact:irrelevant" } }),
  queryRejectsRevision: rawValid(query, { expectedRevision: 1 }),
  syntheticAllPayloadQueryValid: rawValid(query, syntheticAllPayloadQuery),
  syntheticAllPayloadFieldsSurvivePreparation: Object.keys(prepare(query, syntheticAllPayloadQuery)).sort(),
  revalidationInputRejected: Object.fromEntries(goalToolNames.map((name) => [
    name,
    !rawValid(goalTools[name], { ...rawInputs[name], revalidateFromRevision: 1 }),
  ])),
  revalidationFieldSurvivesPreparation: Object.fromEntries(goalToolNames.map((name) => [
    name,
    Object.hasOwn(prepare(goalTools[name], { ...rawInputs[name], revalidateFromRevision: 1 }), "revalidateFromRevision"),
  ])),
  mutationOtherOperationsRejected,
  strictRequiredNullRejected,
  childGoalBlocks,
  childExcluded: launch.args[launch.args.indexOf("--exclude-tools") + 1],
}));
} catch (error) {
  fs.writeFileSync(output, JSON.stringify({
    driverError: error instanceof Error ? error.message + "\\n" + (error.stack ?? "") : String(error),
  }));
}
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
  assert.deepEqual(result.registeredStrictEvidence.map((item) => item.name).sort(), result.toolNames);
  for (const item of result.registeredStrictEvidence) {
    assert.equal(item.rawObjectRoot, true, item.name);
    assert.equal(item.rawHasForbiddenObjectUnion, false, item.name);
    assert.equal(item.strictObjectRoot, true, item.name);
    assert.equal(item.convertedStrict, true, item.name);
  }
  assert.deepEqual(Object.fromEntries(Object.entries(result.fields).map(([name, item]) => [name, item.rawFields])), {
    agent_goal: ["finalAudit"],
    agent_goal_set: ["constraints", "goalId", "objective", "planReference", "requirements"],
    agent_goal_revise: ["constraints", "expectedRevision", "objective", "planReference", "requirements"],
    agent_goal_record: ["disposition", "evidence", "expectedRevision", "jobId"],
    agent_goal_reaccept: ["evidence", "expectedRevision", "jobId"],
    agent_goal_complete: ["expectedRevision"],
    agent_goal_abandon: ["expectedRevision", "reason"],
  });
  for (const [name, item] of Object.entries(result.fields)) {
    assert.equal(item.rootType, "object", name);
    assert.equal(item.rawClosed, true, name);
    assert.equal(item.rawHasForbiddenObjectUnion, false, name);
    assert.equal(item.strictRootType, "object", name);
    assert.equal(item.strictValid, true, name);
    assert.equal(item.strictNormalizesToRaw, true, name);
    assert.equal(item.convertedStrict, true, name);
  }
  assert.deepEqual(result.fields.agent_goal.strictRequired, ["finalAudit"]);
  assert.deepEqual(result.rawInputsValid, Object.fromEntries(Object.keys(result.rawInputsValid).map((name) => [name, true])));
  assert.match(result.queryNeededOnlyText, /No goal exists/);
  assert.equal(result.queryRejectsEvidence, false);
  assert.equal(result.queryRejectsRevision, false);
  assert.equal(result.syntheticAllPayloadQueryValid, false);
  assert.deepEqual(result.syntheticAllPayloadFieldsSurvivePreparation, [
    "abandon",
    "complete",
    "finalAudit",
    "operation",
    "reaccept",
    "record",
    "request",
    "revise",
    "set",
  ]);
  assert.deepEqual(result.revalidationInputRejected, {
    agent_goal: true,
    agent_goal_set: true,
    agent_goal_revise: true,
    agent_goal_record: true,
    agent_goal_reaccept: true,
    agent_goal_complete: true,
    agent_goal_abandon: true,
  });
  assert.deepEqual(result.revalidationFieldSurvivesPreparation, {
    agent_goal: true,
    agent_goal_set: true,
    agent_goal_revise: true,
    agent_goal_record: true,
    agent_goal_reaccept: true,
    agent_goal_complete: true,
    agent_goal_abandon: true,
  });
  assert.deepEqual(result.mutationOtherOperationsRejected, {
    agent_goal_set: true,
    agent_goal_revise: true,
    agent_goal_record: true,
    agent_goal_reaccept: true,
    agent_goal_complete: true,
    agent_goal_abandon: true,
  });
  assert.deepEqual(result.strictRequiredNullRejected, {
    agent_goal_set: true,
    agent_goal_revise: true,
    agent_goal_record: true,
    agent_goal_reaccept: true,
    agent_goal_complete: true,
    agent_goal_abandon: true,
  });
  for (const [name, blocked] of Object.entries(result.childGoalBlocks)) {
    assert.equal(blocked.block, true, name);
  }
  assert.equal(
    result.childExcluded,
    "subagent,agent_goal,agent_goal_set,agent_goal_revise,agent_goal_record,agent_goal_reaccept,agent_goal_complete,agent_goal_abandon,subagent_start,subagent_start_many,subagent_start_bound,subagent_start_many_bound,subagent_followup,subagent_followup_bound,subagent_resume,subagent_resume_bound,subagent_send,subagent_interrupt,agent_task_authorize,agent_plan_authorize,agent_authorization",
  );
});

test("agent_goal separates strict-compatible goal requests from lifecycle management", { concurrency: 1 }, async (t) => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "pi-ma-goal-api-"));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const result = await runDriver(
    root,
    `
import * as fs from "node:fs";
import * as path from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import multiAgent from ${JSON.stringify(INDEX_PATH)};
import childGuard from ${JSON.stringify(CHILD_GUARD_PATH)};
import { prepareAgentLaunch } from ${JSON.stringify(RUNNER_PATH)};

const root = ${JSON.stringify(root)};
const output = __OUTPUT__;
try {
const manager = SessionManager.inMemory(root);
const handlers = new Map();
const tools = new Map();
const api = {
  on(name, handler) {
    const values = handlers.get(name) ?? [];
    values.push(handler);
    handlers.set(name, values);
  },
  registerTool(tool) { tools.set(tool.name, tool); },
  registerCommand() {},
  appendEntry(customType, data) { manager.appendCustomEntry(customType, data); },
};
multiAgent(api);
const lifecycle = tools.get("subagent");
const goalOperations = ["set", "get", "revise", "record", "reaccept", "complete", "abandon"];
const goalToolName = (operation) => operation === "get" ? "agent_goal" : "agent_goal_" + operation;
const goalTools = Object.fromEntries(goalOperations.map((operation) => [
  operation,
  tools.get(goalToolName(operation)),
]));
const goal = goalTools.get;
if (!lifecycle || Object.values(goalTools).some((tool) => !tool)) {
  throw new Error("expected lifecycle and all fixed goal registrations");
}
const ctx = {
  cwd: root,
  hasUI: false,
  model: { provider: "test", id: "parent" },
  ui: { confirm: async () => false, notify() {} },
  sessionManager: manager,
};
const text = (value) => value.content.find((item) => item.type === "text")?.text ?? "";
const prepare = (tool, input) => tool.prepareArguments ? tool.prepareArguments(input) : input;
const { Value } = await import(${JSON.stringify(TYPEBOX_VALUE_PATH)});
const { makeStrictJsonSchema } = await import(${JSON.stringify(STRICT_SCHEMA_PATH)});
const { convertResponsesTools } = await import(${JSON.stringify(RESPONSES_TOOLS_PATH)});
const strictGoalSchema = makeStrictJsonSchema(goal.parameters);
const strictGoalValidator = { Check: (value) => Value.Check(strictGoalSchema, value) };
const strictRecordSchema = makeStrictJsonSchema(goalTools.record.parameters);
const rawLifecycleValidator = { Check: (value) => Value.Check(lifecycle.parameters, value) };
const strictLifecycleSchema = makeStrictJsonSchema(lifecycle.parameters);
const strictLifecycleValidator = { Check: (value) => Value.Check(strictLifecycleSchema, value) };
const validateToolArguments = (tool, input) => {
  const prepared = prepare(tool, input);
  return {
    prepared,
    valid: Value.Check(tool.parameters, prepared),
  };
};
const checkedGoal = (operation, input) => {
  const tool = goalTools[operation];
  const prepared = prepare(tool, input ?? {});
  if (!Value.Check(tool.parameters, prepared)) {
    throw new Error("normalized " + operation + " request did not satisfy the raw public schema");
  }
  return { tool, prepared };
};
const callGoal = (id, request) => {
  const { tool, prepared } = checkedGoal(request.operation, request.payload);
  return tool.execute(id, prepared, undefined, undefined, ctx);
};
const goalRequest = (operation, payload = {}) => ({ operation, payload: payload ?? {} });
const strictGoalRequest = (operation, payload) => goalRequest(operation, payload);
const definition = {
  objective: "Keep accepted evidence explicit.",
  constraints: ["Use deterministic fixtures."],
  requirements: [
    { id: "R-1", description: "Accept one delegated result." },
    { id: "R-2", description: "Accept one direct result." },
  ],
};
const binding = (revision, requirementIds = ["R-1"]) => ({
  version: 1,
  goalId: "goal-api",
  goalRevision: revision,
  requirementIds,
  assignment: "Inspect only the assigned result.",
  constraints: ["Keep the assignment frozen."],
  completionConditions: ["Return one cited result."],
});
const writeJob = (id, state, goalBinding) => {
  const jobDir = path.join(root, "agent", "subagent-sessions", id);
  const sessionDir = path.join(jobDir, "sessions");
  const now = "2026-01-01T00:00:00.000Z";
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.writeFileSync(path.join(jobDir, "job.json"), JSON.stringify({
    version: 1,
    id,
    agent: "reviewer",
    task: "Inspect one result",
    summary: "Inspect result",
    mode: "research",
    model: "test/model",
    state,
    cwd: root,
    sourceRoot: root,
    jobDir,
    sessionDir,
    createdAt: now,
    updatedAt: now,
    ...(state === "completed" ? { endedAt: now } : {}),
    goalBinding,
  }));
  fs.writeFileSync(path.join(jobDir, "live.json"), JSON.stringify({
    jobId: id,
    state,
    updatedAt: now,
    lastEventAt: now,
    activitySeq: 0,
    activity: state,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
  }));
};
const retainStart = (id, state) => manager.appendMessage({
  role: "toolResult",
  toolCallId: "start-" + id,
  toolName: "subagent",
  content: [{ type: "text", text: "started" }],
  isError: false,
  timestamp: 1,
  details: { action: "start", jobs: [{ job: { id, agent: "reviewer", state } }] },
});
const messageOf = async (run) => {
  try {
    await run();
    return "";
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
};

const rawGet = goalRequest("get");
const strictGet = strictGoalRequest("get", { finalAudit: null });
const strictLifecycle = Object.fromEntries(
  Object.keys(lifecycle.parameters.properties).map((key) => [key, null]),
);
strictLifecycle.action = "list";
const noGoal = await callGoal("get-raw", rawGet);
const normalizedStrictGet = checkedGoal("get", strictGet.payload).prepared;
const normalizedStrictLifecycle = prepare(lifecycle, strictLifecycle);
const validateLifecycleRootInput = (field, input) => {
  const validation = validateToolArguments(lifecycle, input);
  return {
    rawValid: validation.valid,
    survivesPreparation: Object.hasOwn(validation.prepared, field),
  };
};
const lifecycleRootRejections = {
  goalOperation: validateLifecycleRootInput("goalOperation", {
    action: "list",
    goalOperation: "get",
  }),
  goalEvidence: validateLifecycleRootInput("goalEvidence", {
    action: "list",
    goalEvidence: { requirementIds: ["R-1"], reference: "artifact:legacy" },
  }),
  revalidateFromRevision: validateLifecycleRootInput("revalidateFromRevision", {
    action: "list",
    revalidateFromRevision: 1,
  }),
  unexpectedLifecycleField: validateLifecycleRootInput("unexpectedLifecycleField", {
    action: "list",
    unexpectedLifecycleField: true,
  }),
};
const strictSet = strictGoalRequest("set", {
  goalId: "goal-api",
  ...definition,
  planReference: null,
});
const set = await callGoal("set-strict", strictSet);
const strictGetAfterSet = await callGoal("get-strict", strictGet);

const oldId = "goal-old-0000-0000-0000-000000000000";
const currentId = "goal-current-0000-0000-0000-000000000000";
const futureId = "goal-future-0000-0000-0000-000000000000";
const activeId = "goal-active-0000-0000-0000-000000000000";
const foreignId = "goal-foreign-0000-0000-0000-000000000000";
writeJob(oldId, "completed", binding(1));
writeJob(currentId, "completed", binding(2));
writeJob(futureId, "completed", binding(3));
writeJob(activeId, "running", binding(1));
writeJob(foreignId, "completed", binding(1));
retainStart(oldId, "completed");
retainStart(currentId, "completed");
retainStart(futureId, "completed");
retainStart(activeId, "running");
manager.appendMessage({
  role: "toolResult",
  toolCallId: "foreign-goal-observation",
  toolName: "agent_goal",
  content: [{ type: "text", text: "observed" }],
  isError: false,
  timestamp: 2,
  details: { operation: "get", audit: { observations: [{ job: { id: foreignId } }] } },
});
const revised = await callGoal("revise", goalRequest("revise", { expectedRevision: 1, ...definition }));

const oldRecordError = await messageOf(() => callGoal("old-record", goalRequest("record", {
  expectedRevision: 2,
  jobId: oldId,
  evidence: { requirementIds: ["R-1"], reference: "artifact:old" },
})));
const oldDispositionError = await messageOf(() => callGoal("old-disposition", goalRequest("record", {
  expectedRevision: 2,
  jobId: oldId,
  disposition: "accepted",
})));
const staleRevisionError = await messageOf(() => callGoal("stale-record", goalRequest("record", {
  expectedRevision: 1,
  evidence: { requirementIds: ["R-2"], reference: "artifact:stale" },
})));
const currentReacceptError = await messageOf(() => callGoal("current-reaccept", goalRequest("reaccept", {
  expectedRevision: 2,
  jobId: currentId,
  evidence: { requirementIds: ["R-1"], reference: "artifact:current" },
})));
const futureReacceptError = await messageOf(() => callGoal("future-reaccept", goalRequest("reaccept", {
  expectedRevision: 2,
  jobId: futureId,
  evidence: { requirementIds: ["R-1"], reference: "artifact:future" },
})));
const activeReacceptError = await messageOf(() => callGoal("active-reaccept", goalRequest("reaccept", {
  expectedRevision: 2,
  jobId: activeId,
  evidence: { requirementIds: ["R-1"], reference: "artifact:active" },
})));
const foreignReacceptError = await messageOf(() => callGoal("foreign-reaccept", goalRequest("reaccept", {
  expectedRevision: 2,
  jobId: foreignId,
  evidence: { requirementIds: ["R-1"], reference: "artifact:foreign" },
})));
const scopeReacceptError = await messageOf(() => callGoal("scope-reaccept", goalRequest("reaccept", {
  expectedRevision: 2,
  jobId: oldId,
  evidence: { requirementIds: ["R-2"], reference: "artifact:scope" },
})));
const directRecord = await callGoal("direct-record", strictGoalRequest("record", {
  expectedRevision: 2,
  jobId: null,
  disposition: null,
  evidence: {
    id: null,
    requirementIds: ["R-2"],
    reference: "artifact:direct",
    description: null,
  },
}));
const reaccepted = await callGoal("old-reaccept", strictGoalRequest("reaccept", {
  expectedRevision: 2,
  jobId: oldId,
  evidence: {
    id: null,
    requirementIds: ["R-1"],
    reference: "artifact:reaccepted",
    description: null,
  },
}));
const strictRequiredNull = strictGoalRequest("record", {
  expectedRevision: null,
  jobId: null,
  disposition: null,
  evidence: null,
});

process.env.PI_MULTI_AGENT_ROLE = "scout";
process.env.PI_MULTI_AGENT_MODE = "research";
process.env.PI_MULTI_AGENT_WRITABLE_ROOT = "";
let childHandler;
childGuard({ on(name, handler) { if (name === "tool_call") childHandler = handler; } });
const childGoal = await childHandler({ toolName: "agent_goal", input: rawGet }, { cwd: root });
const childLifecycle = await childHandler({ toolName: "subagent", input: { action: "list" } }, { cwd: root });
const childStartupTools = Object.fromEntries(await Promise.all([
  "subagent_start",
  "subagent_start_many",
  "subagent_start_bound",
  "subagent_start_many_bound",
  "subagent_followup",
  "subagent_followup_bound",
  "subagent_resume",
  "subagent_resume_bound",
].map(async (name) => [
  name,
  await childHandler({ toolName: name, input: {} }, { cwd: root }),
])));
const launch = await prepareAgentLaunch({
  jobId: "goal-api-child",
  jobDir: path.join(root, "child"),
  sessionDir: path.join(root, "child", "sessions"),
  config: { name: "scout", description: "test", systemPrompt: "test", filePath: "test" },
  task: { agent: "scout", task: "inspect", summary: "Inspect", model: "test/model", workspace: "research" },
  model: "test/model",
  workspace: { mode: "research", cwd: root, sourceRoot: root },
  guardPath: ${JSON.stringify(CHILD_GUARD_PATH)},
});
const strictConverted = convertResponsesTools([goal], { strict: true, supportsStrictMode: true })[0];
const rawConverted = convertResponsesTools([goal], { strict: false, supportsStrictMode: true })[0];
fs.writeFileSync(output, JSON.stringify({
  toolNames: [...tools.keys()].sort(),
  lifecycleSchema: lifecycle.parameters,
  goalSchema: goal.parameters,
  strictGoalSchema,
  strictConverted,
  rawConverted,
  rawGetValid: Value.Check(goal.parameters, checkedGoal(rawGet.operation, rawGet.payload).prepared),
  strictGetValid: strictGoalValidator.Check(strictGet.payload),
  strictGetNormalizesToRaw: Value.Check(goal.parameters, normalizedStrictGet),
  strictLifecycleValid: strictLifecycleValidator.Check(strictLifecycle),
  strictLifecycleNormalizesToRaw: rawLifecycleValidator.Check(normalizedStrictLifecycle),
  lifecycleRootRejections,
  noGoalText: text(noGoal),
  setStatus: set.details.state.status,
  strictGetStatus: strictGetAfterSet.details.state.status,
  revisedRevision: revised.details.state.revision,
  oldRecordError,
  oldDispositionError,
  staleRevisionError,
  currentReacceptError,
  futureReacceptError,
  activeReacceptError,
  foreignReacceptError,
  scopeReacceptError,
  directRecordStatus: directRecord.details.state.requirements.find((item) => item.id === "R-2")?.status,
  reacceptedEvidence: reaccepted.details.state.evidence.at(-1),
  strictRequiredNullValid: Value.Check(strictRecordSchema, strictRequiredNull.payload),
  childGoal,
  childLifecycle,
  childStartupTools,
  childTools: launch.args[launch.args.indexOf("--tools") + 1].split(","),
  childExcluded: launch.args[launch.args.indexOf("--exclude-tools") + 1],
}));
} catch (error) {
  fs.writeFileSync(output, JSON.stringify({
    driverError: error instanceof Error ? error.message + "\\n" + (error.stack ?? "") : String(error),
  }));
}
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
  assert.equal(result.lifecycleSchema.required.includes("action"), true);
  assert.equal(result.lifecycleSchema.properties.action.enum.includes("start"), false);
  for (const field of ["agent", "task", "summary", "model", "thinking", "workspace", "goalBinding", "tasks"]) {
    assert.equal(Object.hasOwn(result.lifecycleSchema.properties, field), false, field);
  }
  assert.equal(Object.hasOwn(result.lifecycleSchema.properties, "goalOperation"), false);
  assert.equal(Object.hasOwn(result.lifecycleSchema.properties, "goalEvidence"), false);
  assert.equal(JSON.stringify(result.lifecycleSchema).includes("revalidateFromRevision"), false);
  assert.equal(JSON.stringify(result.goalSchema).includes("revalidateFromRevision"), false);
  assert.equal(result.goalSchema.type, "object");
  assert.deepEqual(Object.keys(result.goalSchema.properties).sort(), ["finalAudit"]);
  assert.deepEqual(result.goalSchema.required ?? [], []);
  assert.equal(result.goalSchema.anyOf, undefined);
  assert.equal(Object.hasOwn(result.goalSchema.properties, "request"), false);
  assert.equal(result.strictGoalSchema.type, "object");
  assert.equal(result.strictGoalSchema.required.includes("finalAudit"), true);
  assert.equal(result.strictGoalSchema.anyOf, undefined);
  assert.equal(result.strictConverted.strict, true);
  assert.equal(result.rawConverted.strict, false);
  assert.equal(result.rawGetValid, true);
  assert.equal(result.strictGetValid, true);
  assert.equal(result.strictGetNormalizesToRaw, true);
  assert.equal(result.strictLifecycleValid, true);
  assert.equal(result.strictLifecycleNormalizesToRaw, true);
  assert.deepEqual(result.lifecycleRootRejections, {
    goalOperation: { rawValid: false, survivesPreparation: true },
    goalEvidence: { rawValid: false, survivesPreparation: true },
    revalidateFromRevision: { rawValid: false, survivesPreparation: true },
    unexpectedLifecycleField: { rawValid: false, survivesPreparation: true },
  });
  assert.match(result.noGoalText, /No goal exists/);
  assert.equal(result.setStatus, "active");
  assert.equal(result.strictGetStatus, "active");
  assert.equal(result.revisedRevision, 2);
  assert.match(result.oldRecordError, /reaccept/);
  assert.match(result.oldDispositionError, /reaccept/);
  assert.match(result.staleRevisionError, /not expected revision 1/);
  assert.match(result.currentReacceptError, /older dispatched goal revision/);
  assert.match(result.futureReacceptError, /older dispatched goal revision/);
  assert.match(result.activeReacceptError, /terminal/);
  assert.match(result.foreignReacceptError, /not owned by this branch/);
  assert.match(result.scopeReacceptError, /was not assigned/);
  assert.equal(result.directRecordStatus, "satisfied");
  assert.equal(result.reacceptedEvidence.acceptedRevision, 2);
  assert.equal(result.reacceptedEvidence.dispatchedRevision, 1);
  assert.equal(result.reacceptedEvidence.revalidatedFromRevision, 1);
  assert.equal(result.strictRequiredNullValid, false);
  for (const blocked of Object.values(result.childStartupTools)) {
    assert.equal(blocked.block, true);
  }
  assert.equal(result.childTools.includes("subagent"), false);
  assert.equal(result.childTools.includes("agent_goal"), false);
  assert.equal(
    result.childExcluded,
    "subagent,agent_goal,agent_goal_set,agent_goal_revise,agent_goal_record,agent_goal_reaccept,agent_goal_complete,agent_goal_abandon,subagent_start,subagent_start_many,subagent_start_bound,subagent_start_many_bound,subagent_followup,subagent_followup_bound,subagent_resume,subagent_resume_bound,subagent_send,subagent_interrupt,agent_task_authorize,agent_plan_authorize,agent_authorization",
  );
});
