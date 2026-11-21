import { StringEnum } from "@earendil-works/pi-ai";
import { type Static, type TSchema, Type } from "typebox";
import { GOAL_IDENTIFIER_PATTERN, GOAL_LIMITS } from "./goal-state.mjs";

/** Enumerate the supported dedicated goal request operations. */
export const GOAL_OPERATIONS = [
  "set",
  "get",
  "revise",
  "record",
  "reaccept",
  "complete",
  "abandon",
] as const;

/** Represent one supported dedicated goal request operation. */
export type GoalOperation = (typeof GOAL_OPERATIONS)[number];

function optionalNullable<T extends TSchema>(schema: T) {
  // Type lists preserve null when a transport makes every field required.
  return Type.Optional(Type.Unsafe<Static<T> | null>({
    ...schema,
    type: [schema.type, "null"],
    ...(Array.isArray(schema.enum) ? { enum: [...schema.enum, null] } : {}),
  }));
}

function identifier(maxLength: number, description: string) {
  return Type.String({
    minLength: 1,
    maxLength,
    pattern: GOAL_IDENTIFIER_PATTERN.source,
    description,
  });
}

const GoalDispositionSchema = optionalNullable(StringEnum(
  ["accepted", "rejected", "superseded"] as const,
  { description: "Disposition for a branch-owned terminal job. For direct evidence, omit or use null." },
));
const GoalRequirementSchema = Type.Object(
  {
    id: identifier(
      GOAL_LIMITS.requirementIdBytes,
      "Stable requirement ID, for example R-1. Preserve the description when reusing an ID.",
    ),
    description: Type.String({ minLength: 1, maxLength: 2048 }),
  },
  { additionalProperties: false },
);
const GoalEvidenceSchema = Type.Object(
  {
    id: optionalNullable(identifier(
      GOAL_LIMITS.evidenceIdBytes,
      "Evidence ID. Omit or use null to generate an ID.",
    )),
    requirementIds: Type.Array(identifier(GOAL_LIMITS.requirementIdBytes, "ID from the current goal requirements."), {
      minItems: 1,
      maxItems: 16,
    }),
    reference: Type.String({
      minLength: 1,
      maxLength: 4096,
      description: "File/artifact reference or actual deterministic command/test result.",
    }),
    description: optionalNullable(Type.String({ minLength: 1, maxLength: 4096 })),
  },
  { additionalProperties: false },
);
const GoalPlanReferenceSchema = optionalNullable(Type.String({ minLength: 1, maxLength: 2048 }));
const GoalDefinitionSchema = {
  goalId: optionalNullable(identifier(
    GOAL_LIMITS.goalIdBytes,
    "New branch goal ID, for example docs-refresh. Omit or use null to generate an ID.",
  )),
  objective: Type.String({ minLength: 1, maxLength: 2048 }),
  constraints: Type.Array(Type.String({ minLength: 1, maxLength: 256 }), {
    maxItems: 12,
  }),
  requirements: Type.Array(GoalRequirementSchema, { minItems: 1, maxItems: 16 }),
  planReference: GoalPlanReferenceSchema,
};

const GoalSetSchema = Type.Object(GoalDefinitionSchema, {
  additionalProperties: false,
});
const GoalGetSchema = Type.Object(
  {
    finalAudit: optionalNullable(Type.Boolean({
      description: "Schedule one final-audit reminder for the next existing request.",
    })),
  },
  { additionalProperties: false },
);
const GoalReviseSchema = Type.Object(
  {
    expectedRevision: Type.Integer({
      minimum: 1,
      description: "Current goal revision expected before replacing the definition.",
    }),
    objective: Type.String({ minLength: 1, maxLength: 2048 }),
    constraints: Type.Array(Type.String({ minLength: 1, maxLength: 256 }), {
      maxItems: 12,
    }),
    requirements: Type.Array(GoalRequirementSchema, { minItems: 1, maxItems: 16 }),
    planReference: GoalPlanReferenceSchema,
  },
  { additionalProperties: false },
);
const GoalRecordSchema = Type.Object(
  {
    expectedRevision: Type.Integer({
      minimum: 1,
      description: "Current goal revision expected before accepting evidence or a disposition.",
    }),
    jobId: optionalNullable(identifier(
      128,
      "For a delegated result, copy its branch-owned terminal job ID or unique prefix. For direct evidence, omit or use null.",
    )),
    disposition: GoalDispositionSchema,
    evidence: Type.Optional(GoalEvidenceSchema),
  },
  { additionalProperties: false },
);
const GoalReacceptSchema = Type.Object(
  {
    expectedRevision: Type.Integer({
      minimum: 1,
      description: "Current goal revision against which an older terminal child result is accepted.",
    }),
    jobId: identifier(128, "Branch-owned terminal job ID or unique prefix for an older goal revision."),
    evidence: GoalEvidenceSchema,
  },
  { additionalProperties: false },
);
const GoalCompleteSchema = Type.Object(
  {
    expectedRevision: Type.Integer({
      minimum: 1,
      description: "Current goal revision expected before completing the goal.",
    }),
  },
  { additionalProperties: false },
);
const GoalAbandonSchema = Type.Object(
  {
    expectedRevision: Type.Integer({
      minimum: 1,
      description: "Current goal revision expected before abandoning the goal.",
    }),
    reason: Type.String({ minLength: 1, maxLength: 4096 }),
  },
  { additionalProperties: false },
);

/** Public fixed root schemas keyed by their internal goal operation. */
export const AgentGoalOperationSchemas = Object.freeze({
  set: GoalSetSchema,
  get: GoalGetSchema,
  revise: GoalReviseSchema,
  record: GoalRecordSchema,
  reaccept: GoalReacceptSchema,
  complete: GoalCompleteSchema,
  abandon: GoalAbandonSchema,
});

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function withoutOptionalNulls(
  value: Record<string, unknown>,
  optionalKeys: readonly string[],
): Record<string, unknown> {
  const normalized = { ...value };
  for (const key of optionalKeys) {
    if (normalized[key] === null) delete normalized[key];
  }
  return normalized;
}

function trimIdentifier(value: unknown): unknown {
  return typeof value === "string" ? value.trim() : value;
}

function normalizeEvidence(value: unknown): unknown {
  const evidence = object(value);
  if (!evidence) return value;
  const normalized = withoutOptionalNulls(evidence, ["id", "description"]);
  if (normalized.id !== undefined) normalized.id = trimIdentifier(normalized.id);
  if (Array.isArray(normalized.requirementIds)) {
    normalized.requirementIds = normalized.requirementIds.map(trimIdentifier);
  }
  return normalized;
}

function normalizePayload(operation: GoalOperation, value: unknown): unknown {
  const payload = object(value);
  if (!payload) return value;
  if (operation === "set" || operation === "revise") {
    const normalized = withoutOptionalNulls(payload, operation === "set" ? ["goalId", "planReference"] : ["planReference"]);
    // Existing callers could pad these IDs because goal-state trims them.
    if (operation === "set" && normalized.goalId !== undefined) {
      normalized.goalId = trimIdentifier(normalized.goalId);
    }
    if (Array.isArray(normalized.requirements)) {
      normalized.requirements = normalized.requirements.map((value) => {
        const requirement = object(value);
        return requirement && typeof requirement.id === "string"
          ? { ...requirement, id: requirement.id.trim() }
          : value;
      });
    }
    return normalized;
  }
  if (operation === "get") return withoutOptionalNulls(payload, ["finalAudit"]);
  if (operation === "record") {
    const normalized = withoutOptionalNulls(payload, ["jobId", "disposition", "evidence"]);
    if (normalized.evidence !== undefined) normalized.evidence = normalizeEvidence(normalized.evidence);
    return normalized;
  }
  if (operation === "reaccept") {
    const normalized = { ...payload };
    if (normalized.evidence !== undefined) normalized.evidence = normalizeEvidence(normalized.evidence);
    return normalized;
  }
  return payload;
}

/**
 * Normalize optional nulls and legacy padded IDs before schema validation.
 *
 * @param operation Fixed goal tool's operation.
 * @param input Untrusted arguments from the caller.
 * @returns Prepared input with required nulls and invalid ID values intact for validation.
 */
export function prepareAgentGoalArguments(
  operation: GoalOperation,
  input: unknown,
): unknown {
  const payload = object(input);
  if (!payload) return input;
  return normalizePayload(operation, payload);
}
