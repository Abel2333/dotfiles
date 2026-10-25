import { createHash } from "node:crypto";
import { truncateUtf8 } from "./limits.mjs";

export const WAIT_WAKE_CUSTOM_TYPE = "multi-agent-wait-wake";
export const WAIT_REGISTRATION_VERSION = 1;
export const WAIT_OBSERVER_INTERVAL_MS = 1000;
export const WAIT_WAKE_CONFIRM_ATTEMPTS = 5;

function digest(value) {
  return createHash("sha256").update(String(value)).digest("hex");
}

function snapshotId(snapshot) {
  return String(snapshot?.job?.id ?? snapshot?.live?.jobId ?? "unknown");
}

function eventTime(snapshot) {
  const value = snapshot?.live?.lastEventAt ?? snapshot?.job?.updatedAt;
  const parsed = Date.parse(String(value ?? ""));
  return Number.isFinite(parsed) ? parsed : undefined;
}

function terminal(snapshot) {
  return ["completed", "failed", "aborted", "orphaned"].includes(snapshot?.job?.state);
}

function receiptFingerprint(snapshot) {
  return digest(JSON.stringify({
    interruption: snapshot?.interruption ?? null,
    receipts: snapshot?.messaging?.receipts ?? [],
  }));
}

function approvalFingerprint(snapshots) {
  return snapshots
    .flatMap((snapshot) => (snapshot?.pendingApprovals ?? []).map((request) =>
      `${snapshotId(snapshot)}:${String(request?.id ?? "")}`,
    ))
    .sort()
    .join(",");
}

function terminalFingerprint(snapshots) {
  return snapshots
    .filter(terminal)
    .map((snapshot) => `${snapshotId(snapshot)}:${snapshot.job.state}`)
    .sort()
    .join(",");
}

/** Create bounded registration baselines using canonical job IDs and receipt digests. */
export function createWaitBaseline(snapshots) {
  return {
    terminal: "",
    approval: "",
    receipts: (snapshots ?? []).slice(0, 2).map((snapshot) => ({
      jobId: snapshotId(snapshot),
      fingerprint: receiptFingerprint(snapshot),
    })),
  };
}

function normalizeBaseline(baseline, snapshots) {
  const receipts = new Map();
  const items = baseline?.receipts instanceof Map
    ? [...baseline.receipts].map(([jobId, fingerprint]) => ({ jobId, fingerprint }))
    : baseline?.receipts ?? [];
  for (const item of items) {
    if (typeof item?.jobId === "string" && /^[0-9a-f]{64}$/i.test(item?.fingerprint ?? "")) {
      receipts.set(item.jobId, item.fingerprint);
    }
  }
  if (!receipts.size) {
    for (const snapshot of snapshots) receipts.set(snapshotId(snapshot), receiptFingerprint(snapshot));
  }
  return {
    terminal: typeof baseline?.terminal === "string" ? baseline.terminal : "",
    approval: typeof baseline?.approval === "string" ? baseline.approval : "",
    receipts,
  };
}

function candidates(snapshots, baseline, now, stallSeconds) {
  const output = [];
  const terminalState = terminalFingerprint(snapshots);
  if (terminalState && terminalState !== baseline.terminal) {
    output.push({ reason: "terminal", fingerprint: `terminal:${terminalState}` });
  }
  const approvalState = approvalFingerprint(snapshots);
  if (approvalState && approvalState !== baseline.approval) {
    output.push({ reason: "pending-approval", fingerprint: `approval:${approvalState}` });
  }
  const changedReceipts = snapshots
    .filter((snapshot) => receiptFingerprint(snapshot) !== baseline.receipts.get(snapshotId(snapshot)))
    .map((snapshot) => `${snapshotId(snapshot)}:${receiptFingerprint(snapshot)}`)
    .sort();
  if (changedReceipts.length) {
    output.push({ reason: "receipt-progress", fingerprint: `receipt:${digest(changedReceipts.join(","))}` });
  }
  if (stallSeconds > 0) {
    const stalled = snapshots
      .filter((snapshot) => !terminal(snapshot))
      .filter((snapshot) => {
        const at = eventTime(snapshot);
        return at !== undefined && now - at >= stallSeconds * 1000;
      })
      .map((snapshot) => `${snapshotId(snapshot)}:${String(snapshot?.live?.lastEventAt ?? snapshot?.job?.updatedAt ?? "")}`)
      .sort();
    if (stalled.length) output.push({ reason: "stall", fingerprint: `stall:${digest(stalled.join(","))}` });
  }
  return output;
}

/**
 * Observe one persisted wait registration without creating model-visible polling.
 *
 * The controller treats a send as submitted once called. It polls only for the
 * matching persisted receipt and never resubmits an uncertain notification.
 */
export class WaitObservationController {
  constructor(options) {
    this.now = options.now ?? (() => Date.now());
    this.schedule = options.schedule ?? ((callback, delay) => setTimeout(callback, delay));
    this.cancelSchedule = options.cancelSchedule ?? clearTimeout;
    this.snapshot = options.snapshot;
    this.current = options.current;
    this.update = options.update ?? (() => {});
    this.onWake = options.onWake;
    this.confirmSubmission = options.confirmSubmission ?? (() => false);
    this.onNoAck = options.onNoAck ?? (() => {});
    this.onError = options.onError ?? (() => {});
    this.intervalMs = options.intervalMs ?? WAIT_OBSERVER_INTERVAL_MS;
    this.timer = undefined;
    this.pending = undefined;
    this.generation = 0;
  }

  register(registration, reportedFingerprints = new Set()) {
    this.generation += 1;
    this.stopTimer();
    this.pending = {
      registration,
      reportedFingerprints: new Set(reportedFingerprints),
      submitted: new Map(),
      baseline: registration.baseline,
      active: false,
      generation: this.generation,
    };
  }

  restore(registration, reportedFingerprints = new Set()) {
    this.register(registration, reportedFingerprints);
    this.activate();
  }

  activate() {
    const pending = this.pending;
    if (!pending) return;
    pending.active = true;
    this.queue(0);
  }

  cancel() {
    this.generation += 1;
    this.pending = undefined;
    this.stopTimer();
  }

  status() {
    const pending = this.pending;
    return pending
      ? {
          active: pending.active,
          jobIds: [...pending.registration.jobIds],
          token: pending.registration.token,
          registration: pending.registration,
          submitted: pending.submitted.size,
        }
      : undefined;
  }

  queue(delay = this.intervalMs) {
    if (!this.pending || this.timer !== undefined) return;
    this.timer = this.schedule(() => {
      this.timer = undefined;
      return this.tick().catch((error) => this.onError(error));
    }, delay);
  }

  stopTimer() {
    if (this.timer !== undefined) this.cancelSchedule(this.timer);
    this.timer = undefined;
  }

  async tick() {
    const pending = this.pending;
    if (!pending?.active) return;
    const generation = pending.generation;
    const identity = this.current();
    if (!identity || !identity.current) return;
    let snapshots;
    try {
      snapshots = await this.snapshot(pending.registration.jobIds);
    } catch (error) {
      if (this.isCurrent(pending, generation, identity)) {
        this.onError(error);
        this.queue();
      }
      return;
    }
    if (!this.isCurrent(pending, generation, identity)) return;
    pending.baseline = normalizeBaseline(pending.baseline, snapshots);
    this.update(snapshots, pending.registration);

    if (pending.submitted.size) {
      const confirmed = this.confirmSubmission({ registration: pending.registration, submitted: pending.submitted, identity });
      if (confirmed) {
        for (const fingerprint of pending.submitted.keys()) pending.reportedFingerprints.add(fingerprint);
        pending.submitted.clear();
        pending.active = false;
        return;
      }
      for (const submission of pending.submitted.values()) {
        submission.attempts += 1;
        if (submission.attempts === WAIT_WAKE_CONFIRM_ATTEMPTS) this.onNoAck(pending.registration, submission);
      }
      if (this.isCurrent(pending, generation, identity)) this.queue();
      return;
    }

    const next = candidates(snapshots, pending.baseline, this.now(), pending.registration.stallSeconds)
      .find((candidate) => !pending.reportedFingerprints.has(candidate.fingerprint));
    if (!next) {
      this.queue();
      return;
    }
    let state;
    try {
      state = await this.onWake({
        registration: pending.registration,
        snapshots,
        reason: next.reason,
        fingerprint: next.fingerprint,
        identity,
      });
    } catch (error) {
      if (this.isCurrent(pending, generation, identity)) this.onError(error);
      state = "deferred";
    }
    if (!this.isCurrent(pending, generation, identity)) return;
    if (state === "confirmed") {
      pending.reportedFingerprints.add(next.fingerprint);
      pending.active = false;
      return;
    }
    if (state === "submitted") {
      pending.submitted.set(next.fingerprint, { fingerprint: next.fingerprint, attempts: 0 });
      this.queue();
      return;
    }
    this.queue();
  }

  isCurrent(pending, generation, identity) {
    const current = this.current();
    return Boolean(
      this.pending === pending &&
      pending.generation === generation &&
      current?.current &&
      current.generation === identity.generation &&
      current.branch === identity.branch,
    );
  }
}

/** Create bounded model-visible content for a persisted wake receipt. */
export function formatWaitWake(reason, snapshots, content = "") {
  const ids = snapshots.map(snapshotId).join(", ");
  return truncateUtf8(
    [`Subagent wait wake: ${reason}; jobs=${ids}.`, content].filter(Boolean).join("\n\n"),
    16 * 1024,
    { tailBytes: 2048, reportOmitted: true },
  );
}
