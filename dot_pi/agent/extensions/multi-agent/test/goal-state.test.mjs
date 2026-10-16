import assert from "node:assert/strict";
import test from "node:test";
import {
  BranchGoalStore,
  GOAL_ENTRY_TYPE,
  GOAL_LIMITS,
  abandonGoal,
  attachGoalJob,
  bindGoalDispatch,
  completeGoal,
  createGoal,
  pendingRequirementIds,
  recordGoal,
  reconstructGoalState,
  reviseGoal,
  validateGoalBinding,
  validateGoalSnapshot,
} from "../goal-state.mjs";
import { GOAL_BINDING_LIMITS } from "../goal-binding.mjs";

const TIME = "2026-01-01T00:00:00.000Z";

function definition(requirements = ["AC-1"]) {
  return {
    goalId: "goal-main",
    objective: "Keep a direct task aligned with explicit evidence.",
    constraints: ["Use deterministic checks."],
    requirements: requirements.map((id) => ({
      id,
      description: `Satisfy ${id} with accepted evidence.`,
    })),
  };
}

function directEvidence(requirementIds, reference = "node --test test/goal-state.test.mjs") {
  return { requirementIds, reference };
}

function binding(revision = 1) {
  return {
    version: 1,
    goalId: "goal-main",
    goalRevision: revision,
    requirementIds: ["AC-1"],
    assignment: "Inspect the assigned evidence only.",
    constraints: ["Remain read-only."],
    completionConditions: ["Return a finding with a reproducible reference."],
  };
}

test("goal state requires explicit current evidence before completion", () => {
  let goal = createGoal(definition(["AC-1", "AC-2"]), { now: TIME });
  assert.deepEqual(pendingRequirementIds(goal), ["AC-1", "AC-2"]);
  assert.throws(
    () => completeGoal(goal, 1, { now: TIME }),
    /requirements still need accepted evidence: AC-1, AC-2/,
  );

  goal = recordGoal(
    goal,
    { expectedRevision: 1, evidence: directEvidence(["AC-1"]) },
    { now: TIME },
  );
  assert.equal(goal.requirements[0].status, "satisfied");
  assert.equal(goal.requirements[1].status, "pending");
  assert.throws(
    () => completeGoal(goal, 1, { now: TIME }),
    /AC-2/,
  );

  goal = recordGoal(
    goal,
    { expectedRevision: 1, evidence: directEvidence(["AC-2"], "artifact:report.txt") },
    { now: TIME },
  );
  goal = completeGoal(goal, 1, { now: TIME });
  assert.equal(goal.status, "completed");
});

test("goal revisions preserve history and invalidate current acceptance", () => {
  let goal = createGoal(definition(), { now: TIME });
  goal = recordGoal(
    goal,
    { expectedRevision: 1, evidence: directEvidence(["AC-1"]) },
    { now: TIME },
  );
  const firstEvidence = goal.evidence[0].id;
  goal = reviseGoal(
    goal,
    {
      expectedRevision: 1,
      ...definition(),
      objective: "Use revised acceptance criteria.",
    },
    { now: TIME },
  );

  assert.equal(goal.revision, 2);
  assert.equal(goal.requirements[0].status, "pending");
  assert.equal(goal.evidence[0].id, firstEvidence);
  assert.equal(goal.evidence[0].acceptedRevision, 1);
  assert.throws(
    () =>
      recordGoal(
        goal,
        { expectedRevision: 1, evidence: directEvidence(["AC-1"], "stale") },
        { now: TIME },
      ),
    /not expected revision 1/,
  );
  assert.throws(
    () =>
      reviseGoal(
        goal,
        {
          expectedRevision: 2,
          ...definition(),
          requirements: [{ id: "AC-1", description: "An unrelated requirement." }],
        },
        { now: TIME },
      ),
    /already describes a different requirement/,
  );
});

test("stable requirement IDs cannot be repurposed after an intermediate revision", () => {
  let goal = createGoal(definition(["AC-1"]), { now: TIME });
  goal = reviseGoal(
    goal,
    {
      expectedRevision: 1,
      ...definition(["AC-2"]),
      objective: "Use a different current requirement without deleting audit identity.",
    },
    { now: TIME },
  );
  assert.deepEqual(goal.requirements.map((requirement) => requirement.id), ["AC-2"]);
  assert.deepEqual(
    goal.requirementCatalog.map((requirement) => requirement.id),
    ["AC-1", "AC-2"],
  );
  assert.throws(
    () =>
      reviseGoal(
        goal,
        {
          expectedRevision: 2,
          ...definition(["AC-1"]),
          requirements: [{ id: "AC-1", description: "An unrelated replacement." }],
        },
        { now: TIME },
      ),
    /already describes a different requirement/,
  );
});

test("old delegated evidence requires explicit reacceptance with trusted provenance", () => {
  let goal = createGoal(definition(), { now: TIME });
  const dispatched = bindGoalDispatch(goal, {
    expectedRevision: 1,
    requirementIds: ["AC-1"],
    assignment: "Inspect the artifact.",
    constraints: ["Stay within assigned scope."],
    completionConditions: ["Cite the artifact."],
  });
  goal = attachGoalJob(goal, "job-1", dispatched, { now: TIME });
  goal = reviseGoal(
    goal,
    {
      expectedRevision: 1,
      ...definition(),
      objective: "Revalidate the artifact against revision two.",
    },
    { now: TIME },
  );

  assert.throws(
    () =>
      recordGoal(
        goal,
        {
          expectedRevision: 2,
          jobId: "job-1",
          evidence: {
            requirementIds: ["AC-1"],
            reference: "finding:job-1",
            jobId: "job-1",
          },
        },
        { now: TIME, jobBinding: dispatched },
      ),
    /explicit reaccept/,
  );

  assert.throws(
    () =>
      recordGoal(
        goal,
        {
          expectedRevision: 2,
          jobId: "job-1",
          disposition: "accepted",
        },
        { now: TIME, jobBinding: dispatched },
      ),
    /explicit reaccept/,
  );

  goal = recordGoal(
    goal,
    {
      expectedRevision: 2,
      jobId: "job-1",
      evidence: {
        requirementIds: ["AC-1"],
        reference: "finding:job-1",
        jobId: "job-1",
      },
    },
    { now: TIME, jobBinding: dispatched, acceptance: "reaccept" },
  );
  assert.equal(goal.requirements[0].status, "satisfied");
  assert.equal(goal.evidence.at(-1).acceptedRevision, 2);
  assert.equal(goal.evidence.at(-1).dispatchedRevision, 1);
  assert.equal(goal.evidence.at(-1).revalidatedFromRevision, 1);
  assert.equal(goal.dispositions.at(-1).disposition, "accepted");
  assert.equal(validateGoalSnapshot(goal).evidence.at(-1).revalidatedFromRevision, 1);

  assert.throws(
    () =>
      recordGoal(
        goal,
        {
          expectedRevision: 2,
          evidence: {
            requirementIds: ["AC-1"],
            reference: "finding:forged-version",
            revalidateFromRevision: 1,
          },
        },
        { now: TIME },
      ),
    /does not accept revalidateFromRevision/,
  );
});

test("reaccept rejects direct evidence and current or future delegated revisions", () => {
  let goal = createGoal(definition(), { now: TIME });
  goal = reviseGoal(
    goal,
    {
      expectedRevision: 1,
      ...definition(),
      objective: "Test delegated revision boundaries.",
    },
    { now: TIME },
  );
  const current = binding(2);
  const future = binding(3);
  const record = (jobId, jobBinding) =>
    recordGoal(
      goal,
      {
        expectedRevision: 2,
        jobId,
        evidence: {
          requirementIds: ["AC-1"],
          reference: `finding:${jobId}`,
          jobId,
        },
      },
      { now: TIME, jobBinding, acceptance: "reaccept" },
    );

  assert.throws(() => record("job-current", current), /older dispatched goal revision/);
  assert.throws(() => record("job-future", future), /older dispatched goal revision/);
  assert.throws(
    () =>
      recordGoal(
        goal,
        {
          expectedRevision: 2,
          evidence: directEvidence(["AC-1"], "finding:direct"),
        },
        { now: TIME, acceptance: "reaccept" },
      ),
    /validated branch-owned delegated job result/,
  );
});

test("delegated evidence stays within the frozen requirement assignment", () => {
  const goal = createGoal(definition(["AC-1", "AC-2"]), { now: TIME });
  const dispatched = bindGoalDispatch(goal, {
    expectedRevision: 1,
    requirementIds: ["AC-1"],
    assignment: "Inspect AC-1 only.",
    constraints: ["Stay in assignment."],
    completionConditions: ["Report AC-1 evidence."],
  });
  assert.throws(
    () =>
      recordGoal(
        goal,
        {
          expectedRevision: 1,
          jobId: "job-1",
          evidence: {
            requirementIds: ["AC-2"],
            reference: "finding:job-1",
            jobId: "job-1",
          },
        },
        { now: TIME, jobBinding: dispatched },
      ),
    /was not assigned/,
  );
});

test("goal binding text counts Unicode code points and preserves a compatible total byte budget", () => {
  const supplementary = "😀";
  const maximumBinding = {
    ...binding(),
    assignment: supplementary.repeat(GOAL_BINDING_LIMITS.assignmentCodePoints),
    constraints: Array.from(
      { length: GOAL_BINDING_LIMITS.constraintItems },
      () => supplementary.repeat(GOAL_BINDING_LIMITS.constraintCodePoints),
    ),
    completionConditions: Array.from(
      { length: GOAL_BINDING_LIMITS.completionConditionItems },
      () => supplementary.repeat(GOAL_BINDING_LIMITS.completionConditionCodePoints),
    ),
  };
  const normalized = validateGoalBinding(maximumBinding);
  assert.equal([...normalized.assignment].length, GOAL_BINDING_LIMITS.assignmentCodePoints);
  assert.equal(
    Buffer.byteLength(normalized.assignment, "utf8"),
    GOAL_BINDING_LIMITS.assignmentUtf8Bytes,
  );
  assert.equal(
    Buffer.byteLength(normalized.constraints.join(""), "utf8"),
    GOAL_BINDING_LIMITS.constraintTotalUtf8Bytes,
  );
  assert.equal(
    Buffer.byteLength(normalized.completionConditions.join(""), "utf8"),
    GOAL_BINDING_LIMITS.completionConditionTotalUtf8Bytes,
  );

  assert.doesNotThrow(() => validateGoalBinding(binding()));
  assert.doesNotThrow(() =>
    validateGoalBinding({
      ...binding(),
      completionConditions: ["a".repeat(201), "汉".repeat(201), supplementary.repeat(256)],
    }),
  );
  assert.throws(
    () =>
      validateGoalBinding({
        ...binding(),
        assignment: supplementary.repeat(GOAL_BINDING_LIMITS.assignmentCodePoints + 1),
      }),
    /1024 Unicode code points/,
  );
  assert.throws(
    () =>
      validateGoalBinding({
        ...binding(),
        constraints: [supplementary.repeat(257)],
      }),
    /256 Unicode code points/,
  );
  assert.throws(
    () =>
      validateGoalBinding({
        ...binding(),
        constraints: Array.from({ length: 9 }, () => "bounded constraint"),
      }),
    /at most 8 items/,
  );
  assert.throws(
    () =>
      validateGoalBinding({
        ...binding(),
        completionConditions: Array.from({ length: 9 }, () => "bounded completion"),
      }),
    /at most 8 items/,
  );
});

test("goal snapshots reconstruct only from the selected raw branch", async () => {
  const goal = createGoal(definition(), { now: TIME });
  const beforeGoal = [{ type: "message", id: "before", message: { role: "user" } }];
  const afterGoal = [
    ...beforeGoal,
    { type: "custom", id: "goal-entry", customType: GOAL_ENTRY_TYPE, data: goal },
    { type: "compaction", id: "compact", summary: "goal omitted from model projection" },
  ];
  const reconstructed = reconstructGoalState(afterGoal);
  assert.equal(reconstructed.state?.goalId, "goal-main");
  assert.equal(reconstructGoalState(beforeGoal).state, undefined);

  const malformedNewer = [
    ...afterGoal,
    {
      type: "custom",
      id: "bad-goal-entry",
      customType: GOAL_ENTRY_TYPE,
      data: { version: 999 },
    },
  ];
  const recovered = reconstructGoalState(malformedNewer);
  assert.equal(recovered.state?.goalId, "goal-main");
  assert.equal(recovered.invalidEntries.length, 1);

  let branch = malformedNewer;
  const store = new BranchGoalStore({
    getBranch: () => branch,
    appendEntry(customType, data) {
      branch = [...branch, { type: "custom", id: "should-not-write", customType, data }];
    },
  });
  await assert.rejects(
    store.mutate((state) => abandonGoal(state, 1, "unsafe", { now: TIME })),
    /newer goal snapshot.*malformed/,
  );
  assert.equal(branch.length, malformedNewer.length);
});

test("serialized store preserves concurrent records and rejects a late branch write", async () => {
  let branch = [];
  let sessionId = "session-a";
  let branchToken = "branch-a";
  let sequence = 0;
  const store = new BranchGoalStore({
    getBranch: () => branch,
    getSessionId: () => sessionId,
    getBranchToken: () => branchToken,
    appendEntry(customType, data) {
      sequence += 1;
      branch = [
        ...branch,
        { type: "custom", id: `goal-${sequence}`, customType, data },
      ];
    },
  });

  await store.mutate(() => createGoal(definition(["AC-1", "AC-2"]), { now: TIME }));
  await Promise.all([
    store.mutate((state) =>
      recordGoal(
        state,
        { expectedRevision: 1, evidence: directEvidence(["AC-1"], "file:a") },
        { now: TIME },
      ),
    ),
    store.mutate((state) =>
      recordGoal(
        state,
        { expectedRevision: 1, evidence: directEvidence(["AC-2"], "file:b") },
        { now: TIME },
      ),
    ),
  ]);
  assert.equal(store.read().state.evidence.length, 2);

  const late = store.mutate((state) =>
    abandonGoal(state, 1, "branch moved", { now: TIME }),
  );
  branchToken = "branch-b";
  branch = [];
  await assert.rejects(late, /no longer active/);
  assert.equal(branch.length, 0);
});

test("history reserves terminal capacity and closes full legacy snapshots", () => {
  const fillToTerminalBoundary = () => {
    let goal = createGoal(definition(), { now: TIME });
    for (let index = 0; index < GOAL_LIMITS.history - 2; index += 1) {
      goal = recordGoal(
        goal,
        {
          expectedRevision: 1,
          evidence: directEvidence(["AC-1"], `record:${index}`),
        },
        { now: TIME },
      );
    }
    return goal;
  };
  const fullHistory = () =>
    Array.from({ length: GOAL_LIMITS.history }, (_, index) => ({
      kind: index === 0 ? "set" : "record",
      revision: 1,
      at: TIME,
      detail: `legacy entry ${index}`,
    }));

  const completeBoundary = fillToTerminalBoundary();
  assert.equal(completeBoundary.history.length, GOAL_LIMITS.history - 1);
  assert.throws(
    () =>
      recordGoal(
        completeBoundary,
        {
          expectedRevision: 1,
          evidence: directEvidence(["AC-1"], "record:overflow"),
        },
        { now: TIME },
      ),
    /(?:reserve.*terminal|terminal.*reserve)/i,
  );
  const completed = completeGoal(completeBoundary, 1, { now: TIME });
  assert.equal(completed.status, "completed");
  assert.equal(completed.history.length, GOAL_LIMITS.history);
  assert.equal(completed.history.at(-1).kind, "complete");

  const abandonBoundary = fillToTerminalBoundary();
  const abandoned = abandonGoal(abandonBoundary, 1, "No longer needed.", { now: TIME });
  assert.equal(abandoned.status, "abandoned");
  assert.equal(abandoned.history.length, GOAL_LIMITS.history);
  assert.equal(abandoned.history.at(-1).kind, "abandon");

  let satisfied = createGoal(definition(), { now: TIME });
  satisfied = recordGoal(
    satisfied,
    { expectedRevision: 1, evidence: directEvidence(["AC-1"], "legacy:evidence") },
    { now: TIME },
  );
  const legacySatisfied = validateGoalSnapshot({
    ...satisfied,
    history: fullHistory(),
  });
  const legacyCompleted = completeGoal(legacySatisfied, 1, { now: TIME });
  assert.equal(legacyCompleted.history.length, GOAL_LIMITS.history);
  assert.equal(legacyCompleted.history.at(-1).kind, "complete");

  const legacyActive = validateGoalSnapshot({
    ...createGoal(definition(), { now: TIME }),
    history: fullHistory(),
  });
  const legacyAbandoned = abandonGoal(legacyActive, 1, "Legacy closure.", { now: TIME });
  assert.equal(legacyAbandoned.history.length, GOAL_LIMITS.history);
  assert.equal(legacyAbandoned.history.at(-1).kind, "abandon");
});
