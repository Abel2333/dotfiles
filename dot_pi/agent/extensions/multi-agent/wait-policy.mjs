export const DEFAULT_WAIT_SECONDS = 300;
export const DEFAULT_STALL_SECONDS = 600;
export const WAIT_POLL_INTERVAL_MS = 1000;

/**
 * Shortest explicit observation window.
 *
 * A short window hands control back to the caller before any event has
 * happened, which is what turns an observation into polling. Raising small
 * windows to this floor keeps the caller parked instead. Completion, failure,
 * pending approval, receipt changes and inactivity still return early.
 */
export const MINIMUM_WAIT_SECONDS = DEFAULT_WAIT_SECONDS;

const TERMINAL_STATES = new Set([
  "completed",
  "failed",
  "aborted",
  "orphaned",
]);

function requireSeconds(value, label) {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    value < 0
  ) {
    throw new Error(`${label} must be a finite non-negative number`);
  }
  return value;
}

function snapshotId(snapshot) {
  return String(snapshot?.job?.id ?? snapshot?.live?.jobId ?? "unknown");
}

function timestamp(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  const parsed = Date.parse(String(value ?? ""));
  return Number.isFinite(parsed) ? parsed : undefined;
}

function eventTime(snapshot) {
  return (
    timestamp(snapshot?.live?.lastEventAt) ?? timestamp(snapshot?.job?.updatedAt)
  );
}

/** Return the role-independent observation default, in seconds, without side effects. */
export function defaultWaitSeconds(_agent) {
  return DEFAULT_WAIT_SECONDS;
}

/**
 * Resolve a wait window in seconds; roles are accepted for caller compatibility.
 * Omission uses 300 seconds. Explicit values below 300 seconds, including zero
 * and fractions, are raised to 300 so a short window cannot degrade into
 * polling. Reject non-finite or negative explicit values without mutating any
 * job.
 */
export function resolveWaitSeconds(_agents, explicitWaitSeconds) {
  return explicitWaitSeconds === undefined
    ? DEFAULT_WAIT_SECONDS
    : Math.max(
      MINIMUM_WAIT_SECONDS,
      requireSeconds(explicitWaitSeconds, "waitSeconds"),
    );
}

/**
 * Resolve independent inactivity seconds; roles do not affect the threshold.
 * Omission uses 600 seconds, zero disables inactivity return. Reject non-finite
 * or negative explicit values without mutating any job.
 */
export function resolveStallSeconds(_agents, explicitStallSeconds) {
  return explicitStallSeconds === undefined
    ? DEFAULT_STALL_SECONDS
    : requireSeconds(explicitStallSeconds, "stallSeconds");
}

/** Validate and deduplicate the public wait_many job identifier list. */
export function normalizeWaitJobIds(jobIds) {
  if (!Array.isArray(jobIds)) {
    throw new Error("action=wait_many requires jobIds");
  }
  const unique = [];
  for (const value of jobIds) {
    if (typeof value !== "string" || !value.trim()) {
      throw new Error("jobIds must contain non-empty job ID references");
    }
    if (!unique.includes(value)) unique.push(value);
  }
  if (unique.length < 1 || unique.length > 2) {
    throw new Error("action=wait_many supports one or two unique job IDs");
  }
  return unique;
}

/** Determine whether an observed job state is terminal. */
export function isTerminalSnapshot(snapshot) {
  return TERMINAL_STATES.has(snapshot?.job?.state);
}

/** Evaluate the next return condition without mutating any observed job. */
export function evaluateObservation(snapshots, options) {
  const { deadlineAt, now, stallSeconds, initialTerminalIds } = options;
  if (snapshots.every(isTerminalSnapshot) || (initialTerminalIds && snapshots.some(
    (snapshot) => isTerminalSnapshot(snapshot) && !initialTerminalIds.has(snapshotId(snapshot)),
  ))) {
    return { reason: "terminal", stalledJobIds: [], pendingApprovalJobIds: [] };
  }

  const pendingApprovalJobIds = snapshots
    .filter((snapshot) => snapshot?.pendingApprovals?.length)
    .map(snapshotId);
  if (pendingApprovalJobIds.length) {
    return {
      reason: "pending-approval",
      stalledJobIds: [],
      pendingApprovalJobIds,
    };
  }

  if (options.initialInterruptProgress && snapshots.some(snapshot =>
    JSON.stringify(snapshot.interruption ?? null) !== options.initialInterruptProgress.get(snapshotId(snapshot)))) {
    return { reason: "interrupt-progress", stalledJobIds: [], pendingApprovalJobIds: [] };
  }
  if (options.initialMessageProgress && snapshots.some(snapshot =>
    JSON.stringify(snapshot.messaging?.receipts ?? []) !== options.initialMessageProgress.get(snapshotId(snapshot)))) {
    return { reason: "message-progress", stalledJobIds: [], pendingApprovalJobIds: [] };
  }

  const stalledJobIds =
    stallSeconds === 0
      ? []
      : snapshots
          .filter((snapshot) => {
            if (isTerminalSnapshot(snapshot)) return false;
            const lastEventAt = eventTime(snapshot);
            return (
              lastEventAt !== undefined && now - lastEventAt >= stallSeconds * 1000
            );
          })
          .map(snapshotId);
  if (stalledJobIds.length) {
    return { reason: "stall", stalledJobIds, pendingApprovalJobIds: [] };
  }

  if (now >= deadlineAt) {
    return { reason: "deadline", stalledJobIds: [], pendingApprovalJobIds: [] };
  }
  return undefined;
}

/**
 * Observe one or two snapshots through a single refresh loop.
 *
 * The caller owns snapshot loading and cancellation. Explicit windows below the
 * minimum are raised to it so a short window cannot degrade into polling. A
 * cancelled wait rejects from `wait` and never changes the observed child state.
 */
export async function observeSnapshots(options) {
  const {
    initialSnapshots,
    refresh,
    wait,
    now = () => Date.now(),
    onUpdate,
    waitSeconds,
    stallSeconds,
    pollIntervalMs = WAIT_POLL_INTERVAL_MS,
  } = options;
  if (!Array.isArray(initialSnapshots) || initialSnapshots.length === 0) {
    throw new Error("Observation requires at least one job snapshot");
  }
  const effectiveWaitSeconds = resolveWaitSeconds(
    initialSnapshots.map((snapshot) => snapshot?.job?.agent),
    waitSeconds,
  );
  const effectiveStallSeconds = resolveStallSeconds(
    initialSnapshots.map((snapshot) => snapshot?.job?.agent),
    stallSeconds,
  );
  const effectivePollInterval = requireSeconds(pollIntervalMs, "pollIntervalMs");
  const deadlineAt = now() + effectiveWaitSeconds * 1000;
  let snapshots = initialSnapshots;
  // Each observation establishes its own baseline so a previously completed
  // subset cannot repeatedly wake wait_many while another child is running.
  const initialTerminalIds = new Set(initialSnapshots.filter(isTerminalSnapshot).map(snapshotId));
  const initialInterruptProgress = new Map(initialSnapshots.map(snapshot => [snapshotId(snapshot), JSON.stringify(snapshot.interruption ?? null)]));
  const initialMessageProgress = new Map(initialSnapshots.map(snapshot => [snapshotId(snapshot), JSON.stringify(snapshot.messaging?.receipts ?? [])]));

  for (;;) {
    onUpdate?.(snapshots);
    const outcome = evaluateObservation(snapshots, {
      deadlineAt,
      now: now(),
      stallSeconds: effectiveStallSeconds,
      initialTerminalIds,
      initialInterruptProgress,
      initialMessageProgress,
    });
    if (outcome) {
      return {
        snapshots,
        ...outcome,
        waitSeconds: effectiveWaitSeconds,
        stallSeconds: effectiveStallSeconds,
      };
    }

    const remaining = Math.max(1, deadlineAt - now());
    await wait(Math.min(effectivePollInterval, remaining));
    const refreshed = await refresh();
    if (!Array.isArray(refreshed) || refreshed.length === 0) {
      throw new Error("Observation refresh returned no job snapshots");
    }
    snapshots = refreshed;
  }
}
