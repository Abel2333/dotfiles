import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

const MAX_STREAM_BYTES = 24 * 1024;
const MAX_FRAME_BYTES = 6 * 1024 * 1024;
const MAX_COMMAND_BYTES = 100_000;
const WORKER = fileURLToPath(new URL("./kernel.py", import.meta.url));

/** Default registered project ID selected when callers omit `project`. */
export const DEFAULT_PROJECT_ID = "pi-python-repl";

/**
 * Return the home used by both the runtime and security display/audit logic.
 * PI_SECURITY_POLICY_HOME preserves the parent user's policy root in delegated
 * environments whose HOME may differ.
 * @param {Record<string, string | undefined>} environment Process environment that may carry the parent policy home.
 * @returns {string} The selected user home directory.
 */
export function pythonProjectHome(environment = process.env) {
  const configured = environment?.PI_SECURITY_POLICY_HOME;
  return typeof configured === "string" && configured ? configured : homedir();
}

/** Canonical root that contains every production Python uv project. */
export const PROJECT_ROOT = projectRootForHome(pythonProjectHome());

/**
 * Map trusted project IDs to one fixed child directory below PROJECT_ROOT.
 * Tool input can select only these IDs; it can never provide a filesystem path.
 */
export const PROJECT_REGISTRY = Object.freeze({
  [DEFAULT_PROJECT_ID]: DEFAULT_PROJECT_ID,
});

const SAFE_PROJECT_ID = /^[A-Za-z0-9_-]+$/;

function pathInside(root, candidate) {
  const child = relative(root, candidate);
  return child === "" || (!child.startsWith(`..${sep}`) && child !== ".." && !isAbsolute(child));
}

function canonicalPath(candidate) {
  try {
    return realpathSync(candidate);
  } catch {
    return resolve(candidate);
  }
}

function interpreterState(projectPath) {
  const venv = join(projectPath, ".venv");
  const bin = join(venv, "bin");
  const python = join(bin, "python");
  try {
    const resolvedVenv = realpathSync(venv);
    const resolvedBin = realpathSync(bin);
    if (!pathInside(projectPath, resolvedVenv) || !pathInside(resolvedVenv, resolvedBin)) {
      return { python, ready: false };
    }
    const resolvedPython = realpathSync(python);
    const details = statSync(resolvedPython);
    accessSync(resolvedPython, constants.X_OK);
    return { python, ready: details.isFile() };
  } catch {
    return { python, ready: false };
  }
}

function assertReady(project) {
  const current = interpreterState(project.path);
  if (!current.ready) {
    throw new Error(
      `Missing or invalid uv environment for Python project ${JSON.stringify(project.id)} at ${project.path}; expected an executable regular file at ${current.python}. Prepare it manually as documented; no automatic installation is performed.`,
    );
  }
  return { ...project, python: current.python, ready: true };
}

function cancellationBeforeStart() {
  return new Error("Python execution cancelled before starting; globals unchanged.");
}

function cancellationAfterProjectReset(previous, target, selected) {
  return `Python execution cancelled while changing project from ${JSON.stringify(previous)} to ${JSON.stringify(target)}; project ${JSON.stringify(selected)} remains selected. Python memory cleared; code was not replayed. Files and external effects are not undone.`;
}

function cancellationAfterProjectChange(project) {
  return `Python execution cancelled after selecting project ${JSON.stringify(project)}; Python memory cleared; code was not replayed. Files and external effects are not undone.`;
}

function registryHas(registry, id) {
  if (registry instanceof Map) return registry.has(id);
  return registry !== null && typeof registry === "object" && Object.prototype.hasOwnProperty.call(registry, id);
}

function registryValue(registry, id) {
  return registry instanceof Map ? registry.get(id) : registry[id];
}

function registryIds(registry) {
  return registry instanceof Map ? [...registry.keys()] : Object.keys(registry ?? {});
}

function validateProjectId(projectId) {
  if (typeof projectId !== "string" || !SAFE_PROJECT_ID.test(projectId) || projectId.includes("..")) {
    throw new Error(`Invalid Python project ID ${JSON.stringify(projectId)}; use a registered ID under ~/Tools/pyenvs.`);
  }
}

function validateRegistryEntry(projectId, entry) {
  if (
    typeof entry !== "string" ||
    !entry ||
    isAbsolute(entry) ||
    entry.includes("/") ||
    entry.includes("\\") ||
    entry.includes("..") ||
    !SAFE_PROJECT_ID.test(entry)
  ) {
    throw new Error(`Invalid registry path for Python project ID ${JSON.stringify(projectId)}.`);
  }
}

/**
 * Return the fixed Python project root for a user home directory.
 *
 * @param {string} home User home directory.
 * @returns {string} The permitted uv project root.
 */
export function projectRootForHome(home = homedir()) {
  if (typeof home !== "string" || !home) throw new Error("Python project home must be a nonempty path.");
  return resolve(home, "Tools", "pyenvs");
}

/**
 * Resolve one registered Python project without scanning the filesystem.
 *
 * @param {string} projectId Registered environment ID.
 * @param {{ registry?: object|Map, projectsRoot?: string, root?: string, home?: string }} options Registry and root overrides used by deterministic callers.
 * @returns {{ id: string, path: string, python: string, ready: boolean }} Normalized project metadata.
 * @throws {Error} If the ID, registry entry, or root boundary is invalid.
 */
export function describeProject(projectId = DEFAULT_PROJECT_ID, options = {}) {
  validateProjectId(projectId);
  const registry = options.registry ?? PROJECT_REGISTRY;
  if (!registryHas(registry, projectId)) {
    const registered = registryIds(registry).join(", ") || "none";
    throw new Error(`Unknown Python project ID ${JSON.stringify(projectId)}; registered IDs: ${registered}.`);
  }
  const entry = registryValue(registry, projectId);
  validateRegistryEntry(projectId, entry);

  const configuredRoot = options.projectsRoot ?? options.root ?? projectRootForHome(options.home ?? pythonProjectHome());
  if (typeof configuredRoot !== "string" || !configuredRoot) throw new Error("Python project root must be a nonempty path.");
  const root = canonicalPath(resolve(configuredRoot));
  const candidate = resolve(root, entry);
  if (!pathInside(root, candidate)) {
    throw new Error(`Python project ID ${JSON.stringify(projectId)} resolves outside ~/Tools/pyenvs.`);
  }
  const projectPath = canonicalPath(candidate);
  if (!pathInside(root, projectPath)) {
    throw new Error(`Python project ID ${JSON.stringify(projectId)} resolves outside ~/Tools/pyenvs.`);
  }
  const python = join(projectPath, ".venv", "bin", "python");
  const environment = interpreterState(projectPath);
  return {
    id: projectId,
    path: projectPath,
    python,
    ready: environment.ready,
  };
}

function busyError() {
  return new Error("Python kernel is busy; wait for execution to finish or reset it.");
}

class OutputCapture {
  constructor(id) {
    this.marker = Buffer.from(`\x1e${id}\x1f`);
    this.tail = Buffer.alloc(0);
    this.output = Buffer.alloc(0);
    this.done = false;
    this.truncated = false;
  }

  retain(data) {
    const remaining = MAX_STREAM_BYTES - this.output.length;
    if (data.length > remaining) this.truncated = true;
    this.output = Buffer.concat([this.output, data.subarray(0, remaining)]);
  }

  push(data) {
    if (this.done) return;
    const joined = Buffer.concat([this.tail, data]);
    const end = joined.indexOf(this.marker);
    if (end >= 0) {
      this.retain(joined.subarray(0, end));
      this.tail = Buffer.alloc(0);
      this.done = true;
      return;
    }
    const boundary = Math.max(0, joined.length - this.marker.length + 1);
    this.retain(joined.subarray(0, boundary));
    this.tail = joined.subarray(boundary);
  }

  text() {
    return this.output.toString("utf8") + (this.truncated ? "\n[Output truncated; excess discarded.]" : "");
  }
}

/**
 * Own one lazy uv Python kernel and one registered project selection.
 *
 * The constructor accepts a fixed registry/root override for deterministic
 * tests; normal extension use relies on PROJECT_REGISTRY and ~/Tools/pyenvs.
 * No process starts until exec is called.
 */
export class PythonKernel {
  constructor(options = {}) {
    const registry = options.registry ?? options.projects ?? PROJECT_REGISTRY;
    const projectsRoot = options.projectsRoot ?? options.root ?? PROJECT_ROOT;
    const requestedId = options.projectId ?? options.project ?? DEFAULT_PROJECT_ID;
    this.registry = registry instanceof Map ? new Map(registry) : Object.freeze({ ...registry });
    this.projectsRoot = resolve(projectsRoot);
    const selected = describeProject(requestedId, { registry: this.registry, projectsRoot: this.projectsRoot });
    this.projectId = selected.id;
    this.project = selected.path;
    this.selected = selected;
    this.clock = options.clock ?? globalThis;
    this.environment = options.environment ?? options.env ?? process.env;
    this.child = undefined;
    this.pending = undefined;
    this.stopping = undefined;
    this.exited = undefined;
    this.frame = Buffer.alloc(0);
    this.generation = 0;
    this.reason = "Not started. Previous session memory is not restored.";
    this.variables = [];
    this.history = [];
    this.sequence = 0;
  }

  _describe(projectId) {
    return describeProject(projectId, { registry: this.registry, projectsRoot: this.projectsRoot });
  }

  /** Return cached metadata without starting Python or evaluating user objects. */
  status() {
    return {
      running: Boolean(this.child), busy: Boolean(this.pending || this.stopping),
      projectId: this.projectId, project: this.project, projectPath: this.project,
      projectReady: interpreterState(this.project).ready,
      interpreter: this.interpreter ?? null,
      pid: this.workerPid ?? null, cwd: this.cwd ?? null,
      generation: this.generation, reason: this.reason,
      variables: this.variables.map((item) => ({ ...item })),
      history: this.history.map((item) => ({ ...item })),
    };
  }

  /**
   * Select a registered project, clearing the old kernel only after validation.
   * Omitted selection means the default ID; an active non-default selection
   * therefore requires an explicit ID to prevent accidental environment changes.
   *
   * @param {string|undefined} projectId Requested registered ID.
   * @param {{ requireEnvironment?: boolean, signal?: AbortSignal }} options Require an existing venv and observe cancellation before a switch reset.
   * @returns {Promise<boolean>} Whether the selection changed.
   * @throws {Error} For invalid targets, cancellation, or a busy kernel.
   */
  async selectProject(projectId, { requireEnvironment = false, signal } = {}) {
    const implicitDefault = projectId === undefined;
    const requestedId = implicitDefault ? DEFAULT_PROJECT_ID : projectId;
    if (implicitDefault && this.projectId !== DEFAULT_PROJECT_ID) {
      throw new Error(
        `Python project is currently ${JSON.stringify(this.projectId)}; specify project explicitly. Omitting project selects the default ${JSON.stringify(DEFAULT_PROJECT_ID)}.`,
      );
    }
    const target = this._describe(requestedId);
    if (this.pending || this.stopping) throw busyError();
    if (target.id === this.projectId) {
      const selected = requireEnvironment ? assertReady(target) : target;
      this.project = selected.path;
      this.selected = selected;
      return false;
    }
    const selected = assertReady(target);
    if (signal?.aborted) throw cancellationBeforeStart();
    const previous = this.projectId;
    await this.reset(`Project changed from ${JSON.stringify(previous)} to ${JSON.stringify(selected.id)}.`);
    if (signal?.aborted) {
      this.reason = cancellationAfterProjectReset(previous, selected.id, previous);
      throw new Error(this.reason);
    }
    this.projectId = selected.id;
    this.project = selected.path;
    this.selected = selected;
    this.reason = `Project ${JSON.stringify(selected.id)} selected; kernel is idle and will start lazily.`;
    return true;
  }

  /** Return to the registered default selection after a lifecycle reset. */
  selectDefaultProject() {
    const target = this._describe(DEFAULT_PROJECT_ID);
    this.projectId = target.id;
    this.project = target.path;
    this.selected = target;
    this.reason = `${this.reason} Default project selected.`;
  }

  start(cwd) {
    if (process.platform === "win32") throw new Error("Python REPL currently requires POSIX process groups.");
    const selected = this.selected;
    if (!selected?.ready) {
      throw new Error(`Missing or invalid uv environment for Python project ${JSON.stringify(this.projectId)} at ${this.project}.`);
    }
    this.project = selected.path;
    const env = { ...this.environment, MPLBACKEND: "Agg", PYTHONUNBUFFERED: "1" };
    // An inherited UV_PROJECT_ENVIRONMENT or VIRTUAL_ENV must never redirect
    // this tool into a different project or the system interpreter.
    for (const key of Object.keys(env)) {
      if (key.startsWith("UV_") || key === "VIRTUAL_ENV" || key.startsWith("PYTHON")) delete env[key];
    }
    env.MPLBACKEND = "Agg";
    env.PYTHONUNBUFFERED = "1";
    const child = spawn("uv", [
      "--no-config", "run", "--project", this.project, "--offline", "--no-sync",
      "python", "-I", "-u", WORKER, this.project,
    ], { cwd, env, detached: true, stdio: ["pipe", "pipe", "pipe", "pipe"] });
    this.child = child;
    this.frame = Buffer.alloc(0);
    this.cwd = cwd;
    this.reason = `Kernel starting in project ${JSON.stringify(this.projectId)}; globals are fresh.`;
    child.stdout.on("data", (data) => {
      if (this.child !== child) return;
      this.pending?.stdout.push(data);
      this.complete();
    });
    child.stderr.on("data", (data) => {
      if (this.child !== child) return;
      this.pending?.stderr.push(data);
      this.complete();
    });
    child.stdio[3].on("data", (data) => {
      if (this.child !== child) return;
      try {
        this.frame = Buffer.concat([this.frame, data]);
        if (this.frame.length > MAX_FRAME_BYTES) throw new Error("Kernel reply exceeds 6 MiB");
        let end;
        while ((end = this.frame.indexOf(10)) >= 0) {
          const message = JSON.parse(this.frame.subarray(0, end).toString("utf8"));
          this.frame = this.frame.subarray(end + 1);
          if (message.ready === true) {
            this.interpreter = message.interpreter;
            this.workerPid = message.pid;
          } else if (this.pending && message.id === this.pending.id) {
            this.pending.reply = message;
            this.complete();
          } else {
            throw new Error("Unexpected kernel reply");
          }
        }
      } catch (error) {
        void this.reset(`Protocol failure: ${error.message}`);
      }
    });
    child.stdin.on("error", (error) => {
      if (this.child === child) void this.reset(`Kernel input failed: ${error.message}`);
    });
    child.stdio[3].on("error", (error) => {
      if (this.child === child) void this.reset(`Kernel protocol failed: ${error.message}`);
    });
    child.once("error", (error) => {
      if (this.child === child) void this.reset(`Cannot start uv: ${error.message}`);
    });
    child.once("exit", (code, signal) => {
      if (this.child === child) void this.reset(`Kernel exited (${signal ?? code}).`);
    });
    this.exited = new Promise((resolveExit) => {
      child.once("exit", resolveExit);
      child.once("error", resolveExit);
    });
  }

  complete() {
    const pending = this.pending;
    if (!pending?.reply || !pending.stdout.done || !pending.stderr.done) return;
    const reply = pending.reply;
    if (!Array.isArray(reply.variables) || !Array.isArray(reply.images) || reply.images.length > 4 ||
        reply.images.some((image) => typeof image !== "string" || image.length > 1_398_104) ||
        typeof reply.value !== "string" || reply.value.length > 8192) {
      void this.reset("Invalid kernel result.");
      return;
    }
    this.pending = undefined;
    pending.cleanup();
    this.variables = reply.variables.slice(0, 100);
    this.cwd = reply.cwd;
    this.sequence += 1;
    this.history.push({ execution: this.sequence, outcome: reply.error ?? "ok" });
    this.history = this.history.slice(-20);
    this.reason = reply.error ? "Execution failed; partial changes to globals remain." : "Ready; globals retained.";
    pending.resolve({
      ...reply, stdout: pending.stdout.text(), stderr: pending.stderr.text(),
      truncated: pending.stdout.truncated || pending.stderr.truncated,
      execution: this.sequence,
    });
  }

  /**
   * Execute source in the live namespace and return captured output and PNGs.
   * The optional project is a registered ID; changing it clears the old kernel.
   *
   * @param {string} command Python source.
   * @param {{ project?: string, projectId?: string, cwd?: string, timeout?: number, signal?: AbortSignal }} options Execution options.
   * @returns {Promise<object>} Bounded execution result.
   * @throws {Error} For invalid input, invalid project, busy state, timeout, or cancellation.
   */
  async exec(command, options = {}) {
    if (typeof command !== "string" || !command.trim() || Buffer.byteLength(command) > MAX_COMMAND_BYTES) {
      throw new Error("command must be nonempty Python source of at most 100000 UTF-8 bytes.");
    }
    const timeout = options.timeout ?? 30;
    if (!Number.isFinite(timeout) || timeout < 1 || timeout > 600) throw new Error("timeout must be 1..600 seconds.");
    const signal = options.signal;
    if (this.stopping) throw busyError();
    if (signal?.aborted) throw cancellationBeforeStart();
    if (options.projectId !== undefined && options.project !== undefined && options.projectId !== options.project) {
      throw new Error("Specify only one Python project ID.");
    }
    const requestedProject = options.projectId ?? options.project;
    const generationBeforeSelection = this.generation;
    if (this.pending || this.stopping) throw busyError();
    const switched = await this.selectProject(requestedProject, { requireEnvironment: true, signal });
    if (this.pending || this.stopping) throw busyError();
    if (signal?.aborted) {
      if (switched || this.generation !== generationBeforeSelection) {
        this.reason = cancellationAfterProjectChange(this.projectId);
        throw new Error(this.reason);
      }
      throw cancellationBeforeStart();
    }
    if (!this.child) this.start(options.cwd ?? process.cwd());
    return new Promise((resolveResult, reject) => {
      const id = randomUUID();
      const abort = () => { void this.reset("Python execution cancelled."); };
      const timer = this.clock.setTimeout(() => { void this.reset(`Python execution timed out after ${timeout}s.`); }, timeout * 1000);
      this.pending = {
        id, resolve: resolveResult, reject, stdout: new OutputCapture(id), stderr: new OutputCapture(id),
        cleanup: () => {
          this.clock.clearTimeout(timer);
          signal?.removeEventListener("abort", abort);
        },
      };
      signal?.addEventListener("abort", abort, { once: true });
      this.child.stdin.write(JSON.stringify({ id, command }) + "\n");
    });
  }

  /**
   * Kill the uv process group, reject any pending request and forget globals.
   * Idempotently await process exit; no Python shutdown code is executed.
   */
  async reset(reason = "Manual reset.") {
    if (this.stopping) return this.stopping;
    const child = this.child;
    const pending = this.pending;
    const exited = this.exited;
    this.child = undefined;
    this.pending = undefined;
    this.variables = [];
    this.history = [];
    this.interpreter = undefined;
    this.workerPid = undefined;
    this.cwd = undefined;
    this.sequence = 0;
    this.frame = Buffer.alloc(0);
    this.reason = `${reason} Python memory cleared; code was not replayed. Files and external effects are not undone.`;
    this.generation += 1;
    pending?.cleanup();
    const stopping = (async () => {
      try {
        if (child?.pid) {
          try { process.kill(-child.pid, "SIGKILL"); }
          catch (error) { if (error.code !== "ESRCH") throw error; }
        }
        if (child && child.exitCode === null && child.signalCode === null && child.pid && exited) await exited;
      } finally {
        for (const stream of child?.stdio ?? []) stream?.destroy();
        pending?.reject(new Error(this.reason));
      }
    })();
    this.stopping = stopping;
    try { await stopping; }
    finally {
      if (this.stopping === stopping) this.stopping = undefined;
      if (this.exited === exited) this.exited = undefined;
    }
  }
}
