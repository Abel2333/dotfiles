import assert from "node:assert/strict";
import test from "node:test";
import { ParentTaskCoordinator } from "../parent-task.mjs";

test("wait lifecycle does not restore detached work after a parent task is stopped", async () => {
  const stopped = [];
  const coordinator = new ParentTaskCoordinator({
    interruptJob: async id => stopped.push(`interrupt:${id}`),
    abortJob: async id => stopped.push(`abort:${id}`),
    getJobSnapshot: async id => ({
      job: { id, agent: "reviewer", state: "aborted", interruptCapability: 1 },
      live: { activity: "aborted" },
      execution: { state: "stopped" },
    }),
  });
  coordinator.begin("session-a:1");
  const token = coordinator.registerPending({ role: "reviewer" });
  coordinator.commit(token, {
    job: { id: "owned", agent: "reviewer", state: "running", interruptCapability: 1 },
    live: { activity: "working" },
    execution: { state: "live" },
  });
  const result = await coordinator.stop("session shutdown");
  assert.equal(result.state, "stopped");
  assert.deepEqual(stopped, ["interrupt:owned"]);

  coordinator.begin("session-b:2");
  assert.equal(coordinator.task().jobs.size, 0);
  assert.equal(coordinator.task().pending.size, 0);
});

test("stopping one parent task cannot include an unrelated task's child", async () => {
  const stopped = [];
  const first = new ParentTaskCoordinator({
    interruptJob: async id => stopped.push(id),
    getJobSnapshot: async id => ({ job: { id, state: "aborted", interruptCapability: 1 }, execution: { state: "stopped" } }),
  });
  const second = new ParentTaskCoordinator({
    interruptJob: async id => stopped.push(`wrong:${id}`),
  });
  first.begin("one");
  second.begin("two");
  const token = first.registerPending();
  first.commit(token, { job: { id: "one-job", agent: "scout", state: "running", interruptCapability: 1 }, execution: { state: "live" } });
  await first.stop("user abort");
  assert.deepEqual(stopped, ["one-job"]);
});
