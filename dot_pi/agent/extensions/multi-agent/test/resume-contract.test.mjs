import assert from "node:assert/strict";
import test from "node:test";
import { collectBranchDelegation, evaluateParentToolCall } from "../parent-guard.mjs";
import { collectSubagentHistory, aggregateSubagentStats } from "../stats.mjs";
import { CHILD_EXCLUDED_ORCHESTRATION_TOOL_NAMES, startupToolVariant } from "../startup-contract.mjs";

for (const name of ["subagent_resume", "subagent_resume_bound"]) {
  test(`${name} protects pending unknown roles and establishes ownership and statistics only from retained successful launches`, async () => {
    assert.equal(startupToolVariant(name).resume, true);
    assert(CHILD_EXCLUDED_ORCHESTRATION_TOOL_NAMES.includes(name));
    const pending = { type: "message", id: "call-entry", message: { role: "assistant", content: [
      { type: "toolCall", id: "call", name, arguments: { jobId: "source", task: "Resume", summary: "Resume" } },
    ] } };
    assert.deepEqual(collectBranchDelegation([pending]).pendingStarts, [{ id: "call", roles: ["unknown"] }]);
    assert.equal((await evaluateParentToolCall({ toolName: "write", input: { path: "file" } }, { branch: [pending], env: {} })).block, true);
    assert.equal((await evaluateParentToolCall({ toolName: "bash", input: { command: "node --test test.mjs" } }, { branch: [pending], env: {} })).block, true);
    const snapshot = { job: { id: "new", agent: "implementer", mode: "project", state: "completed", model: "fixture/exact" },
      live: { usage: { input: 7, output: 2, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 9, turns: 1 } } };
    const result = { type: "message", id: "result-entry", message: { role: "toolResult", toolCallId: "call", toolName: name,
      details: { action: "start", jobs: [snapshot] } } };
    assert.deepEqual([...collectBranchDelegation([pending, result]).startedJobIds], ["new"]);
    assert.equal(collectBranchDelegation([pending, result]).pendingStarts.length, 0);
    assert.equal(collectBranchDelegation([{ ...result, message: { ...result.message, isError: true } }]).startedJobIds.size, 0);
    const history = collectSubagentHistory([pending, result, result]);
    assert.deepEqual(history.jobIds, ["new"]);
    const stats = aggregateSubagentStats({ snapshots: [snapshot, snapshot], actionEvents: history.actionEvents, referencedJobIds: history.jobIds, now: 0 });
    assert.equal(stats.child.usage.input, 7); assert.equal(stats.child.usage.turns, 1);
  });
}
