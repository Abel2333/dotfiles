import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

const LAUNCH_KINDS = new Set(["launch", "followup", "resume"]);
const REQUEST_KINDS = new Set([...LAUNCH_KINDS, "parent"]);
const PARENT_CAPABILITIES = new Set(["write", "execute"]);

const APPROVE_OPTION = "Approve this task";
const CANCEL_OPTION = "Cancel";

function inside(root, target) {
  const relative = path.relative(root, target);
  return relative === "" || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`));
}

function canonical(target) {
  let current = path.resolve(target);
  const missing = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync(current), ...missing.reverse());
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
      try {
        if (fs.lstatSync(current).isSymbolicLink()) throw new Error("Dangling symlink in authorization path");
      } catch (statError) {
        if (statError?.code !== "ENOENT") throw statError;
      }
      const parent = path.dirname(current);
      if (parent === current) throw error;
      missing.push(path.basename(current));
      current = parent;
    }
  }
}

function plain(value) {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (Array.isArray(value)) return value.map(plain);
  if (!value || Object.getPrototypeOf(value) !== Object.prototype) throw new TypeError("Request must contain only JSON data");
  const result = Object.create(null);
  for (const key of Object.keys(value).sort()) {
    // Runtime-built requests may carry optional context fields. Omitting them
    // keeps the frozen identity identical to its JSON representation.
    if (value[key] === undefined) continue;
    result[key] = plain(value[key]);
  }
  return result;
}

function freeze(value) {
  if (value && typeof value === "object") {
    for (const item of Object.values(value)) freeze(item);
    Object.freeze(value);
  }
  return value;
}

function runtimeIdentity(identity, root) {
  return plain(identity ? identity(root) ?? {} : {});
}

function snapshot(request, identity) {
  const copy = plain(request);
  if (!copy || typeof copy !== "object" || !REQUEST_KINDS.has(copy.kind) ||
      typeof copy.task !== "string" || !copy.task.trim() ||
      typeof copy.root !== "string" || !path.isAbsolute(copy.root)) {
    throw new TypeError("Invalid task authorization request");
  }
  copy.root = fs.realpathSync(copy.root);
  if (!fs.statSync(copy.root).isDirectory()) throw new TypeError("Root must be a directory");
  if (LAUNCH_KINDS.has(copy.kind) && ["model", "role", "workspace"].some(key =>
    typeof copy[key] !== "string" || !copy[key].trim())) throw new TypeError("Launch identity is required");
  if (copy.kind === "parent") {
    if (!Array.isArray(copy.paths) || !Array.isArray(copy.capabilities) ||
        copy.capabilities.length === 0 || copy.capabilities.some(value => !PARENT_CAPABILITIES.has(value))) {
      throw new TypeError("Explicit parent capabilities and paths are required");
    }
    copy.paths = copy.paths.map(scope => {
      if (!scope || typeof scope.path !== "string" || !scope.path || !["file", "directory"].includes(scope.type)) {
        throw new TypeError("Invalid path scope");
      }
      const target = canonical(path.resolve(copy.root, scope.path));
      if (!inside(copy.root, target)) throw new TypeError("Path scope escapes root");
      return { path: target, type: scope.type };
    });
    if (copy.capabilities.includes("write") && copy.paths.length === 0) throw new TypeError("Write requires a path scope");
  }
  copy.runtime = runtimeIdentity(identity, copy.root);
  return freeze(copy);
}

function displayValue(value) {
  if (typeof value === "string") return value;
  return JSON.stringify(value, null, 2);
}

/**
 * Render the complete frozen request shown before a trusted decision.
 *
 * @param {object} request Frozen request returned by createTaskAuthorization's
 *   internal snapshot, or an equivalent value produced by a test fixture.
 * @param {object} [options] Optional requestId included for audit display.
 * @returns {string} Full, untruncated review text for the built-in editor.
 */
export function formatTaskAuthorizationRequest(request, options = {}) {
  const labels = {
    launch: "New subagent task",
    followup: "Follow-up task",
    resume: "Resumed task",
    parent: "Parent direct execution",
  };
  const lines = [
    "TASK AUTHORIZATION",
    options.requestId ? `Request ID: ${options.requestId}` : undefined,
    `Operation: ${labels[request.kind] ?? String(request.kind)}`,
    `Role: ${request.role ?? "parent session"}`,
    `Model: ${request.model ?? "parent session model"}`,
    `Workspace: ${request.workspace ?? "parent session"}`,
    `Authorization root: ${request.root}`,
    "",
    "Task brief:",
    request.task,
    "",
    "The task brief above is the complete frozen scope, constraints, non-goals, verification, and any finalization/deployment wording. The runtime does not infer omitted scope from chat, plans, goals, or model fields.",
  ].filter((line) => line !== undefined);

  const context = request.context && typeof request.context === "object" ? request.context : {};
  const contextLabels = {
    summary: "Summary",
    thinking: "Thinking",
    goal: "Goal binding",
    repository: "Repository",
    gitStatus: "Current Git status",
    sourceJobId: "Source job",
    sourceFingerprint: "Source fingerprint",
    cwd: "Launch cwd",
    writableRoot: "Writable root",
    workspacePlan: "Workspace plan",
  };
  const remaining = Object.keys(context)
    .filter((key) => context[key] !== undefined && !Object.hasOwn(contextLabels, key))
    .sort();
  for (const key of [...Object.keys(contextLabels), ...remaining]) {
    if (context[key] === undefined) continue;
    const label = contextLabels[key] ?? key;
    const value = displayValue(context[key]);
    lines.push("", `${label}:${value.includes("\n") ? "" : " "}${value}`);
  }

  if (request.kind === "parent") {
    lines.push("", "Capabilities:");
    for (const capability of request.capabilities) {
      lines.push(capability === "execute"
        ? "- execute: run arbitrary shell and Python commands (not an OS sandbox)"
        : "- write: edit or create files inside the listed scopes");
    }
    lines.push("", "Write scopes:");
    if (request.paths.length === 0) lines.push("- (none)");
    for (const scope of request.paths) lines.push(`- ${scope.type}: ${scope.path}`);
    lines.push("", "Parent finalization/deploy: only if explicitly listed in the frozen task brief and covered by the selected capabilities above.");
  } else {
    lines.push("", "Parent finalization/deploy: NOT INCLUDED. This decision covers only the frozen child task execution.");
  }

  lines.push(
    "",
    "Execution capability is honest about its limits: approved shell or Python calls can write outside declared file scopes. This gate controls tool entry; it is not an operating-system sandbox.",
    "Independent security approvals, Git rules, secret handling, destructive-operation rules, and external-side-effect rules still apply. Git commands require explicit execute authorization instead of a read-only exception.",
    "",
    "Validity: one execution of this frozen request only. A new launch, follow-up or resume, a changed task/model/role/root/workspace/goal/lifecycle identity, a session/reload/fork/tree/mode transition, or /agent-task revoke requires a new trusted decision.",
    "Only the trusted selection below grants permission. Chat text, plan status, goal state, transcript records, and model-supplied approval fields never substitute for it.",
  );
  return lines.join("\n");
}

/**
 * @deprecated Legacy standalone one-execution UI; persistent scope grants use
 * the plan authorization selection instead.
 * Ask through a trusted built-in editor and selection dialog.
 *
 * The editor shows the complete frozen request in a scrollable view. Editing is
 * ignored and explicitly denies rather than changing the request. Cancel is the
 * first selection so an unmodified Enter can never approve. Missing UI,
 * cancellation, exceptions and stale editor content fail closed.
 *
 * @param {object} ui Extension UI methods: hasUI, editor, select and optional notify.
 * @param {object} request Frozen request to display.
 * @param {object} [options] Request metadata such as requestId.
 * @returns {Promise<boolean>} True only for the exact approval selection.
 */
export async function confirmTaskAuthorization(ui, request, options = {}) {
  if (!ui || ui.hasUI !== true || typeof ui.editor !== "function" || typeof ui.select !== "function") {
    return false;
  }
  const review = formatTaskAuthorizationRequest(request, options);
  let shown;
  try {
    shown = await ui.editor("Review frozen task authorization. Editing grants nothing.", review);
  } catch {
    return false;
  }
  if (shown === undefined || shown === null) return false;
  if (shown !== review) {
    try {
      ui.notify?.("The task request is frozen; edits were not applied and no authorization was granted.", "warning");
    } catch {
      // Notification failure cannot grant authorization.
    }
    return false;
  }
  let choice;
  try {
    choice = await ui.select("Authorize this frozen task once?", [CANCEL_OPTION, APPROVE_OPTION]);
  } catch {
    return false;
  }
  return choice === APPROVE_OPTION;
}

function publicRequest(entry) {
  const request = entry.frozen;
  return Object.freeze({
    requestId: entry.id,
    kind: request.kind,
    task: request.task,
    root: request.root,
    role: request.role,
    model: request.model,
    workspace: request.workspace,
    paths: request.paths,
    capabilities: request.capabilities,
  });
}

/**
 * Create runtime-owned, non-persistent authorization state.
 *
 * @param {object} options Runtime dependencies, not model-provided input.
 * @param {function(object, object): Promise<boolean>} options.confirm Trusted UI
 *   callback; only its literal true admits a request. It receives the frozen
 *   full request and {requestId, signal, ui}.
 * @param {function(string): object} [options.identity] Runtime lifecycle identity
 *   such as session/branch generation, goal status and checkout identity for the
 *   request root. It is captured with every request and re-read at consumption
 *   and parent-effect checks.
 * @returns {object} Request, validate, consume, discard, allowsParent, status, invalidate,
 *   finalizeParent and revoke operations.
 * @throws {TypeError} If no UI callback is supplied. No audit data restores state.
 *
 * request(input, {signal, ui}) freezes and shows input and returns an opaque
 * one-use ticket or throws on denial, cancellation or lifecycle change.
 * validate(ticket, current) checks before workspace effects without consuming;
 * any failed validation discards the ticket. consume(ticket, current) performs
 * the same check and consumes it only at the final dispatch boundary. Parent
 * consumption activates only its explicit
 * capabilities. invalidate() and revoke() clear tickets and effects, including
 * pending UI responses. These do not stop jobs or roll back already running
 * operations.
 */
export function createTaskAuthorization({ confirm, identity } = {}) {
  if (typeof confirm !== "function") throw new TypeError("Trusted UI callback required");
  let generation = 0;
  let parent;
  const tickets = new Map();

  const invalidate = () => {
    generation += 1;
    tickets.clear();
    parent = undefined;
  };

  const validate = (ticket, current) => {
    const entry = tickets.get(ticket);
    try {
      if (!entry || entry.captured !== generation) throw new Error("Authorization ticket invalid or consumed");
      if (entry.signal?.aborted) throw new Error("Authorization cancelled");
      let actual;
      try { actual = snapshot(current, identity); } catch { throw new Error("Authorization request changed"); }
      if (JSON.stringify(entry.frozen) !== JSON.stringify(actual)) throw new Error("Authorization request changed");
      return entry;
    } catch (error) {
      tickets.delete(ticket);
      throw error;
    }
  };

  return Object.freeze({
    async request(input, options = {}) {
      const frozen = snapshot(input, identity);
      const captured = generation;
      if (options.signal?.aborted) throw new Error("Authorization cancelled");
      const id = randomUUID();
      let approved;
      try {
        approved = await confirm(frozen, {
          requestId: id,
          signal: options.signal,
          ui: options.ui,
        });
      } catch {
        throw new Error("Authorization cancelled");
      }
      let currentIdentity;
      try { currentIdentity = runtimeIdentity(identity, frozen.root); } catch {
        throw new Error("Authorization identity changed or unavailable");
      }
      if (approved !== true || options.signal?.aborted || captured !== generation ||
          JSON.stringify(currentIdentity) !== JSON.stringify(frozen.runtime)) {
        throw new Error("Authorization denied, cancelled or stale");
      }
      const ticket = Object.freeze({ id });
      tickets.set(ticket, { frozen, captured, id, signal: options.signal });
      return ticket;
    },
    validate(ticket, current) {
      return validate(ticket, current).frozen;
    },
    consume(ticket, current) {
      const entry = validate(ticket, current);
      tickets.delete(ticket);
      if (entry.frozen.kind === "parent") {
        const requestId = entry.id;
        invalidate();
        parent = { request: entry.frozen, requestId };
      }
      return entry.frozen;
    },
    discard(ticket) {
      return tickets.delete(ticket);
    },
    allowsParent(event, cwd) {
      if (!parent || typeof cwd !== "string") return false;
      try {
        if (fs.realpathSync(cwd) !== parent.request.root ||
            JSON.stringify(runtimeIdentity(identity, parent.request.root)) !== JSON.stringify(parent.request.runtime)) {
          invalidate();
          return false;
        }
        if (["bash", "powershell", "python"].includes(event?.toolName)) {
          return parent.request.capabilities.includes("execute");
        }
        if (!["edit", "write"].includes(event?.toolName) || !parent.request.capabilities.includes("write") ||
            typeof event?.input?.path !== "string" || !event.input.path) return false;
        const target = canonical(path.resolve(parent.request.root, event.input.path));
        if (!inside(parent.request.root, target)) return false;
        return parent.request.paths.some(scope => {
          const current = canonical(scope.path);
          if (current !== scope.path) return false;
          return scope.type === "file" ? target === current : inside(current, target);
        });
      } catch {
        invalidate();
        return false;
      }
    },
    status() {
      return Object.freeze({
        pending: Object.freeze([...tickets.values()].map(publicRequest)),
        parent: parent ? publicRequest({ ...parent, frozen: parent.request, id: parent.requestId }) : undefined,
      });
    },
    invalidate,
    finalizeParent() {
      const finalized = parent ? publicRequest({ ...parent, frozen: parent.request, id: parent.requestId }) : undefined;
      parent = undefined;
      return finalized;
    },
    revoke() {
      const revoked = parent ? publicRequest({ ...parent, frozen: parent.request, id: parent.requestId }) : undefined;
      invalidate();
      return revoked;
    },
  });
}
