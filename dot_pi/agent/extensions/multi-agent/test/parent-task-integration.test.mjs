import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { testChildEnv } from "./child-env.mjs";
import { watchUntil } from "./rpc-fixture.mjs";

const EXTENSION_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const INDEX_PATH = path.join(EXTENSION_ROOT, "index.ts");
const JOBS_PATH = path.join(EXTENSION_ROOT, "jobs.ts");

function writeSettings(agentDir) {
  fs.writeFileSync(
    path.join(agentDir, "settings.json"),
    JSON.stringify({ retry: { enabled: false }, compaction: { enabled: false } }),
  );
}

function rpcProviderSource(root, scenario) {
  return `
import * as fs from "node:fs";
import * as path from "node:path";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { createMultiAgent } from ${JSON.stringify(INDEX_PATH)};
import { getJobSnapshot } from ${JSON.stringify(JOBS_PATH)};
const root = ${JSON.stringify(root)};
const scenario = ${JSON.stringify(scenario)};
const jobsRoot = path.join(root, "agent", "subagent-sessions");
const countPath = path.join(root, "calls.json");
const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const writeJson = (file, value) => fs.writeFileSync(file, JSON.stringify(value));
const jobDirs = () => {
  try {
    return fs.readdirSync(jobsRoot, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => path.join(jobsRoot, entry.name))
      .filter((dir) => fs.existsSync(path.join(dir, "job.json")));
  } catch { return []; }
};
const jobIdBySummary = (summary) => {
  const match = jobDirs().find((dir) => readJson(path.join(dir, "job.json")).summary === summary);
  return match ? path.basename(match) : undefined;
};
const markStopped = (id) => {
  const dir = path.join(jobsRoot, id);
  const job = readJson(path.join(dir, "job.json"));
  job.state = "aborted";
  job.updatedAt = new Date().toISOString();
  writeJson(path.join(dir, "job.json"), job);
  const live = readJson(path.join(dir, "live.json"));
  live.state = "aborted";
  live.activity = "aborted";
  writeJson(path.join(dir, "live.json"), live);
};
export default function(pi) {
  let calls = 0;
  const commands = new Map();
  const api = Object.create(pi);
  let latestCtx;
  api.on = (name, handler) => pi.on(name, (event, ctx) => { latestCtx = ctx; return handler(event, ctx); });
  api.registerCommand = (name, command) => { commands.set(name, command); pi.registerCommand(name, command); };
  api.registerTool = (tool) => pi.registerTool(tool);
  api.appendEntry = (type, data) => pi.appendEntry(type, data);
  createMultiAgent(api, {
    findAgent(agent) {
      return { name: agent, description: "fixture", systemPrompt: "fixture", filePath: "fixture" };
    },
    async startJob(options) {
      await options.beforeDispatch();
      const dir = path.join(jobsRoot, options.id);
      const sessionDir = path.join(dir, "sessions");
      fs.mkdirSync(sessionDir, { recursive: true });
      const at = new Date().toISOString();
      const job = {
        version: 1, id: options.id, agent: options.task.agent, mode: "research", model: options.model,
        task: options.task.task, summary: options.task.summary, state: "running",
        cwd: options.workspace.cwd, sourceRoot: options.workspace.sourceRoot,
        jobDir: dir, sessionDir, sessionPath: path.join(sessionDir, "session.jsonl"),
        createdAt: at, updatedAt: at,
        ...(scenario.executionActive ? { interruptCapability: 1 } : {}),
      };
      writeJson(path.join(dir, "job.json"), job);
      writeJson(path.join(dir, "live.json"), {
        jobId: options.id, state: "running", updatedAt: at, lastEventAt: at,
        activitySeq: 0, activity: "working", usage,
      });
      // A live but unverifiable fixture identity prevents orphan recovery from
      // claiming the controlled job as dead.
      writeJson(path.join(dir, "process.json"), { jobId: options.id, supervisorPid: process.pid, updatedAt: at });
      return getJobSnapshot(options.id);
    },
  }, {
    parentTask: {
      cooperativeMs: 80,
      pollMs: 10,
      interruptJob: async (id) => markStopped(id),
      abortJob: async () => {},
    },
  });
  const stopRequestPath = path.join(root, "stop-request.json");
  const watchStopRequests = () => {
    const inspect = () => {
      if (!fs.existsSync(stopRequestPath)) return;
      let request;
      try { request = JSON.parse(fs.readFileSync(stopRequestPath, "utf8")); } catch { return; }
      fs.rmSync(stopRequestPath, { force: true });
      const resultPath = path.join(root, "stop-" + request.id + ".json");
      Promise.resolve(commands.get("agent-wait").handler("cancel", latestCtx))
        .then(() => fs.writeFileSync(resultPath, JSON.stringify({ ok: true })))
        .catch((error) => fs.writeFileSync(resultPath, JSON.stringify({ error: String((error && error.stack) || error) })));
    };
    const watcher = fs.watch(root, inspect);
    watcher.unref?.();
    inspect();
  };
  pi.on("session_start", () => { watchStopRequests(); });
  pi.registerProvider("fixture", {
    api: "openai-completions", baseUrl: "https://offline.invalid", apiKey: "offline-fixture",
    models: [{ id: "exact", name: "Offline", reasoning: false, input: ["text"], contextWindow: 128000, maxTokens: 1024,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
    streamSimple(model, context) {
      calls += 1;
      const call = calls;
      writeJson(countPath, { calls });
      fs.writeFileSync(path.join(root, "context-" + call + ".json"), JSON.stringify(context));
      const stream = createAssistantMessageEventStream();
      void (async () => {
        const message = { role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id,
          timestamp: call, stopReason: "pending", usage };
        stream.push({ type: "start", partial: message });
        let tool;
        if (call === 1 && scenario.kind === "plain") {
          tool = { name: "subagent_start", arguments: { agent: "scout", task: "Inspect Child A", summary: "Child A", model: "fixture/exact" } };
        } else if (call === 1 && scenario.kind === "wait-one") {
          tool = { name: "subagent_start_many", arguments: { tasks: [
            { agent: "scout", task: "Inspect Child A", summary: "Child A", model: "fixture/exact" },
            { agent: "scout", task: "Inspect Child B", summary: "Child B", model: "fixture/exact" },
          ] } };
        } else if (call === 1) {
          tool = { name: "subagent_start", arguments: { agent: "scout", task: "Inspect Child A", summary: "Child A", model: "fixture/exact" } };
        } else if (call === 2 && scenario.kind === "wait-one") {
          tool = { name: "subagent", arguments: { action: "wait", jobId: jobIdBySummary("Child A") } };
        }
        if (tool) {
          message.content = [{ type: "toolCall", id: "fixture-call-" + call, name: tool.name, arguments: tool.arguments }];
          message.stopReason = "toolUse";
          stream.push({ type: "toolcall_end", contentIndex: 0, toolCall: message.content[0], partial: message });
          stream.push({ type: "done", reason: "toolUse", message });
        } else {
          const text = "Parent answer " + call;
          message.content = [{ type: "text", text }];
          stream.push({ type: "text_start", contentIndex: 0, partial: message });
          stream.push({ type: "text_delta", contentIndex: 0, delta: text, partial: message });
          stream.push({ type: "text_end", contentIndex: 0, content: text, partial: message });
          message.stopReason = "stop";
          stream.push({ type: "done", reason: "stop", message });
        }
        stream.end();
      })();
      return stream;
    },
  });
}
`;
}

async function rpcRun(t, scenario) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-parent-int-"));
  const agentDir = path.join(root, "agent");
  fs.mkdirSync(path.join(agentDir, "subagent-sessions"), { recursive: true });
  writeSettings(agentDir);
  const extension = path.join(root, "provider.ts");
  fs.writeFileSync(extension, rpcProviderSource(root, scenario));
  const countPath = path.join(root, "calls.json");
  const jobsRoot = path.join(agentDir, "subagent-sessions");
  const child = spawn("pi", [
    "--mode", "rpc", "--no-session", "--no-extensions", "--extension", extension,
    "--no-skills", "--no-prompt-templates", "--no-context-files", "--no-mcp",
    "--provider", "fixture", "--model", "exact", "--thinking", "off",
    "--tools", "subagent,subagent_start,subagent_start_many",
  ], {
    cwd: root,
    env: testChildEnv({ PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1" }),
    stdio: ["pipe", "pipe", "pipe"],
  });
  let buffer = "";
  let stderr = "";
  let requestId = 0;
  const events = [];
  const waiters = new Set();
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  function dispatch(event) {
    events.push(event);
    for (const waiter of [...waiters]) {
      if (waiter.match(event)) {
        waiters.delete(waiter);
        clearTimeout(waiter.timer);
        waiter.resolve(event);
      }
    }
  }
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let position;
    while ((position = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, position);
      buffer = buffer.slice(position + 1);
      if (line.trim()) dispatch(JSON.parse(line));
    }
  });
  const exited = new Promise((resolve) => child.on("close", (code, signal) => {
    dispatch({ type: "fixture-exit", code, signal });
    resolve();
  }));
  t.after(async () => {
    child.stdin.end();
    const deadline = setTimeout(() => child.kill("SIGTERM"), 2000);
    await exited;
    clearTimeout(deadline);
    fs.rmSync(root, { recursive: true, force: true });
  });
  function next(match) {
    return new Promise((resolve, reject) => {
      const waiter = {
        match: (event) => event.type === "fixture-exit" || match(event),
        resolve: (event) => event.type === "fixture-exit"
          ? reject(new Error(stderr || "Pi exited"))
          : resolve(event),
      };
      waiter.timer = setTimeout(() => {
        waiters.delete(waiter);
        reject(new Error("Event handshake timed out: " + stderr + "\n" + JSON.stringify(events.slice(-6))));
      }, 15000);
      waiters.add(waiter);
    });
  }
  async function command(type, args = {}) {
    const id = `command-${++requestId}`;
    const response = next((event) => event.type === "response" && event.id === id);
    child.stdin.write(JSON.stringify({ id, type, ...args }) + "\n");
    const result = await response;
    assert.equal(result.success, true, JSON.stringify(result));
    return result.data;
  }
  async function start(message) {
    const entered = next((event) => event.type === "tool_execution_start" && String(event.toolName).startsWith("subagent"));
    await command("prompt", { message });
    await entered;
  }
  const ui = (method) => events.filter((event) => event.type === "extension_ui_request" && event.method === method);
  const jobDir = (summary) => watchUntil(jobsRoot, () => {
    if (!fs.existsSync(jobsRoot)) return undefined;
    for (const entry of fs.readdirSync(jobsRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const dir = path.join(jobsRoot, entry.name);
      const jobPath = path.join(dir, "job.json");
      if (!fs.existsSync(jobPath)) continue;
      try {
        if (JSON.parse(fs.readFileSync(jobPath, "utf8")).summary === summary) return dir;
      } catch {}
    }
    return undefined;
  });
  const readJob = (dir) => JSON.parse(fs.readFileSync(path.join(dir, "job.json"), "utf8"));
  const jobId = (dir) => path.basename(dir);
  function updateLive(dir, patch) {
    const livePath = path.join(dir, "live.json");
    const live = JSON.parse(fs.readFileSync(livePath, "utf8"));
    Object.assign(live, patch);
    live.lastEventAt = new Date().toISOString();
    live.activitySeq = (live.activitySeq ?? 0) + 1;
    fs.writeFileSync(livePath, JSON.stringify(live));
  }
  function complete(dir, text) {
    const jobPath = path.join(dir, "job.json");
    const job = JSON.parse(fs.readFileSync(jobPath, "utf8"));
    job.state = "completed";
    job.updatedAt = new Date().toISOString();
    job.endedAt = job.updatedAt;
    fs.writeFileSync(jobPath, JSON.stringify(job));
    updateLive(dir, { state: "completed", activity: "completed" });
    fs.writeFileSync(path.join(dir, "sessions", "session.jsonl"),
      JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text }] } }) + "\n");
  }
  return {
    root, jobsRoot, events, next, command, start, ui, stop: stopParent,
    jobDir, readJob, jobId, updateLive, complete,
    count: () => JSON.parse(fs.readFileSync(countPath, "utf8")),
    context: (call) => JSON.parse(fs.readFileSync(path.join(root, `context-${call}.json`), "utf8")),
  };
  function stopParent() {
    const id = String(Date.now()) + "-" + Math.random().toString(16).slice(2);
    fs.writeFileSync(path.join(root, "stop-request.json"), JSON.stringify({ id }));
    return watchUntil(root, () => {
      const file = path.join(root, `stop-${id}.json`);
      return fs.existsSync(file) ? file : undefined;
    })
      .then((file) => JSON.parse(fs.readFileSync(file, "utf8")))
      .then((evidence) => {
        if (evidence.error) throw new Error(evidence.error);
        return evidence;
      });
  }
}

test("installed Pi keeps a parent busy through a plain final answer and continues once per child event", { timeout: 40000 }, async (t) => {
  const run = await rpcRun(t, { kind: "plain" });
  // before_settle must publish live UI while it keeps the run open.
  const waiting = run.next((event) =>
    event.type === "extension_ui_request" && event.method === "setWidget" &&
    Array.isArray(event.widgetLines) && event.widgetLines.some((line) => line.includes("Child A")));
  await run.start("Delegate one child.");
  const waitingEvent = await waiting;
  const dir = await run.jobDir("Child A");
  const id = run.jobId(dir);
  assert.equal(waitingEvent.widgetKey, "parent-task", JSON.stringify(waitingEvent));
  assert.match(waitingEvent.widgetLines[0], /^Agents\s+1 active/);
  assert.equal((await run.command("get_state")).isStreaming, true);
  assert.equal(run.count().calls, 2, "the plain final answer did not settle the run");

  // Progress without an actionable event republishes UI but never calls the model.
  for (let index = 0; index < 3; index += 1) {
    const published = run.next((event) => event.type === "extension_ui_request" && event.method === "setWidget");
    run.updateLive(dir, { activity: "progress " + index });
    await published;
  }
  assert.equal(run.count().calls, 2, "progress updates do not poll the model");

  const settled = run.next((event) => event.type === "agent_settled");
  const cleared = run.next((event) => event.type === "extension_ui_request" &&
    event.method === "setWidget" && event.widgetKey === "parent-task" && !("widgetLines" in event));
  const clearedStatus = run.next((event) => event.type === "extension_ui_request" && event.method === "setStatus" &&
    event.statusKey === "parent-task" && !("statusText" in event));
  run.complete(dir, "CHILD-RESULT-A");
  await settled;
  assert.equal(run.count().calls, 3, "exactly one continuation after the child event");
  const continuation = JSON.stringify(run.context(3));
  assert.equal((continuation.match(/CHILD-RESULT-A/g) ?? []).length, 1);
  assert.equal((continuation.match(/Completed result for job=/g) ?? []).length, 1);

  // Confirmed completion clears both live keys and leaves a bounded summary.
  await cleared;
  await clearedStatus;
  const notices = run.ui("notify").map((event) => event.message);
  assert(notices.some((message) => /Parent task completed; owned children=1\./.test(message)), JSON.stringify(notices));
  assert.equal((await run.command("get_state")).isStreaming, false);
  assert.equal(run.count().calls, 3, "no recurring provider calls after settle");
  assert.equal(fs.existsSync(path.join(dir, "job.json")), true);
  assert.equal(run.readJob(dir).id, id);
});

test("installed Pi keeps unselected owned children visible and never duplicates a delivered result", { timeout: 60000 }, async (t) => {
  const run = await rpcRun(t, { kind: "wait-one" });
  const waiting = run.next((event) => event.type === "extension_ui_request" && event.method === "setWidget" &&
    Array.isArray(event.widgetLines) && event.widgetLines.some((line) => line.includes("Child A")) &&
    event.widgetLines.some((line) => line.includes("Child B")));
  const waitTool = run.next((event) => event.type === "tool_execution_start" && event.toolName === "subagent");
  await run.start("Delegate two children and wait for one.");
  const first = await run.jobDir("Child A");
  const second = await run.jobDir("Child B");
  const firstId = run.jobId(first);
  const secondId = run.jobId(second);
  await waitTool;
  await waiting;
  assert.equal((await run.command("get_state")).isStreaming, true);
  assert.equal(run.count().calls, 2);

  run.complete(first, "CHILD-RESULT-A");
  await watchUntil(run.root, () => fs.existsSync(path.join(run.root, "context-3.json")));
  const beforeSecond = run.events.length;
  const contextThree = JSON.stringify(run.context(3));
  assert.equal((contextThree.match(/CHILD-RESULT-A/g) ?? []).length, 1);
  assert.equal((contextThree.match(new RegExp(`Completed result for job=${firstId}`, "g")) ?? []).length, 1);
  assert.equal((await run.command("get_state")).isStreaming, true, "Child B still keeps the parent busy");
  assert.deepEqual(
    run.ui("setWidget").slice(beforeSecond).filter((event) => !("widgetLines" in event)),
    [],
    "a wait return must not hide the remaining owned child",
  );

  const settled = run.next((event) => event.type === "agent_settled");
  const cleared = run.next((event) => event.type === "extension_ui_request" &&
    event.method === "setWidget" && event.widgetKey === "parent-task" && !("widgetLines" in event));
  run.complete(second, "CHILD-RESULT-B");
  await settled;
  assert.equal(run.count().calls, 4, "one continuation per child event");
  const contextFour = JSON.stringify(run.context(4));
  assert.equal((contextFour.match(new RegExp(`Completed result for job=${firstId}`, "g")) ?? []).length, 1, "A was not redelivered");
  assert.equal((contextFour.match(new RegExp(`Completed result for job=${secondId}`, "g")) ?? []).length, 1);
  assert.equal((contextFour.match(/CHILD-RESULT-B/g) ?? []).length, 1);
  await cleared;
  assert.equal((await run.command("get_state")).isStreaming, false);
});

test("installed Pi RPC abort interrupts the early-final wait without a child event", { timeout: 25000 }, async (t) => {
  const run = await rpcRun(t, { kind: "plain" });
  const waiting = run.next(event => event.type === "extension_ui_request" && event.method === "setWidget" &&
    event.widgetLines?.some(line => line.includes("Child A")));
  await run.start("Delegate a child, then try to finish early.");
  await waiting;
  const dir = await run.jobDir("Child A");
  assert.equal(run.count().calls, 2);
  assert.equal((await run.command("get_state")).isStreaming, true);
  const settled = run.next(event => event.type === "agent_settled");
  await Promise.all([run.command("abort"), settled]);
  assert.equal(run.readJob(dir).state, "aborted", "RPC abort must cascade before any child completion event");
  assert.equal((await run.command("get_state")).isStreaming, false);
  assert.equal(run.count().calls, 2, "stopping must not require another model request");
});

test("installed Pi delivers queued steering with the child result exactly once", { timeout: 25000 }, async (t) => {
  const run = await rpcRun(t, { kind: "plain" });
  const waiting = run.next(event => event.type === "extension_ui_request" && event.method === "setWidget" &&
    event.widgetLines?.some(line => line.includes("Child A")));
  await run.start("Delegate a child, then wait.");
  await waiting;
  const dir = await run.jobDir("Child A");
  const queued = await run.command("steer", { message: "STEERING-MARKER keep the same task" });
  assert.equal(queued.disposition, "queued");
  assert.equal(run.readJob(dir).state, "running");
  const settled = run.next(event => event.type === "agent_settled");
  run.complete(dir, "QUEUED-CHILD-RESULT");
  await settled;
  assert.equal(run.count().calls, 3, "queued input and a child event need one continuation");
  const context = JSON.stringify(run.context(3));
  assert.equal((context.match(/STEERING-MARKER/g) ?? []).length, 1);
  assert.equal((context.match(/QUEUED-CHILD-RESULT/g) ?? []).length, 1);
});

test("installed Pi stop command stops owned execution with proof and clears the live UI", { timeout: 40000 }, async (t) => {
  const run = await rpcRun(t, { kind: "stop", executionActive: false });
  const waiting = run.next((event) => event.type === "extension_ui_request" && event.method === "setWidget" &&
    Array.isArray(event.widgetLines) && event.widgetLines.some((line) => line.includes("Child A")));
  await run.start("Delegate one child.");
  await waiting;
  const dir = await run.jobDir("Child A");
  assert.equal(run.count().calls, 2);

  const settled = run.next((event) => event.type === "agent_settled");
  const cleared = run.next((event) => event.type === "extension_ui_request" &&
    event.method === "setWidget" && event.widgetKey === "parent-task" && !("widgetLines" in event));
  await run.stop();
  await settled;
  assert.equal(run.readJob(dir).state, "aborted");
  const notices = run.ui("notify").map((event) => event.message);
  assert(notices.some((message) => /Parent task stopped; owned children=1/.test(message)), JSON.stringify(notices));
  await cleared;
  assert.equal((await run.command("get_state")).isStreaming, false);
  assert.equal(run.count().calls, 2, "stop adds no provider turn");
});

test("installed Pi reports an unconfirmed stop without clearing protection into false success", { timeout: 40000 }, async (t) => {
  const run = await rpcRun(t, { kind: "stop", executionActive: true });
  const waiting = run.next((event) => event.type === "extension_ui_request" && event.method === "setWidget" &&
    Array.isArray(event.widgetLines) && event.widgetLines.some((line) => line.includes("Child A")));
  await run.start("Delegate one child.");
  await waiting;
  const dir = await run.jobDir("Child A");
  const id = run.jobId(dir);

  const settled = run.next((event) => event.type === "agent_settled");
  await run.stop();
  await settled;
  assert.equal(run.readJob(dir).state, "aborted");
  const warnings = run.ui("notify").filter((event) => event.notifyType === "warning").map((event) => event.message);
  assert(warnings.some((message) => /stop unconfirmed/.test(message) && message.includes(id)), JSON.stringify(warnings));
  const widgets = run.ui("setWidget").filter((event) => event.widgetKey === "parent-task");
  const last = widgets.at(-1);
  assert(Array.isArray(last.widgetLines), "the warning widget stays visible");
  const text = last.widgetLines.join("\n");
  assert.match(text, /stop unconfirmed/);
  assert.match(text, /protection retained/);
  assert(text.includes(id), text);
  assert.equal((await run.command("get_state")).isStreaming, false);
  assert.equal(run.count().calls, 2);
});

function wiringDriverSource(root, body) {
  return `
import * as fs from "node:fs";
import * as path from "node:path";
import assert from "node:assert/strict";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createMultiAgent } from ${JSON.stringify(INDEX_PATH)};
const root = ${JSON.stringify(root)};
const output = ${JSON.stringify(path.join(root, "result.json"))};
const save = (value) => fs.writeFileSync(output, JSON.stringify(value));
const now = "2026-01-01T00:00:00.000Z";
const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 };
const tick = () => new Promise((resolve) => setImmediate(resolve));
const flush = async () => { await tick(); await tick(); };
const finalTurn = (overrides = {}) => ({
  message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Parent answer" }] },
  outcome: "completed",
  context: { pendingMessages: [] },
  ...overrides,
});
const withTimeout = (promise, label) => Promise.race([
  promise,
  new Promise((_, reject) => setTimeout(() => reject(new Error("timeout: " + label)), 4000)),
]);
function baseSnapshot(id, options = {}) {
  const aliveAt = new Date().toISOString();
  const job = {
    version: 1, id, agent: options.agent ?? "scout", mode: "research", model: "test/model",
    task: options.task ?? "child", summary: options.summary ?? id,
    state: options.state ?? "running", cwd: root, sourceRoot: root,
    jobDir: path.join(root, "fixture-jobs", id), sessionDir: path.join(root, "fixture-jobs", id, "sessions"),
    createdAt: now, updatedAt: aliveAt,
    ...(options.interruptCapability ? { interruptCapability: 1 } : {}),
  };
  return {
    job,
    live: { jobId: id, state: job.state, updatedAt: aliveAt, lastEventAt: aliveAt, activitySeq: 0, activity: "working", usage: zero },
    elapsedMs: 0, supervisorIdentity: "unverified", childIdentity: "dead",
    pendingApprovals: [],
    execution: options.execution ?? { state: options.interruptCapability ? "unverified" : "legacy" },
  };
}
function harness(options = {}) {
  const tools = new Map();
  const commands = new Map();
  const handlers = new Map();
  const ui = { status: [], widgets: [], notices: [] };
  const sent = [];
  const scheduled = [];
  const snapshots = new Map();
  const interrupts = [];
  let starts = 0;
  let releaseGate;
  let signalGateEntered;
  const gate = options.gated ? new Promise((resolve) => { releaseGate = resolve; }) : undefined;
  const gateEntered = options.gated ? new Promise((resolve) => { signalGateEntered = resolve; }) : undefined;
  const manager = SessionManager.inMemory(root);
  const controller = new AbortController();
  const ctx = {
    cwd: root, hasUI: true, mode: "rpc", isIdle: () => true, hasPendingMessages: () => false,
    signal: controller.signal,
    model: { provider: "test", id: "parent" },
    modelRegistry: { find(provider, id) { return { provider, id, reasoning: false }; } },
    sessionManager: manager,
    ui: {
      setStatus(key, text) { ui.status.push({ key, text }); },
      setWidget(key, lines, placement) { ui.widgets.push({ key, lines, placement }); },
      notify(message, level) { ui.notices.push({ message, level }); },
      async editor(_title, prefill) { return prefill; },
      async select() { return "Approve this task"; },
      async confirm() { return true; },
    },
  };
  const api = {
    on(name, handler) { handlers.set(name, [...(handlers.get(name) ?? []), handler]); },
    registerTool(tool) { tools.set(tool.name, tool); },
    registerCommand(name, command) { commands.set(name, command); },
    appendEntry(type, data) { manager.appendCustomEntry(type, data); },
    sendMessage(message) { sent.push(message); },
    sendUserMessage(message) { sent.push(message); },
  };
  createMultiAgent(api, {
    findAgent(agent) {
      return { name: agent, description: "fixture", systemPrompt: "fixture", filePath: "fixture" };
    },
    async startJob(startOptions) {
      if (gate) { signalGateEntered(); await gate; }
      await startOptions.beforeDispatch();
      const snapshot = baseSnapshot(startOptions.id, {
        ...(options.snapshotOptions ?? {}),
        agent: startOptions.task.agent,
        task: startOptions.task.task,
        summary: startOptions.task.summary,
      });
      snapshots.set(snapshot.job.id, snapshot);
      starts += 1;
      return snapshot;
    },
  }, {
    schedule(callback) { scheduled.push(callback); return callback; },
    cancelSchedule() {},
    snapshots: async (ids) => ids.map((id) => snapshots.get(id)).filter(Boolean),
    parentTask: {
      getJobSnapshot: async (id) => {
        if (!snapshots.has(id)) throw new Error("Unknown subagent job: " + id);
        return snapshots.get(id);
      },
      interruptJob: async (id) => {
        interrupts.push(id);
        const snapshot = snapshots.get(id);
        if (snapshot) snapshot.job.state = "aborted";
      },
      abortJob: async (id) => { interrupts.push("abort:" + id); },
      cooperativeMs: 3,
      pollMs: 0,
      sleep: async () => { await tick(); },
    },
  });
  const invoke = async (name, event, target = ctx) => {
    let value;
    for (const handler of handlers.get(name) ?? []) {
      const next = await handler(event, target);
      if (next !== undefined) value = next;
    }
    return value;
  };
  const callTool = (name, input, signal) => tools.get(name).execute("call", input, signal, undefined, ctx);
  return { tools, commands, handlers, ui, sent, scheduled, snapshots, interrupts, ctx, controller, manager, invoke, callTool,
    gateEntered, release() { releaseGate?.(); }, abort() { controller.abort(); }, startCount: () => starts };
}
export default function() {}
const watchdog = setTimeout(() => { save({ error: "driver watchdog timeout" }); process.exit(2); }, 20000);
process.on("unhandledRejection", (error) => {
  save({ error: "unhandled rejection: " + String((error && error.stack) || error) });
  process.exit(2);
});
try {
  ${body}
  clearTimeout(watchdog);
  save({ ok: true });
  process.exit(0);
} catch (error) {
  clearTimeout(watchdog);
  save({ error: String((error && error.stack) || error) });
  process.exit(2);
}
`;
}

function runWiringDriver(t, body) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-parent-wiring-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const agentDir = path.join(root, "agent");
  fs.mkdirSync(agentDir, { recursive: true });
  writeSettings(agentDir);
  const driver = path.join(root, "driver.ts");
  fs.writeFileSync(driver, wiringDriverSource(root, body));
  const result = spawnSync("pi", ["--mode", "rpc", "--no-session", "--no-extensions", "--extension", driver,
    "--no-skills", "--no-prompt-templates", "--no-context-files", "--no-mcp"], {
    env: testChildEnv({ PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1" }),
    input: "",
    encoding: "utf8",
    timeout: 60_000,
    killSignal: "SIGKILL",
  });
  assert.equal(result.error, undefined, String(result.error));
  const file = path.join(root, "result.json");
  assert.equal(fs.existsSync(file), true, result.stderr || result.stdout || "driver wrote no result");
  const evidence = JSON.parse(fs.readFileSync(file, "utf8"));
  if (evidence.error) throw new Error(evidence.error);
  assert.equal(result.status, 0, result.stderr || result.stdout);
}

test("index wiring keeps a pending-only launch open and never settles it silently", async (t) => {
  runWiringDriver(t, `
  const h = harness({ gated: true });
  const startPromise = h.callTool("subagent_start", { agent: "scout", task: "Pending child", summary: "Pending child", model: "test/model" });
  await h.gateEntered;
  let resolved = false;
  const settlePromise = h.invoke("turn_end", finalTurn()).then((value) => { resolved = true; return value; });
  await flush();
  assert.equal(resolved, false, "a pending-only launch must keep settlement open");
  const startsBefore = h.startCount();
  h.release();
  const outcome = await settlePromise;
  assert.equal(resolved, true);
  assert.equal(outcome && outcome.continue, true);
  assert.equal(h.startCount(), startsBefore + 1);
  const started = await startPromise;
  assert.equal(started.details.jobs.length, 1);
  await h.commands.get("agent-wait").handler("status", h.ctx);
  assert.match(h.ui.notices.at(-1).message, /Parent task running; children=1; pending=0/);
  `);
});

test("index wiring keeps a terminal label with live execution open until its stop is verified", async (t) => {
  runWiringDriver(t, `
  const h = harness();
  const started = await h.callTool("subagent_start", { agent: "scout", task: "Live child", summary: "Live child", model: "test/model" });
  const id = started.details.jobs[0].job.id;
  const snapshot = h.snapshots.get(id);
  snapshot.job.state = "failed";
  snapshot.job.interruptCapability = 1;
  snapshot.execution = { state: "unverified" };
  let resolved = false;
  const settlePromise = h.invoke("turn_end", finalTurn()).then((value) => { resolved = true; return value; });
  await flush();
  assert.equal(resolved, false, "a terminal label with live execution must not settle");
  snapshot.execution = { state: "stopped" };
  snapshot.interruption = { state: "confirmed" };
  const outcome = await settlePromise;
  assert.equal(outcome && outcome.continue, true);
  assert.equal(outcome.entries[0].details.observation.reason, "terminal");
  assert.match(JSON.stringify(outcome.entries[0].details.observation), /failed/);
  `);
});

test("index wiring drains owned children on a fatal settle error and leaves normal settles alone", async (t) => {
  runWiringDriver(t, `
  const h = harness();
  const started = await h.callTool("subagent_start", { agent: "scout", task: "Fatal child", summary: "Fatal child", model: "test/model" });
  const id = started.details.jobs[0].job.id;
  assert.equal(await h.invoke("agent_before_settle", { outcome: "completed" }), undefined);
  assert.equal(await h.invoke("agent_before_settle", {}), undefined);
  assert.deepEqual(h.interrupts, [], "a non-fatal settle never stops owned children");
  assert.equal(h.snapshots.get(id).job.state, "running");
  const fatal = await h.invoke("agent_before_settle", { outcome: "error" });
  assert.equal(fatal, undefined, "fatal cleanup returns no continuation");
  assert.deepEqual(h.interrupts, [id], "fatal cleanup drains the owned child");
  assert.equal(h.snapshots.get(id).job.state, "aborted");
  assert.equal(h.ui.widgets.at(-1).lines, undefined, "a verified stop clears the live UI");
  assert.match(h.ui.notices.at(-1).message, /Parent task stopped; owned children=1/);
  await h.commands.get("agent-wait").handler("status", h.ctx);
  assert.match(h.ui.notices.at(-1).message, /Parent task stopped; children=1/);
  `);
});

test("index wiring ignores ordinary, non-final, tool-call and queued turns", async (t) => {
  runWiringDriver(t, `
  const h = harness();
  const started = await h.callTool("subagent_start", { agent: "scout", task: "Guarded child", summary: "Guarded child", model: "test/model" });
  const id = started.details.jobs[0].job.id;
  assert.equal(await h.invoke("turn_end", finalTurn({ message: { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "call-1", name: "subagent", arguments: {} }] } })), undefined);
  assert.equal(await h.invoke("turn_end", finalTurn({ message: { role: "assistant", stopReason: "aborted", content: [] } })), undefined);
  assert.equal(await h.invoke("turn_end", finalTurn({ outcome: "aborted" })), undefined);
  assert.equal(await h.invoke("turn_end", finalTurn({ context: { pendingMessages: [{ id: "queued-1" }] } })), undefined);
  h.ctx.hasPendingMessages = () => true;
  assert.equal(await h.invoke("turn_end", finalTurn()), undefined);
  h.ctx.hasPendingMessages = () => false;
  assert.equal(await h.invoke("turn_end", { message: { role: "user", content: [] }, outcome: "completed" }), undefined);
  assert.deepEqual(h.interrupts, [], "non-terminal turns never stop owned children");
  assert.equal(h.snapshots.get(id).job.state, "running");
  await h.commands.get("agent-wait").handler("status", h.ctx);
  assert.match(h.ui.notices.at(-1).message, /Parent task running; children=1/);
  `);
});

test("index wiring stops a held pending wait when the run signal aborts", async (t) => {
  runWiringDriver(t, `
  const h = harness({ gated: true });
  const startPromise = h.callTool("subagent_start", { agent: "scout", task: "Abort child", summary: "Abort child", model: "test/model" }).then(
    () => "started",
    (error) => String(error && error.message),
  );
  await h.gateEntered;
  let resolved = false;
  const settlePromise = h.invoke("turn_end", finalTurn()).then((value) => { resolved = true; return value; });
  await flush();
  assert.equal(resolved, false, "the pending-only hold keeps the run open");
  h.abort();
  await flush();
  h.release();
  const outcome = await settlePromise;
  assert.equal(resolved, true);
  assert.equal(outcome, undefined, "an aborted hold returns no continuation");
  assert.match(await startPromise, /Parent task stop fenced this child dispatch/);
  assert.deepEqual(h.interrupts, [], "a fenced launch owns no child to stop");
  assert.equal(h.startCount(), 0);
  assert.equal(h.ui.widgets.at(-1).lines, undefined, "the aborted task clears the live UI");
  assert.match(h.ui.notices.at(-1).message, /Parent task stopped; owned children=0/);
  `);
});

test("index stop covers every owned child and reports an unconfirmed stop truthfully", async (t) => {
  runWiringDriver(t, `
  const h = harness({ snapshotOptions: { interruptCapability: true } });
  const ids = [];
  for (const summary of ["Child A", "Child B", "Child C"]) {
    const started = await h.callTool("subagent_start", { agent: "scout", task: summary, summary, model: "test/model" });
    ids.push(started.details.jobs[0].job.id);
  }
  const waitPromise = h.callTool("subagent", { action: "wait", jobId: ids[0] });
  await flush();
  await h.commands.get("agent-wait").handler("cancel", h.ctx);
  await assert.rejects(waitPromise, /Parent task stopped/);
  const stopped = h.interrupts.filter((entry) => !String(entry).startsWith("abort:")).sort();
  assert.deepEqual(stopped, [...ids].sort(), "stop covers every owned child, not only the observed one");
  await h.commands.get("agent-wait").handler("status", h.ctx);
  const statusText = h.ui.notices.at(-1).message;
  assert.match(statusText, /stop unconfirmed/);
  for (const id of ids) assert(statusText.includes(id), statusText);
  const warning = h.ui.widgets.at(-1);
  assert(Array.isArray(warning.lines));
  assert.match(warning.lines.join("\\n"), /protection retained/);
  `);
});

test("index wiring retains the owned group through steering, progress and a normal settle", async (t) => {
  runWiringDriver(t, `
  const h = harness();
  await h.callTool("subagent_start", { agent: "scout", task: "Steer child", summary: "Steer child", model: "test/model" });
  await h.invoke("before_agent_start", { messageType: "user" });
  await h.invoke("agent_start", {});
  await h.invoke("turn_end", { message: { role: "assistant", stopReason: "stop" } });
  await h.invoke("agent_settled", { aborted: false });
  assert.deepEqual(h.interrupts, [], "steering and a normal settle must not stop owned children");
  await h.commands.get("agent-wait").handler("status", h.ctx);
  const statusText = h.ui.notices.at(-1).message;
  assert.match(statusText, /Parent task running; children=1/);
  assert(statusText.includes("Steer child"), statusText);
  const empty = harness();
  await empty.invoke("agent_start", {});
  await empty.invoke("agent_settled", { aborted: false });
  assert.deepEqual(empty.ui.notices, [], "an ordinary turn without children publishes no parent-task notice");
  assert.deepEqual(empty.ui.widgets, []);
  `);
});

test("index wiring fences a fresh launch that is still pending when the parent stops", async (t) => {
  runWiringDriver(t, `
  const h = harness({ gated: true });
  const startPromise = h.callTool("subagent_start", { agent: "scout", task: "Pending race", summary: "Pending race", model: "test/model" });
  await h.gateEntered;
  let stopped = false;
  const stopPromise = h.commands.get("agent-wait").handler("cancel", h.ctx).then(() => { stopped = true; });
  await flush();
  assert.equal(stopped, false, "stop waits for the pending dispatch fence");
  h.release();
  await assert.rejects(startPromise, /Parent task stop fenced this child dispatch/);
  await stopPromise;
  await h.commands.get("agent-wait").handler("status", h.ctx);
  assert.match(h.ui.notices.at(-1).message, /Parent task stopped; children=0; pending=0/);
  assert.equal(h.startCount(), 0);
  `);
});

test("index wiring fences a continuation that is still pending when the parent stops", async (t) => {
  runWiringDriver(t, `
  const h = harness({ gated: true });
  const sourceDir = path.join(root, "agent", "subagent-sessions", "legacy-source");
  const sessionDir = path.join(sourceDir, "sessions");
  fs.mkdirSync(sessionDir, { recursive: true });
  const sessionPath = path.join(sessionDir, "session.jsonl");
  const usage = { input: 3, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 5, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  const entries = [
    { type: "session", version: 3, id: "legacy-source", timestamp: now, cwd: root },
    { type: "model_change", id: "model", parentId: null, timestamp: now, provider: "fixture", modelId: "exact" },
    { type: "thinking_level_change", id: "thinking", parentId: "model", timestamp: now, thinkingLevel: "off" },
    { type: "message", id: "question", parentId: "thinking", timestamp: now, message: { role: "user", content: "Task: OLD", timestamp: 1 } },
    { type: "message", id: "answer", parentId: "question", timestamp: now, message: { role: "assistant", content: [{ type: "text", text: "OLD ANSWER" }], provider: "fixture", model: "exact", api: "openai-completions", thinkingLevel: "off", stopReason: "stop", usage, timestamp: 2 } },
  ];
  fs.writeFileSync(sessionPath, entries.map((entry) => JSON.stringify(entry)).join("\\n") + "\\n");
  fs.writeFileSync(path.join(sourceDir, "job.json"), JSON.stringify({ version: 1, id: "legacy-source", agent: "scout", mode: "research", model: "fixture/exact", thinking: "off", task: "OLD", summary: "Old task", state: "completed", cwd: root, sourceRoot: root, jobDir: sourceDir, sessionDir, sessionPath, createdAt: now, updatedAt: now, endedAt: now }));
  fs.writeFileSync(path.join(sourceDir, "live.json"), JSON.stringify({ jobId: "legacy-source", state: "completed", updatedAt: now, lastEventAt: now, activitySeq: 0, activity: "completed", usage: zero }));
  fs.writeFileSync(path.join(sourceDir, "activity.jsonl"), "");
  h.manager.appendMessage({ role: "toolResult", toolCallId: "legacy", toolName: "subagent_start", content: [], isError: false, timestamp: 1, details: { action: "start", jobs: [{ job: { id: "legacy-source", agent: "scout", state: "completed", mode: "research", cwd: root } }] } });
  const followupPromise = h.callTool("subagent_followup", { jobId: "legacy-source", task: "NEW TASK", summary: "Follow up" });
  await withTimeout(Promise.race([
    h.gateEntered,
    followupPromise.then(() => { throw new Error("follow-up resolved without reaching the dispatch gate"); }),
  ]), "continuation dispatch gate");
  let stopped = false;
  const stopPromise = h.commands.get("agent-wait").handler("cancel", h.ctx).then(() => { stopped = true; });
  await flush();
  assert.equal(stopped, false, "continuation stop waits for the pending dispatch fence");
  h.release();
  await assert.rejects(followupPromise, /Parent task stop fenced this child dispatch/);
  await stopPromise;
  await h.commands.get("agent-wait").handler("status", h.ctx);
  assert.match(h.ui.notices.at(-1).message, /Parent task stopped; children=0; pending=0/);
  assert.equal(h.startCount(), 0);
  `);
});

test("index wiring keeps a cancellable navigation prehook from stopping owned work", async (t) => {
  runWiringDriver(t, `
  const h = harness();
  const started = await withTimeout(h.callTool("subagent_start", { agent: "scout", task: "Nav child", summary: "Nav child", model: "test/model" }), "nav launch");
  const id = started.details.jobs[0].job.id;
  await withTimeout(h.invoke("session_before_switch", {}), "session_before_switch");
  assert.deepEqual(h.interrupts, [], "a cancellable switch prehook must not stop owned work");
  await withTimeout(h.commands.get("agent-wait").handler("status", h.ctx), "status after prehook");
  assert.match(h.ui.notices.at(-1).message, /Parent task running; children=1/);
  await withTimeout(h.invoke("session_tree", {}), "session_tree");
  assert(h.interrupts.includes(id), JSON.stringify(h.interrupts));
  assert.equal(h.ui.widgets.at(-1).lines, undefined, "a confirmed transition clears the live UI");
  assert.match(h.ui.notices.map((entry) => entry.message).join("\\n"), /Parent task stopped; owned children=1/);
  await h.commands.get("agent-wait").handler("status", h.ctx);
  assert.match(h.ui.notices.at(-1).message, /Parent task stopped; children=1/);
  `);
});

test("index wiring never wakes an idle model from a legacy detached wait registration", async (t) => {
  runWiringDriver(t, `
  const h = harness();
  const registration = { version: 1, token: "legacy-token", toolCallId: "legacy-call", jobIds: ["legacy-job"], stallSeconds: 600, baseline: { terminal: "", approval: "", receipts: [{ jobId: "legacy-job", fingerprint: "a".repeat(64) }] } };
  h.manager.appendMessage({ role: "assistant", content: [{ type: "toolCall", id: "legacy-call", name: "subagent", arguments: { action: "wait", jobId: "legacy-job" } }], provider: "test", model: "parent", api: "openai-completions", stopReason: "toolUse", timestamp: 1 });
  h.manager.appendMessage({ role: "toolResult", toolCallId: "legacy-call", toolName: "subagent", content: [{ type: "text", text: "legacy wait" }], isError: false, timestamp: 2, details: { action: "wait", jobs: [], waitRegistration: registration } });
  assert(h.manager.getBranch().some((entry) => entry.message?.details?.waitRegistration), "fixture recorded the legacy registration");
  await h.invoke("session_start", {});
  await h.invoke("before_agent_start", { messageType: "user" });
  await h.invoke("agent_start", {});
  await flush();
  assert.equal(h.scheduled.length, 0, "a legacy registration must not schedule a detached observer");
  assert.equal(h.sent.length, 0, "a legacy registration must not wake the model");
  assert.deepEqual(h.manager.getBranch().filter((entry) => entry.customType === "multi-agent-wait-wake" || (entry.type === "custom" && entry.customType === "multi-agent-wait")), []);
  assert.deepEqual(h.interrupts, []);
  `);
});

test("live TUI widget filters completed siblings and fits narrow Chinese terminal widths", async (t) => {
  runWiringDriver(t, `
  const { visibleWidth } = await import("@earendil-works/pi-tui");
  const h = harness();
  const first = await h.callTool("subagent_start", { agent: "scout", task: "Done", summary: "Completed sibling", model: "test/model" });
  const second = await h.callTool("subagent_start", { agent: "scout", task: "Current", summary: "核验中文标题与窄终端展示".repeat(8), model: "test/model" });
  h.snapshots.get(first.details.jobs[0].job.id).job.state = "completed";
  h.ctx.mode = "tui";
  await h.invoke("agent_settled", { aborted: false });
  const widget = h.ui.widgets.at(-1);
  assert.equal(typeof widget.lines, "function");
  assert.deepEqual(widget.placement, { placement: "aboveEditor" });
  const theme = { fg: (_name, text) => text, bold: text => text };
  const component = widget.lines(undefined, theme);
  for (const width of [1, 8, 24, 40, 80]) {
    const lines = component.render(width);
    assert(lines.every(line => visibleWidth(line) <= width), JSON.stringify({ width, lines }));
    assert(!lines.join(" ").includes("Completed sibling"));
  }
  assert.match(component.render(100)[0], /1 active/);
  assert.ok(!h.ui.status.at(-1).text.includes("children="));
  h.snapshots.get(second.details.jobs[0].job.id).job.state = "completed";
  await h.invoke("agent_settled", { aborted: false });
  assert.equal(h.ui.widgets.at(-1).lines, undefined);
  assert.equal(h.ui.status.at(-1).text, undefined);
  `);
});
