import { pendingRequirementIds } from "./goal-state.mjs";

export const GOAL_REMINDER_CUSTOM_TYPE = "multi-agent-goal-reminder";
export const EVENT_REMINDER_CAP_BYTES = 8192;
export const FALLBACK_REMINDER_CAP_BYTES = 4096;
export const DEFAULT_FALLBACK_MODEL_TURNS = 0;
export const MAX_FALLBACK_MODEL_TURNS = 10_000;

/**
 * Resolve the optional completed-model-turn fallback interval.
 *
 * `0` and an unset value disable fallback reminders. The environment surface is
 * intentionally local to this extension; it does not change provider retries,
 * scheduling, or Pi-wide settings.
 */
export function resolveFallbackModelTurns(env = process.env) {
  const raw = env?.PI_MULTI_AGENT_GOAL_REMINDER_TURNS;
  if (raw === undefined || raw === "") return DEFAULT_FALLBACK_MODEL_TURNS;
  if (!/^(?:0|[1-9]\d*)$/.test(raw)) {
    throw new Error(
      "PI_MULTI_AGENT_GOAL_REMINDER_TURNS must be a non-negative decimal integer",
    );
  }
  const turns = Number(raw);
  if (!Number.isSafeInteger(turns) || turns > MAX_FALLBACK_MODEL_TURNS) {
    throw new Error(
      `PI_MULTI_AGENT_GOAL_REMINDER_TURNS must be between 0 and ${MAX_FALLBACK_MODEL_TURNS}`,
    );
  }
  return turns;
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function truncateUtf8(value, maxBytes) {
  const text = String(value ?? "");
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return { text, omitted: false };
  const suffix = "\n[goal reminder truncated; use agent_goal request.operation=get for full state]";
  const suffixBytes = Buffer.byteLength(suffix, "utf8");
  const budget = Math.max(0, maxBytes - suffixBytes);
  let end = 0;
  let bytes = 0;
  for (const symbol of text) {
    const size = Buffer.byteLength(symbol, "utf8");
    if (bytes + size > budget) break;
    bytes += size;
    end += symbol.length;
  }
  return { text: `${text.slice(0, end)}${suffix}`, omitted: true };
}

function cleanText(value, max = 512) {
  const text = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  return truncateUtf8(text, max).text;
}

function branchKey(value) {
  return typeof value === "string" && value ? value : "unknown-branch";
}

function stateKey(branchId, goal) {
  return `${branchKey(branchId)}\u0000${goal?.goalId ?? "none"}\u0000${goal?.revision ?? "none"}`;
}

function activeGoal(goal) {
  return Boolean(goal && goal.status === "active");
}

function relatedJobText(observations) {
  if (!Array.isArray(observations) || observations.length === 0) return "";
  const lines = observations.slice(0, 12).map((item) => {
    const job = item?.job ?? item;
    const id = cleanText(job?.id, 128) || "unknown";
    const state = cleanText(job?.state, 64) || "unknown";
    const revision = Number.isSafeInteger(job?.goalBinding?.goalRevision)
      ? ` dispatched-revision=${job.goalBinding.goalRevision}`
      : "";
    return `- ${id}: ${state}${revision}`;
  });
  return lines.length ? `Related jobs:\n${lines.join("\n")}` : "";
}

function evidenceText(goal) {
  const evidence = Array.isArray(goal?.evidence) ? goal.evidence : [];
  const current = evidence.filter((item) => item?.acceptedRevision === goal?.revision);
  if (current.length === 0) return "";
  return `Current accepted evidence: ${current.length} record(s).`;
}

/**
 * Render a bounded parent or child goal reminder without persisting any state.
 *
 * @param {{goal: object, reasons?: string[], observations?: object[], childBinding?: object, fallback?: boolean}} input Current branch state.
 * @returns {string} Synthetic request-local task context.
 */
export function renderGoalReminder(input) {
  const goal = input?.goal;
  const binding = input?.childBinding;
  const fallback = input?.fallback === true;
  const cap = fallback ? FALLBACK_REMINDER_CAP_BYTES : EVENT_REMINDER_CAP_BYTES;
  const lines = [];
  if (binding) {
    lines.push("Delegated assignment reminder:");
    lines.push(`Role: ${cleanText(input?.role, 96) || "delegated child"}; workspace: ${cleanText(input?.workspace, 96) || "assigned scope"}.`);
    lines.push(`Goal ${cleanText(binding.goalId, 128)} revision ${binding.goalRevision}.`);
    lines.push(`Assignment: ${cleanText(binding.assignment, 1024)}`);
    lines.push(`Full original assignment: ${cleanText(input?.contextPath, 512) || "the supplied goal runtime context file"}.`);
    lines.push(`Requirements: ${(binding.requirementIds ?? []).join(", ") || "none"}.`);
    if (Array.isArray(binding.constraints) && binding.constraints.length) {
      lines.push(`Constraints: ${binding.constraints.map((item) => cleanText(item, 256)).join(" | ")}`);
    }
    if (Array.isArray(binding.completionConditions) && binding.completionConditions.length) {
      lines.push(`Completion conditions: ${binding.completionConditions.map((item) => cleanText(item, 256)).join(" | ")}`);
    }
    lines.push("Keep this assignment frozen. Do not infer parent acceptance or expand role/workspace scope.");
  } else if (activeGoal(goal)) {
    lines.push("Goal continuity reminder:");
    lines.push(`Goal ${cleanText(goal.goalId, 128)} revision ${goal.revision}.`);
    lines.push(`Objective: ${cleanText(goal.objective, 1536)}`);
    if (Array.isArray(goal.constraints) && goal.constraints.length) {
      lines.push(`Critical constraints: ${goal.constraints.map((item) => cleanText(item, 256)).join(" | ")}`);
    }
    const pending = pendingRequirementIds(goal);
    lines.push(`Remaining requirements: ${pending.length ? pending.join(", ") : "none"}.`);
    const evidence = evidenceText(goal);
    if (evidence) lines.push(evidence);
    const jobs = relatedJobText(input?.observations);
    if (jobs) {
      lines.push(jobs);
    } else if (Array.isArray(goal.relatedJobs) && goal.relatedJobs.length) {
      lines.push(
        `Related dispatched jobs: ${goal.relatedJobs
          .slice(0, 12)
          .map((job) => `${cleanText(job.jobId, 128)}@${job.dispatchedRevision}`)
          .join(", ")}.`,
      );
    }
    lines.push("Completed jobs are observations, not accepted evidence. Use explicit goal record/complete actions.");
  } else {
    return "";
  }
  if (Array.isArray(input?.reasons) && input.reasons.length) {
    lines.push(`Triggered by: ${[...new Set(input.reasons)].join(", ")}.`);
  }
  const rendered = truncateUtf8(lines.join("\n"), cap);
  return rendered.text;
}

function ownMessage(message) {
  return (
    message?.role === "custom" &&
    message?.customType === GOAL_REMINDER_CUSTOM_TYPE
  );
}

/**
 * Strip only this extension's request-local synthetic reminder messages.
 *
 * @param {unknown[]} messages Model request messages.
 * @returns {unknown[]} Messages without stale duplicate goal reminders.
 */
export function removeGoalReminderMessages(messages) {
  if (!Array.isArray(messages)) return [];
  return messages.filter((message) => !ownMessage(message));
}

/**
 * Keep transient event reminders branch-local and retry-safe.
 *
 * A reservation is committed only after a completed model turn. Failed provider
 * preparation/retry leaves the pending event intact for the next request.
 */
export class GoalReminderController {
  #states = new Map();
  #fallbackTurns;
  #pendingDelivery;

  constructor(options = {}) {
    const fallbackTurns = options.fallbackTurns ?? 0;
    if (!Number.isSafeInteger(fallbackTurns) || fallbackTurns < 0) {
      throw new Error("goal reminder fallbackTurns must be a non-negative integer");
    }
    this.#fallbackTurns = fallbackTurns;
    this.#pendingDelivery = undefined;
  }

  /** Schedule one coalesced event reminder for the active branch and goal. */
  schedule(branchId, goal, reason) {
    if (!activeGoal(goal) || typeof reason !== "string" || !reason.trim()) return;
    const key = stateKey(branchId, goal);
    const current = this.#states.get(key) ?? {
      pending: new Set(),
      completedTurnsSinceReminder: 0,
    };
    const normalizedReason = reason.trim();
    const added = !current.pending.has(normalizedReason);
    current.pending.add(normalizedReason);
    if (added && this.#pendingDelivery?.key === key) {
      this.#pendingDelivery.stale = true;
    }
    this.#states.set(key, current);
  }

  /** Clear transient state for an inactive branch or before a different branch becomes active. */
  clearExcept(branchId, goal) {
    const key = activeGoal(goal) ? stateKey(branchId, goal) : undefined;
    for (const candidate of this.#states.keys()) {
      if (candidate !== key) this.#states.delete(candidate);
    }
    if (this.#pendingDelivery?.key !== key) this.#pendingDelivery = undefined;
  }

  /** Expose a serializable view for adapter tests and diagnostics. */
  inspect(branchId, goal) {
    const state = this.#states.get(stateKey(branchId, goal));
    return state
      ? {
          pendingReasons: [...state.pending],
          completedTurnsSinceReminder: state.completedTurnsSinceReminder,
          deliveryReserved: this.#pendingDelivery?.key === stateKey(branchId, goal),
        }
      : {
          pendingReasons: [],
          completedTurnsSinceReminder: 0,
          deliveryReserved: false,
        };
  }

  /**
   * Select at most one reminder for the next existing request without consuming it.
   * Call `completeModelTurn` only after the matching request actually completes.
   */
  prepare(branchId, goal, options = {}) {
    this.clearExcept(branchId, goal);
    if (!activeGoal(goal)) return undefined;
    const key = stateKey(branchId, goal);
    const state = this.#states.get(key) ?? {
      pending: new Set(),
      completedTurnsSinceReminder: 0,
    };
    this.#states.set(key, state);
    if (this.#pendingDelivery?.key === key && !this.#pendingDelivery.stale) {
      return this.#pendingDelivery;
    }
    const reasons = [...state.pending];
    const fallback = reasons.length === 0 && this.#fallbackTurns > 0 && state.completedTurnsSinceReminder >= this.#fallbackTurns;
    if (!reasons.length && !fallback) return undefined;
    const content = renderGoalReminder({
      goal,
      reasons: fallback ? ["periodic fallback"] : reasons,
      observations: options.observations,
      fallback,
    });
    if (!content) return undefined;
    this.#pendingDelivery = { key, reasons, fallback, content };
    return this.#pendingDelivery;
  }

  /**
   * Record a completed model turn. Provider retries and wait observations must
   * not advance the optional fallback counter.
   */
  completeModelTurn(branchId, goal, options = {}) {
    if (!activeGoal(goal)) return;
    const countFallback = options.countFallback !== false;
    const key = stateKey(branchId, goal);
    const state = this.#states.get(key) ?? {
      pending: new Set(),
      completedTurnsSinceReminder: 0,
    };
    if (this.#pendingDelivery?.key === key) {
      for (const reason of this.#pendingDelivery.reasons) state.pending.delete(reason);
      state.completedTurnsSinceReminder = 0;
      this.#pendingDelivery = undefined;
    } else if (countFallback) {
      state.completedTurnsSinceReminder += 1;
    }
    this.#states.set(key, state);
  }

  /** Preserve event state when the request fails before a completed model turn. */
  abandonPreparedRequest(branchId, goal) {
    const key = stateKey(branchId, goal);
    if (this.#pendingDelivery?.key === key) this.#pendingDelivery = undefined;
  }

  /** Restore a branch-local transient snapshot after a same-session mode change. */
  restore(branchId, goal, snapshot) {
    if (!activeGoal(goal)) return;
    const key = stateKey(branchId, goal);
    const pendingReasons = Array.isArray(snapshot?.pendingReasons)
      ? snapshot.pendingReasons.filter((item) => typeof item === "string" && item.trim())
      : [];
    const completedTurnsSinceReminder = Number.isSafeInteger(snapshot?.completedTurnsSinceReminder)
      ? Math.max(0, snapshot.completedTurnsSinceReminder)
      : 0;
    this.#states.set(key, {
      pending: new Set(pendingReasons),
      completedTurnsSinceReminder,
    });
    this.#pendingDelivery = undefined;
  }

  /** Return a cloned serializable state for same-branch mode-switch tests. */
  snapshot(branchId, goal) {
    return clone(this.inspect(branchId, goal));
  }
}
