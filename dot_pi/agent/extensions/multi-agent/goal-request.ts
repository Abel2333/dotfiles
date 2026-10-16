import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";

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

const GoalDispositionSchema = StringEnum(
  ["accepted", "rejected", "superseded"] as const,
  { description: "Explicit parent disposition for a branch-owned terminal job result." },
);
const GoalRequirementSchema = Type.Object(
  {
    id: Type.String({
      minLength: 1,
      maxLength: 96,
      description: "Stable requirement ID. Do not reuse an ID for an unrelated requirement.",
    }),
    description: Type.String({ minLength: 1, maxLength: 2048 }),
  },
  { additionalProperties: false },
);
const GoalEvidenceSchema = Type.Object(
  {
    id: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
    requirementIds: Type.Array(Type.String({ minLength: 1, maxLength: 96 }), {
      minItems: 1,
      maxItems: 16,
    }),
    reference: Type.String({
      minLength: 1,
      maxLength: 4096,
      description: "File/artifact reference or actual deterministic command/test result.",
    }),
    description: Type.Optional(Type.String({ minLength: 1, maxLength: 4096 })),
  },
  { additionalProperties: false },
);
const GoalDefinitionSchema = {
  goalId: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
  objective: Type.String({ minLength: 1, maxLength: 2048 }),
  constraints: Type.Array(Type.String({ minLength: 1, maxLength: 256 }), {
    maxItems: 12,
  }),
  requirements: Type.Array(GoalRequirementSchema, { minItems: 1, maxItems: 16 }),
  planReference: Type.Optional(Type.String({ minLength: 1, maxLength: 2048 })),
};

const GoalSetSchema = Type.Object(GoalDefinitionSchema, {
  additionalProperties: false,
});
const GoalGetSchema = Type.Object(
  {
    finalAudit: Type.Optional(
      Type.Boolean({
        description: "Schedule one final-audit reminder for the next existing request.",
      }),
    ),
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
    planReference: Type.Optional(Type.String({ minLength: 1, maxLength: 2048 })),
  },
  { additionalProperties: false },
);
const GoalRecordSchema = Type.Object(
  {
    expectedRevision: Type.Integer({
      minimum: 1,
      description: "Current goal revision expected before accepting evidence or a disposition.",
    }),
    jobId: Type.Optional(
      Type.String({
        minLength: 1,
        maxLength: 128,
        description: "Branch-owned terminal job ID for delegated evidence or a disposition.",
      }),
    ),
    disposition: Type.Optional(GoalDispositionSchema),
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
    jobId: Type.String({
      minLength: 1,
      maxLength: 128,
      description: "Branch-owned terminal job ID dispatched at an older goal revision.",
    }),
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

function normalizeEvidence(value: unknown): unknown {
  const evidence = object(value);
  return evidence
    ? withoutOptionalNulls(evidence, ["id", "description"])
    : value;
}

function normalizePayload(operation: GoalOperation, value: unknown): unknown {
  const payload = object(value);
  if (!payload) return value;
  if (operation === "set") {
    return withoutOptionalNulls(payload, ["goalId", "planReference"]);
  }
  if (operation === "get") return withoutOptionalNulls(payload, ["finalAudit"]);
  if (operation === "revise") return withoutOptionalNulls(payload, ["planReference"]);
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
 * Normalize documented strict-mode null placeholders before raw schema validation.
 *
 * Required fields are deliberately left unchanged: a required null must still fail
 * the public TypeBox schema instead of being treated as omitted.
 */
export function prepareAgentGoalArguments(
  operation: GoalOperation,
  input: unknown,
): unknown {
  const payload = object(input);
  if (!payload) return input;
  return normalizePayload(operation, payload);
}
