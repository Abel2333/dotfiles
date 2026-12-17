/**
 * Capture a session branch before asynchronous work and reject later use after
 * the session changes or its branch ceases to contain the captured lineage.
 * @param {{getBranch: () => unknown[], getSessionId: () => string, getBranchToken: () => string}} adapter Session accessors.
 * @returns {{capture: () => object, assertCurrent: (capture: object) => unknown[]}} Branch fence.
 */
export function createBranchFence(adapter) {
  const ids = (branch) => (Array.isArray(branch) ? branch : []).map((entry, index) =>
    typeof entry?.id === "string" && entry.id ? entry.id : `entry-${index}`,
  );
  return {
    capture() {
      const branch = adapter.getBranch();
      return {
        sessionId: adapter.getSessionId(),
        branchToken: adapter.getBranchToken(),
        ids: ids(branch),
        branch: Array.isArray(branch) ? [...branch] : [],
      };
    },
    assertCurrent(captured) {
      const branch = adapter.getBranch();
      const currentIds = ids(branch);
      if (
        !captured ||
        captured.sessionId !== adapter.getSessionId() ||
        captured.branchToken !== adapter.getBranchToken() ||
        captured.ids.length > currentIds.length ||
        !captured.ids.every((id, index) => id === currentIds[index])
      ) {
        throw new Error("Operation belongs to a branch that is no longer active; retry it from the current branch");
      }
      return branch;
    },
  };
}

/**
 * Remove only retired synthetic reminders from model request messages.
 * @param {unknown[]} messages Request messages.
 * @returns {unknown[]} Messages with historical reminders removed.
 */
export function removeRetiredGoalReminders(messages) {
  if (!Array.isArray(messages)) return [];
  return messages.filter((message) =>
    message?.role !== "custom" || message.customType !== "multi-agent-goal-reminder",
  );
}
