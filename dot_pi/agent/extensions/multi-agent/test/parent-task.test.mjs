import assert from "node:assert/strict";
import test from "node:test";
import {
  ParentTaskCoordinator,
  ParentTaskView,
  formatParentTaskStatus,
  formatParentTaskWarning,
} from "../parent-task.mjs";

function snapshot(id, state = "running", extra = {}) {
  return {
    job: { id, agent: "scout", summary: `job ${id}`, state, interruptCapability: 1, updatedAt: new Date(0).toISOString() },
    live: { activity: state === "running" ? "working" : state, lastEventAt: new Date(0).toISOString() },
    execution: { state: state === "running" ? "live" : "stopped" },
    pendingApprovals: [],
    ...extra,
  };
}

test("pending launch observation reacts to abort without consuming launch ownership", async () => {
  const coordinator = new ParentTaskCoordinator();
  const task = coordinator.begin("pending-abort");
  const token = coordinator.registerPending({ role: "scout" });
  const controller = new AbortController();
  const waiting = coordinator.waitForPending(task, controller.signal).then(
    () => "resolved",
    () => "aborted",
  );
  controller.abort();
  try {
    const result = await Promise.race([
      waiting,
      new Promise(resolve => setImmediate(() => resolve("still waiting"))),
    ]);
    assert.equal(result, "aborted");
    assert.equal(task.pending.size, 1, "only the launch owner may release its token");
  } finally {
    coordinator.releasePending(token);
    await waiting;
  }
});

test("parent task keeps a late committed launch in the stop cascade", async () => {
  let now = 0;
  let current = snapshot("late");
  const calls = [];
  const coordinator = new ParentTaskCoordinator({
    now: () => now,
    sleep: async () => { now += 31_000; },
    cooperativeMs: 30_000,
    interruptJob: async id => { calls.push(`interrupt:${id}`); },
    abortJob: async id => { calls.push(`abort:${id}`); current = snapshot(id, "aborted"); },
    getJobSnapshot: async () => current,
  });
  coordinator.begin("session:1");
  const token = coordinator.registerPending({ role: "implementer", summary: "late dispatch" });
  const stopping = coordinator.stop("user abort");
  coordinator.commit(token, current);
  const result = await stopping;
  assert.deepEqual(calls, ["interrupt:late", "abort:late"]);
  assert.equal(result.state, "stopped");
  assert.equal(coordinator.hasActiveChildren(result.jobs), false);
});

test("parent task normal wait has no deadline and returns only on an actionable child event", async () => {
  let waits = 0;
  const running = snapshot("wait");
  const completed = snapshot("wait", "completed");
  const coordinator = new ParentTaskCoordinator({
    sleep: async () => { waits += 1; },
  });
  coordinator.begin("session:2");
  const result = await coordinator.waitForEvent({
    jobIds: ["wait"],
    initialSnapshots: [running],
    stallSeconds: 0,
    refresh: async () => (waits < 3 ? [running] : [completed]),
  });
  assert.equal(waits, 3);
  assert.equal(result.reason, "terminal");
  assert.equal(result.waitSeconds, 0);
});

test("parent task status remains bounded and labels approval and uncertain stop state", () => {
  const coordinator = new ParentTaskCoordinator({ now: () => 0 });
  const task = coordinator.begin("session:3");
  const text = formatParentTaskStatus(task, [snapshot("approval", "running", {
    pendingApprovals: [{ id: "approval-1" }],
    interruption: { state: "unconfirmed" },
  })], 10_000);
  assert.match(text, /Parent task running/);
  assert.match(text, /approval pending/);
  assert.ok(text.length < 600);
});

test("parent wait_many ignores an initial completed sibling until the running sibling completes", async () => {
  let turns = 0;
  const completed = snapshot("a", "completed");
  const running = snapshot("b");
  const coordinator = new ParentTaskCoordinator({ sleep: async () => { turns += 1; } });
  coordinator.begin("session:4");
  const result = await coordinator.waitForEvent({
    jobIds: ["a", "b"], initialSnapshots: [completed, running], stallSeconds: 0,
    refresh: async () => turns < 3 ? [completed, running] : [completed, snapshot("b", "completed")],
  });
  assert.equal(turns, 3);
  assert.equal(result.reason, "terminal");
});

test("parent status never includes raw activity or tool arguments", () => {
  const coordinator = new ParentTaskCoordinator({ now: () => 0 });
  const task = coordinator.begin("session:5");
  const text = formatParentTaskStatus(task, [snapshot("private", "running", {
    live: { activity: "bash curl --header PRIVATE_TOKEN=secret", lastEventAt: new Date(0).toISOString(), currentTool: { name: "bash", arguments: { command: "PRIVATE_TOKEN=secret" } } },
  })], 1_000);
  assert.doesNotMatch(text, /PRIVATE_TOKEN|secret|curl/);
  assert.match(text, /tool=bash/);
});

test("a terminal child label with unproven execution keeps the parent observation open", async () => {
  let polls = 0;
  const live = snapshot("terminal-live", "failed", { interruption: { state: "unconfirmed" } });
  live.job.interruptCapability = 1;
  live.execution = { state: "unconfirmed" };
  const stopped = { ...snapshot("terminal-live", "failed"), job: { ...live.job }, execution: { state: "stopped" }, interruption: { state: "confirmed" } };
  const coordinator = new ParentTaskCoordinator({ now: () => 0, sleep: async () => { polls += 1; } });
  coordinator.begin("session:6");
  const result = await coordinator.waitForEvent({
    jobIds: ["terminal-live"],
    initialSnapshots: [live],
    stallSeconds: 0,
    refresh: async () => (polls < 3 ? [live] : [stopped]),
  });
  assert.equal(polls, 3);
  assert.equal(result.reason, "terminal");
  assert.equal(result.snapshots[0].execution.state, "stopped");
});

test("parent completion retains an owned child until its execution stop is verified", () => {
  const coordinator = new ParentTaskCoordinator({ now: () => 0 });
  coordinator.begin("session:7");
  const token = coordinator.registerPending({ role: "scout" });
  const live = snapshot("owned-completion", "failed");
  live.job.interruptCapability = 1;
  live.execution = { state: "unconfirmed" };
  coordinator.commit(token, live);
  assert.equal(coordinator.complete().state, "running");
  assert.equal(coordinator.complete([{ ...live, execution: { state: "stopped" } }]).state, "completed");
});

test("parent view clears live keys only after a confirmed stop and keeps a bounded warning otherwise", () => {
  const calls = [];
  const notices = [];
  const ctx = { ui: {
    setStatus: (key, text) => calls.push({ kind: "status", key, text }),
    setWidget: (key, lines) => calls.push({ kind: "widget", key, lines }),
    notify: (message, level) => notices.push({ message, level }),
  } };
  const view = new ParentTaskView();
  const coordinator = new ParentTaskCoordinator({ now: () => 0 });
  const task = coordinator.begin("session:8");
  view.update(ctx, task, [snapshot("visible", "running")]);
  assert(calls.some(call => call.kind === "widget" && call.lines.length > 1));

  calls.length = 0;
  view.finish(ctx, task, { state: "unconfirmed", jobs: [Object.assign(snapshot("live-child", "failed"), { job: { ...snapshot("live-child", "failed").job, interruptCapability: 1 }, execution: { state: "unconfirmed" } })], unknownJobIds: [] });
  assert.equal(calls.some(call => call.kind === "widget" && call.lines === undefined), false);
  const warning = calls.find(call => call.kind === "widget").lines.join("\n");
  assert.match(warning, /stop unconfirmed/);
  assert.match(warning, /live-child/);
  assert.match(warning, /protection retained/);
  assert.equal(notices.at(-1).level, "warning");
  assert.ok(warning.length < 600);

  calls.length = 0;
  view.finish(ctx, task, { state: "stopped", jobs: [], reason: "user stop" });
  assert.deepEqual(calls.map(call => call.kind), ["status", "widget"]);
  assert.equal(calls[0].text, undefined);
  assert.equal(calls[1].lines, undefined);
  assert.match(notices.at(-1).message, /Parent task stopped/);
  assert.equal(notices.at(-1).level, "info");
});

test("parent warning lists unknown job IDs instead of claiming success", () => {
  const lines = formatParentTaskWarning(undefined, [], ["unknown-1"]);
  assert.match(lines, /unknown-1/);
  assert.match(lines, /protection retained/);
  assert.ok(lines.length < 500);
});

test("a retained unconfirmed stop closes new launches until a retry proves execution stopped", async () => {
  const live = snapshot("retry-child", "failed");
  live.job.interruptCapability = 1;
  live.execution = { state: "unverified" };
  let current = live;
  let now = 0;
  const coordinator = new ParentTaskCoordinator({
    now: () => now,
    sleep: async () => { now += 10; },
    cooperativeMs: 20,
    interruptJob: async () => {},
    abortJob: async () => {},
    getJobSnapshot: async () => current,
  });
  coordinator.begin("session:retry");
  const token = coordinator.registerPending({ role: "scout" });
  coordinator.commit(token, live);
  const first = await coordinator.stop("user stop");
  assert.equal(first.state, "unconfirmed");
  assert.deepEqual(first.unknownJobIds, []);
  assert.throws(() => coordinator.registerPending({ role: "scout" }), /unconfirmed|closed/);

  current = { ...live, execution: { state: "stopped" }, interruption: { state: "confirmed" } };
  const second = await coordinator.stop("retry stop");
  assert.equal(second.state, "stopped");
  coordinator.begin("session:retry-2");
  const retryToken = coordinator.registerPending({ role: "scout" });
  assert.ok(retryToken);
  coordinator.releasePending(retryToken);
});
