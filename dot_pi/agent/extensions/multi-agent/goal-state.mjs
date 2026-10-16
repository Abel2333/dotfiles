import { randomUUID } from "node:crypto";
import {
  GOAL_BINDING_LIMITS,
  normalizeGoalBindingText,
  normalizeGoalBindingTextList,
} from "./goal-binding.mjs";

export const GOAL_ENTRY_TYPE = "multi-agent-goal";
export const GOAL_STATE_VERSION = 1;
export const GOAL_BINDING_VERSION = 1;

const GOAL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const REQUIREMENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const EVIDENCE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const JOB_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const GOAL_STATUSES = new Set(["active", "completed", "abandoned"]);
const REQUIREMENT_STATUSES = new Set(["pending", "satisfied"]);
const DISPOSITIONS = new Set(["accepted", "rejected", "superseded"]);

export const GOAL_LIMITS = Object.freeze({
  goalIdBytes: 96,
  objectiveBytes: 1024,
  constraintBytes: 192,
  totalConstraintBytes: 1536,
  constraints: 12,
  requirementIdBytes: 48,
  requirementDescriptionBytes: 1024,
  requirements: 16,
  requirementCatalog: 256,
  planReferenceBytes: 1024,
  evidenceIdBytes: 96,
  evidenceReferenceBytes: 2048,
  evidenceDescriptionBytes: 2048,
  evidence: 256,
  relatedJobs: 128,
  history: 128,
  bindingAssignmentBytes: GOAL_BINDING_LIMITS.assignmentUtf8Bytes,
  bindingAssignmentCodePoints: GOAL_BINDING_LIMITS.assignmentCodePoints,
  bindingConstraintBytes: GOAL_BINDING_LIMITS.constraintCodePoints * 4,
  bindingConstraintCodePoints: GOAL_BINDING_LIMITS.constraintCodePoints,
  bindingTotalConstraintBytes: GOAL_BINDING_LIMITS.constraintTotalUtf8Bytes,
  bindingCompletionBytes: GOAL_BINDING_LIMITS.completionConditionCodePoints * 4,
  bindingCompletionCodePoints: GOAL_BINDING_LIMITS.completionConditionCodePoints,
  bindingTotalCompletionBytes: GOAL_BINDING_LIMITS.completionConditionTotalUtf8Bytes,
  bindingRequirements: GOAL_BINDING_LIMITS.requirementIds,
  bindingConstraints: GOAL_BINDING_LIMITS.constraintItems,
  bindingCompletions: GOAL_BINDING_LIMITS.completionConditionItems,
});

function byteLength(value) {
  return Buffer.byteLength(value, "utf8");
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function object(value, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value;
}

function requiredText(value, label, maxBytes) {
  if (typeof value !== "string") {
    throw new Error(`${label} must be a non-empty string`);
  }
  const text = value.trim();
  if (!text) throw new Error(`${label} must be a non-empty string`);
  if (byteLength(text) > maxBytes) {
    throw new Error(`${label} must be at most ${maxBytes} UTF-8 bytes`);
  }
  return text;
}

function optionalText(value, label, maxBytes) {
  if (value === undefined) return undefined;
  return requiredText(value, label, maxBytes);
}

function stableId(value, label, pattern, maxBytes) {
  const id = requiredText(value, label, maxBytes);
  if (!pattern.test(id)) {
    throw new Error(
      `${label} must use letters, digits, '.', '_', ':', or '-' and cannot start with punctuation`,
    );
  }
  return id;
}

function positiveInteger(value, label) {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${label} must be a positive integer`);
  }
  return value;
}

function timestamp(value, label) {
  return requiredText(value, label, 128);
}

function uniqueIds(values, label) {
  const seen = new Set();
  for (const value of values) {
    if (seen.has(value)) throw new Error(`${label} must not contain duplicate IDs`);
    seen.add(value);
  }
  return values;
}

function normalizeTextList(value, options) {
  const {
    label,
    maxItems,
    itemBytes,
    totalBytes,
    minimum = 0,
  } = options;
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
  if (value.length < minimum) {
    throw new Error(`${label} must contain at least ${minimum} item${minimum === 1 ? "" : "s"}`);
  }
  if (value.length > maxItems) {
    throw new Error(`${label} may contain at most ${maxItems} items`);
  }
  const values = value.map((item, index) =>
    requiredText(item, `${label}[${index}]`, itemBytes),
  );
  const total = values.reduce((sum, item) => sum + byteLength(item), 0);
  if (total > totalBytes) {
    throw new Error(`${label} must total at most ${totalBytes} UTF-8 bytes`);
  }
  return values;
}

function normalizeRequirementIds(value, label, minimum = 1, maximum = GOAL_LIMITS.requirements) {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
  if (value.length < minimum) {
    throw new Error(`${label} must contain at least ${minimum} requirement ID${minimum === 1 ? "" : "s"}`);
  }
  if (value.length > maximum) {
    throw new Error(`${label} may contain at most ${maximum} requirement IDs`);
  }
  return uniqueIds(
    value.map((item, index) =>
      stableId(
        item,
        `${label}[${index}]`,
        REQUIREMENT_ID_PATTERN,
        GOAL_LIMITS.requirementIdBytes,
      ),
    ),
    label,
  );
}

function normalizeEvidenceIds(value, label, minimum = 0, maximum = GOAL_LIMITS.evidence) {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
  if (value.length < minimum) {
    throw new Error(`${label} must contain at least ${minimum} evidence ID${minimum === 1 ? "" : "s"}`);
  }
  if (value.length > maximum) {
    throw new Error(`${label} may contain at most ${maximum} evidence IDs`);
  }
  return uniqueIds(
    value.map((item, index) =>
      stableId(item, `${label}[${index}]`, EVIDENCE_ID_PATTERN, GOAL_LIMITS.evidenceIdBytes),
    ),
    label,
  );
}

function normalizeRequirements(
  value,
  label = "requirements",
  maxItems = GOAL_LIMITS.requirements,
) {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
  if (value.length === 0) throw new Error(`${label} must contain at least one requirement`);
  if (value.length > maxItems) {
    throw new Error(`${label} may contain at most ${maxItems} requirements`);
  }
  const requirements = value.map((candidate, index) => {
    const item = object(candidate, `${label}[${index}]`);
    return {
      id: stableId(
        item.id,
        `${label}[${index}].id`,
        REQUIREMENT_ID_PATTERN,
        GOAL_LIMITS.requirementIdBytes,
      ),
      description: requiredText(
        item.description,
        `${label}[${index}].description`,
        GOAL_LIMITS.requirementDescriptionBytes,
      ),
    };
  });
  uniqueIds(requirements.map((item) => item.id), `${label} IDs`);
  return requirements;
}

function normalizeGoalDefinition(input, options = {}) {
  const value = object(input, "goal definition");
  const requireAll = options.requireAll === true;
  const has = (key) => Object.prototype.hasOwnProperty.call(value, key);
  if (requireAll && !has("objective")) {
    throw new Error("goal objective is required");
  }
  if (requireAll && !has("constraints")) {
    throw new Error("goal constraints are required");
  }
  if (requireAll && !has("requirements")) {
    throw new Error("goal requirements are required");
  }
  return {
    objective: requiredText(value.objective, "goal objective", GOAL_LIMITS.objectiveBytes),
    constraints: normalizeTextList(value.constraints ?? [], {
      label: "goal constraints",
      maxItems: GOAL_LIMITS.constraints,
      itemBytes: GOAL_LIMITS.constraintBytes,
      totalBytes: GOAL_LIMITS.totalConstraintBytes,
    }),
    requirements: normalizeRequirements(value.requirements, "goal requirements"),
    planReference: optionalText(
      value.planReference,
      "goal plan reference",
      GOAL_LIMITS.planReferenceBytes,
    ),
  };
}

function appendHistory(state, entry) {
  const history = [...(state.history ?? [])];
  const terminal = entry.kind === "complete" || entry.kind === "abandon";
  if (terminal && history.length >= GOAL_LIMITS.history) {
    return [...history.slice(1), entry];
  }
  if (!terminal && history.length >= GOAL_LIMITS.history - 1) {
    throw new Error(
      `goal history reached its ${GOAL_LIMITS.history - 1}-entry nonterminal limit; reserve the final entry for complete or abandon`,
    );
  }
  return [...history, entry];
}

function currentRequirementMap(state) {
  return new Map(state.requirements.map((requirement) => [requirement.id, requirement]));
}

function assertActive(state) {
  if (!state) throw new Error("No goal exists on the current branch; use agent_goal request.operation=set first");
  if (state.status !== "active") {
    throw new Error(
      `Goal ${state.goalId} is ${state.status}; create a new goal with agent_goal request.operation=set`,
    );
  }
}

function assertExpectedRevision(state, expectedRevision) {
  const expected = positiveInteger(expectedRevision, "expectedRevision");
  if (state.revision !== expected) {
    throw new Error(
      `Goal ${state.goalId} is at revision ${state.revision}, not expected revision ${expected}; read it again before changing state`,
    );
  }
}

function nowIso(options) {
  return timestamp(options?.now ?? new Date().toISOString(), "goal timestamp");
}

function ensureRequirementIds(state, requirementIds, label) {
  const known = currentRequirementMap(state);
  for (const id of requirementIds) {
    if (!known.has(id)) {
      throw new Error(`Unknown requirement ID for goal ${state.goalId}: ${id}`);
    }
  }
}

function nextEvidenceId(state) {
  let index = state.evidence.length + 1;
  for (;;) {
    const id = `evidence-${state.revision}-${index}`;
    if (!state.evidence.some((evidence) => evidence.id === id)) return id;
    index += 1;
  }
}

function normalizeEvidenceAcceptance(value) {
  if (value === undefined || value === "record") return "record";
  if (value === "reaccept") return "reaccept";
  throw new Error("goal evidence acceptance must be record or reaccept");
}

function normalizeEvidenceRecord(value, state, options) {
  const evidence = object(value, "goal evidence");
  if (Object.prototype.hasOwnProperty.call(evidence, "revalidateFromRevision")) {
    throw new Error(
      "goal evidence does not accept revalidateFromRevision; use the explicit reaccept operation for an older delegated result",
    );
  }
  const requirementIds = normalizeRequirementIds(
    evidence.requirementIds,
    "goal evidence requirement IDs",
  );
  ensureRequirementIds(state, requirementIds, "goal evidence requirement IDs");
  const jobBinding = options?.jobBinding;
  const acceptance = normalizeEvidenceAcceptance(options?.acceptance);
  if (acceptance === "reaccept" && !jobBinding) {
    throw new Error("reaccept applies only to a validated branch-owned delegated job result");
  }
  if (jobBinding) {
    for (const requirementId of requirementIds) {
      if (!jobBinding.requirementIds.includes(requirementId)) {
        throw new Error(
          `Delegated goal evidence may only satisfy the job's assigned requirement IDs; ${requirementId} was not assigned`,
        );
      }
    }
    if (acceptance === "record" && jobBinding.goalRevision !== state.revision) {
      throw new Error(
        `Job evidence was dispatched at goal revision ${jobBinding.goalRevision}; use the explicit reaccept operation after reviewing it against current revision ${state.revision}`,
      );
    }
    if (acceptance === "reaccept" && jobBinding.goalRevision >= state.revision) {
      throw new Error(
        `reaccept is only valid for an older dispatched goal revision; job revision ${jobBinding.goalRevision} is not older than current revision ${state.revision}`,
      );
    }
  }
  const id = evidence.id === undefined
    ? nextEvidenceId(state)
    : stableId(
        evidence.id,
        "goal evidence ID",
        EVIDENCE_ID_PATTERN,
        GOAL_LIMITS.evidenceIdBytes,
      );
  if (state.evidence.some((item) => item.id === id)) {
    throw new Error(`Goal evidence ID already exists: ${id}`);
  }
  if (evidence.jobId !== undefined && !jobBinding) {
    throw new Error("goal evidence jobId requires a validated branch-owned goal job");
  }
  const normalized = {
    id,
    kind: jobBinding ? "delegated" : "direct",
    requirementIds,
    reference: requiredText(
      evidence.reference,
      "goal evidence reference",
      GOAL_LIMITS.evidenceReferenceBytes,
    ),
    description: optionalText(
      evidence.description,
      "goal evidence description",
      GOAL_LIMITS.evidenceDescriptionBytes,
    ),
    acceptedRevision: state.revision,
    recordedAt: nowIso(options),
  };
  if (jobBinding) {
    normalized.jobId = stableId(
      evidence.jobId,
      "goal evidence jobId",
      JOB_ID_PATTERN,
      128,
    );
    normalized.dispatchedRevision = jobBinding.goalRevision;
    if (acceptance === "reaccept") {
      normalized.revalidatedFromRevision = jobBinding.goalRevision;
    }
  }
  return normalized;
}

function normalizeDisposition(value) {
  if (typeof value !== "string" || !DISPOSITIONS.has(value)) {
    throw new Error("goal job disposition must be accepted, rejected, or superseded");
  }
  return value;
}

function normalizeHistory(value) {
  if (!Array.isArray(value)) throw new Error("goal history must be an array");
  if (value.length > GOAL_LIMITS.history) {
    throw new Error(`goal history may contain at most ${GOAL_LIMITS.history} entries`);
  }
  return value.map((candidate, index) => {
    const entry = object(candidate, `goal history[${index}]`);
    const kind = requiredText(entry.kind, `goal history[${index}].kind`, 64);
    const revision = positiveInteger(entry.revision, `goal history[${index}].revision`);
    return {
      kind,
      revision,
      at: timestamp(entry.at, `goal history[${index}].at`),
      detail: optionalText(entry.detail, `goal history[${index}].detail`, 256),
    };
  });
}

function normalizeEvidence(value) {
  if (!Array.isArray(value)) throw new Error("goal evidence must be an array");
  if (value.length > GOAL_LIMITS.evidence) {
    throw new Error(`goal evidence may contain at most ${GOAL_LIMITS.evidence} entries`);
  }
  const evidence = value.map((candidate, index) => {
    const item = object(candidate, `goal evidence[${index}]`);
    const kind = item.kind;
    if (kind !== "direct" && kind !== "delegated") {
      throw new Error(`goal evidence[${index}].kind must be direct or delegated`);
    }
    const normalized = {
      id: stableId(
        item.id,
        `goal evidence[${index}].id`,
        EVIDENCE_ID_PATTERN,
        GOAL_LIMITS.evidenceIdBytes,
      ),
      kind,
      requirementIds: normalizeRequirementIds(
        item.requirementIds,
        `goal evidence[${index}].requirementIds`,
      ),
      reference: requiredText(
        item.reference,
        `goal evidence[${index}].reference`,
        GOAL_LIMITS.evidenceReferenceBytes,
      ),
      description: optionalText(
        item.description,
        `goal evidence[${index}].description`,
        GOAL_LIMITS.evidenceDescriptionBytes,
      ),
      acceptedRevision: positiveInteger(
        item.acceptedRevision,
        `goal evidence[${index}].acceptedRevision`,
      ),
      recordedAt: timestamp(item.recordedAt, `goal evidence[${index}].recordedAt`),
    };
    if (kind === "delegated") {
      normalized.jobId = stableId(
        item.jobId,
        `goal evidence[${index}].jobId`,
        JOB_ID_PATTERN,
        128,
      );
      normalized.dispatchedRevision = positiveInteger(
        item.dispatchedRevision,
        `goal evidence[${index}].dispatchedRevision`,
      );
      if (item.revalidatedFromRevision !== undefined) {
        normalized.revalidatedFromRevision = positiveInteger(
          item.revalidatedFromRevision,
          `goal evidence[${index}].revalidatedFromRevision`,
        );
      }
    }
    return normalized;
  });
  uniqueIds(evidence.map((item) => item.id), "goal evidence IDs");
  return evidence;
}

function normalizeRelatedJobs(value) {
  if (!Array.isArray(value)) throw new Error("goal relatedJobs must be an array");
  if (value.length > GOAL_LIMITS.relatedJobs) {
    throw new Error(`goal relatedJobs may contain at most ${GOAL_LIMITS.relatedJobs} entries`);
  }
  const jobs = value.map((candidate, index) => {
    const item = object(candidate, `goal relatedJobs[${index}]`);
    return {
      jobId: stableId(item.jobId, `goal relatedJobs[${index}].jobId`, JOB_ID_PATTERN, 128),
      dispatchedRevision: positiveInteger(
        item.dispatchedRevision,
        `goal relatedJobs[${index}].dispatchedRevision`,
      ),
      requirementIds: normalizeRequirementIds(
        item.requirementIds,
        `goal relatedJobs[${index}].requirementIds`,
      ),
      recordedAt: timestamp(item.recordedAt, `goal relatedJobs[${index}].recordedAt`),
    };
  });
  uniqueIds(jobs.map((item) => item.jobId), "goal related job IDs");
  return jobs;
}

function normalizeDispositions(value) {
  if (!Array.isArray(value)) throw new Error("goal dispositions must be an array");
  if (value.length > GOAL_LIMITS.relatedJobs) {
    throw new Error(`goal dispositions may contain at most ${GOAL_LIMITS.relatedJobs} entries`);
  }
  const records = value.map((candidate, index) => {
    const item = object(candidate, `goal dispositions[${index}]`);
    return {
      jobId: stableId(item.jobId, `goal dispositions[${index}].jobId`, JOB_ID_PATTERN, 128),
      disposition: normalizeDisposition(item.disposition),
      recordedRevision: positiveInteger(
        item.recordedRevision,
        `goal dispositions[${index}].recordedRevision`,
      ),
      recordedAt: timestamp(item.recordedAt, `goal dispositions[${index}].recordedAt`),
    };
  });
  uniqueIds(records.map((item) => item.jobId), "goal disposition job IDs");
  return records;
}

/**
 * Validate and normalize an immutable delegated-job goal snapshot.
 *
 * @param {unknown} value Candidate persisted binding.
 * @returns {object} A JSON-safe normalized binding.
 * @throws {Error} When the binding is malformed or exceeds bounded input limits.
 */
export function validateGoalBinding(value) {
  const input = object(value, "goal binding");
  const constraints = normalizeGoalBindingTextList(input.constraints, {
    label: "goal binding constraints",
    maxItems: GOAL_BINDING_LIMITS.constraintItems,
    maxCodePoints: GOAL_BINDING_LIMITS.constraintCodePoints,
    totalUtf8Bytes: GOAL_BINDING_LIMITS.constraintTotalUtf8Bytes,
    minimum: 1,
  });
  const completionConditions = normalizeGoalBindingTextList(input.completionConditions, {
    label: "goal binding completion conditions",
    maxItems: GOAL_BINDING_LIMITS.completionConditionItems,
    maxCodePoints: GOAL_BINDING_LIMITS.completionConditionCodePoints,
    totalUtf8Bytes: GOAL_BINDING_LIMITS.completionConditionTotalUtf8Bytes,
    minimum: 1,
  });
  return {
    version: (() => {
      if (input.version !== GOAL_BINDING_VERSION) {
        throw new Error(`goal binding version must be ${GOAL_BINDING_VERSION}`);
      }
      return GOAL_BINDING_VERSION;
    })(),
    goalId: stableId(input.goalId, "goal binding goalId", GOAL_ID_PATTERN, GOAL_LIMITS.goalIdBytes),
    goalRevision: positiveInteger(input.goalRevision, "goal binding goalRevision"),
    requirementIds: normalizeRequirementIds(
      input.requirementIds,
      "goal binding requirement IDs",
      1,
      GOAL_BINDING_LIMITS.requirementIds,
    ),
    assignment: normalizeGoalBindingText(input.assignment, {
      label: "goal binding assignment",
      maxCodePoints: GOAL_BINDING_LIMITS.assignmentCodePoints,
      maxUtf8Bytes: GOAL_BINDING_LIMITS.assignmentUtf8Bytes,
    }),
    constraints,
    completionConditions,
  };
}

/**
 * Validate bounded goal-dispatch input and freeze it against the active revision.
 *
 * @param {object} state Active branch goal state.
 * @param {unknown} input Parent-supplied dispatch binding fields.
 * @returns {object} Versioned immutable child binding metadata.
 * @throws {Error} When the goal is inactive, stale, or requirements are unknown.
 */
export function bindGoalDispatch(state, input) {
  assertActive(state);
  const value = object(input, "goal binding");
  assertExpectedRevision(state, value.expectedRevision);
  const binding = validateGoalBinding({
    version: GOAL_BINDING_VERSION,
    goalId: state.goalId,
    goalRevision: state.revision,
    requirementIds: value.requirementIds,
    assignment: value.assignment,
    constraints: value.constraints,
    completionConditions: value.completionConditions,
  });
  ensureRequirementIds(state, binding.requirementIds, "goal binding requirement IDs");
  return binding;
}

/**
 * Validate one persisted goal state snapshot.
 *
 * @param {unknown} value Candidate custom-entry data.
 * @returns {object} Normalized versioned state.
 * @throws {Error} When the snapshot cannot safely represent goal state.
 */
export function validateGoalSnapshot(value) {
  const input = object(value, "goal state");
  if (input.version !== GOAL_STATE_VERSION) {
    throw new Error(`goal state version must be ${GOAL_STATE_VERSION}`);
  }
  if (!GOAL_STATUSES.has(input.status)) {
    throw new Error("goal status must be active, completed, or abandoned");
  }
  const definition = normalizeGoalDefinition(input);
  const requirementCatalog = input.requirementCatalog === undefined
    ? definition.requirements
    : normalizeRequirements(
        input.requirementCatalog,
        "goal requirement catalog",
        GOAL_LIMITS.requirementCatalog,
      );
  const catalogById = new Map(
    requirementCatalog.map((requirement) => [requirement.id, requirement]),
  );
  for (const requirement of definition.requirements) {
    const known = catalogById.get(requirement.id);
    if (!known || known.description !== requirement.description) {
      throw new Error(
        `goal requirement catalog must preserve the stable definition for ${requirement.id}`,
      );
    }
  }
  const requirements = input.requirements.map((candidate, index) => {
    const raw = object(candidate, `goal requirements[${index}]`);
    const definitionRequirement = definition.requirements.find(
      (item) => item.id === raw.id,
    );
    if (!definitionRequirement || definitionRequirement.description !== raw.description) {
      throw new Error(`goal requirements[${index}] does not match the goal definition`);
    }
    const status = raw.status;
    if (!REQUIREMENT_STATUSES.has(status)) {
      throw new Error(`goal requirements[${index}].status must be pending or satisfied`);
    }
    const acceptedEvidenceIds = normalizeEvidenceIds(
      raw.acceptedEvidenceIds ?? [],
      `goal requirements[${index}].acceptedEvidenceIds`,
    );
    return {
      ...definitionRequirement,
      status,
      acceptedEvidenceIds,
    };
  });
  if (requirements.length !== definition.requirements.length) {
    throw new Error("goal requirements must retain every goal definition requirement");
  }
  uniqueIds(requirements.map((item) => item.id), "goal requirement IDs");

  const evidence = normalizeEvidence(input.evidence ?? []);
  const evidenceById = new Map(evidence.map((item) => [item.id, item]));
  const revision = positiveInteger(input.revision, "goal revision");
  for (const requirement of requirements) {
    const currentEvidence = evidence
      .filter(
        (item) =>
          item.acceptedRevision === revision &&
          item.requirementIds.includes(requirement.id),
      )
      .map((item) => item.id);
    if (requirement.status === "satisfied" && currentEvidence.length === 0) {
      throw new Error(`satisfied requirement ${requirement.id} has no current accepted evidence`);
    }
    for (const evidenceId of requirement.acceptedEvidenceIds) {
      const item = evidenceById.get(evidenceId);
      if (!item || item.acceptedRevision !== revision || !item.requirementIds.includes(requirement.id)) {
        throw new Error(`requirement ${requirement.id} references invalid current evidence ${evidenceId}`);
      }
    }
    if (requirement.status === "pending" && requirement.acceptedEvidenceIds.length > 0) {
      throw new Error(`pending requirement ${requirement.id} cannot retain accepted evidence IDs`);
    }
  }

  const normalized = {
    version: GOAL_STATE_VERSION,
    goalId: stableId(input.goalId, "goal ID", GOAL_ID_PATTERN, GOAL_LIMITS.goalIdBytes),
    revision,
    status: input.status,
    ...definition,
    requirements,
    requirementCatalog,
    evidence,
    relatedJobs: normalizeRelatedJobs(input.relatedJobs ?? []),
    dispositions: normalizeDispositions(input.dispositions ?? []),
    history: normalizeHistory(input.history ?? []),
    createdAt: timestamp(input.createdAt, "goal createdAt"),
    updatedAt: timestamp(input.updatedAt, "goal updatedAt"),
  };
  if (input.closedReason !== undefined) {
    normalized.closedReason = requiredText(input.closedReason, "goal closedReason", 2048);
  }
  if (normalized.status === "abandoned" && !normalized.closedReason) {
    throw new Error("abandoned goals require closedReason");
  }
  return normalized;
}

/**
 * Reconstruct the newest valid goal snapshot on one raw session branch.
 *
 * @param {unknown[]} entries Raw `getBranch()` entries.
 * @returns {{state: object | undefined, entryId: string | undefined, invalidEntries: Array<{entryId: string | undefined, error: string}>}}
 */
export function reconstructGoalState(entries) {
  const invalidEntries = [];
  if (!Array.isArray(entries)) return { state: undefined, entryId: undefined, invalidEntries };
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (
      !entry ||
      typeof entry !== "object" ||
      entry.type !== "custom" ||
      entry.customType !== GOAL_ENTRY_TYPE
    ) {
      continue;
    }
    try {
      return {
        state: validateGoalSnapshot(entry.data),
        entryId: typeof entry.id === "string" ? entry.id : undefined,
        invalidEntries,
      };
    } catch (error) {
      invalidEntries.push({
        entryId: typeof entry.id === "string" ? entry.id : undefined,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return { state: undefined, entryId: undefined, invalidEntries };
}

/**
 * Return whether a valid goal snapshot already owns an ID on this raw branch lineage.
 *
 * @param {unknown[]} entries Raw `getBranch()` entries.
 * @param {string} goalId Candidate stable goal ID.
 * @returns {boolean} True when any historical snapshot on the branch uses the ID.
 */
export function goalIdExistsInLineage(entries, goalId) {
  if (!Array.isArray(entries)) return false;
  for (const entry of entries) {
    if (
      !entry ||
      typeof entry !== "object" ||
      entry.type !== "custom" ||
      entry.customType !== GOAL_ENTRY_TYPE
    ) {
      continue;
    }
    try {
      if (validateGoalSnapshot(entry.data).goalId === goalId) return true;
    } catch {
      // Branch mutation separately rejects malformed newer snapshots.
    }
  }
  return false;
}

/**
 * Create a new active goal state from the parent-approved objective.
 *
 * @param {unknown} input Goal definition fields.
 * @param {{now?: string, createId?: () => string}} [options] Clock and ID factory for deterministic callers.
 * @returns {object} New versioned active goal state.
 */
export function createGoal(input, options = {}) {
  const value = object(input, "goal set input");
  const definition = normalizeGoalDefinition(value, { requireAll: true });
  const now = nowIso(options);
  const requestedId = value.goalId;
  const goalId = requestedId === undefined
    ? `goal-${(options.createId ?? randomUUID)()}`
    : stableId(requestedId, "goal ID", GOAL_ID_PATTERN, GOAL_LIMITS.goalIdBytes);
  return {
    version: GOAL_STATE_VERSION,
    goalId,
    revision: 1,
    status: "active",
    ...definition,
    requirements: definition.requirements.map((requirement) => ({
      ...requirement,
      status: "pending",
      acceptedEvidenceIds: [],
    })),
    requirementCatalog: definition.requirements,
    evidence: [],
    relatedJobs: [],
    dispositions: [],
    history: [{ kind: "set", revision: 1, at: now, detail: "goal created" }],
    createdAt: now,
    updatedAt: now,
  };
}

/**
 * Revise an active goal definition while preserving historical evidence and job bindings.
 *
 * @param {object} state Current active goal.
 * @param {unknown} input Expected revision and replacement definition.
 * @param {{now?: string}} [options] Clock for deterministic callers.
 * @returns {object} Next revision with current acceptance cleared.
 */
export function reviseGoal(state, input, options = {}) {
  assertActive(state);
  const value = object(input, "goal revise input");
  assertExpectedRevision(state, value.expectedRevision);
  const definition = normalizeGoalDefinition(value, { requireAll: true });
  const catalog = new Map(
    (state.requirementCatalog ?? state.requirements).map((requirement) => [
      requirement.id,
      requirement,
    ]),
  );
  for (const requirement of definition.requirements) {
    const prior = catalog.get(requirement.id);
    if (prior && prior.description !== requirement.description) {
      throw new Error(
        `Requirement ID ${requirement.id} already describes a different requirement; use a new stable ID instead of reusing it`,
      );
    }
    if (!prior) catalog.set(requirement.id, requirement);
  }
  if (catalog.size > GOAL_LIMITS.requirementCatalog) {
    throw new Error(
      `goal requirement catalog may contain at most ${GOAL_LIMITS.requirementCatalog} stable requirement IDs`,
    );
  }
  const revision = state.revision + 1;
  const now = nowIso(options);
  const next = clone(state);
  next.revision = revision;
  next.objective = definition.objective;
  next.constraints = definition.constraints;
  next.requirements = definition.requirements.map((requirement) => ({
    ...requirement,
    status: "pending",
    acceptedEvidenceIds: [],
  }));
  next.requirementCatalog = [...catalog.values()];
  if (definition.planReference === undefined) delete next.planReference;
  else next.planReference = definition.planReference;
  next.updatedAt = now;
  next.history = appendHistory(next, {
    kind: "revise",
    revision,
    at: now,
    detail: "definition revised; current acceptance cleared",
  });
  return validateGoalSnapshot(next);
}

/**
 * Record explicit parent evidence and/or a disposition for one branch-owned delegated result.
 *
 * @param {object} state Current active goal.
 * @param {unknown} input Record fields.
 * @param {{now?: string, jobBinding?: object, acceptance?: "record" | "reaccept"}} [options] Validated job metadata and trusted acceptance mode supplied by the adapter.
 * @returns {object} Next goal state.
 */
export function recordGoal(state, input, options = {}) {
  assertActive(state);
  const value = object(input, "goal record input");
  assertExpectedRevision(state, value.expectedRevision);
  const acceptance = normalizeEvidenceAcceptance(options.acceptance);
  const hasEvidence = value.evidence !== undefined;
  if (acceptance === "reaccept" && !hasEvidence) {
    throw new Error("reaccept requires delegated goal evidence");
  }
  if (acceptance === "reaccept" && !options.jobBinding) {
    throw new Error("reaccept applies only to a validated branch-owned delegated job result");
  }
  if (
    acceptance === "reaccept" &&
    value.disposition !== undefined &&
    value.disposition !== "accepted"
  ) {
    throw new Error("reaccept always records an accepted result disposition");
  }
  const hasDisposition = value.disposition !== undefined || acceptance === "reaccept";
  if (!hasDisposition && !hasEvidence) {
    throw new Error("goal record requires a job disposition and/or goal evidence");
  }
  const jobId = value.jobId === undefined
    ? undefined
    : stableId(value.jobId, "goal jobId", JOB_ID_PATTERN, 128);
  if ((hasDisposition || options.jobBinding) && !jobId) {
    throw new Error("goal jobId is required when recording a disposition or delegated evidence");
  }
  const jobBinding = options.jobBinding
    ? validateGoalBinding(options.jobBinding)
    : undefined;
  if (jobBinding && jobBinding.goalId !== state.goalId) {
    throw new Error(`Job binding belongs to goal ${jobBinding.goalId}, not ${state.goalId}`);
  }
  if (jobBinding && jobId === undefined) {
    throw new Error("validated job binding requires goal jobId");
  }
  if (
    acceptance === "record" &&
    jobBinding &&
    jobBinding.goalRevision !== state.revision &&
    value.disposition === "accepted"
  ) {
    throw new Error(
      `Job result was dispatched at goal revision ${jobBinding.goalRevision}; use the explicit reaccept operation before accepting it at current revision ${state.revision}`,
    );
  }
  const now = nowIso(options);
  const next = clone(state);
  let evidence;
  if (hasEvidence) {
    evidence = normalizeEvidenceRecord(value.evidence, state, {
      ...options,
      jobBinding,
      acceptance,
    });
    if (jobId && evidence.jobId !== jobId) {
      throw new Error("goal evidence jobId must match goal jobId");
    }
    if (next.evidence.length >= GOAL_LIMITS.evidence) {
      throw new Error(`goal evidence reached its ${GOAL_LIMITS.evidence}-entry limit`);
    }
    next.evidence.push(evidence);
    for (const requirement of next.requirements) {
      if (!evidence.requirementIds.includes(requirement.id)) continue;
      requirement.status = "satisfied";
      requirement.acceptedEvidenceIds = [
        ...new Set([...requirement.acceptedEvidenceIds, evidence.id]),
      ];
    }
  }
  if (jobBinding) {
    ensureRequirementIds(state, jobBinding.requirementIds, "job binding requirement IDs");
    const related = {
      jobId,
      dispatchedRevision: jobBinding.goalRevision,
      requirementIds: jobBinding.requirementIds,
      recordedAt: now,
    };
    const index = next.relatedJobs.findIndex((item) => item.jobId === jobId);
    if (index >= 0) next.relatedJobs[index] = related;
    else {
      if (next.relatedJobs.length >= GOAL_LIMITS.relatedJobs) {
        throw new Error(`goal related jobs reached their ${GOAL_LIMITS.relatedJobs}-job limit`);
      }
      next.relatedJobs.push(related);
    }
  }
  if (hasDisposition) {
    const disposition = acceptance === "reaccept"
      ? "accepted"
      : normalizeDisposition(value.disposition);
    const record = {
      jobId,
      disposition,
      recordedRevision: state.revision,
      recordedAt: now,
    };
    const index = next.dispositions.findIndex((item) => item.jobId === jobId);
    if (index >= 0) next.dispositions[index] = record;
    else next.dispositions.push(record);
  }
  next.updatedAt = now;
  next.history = appendHistory(next, {
    kind: "record",
    revision: next.revision,
    at: now,
    detail: hasEvidence && hasDisposition
      ? "evidence and result disposition recorded"
      : hasEvidence
        ? "explicit evidence recorded"
        : "result disposition recorded",
  });
  return validateGoalSnapshot(next);
}

/**
 * Attach one successfully dispatched job to the current goal history without
 * granting it branch ownership or changing requirement acceptance.
 *
 * @param {object} state Current goal state, including completed or abandoned history.
 * @param {string} jobId Retained job ID from the existing start result.
 * @param {unknown} binding Frozen child binding persisted with that job.
 * @param {{now?: string}} [options] Clock for deterministic callers.
 * @returns {object} Next goal snapshot with the dispatched revision recorded.
 */
export function attachGoalJob(state, jobId, binding, options = {}) {
  if (!state) throw new Error("Cannot attach a job without an active branch goal");
  const normalizedBinding = validateGoalBinding(binding);
  if (normalizedBinding.goalId !== state.goalId) {
    throw new Error(
      `Job binding belongs to goal ${normalizedBinding.goalId}, not ${state.goalId}`,
    );
  }
  const now = nowIso(options);
  const next = clone(state);
  const related = {
    jobId: stableId(jobId, "goal jobId", JOB_ID_PATTERN, 128),
    dispatchedRevision: normalizedBinding.goalRevision,
    requirementIds: normalizedBinding.requirementIds,
    recordedAt: now,
  };
  const index = next.relatedJobs.findIndex((item) => item.jobId === related.jobId);
  if (index >= 0) {
    next.relatedJobs[index] = related;
  } else {
    if (next.relatedJobs.length >= GOAL_LIMITS.relatedJobs) {
      throw new Error(`goal related jobs reached their ${GOAL_LIMITS.relatedJobs}-job limit`);
    }
    next.relatedJobs.push(related);
  }
  next.updatedAt = now;
  next.history = appendHistory(next, {
    kind: "dispatch",
    revision: next.revision,
    at: now,
    detail: `job ${related.jobId} dispatched at revision ${related.dispatchedRevision}`,
  });
  return validateGoalSnapshot(next);
}

/**
 * Close an active goal after the adapter has checked related job lifecycle gates.
 *
 * @param {object} state Current active goal.
 * @param {number} expectedRevision Optimistic revision supplied by the parent.
 * @param {{now?: string}} [options] Clock for deterministic callers.
 * @returns {object} Completed goal state.
 */
export function completeGoal(state, expectedRevision, options = {}) {
  assertActive(state);
  assertExpectedRevision(state, expectedRevision);
  const pending = state.requirements
    .filter((requirement) => requirement.status !== "satisfied")
    .map((requirement) => requirement.id);
  if (pending.length) {
    throw new Error(
      `Goal ${state.goalId} cannot complete; requirements still need accepted evidence: ${pending.join(", ")}`,
    );
  }
  const now = nowIso(options);
  const next = clone(state);
  next.status = "completed";
  next.updatedAt = now;
  next.history = appendHistory(next, {
    kind: "complete",
    revision: next.revision,
    at: now,
    detail: "goal completed by explicit parent action",
  });
  return validateGoalSnapshot(next);
}

/**
 * Abandon an active goal without affecting independent child job lifecycle.
 *
 * @param {object} state Current active goal.
 * @param {number} expectedRevision Optimistic revision supplied by the parent.
 * @param {string} reason Explicit parent reason.
 * @param {{now?: string}} [options] Clock for deterministic callers.
 * @returns {object} Abandoned goal state.
 */
export function abandonGoal(state, expectedRevision, reason, options = {}) {
  assertActive(state);
  assertExpectedRevision(state, expectedRevision);
  const now = nowIso(options);
  const next = clone(state);
  next.status = "abandoned";
  next.closedReason = requiredText(reason, "goal abandon reason", 2048);
  next.updatedAt = now;
  next.history = appendHistory(next, {
    kind: "abandon",
    revision: next.revision,
    at: now,
    detail: "goal abandoned by explicit parent action",
  });
  return validateGoalSnapshot(next);
}

/** Return requirement IDs still lacking current-revision accepted evidence. */
export function pendingRequirementIds(state) {
  if (!state) return [];
  return state.requirements
    .filter((requirement) => requirement.status !== "satisfied")
    .map((requirement) => requirement.id);
}

/** Return true only when every current requirement has explicit accepted evidence. */
export function requirementsSatisfied(state) {
  return Boolean(state) && pendingRequirementIds(state).length === 0;
}

function entryIds(entries) {
  return (Array.isArray(entries) ? entries : []).map((entry, index) =>
    typeof entry?.id === "string" && entry.id ? entry.id : `entry-${index}`,
  );
}

function isPrefix(prefix, value) {
  if (prefix.length > value.length) return false;
  return prefix.every((item, index) => item === value[index]);
}

/**
 * Serialize branch-local goal mutations and reject late writes after branch/session movement.
 *
 * @param {{getBranch: () => unknown[], getSessionId?: () => string, getBranchToken?: () => string, appendEntry: (customType: string, data: object) => void}} adapter Pi session adapter.
 */
export class BranchGoalStore {
  #adapter;
  #queue = Promise.resolve();

  constructor(adapter) {
    this.#adapter = adapter;
  }

  /** Reconstruct current raw-branch goal state without appending entries. */
  read() {
    return reconstructGoalState(this.#adapter.getBranch());
  }

  /** Capture the current session and branch lineage before asynchronous work begins. */
  capture() {
    const branch = this.#adapter.getBranch();
    return {
      sessionId: this.#adapter.getSessionId?.() ?? "",
      branchToken: this.#adapter.getBranchToken?.() ?? "",
      ids: entryIds(branch),
      branch: Array.isArray(branch) ? [...branch] : [],
    };
  }

  /** Verify that a captured operation still belongs to the active branch. */
  assertCurrent(captured) {
    const sessionId = this.#adapter.getSessionId?.() ?? "";
    const branchToken = this.#adapter.getBranchToken?.() ?? "";
    const branch = this.#adapter.getBranch();
    if (
      !captured ||
      sessionId !== captured.sessionId ||
      branchToken !== captured.branchToken ||
      !isPrefix(captured.ids, entryIds(branch))
    ) {
      throw new Error(
        "Goal operation belongs to a branch that is no longer active; retry it from the current branch",
      );
    }
    return branch;
  }

  #current(captured) {
    const branch = this.assertCurrent(captured);
    const current = reconstructGoalState(branch);
    if (current.invalidEntries.length) {
      throw new Error(
        "Cannot change goal state because a newer goal snapshot on this branch is malformed; inspect agent_goal request.operation=get before retrying",
      );
    }
    return { branch, current };
  }

  #enqueue(run) {
    const result = this.#queue.then(run);
    this.#queue = result.catch(() => undefined);
    return result;
  }

  /**
   * Apply one synchronous transition against the latest compatible branch state.
   *
   * @param {(state: object | undefined, branch: unknown[]) => object} transition Pure state transition.
   * @param {object} [captured] Branch context captured before asynchronous validation.
   * @returns {Promise<{previous: object | undefined, state: object, entryId: string | undefined}>}
   */
  mutate(transition, captured = this.capture()) {
    if (typeof transition !== "function") {
      return Promise.reject(new Error("goal transition must be a function"));
    }
    return this.#enqueue(async () => {
      const { branch, current } = this.#current(captured);
      const next = validateGoalSnapshot(transition(current.state, branch));
      this.#adapter.appendEntry(GOAL_ENTRY_TYPE, next);
      const after = reconstructGoalState(this.#adapter.getBranch());
      return {
        previous: current.state,
        state: after.state ?? next,
        entryId: after.entryId,
      };
    });
  }

  /**
   * Serialize asynchronous validation and mutation against one captured branch.
   *
   * @param {(state: object | undefined, branch: unknown[]) => Promise<object>} transition Async validation followed by a pure state transition.
   * @param {object} [captured] Branch context captured before asynchronous validation.
   * @returns {Promise<{previous: object | undefined, state: object, entryId: string | undefined}>}
   */
  mutateAsync(transition, captured = this.capture()) {
    if (typeof transition !== "function") {
      return Promise.reject(new Error("goal transition must be a function"));
    }
    return this.#enqueue(async () => {
      const before = this.#current(captured);
      const next = validateGoalSnapshot(
        await transition(before.current.state, before.branch),
      );
      const afterValidation = this.#current(captured);
      if (afterValidation.current.entryId !== before.current.entryId) {
        throw new Error(
          "Goal state changed while asynchronous validation was in progress; retry it from the current branch",
        );
      }
      this.#adapter.appendEntry(GOAL_ENTRY_TYPE, next);
      const after = reconstructGoalState(this.#adapter.getBranch());
      return {
        previous: before.current.state,
        state: after.state ?? next,
        entryId: after.entryId,
      };
    });
  }
}
