import assert from "node:assert/strict";
import test from "node:test";
import { collectBranchDelegation, evaluateParentToolCall } from "../parent-guard.mjs";
import { collectSubagentHistory, aggregateSubagentStats } from "../stats.mjs";
import { CHILD_EXCLUDED_ORCHESTRATION_TOOL_NAMES, startupToolVariant } from "../startup-contract.mjs";
import { newExecutionEntryFilter } from "../continuation-boundary.mjs";

for (const name of ["subagent_followup", "subagent_followup_bound"]) {
  test(`${name} establishes ownership only from a retained successful result and protects unknown pending roles`, async () => {
    assert.equal(startupToolVariant(name).followup, true);
    assert(CHILD_EXCLUDED_ORCHESTRATION_TOOL_NAMES.includes(name));
    const pending = { type: "message", id: "call-entry", message: { role: "assistant", content: [
      { type: "toolCall", id: "call", name, arguments: { jobId: "source", task: "Follow up", summary: "Follow up" } },
    ] } };
    const job = { job: { id: "new", agent: "scout", state: "completed", model: "fixture/exact" }, live: { usage: { input: 7, output: 2, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 9, turns: 1 } } };
    const result = { type: "message", id: "result-entry", message: {
      role: "toolResult", toolCallId: "call", toolName: name, details: { action: "start", jobs: [job] },
    } };
    assert.deepEqual(collectBranchDelegation([pending]).pendingStarts, [{ id: "call", roles: ["unknown"] }]);
    for (const event of [{ toolName: "write", input: { path: "file" } }, { toolName: "bash", input: { command: "node build.mjs" } }]) {
      assert.equal((await evaluateParentToolCall(event, { branch: [pending], env: {} }))?.block, true);
    }
    const runningScout = { ...job, job: { ...job.job, state: "running", mode: "research" } };
    const runningReceipt = { ...result, message: { ...result.message, details: { action: "start", jobs: [runningScout] } } };
    const runningWrite = await evaluateParentToolCall({ toolName: "write", input: { path: "file" } }, { branch: [pending, runningReceipt], env: {} });
    assert.equal(runningWrite?.block, true);
    assert.match(runningWrite.reason, /task authorization/);
    assert.equal(await evaluateParentToolCall(
      { toolName: "write", input: { path: "file" } },
      { branch: [pending, runningReceipt], env: {}, authorizeParent: () => true },
    ), undefined);
    const retained = collectBranchDelegation([pending, result]);
    assert.deepEqual([...retained.startedJobIds], ["new"]);
    assert.equal(retained.pendingStarts.length, 0);
    assert.equal(collectBranchDelegation([{ ...result, message: { ...result.message, isError: true } }]).startedJobIds.size, 0);
    const observed = { ...result, message: { ...result.message, toolName: "subagent", details: { action: "status", jobs: [job] } } };
    assert.equal(collectBranchDelegation([observed]).startedJobIds.size, 0);
    const history = collectSubagentHistory([result, observed, result]);
    assert.deepEqual(history.jobIds, ["new"]);
    const stats = aggregateSubagentStats({ snapshots: [job, job], actionEvents: history.actionEvents, referencedJobIds: history.jobIds, now: 0 });
    assert.equal(stats.child.usage.input, 7);
    assert.equal(stats.child.usage.turns, 1);
  });
}

test("invalid continuation boundaries cannot turn legacy history into new output", () => {
  for (const metadata of [null, {}, { version: 2 }, { version: 1, inheritedEntries: -1 }]) {
    const filter = newExecutionEntryFilter(metadata, "new");
    assert.equal(filter({ type: "session", version: 3, id: "new" }), false);
    assert.equal(filter({ type: "message", message: { role: "assistant" } }), false);
  }
});
