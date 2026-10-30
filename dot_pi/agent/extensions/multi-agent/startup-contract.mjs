/** Preserve the retired flat lifecycle name only for historical branch parsing. */
export const LEGACY_START_TOOL_NAME = "subagent";

/** List the fixed model-facing goal tool names. */
export const GOAL_TOOL_NAMES = Object.freeze([
  "agent_goal",
  "agent_goal_set",
  "agent_goal_revise",
  "agent_goal_record",
  "agent_goal_reaccept",
  "agent_goal_complete",
  "agent_goal_abandon",
]);

const GOAL_TOOL_OPERATIONS = Object.freeze({
  agent_goal: "get",
  agent_goal_set: "set",
  agent_goal_revise: "revise",
  agent_goal_record: "record",
  agent_goal_reaccept: "reaccept",
  agent_goal_complete: "complete",
  agent_goal_abandon: "abandon",
});

/**
 * Resolve the internal fixed goal operation encoded by a public tool name.
 *
 * @param {unknown} toolName Candidate tool name.
 * @returns {string | undefined} The fixed operation, or undefined for a non-goal tool.
 */
export function goalToolOperation(toolName) {
  return typeof toolName === "string"
    ? GOAL_TOOL_OPERATIONS[toolName]
    : undefined;
}

/** List the fixed model-facing startup tool names. */
export const START_TOOL_NAMES = Object.freeze([
  "subagent_start",
  "subagent_start_many",
  "subagent_start_bound",
  "subagent_start_many_bound",
  "subagent_followup",
  "subagent_followup_bound",
  "subagent_resume",
  "subagent_resume_bound",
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
 * Resolve the fixed startup shape encoded by a public tool name.
 *
 * @param {unknown} toolName Candidate tool name.
 * @returns {{many: boolean, bound: boolean, followup?: boolean, resume?: boolean} | undefined} The fixed shape, or undefined for a non-startup tool.
 */
export function startupToolVariant(toolName) {
  return typeof toolName === "string"
    ? START_TOOL_VARIANTS[toolName]
    : undefined;
}

/**
 * Report whether a name is one of the current fixed startup tools.
 *
 * @param {unknown} toolName Candidate tool name.
 * @returns {boolean} True only for a current model-facing startup tool.
 */
export function isStartupToolName(toolName) {
  return startupToolVariant(toolName) !== undefined;
}

/** List all child-excluded orchestration tools, including historical lifecycle control. */
export const CHILD_EXCLUDED_ORCHESTRATION_TOOL_NAMES = Object.freeze([
  LEGACY_START_TOOL_NAME,
  ...GOAL_TOOL_NAMES,
  ...START_TOOL_NAMES,
  "subagent_send",
  "subagent_interrupt",
  "agent_task_authorize",
  "agent_plan_authorize",
  "agent_authorization",
]);
