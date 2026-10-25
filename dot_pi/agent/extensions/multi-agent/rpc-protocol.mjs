import { StringDecoder } from "node:string_decoder";

/** Decode bounded LF JSONL with UTF-8 chunk safety. Malformed/oversized records fail closed. */
export class JsonlDecoder {
  constructor(onRecord, cap = 4 * 1024 * 1024) {
    this.onRecord = onRecord;
    this.cap = cap;
    this.decoder = new StringDecoder("utf8");
    this.buffer = "";
  }
  push(chunk) {
    this.buffer += this.decoder.write(chunk);
    for (;;) {
      const newline = this.buffer.indexOf("\n");
      if (newline < 0) break;
      const line = this.buffer.slice(0, newline).replace(/\r$/, "");
      this.buffer = this.buffer.slice(newline + 1);
      if (Buffer.byteLength(line) > this.cap) throw new Error("RPC record exceeds cap");
      if (line.trim()) this.onRecord(JSON.parse(line));
    }
    if (Buffer.byteLength(this.buffer) > this.cap) throw new Error("RPC record exceeds cap");
  }
  end() {
    this.buffer += this.decoder.end();
    if (this.buffer.trim()) throw new Error("Incomplete RPC record at EOF");
  }
}

/** Attach a narrow RPC protocol to supervisor-owned pipes. Commands resolve at preflight ACK, never at run completion. */
export class RpcProtocol {
  constructor(child, onEvent, onFailure, { commandTimeoutMs = 30000 } = {}) {
    this.child = child;
    this.onEvent = onEvent;
    this.onFailure = onFailure;
    this.timeout = commandTimeoutMs;
    this.sequence = 0;
    this.pending = undefined;
    this.controlPending = undefined;
    this.accounting = new Map();
    this.writes = Promise.resolve();
    this.closed = false;
    this.decoder = new JsonlDecoder(record => this.receive(record));
    child.stdout.on("data", chunk => {
      try { this.decoder.push(chunk); } catch (error) { this.fail(error); }
    });
    child.stdout.on("end", () => {
      try { this.decoder.end(); } catch (error) { this.fail(error); }
    });
    child.stdin.on("error", error => this.fail(error));
    child.on("close", () => {
      this.closed = true;
      if (this.accounting.size) this.fail(new Error("RPC child closed before response"));
    });
  }
  fail(error) {
    if (this.failed) return;
    this.failed = error;
    for (const pending of this.accounting.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    // Retain unresolved command identities: transport failure is not settlement evidence.
    this.onFailure(error);
  }
  write(record) {
    const operation = this.writes.then(() => new Promise((resolve, reject) => {
      if (this.closed || this.failed) return reject(this.failed ?? new Error("RPC pipe closed"));
      // The write callback waits for the chunk to leave the writable buffer, including backpressure.
      this.child.stdin.write(JSON.stringify(record) + "\n", "utf8", error => error ? reject(error) : resolve());
    }));
    this.writes = operation.catch(error => this.fail(error));
    return operation;
  }
  receive(record) {
    if (record.type === "extension_ui_request") {
      if (["select", "confirm", "input", "editor"].includes(record.method)) {
        void this.write({ type: "extension_ui_response", id: record.id, cancelled: true }).catch(error => this.fail(error));
      }
      return;
    }
    if (record.type !== "response") { this.onEvent(record); return; }
    const pending = this.accounting.get(record.id);
    if (!pending || record.command !== pending.type) {
      this.fail(new Error("Uncorrelated RPC response"));
      return;
    }
    clearTimeout(pending.timer);
    this.accounting.delete(pending.id);
    if (pending.control) this.controlPending = undefined;
    else this.pending = undefined;
    if (record.success === true) pending.resolve(record.data);
    else pending.reject(new Error(`RPC ${pending.type} rejected: ${String(record.error).slice(0, 1000)}`));
  }
  /** Send a single correlated command; rejects concurrent commands, pipe failures and bounded ACK timeouts. */
  command(type, fields = {}) {
    return this.sendCommand(type, fields, false);
  }
  /** Send one bounded cancellation control command independently of a pending normal preflight. */
  control(type) {
    if (!["clear_queue", "abort", "get_state"].includes(type)) return Promise.reject(new Error("Unsupported RPC control"));
    return this.sendCommand(type, {}, true);
  }
  sendCommand(type, fields, control) {
    if (control ? this.controlPending : this.pending) return Promise.reject(new Error("RPC command already pending"));
    if (this.failed || this.closed) return Promise.reject(this.failed ?? new Error("RPC closed"));
    const id = `command-${++this.sequence}`;
    const response = new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.fail(new Error(`RPC ${type} response timed out`)), this.timeout);
      const pending = { id, type, resolve, reject, timer, control };
      this.accounting.set(id, pending);
      if (control) this.controlPending = pending;
      else this.pending = pending;
    });
    void this.write({ ...fields, type, id }).catch(error => this.fail(error));
    return response;
  }
  /** End stdin only after all writes and ACKs drain. Stdout remains attached until child close. */
  async end() {
    if (this.accounting.size) throw new Error("Cannot close RPC with a pending command");
    await this.writes;
    this.child.stdin.end();
  }
}
