import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import {
  EXPLORATION_BUDGET_LIMIT,
  collectBranchDelegation,
  evaluateParentToolCall as evaluateRawParentToolCall,
  isFinalVerificationBash,
  parentExplorationAdvisory,
  isParentWorkflowMetadataPath,
  isReadOnlyBash,
} from "../parent-guard.mjs";

function evaluateParentToolCall(event, options = {}) {
  return evaluateRawParentToolCall(event, { env: {}, authorizeParent: () => true, ...options });
}

const READ_ONLY_PARENT_TOOL_NAMES = ["read", "grep", "find", "ls", "memory_search", "exa_search"];
const EFFECT_PARENT_TOOL_NAMES = ["bash", "powershell", "python", "edit", "write"];
const PARENT_TOOL_NAMES = [...READ_ONLY_PARENT_TOOL_NAMES, ...EFFECT_PARENT_TOOL_NAMES];

function user(id) {
  return {
    type: "message",
    id,
    message: { role: "user", content: "delegated task" },
  };
}

function startCall(id, agent) {
  return {
    type: "message",
    id: `${id}-assistant`,
    message: {
      role: "assistant",
      content: [
        {
          type: "toolCall",
          id,
          name: "subagent",
          arguments: {
            action: "start",
            agent,
            task: "delegated task",
          },
        },
      ],
    },
  };
}

function fixedStartCall(id, name, agent = "scout") {
  const task = {
    agent,
    task: "delegated task",
    summary: "Delegated task",
    model: "test/model",
  };
  if (name.endsWith("_bound")) {
    task.goalBinding = {
      expectedRevision: 1,
      requirementIds: ["AC-1"],
      assignment: "Inspect the assigned task.",
      constraints: ["Remain read-only."],
      completionConditions: ["Return one result."],
    };
  }
  const argumentsValue = name.includes("_many") ? { tasks: [task] } : task;
  return {
    type: "message",
    id: `${id}-assistant`,
    message: {
      role: "assistant",
      content: [{ type: "toolCall", id, name, arguments: argumentsValue }],
    },
  };
}

function fixedStartResult(
  id,
  name,
  agent,
  state = "running",
  isError = false,
  toolCallId = id,
) {
  return {
    type: "message",
    id: `${id}-result`,
    message: {
      role: "toolResult",
      toolCallId,
      toolName: name,
      isError,
      details: { action: "start", jobs: [job(id, agent, state)] },
    },
  };
}

function job(id, agent, state) {
  return { job: { id, agent, state } };
}

function subagentResult(id, action, jobs) {
  return {
    type: "message",
    id: `${id}-result`,
    message: {
      role: "toolResult",
      toolCallId: id,
      toolName: "subagent",
      details: { action, jobs },
    },
  };
}

function workflowBranch(agent, state = "completed") {
  const id = `${agent}-job`;
  return [
    user("workflow-user"),
    startCall(id, agent),
    subagentResult(id, "start", [job(id, agent, state)]),
  ];
}

function continuationBranch(firstState, secondState) {
  const id = "implementer-continuation";
  return [
    ...workflowBranch("implementer", firstState),
    user("continuation-user"),
    startCall(id, "implementer"),
    subagentResult(id, "start", [job(id, "implementer", secondState)]),
  ];
}

function event(toolName) {
  const input = {
    read: { path: "src/file.ts" },
    grep: { pattern: "text", path: "src" },
    find: { pattern: "*.ts", path: "src" },
    ls: { path: "src" },
    bash: { command: "git status --short" },
    powershell: { command: "Get-ChildItem" },
    edit: { path: "src/file.ts" },
    write: { path: "src/file.ts" },
    subagent: { action: "status", jobId: "job" },
  };
  return { toolName, input: input[toolName] ?? {} };
}

function bashEvent(command) {
  return { toolName: "bash", input: { command } };
}

test("preapproval execution still routes through independent security", async () => {
  for (const command of ["git diff", "git status --short", "git diff --check", "git log --oneline"]) {
    assert.equal(await evaluateRawParentToolCall(bashEvent(command), { env: {} }), undefined, command);
  }
});

test("strict mode denies formal writes and unknown effects without authorization", async () => {
  for (const call of [event("edit"), event("write"),
    { toolName: "unknown_nested_tool", input: {} }]) {
    assert.equal((await evaluateRawParentToolCall(call, { env: {} }))?.block, true, call.toolName);
  }
  for (const call of [bashEvent("touch output"), event("powershell"), event("python")]) {
    assert.equal(await evaluateRawParentToolCall(call, { env: {} }), undefined, call.toolName);
  }
});

test("formal file effects require a task grant", async () => {
  for (const toolName of ["edit", "write"]) {
    const call = event(toolName);
    assert.equal(await evaluateParentToolCall(call, { branch: workflowBranch("scout", "running") }), undefined, toolName);
    assert.equal((await evaluateRawParentToolCall(call, { env: {} }))?.block, true, toolName);
  }
});

test("verified read-only search tools remain available", async () => {
  for (const toolName of ["memory_search", "exa_search"]) {
    assert.equal(await evaluateRawParentToolCall({ toolName, input: {} }, { env: {} }), undefined, toolName);
  }
});

test("strict mode routes durable memory writes without a project execution grant", async () => {
  const call = {
    toolName: "memory_save",
    input: { scope: "user", kind: "preference", subject: "fixture", content: "A durable user preference." },
  };
  for (const branch of [[], workflowBranch("implementer", "running"), workflowBranch("reviewer", "running"),
    [startCall("pending-memory-fixture", "implementer")]]) {
    assert.equal(await evaluateRawParentToolCall(call, { env: {}, branch }), undefined);
    assert.equal((await evaluateRawParentToolCall(event("write"), { env: {}, branch }))?.block, true);
  }
  assert.equal(await evaluateRawParentToolCall(call, { env: {}, authorizeParent: () => false }), undefined);
  assert.equal((await evaluateRawParentToolCall({ toolName: "memory_delete", input: {} }, { env: {} }))?.block, true);
});

test("strict mode routes known orchestration and goal tools to their own validators", async () => {
  for (const toolName of [
    "subagent", "subagent_interrupt", "subagent_send", "subagent_metrics",
    "subagent_start", "subagent_start_many", "subagent_start_bound",
    "subagent_start_many_bound", "subagent_followup", "subagent_followup_bound",
    "subagent_resume", "subagent_resume_bound", "agent_goal", "agent_goal_set",
    "agent_goal_revise", "agent_goal_record", "agent_goal_reaccept",
    "agent_goal_complete", "agent_goal_abandon", "agent_task_authorize", "agent_plan_authorize",
    "agent_authorization",
  ]) {
    assert.equal(
      await evaluateRawParentToolCall({ toolName, input: {} }, { env: {} }),
      undefined,
      toolName,
    );
  }
});

test("the model-only authorization management tool stays excluded from children", async () => {
  const { CHILD_EXCLUDED_ORCHESTRATION_TOOL_NAMES } = await import("../startup-contract.mjs");
  assert(CHILD_EXCLUDED_ORCHESTRATION_TOOL_NAMES.includes("agent_authorization"));
  // Parent guard sends it to its own validators instead of applying write rules.
  assert.equal(await evaluateRawParentToolCall({ toolName: "agent_authorization", input: { action: "status", kind: "light" } }, { env: {} }), undefined);
});

test("strict mode keeps bounded reads and safe plans available without effects", async () => {
  for (const call of [event("read"), event("grep"), event("find"), event("ls"),
    { toolName: "read", input: { path: "plans/plan.md" } },
    { toolName: "write", input: { path: "plans/plan.md" } },
    bashEvent("pwd"), bashEvent("node --check source.mjs")]) {
    assert.equal(await evaluateRawParentToolCall(call, { env: {} }), undefined, call.toolName);
  }
});

const INSPECTION_CONFLICTS = [
  ["active implementer", workflowBranch("implementer", "running")],
  ["active reviewer", workflowBranch("reviewer", "running")],
  ["pending implementer", [startCall("pending-impl", "implementer")]],
  ["pending reviewer", [startCall("pending-review", "reviewer")]],
  ["pending feasibility", [startCall("pending-feas", "feasibility")]],
];

for (const command of [
  "file -C -m magic",
  "file -Cm magic",
  "file -bC -m magic",
  "file --compile -m magic",
  "file --compile --magic-file=magic",
  "git grep --open-files-in-pager=rm needle",
  "git grep --open-files-in-pager needle",
  "git grep --open-files-in-p=sh needle",
  "git grep -Osh pattern",
  "git grep -O pattern",
  "git grep -nOsh pattern",
]) {
  test(`RQ-001 rejects effectful inspection: ${command}`, async () => {
    for (const [label, branch] of INSPECTION_CONFLICTS) {
      assert.equal((await evaluateParentToolCall(bashEvent(command), { branch }))?.block, true, label);
    }
  });
}

for (const command of [
  "git log -- src/file.ts",
  "git diff -- a b",
  "git show -- plan.md",
  "git log -- --output=filename",
]) {
  test(`MT-002 git option terminators still require execute authorization: ${command}`, async () => {
    for (const [label, branch] of INSPECTION_CONFLICTS) {
      assert.equal((await evaluateParentToolCall(bashEvent(command), { branch }))?.block, true, label);
    }
  });
}

for (const command of ["sort -- file", "sort -- --output=filename"]) {
  test(`MT-002 safe option terminators remain read-only inspection: ${command}`, async () => {
    for (const [label, branch] of INSPECTION_CONFLICTS) {
      assert.equal(isReadOnlyBash(command), true, command);
      assert.equal(await evaluateParentToolCall(bashEvent(command), { branch }), undefined, label);
    }
  });
}

test("inspection controls preserve ordinary file operations and block Git or real output flags", async () => {
  for (const [label, branch] of INSPECTION_CONFLICTS) {
    for (const command of ["file src/file.ts", "file -b --mime-type src/file.ts", "sort -r file"]) {
      assert.equal(isReadOnlyBash(command), true, command);
      assert.equal(await evaluateParentToolCall(bashEvent(command), { branch }), undefined, `${label}: ${command}`);
    }
    for (const command of ["git grep -n needle", "git grep -F needle -- src"]) {
      assert.equal(isReadOnlyBash(command), false, command);
      assert.equal((await evaluateParentToolCall(bashEvent(command), { branch }))?.block, true, `${label}: ${command}`);
    }
    for (const command of ["git log --output=out -- src/file.ts", "git diff --out out -- a b",
      "git show --output out -- plan.md", "sort --output=out -- file",
      "sort --compress-program=writer -- file", "sort -roout -- file"]) {
      assert.equal((await evaluateParentToolCall(bashEvent(command), { branch }))?.block, true, `${label}: ${command}`);
    }
  }
});

test("MT-004 explains pending feasibility and unknown starts at the guard boundary", async () => {
  const unknown = fixedStartCall("unknown-start", "subagent_start");
  unknown.message.content[0].arguments = {};
  for (const [id, role, branch] of [
    ["pending-feas", "feasibility", [startCall("pending-feas", "feasibility")]],
    ["unknown-start", "unknown", [unknown]],
  ]) {
    const result = await evaluateParentToolCall(event("write"), { branch });
    assert.equal(result?.block, true);
    assert.ok(result.reason.includes(`pending start ${id} (${role})`));
    assert.match(result.reason, /pending non-scout or unknown starts/i);
    assert.match(result.reason, /start result.*job ID/i);
    assert.equal(await evaluateParentToolCall(event("read"), { branch }), undefined);
  }
});

test("MT-004 explains feasibility conflicts with unproven isolation", async () => {
  const result = await evaluateParentToolCall(event("write"), { branch: workflowBranch("feasibility", "running") });
  assert.equal(result?.block, true);
  assert.match(result.reason, /feasibility.*isolation.*unproven/i);
  assert.match(result.reason, /feasibility-job \(feasibility:running\)/);
  assert.match(result.reason, /wait.*wait_many/);
});

test("phase1 keeps inspection available during every active role", async () => {
  for (const agent of ["scout", "feasibility", "reviewer", "implementer"]) {
    const branch = workflowBranch(agent, "running");
    for (const call of [event("read"), event("grep"), event("find"), event("ls"),
      bashEvent("node --check source.mjs"),
      { toolName: "read", input: { path: "plans/plan.md" } }]) {
      assert.equal(await evaluateParentToolCall(call, { branch }), undefined, agent);
    }
  }
});

test("phase1 releases terminal workflow locks in the same and later user turns", async () => {
  for (const state of ["completed", "failed", "aborted", "orphaned"]) {
    for (const agent of ["reviewer", "implementer"]) {
      const branch = workflowBranch(agent, state);
      for (const entries of [branch, [...branch, user("later")]]) {
        assert.equal(await evaluateParentToolCall(event("write"), { branch: entries }), undefined);
        assert.equal(await evaluateParentToolCall(bashEvent("node --test test/x.mjs"), { branch: entries }), undefined);
      }
    }
  }
});

test("phase1 protects active writers, reviews, and unknown pending starts from effects", async () => {
  const unknown = fixedStartCall("unknown", "subagent_start");
  unknown.message.content[0].arguments = {};
  for (const branch of [workflowBranch("implementer", "running"),
    workflowBranch("reviewer", "running"), [unknown],
    [startCall("pending-impl", "implementer")], [startCall("pending-review", "reviewer")]]) {
    for (const call of [event("write"), event("python"), event("powershell"),
      bashEvent("node --test test/x.mjs"), bashEvent("npm test"), bashEvent("node script.mjs")]) {
      assert.equal((await evaluateParentToolCall(call, { branch }))?.block, true);
    }
    assert.equal(await evaluateParentToolCall(event("read"), { branch }), undefined);
  }
});

test("phase1 terminal labels do not override live or unverified process ownership", async () => {
  for (const evidence of [{ processAlive: true }, { childAlive: true },
    { supervisorIdentity: "unverified" }, { childIdentity: "owned" }]) {
    const branch = workflowBranch("implementer", "failed");
    const resolveJob = async () => ({ ...job("implementer-job", "implementer", "failed"), ...evidence });
    assert.equal((await evaluateParentToolCall(event("write"), { branch, resolveJob }))?.block, true);
    assert.equal(await evaluateParentToolCall(event("read"), { branch, resolveJob }), undefined);
  }
});

test("phase1 advisory counts successful results once and saturates after repeated inspection", () => {
  const branch = workflowBranch("scout");
  const explorationBudget = { used: 0 };
  const options = { branch, explorationBudget, env: {} };
  const result = { ...event("read"), content: [{ type: "text", text: "source" }], isError: false };
  for (let index = 0; index < 8; index += 1) {
    assert.equal(parentExplorationAdvisory({ ...result, isError: true }, options), undefined);
  }
  assert.equal(explorationBudget.used, 0);
  const advisories = Array.from({ length: 12 }, () => parentExplorationAdvisory(result, options));
  assert.equal(advisories.filter(Boolean).length, 1);
  assert.match(advisories.find(Boolean), /targeted scout/i);
  assert.equal(explorationBudget.used, EXPLORATION_BUDGET_LIMIT + 1);
  const repeatedResult = [...branch, subagentResult("again", "result", [job("scout-job", "scout", "completed")])];
  assert.equal(parentExplorationAdvisory(result, { ...options, branch: repeatedResult }), undefined);
});

test("phase1 advisories recognize owned results from a prior user turn", () => {
  const branch = [...workflowBranch("scout", "running"), user("later"),
    subagentResult("finished", "result", [job("scout-job", "scout", "completed")])];
  const explorationBudget = { used: 0 };
  const responses = Array.from({ length: 8 }, () => parentExplorationAdvisory(
    event("read"), { branch, explorationBudget, env: {} },
  ));
  assert.equal(responses.filter(Boolean).length, 1);
  const unrelated = [user("unrelated"), subagentResult("foreign", "result", [job("foreign", "scout", "completed")])];
  const untouched = { used: 0 };
  assert.equal(parentExplorationAdvisory(event("read"), { branch: unrelated, explorationBudget: untouched, env: {} }), undefined);
  assert.equal(untouched.used, 0);
});

test("active scouts allow independent parent work through the security gate", async () => {
  const branch = workflowBranch("scout", "running");
  assert.equal(collectBranchDelegation(branch).activeJobs.length, 1);
  for (const toolName of PARENT_TOOL_NAMES) {
    assert.equal(await evaluateParentToolCall(event(toolName), { branch }), undefined, toolName);
  }
});

test("same-batch read-only scout starts allow independent sibling tools", async () => {
  const branch = [user("same-batch-user"), startCall("same-batch-start", "scout")];
  for (const toolName of [...PARENT_TOOL_NAMES, "subagent"]) {
    assert.equal(await evaluateParentToolCall(event(toolName), { branch }), undefined, toolName);
  }
});

test("fixed startup names create pending locks and retained launch ownership", async () => {
  const variants = [
    ["subagent_start", "scout"],
    ["subagent_start_many", "reviewer"],
    ["subagent_start_bound", "feasibility"],
    ["subagent_start_many_bound", "scout"],
  ];
  for (const [name, agent] of variants) {
    const id = `${name}-job`;
    const pending = [user(`${name}-pending-user`), fixedStartCall(id, name, agent)];
    const pendingState = collectBranchDelegation(pending);
    assert.deepEqual(pendingState.pendingStarts.map((item) => item.id), [id], name);
    const pendingRead = await evaluateParentToolCall(event("read"), { branch: pending });
    assert.equal(pendingRead, undefined, `${name} permits inspection during startup`);

    const retained = [...pending, fixedStartResult(id, name, agent)];
    const retainedState = collectBranchDelegation(retained);
    assert.deepEqual([...retainedState.startedJobIds], [id], name);
    assert.equal(retainedState.activeJobs.length, 1, name);
    const activeBlock = await evaluateParentToolCall(event("write"), { branch: retained });
    assert.equal(Boolean(activeBlock?.block), agent !== "scout", `${name} respects the role conflict`);
  }
});

test("failed fixed startup results and agent_goal observations never establish ownership", async () => {
  const failed = [
    user("failed-start-user"),
    fixedStartCall("failed-start", "subagent_start", "scout"),
    fixedStartResult("failed-start", "subagent_start", "scout", "running", true),
  ];
  const state = collectBranchDelegation(failed);
  assert.deepEqual([...state.startedJobIds], []);
  assert.equal(state.activeJobs.length, 0);
  assert.equal(await evaluateParentToolCall(event("write"), { branch: failed }), undefined);
});

test("startup results without tool call IDs never establish ownership", async () => {
  const manual = [
    user("manual-start-user"),
    fixedStartResult("manual-start", "subagent_start", "scout", "running", false, ""),
  ];
  const state = collectBranchDelegation(manual);
  assert.deepEqual([...state.startedJobIds], []);
  assert.equal(state.activeJobs.length, 0);
  assert.equal(await evaluateParentToolCall(event("write"), { branch: manual }), undefined);
});

test("unrelated status lookups and terminal branch jobs do not block parent tools", async () => {
  const unrelated = [
    user("unrelated-user"),
    subagentResult("unrelated-status", "status", [
      job("other-session-job", "scout", "running"),
    ]),
  ];
  assert.equal(collectBranchDelegation(unrelated).activeJobs.length, 0);
  assert.equal(
    await evaluateParentToolCall(event("read"), { branch: unrelated }),
    undefined,
  );

  const terminal = workflowBranch("scout", "completed");
  assert.equal(collectBranchDelegation(terminal).activeJobs.length, 0);
  assert.equal(
    await evaluateParentToolCall(event("read"), { branch: terminal }),
    undefined,
  );
});

test("historical agent_goal queries and fixed goal mutations never establish branch job ownership", async () => {
  const goalResults = [
    ["agent_goal", "get"],
    ["agent_goal_set", "set"],
    ["agent_goal_revise", "revise"],
    ["agent_goal_record", "record"],
    ["agent_goal_reaccept", "reaccept"],
    ["agent_goal_complete", "complete"],
    ["agent_goal_abandon", "abandon"],
  ];
  const branch = [
    user("goal-observation-user"),
    ...goalResults.map(([toolName, operation], index) => ({
      type: "message",
      id: `goal-observation-${index}`,
      message: {
        role: "toolResult",
        toolCallId: `goal-${operation}`,
        toolName,
        details: {
          operation,
          audit: { observations: [job("foreign-job", "scout", "running")] },
        },
      },
    })),
  ];
  const state = collectBranchDelegation(branch);
  assert.deepEqual([...state.startedJobIds], []);
  assert.equal(state.activeJobs.length, 0);
  assert.equal(await evaluateParentToolCall(event("write"), { branch }), undefined);
});

test("delegated children bypass parent branch restrictions", async () => {
  const branch = workflowBranch("implementer", "running");
  assert.equal((await evaluateParentToolCall(event("write"), { branch }))?.block, true);
  assert.equal(
    await evaluateParentToolCall(event("write"), {
      branch,
      env: { PI_MULTI_AGENT_ROLE: "scout" },
    }),
    undefined,
  );
});

test("stale non-terminal branch snapshots are refreshed against retained jobs", async () => {
  const branch = workflowBranch("implementer", "running");

  const cleaned = await evaluateParentToolCall(event("write"), {
    branch,
    resolveJob: async () => undefined,
  });
  assert.equal(cleaned, undefined);

  const live = await evaluateParentToolCall(event("write"), {
    branch,
    resolveJob: async () => job("implementer-job", "implementer", "running"),
  });
  assert.equal(live?.block, true);

  const completed = await evaluateParentToolCall(event("write"), {
    branch,
    resolveJob: async () => job("implementer-job", "implementer", "completed"),
  });
  assert.equal(completed, undefined);
});

test("a lookup error does not clear a genuinely active job", async () => {
  const branch = workflowBranch("implementer", "running");
  const result = await evaluateParentToolCall(event("write"), {
    branch,
    resolveJob: async () => {
      throw new Error("unrelated lookup failure");
    },
  });
  assert.equal(result?.block, true);

  const withUnrelatedErrorResult = [
    ...workflowBranch("implementer", "running"),
    {
      type: "message",
      id: "unrelated-error",
      message: {
        role: "toolResult",
        toolCallId: "unrelated-status",
        toolName: "subagent",
        isError: true,
        details: { action: "status", jobs: [] },
      },
    },
  ];
  const stillActive = await evaluateParentToolCall(event("write"), {
    branch: withUnrelatedErrorResult,
    resolveJob: async (reference) => job(reference, "implementer", "running"),
  });
  assert.equal(stillActive?.block, true);
});

test("same-batch pending starts survive live refresh of other jobs", async () => {
  const branch = [user("batch-user"), startCall("batch-start", "implementer")];
  const result = await evaluateParentToolCall(event("write"), {
    branch,
    resolveJob: async () => undefined,
  });
  assert.equal(result?.block, true);
  assert.match(result.reason, /pending start batch-start/);
});

test("strict mode blocks active writer effects while preserving plans", async () => {
  const branch = workflowBranch("implementer", "running");
  const blockedEdit = await evaluateParentToolCall(event("edit"), {
    branch,
    cwd: "/workspace/project",
  });
  assert.equal(blockedEdit?.block, true);
  assert.match(blockedEdit.reason, /shared workspace writer or reviewer/);

  assert.equal(
    await evaluateParentToolCall(
      { toolName: "edit", input: { path: "plans/accepted-plan.md" } },
      { branch, cwd: "/workspace/project" },
    ),
    undefined,
  );
  assert.equal(
    await evaluateParentToolCall(
      { toolName: "write", input: { path: "/workspace/project/plans/note.md" } },
      { branch, cwd: "/workspace/project" },
    ),
    undefined,
  );

  const mutatingBash = await evaluateParentToolCall(
    { toolName: "bash", input: { command: "git commit -m update" } },
    { branch, cwd: "/workspace/project" },
  );
  assert.equal(mutatingBash?.block, true);
  assert.match(mutatingBash.reason, /shared workspace writer or reviewer/);
  assert.equal(
    (await evaluateParentToolCall(
      { toolName: "bash", input: { command: "git diff --check" } },
      { branch, cwd: "/workspace/project" },
    ))?.block,
    true,
  );
  assert.equal(isReadOnlyBash("sort -o output.txt input.txt"), false);
});

test("active reviews preserve a stable workspace and direct mode is an escape", async () => {
  const reviewerBranch = workflowBranch("reviewer", "running");
  const strict = await evaluateParentToolCall(event("write"), {
    branch: reviewerBranch,
    cwd: "/workspace/project",
  });
  assert.equal(strict?.block, true);
  assert.match(strict.reason, /shared workspace writer or reviewer/);

  assert.equal(
    await evaluateParentToolCall(event("write"), {
      branch: reviewerBranch,
      cwd: "/workspace/project",
      mode: "direct",
    }),
    undefined,
  );
});

test("failed implementer history releases writes across later user messages", async () => {
  const failed = workflowBranch("implementer", "failed");
  const firstTurn = await evaluateParentToolCall(event("edit"), {
    branch: failed,
    cwd: "/workspace/project",
  });
  assert.equal(firstTurn, undefined);

  const laterTurn = [...failed, user("next-user-turn")];
  for (const toolName of ["edit", "write", "powershell"]) {
    const result = await evaluateParentToolCall(event(toolName), {
      branch: laterTurn,
      cwd: "/workspace/project",
    });
    assert.equal(result, undefined, `${toolName} is released`);
  }
  const mutatingBash = await evaluateParentToolCall(
    { toolName: "bash", input: { command: "git commit -am update" } },
    { branch: laterTurn, cwd: "/workspace/project" },
  );
  assert.equal(mutatingBash, undefined);
  assert.equal(
    await evaluateParentToolCall(
      { toolName: "write", input: { path: "plans/note.md" } },
      { branch: laterTurn, cwd: "/workspace/project" },
    ),
    undefined,
  );
});

test("a later completed implementer clears the continuation lock", async () => {
  const completedContinuation = continuationBranch("failed", "completed");
  const sameTurn = await evaluateParentToolCall(event("edit"), {
    branch: completedContinuation,
    cwd: "/workspace/project",
  });
  assert.equal(sameTurn, undefined);

  const thirdTurn = [...completedContinuation, user("third-user-turn")];
  assert.equal(
    await evaluateParentToolCall(event("edit"), {
      branch: thirdTurn,
      cwd: "/workspace/project",
    }),
    undefined,
  );
});

test("a failed continuation releases writes and a running continuation stays protected", async () => {
  const failedAgain = [
    ...continuationBranch("failed", "failed"),
    user("third-user-turn"),
  ];
  const blocked = await evaluateParentToolCall(event("edit"), {
    branch: failedAgain,
    cwd: "/workspace/project",
  });
  assert.equal(blocked, undefined);

  const running = continuationBranch("failed", "running");
  const protectedResult = await evaluateParentToolCall(event("write"), {
    branch: running,
    resolveJob: async (reference) => job(reference, "implementer", "running"),
  });
  assert.equal(protectedResult?.block, true);

  assert.equal(
    await evaluateParentToolCall(event("edit"), {
      branch: failedAgain,
      cwd: "/workspace/project",
      mode: "direct",
    }),
    undefined,
  );
});

test("phase1 read-only classification rejects output operands and shell expansion", async () => {
  const branch = workflowBranch("implementer", "running");
  for (const command of ["./git status", "./rg pattern src", "uniq input.txt output.txt",
    "sort -ooutput.txt input.txt", "sort --out=output.txt input.txt", "sort -rooutput.txt input.txt",
    "git $FLAGS diff", "find src -ex\\ec rm {} +", "rg --pre=writer pattern src",
    "sort --compress-program=writer input.txt", "fd -Xwriter", "git diff --out=output.txt",
    "node --check $FLAGS",
    "node --test test/x.mjs", "python -m pytest", "git diff > output.txt"]) {
    assert.equal(isReadOnlyBash(command), false, command);
    assert.equal((await evaluateParentToolCall(bashEvent(command), { branch }))?.block, true, command);
  }
});

test("phase1 feasibility writes conflict only when isolation is not proven", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-parent-isolation-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const parentRoot = path.join(root, "parent");
  const scratch = path.join(root, "scratch");
  await fs.mkdir(parentRoot);
  await fs.mkdir(scratch);
  const alias = path.join(root, "parent-alias");
  await fs.symlink(parentRoot, alias);
  const branch = workflowBranch("feasibility", "running");
  for (const [metadata, blocked] of [
    [{ mode: "research" }, false],
    [{ mode: "scratch", cwd: scratch }, false],
    [{ mode: "worktree", cwd: parentRoot }, true],
    [{ mode: "scratch", cwd: alias }, true],
    [{ mode: "scratch" }, true],
    [{}, true],
  ]) {
    const resolveJob = async () => ({ job: { id: "feasibility-job", agent: "feasibility", state: "running", ...metadata } });
    assert.equal(Boolean((await evaluateParentToolCall(event("write"), { branch, cwd: parentRoot, resolveJob }))?.block), blocked);
  }
});

test("read-only bash rejects all Git commands, output, config, and fd exec escapes", () => {
  const rejected = [
    "git diff",
    "git diff --check",
    "git diff --stat",
    "git status --short",
    "git log --oneline -5",
    "git show HEAD",
    "git diff --output=src/file.ts",
    "git log --output build/log.txt",
    "git show --output=out.patch HEAD",
    "git -c diff.external=evil diff",
    "git --config-env=diff.external=ENV diff",
    "git -p status",
    "git --paginate status",
    "git diff --ext-diff",
    "git diff --textconv",
    "fd -x rm",
    "fd --exec rm",
    "fd -X rm",
    "fd --exec-batch=rm",
    "fd --exec-batch rm",
    "sort -o output.txt input.txt",
  ];
  for (const command of rejected) {
    assert.equal(isReadOnlyBash(command), false, command);
  }

  const allowed = [
    "fd -e ts pattern src",
    "fd pattern src",
    "find src -name '*.ts'",
    "rg pattern src",
    "file -b --mime-type src/file.ts",
    "sort -r src/file.ts",
  ];
  for (const command of allowed) {
    assert.equal(isReadOnlyBash(command), true, command);
  }
});

test("post-result exploration is advisory and resets at a new user turn", async () => {
  const branch = workflowBranch("feasibility");
  const explorationBudget = { used: 0 };
  for (let index = 0; index < EXPLORATION_BUDGET_LIMIT; index += 1) {
    assert.equal(parentExplorationAdvisory(event("read"), { branch, explorationBudget, env: {} }), undefined);
  }
  assert.match(parentExplorationAdvisory(event("read"), { branch, explorationBudget, env: {} }), /targeted scout/);
  assert.equal(await evaluateParentToolCall(event("read"), { branch }), undefined);
  const nextTurn = [...branch, ...workflowBranch("reviewer")];
  assert.equal(parentExplorationAdvisory(event("read"), { branch: nextTurn, explorationBudget, env: {} }), undefined);
  assert.equal(explorationBudget.used, 1);
});

test("verification and plans metadata results do not consume the advisory budget", () => {
  const branch = workflowBranch("feasibility");
  const explorationBudget = { used: 0 };
  for (let index = 0; index < 6; index += 1) {
    for (const call of [bashEvent("node --test test/x.test.mjs"),
      bashEvent("node --check source.mjs"), bashEvent("git diff --check"),
      { toolName: "write", input: { path: "plans/note.md" } },
      { toolName: "read", input: { path: "plans/note.md" } }]) {
      assert.equal(parentExplorationAdvisory(call, {
        branch, explorationBudget, cwd: "/workspace/project", env: {},
      }), undefined);
    }
  }
  assert.equal(explorationBudget.used, 0);
});

test("plans metadata stays writable while an active writer blocks other effects", async () => {
  const branch = workflowBranch("implementer", "running");
  assert.equal(
    await evaluateParentToolCall(
      { toolName: "edit", input: { path: "plans/accepted-plan.md" } },
      { branch, cwd: "/workspace/project" },
    ),
    undefined,
  );
  const blocked = await evaluateParentToolCall(event("edit"), {
    branch,
    cwd: "/workspace/project",
  });
  assert.equal(blocked?.block, true);
});

test("nested Markdown plans stay writable while active and reject escape paths", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-parent-guard-plans-"));
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), "pi-parent-guard-outside-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  t.after(() => fs.rm(outside, { recursive: true, force: true }));

  const nestedPlan = "dot_pi/agent/extensions/multi-agent/plans/approved.md";
  await fs.mkdir(path.dirname(path.join(root, nestedPlan)), { recursive: true });
  await fs.mkdir(path.join(root, "plans"), { recursive: true });
  await fs.symlink(outside, path.join(root, "plans", "outside"), "dir");

  assert.equal(isParentWorkflowMetadataPath(root, "plans/root.md"), true);
  assert.equal(isParentWorkflowMetadataPath(root, nestedPlan), true);
  assert.equal(isParentWorkflowMetadataPath(root, `@${nestedPlan}`), true);
  assert.equal(
    isParentWorkflowMetadataPath(root, "dot_pi/agent/extensions/multi-agent/plans/write.mjs"),
    false,
  );
  assert.equal(isParentWorkflowMetadataPath(root, path.join(outside, "plan.md")), false);
  assert.equal(isParentWorkflowMetadataPath(root, "plans/outside/escape.md"), false);

  const branch = workflowBranch("implementer", "running");
  assert.equal(
    await evaluateParentToolCall(
      { toolName: "write", input: { path: nestedPlan } },
      { branch, cwd: root },
    ),
    undefined,
  );
  const codeWrite = await evaluateParentToolCall(
    { toolName: "write", input: { path: "dot_pi/agent/extensions/multi-agent/plans/write.mjs" } },
    { branch, cwd: root },
  );
  assert.equal(codeWrite?.block, true);
  const symlinkWrite = await evaluateParentToolCall(
    { toolName: "edit", input: { path: "plans/outside/escape.md" } },
    { branch, cwd: root },
  );
  assert.equal(symlinkWrite?.block, true);
});

test("final verification stays available during an active writer for non-Git checks", async () => {
  const branch = workflowBranch("implementer", "running");

  for (const command of [
    "sha256sum dot_pi/agent/extensions/security/gate.ts",
    "cmp left.txt right.txt",
    "node --check dot_pi/agent/extensions/multi-agent/parent-guard.mjs",
  ]) {
    assert.equal(isFinalVerificationBash(command), true, command);
    assert.equal(await evaluateParentToolCall(bashEvent(command), { branch }), undefined, command);
  }

  for (const command of [
    "git diff --check -- dot_pi/agent/extensions/security/gate.ts",
    "git diff --check",
    "git status --short",
  ]) {
    assert.equal(isFinalVerificationBash(command), false, command);
    assert.equal(isReadOnlyBash(command), false, command);
    assert.equal((await evaluateParentToolCall(bashEvent(command), { branch }))?.block, true, command);
  }

  const arbitraryNode = await evaluateParentToolCall(
    bashEvent("node script.mjs --check"),
    { branch },
  );
  assert.equal(arbitraryNode?.block, true);
});

test("final verification permits only bounded non-Git integrity and syntax commands", () => {
  for (const command of [
    "sha256sum source.mjs",
    "cmp -s first.mjs second.mjs",
    "node --check source.mjs",
    "bun --check source.mjs",
  ]) {
    assert.equal(isFinalVerificationBash(command), true, command);
  }

  for (const command of [
    "sha256sum",
    "sha256sum --check hashes.txt",
    "cmp first.mjs second.mjs third.mjs",
    "cmp -l first.mjs second.mjs",
    "git diff --check",
    "git diff --check -- source.mjs test/source.test.mjs",
    "git diff --check --output=out.patch",
    "node script.mjs --check",
    "node --check source.mjs | tee output.txt",
    "node --check source.mjs > output.txt",
    "node --check $(command)",
  ]) {
    assert.equal(isFinalVerificationBash(command), false, command);
  }
});

test("static verification requires bare executable tokens and executable checks wait for release", async () => {
  const branch = workflowBranch("implementer", "running");

  const allowedFinal = [
    "sha256sum source.mjs",
    "cmp first.mjs second.mjs",
    "node --check source.mjs",
    "bun --check source.mjs",
  ];
  for (const command of allowedFinal) {
    assert.equal(isFinalVerificationBash(command), true, command);
    assert.equal(await evaluateParentToolCall(bashEvent(command), { branch }), undefined, command);
  }
  for (const command of ["git diff --check", "git diff --check -- source.mjs test/source.test.mjs"]) {
    assert.equal(isFinalVerificationBash(command), false, command);
    assert.equal((await evaluateParentToolCall(bashEvent(command), { branch }))?.block, true, command);
  }

  const executableChecks = [
    "node --test test/source.test.mjs",
    "bun --test test/source.test.mjs",
    "python -m pytest tests/test_app.py",
    "npm run lint",
    "timeout 600 node --test test/source.test.mjs",
    "cd src && pytest -q",
  ];
  for (const command of executableChecks) {
    assert.equal(isFinalVerificationBash(command), false, command);
    for (const agent of ["implementer", "reviewer"]) {
      const running = workflowBranch(agent, "running");
      assert.equal((await evaluateParentToolCall(bashEvent(command), { branch: running }))?.block, true, command);
      assert.equal(await evaluateParentToolCall(bashEvent(command), {
        branch: running, resolveJob: async () => job(`${agent}-job`, agent, "completed"),
      }), undefined, command);
    }
  }

  const rejectedFinal = [
    "./sha256sum source.mjs",
    "/arbitrary/path/sha256sum source.mjs",
    "tools\\sha256sum source.mjs",
    "./node --check source.mjs",
    "/arbitrary/path/node --check source.mjs",
    "./bun --check source.mjs",
    "/arbitrary/path/bun --check source.mjs",
  ];
  const rejectedTests = [
    "./node --test test/source.test.mjs",
    "/arbitrary/path/node --test test/source.test.mjs",
    "./bun --test test/source.test.mjs",
    "/arbitrary/path/bun --test test/source.test.mjs",
  ];

  for (const command of rejectedFinal) {
    assert.equal(isFinalVerificationBash(command), false, command);
  }
  for (const command of [...rejectedFinal, ...rejectedTests]) {
    const result = await evaluateParentToolCall(bashEvent(command), { branch });
    assert.equal(result?.block, true, command);
  }
});
