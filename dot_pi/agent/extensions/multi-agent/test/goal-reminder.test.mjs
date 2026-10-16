import assert from "node:assert/strict";
import test from "node:test";
import { createGoal } from "../goal-state.mjs";
import {
  EVENT_REMINDER_CAP_BYTES,
  FALLBACK_REMINDER_CAP_BYTES,
  GOAL_REMINDER_CUSTOM_TYPE,
  GoalReminderController,
  removeGoalReminderMessages,
  renderGoalReminder,
  resolveFallbackModelTurns,
} from "../goal-reminder.mjs";

const TIME = "2026-01-01T00:00:00.000Z";

function activeGoal() {
  return createGoal(
    {
      goalId: "goal-reminder",
      objective: "Keep the current objective visible only at workflow boundaries.",
      constraints: ["Do not create extra model turns."],
      requirements: [{ id: "AC-1", description: "Deliver deterministic evidence." }],
    },
    { now: TIME },
  );
}

test("ordinary requests remain silent and event reasons coalesce into one retry-safe reminder", () => {
  const goal = activeGoal();
  const controller = new GoalReminderController();
  assert.equal(controller.prepare("branch-a", goal), undefined);

  controller.schedule("branch-a", goal, "goal created");
  controller.schedule("branch-a", goal, "delegated dispatch");
  const first = controller.prepare("branch-a", goal);
  const retry = controller.prepare("branch-a", goal);
  assert.ok(first);
  assert.equal(retry?.content, first.content);
  assert.match(first.content, /goal created, delegated dispatch/);
  assert.ok(Buffer.byteLength(first.content, "utf8") <= EVENT_REMINDER_CAP_BYTES);

  controller.abandonPreparedRequest("branch-a", goal);
  const afterPreparationFailure = controller.prepare("branch-a", goal);
  assert.equal(afterPreparationFailure?.content, first.content);
  controller.completeModelTurn("branch-a", goal);
  assert.equal(controller.prepare("branch-a", goal), undefined);
  assert.deepEqual(controller.inspect("branch-a", goal), {
    pendingReasons: [],
    completedTurnsSinceReminder: 0,
    deliveryReserved: false,
  });
});

test("new event reasons rebuild a reserved reminder for a retry", () => {
  const goal = activeGoal();
  const controller = new GoalReminderController();
  controller.schedule("branch-a", goal, "goal created");
  const first = controller.prepare("branch-a", goal);
  assert.ok(first);
  assert.match(first.content, /goal created/);

  controller.schedule("branch-a", goal, "compaction recovery");
  const retry = controller.prepare("branch-a", goal);
  assert.ok(retry);
  assert.match(retry.content, /goal created, compaction recovery/);
  controller.completeModelTurn("branch-a", goal);
  assert.equal(controller.prepare("branch-a", goal), undefined);
});

test("optional fallback is disabled by default and counts only completed turns", () => {
  const goal = activeGoal();
  const disabled = new GoalReminderController();
  disabled.completeModelTurn("branch-a", goal);
  disabled.completeModelTurn("branch-a", goal);
  assert.equal(disabled.prepare("branch-a", goal), undefined);

  const enabled = new GoalReminderController({ fallbackTurns: 2 });
  enabled.completeModelTurn("branch-a", goal, { countFallback: false });
  assert.equal(enabled.inspect("branch-a", goal).completedTurnsSinceReminder, 0);
  enabled.completeModelTurn("branch-a", goal);
  assert.equal(enabled.prepare("branch-a", goal), undefined);
  enabled.completeModelTurn("branch-a", goal);
  const reminder = enabled.prepare("branch-a", goal);
  assert.ok(reminder);
  assert.match(reminder.content, /periodic fallback/);
  assert.ok(Buffer.byteLength(reminder.content, "utf8") <= FALLBACK_REMINDER_CAP_BYTES);

  const repeatedPreparation = enabled.prepare("branch-a", goal);
  assert.equal(repeatedPreparation?.content, reminder.content);
  enabled.completeModelTurn("branch-a", goal);
  assert.equal(enabled.inspect("branch-a", goal).completedTurnsSinceReminder, 0);
});

test("branch changes clear stale transient state while mode snapshots can restore same-branch state", () => {
  const goal = activeGoal();
  const controller = new GoalReminderController({ fallbackTurns: 3 });
  controller.schedule("branch-a", goal, "final audit");
  controller.completeModelTurn("branch-a", goal);
  const snapshot = controller.snapshot("branch-a", goal);
  assert.deepEqual(snapshot.pendingReasons, ["final audit"]);
  assert.equal(snapshot.completedTurnsSinceReminder, 1);

  controller.clearExcept("branch-b", goal);
  assert.deepEqual(controller.inspect("branch-a", goal).pendingReasons, []);
  controller.restore("branch-a", goal, snapshot);
  assert.deepEqual(controller.inspect("branch-a", goal).pendingReasons, ["final audit"]);
  assert.equal(controller.inspect("branch-a", goal).completedTurnsSinceReminder, 1);
});

test("rendering is bounded and removes only extension-owned synthetic messages", () => {
  const huge = {
    ...activeGoal(),
    objective: "objective ".repeat(5000),
    constraints: ["constraint ".repeat(3000)],
  };
  const event = renderGoalReminder({ goal: huge, reasons: ["goal revised"] });
  const fallback = renderGoalReminder({
    goal: huge,
    reasons: ["periodic fallback"],
    fallback: true,
  });
  assert.ok(Buffer.byteLength(event, "utf8") <= EVENT_REMINDER_CAP_BYTES);
  assert.ok(Buffer.byteLength(fallback, "utf8") <= FALLBACK_REMINDER_CAP_BYTES);
  assert.match(event, /goal reminder truncated/);

  const existing = [
    { role: "user", content: "keep" },
    {
      role: "custom",
      customType: GOAL_REMINDER_CUSTOM_TYPE,
      content: "old reminder",
    },
    { role: "custom", customType: "other-extension", content: "keep other" },
  ];
  assert.deepEqual(removeGoalReminderMessages(existing), [existing[0], existing[2]]);
});

test("fallback configuration is explicit and bounded", () => {
  assert.equal(resolveFallbackModelTurns({}), 0);
  assert.equal(resolveFallbackModelTurns({ PI_MULTI_AGENT_GOAL_REMINDER_TURNS: "4" }), 4);
  assert.throws(
    () => resolveFallbackModelTurns({ PI_MULTI_AGENT_GOAL_REMINDER_TURNS: "1.5" }),
    /non-negative decimal integer/,
  );
  assert.throws(
    () => resolveFallbackModelTurns({ PI_MULTI_AGENT_GOAL_REMINDER_TURNS: "10001" }),
    /between 0 and 10000/,
  );
});
