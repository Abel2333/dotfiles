import assert from "node:assert/strict";
import test from "node:test";
import { ParentTaskCoordinator, ParentTaskView } from "../parent-task.mjs";

const snapshot = (
  id,
  state = "running",
  execution = state === "running" ? "live" : "stopped",
) => ({
  job: {
    id,
    agent: "reviewer",
    summary: `Task ${id}`,
    state,
    interruptCapability: 1,
  },
  execution: { state: execution },
  live: { currentTool: { name: "read" } },
  pendingApprovals: [],
});
function setup() {
  const coordinator = new ParentTaskCoordinator({ now: () => 0 });
  const task = coordinator.begin("fixture");
  const calls = [];
  const ctx = {
    mode: "rpc",
    ui: {
      setWidget: (key, lines, options) =>
        calls.push({ type: "widget", key, lines, options }),
      setStatus: (key, text) => calls.push({ type: "status", key, text }),
    },
  };
  const attach = (row) =>
    coordinator.commit(
      coordinator.registerPending({ role: row.job.agent }),
      row,
    );
  return { coordinator, task, calls, ctx, attach, view: new ParentTaskView() };
}

test("live panel excludes completed history from both rows and active counts", () => {
  const f = setup();
  const rows = [
    snapshot("old-a", "completed"),
    snapshot("old-b", "failed"),
    snapshot("old-c", "aborted"),
    snapshot("live"),
  ];
  rows.forEach(f.attach);
  f.view.update(f.ctx, f.task, rows);
  const panel = f.calls.find((x) => x.type === "widget").lines.join("\n");
  assert.match(panel, /1 active/);
  assert.match(panel, /Task live/);
  assert.doesNotMatch(
    panel,
    /Task old|completed|failed|aborted|children=|activity-age=|elapsed=/,
  );
  assert.equal(
    f.task.jobs.size,
    4,
    "display filtering must not delete ownership/history",
  );
  assert.ok(f.calls.find((x) => x.type === "status").text.length < 35);
});

test("finishing the last child clears the live panel before parent settlement", () => {
  const f = setup();
  f.attach(snapshot("child"));
  f.view.update(f.ctx, f.task, [snapshot("child", "completed")]);
  assert.equal(f.task.state, "running");
  assert.deepEqual(
    f.calls.map((x) => (x.type === "widget" ? x.lines : x.text)),
    [undefined, undefined],
  );
});

test("fresh completion remains cached across a later sibling-only refresh", () => {
  const f = setup();
  f.attach(snapshot("first"));
  f.attach(snapshot("second"));
  f.coordinator.mergeSnapshots([snapshot("first", "completed")]);
  const rows = f.coordinator.mergeSnapshots([snapshot("second")]);
  assert.equal(rows.find((x) => x.job.id === "first").job.state, "completed");
  f.view.update(f.ctx, f.task, rows);
  assert.doesNotMatch(
    f.calls.find((x) => x.type === "widget").lines.join("\n"),
    /Task first/,
  );
});

test("filtering precedes the row cap and overflow counts only unfinished tasks", () => {
  const f = setup();
  const rows = [];
  for (let i = 0; i < 10; i++) rows.push(snapshot(`done${i}`, "completed"));
  for (let i = 0; i < 7; i++) rows.push(snapshot(`live${i}`));
  rows.forEach(f.attach);
  f.view.update(f.ctx, f.task, rows);
  const lines = f.calls.find((x) => x.type === "widget").lines;
  assert.match(lines[0], /7 active/);
  assert.match(lines.join("\n"), /Task live/);
  assert.match(lines.at(-1), /3 more/);
  assert.ok(lines.length <= 6);
  assert.doesNotMatch(lines.join("\n"), /done/);
});

test("unconfirmed execution and approval remain visible; settled stale approvals do not", () => {
  const f = setup();
  const unconfirmed = snapshot("uncertain", "failed", "unconfirmed");
  const approval = {
    ...snapshot("approval"),
    pendingApprovals: [{ id: "request" }],
  };
  const done = {
    ...snapshot("done", "completed"),
    pendingApprovals: [{ id: "old-request" }],
  };
  const rows = [done, approval, unconfirmed];
  rows.forEach(f.attach);
  f.view.update(f.ctx, f.task, rows);
  const panel = f.calls.find((x) => x.type === "widget").lines.join("\n");
  assert.match(panel, /2 active/);
  assert.match(panel, /needs approval/);
  assert.match(panel, /execution unconfirmed/);
  assert.doesNotMatch(panel, /Task done/);
});

test("pending-only launch stays visible and disappears when its token is released", () => {
  const f = setup();
  const token = f.coordinator.registerPending({ role: "implementer" });
  f.view.update(f.ctx, f.task, []);
  assert.match(
    f.calls.find((x) => x.type === "widget").lines.join("\n"),
    /1 starting/,
  );
  f.coordinator.releasePending(token);
  f.calls.length = 0;
  f.view.update(f.ctx, f.task, []);
  assert.equal(f.calls.find((x) => x.type === "widget").lines, undefined);
});

test("a committed child with missing snapshot is counted as unknown instead of hidden", () => {
  const f = setup();
  f.task.jobs.set("unknown", {
    id: "unknown",
    role: "scout",
    summary: "Unknown task",
  });
  f.view.update(f.ctx, f.task, []);
  assert.match(
    f.calls.find((x) => x.type === "widget").lines.join("\n"),
    /1 active[\s\S]*status unknown/,
  );
});

test("live rows prioritize unconfirmed work and strip control sequences without exposing tool arguments", () => {
  const f = setup();
  const rows = Array.from({ length: 7 }, (_, i) => snapshot(`normal${i}`));
  const warning = snapshot("unsafe", "failed", "unconfirmed");
  warning.job.summary = "检查标题\x1b[31m\n第二行";
  warning.live.currentTool = {
    name: "bash",
    arguments: { command: "PRIVATE_TOKEN=secret" },
  };
  rows.push(warning);
  rows.forEach(f.attach);
  f.view.update(f.ctx, f.task, rows);
  const lines = f.calls.find((x) => x.type === "widget").lines;
  assert.match(lines[1], /execution unconfirmed/);
  assert.doesNotMatch(
    lines.join("\n"),
    /PRIVATE_TOKEN|secret|\x1b|activity-age/,
  );
  assert.equal(lines.length, 6);
  assert.deepEqual(f.calls.find((x) => x.type === "widget").options, {
    placement: "aboveEditor",
  });
});
