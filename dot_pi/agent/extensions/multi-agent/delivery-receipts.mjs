export const WAIT_WAKE_CUSTOM_TYPE = "multi-agent-wait-wake";

/** Return previously persisted wait wake fingerprints without treating them as authority. */
export function deliveredWaitWakeFingerprints(entries) {
  const fingerprints = new Set();
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (entry?.type !== "custom_message" || entry?.customType !== WAIT_WAKE_CUSTOM_TYPE) continue;
    const fingerprint = entry?.details?.fingerprint;
    if (typeof fingerprint === "string" && fingerprint) fingerprints.add(fingerprint);
  }
  return fingerprints;
}

/**
 * Return completed job IDs whose successful current-branch tool receipts already
 * delivered automatic output, or explicitly read a completed result.
 *
 * Legacy wait receipts without delivery metadata do not suppress automatic
 * delivery; successful legacy completed result reads do. Shared ancestry counts
 * as consumed, while receipts from sibling-only history are absent from entries.
 * This parser never establishes job ownership or accepts goal evidence.
 */
export function deliveredCompletedJobIds(entries) {
  const delivered = new Set();
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (entry?.type === "custom_message" &&
        [WAIT_WAKE_CUSTOM_TYPE, "multi-agent-parent-task"].includes(entry?.customType)) {
      for (const jobId of entry?.details?.deliveredCompletedJobIds ?? []) {
        if (typeof jobId === "string" && jobId) delivered.add(jobId);
      }
    }
    const message = entry && typeof entry === "object" ? entry.message : undefined;
    if (
      !message ||
      typeof message !== "object" ||
      message.role !== "toolResult" ||
      message.toolName !== "subagent" ||
      message.isError === true
    ) {
      continue;
    }
    const details = message.details;
    if (!details || typeof details !== "object") continue;
    const action = details.action;
    if (!["wait", "wait_many", "result"].includes(action)) continue;
    const marked = Array.isArray(details.deliveredCompletedJobIds)
      ? details.deliveredCompletedJobIds
      : [];
    for (const jobId of marked) {
      if (typeof jobId === "string" && jobId) delivered.add(jobId);
    }
    if (action !== "result" || !Array.isArray(details.jobs)) continue;
    for (const snapshot of details.jobs) {
      const job = snapshot && typeof snapshot === "object" ? snapshot.job : undefined;
      if (
        job &&
        typeof job === "object" &&
        job.state === "completed" &&
        typeof job.id === "string" &&
        job.id
      ) {
        delivered.add(job.id);
      }
    }
  }
  return delivered;
}
