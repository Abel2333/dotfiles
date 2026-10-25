import assert from "node:assert/strict";
import test from "node:test";
import { WaitObservationController, createWaitBaseline } from "../wait-observer.mjs";

function snapshot(id, state = "running", options = {}) {
  return {
    job: { id, state, updatedAt: options.updatedAt ?? new Date(0).toISOString() },
    live: { jobId: id, lastEventAt: options.updatedAt ?? new Date(0).toISOString() },
    pendingApprovals: options.pendingApprovals ?? [],
    messaging: options.messaging,
  };
}

function scheduler() {
  const tasks = [];
  return {
    schedule(callback, delay) {
      const task = { callback, delay, cancelled: false };
      tasks.push(task);
      return task;
    },
    cancel(task) { task.cancelled = true; },
    async runNext() {
      const task = tasks.shift();
      if (!task || task.cancelled) return false;
      task.callback();
      await Promise.resolve();
      await Promise.resolve();
      return true;
    },
    tasks,
  };
}

test("observer parks until a changed terminal snapshot then wakes once", async () => {
  const clock = { now: 0 };
  const queue = scheduler();
  let current = [snapshot("job")];
  const wakes = [];
  const observer = new WaitObservationController({
    now: () => clock.now,
    schedule: queue.schedule,
    cancelSchedule: queue.cancel,
    snapshot: async () => current,
    current: () => ({ current: true, generation: 1, branch: "branch" }),
    onWake: async (wake) => { wakes.push(wake); return "confirmed"; },
  });
  observer.register({ version: 1, token: "token", jobIds: ["job"], stallSeconds: 600, baseline: createWaitBaseline(current) });
  observer.activate();
  await queue.runNext();
  assert.deepEqual(wakes, []);
  current = [snapshot("job", "completed")];
  await queue.runNext();
  assert.equal(wakes.length, 1);
  assert.equal(wakes[0].reason, "terminal");
  assert.equal(queue.tasks.length, 0);
});

test("observer invalidates old asynchronous snapshots", async () => {
  const queue = scheduler();
  let resolveSnapshot;
  const wakes = [];
  let identity = { current: true, generation: 1, branch: "branch" };
  const observer = new WaitObservationController({
    now: () => 601_000,
    schedule: queue.schedule,
    cancelSchedule: queue.cancel,
    snapshot: () => new Promise((resolve) => { resolveSnapshot = resolve; }),
    current: () => identity,
    onWake: async (wake) => { wakes.push(wake); return "confirmed"; },
  });
  observer.register(
    { version: 1, token: "token", jobIds: ["job"], stallSeconds: 600, baseline: createWaitBaseline([snapshot("job")]) },
    new Set(["stall:job"]),
  );
  observer.activate();
  await queue.runNext();
  identity = { current: true, generation: 2, branch: "other" };
  resolveSnapshot([snapshot("job")]);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(wakes.length, 0);
  assert.equal(observer.status()?.token, "token");
  observer.cancel();
  assert.equal(observer.status(), undefined);
});

test("observer selects unreported approval and stall siblings after a reported terminal", async () => {
  for (const [label, options, reason] of [
    ["approval", { pendingApprovals: [{ id: "approval" }] }, "pending-approval"],
    ["stall", {}, "stall"],
  ]) {
    const queue = scheduler();
    const wakes = [];
    const snapshots = [snapshot("done", "completed"), snapshot("waiting", "running", options)];
    const observer = new WaitObservationController({
      now: () => 601_000,
      schedule: queue.schedule,
      cancelSchedule: queue.cancel,
      snapshot: async () => snapshots,
      current: () => ({ current: true, generation: 1, branch: "branch" }),
      onWake: async (wake) => { wakes.push(wake); return "confirmed"; },
    });
    observer.register(
      { version: 1, token: `token-${label}`, jobIds: ["done", "waiting"], stallSeconds: label === "stall" ? 600 : 0, baseline: createWaitBaseline(snapshots) },
      new Set(["terminal:done:completed"]),
    );
    observer.activate();
    await queue.runNext();
    assert.equal(wakes[0].reason, reason);
    observer.restore(
      { version: 1, token: `again-${label}`, jobIds: ["done", "waiting"], stallSeconds: label === "stall" ? 600 : 0, baseline: createWaitBaseline(snapshots) },
      new Set(["terminal:done:completed", wakes[0].fingerprint]),
    );
    await queue.runNext();
    assert.equal(wakes.length, 1, "unchanged approval/stall must remain suppressed after recovery");
    observer.cancel();
  }
});

test("observer never resubmits an unacknowledged wake", async () => {
  const queue = scheduler();
  const initial = [snapshot("job", "completed")];
  let sends = 0;
  let diagnostics = 0;
  let persisted = false;
  const observer = new WaitObservationController({
    now: () => 0,
    schedule: queue.schedule,
    cancelSchedule: queue.cancel,
    snapshot: async () => initial,
    current: () => ({ current: true, generation: 1, branch: "branch" }),
    onWake: async () => { sends += 1; return "submitted"; },
    confirmSubmission: () => persisted,
    onNoAck: () => { diagnostics += 1; },
  });
  observer.register({ version: 1, token: "token", jobIds: ["job"], stallSeconds: 0, baseline: createWaitBaseline(initial) });
  observer.activate();
  for (let index = 0; index < 7; index += 1) await queue.runNext();
  assert.equal(sends, 1);
  assert.equal(diagnostics, 1);
  persisted = true;
  await queue.runNext();
  assert.equal(sends, 1);
  assert.equal(observer.status().active, false);
  assert.equal(queue.tasks.length, 0);
});

test("receipt baselines survive activation and subsequent polls", async () => {
  for (const afterFirstPoll of [false, true]) {
    const queue = scheduler();
    let snapshots = [snapshot("job", "running", { messaging: { receipts: [] } })];
    const wakes = [];
    const observer = new WaitObservationController({
      now: () => 0, schedule: queue.schedule, cancelSchedule: queue.cancel,
      snapshot: async () => snapshots,
      current: () => ({ current: true, generation: 1, branch: "branch" }),
      onWake: async wake => { wakes.push(wake); return "confirmed"; },
    });
    observer.register({ version: 1, token: "token", jobIds: ["job"], stallSeconds: 0, baseline: createWaitBaseline(snapshots) });
    observer.activate();
    if (afterFirstPoll) await queue.runNext();
    snapshots = [snapshot("job", "running", { messaging: { receipts: [{ messageId: "message", progress: "delivered" }] } })];
    await queue.runNext();
    assert.equal(wakes.length, 1);
    assert.equal(wakes[0].reason, "receipt-progress");
    assert.match(wakes[0].fingerprint, /^receipt:[0-9a-f]{64}$/);
  }
});

test("transient observation errors remain cancellable and recover without duplicate sends", async () => {
  for (const failingBoundary of ["snapshot", "output"]) {
    const queue = scheduler();
    let failed = false, sends = 0;
    const errors = [];
    const observer = new WaitObservationController({
      now: () => 0, schedule: queue.schedule, cancelSchedule: queue.cancel,
      snapshot: async () => {
        if (failingBoundary === "snapshot" && !failed) { failed = true; throw new Error("snapshot unavailable"); }
        return [snapshot("job", "completed")];
      },
      current: () => ({ current: true, generation: 1, branch: "branch" }),
      onError: error => errors.push(error.message),
      onWake: async () => {
        if (failingBoundary === "output" && !failed) { failed = true; throw new Error("output unavailable"); }
        sends += 1; return "confirmed";
      },
    });
    observer.restore({ version: 1, token: "token", jobIds: ["job"], stallSeconds: 0, baseline: createWaitBaseline([]) });
    await queue.runNext();
    assert.equal(errors.length, 1);
    assert.equal(sends, 0);
    await queue.runNext();
    assert.equal(sends, 1);
    observer.cancel();
    assert.equal(observer.status(), undefined);
  }
});

test("observer reports an initially pending approval without a deadline wake", async () => {
  const queue = scheduler();
  const wakes = [];
  const observer = new WaitObservationController({
    now: () => 0,
    schedule: queue.schedule,
    cancelSchedule: queue.cancel,
    snapshot: async () => [snapshot("job", "running", { pendingApprovals: [{ id: "approval" }] })],
    current: () => ({ current: true, generation: 1, branch: "branch" }),
    onWake: async (wake) => { wakes.push(wake); return "confirmed"; },
  });
  observer.register({ version: 1, token: "token", jobIds: ["job"], stallSeconds: 0, baseline: createWaitBaseline([]) });
  observer.activate();
  await queue.runNext();
  assert.equal(wakes.length, 1);
  assert.equal(wakes[0].reason, "pending-approval");
});
