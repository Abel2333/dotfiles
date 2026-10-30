import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_STALL_SECONDS,
  DEFAULT_WAIT_SECONDS,
  evaluateObservation,
  normalizeWaitJobIds,
  observeSnapshots,
  resolveStallSeconds,
  resolveWaitSeconds,
} from "../wait-policy.mjs";

function snapshot(id, state = "running", options = {}) {
  const eventAt = options.eventAt ?? new Date(0).toISOString();
  return {
    job: {
      id,
      agent: options.agent ?? "scout",
      state,
      updatedAt: eventAt,
    },
    live: {
      lastEventAt: eventAt,
      updatedAt: eventAt,
    },
    pendingApprovals: options.pendingApprovals ?? [],
  };
}

test("wait wakes on new interruption evidence and a repeated receipt establishes a fresh baseline", async () => {
  let now = 0;
  const initial = { ...snapshot("job"), interruption: { state: "requested" } };
  const next = { ...initial, interruption: { state: "unconfirmed", reason: "noncooperative tool" } };
  const options = { refresh: async () => [next], wait: async ms => { now += ms; }, now: () => now, waitSeconds: 2, stallSeconds: 0 };
  const first = await observeSnapshots({ ...options, initialSnapshots: [initial] });
  assert.equal(first.reason, "interrupt-progress");
  const repeated = await observeSnapshots({ ...options, initialSnapshots: first.snapshots });
  assert.equal(repeated.reason, "deadline");
});

test("wait and wait_many wake only for receipt progress newer than their initial baseline", async () => {
  for (const many of [false, true]) {
    let now = 0;
    const running = { ...snapshot("scout"), messaging: { revision: 1, admission: "open", receipts: [{ messageId: "one", progress: "accepted" }] } };
    const progressed = { ...running, messaging: { ...running.messaging, revision: 2, receipts: [{ messageId: "one", progress: "delivered" }] } };
    const group = item => many ? [snapshot("old", "completed"), item] : [item];
    const observation = await observeSnapshots({ initialSnapshots: group(running), refresh: async () => group(progressed),
      wait: async ms => { now += ms; }, now: () => now, waitSeconds: 3, stallSeconds: 0 });
    assert.equal(observation.reason, "message-progress");
    const repeat = await observeSnapshots({ initialSnapshots: observation.snapshots, refresh: async () => observation.snapshots,
      wait: async ms => { now += ms; }, now: () => now, waitSeconds: 2, stallSeconds: 0 });
    assert.equal(repeat.reason, "deadline");
  }
});

test("unavailable messaging metadata establishes a stable wait baseline without repeat wakes", async () => {
  let now = 0;
  const running = { ...snapshot("scout"), messaging: { revision: 1, admission: "open", receipts: [{ messageId: "one", progress: "accepted" }] } };
  const unavailable = () => ({ ...snapshot("scout"), messaging: { availability: "unavailable", admission: "unavailable", receipts: [] } });
  const options = { refresh: async () => [unavailable()], wait: async ms => { now += ms; }, now: () => now, waitSeconds: 2, stallSeconds: 0 };
  const first = await observeSnapshots({ ...options, initialSnapshots: [running] });
  assert.equal(first.reason, "message-progress");
  for (let i = 0; i < 2; i++) {
    const repeat = await observeSnapshots({ ...options, initialSnapshots: first.snapshots });
    assert.equal(repeat.reason, "deadline");
    assert.equal(repeat.snapshots[0].messaging.availability, "unavailable");
  }
});

test("phase1 waits default to 300 seconds and raise sub-minimum windows to that floor", () => {
  for (const role of ["scout", "reviewer", "feasibility", "implementer"]) {
    assert.equal(resolveWaitSeconds([role]), 300);
    assert.equal(resolveStallSeconds([role]), 600);
    for (const [value, expected] of [[0, 300], [0.5, 300], [30, 300], [299, 300], [300, 300], [3600, 3600]]) {
      assert.equal(resolveWaitSeconds([role], value), expected);
      assert.equal(resolveStallSeconds([role], value), value);
    }
    for (const value of [-1, NaN, Infinity, "30", null]) {
      assert.throws(() => resolveWaitSeconds([role], value), /finite non-negative/);
      assert.throws(() => resolveStallSeconds([role], value), /finite non-negative/);
    }
  }
});

test("phase1 raises a sub-minimum wait to the floor instead of returning a snapshot", async () => {
  let now = 0;
  const waits = [];
  const running = snapshot("running");
  const result = await observeSnapshots({
    initialSnapshots: [running],
    now: () => now,
    waitSeconds: resolveWaitSeconds(["implementer"], 0),
    stallSeconds: 0,
    pollIntervalMs: 1_000_000,
    wait: async (ms) => { waits.push(ms); now += ms; },
    refresh: async () => [running],
  });
  assert.equal(result.reason, "deadline");
  assert.equal(result.waitSeconds, 300);
  assert.deepEqual(waits, [300_000]);
  assert.equal(running.job.state, "running");
});

test("phase1 wait_many wakes on each newly terminal job but not an initial terminal subset", async () => {
  for (const state of ["completed", "failed", "aborted", "orphaned"]) {
    const running = snapshot("second");
    let now = 0;
    let refreshes = 0;
    const result = await observeSnapshots({
      initialSnapshots: [snapshot("first"), running],
      now: () => now,
      waitSeconds: 3,
      stallSeconds: 0,
      wait: async (ms) => { now += ms; },
      refresh: async () => { refreshes += 1; return [snapshot("first", state), running]; },
    });
    assert.equal(result.reason, "terminal", state);
    assert.equal(refreshes, 1, state);
    const next = await observeSnapshots({
      initialSnapshots: result.snapshots,
      now: () => now,
      waitSeconds: 2,
      stallSeconds: 0,
      pollIntervalMs: 300_000,
      wait: async (ms) => { now += ms; },
      refresh: async () => { refreshes += 1; return result.snapshots; },
    });
    assert.equal(next.reason, "deadline", state);
    assert.equal(refreshes, 2, state);
    assert.equal(running.job.state, "running");
  }
});

test("wait policy uses role-independent defaults for mixed and legacy roles", () => {
  for (const roles of [["scout", "implementer"], ["unknown"], []]) {
    assert.equal(resolveWaitSeconds(roles), DEFAULT_WAIT_SECONDS);
    assert.equal(resolveWaitSeconds(roles, 300), 300);
    assert.equal(resolveWaitSeconds(roles, 0), 300);
    assert.equal(resolveStallSeconds(roles), DEFAULT_STALL_SECONDS);
    assert.equal(resolveStallSeconds(roles, 30), 30);
    assert.equal(resolveStallSeconds(roles, 0), 0);
  }
});

test("wait_many job references are deduplicated and bounded", () => {
  assert.deepEqual(normalizeWaitJobIds(["first", "first", "second"]), [
    "first",
    "second",
  ]);
  assert.throws(() => normalizeWaitJobIds([]), /one or two/);
  assert.throws(() => normalizeWaitJobIds(["one", "two", "three"]), /one or two/);
  assert.throws(() => normalizeWaitJobIds(["one", " "]), /non-empty/);
  assert.throws(() => normalizeWaitJobIds(undefined), /requires jobIds/);
});

test("observation evaluates terminal, approval, stall, and deadline wake conditions", () => {
  const terminal = evaluateObservation(
    [snapshot("done", "completed")],
    { deadlineAt: 1000, now: 0, stallSeconds: 600 },
  );
  assert.deepEqual(terminal, {
    reason: "terminal",
    stalledJobIds: [],
    pendingApprovalJobIds: [],
  });

  const approval = evaluateObservation(
    [
      snapshot("waiting", "running", {
        pendingApprovals: [{ id: "approval-1" }],
      }),
      snapshot("done", "completed"),
    ],
    { deadlineAt: 1000, now: 0, stallSeconds: 600 },
  );
  assert.deepEqual(approval, {
    reason: "pending-approval",
    stalledJobIds: [],
    pendingApprovalJobIds: ["waiting"],
  });

  const stalled = evaluateObservation(
    [snapshot("slow")],
    { deadlineAt: 20_000, now: 10_000, stallSeconds: 5 },
  );
  assert.deepEqual(stalled, {
    reason: "stall",
    stalledJobIds: ["slow"],
    pendingApprovalJobIds: [],
  });

  const deadline = evaluateObservation(
    [snapshot("running")],
    { deadlineAt: 10_000, now: 10_000, stallSeconds: 0 },
  );
  assert.deepEqual(deadline, {
    reason: "deadline",
    stalledJobIds: [],
    pendingApprovalJobIds: [],
  });
});

test("stall observation honors an explicit short threshold", async () => {
  const running = snapshot("slow", "running", { agent: "reviewer" });
  let now = 29_000;
  let waits = 0;
  const result = await observeSnapshots({
    initialSnapshots: [running],
    refresh: async () => [running],
    wait: async () => {
      waits += 1;
      now = 30_000;
    },
    now: () => now,
    waitSeconds: 1800,
    stallSeconds: 30,
  });

  assert.equal(waits, 1);
  assert.equal(result.reason, "stall");
  assert.equal(result.stallSeconds, 30);
  assert.deepEqual(result.stalledJobIds, ["slow"]);
});

test("wait_many uses the same explicit inactivity threshold across roles", async () => {
  const scout = snapshot("scout-first", "running", { agent: "scout" });
  const implementer = snapshot("impl-second", "running", { agent: "implementer" });
  let now = 59_000;
  let waits = 0;
  const result = await observeSnapshots({
    initialSnapshots: [scout, implementer],
    refresh: async () => [scout, implementer],
    wait: async () => {
      waits += 1;
      now = 60_000;
    },
    now: () => now,
    waitSeconds: 3600,
    stallSeconds: 60,
  });

  assert.equal(waits, 1);
  assert.equal(result.reason, "stall");
  assert.equal(result.stallSeconds, 60);
  assert.deepEqual(result.stalledJobIds, ["scout-first", "impl-second"]);
});

test("observation returns immediately for terminal or approval states without waiting", async () => {
  for (const initialSnapshots of [
    [snapshot("done", "completed")],
    [snapshot("approval", "running", { pendingApprovals: [{ id: "a-1" }] })],
  ]) {
    let waitCalls = 0;
    const result = await observeSnapshots({
      initialSnapshots,
      refresh: async () => {
        throw new Error("terminal and approval observations must not refresh");
      },
      wait: async () => {
        waitCalls += 1;
      },
      now: () => 0,
      waitSeconds: 60,
      stallSeconds: 600,
    });
    assert.equal(waitCalls, 0);
    assert.ok(["terminal", "pending-approval"].includes(result.reason));
  }
});

test("stall observation returns without mutating the running child snapshot", async () => {
  const running = snapshot("slow");
  let waitCalls = 0;
  const result = await observeSnapshots({
    initialSnapshots: [running],
    refresh: async () => [running],
    wait: async () => {
      waitCalls += 1;
    },
    now: () => 600_000,
    waitSeconds: 60,
    stallSeconds: 600,
  });

  assert.equal(result.reason, "stall");
  assert.deepEqual(result.stalledJobIds, ["slow"]);
  assert.equal(result.stallSeconds, 600);
  assert.equal(waitCalls, 0);
  assert.equal(running.job.state, "running");
});

test("stallSeconds zero observes through the deadline", async () => {
  const running = snapshot("long-running");
  let now = 0;
  let refreshes = 0;
  const waits = [];
  const result = await observeSnapshots({
    initialSnapshots: [running],
    refresh: async () => {
      refreshes += 1;
      return [running];
    },
    wait: async (ms) => {
      waits.push(ms);
      now += ms;
    },
    now: () => now,
    waitSeconds: 2,
    stallSeconds: 0,
    pollIntervalMs: 300_000,
  });

  assert.equal(result.reason, "deadline");
  assert.equal(result.waitSeconds, 300);
  assert.deepEqual(waits, [300_000]);
  assert.equal(refreshes, 1);
  assert.equal(running.job.state, "running");
});

test("wait_many ignores initial terminal subsets until another job completes", async () => {
  const first = snapshot("first");
  const second = snapshot("second", "completed");
  const completedFirst = snapshot("first", "completed");
  let now = 0;
  let refreshes = 0;
  const updates = [];
  const result = await observeSnapshots({
    initialSnapshots: [first, second],
    refresh: async () => {
      refreshes += 1;
      return [completedFirst, second];
    },
    wait: async (ms) => {
      now += ms;
    },
    now: () => now,
    onUpdate: (snapshots) => updates.push(snapshots.map((item) => item.job.state)),
    waitSeconds: 60,
    stallSeconds: 0,
  });

  assert.equal(result.reason, "terminal");
  assert.equal(refreshes, 1);
  assert.deepEqual(updates, [["running", "completed"], ["completed", "completed"]]);
});

test("wait_many wakes when either job requests approval or stalls", async () => {
  const approval = await observeSnapshots({
    initialSnapshots: [
      snapshot("first"),
      snapshot("second", "running", { pendingApprovals: [{ id: "a-1" }] }),
    ],
    refresh: async () => [],
    wait: async () => {},
    now: () => 0,
    waitSeconds: 60,
    stallSeconds: 0,
  });
  assert.equal(approval.reason, "pending-approval");
  assert.deepEqual(approval.pendingApprovalJobIds, ["second"]);

  const stalled = await observeSnapshots({
    initialSnapshots: [snapshot("first"), snapshot("second")],
    refresh: async () => [],
    wait: async () => {},
    now: () => 600_000,
    waitSeconds: 60,
    stallSeconds: 600,
  });
  assert.equal(stalled.reason, "stall");
  assert.deepEqual(stalled.stalledJobIds, ["first", "second"]);
});

test("observation propagates cancellation without changing child state", async () => {
  const running = snapshot("cancelled");
  await assert.rejects(
    observeSnapshots({
      initialSnapshots: [running],
      refresh: async () => [running],
      wait: async () => {
        throw new Error("Wait cancelled; subagent continues running");
      },
      now: () => 0,
      waitSeconds: 60,
      stallSeconds: 0,
    }),
    /Wait cancelled; subagent continues running/,
  );
  assert.equal(running.job.state, "running");
});
