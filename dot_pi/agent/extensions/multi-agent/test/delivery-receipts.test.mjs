import assert from "node:assert/strict";
import test from "node:test";
import {
  deliveredCompletedJobIds,
  deliveredWaitWakeFingerprints,
  WAIT_WAKE_CUSTOM_TYPE,
} from "../delivery-receipts.mjs";

function receipt(action, details, options = {}) {
  return {
    type: "message",
    message: {
      role: "toolResult",
      toolName: "subagent",
      isError: false,
      details: { action, ...details },
      ...options,
    },
  };
}

test("completed delivery receipts are branch-local, successful, and legacy compatible", () => {
  const wake = {
    type: "custom_message",
    customType: WAIT_WAKE_CUSTOM_TYPE,
    details: { fingerprint: "terminal:job:completed", deliveredCompletedJobIds: ["wake-completed"] },
  };
  const delivered = deliveredCompletedJobIds([
    receipt("wait", { deliveredCompletedJobIds: ["wait-completed"] }),
    receipt("result", { jobs: [{ job: { id: "legacy-result", state: "completed" } }] }),
    receipt("result", { jobs: [{ job: { id: "running-result", state: "running" } }] }),
    receipt("wait_many", { deliveredCompletedJobIds: ["failed-delivery"] }, { isError: true }),
    receipt("status", { deliveredCompletedJobIds: ["status-only"] }),
    { type: "message", message: { role: "toolResult", toolName: "other", details: { action: "result" } } },
    wake,
  ]);

  assert.deepEqual([...delivered].sort(), ["legacy-result", "wait-completed", "wake-completed"]);
  assert.deepEqual([...deliveredWaitWakeFingerprints([wake])], ["terminal:job:completed"]);
});
