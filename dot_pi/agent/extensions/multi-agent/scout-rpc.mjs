import * as fs from "node:fs";
import * as path from "node:path";
import { readControl, withControl, updateInterrupt } from "./control.mjs";
import { RpcProtocol } from "./rpc-protocol.mjs";
import { withMailbox, mailboxSignature, messageEnvelope, finishMailbox } from "./mailbox.mjs";

function exactContent(content, expected) {
  return content === expected || (Array.isArray(content) && content.length === 1 &&
    content[0]?.type === "text" && content[0].text === expected);
}

/** Run scout RPC inside an existing supervisor; owns protocol/drain coordination, never process spawning or signals. */
export class ScoutRpcExecution {
  constructor({ child, job, launch, onEvent, onReady, onFailure }) {
    this.job = job;
    this.launch = launch;
    this.onEvent = onEvent;
    this.onReady = onReady;
    this.onFailure = onFailure;
    this.settled = true;
    this.epoch = 0;
    this.events = Promise.resolve();
    this.turnReceipts = new Set();
    this.protocol = new RpcProtocol(child, event => {
      // Track lifecycle immediately so a state response cannot outrun queued disk updates.
      this.epoch++;
      if (event.type === "agent_start") this.settled = false;
      if (event.type === "agent_settled") this.settled = true;
      this.events = this.events.then(() => this.event(event)).catch(error => this.fail(error));
    }, error => this.fail(error));
    child.on("close", () => { this.stopped = true; clearInterval(this.timer); clearInterval(this.controlTimer); clearTimeout(this.interruptDeadline); });
    if (job.interruptCapability) this.controlTimer = setInterval(() => {
      try {
        if (readControl(job.jobDir)?.interruption && !this.interrupting) void this.interrupt();
      } catch (error) { this.fail(error); }
    }, 250);
  }
  fail(error) {
    if (this.failure) return;
    this.failure = error;
    this.stopped = true;
    clearInterval(this.timer);
    this.onFailure(error);
  }
  start() {
    this.starting = this.startRuntime();
    return this.starting;
  }
  async startRuntime() {
    const state = await this.protocol.command("get_state");
    const sessionFile = state?.sessionFile;
    if (state?.sessionId !== this.job.id || typeof sessionFile !== "string" ||
        path.dirname(sessionFile) !== this.job.sessionDir || fs.realpathSync(this.job.sessionDir) !== this.job.sessionDir ||
        !sessionFile.endsWith(".jsonl") || !state.model?.provider || !state.model?.id ||
        typeof state.thinkingLevel !== "string" || state.isStreaming || state.isCompacting || state.pendingMessageCount !== 0) {
      throw new Error("RPC readiness identity/state mismatch");
    }
    if (this.launch.expectedIdentity && (state.model.provider !== this.launch.expectedIdentity.provider ||
        state.model.id !== this.launch.expectedIdentity.modelId || state.thinkingLevel !== this.launch.expectedIdentity.thinking)) {
      throw new Error("RPC follow-up model/thinking identity mismatch");
    }
    // Fresh CLI selection supports fuzzy model names/default thinking. Freeze what Pi actually selected.
    this.identity = { sessionId: state.sessionId, sessionFile, provider: state.model.provider, modelId: state.model.id, thinking: state.thinkingLevel };
    await this.protocol.command("set_steering_mode", { mode: "one-at-a-time" });
    await this.onReady(this.identity);
    await withMailbox(this.job.jobDir, ledger => {
      const cancelled = readControl(this.job.jobDir)?.admission === "closed";
      if (ledger?.admission === "closed" && cancelled) return;
      if (!ledger || ledger.admission !== "starting") throw new Error("RPC mailbox cannot be reopened");
      ledger.admission = this.interrupting || cancelled ? "closed" : "open";
    });
    if (this.interrupting || readControl(this.job.jobDir)?.admission === "closed") return;
    await this.prompt(this.launch.initialPrompt);
    if (this.stopped) return;
    this.timer = setInterval(() => this.pump().catch(error => this.fail(error)), 50);
    await this.pump();
  }
  async prompt(message, item) {
    if (this.interrupting || readControl(this.job.jobDir)?.admission === "closed") return;
    const beforeEpoch = this.epoch;
    const beforeSettled = this.settled;
    this.settled = false;
    let ack;
    try {
      ack = await this.protocol.command("prompt", { message, streamingBehavior: "steer" });
    } catch (error) {
      if (!item || this.protocol.failed) throw error;
      await withMailbox(this.job.jobDir, ledger => {
        const current = ledger.messages.find(entry => entry.messageId === item.messageId);
        current.outcome = "failed";
        current.reason = "RPC prompt rejected before acceptance";
      });
      if (this.epoch === beforeEpoch) this.settled = beforeSettled;
      return;
    }
    if (!["started", "queued", "handled"].includes(ack?.disposition)) throw new Error("Invalid RPC prompt disposition");
    if (ack.disposition === "handled" && this.epoch === beforeEpoch) this.settled = beforeSettled;
    if (item) await withMailbox(this.job.jobDir, ledger => {
      const current = ledger.messages.find(entry => entry.messageId === item.messageId);
      current.ack = ack.disposition;
      if (ack.disposition === "handled" && current.progress === "accepted") {
        current.outcome = "failed";
        current.reason = "Input handler consumed the prompt";
      }
    });
  }
  async event(event) {
    if (["message_start", "turn_end"].includes(event.type)) {
      await withMailbox(this.job.jobDir, ledger => {
        if (event.type === "message_start" && event.message?.role === "user") {
          for (const item of ledger.messages) {
            if (item.dispatchStartedAt && !item.outcome && item.progress === "accepted" && exactContent(event.message.content, messageEnvelope(item))) {
              item.progress = "delivered";
              item.deliveredAt = new Date().toISOString();
            }
          }
        }
        if (event.type === "message_start" && event.message?.role === "assistant") {
          this.turnReceipts = new Set(ledger.messages.filter(item => item.progress === "delivered" && !item.outcome).map(item => item.messageId));
        }
        if (event.type === "turn_end" && event.message?.role === "assistant") {
          for (const item of ledger.messages) {
            if (!this.turnReceipts.has(item.messageId) || item.outcome) continue;
            if (["stop", "length", "toolUse"].includes(event.message.stopReason)) {
              item.progress = "processed";
              item.processedAt = new Date().toISOString();
            } else {
              item.outcome = "failed";
              item.reason = "Subsequent assistant turn failed or aborted";
            }
          }
          this.turnReceipts.clear();
        }
      });
    }
    await this.onEvent(event);
  }
  async pump() {
    if (this.busy || this.stopped || this.interrupting) return;
    this.busy = true;
    try {
      await this.events;
      if (this.stopped || this.interrupting) return;
      // This hint only suppresses idle polling. Admission, dispatch and closing always read under the lease.
      const signature = mailboxSignature(this.job.jobDir);
      if (!this.settled && signature === this.scannedMailbox) return;
      // Sample before acquiring the lease so a concurrent admission cannot be hidden by a later stat.
      this.scannedMailbox = signature;
      // Closing and admitting both commit under this lease. All pre-fence work is visible here.
      const item = await withMailbox(this.job.jobDir, ledger => {
        if (this.interrupting || readControl(this.job.jobDir)?.admission === "closed") return;
        if (this.settled) ledger.admission = "closed";
        const next = ledger.messages.find(entry => !entry.dispatchStartedAt && !entry.outcome);
        if (next) {
          // Persist intent before touching the pipe. A crash here is unknown, never retried.
          next.dispatchStartedAt = new Date().toISOString();
          return structuredClone(next);
        }
      });
      if (item) {
        this.scannedMailbox = undefined;
        await this.prompt(messageEnvelope(item), item);
        return;
      }
      if (!this.settled) return;
      const epoch = this.epoch;
      const state = await this.protocol.command("get_state");
      await this.events;
      if (this.stopped || this.interrupting || !this.settled || this.epoch !== epoch || this.protocol.pending || state.isStreaming || state.isCompacting) return;
      if (state.sessionId !== this.identity.sessionId || state.sessionFile !== this.identity.sessionFile ||
          state.model?.provider !== this.identity.provider || state.model?.id !== this.identity.modelId || state.thinkingLevel !== this.identity.thinking) {
        throw new Error("RPC identity changed during execution");
      }
      if (state.pendingMessageCount !== 0) {
        const reason = "RPC settled with a residual queue and no active work";
        await finishMailbox(this.job.jobDir, reason);
        throw new Error(reason);
      }
      if (this.job.interruptCapability) {
        const won = await withControl(this.job.jobDir, control => {
          if (control.admission !== "open") return false;
          control.admission = "closed";
          control.completion = { state: "settled", reason: "Natural runtime settlement won" };
          return true;
        });
        if (!won) return;
      }
      await finishMailbox(this.job.jobDir, "Runtime settled without complete correlated processing evidence");
      this.stopped = true;
      clearInterval(this.timer);
      clearInterval(this.controlTimer);
      await this.protocol.end();
    } finally { this.busy = false; }
  }
  /** Close admission, cancel independently of normal preflight, then cancel again after every outstanding preflight settles. */
  async interrupt() {
    this.interrupting = true;
    // This poll only discovers the first durable request. Explicit abort uses supervisor signals.
    clearInterval(this.controlTimer);
    this.interruptDeadline = setTimeout(() => {
      void updateInterrupt(this.job.jobDir, { state: "unconfirmed", reason: "Cooperative deadline expired; process/group stop is unconfirmed and protection retained" });
    }, 30000);
    clearInterval(this.timer);
    try {
      await finishMailbox(this.job.jobDir, "Cooperative interruption requested");
      await this.protocol.control("clear_queue");
      await this.protocol.control("abort");
      await updateInterrupt(this.job.jobDir, { state: "acknowledged", ackKind: "rpc-idle", acknowledgedAt: new Date().toISOString(), lastEvidence: "clear_queue and abort acknowledged; preflight and process proof pending" });
      // A prompt in an async input hook can start after the first idle ACK.
      // Its response remains correlated and accounted for, even during control traffic.
      if (this.starting) await this.starting;
      const pending = this.protocol.pending;
      if (pending) await new Promise((resolve, reject) => {
        const originalResolve = pending.resolve, originalReject = pending.reject;
        pending.resolve = value => { originalResolve(value); resolve(); };
        pending.reject = error => { originalReject(error); reject(error); };
      });
      await this.protocol.control("clear_queue");
      await this.protocol.control("abort");
      const state = await this.protocol.control("get_state");
      await this.events;
      if (this.protocol.accounting.size || state.isStreaming || state.isCompacting || state.pendingMessageCount !== 0 ||
          state.sessionId !== this.job.id || (this.identity && (state.sessionFile !== this.identity.sessionFile ||
          state.model?.provider !== this.identity.provider || state.model?.id !== this.identity.modelId || state.thinkingLevel !== this.identity.thinking))) {
        throw new Error("RPC cancellation settlement could not be verified");
      }
      await updateInterrupt(this.job.jobDir, { lastEvidence: "All command preflights accounted; repeated clear_queue/abort and idle state verified; process proof pending" });
      this.stopped = true;
      await this.protocol.end();
    } catch (error) {
      await updateInterrupt(this.job.jobDir, { state: "unconfirmed", reason: String(error.message).slice(0, 1000) });
      this.fail(error);
    } finally {
      clearTimeout(this.interruptDeadline);
    }
  }
  /** Stop admission on abort/failure and resolve evidence after all already-read events have drained. */
  async finish(reason) {
    this.stopped = true;
    clearInterval(this.timer);
    clearInterval(this.controlTimer);
    await this.events;
    await finishMailbox(this.job.jobDir, reason);
  }
}
