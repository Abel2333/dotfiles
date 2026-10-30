const CHILD_RUNTIME_VARIABLES = [
  "PI_MULTI_AGENT_ROLE", "PI_MULTI_AGENT_MODE", "PI_MULTI_AGENT_JOB_ID",
  "PI_MULTI_AGENT_CONTROL_DIR", "PI_MULTI_AGENT_SOURCE_ROOT", "PI_MULTI_AGENT_WRITABLE_ROOT",
  "PI_MULTI_AGENT_RUNTIME_ROOT", "PI_MULTI_AGENT_FOLLOWUP", "PI_MULTI_AGENT_GOAL_CONTEXT_PATH",
  "PI_PLAN_GRANT_CONTEXT_PATH", "PI_PLAN_GRANT_STORE_DIR",
  "PI_SECURITY_APPROVAL_DIR", "PI_SECURITY_LOG_DIR", "PI_SECURITY_POLICY_HOME",
];

/** Copy the inherited environment without delegated runtime authority, then apply explicit fixture overrides. */
export function testChildEnv(overrides = {}, inherited = process.env) {
  const env = { ...inherited };
  for (const name of CHILD_RUNTIME_VARIABLES) delete env[name];
  Object.assign(env, overrides);
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) delete env[name];
  }
  return env;
}
