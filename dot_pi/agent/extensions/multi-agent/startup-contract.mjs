/** Preserve the retired flat lifecycle name only for historical branch parsing. */
export const LEGACY_START_TOOL_NAME = "subagent";

/** Retired Goal names can still appear in a restored child transcript. */
const RETIRED_GOAL_TOOL_NAMES = Object.freeze([
  "agent_goal",
  "agent_goal_set",
  "agent_goal_revise",
  "agent_goal_record",
  "agent_goal_reaccept",
  "agent_goal_complete",
  "agent_goal_abandon",
]);

/** List the fixed model-facing startup tool names. */
export const START_TOOL_NAMES = Object.freeze([
  "subagent_start",
  "subagent_start_many",
  "subagent_followup",
  "subagent_resume",
]);

const START_TOOL_VARIANTS = Object.freeze({
  subagent_start: Object.freeze({ many: false, bound: false }),
  subagent_start_many: Object.freeze({ many: true, bound: false }),
  subagent_start_bound: Object.freeze({ many: false, bound: true }),
  subagent_start_many_bound: Object.freeze({ many: true, bound: true }),
  subagent_followup: Object.freeze({ many: false, bound: false, followup: true }),
  subagent_followup_bound: Object.freeze({ many: false, bound: true, followup: true }),
  subagent_resume: Object.freeze({ many: false, bound: false, resume: true }),
  subagent_resume_bound: Object.freeze({ many: false, bound: true, resume: true }),
});

/**
 * Resolve a launch shape for retained branch ownership and usage records.
 *
 * @param {unknown} toolName Candidate tool name.
 * @returns {{many: boolean, bound: boolean, followup?: boolean, resume?: boolean} | undefined} Shape of a current or historical startup tool.
 */
export function startupToolVariant(toolName) {
  return typeof toolName === "string" && Object.hasOwn(START_TOOL_VARIANTS, toolName)
    ? START_TOOL_VARIANTS[toolName]
    : undefined;
}

/**
 * Report whether a name identifies a current or historical launch tool.
 *
 * @param {unknown} toolName Candidate tool name.
 * @returns {boolean} True for current or historical launch tools.
 */
export function isStartupToolName(toolName) {
  return startupToolVariant(toolName) !== undefined;
}

/** List the active orchestration tools that are excluded from child launches. */
export const ACTIVE_ORCHESTRATION_TOOL_NAMES = Object.freeze([
  LEGACY_START_TOOL_NAME,
  ...START_TOOL_NAMES,
  "subagent_send",
  "subagent_interrupt",
  "agent_task_authorize",
  "agent_plan_authorize",
  "agent_authorization",
]);

/** Also exclude retired names from restored child sessions. */
export const CHILD_EXCLUDED_ORCHESTRATION_TOOL_NAMES = Object.freeze([
  ...ACTIVE_ORCHESTRATION_TOOL_NAMES,
  ...RETIRED_GOAL_TOOL_NAMES,
  "subagent_start_bound",
  "subagent_start_many_bound",
  "subagent_followup_bound",
  "subagent_resume_bound",
]);
