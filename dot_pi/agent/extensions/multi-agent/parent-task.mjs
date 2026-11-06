import { randomUUID } from "node:crypto";

const TERMINAL_STATES = new Set(["completed", "failed", "aborted", "orphaned"]);

function sleep(ms, signal) {
  if (signal?.aborted) return Promise.reject(new Error("Parent task stopped"));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(done, ms);
    const abort = () => { clearTimeout(timer); done(new Error("Parent task stopped")); };
    function done(error) {
      signal?.removeEventListener("abort", abort);
      error ? reject(error) : resolve();
    }
    signal?.addEventListener("abort", abort, { once: true });
  });
}

function terminal(snapshot) {
  return TERMINAL_STATES.has(snapshot?.job?.state);
}

/** Report whether a child can still run, including terminal labels with unproven stop. */
export function isExecutionActive(snapshot) {
  return !terminal(snapshot) || Boolean(snapshot?.job?.interruptCapability && snapshot?.execution?.state !== "stopped");
}

function settled(snapshot) {
  return terminal(snapshot) && !isExecutionActive(snapshot);
}

function deferred() {
  let resolve;
  const promise = new Promise(value => { resolve = value; });
  return { promise, resolve };
}

/** Coordinate task-bound launch tokens and child stop proof for one parent runtime. */
export class ParentTaskCoordinator {
  constructor(options = {}) {
    this.now = options.now ?? (() => Date.now());
    this.sleep = options.sleep ?? sleep;
    this.interruptJob = options.interruptJob;
    this.abortJob = options.abortJob;
    this.getJobSnapshot = options.getJobSnapshot;
    this.onFence = options.onFence ?? (() => {});
    this.cooperativeMs = options.cooperativeMs ?? 30_000;
    this.pollMs = options.pollMs ?? 100;
    this.current = undefined;
    this.tokenOwners = new Map();
  }

  begin(identity) {
    if (this.current && this.hasActiveChildren(undefined, this.current)) return this.current;
    if (this.current?.identity === identity) return this.current;
    this.current = { id: randomUUID(), identity, state: "running", startedAt: this.now(), pending: new Map(), jobs: new Map(), stopJobs: new Set(), stopping: undefined };
    return this.current;
  }

  task() { return this.current; }

  registerPending(metadata = {}) {
    const task = this.current;
    if (!task || task.state !== "running") {
      throw new Error(`Parent task is ${task?.state ?? "closed"}; child launch is closed`);
    }
    const token = randomUUID();
    const settled = deferred();
    task.pending.set(token, { ...metadata, token, createdAt: this.now(), state: "pending", settled });
    this.tokenOwners.set(token, task);
    return token;
  }

  /**
   * Attach trusted launch metadata to a pending token after it is resolved.
   *
   * The authorization family is only known after the selected scope grant has
   * been validated, so completion can associate a pending implementation with
   * one work family instead of blocking on every unrelated pending launch.
   *
   * @param token Pending token returned by registerPending.
   * @param metadata Bounded launch metadata such as the grant family key.
   * @returns boolean True when the pending entry still exists.
   */
  associatePending(token, metadata = {}) {
    const task = this.tokenOwners.get(token);
    const pending = task?.pending.get(token);
    if (!pending) return false;
    Object.assign(pending, metadata);
    return true;
  }

  /** List pending launch metadata without exposing completion handles. */
  pendingEntries(task = this.current) {
    if (!task) return [];
    return [...task.pending.values()].map(item => ({
      token: item.token ?? "",
      role: typeof item.role === "string" ? item.role : undefined,
      family: typeof item.family === "string" ? item.family : undefined,
    }));
  }

  assertDispatch(token) {
    const task = this.tokenOwners.get(token);
    const pending = task?.pending.get(token);
    if (!task || !pending || task.state !== "running" || pending.state !== "pending") {
      throw new Error("Parent task stop fenced this child dispatch");
    }
    return task;
  }

  releasePending(token) {
    const task = this.tokenOwners.get(token);
    const pending = task?.pending.get(token);
    if (!task || !pending) return;
    task.pending.delete(token);
    this.tokenOwners.delete(token);
    pending.settled.resolve();
  }

  commit(token, snapshot) {
    const task = this.tokenOwners.get(token);
    const pending = task?.pending.get(token);
    if (!task || !pending) throw new Error("Child launch token is unknown");
    const job = snapshot?.job;
    if (!job?.id) throw new Error("Committed child snapshot has no job ID");
    task.jobs.set(job.id, { id: job.id, role: job.agent, summary: job.summary, createdAt: this.now(), snapshot });
    if (task.state === "running") {
      this.releasePending(token);
    } else {
      const cascade = this.stopJob(task, job.id).finally(() => this.releasePending(token));
      task.stopJobs.add(cascade);
      void cascade.finally(() => task.stopJobs.delete(cascade));
    }
    return task.jobs.get(job.id);
  }

  /** Read one child snapshot through the coordinator's configured boundary. */
  async readSnapshot(id) {
    if (!this.getJobSnapshot) throw new Error(`Job snapshot read is unavailable for ${id}`);
    return await this.getJobSnapshot(id);
  }

  async snapshots(task = this.current) {
    if (!task || !this.getJobSnapshot) return [];
    return (await Promise.all([...task.jobs].map(async ([id, entry]) => {
      try { entry.snapshot = await this.getJobSnapshot(id); } catch (error) { entry.error = String(error); }
      return entry.snapshot;
    }))).filter(Boolean);
  }

  /** Return the last snapshots recorded for this task without requesting new IO. */
  cachedSnapshots(task = this.current) {
    return task ? [...task.jobs.values()].map(item => item.snapshot).filter(Boolean) : [];
  }

  /** Whether the task ever registered a launch token or committed a child. */
  hasOwnedWork(task = this.current) {
    return Boolean(task && (task.jobs.size || task.pending.size));
  }

  /** Combine fresh selected snapshots with the last known snapshots of other owned children. */
  mergeSnapshots(snapshots, task = this.current) {
    const merged = new Map(this.cachedSnapshots(task).map(snapshot => [snapshot.job.id, snapshot]));
    for (const snapshot of snapshots ?? []) {
      merged.set(snapshot.job.id, snapshot);
      const entry = task?.jobs.get(snapshot.job.id);
      if (entry) entry.snapshot = snapshot;
    }
    return [...merged.values()];
  }

  hasActiveChildren(snapshots = undefined, task = this.current) {
    if (!task) return false;
    if (task.pending.size) return true;
    const known = snapshots ?? this.cachedSnapshots(task);
    return known.some(isExecutionActive);
  }

  /**
   * Mark an idle parent task complete without forgetting children whose stop is unproven.
   *
   * @param snapshots Fresh snapshots, or the last recorded snapshots when omitted.
   * @returns Terminal state and retained child snapshots.
   */
  complete(snapshots = undefined) {
    const task = this.current;
    if (!task) return { state: "idle", jobs: [] };
    const known = snapshots ?? this.cachedSnapshots(task);
    if (task.state === "running" && !this.hasActiveChildren(known, task)) {
      task.state = "completed";
    }
    return { state: task.state, jobs: known };
  }

  /** Wait for a launch outcome or cancellation without releasing its ownership. */
  async waitForPending(task = this.current, signal) {
    if (!task?.pending.size) return;
    if (signal?.aborted) throw new Error("Parent task stopped");
    let abort;
    try {
      await Promise.race([
        Promise.race([...task.pending.values()].map(item => item.settled.promise)),
        new Promise((_, reject) => {
          abort = () => reject(new Error("Parent task stopped"));
          signal?.addEventListener("abort", abort, { once: true });
          if (signal?.aborted) abort();
        }),
      ]);
      if (signal?.aborted) throw new Error("Parent task stopped");
    } finally {
      if (abort) signal?.removeEventListener("abort", abort);
    }
  }

  async waitForEvent(options) {
    const { jobIds, initialSnapshots, refresh, signal, stallSeconds = 600, onUpdate } = options;
    // A terminal label alone is not an event: retained children whose managed
    // execution stop is unproven must keep the parent observation open.
    const initialSettledIds = new Set(initialSnapshots.filter(settled).map(snapshot => snapshot.job.id));
    const baseline = new Map(initialSnapshots.map(snapshot => [snapshot.job.id, JSON.stringify({ approvals: snapshot.pendingApprovals?.map(item => item.id) ?? [], interruption: snapshot.interruption ?? null, receipts: snapshot.messaging?.receipts ?? [] })]));
    let snapshots = initialSnapshots;
    for (;;) {
      if (signal?.aborted || this.current?.state !== "running") throw new Error("Parent task stopped");
      onUpdate?.(snapshots);
      const approvals = snapshots.filter(snapshot => snapshot.pendingApprovals?.length && JSON.stringify(snapshot.pendingApprovals.map(item => item.id)) !== JSON.parse(baseline.get(snapshot.job.id) ?? "{}").approvals).map(snapshot => snapshot.job.id);
      const newSettled = snapshots.filter(snapshot => settled(snapshot) && !initialSettledIds.has(snapshot.job.id));
      const allSettled = snapshots.length > 0 && snapshots.every(settled);
      const changed = snapshots.some(snapshot => JSON.stringify({ approvals: snapshot.pendingApprovals?.map(item => item.id) ?? [], interruption: snapshot.interruption ?? null, receipts: snapshot.messaging?.receipts ?? [] }) !== baseline.get(snapshot.job.id));
      const now = this.now();
      const stalled = stallSeconds > 0 ? snapshots.filter(snapshot => isExecutionActive(snapshot) && now - (Date.parse(snapshot.live?.lastEventAt ?? snapshot.job.updatedAt ?? "") || now) >= stallSeconds * 1000).map(snapshot => snapshot.job.id) : [];
      if (newSettled.length || allSettled || approvals.length || changed || stalled.length) {
        return { snapshots, reason: newSettled.length || allSettled ? "terminal" : approvals.length ? "pending-approval" : stalled.length ? "stall" : "message-progress", stalledJobIds: stalled, pendingApprovalJobIds: approvals, waitSeconds: 0, stallSeconds };
      }
      await this.sleep(1000, signal);
      snapshots = await refresh(jobIds);
    }
  }

  async stop(reason = "parent stop") {
    const task = this.current;
    if (!task) return { state: "idle", jobs: [] };
    if (task.stopping) return task.stopping;
    task.state = "stopping";
    for (const pending of task.pending.values()) pending.state = "cancelled";
    this.onFence(task, reason);
    task.stopping = (async () => {
      for (const id of task.jobs.keys()) {
        const stopping = this.stopJob(task, id);
        task.stopJobs.add(stopping);
        void stopping.finally(() => task.stopJobs.delete(stopping));
      }
      // Pending launches own their own completion promise. Their final dispatch
      // fence rejects, or a committed job stays pending until verified stopped.
      while (task.pending.size || task.stopJobs.size) {
        await Promise.all([...task.pending.values()].map(item => item.settled.promise).concat([...task.stopJobs]));
      }
      const snapshots = await this.snapshots(task);
      const unconfirmed = snapshots.filter(isExecutionActive);
      // A child whose snapshot could not be read is not proven stopped either.
      const unknownJobIds = [...task.jobs.values()].filter(entry => !entry.snapshot).map(entry => entry.id);
      task.state = unconfirmed.length || unknownJobIds.length ? "unconfirmed" : "stopped";
      return { state: task.state, jobs: snapshots, unknownJobIds, reason };
    })().finally(() => { task.stopping = undefined; });
    return task.stopping;
  }

  async stopJob(task, id) {
    if (!task.jobs.has(id)) return;
    try { await this.interruptJob?.(id, () => {}); } catch {}
    const deadline = this.now() + this.cooperativeMs;
    while (this.getJobSnapshot && this.now() < deadline) {
      let snapshot;
      try { snapshot = await this.getJobSnapshot(id); } catch { break; }
      if (!isExecutionActive(snapshot)) return;
      await this.sleep(this.pollMs);
    }
    try { await this.abortJob?.(id); } catch {}
  }
}

/** Render bounded state and age only; never include raw activity/tool arguments. */
export function formatParentTaskStatus(task, snapshots, now = Date.now()) {
  if (!task) return undefined;
  const elapsed = Math.max(0, Math.floor((now - task.startedAt) / 1000));
  const lines = [`Parent task ${task.state}; children=${task.jobs.size}; pending=${task.pending.size}; elapsed=${elapsed}s`];
  for (const snapshot of (snapshots ?? []).slice(0, 8)) {
    const age = Math.max(0, Math.floor((now - (Date.parse(snapshot.live?.lastEventAt ?? snapshot.job.updatedAt ?? "") || now)) / 1000));
    const state = snapshot.pendingApprovals?.length ? "approval pending"
      : snapshot.interruption?.state === "unconfirmed" ? "stop unconfirmed"
      : snapshot.interruption?.state === "requested" ? "stopping"
      : isExecutionActive(snapshot) && terminal(snapshot) ? "execution unconfirmed"
      : snapshot.job.state;
    const tool = snapshot.live?.currentTool?.name ? ` tool=${String(snapshot.live.currentTool.name).replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 80)}` : "";
    lines.push(`${snapshot.job.agent} ${String(snapshot.job.summary ?? snapshot.job.id).replace(/\s+/g, " ").slice(0, 120)} ${state}${tool} activity-age=${age}s`);
  }
  return lines.join("\n");
}

function boundedText(value, limit) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text.length > limit ? `${text.slice(0, limit - 3)}...` : text;
}

/** Render the stop-unconfirmed warning that keeps protection visible in the UI. */
export function formatParentTaskWarning(task, jobs = [], unknownJobIds = []) {
  const activeIds = (jobs ?? []).filter(isExecutionActive).map(snapshot => snapshot?.job?.id);
  const ids = [...new Set([...activeIds, ...unknownJobIds])]
    .filter(id => id !== undefined)
    .map(id => boundedText(String(id).replace(/[^A-Za-z0-9-]/g, ""), 128))
    .slice(0, 8);
  return [
    "Parent task stop unconfirmed; owned execution protection retained",
    ids.length ? `Unconfirmed jobs: ${ids.join(", ")}` : "Unconfirmed jobs: unknown",
    "Inspect with /agent-wait status or stop each retained job before cleanup.",
  ].join("\n");
}

/** Render the bounded notice that replaces the live UI keys after a confirmed end. */
export function formatParentTaskFinal(task, result) {
  if (!task || !result || result.state === "idle") return undefined;
  const children = Array.isArray(result.jobs) ? result.jobs.length : task.jobs.size;
  if (result.state === "completed") return `Parent task completed; owned children=${children}.`;
  return `Parent task ${result.state}; owned children=${children}; reason=${boundedText(result.reason ?? "stop", 120)}.`;
}

function cleanLabel(value, limit) {
  return boundedText(String(value ?? "").replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, "").replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").replace(/[\x00-\x1f\x7f-\x9f]/g, " "), limit);
}

/** Project owned snapshots into a compact live-only panel; never remove task history.
 * Fresh supplied snapshots override cached entries. Missing snapshots stay visible.
 * Returns undefined when no live or pending work remains, including before parent settlement.
 */
export function parentTaskLivePanel(task, snapshots = []) {
  if (!task) return undefined;
  const known = new Map([...task.jobs.values()].map(entry => [entry.id, entry.snapshot ?? {
    job: { id: entry.id, agent: entry.role, summary: entry.summary, state: "unknown" },
  }]));
  for (const snapshot of snapshots) known.set(snapshot.job.id, snapshot);
  const rows = [...known.values()].filter(isExecutionActive).map(snapshot => {
    const uncertain = snapshot.interruption?.state === "unconfirmed" || (terminal(snapshot) && isExecutionActive(snapshot));
    const approval = Boolean(snapshot.pendingApprovals?.length);
    const stopping = snapshot.interruption?.state === "requested" || snapshot.job.state === "aborting";
    const state = uncertain ? (snapshot.interruption?.state === "unconfirmed" ? "stop unconfirmed" : "execution unconfirmed")
      : approval ? "needs approval" : stopping ? "stopping"
      : snapshot.job.state === "unknown" ? "status unknown" : cleanLabel(snapshot.job.state, 24);
    const tool = snapshot.live?.currentTool?.name ? String(snapshot.live.currentTool.name).replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 30) : "";
    return { role: cleanLabel(snapshot.job.agent ?? "agent", 12), title: cleanLabel(snapshot.job.summary ?? snapshot.job.id, 100),
      state, tool: uncertain || stopping || approval ? "" : tool, priority: uncertain ? 0 : approval ? 1 : snapshot.job.state === "unknown" ? 2 : 3 };
  }).sort((a, b) => a.priority - b.priority);
  const pending = task.pending.size;
  if (!rows.length && !pending) return undefined;
  const counts = [rows.length ? `${rows.length} active` : "", pending ? `${pending} starting` : ""].filter(Boolean).join(" · ");
  const lines = [`Agents  ${counts}`];
  for (const row of rows.slice(0, 4)) lines.push(`  ${row.role.padEnd(12)} ${row.state.padEnd(12)} ${row.title}${row.tool ? ` · ${row.tool}` : ""}`);
  if (rows.length > 4) lines.push(`  +${rows.length - 4} more active`);
  return { lines, status: `agents ${rows.length}${pending ? ` +${pending} starting` : ""}` };
}

export const PARENT_TASK_UI_KEY = "parent-task";

/**
 * Single owner for the live parent-task status/widget keys and their final state.
 *
 * Live keys are cleared only after a confirmed completion or stop. An
 * unconfirmed stop keeps a visible warning because owned execution may still
 * write or run.
 */
export class ParentTaskView {
  constructor(options = {}) {
    this.key = options.key ?? PARENT_TASK_UI_KEY;
    this.createWidget = options.createWidget;
  }

  /** Publish bounded live status for the current task and its owned children. */
  update(ctx, task, snapshots) {
    const ui = ctx?.ui;
    if (!ui) return;
    const panel = parentTaskLivePanel(task, snapshots);
    if (!panel) {
      this.clear(ctx);
      return;
    }
    ui.setStatus?.(this.key, panel.status);
    const widget = ctx.mode === "tui" && this.createWidget ? this.createWidget(panel.lines) : panel.lines;
    ui.setWidget?.(this.key, widget, { placement: "aboveEditor" });
  }

  /** Clear both live keys; safe to call repeatedly and when nothing was published. */
  clear(ctx) {
    const ui = ctx?.ui;
    if (!ui) return;
    ui.setStatus?.(this.key, undefined);
    ui.setWidget?.(this.key, undefined);
  }

  /**
   * Replace live keys with a bounded final state.
   *
   * @param ctx Extension context owning the UI.
   * @param task Coordinated parent task, if any.
   * @param result Stop/complete result from the coordinator.
   * @returns Bounded final text, or undefined for an idle task.
   */
  finish(ctx, task, result) {
    const state = result?.state ?? "idle";
    if (state === "unconfirmed") {
      const text = formatParentTaskWarning(task, result?.jobs ?? [], result?.unknownJobIds ?? []);
      const lines = text.split("\n");
      ctx?.ui?.setStatus?.(this.key, lines[0]);
      const widget = ctx?.mode === "tui" && this.createWidget ? this.createWidget(lines) : lines;
      ctx?.ui?.setWidget?.(this.key, widget, { placement: "aboveEditor" });
      ctx?.ui?.notify?.(`${lines[0]} (${boundedText(lines[1], 200)})`, "warning");
      return lines[0];
    }
    this.clear(ctx);
    const summary = formatParentTaskFinal(task, result);
    if (summary) ctx?.ui?.notify?.(summary, "info");
    return summary;
  }
}
