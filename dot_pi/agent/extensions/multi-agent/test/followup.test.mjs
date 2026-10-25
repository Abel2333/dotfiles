import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import test from "node:test";
import { testChildEnv } from "./child-env.mjs";

const extension = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const typeboxValue = createRequire(import.meta.url).resolve("typebox/value");
const harness = `
const source = fixture("source");
const manager = SessionManager.inMemory(root);
const tools = new Map();
const handlers = new Map();
let launches = 0;
let launchHook;
let savedOptions;
const ctx = {
  cwd: root, hasUI: false, sessionManager: manager,
  modelRegistry: { find(provider, id) { return { provider, id, reasoning: false }; } },
};
function retain(name, snapshot, isError = false) {
  manager.appendMessage({ role: "toolResult", toolCallId: "call-" + snapshot.job.id, toolName: name,
    content: [], isError, timestamp: 1, details: { action: "start", jobs: [snapshot] } });
}
retain("subagent_start", source);
createMultiAgent({
  on(name, handler) { handlers.set(name, handler); },
  registerTool(tool) { tools.set(tool.name, tool); }, registerCommand() {},
  appendEntry(type, data) { manager.appendCustomEntry(type, data); },
}, {
  findAgent(agent) { return { name: agent, description: "fixture", systemPrompt: "Read only.", filePath: "fixture" }; },
  async startJob(options) {
    savedOptions = options;
    if (launchHook) await launchHook(options);
    await options.beforeDispatch();
    launches++;
    const next = fixture(options.id, options.followup.provenance);
    next.job.task = options.task.task;
    next.job.summary = options.task.summary;
    next.job.goalBinding = options.task.goalBinding;
    next.job.model = options.model;
    next.job.state = "completed";
    fs.writeFileSync(path.join(next.job.jobDir, "job.json"), JSON.stringify(next.job));
    return next;
  },
});
const input = { jobId: "source", task: "NEW TASK", summary: "New task" };
const binding = { expectedRevision: 1, requirementIds: ["AC-1"], assignment: "New assignment", constraints: ["Read only"], completionConditions: ["Return evidence"] };
const call = (name, value = input) => tools.get(name).execute("call", value, undefined, undefined, ctx);
const sourceFiles = ["job.json", "live.json", "activity.jsonl", "sessions/session.jsonl"];
const sourceBytes = () => sourceFiles.map(name => fs.readFileSync(path.join(source.job.jobDir, name)).toString("base64"));
const before = sourceBytes();
`;

async function driver(t, body, timeout = 30000) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-followup-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const output = path.join(root, "result.json");
  const script = path.join(root, "driver.ts");
  await fs.writeFile(script, `import * as fs from "node:fs";
import * as path from "node:path";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { Value } from ${JSON.stringify(typeboxValue)};
import { createHash } from "node:crypto";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createMultiAgent } from ${JSON.stringify(path.join(extension, "index.ts"))};
import childGuard from ${JSON.stringify(path.join(extension, "child-guard.ts"))};
import { prepareAgentLaunch } from ${JSON.stringify(path.join(extension, "runner.ts"))};
import { getJobResult, listJobSnapshots, startJob } from ${JSON.stringify(path.join(extension, "jobs.ts"))};
import { collectSubagentMetrics } from ${JSON.stringify(path.join(extension, "metrics.mjs"))};
import { initializeControl } from ${JSON.stringify(path.join(extension, "control.mjs"))};
import { initializeMailbox } from ${JSON.stringify(path.join(extension, "mailbox.mjs"))};
import { procStartToken } from ${JSON.stringify(path.join(extension, "lease.mjs"))};
const root = ${JSON.stringify(root)};
const now = "2026-01-01T00:00:00.000Z";
const usage = { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 120, cost: { total: 1 } };
const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 };
function fixture(id, continuation) {
  const jobDir = path.join(root, "agent", "subagent-sessions", id);
  const sessionDir = path.join(jobDir, "sessions");
  fs.mkdirSync(sessionDir, { recursive: true });
  const sessionPath = path.join(sessionDir, "session.jsonl");
  const entries = [
    { type: "session", version: 3, id, timestamp: now, cwd: root },
    { type: "model_change", id: "model", parentId: null, timestamp: now, provider: "fixture", modelId: "exact" },
    { type: "thinking_level_change", id: "thinking", parentId: "model", timestamp: now, thinkingLevel: "off" },
    { type: "message", id: "question", parentId: "thinking", timestamp: now, message: { role: "user", content: "Task: OLD TASK", timestamp: 1 } },
    { type: "message", id: "answer", parentId: "question", timestamp: now, message: { role: "assistant", content: [{ type: "text", text: "OLD ANSWER" }], provider: "fixture", model: "exact", api: "openai-completions", thinkingLevel: "off", stopReason: "stop", usage, timestamp: 2 } },
  ];
  fs.writeFileSync(sessionPath, entries.map(e => JSON.stringify(e)).join("\\n") + "\\n");
  const job = { version: 1, id, agent: "scout", task: "OLD TASK", summary: "Old task", mode: "research", model: "fixture/exact", thinking: "off", state: continuation ? "failed" : "completed", cwd: root, sourceRoot: root, jobDir, sessionDir, sessionPath, createdAt: now, updatedAt: now, endedAt: now, continuation };
  const live = { jobId: id, state: job.state, updatedAt: now, lastEventAt: now, activitySeq: 0, activity: job.state, usage: zero };
  fs.writeFileSync(path.join(jobDir, "job.json"), JSON.stringify(job));
  fs.writeFileSync(path.join(jobDir, "live.json"), JSON.stringify(live));
  fs.writeFileSync(path.join(jobDir, "activity.jsonl"), "");
  return { job, live, entries, elapsedMs: 0, supervisorIdentity: "dead", childIdentity: "dead" };
}
export default async function() {
  try { ${body}\n fs.writeFileSync(${JSON.stringify(output)}, JSON.stringify({ ok: true })); }
  catch (e) { fs.writeFileSync(${JSON.stringify(output)}, JSON.stringify({ error: String(e.stack || e) })); }
}`);
  const result = spawnSync("pi", ["--no-extensions", "--extension", script, "--list-models"], {
    env: testChildEnv({ PI_CODING_AGENT_DIR: path.join(root, "agent"), PI_OFFLINE: "1" }),
    encoding: "utf8", timeout, killSignal: "SIGKILL",
  });
  assert.equal(result.error, undefined, String(result.error));
  assert.equal(result.status, 0, result.stderr);
  let evidence;
  try { evidence = JSON.parse(await fs.readFile(output, "utf8")); }
  catch { throw new Error(result.stderr || result.stdout); }
  assert.equal(evidence.error, undefined, evidence.error);
}

test("follow-up failure never exposes inherited answer or fallback usage; legacy results remain readable", async t => {
  await driver(t, `
    const legacy = fixture("legacy");
    assert.equal((await getJobResult("legacy")).finalOutput, "OLD ANSWER");
    const inherited = legacy.entries.slice(1);
    const continuation = { version: 1, sourceJobId: "legacy", sourceSessionId: "legacy", inheritedEntries: inherited.length, inheritedLeafId: "answer", historySha256: createHash("sha256").update(inherited.map(e => JSON.stringify(e) + "\\n").join("")).digest("hex") };
    const next = fixture("followup", continuation);
    assert.equal((await getJobResult("followup")).finalOutput || "", "");
    fs.unlinkSync(path.join(next.job.jobDir, "live.json"));
    const metrics = await collectSubagentMetrics({ jobId: "followup" }, { storeRoot: path.join(root, "agent", "subagent-sessions"), now: Date.parse(now) });
    assert.equal(metrics.jobs[0].usage.coverage.assistantMessagesObserved, 0);
    assert.equal(metrics.jobs[0].usage.values.input ?? 0, 0);
    const answer = { type: "message", id: "new-answer", parentId: "answer", timestamp: now,
      message: { ...legacy.entries.at(-1).message, content: [{ type: "text", text: "NEW ANSWER" }], usage: { ...usage, input: 7 } } };
    fs.appendFileSync(next.job.sessionPath, JSON.stringify(answer) + "\\n");
    assert.equal((await getJobResult("followup")).finalOutput, "NEW ANSWER");
    const afterMetrics = await collectSubagentMetrics({ jobId: "followup" }, { storeRoot: path.join(root, "agent", "subagent-sessions"), now: Date.parse(now) });
    assert.equal(afterMetrics.jobs[0].usage.values.input, 7);
    assert.equal(afterMetrics.jobs[0].usage.coverage.assistantMessagesObserved, 1);
    assert.equal(JSON.stringify(afterMetrics).includes("OLD ANSWER"), false);
    assert.equal(afterMetrics.jobs[0].continuation.sourceJobId, "legacy");
    const listed = await listJobSnapshots({ history: true });
    assert.equal(listed.find(s => s.job.id === "followup").live.usage.turns, 0);
  `);
});

test("registered follow-up tools enforce closed schemas, source ownership and fresh bindings without changing accepted evidence", async t => {
  await driver(t, harness + `
    const ordinary = tools.get("subagent_followup");
    const bound = tools.get("subagent_followup_bound");
    assert.equal(ordinary.parameters.additionalProperties, false);
    assert.equal(bound.parameters.additionalProperties, false);
    assert(Value.Check(ordinary.parameters, input));
    assert(Value.Check(bound.parameters, { ...input, goalBinding: binding }));
    for (const extra of [{ model: "other" }, { thinking: "high" }, { cwd: root }, { workspace: "project" }, { agent: "implementer" }, { sessionPath: source.job.sessionPath }, { goalBinding: binding }, { tasks: [input] }]) {
      assert.equal(Value.Check(ordinary.parameters, { ...input, ...extra }), false);
      await assert.rejects(() => call("subagent_followup", { ...input, ...extra }));
    }
    assert.equal(Value.Check(bound.parameters, input), false);
    await assert.rejects(() => call("subagent_followup_bound", { ...input, goalBinding: binding }), /active branch goal/);
    await assert.rejects(() => call("subagent_followup", { ...input, jobId: "foreign" }), /owned/);
    const next = await call("subagent_followup");
    assert.equal(savedOptions.model, "fixture/exact");
    assert.equal(savedOptions.task.thinking, "off");
    assert.equal(savedOptions.task.goalBinding, undefined);
    assert.equal(savedOptions.workspace.cwd, source.job.cwd);
    assert.notEqual(next.details.jobs[0].job.id, source.job.id);
    assert.deepEqual(sourceBytes(), before);
    await call("agent_goal_set", { goalId: "followup-goal", objective: "Inspect", constraints: [], requirements: [{ id: "AC-1", description: "Inspect" }] });
    const firstBound = await call("subagent_followup_bound", { ...input, goalBinding: binding });
    const first = firstBound.details.jobs[0];
    retain("subagent_followup_bound", first);
    await call("agent_goal_record", { expectedRevision: 1, jobId: first.job.id, disposition: "accepted", evidence: { requirementIds: ["AC-1"], reference: "fixture:accepted" } });
    const oldGoal = (await call("agent_goal", {})).details.state;
    assert.equal(oldGoal.evidence.length, 1);
    assert.equal(oldGoal.dispositions.length, 1);
    const oldJobBytes = fs.readFileSync(path.join(first.job.jobDir, "job.json"), "utf8");
    // A completed follow-up must have a new assistant entry to become a source.
    fs.appendFileSync(first.job.sessionPath, JSON.stringify({ type: "message", id: "bound-answer", parentId: "answer", timestamp: now, message: source.entries.at(-1).message }) + "\\n");
    await assert.rejects(() => call("subagent_followup", { ...input, jobId: first.job.id }), /unbound source/);
    const beforeStale = launches;
    await assert.rejects(() => call("subagent_followup_bound", { ...input, goalBinding: { ...binding, expectedRevision: 2 } }), /revision/);
    assert.equal(launches, beforeStale);
    const boundSourceBytes = fs.readFileSync(first.job.sessionPath, "utf8");
    const second = await call("subagent_followup_bound", { ...input, jobId: first.job.id, goalBinding: { ...binding, assignment: "Fresh assignment" } });
    assert.equal(second.details.jobs[0].job.goalBinding.assignment, "Fresh assignment");
    assert.equal(fs.readFileSync(path.join(first.job.jobDir, "job.json"), "utf8"), oldJobBytes);
    assert.equal(fs.readFileSync(first.job.sessionPath, "utf8"), boundSourceBytes);
    const newGoal = (await call("agent_goal", {})).details.state;
    assert.deepEqual(newGoal.evidence, oldGoal.evidence);
    assert.deepEqual(newGoal.dispositions, oldGoal.dispositions);
    assert.deepEqual(newGoal.requirements[0].acceptedEvidenceIds, oldGoal.requirements[0].acceptedEvidenceIds);
    assert.deepEqual(sourceBytes(), before);
  `);
});

test("production start rechecks authorization after snapshot preparation and never spawns on rejection", async t => {
  await driver(t, harness + `
    await call("subagent_followup");
    const options = { ...savedOptions, id: "rejected-dispatch" };
    options.beforeDispatch = async () => {
      const snapshot = path.join(root, "agent", "subagent-sessions", options.id, "runtime", "source-session.jsonl");
      assert.equal(fs.readFileSync(snapshot, "utf8"), fs.readFileSync(source.job.sessionPath, "utf8"));
      throw new Error("authorization changed");
    };
    const result = await startJob(options);
    assert.equal(result.job.state, "failed");
    assert.match(result.job.errorMessage, /authorization changed/);
    assert.equal(fs.existsSync(path.join(result.job.jobDir, "process.json")), false);
    assert.equal(fs.existsSync(path.join(result.job.jobDir, "supervisor.log")), false);
    assert.equal((await getJobResult(options.id)).finalOutput || "", "");
    assert.deepEqual(result.live.usage, zero);
    assert.deepEqual(sourceBytes(), before);
  `);
});

test("ordinary follow-up never reads goal state and all children block both follow-up tools", async t => {
  await driver(t, harness + `
    const getBranch = manager.getBranch.bind(manager);
    manager.getBranch = () => [...getBranch(), { type: "custom", id: "poison-goal", customType: "multi-agent-goal", get data() { throw new Error("ordinary follow-up read goal state"); } }];
    await call("subagent_followup");
    assert.equal(launches, 1);
    manager.getBranch = getBranch;
    for (const role of ["scout", "reviewer", "feasibility", "implementer"]) {
      process.env.PI_MULTI_AGENT_ROLE = role;
      process.env.PI_MULTI_AGENT_MODE = "research";
      let toolHandler;
      childGuard({ on(name, fn) { if (name === "tool_call") toolHandler = fn; } });
      for (const name of ["subagent_followup", "subagent_followup_bound"]) {
        assert.equal((await toolHandler({ toolName: name, input }, ctx)).block, true);
      }
    }
  `);
});

test("official CLI fork sends inherited task and answer plus current assignment to an offline provider", async t => {
  await driver(t, harness + `
    const staleReminder = { role: "custom", customType: "multi-agent-goal-reminder", content: "HISTORICAL BINDING", display: false, timestamp: 1 };
    fs.appendFileSync(source.job.sessionPath, JSON.stringify({ ...staleReminder, type: "custom_message", id: "old-reminder", parentId: "answer", timestamp: now }) + "\\n");
    let sourceBefore = sourceBytes();
    const captured = path.join(root, "model-context.json");
    const provider = path.join(root, "fake-provider.ts");
    fs.writeFileSync(provider, \`
      import * as fs from "node:fs";
      import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
      export default function(pi) {
        pi.registerProvider("fixture", {
          api: "openai-completions", baseUrl: "https://offline.invalid", apiKey: "offline-fixture",
          models: [{ id: "exact", name: "Exact", reasoning: false, input: ["text"],
            contextWindow: 128000, maxTokens: 1024, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
          streamSimple(model, context) {
            fs.writeFileSync(\${JSON.stringify(captured)}, JSON.stringify(context));
            const stream = createAssistantMessageEventStream();
            const message = { role: "assistant", content: [], provider: model.provider, model: model.id,
              api: model.api, timestamp: 3, stopReason: "pending",
              usage: { input: 7, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 9, cost: { total: 0 } } };
            stream.push({ type: "start", partial: message });
            message.content = [{ type: "text", text: "NEW ANSWER" }];
            stream.push({ type: "text_start", contentIndex: 0, partial: message });
            stream.push({ type: "text_delta", contentIndex: 0, delta: "NEW ANSWER", partial: message });
            stream.push({ type: "text_end", contentIndex: 0, content: "NEW ANSWER", partial: message });
            message.stopReason = "stop";
            stream.push({ type: "done", reason: "stop", message });
            stream.end();
            return stream;
          },
        });
      }
    \`);
    launchHook = async options => {
      const jobDir = path.join(root, "agent", "subagent-sessions", options.id);
      const sessionDir = path.join(jobDir, "sessions");
      const launch = await prepareAgentLaunch({ ...options, jobId: options.id, jobDir, sessionDir });
      assert.equal(launch.env.PI_MULTI_AGENT_FOLLOWUP, "1");
      assert.equal(launch.env.PI_MULTI_AGENT_FOLLOWUP_MODEL, undefined);
      const previousEnv = { ...process.env };
      Object.assign(process.env, launch.env);
      const contextHooks = [];
      childGuard({ on(name, fn) { if (name === "context") contextHooks.push(fn); } });
      let messages = [staleReminder, { role: "user", content: "NEW TASK", timestamp: 2 }];
      for (const hook of contextHooks) messages = (await hook({ messages }, ctx))?.messages ?? messages;
      assert.equal(JSON.stringify(messages).includes("HISTORICAL BINDING"), false);
      assert.equal(messages[0].content, "NEW TASK");
      if (options.task.goalBinding) {
        assert.equal(messages.length, 2);
        assert.equal(messages[1].customType, "multi-agent-goal-reminder");
        assert.match(messages[1].content, /Assignment: New assignment/);
      } else assert.equal(messages.length, 1);
      for (const key of Object.keys(launch.env)) {
        if (previousEnv[key] === undefined) delete process.env[key];
        else process.env[key] = previousEnv[key];
      }
      const snapshotPath = launch.args[launch.args.indexOf("--fork") + 1];
      assert.equal(fs.statSync(snapshotPath).mode & 0o777, 0o400);
      assert.equal(fs.readFileSync(snapshotPath, "utf8"), fs.readFileSync(source.job.sessionPath, "utf8"));
      assert(!launch.args.includes("--session"));
      assert.equal(launch.args[launch.args.indexOf("--session-id") + 1], options.id);
      await options.beforeDispatch();
      launch.args.push("--no-extensions", "--extension", provider, "--no-skills", "--no-prompt-templates", "--no-context-files", "--no-mcp");
      const runningJob = { ...source.job, id: options.id, jobDir, sessionDir, sessionPath: undefined,
        state: "queued", transport: "rpc", interruptCapability: 1, endedAt: undefined, continuation: options.followup.provenance };
      fs.writeFileSync(path.join(jobDir, "job.json"), JSON.stringify(runningJob));
      fs.writeFileSync(path.join(jobDir, "live.json"), JSON.stringify({ jobId: options.id, state: "queued", updatedAt: now, lastEventAt: now, activitySeq: 0, activity: "queued", usage: zero }));
      fs.writeFileSync(path.join(jobDir, "launch.json"), JSON.stringify(launch));
      initializeControl(jobDir, options.id);
      initializeMailbox(jobDir, options.id);
      const supervisor = spawn(process.execPath, [${JSON.stringify(path.join(extension, "supervisor.mjs"))}, jobDir], { stdio: ["ignore", "pipe", "pipe"] });
      let logs = "";
      supervisor.stdout.on("data", chunk => { logs += chunk; });
      supervisor.stderr.on("data", chunk => { logs += chunk; });
      const closed = new Promise(resolve => supervisor.once("close", resolve));
      fs.writeFileSync(path.join(jobDir, "process.json"), JSON.stringify({ jobId: options.id, supervisorPid: supervisor.pid, supervisorStartToken: procStartToken(supervisor.pid), phase: "supervisor", updatedAt: now }));
      fs.writeFileSync(path.join(jobDir, "launch.ready"), "ready");
      assert.equal(await closed, 0, logs);
      assert.equal(JSON.parse(fs.readFileSync(path.join(jobDir, "job.json"), "utf8")).state, "completed", logs);
      assert(fs.existsSync(captured), logs);
      const context = JSON.parse(fs.readFileSync(captured, "utf8"));
      const text = JSON.stringify(context.messages);
      assert(text.includes("OLD TASK"), text);
      assert(text.includes("OLD ANSWER"), text);
      assert(text.includes("NEW TASK"), text);
      assert(text.includes("historical context only"), text);
      assert.equal(text.includes("HISTORICAL BINDING"), false, text);
      if (options.task.goalBinding) {
        assert(text.includes("Use only the current runtime goal binding"), text);
        assert(text.includes("Assignment: New assignment"), text);
        assert(text.lastIndexOf("Assignment: New assignment") > text.lastIndexOf("NEW TASK"), text);
      } else assert(text.includes("This run is unbound"), text);
      const files = fs.readdirSync(sessionDir);
      assert.equal(files.length, 1);
      const fork = SessionManager.open(path.join(sessionDir, files[0]));
      assert.equal(fork.getSessionId(), options.id);
      assert.notEqual(fork.getSessionId(), source.job.id);
      assert.equal(fork.buildSessionContext().messages.at(-1).content[0].text, "NEW ANSWER");
      const live = JSON.parse(fs.readFileSync(path.join(jobDir, "live.json"), "utf8"));
      assert.equal(live.usage.turns, 1);
      assert.equal(live.usage.input, 7);
      fs.unlinkSync(path.join(jobDir, "live.json"));
      // Read the real CLI fork before the launch stub replaces it with a fixture.
      const job = { ...source.job, id: options.id, jobDir, sessionDir, sessionPath: path.join(sessionDir, files[0]),
        goalBinding: options.task.goalBinding, continuation: options.followup.provenance };
      fs.writeFileSync(path.join(jobDir, "job.json"), JSON.stringify(job));
      const result = await getJobResult(options.id);
      assert.equal(result.finalOutput, "NEW ANSWER");
      assert.deepEqual(result.job.continuation, options.followup.provenance);
      assert.equal(result.job.continuation.sourceJobId, source.job.id);
      const query = () => collectSubagentMetrics({ jobId: options.id }, { storeRoot: path.join(root, "agent", "subagent-sessions"), now: Date.parse(now) });
      const metrics = await query();
      assert.equal(metrics.jobs[0].usage.values.input, 7);
      assert.equal(metrics.jobs[0].usage.values.output, 2);
      assert.equal(metrics.jobs[0].usage.coverage.assistantMessagesObserved, 1);
      assert.equal(metrics.jobs[0].continuation.sourceJobId, source.job.id);
      assert.equal(fs.existsSync(path.join(jobDir, "live.json")), false);
      job.continuation = { ...job.continuation, historySha256: "0".repeat(64) };
      fs.writeFileSync(path.join(jobDir, "job.json"), JSON.stringify(job));
      assert.equal((await getJobResult(options.id)).finalOutput || "", "");
      const mismatched = await query();
      assert.equal(mismatched.jobs[0].usage.values.input ?? 0, 0);
      assert.equal(mismatched.jobs[0].usage.coverage.assistantMessagesObserved, 0);
      assert.deepEqual(sourceBytes(), sourceBefore);
    };
    await call("subagent_followup");
    assert.equal(launches, 1);
    await call("agent_goal_set", { goalId: "current-goal", objective: "Inspect", constraints: [], requirements: [{ id: "AC-1", description: "Inspect" }] });
    source.job.goalBinding = { ...binding, goalId: "historical-goal", goalRevision: 1, assignment: "HISTORICAL BINDING" };
    fs.writeFileSync(path.join(source.job.jobDir, "job.json"), JSON.stringify(source.job));
    sourceBefore = sourceBytes();
    await call("subagent_followup_bound", { ...input, goalBinding: binding });
    assert.equal(launches, 2);
    assert.deepEqual(sourceBytes(), sourceBefore);
  `);
});

test("registered follow-up rejects a FIFO without blocking or changing source metadata", async t => {
  await driver(t, harness + `
    const metadata = sourceFiles.filter(name => !name.endsWith(".jsonl") || name === "activity.jsonl");
    const unchanged = () => metadata.map(name => fs.readFileSync(path.join(source.job.jobDir, name), "utf8"));
    const original = unchanged();
    fs.unlinkSync(source.job.sessionPath);
    const fifo = spawnSync("mkfifo", [source.job.sessionPath], { encoding: "utf8" });
    assert.equal(fifo.status, 0, fifo.stderr);
    const stat = fs.lstatSync(source.job.sessionPath);
    await assert.rejects(() => call("subagent_followup"), /Invalid source session file/);
    assert.equal(launches, 0);
    assert.deepEqual(unchanged(), original);
    assert.deepEqual(fs.lstatSync(source.job.sessionPath), stat);
  `, 5000);
});

test("registered follow-up preserves a repository subdirectory cwd and rejects mismatched roots", async t => {
  await driver(t, harness + `
    const repo = path.join(root, "repo");
    const cwd = path.join(repo, "subdir");
    fs.mkdirSync(cwd, { recursive: true });
    const init = spawnSync("git", ["init", "--quiet", repo], { encoding: "utf8" });
    assert.equal(init.status, 0, init.stderr);
    source.job.cwd = cwd;
    source.job.sourceRoot = repo;
    source.entries[0].cwd = cwd;
    fs.writeFileSync(source.job.sessionPath, source.entries.map(e => JSON.stringify(e)).join("\\n") + "\\n");
    const save = patch => fs.writeFileSync(path.join(source.job.jobDir, "job.json"), JSON.stringify({ ...source.job, ...patch }));
    save({});
    const original = sourceBytes();
    await call("subagent_followup");
    assert.equal(savedOptions.workspace.cwd, cwd);
    assert.equal(savedOptions.workspace.sourceRoot, repo);
    await call("agent_goal_set", { goalId: "subdir", objective: "Inspect", constraints: [], requirements: [{ id: "AC-1", description: "Inspect" }] });
    await call("subagent_followup_bound", { ...input, goalBinding: binding });
    assert.equal(savedOptions.workspace.cwd, cwd);
    assert.equal(savedOptions.workspace.sourceRoot, repo);
    assert.deepEqual(sourceBytes(), original);
    for (const patch of [{ sourceRoot: "/" }, { sourceRoot: root }, { sourceRoot: cwd }, { cwd: root }]) {
      save(patch);
      await assert.rejects(() => call("subagent_followup"), /workspace/);
      assert.equal(launches, 2);
    }
    save({});
    assert.deepEqual(sourceBytes(), original);
  `);
});

test("registered follow-up rejects unsafe source records before launch and rechecks branch and source at dispatch", async t => {
  await driver(t, harness + `
    const originalJob = fs.readFileSync(path.join(source.job.jobDir, "job.json"), "utf8");
    const originalSession = fs.readFileSync(source.job.sessionPath, "utf8");
    const saveJob = job => fs.writeFileSync(path.join(source.job.jobDir, "job.json"), JSON.stringify(job));
    for (const patch of [{ id: "foreign" }, { agent: "reviewer" }, { mode: "project" }, { state: "running" }, { state: "failed" }, { cwd: path.join(root, "missing") }, { sourceRoot: "/" }, { sessionPath: "/outside.jsonl" }, { jobDir: root }]) {
      saveJob({ ...source.job, ...patch });
      await assert.rejects(() => call("subagent_followup"));
      assert.equal(launches, 0);
    }
    fs.writeFileSync(path.join(source.job.jobDir, "job.json"), originalJob);
    for (const text of ["", "not json", originalSession.replace('"version":3', '"version":2'), originalSession.replace('"id":"source"', '"id":"other"'), originalSession.replace('"thinkingLevel":"off"', '"thinkingLevel":"invalid"'), originalSession.replace('"parentId":"question"', '"parentId":"missing"')]) {
      fs.writeFileSync(source.job.sessionPath, text);
      await assert.rejects(() => call("subagent_followup"));
      assert.equal(launches, 0);
    }
    fs.writeFileSync(source.job.sessionPath, originalSession);
    const duplicate = path.join(source.job.sessionDir, "second.jsonl");
    fs.writeFileSync(duplicate, originalSession);
    await assert.rejects(() => call("subagent_followup"), /ambiguous/);
    fs.unlinkSync(duplicate);
    fs.renameSync(source.job.sessionPath, path.join(root, "outside.jsonl"));
    fs.symlinkSync(path.join(root, "outside.jsonl"), source.job.sessionPath);
    await assert.rejects(() => call("subagent_followup"));
    fs.unlinkSync(source.job.sessionPath);
    fs.renameSync(path.join(root, "outside.jsonl"), source.job.sessionPath);
    fs.writeFileSync(path.join(source.job.jobDir, "process.json"), JSON.stringify({ jobId: "source", supervisorPid: process.pid }));
    await assert.rejects(() => call("subagent_followup"), /inactive/);
    for (const record of [{}, { jobId: "source", supervisorPid: -1 }, { jobId: "foreign", supervisorPid: 123 }]) {
      fs.writeFileSync(path.join(source.job.jobDir, "process.json"), JSON.stringify(record));
      await assert.rejects(() => call("subagent_followup"), /process metadata/);
    }
    fs.unlinkSync(path.join(source.job.jobDir, "process.json"));
    const registry = ctx.modelRegistry;
    ctx.modelRegistry = { find() {} };
    await assert.rejects(() => call("subagent_followup"), /model/);
    ctx.modelRegistry = registry;
    launchHook = async () => { saveJob({ ...source.job, task: "changed" }); };
    await assert.rejects(() => call("subagent_followup"), /changed/);
    fs.writeFileSync(path.join(source.job.jobDir, "job.json"), originalJob);
    await call("agent_goal_set", { goalId: "changing", objective: "Inspect", constraints: [], requirements: [{ id: "AC-1", description: "Inspect" }] });
    launchHook = async () => {
      await call("agent_goal_revise", { expectedRevision: 1, objective: "Inspect again", constraints: [], requirements: [{ id: "AC-1", description: "Inspect" }] });
    };
    await assert.rejects(() => call("subagent_followup_bound", { ...input, goalBinding: binding }), /revision/);
    launchHook = async () => { manager.resetLeaf(); };
    await assert.rejects(() => call("subagent_followup"), /branch/);
    assert.equal(launches, 0);
    assert.deepEqual(sourceBytes(), before);
  `);
});
