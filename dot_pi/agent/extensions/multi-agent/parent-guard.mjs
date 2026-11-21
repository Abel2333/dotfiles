import * as fs from "node:fs";
import * as path from "node:path";
import { EXA_MCP_TOOL_NAMES } from "./exa-mcp.mjs";
import {
  CHILD_EXCLUDED_ORCHESTRATION_TOOL_NAMES,
  LEGACY_START_TOOL_NAME,
  isStartupToolName,
  startupToolVariant,
} from "./startup-contract.mjs";

const LIFECYCLE_TOOL_NAME = LEGACY_START_TOOL_NAME;

// These tools mutate runtime or goal records through their own validators, not
// through arbitrary file or shell effects. They stay reachable in strict mode;
// startup still asks the trusted task UI before any write-capable dispatch.
const ORCHESTRATION_TOOL_NAMES = new Set([
  ...CHILD_EXCLUDED_ORCHESTRATION_TOOL_NAMES,
  "subagent_metrics",
  "agent_task_authorize",
  "agent_plan_authorize",
]);

// Search tools remain read-only. Memory writes have a separate native-tool
// route below, so permitting them does not grant arbitrary file or execution effects.
const READ_ONLY_TOOL_NAMES = new Set(["memory_search", "memory_inventory"]);

// The memory extension validates content and owns its durable store, independent
// of project workspace writers. Independent security handlers still run.
const MEMORY_WRITE_TOOL_NAMES = new Set(["memory_save", "memory_reconcile"]);

/** Successful exploration results before a single advisory in one user turn. */
export const EXPLORATION_BUDGET_LIMIT = 4;

const EXPLORATION_TOOL_NAMES = new Set(["read", "grep", "find", "ls"]);
const TERMINAL_JOB_STATES = new Set([
  "completed",
  "failed",
  "aborted",
  "orphaned",
]);
const SUPPORTED_ROLES = new Set([
  "scout",
  "feasibility",
  "reviewer",
  "implementer",
]);
const JOB_REFERENCE_ACTIONS = new Set([
  "start",
  "status",
  "wait",
  "wait_many",
  "result",
  "abort",
  "authorize",
]);
const READ_ONLY_COMMANDS = new Set([
  "pwd",
  "ls",
  "find",
  "fd",
  "rg",
  "grep",
  "git",
  "stat",
  "file",
  "wc",
  "head",
  "tail",
  "sort",
  "cut",
  "realpath",
  "readlink",
]);
const FIND_EXEC_FLAGS = new Set([
  "-delete",
  "-exec",
  "-execdir",
  "-ok",
  "-okdir",
  "-fprint",
  "-fprint0",
  "-fprintf",
  "-fls",
]);
const FD_EXEC_FLAGS = new Set(["-x", "--exec", "-X", "--exec-batch"]);
const MAX_FINAL_VERIFICATION_PATHS = 8;

function asObject(value) {
  return value && typeof value === "object" ? value : undefined;
}

function asNonEmptyString(value) {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function stripQuotes(value) {
  if (
    value.length >= 2 &&
    ((value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'")))
  ) {
    return value.slice(1, -1);
  }
  return value;
}

function shellWords(segment) {
  return (
    segment.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g)?.map(stripQuotes) ?? []
  );
}

function beforeOptionTerminator(words) {
  const end = words.indexOf("--");
  return end < 0 ? words : words.slice(0, end);
}

function matchesLongOption(word, flag) {
  const option = word.split("=")[0];
  return option.startsWith("--") && option.length > 2 && flag.startsWith(option);
}

function hasFindExecFlag(words) {
  return words.some((word) => FIND_EXEC_FLAGS.has(word));
}

function hasFdExecFlag(words) {
  return words.some(
    (word) =>
      FD_EXEC_FLAGS.has(word) ||
      word.startsWith("--exec=") ||
      word.startsWith("--exec-batch=") ||
      (word.startsWith("-x") && word.length > 2) ||
      (word.startsWith("-X") && word.length > 2),
  );
}

function detailAction(input) {
  const value = asObject(input);
  return typeof value?.action === "string" ? value.action : undefined;
}

function singleStartRoles(value) {
  const agent = asNonEmptyString(value?.agent);
  const task = asNonEmptyString(value?.task);
  return agent && task && SUPPORTED_ROLES.has(agent) ? [agent] : [];
}

function manyStartRoles(value) {
  if (!Array.isArray(value?.tasks) || value.tasks.length < 1 || value.tasks.length > 2) {
    return [];
  }
  const roles = value.tasks.map((candidate) => singleStartRoles(asObject(candidate)));
  if (roles.some((item) => item.length !== 1)) return [];
  return [...new Set(roles.flat())];
}

function startRoles(toolName, input) {
  const value = asObject(input);
  if (!value) return [];
  if (toolName === LIFECYCLE_TOOL_NAME) {
    if (detailAction(value) !== "start") return [];
    return Array.isArray(value.tasks)
      ? manyStartRoles(value)
      : singleStartRoles(value);
  }
  const variant = startupToolVariant(toolName);
  if (!variant) return [];
  if (variant.resume || variant.followup) return ["unknown"];
  return variant.many ? manyStartRoles(value) : singleStartRoles(value);
}

function isSuccessfulStartupResult(message, action) {
  if (message?.isError === true || !asNonEmptyString(message?.toolCallId)) {
    return false;
  }
  if (action !== "start") return false;
  return (
    message.toolName === LIFECYCLE_TOOL_NAME ||
    isStartupToolName(message.toolName)
  );
}

function isLifecycleJobResult(message, action) {
  return (
    message?.toolName === LIFECYCLE_TOOL_NAME &&
    JOB_REFERENCE_ACTIONS.has(action)
  );
}

function toolResultIds(entries) {
  const ids = new Set();
  for (const entry of entries) {
    const message = asObject(entry)?.message;
    if (asObject(entry)?.type !== "message" || message?.role !== "toolResult") {
      continue;
    }
    const id = asNonEmptyString(message.toolCallId);
    if (id) ids.add(id);
  }
  return ids;
}

function pendingStartCalls(entries) {
  const completed = toolResultIds(entries);
  const pending = [];
  for (const entry of entries) {
    const message = asObject(entry)?.message;
    if (asObject(entry)?.type !== "message" || message?.role !== "assistant") {
      continue;
    }
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content) {
      const call = asObject(block);
      if (call?.type !== "toolCall") continue;
      const id = asNonEmptyString(call.id);
      const roles = startRoles(call.name, call.arguments);
      const isStart = isStartupToolName(call.name) ||
        (call.name === LIFECYCLE_TOOL_NAME && detailAction(call.arguments) === "start");
      if (!id || !isStart || completed.has(id)) continue;
      pending.push({ id, roles: roles.length ? roles : ["unknown"] });
    }
  }
  return pending;
}

function snapshotJob(snapshot) {
  const job = asObject(asObject(snapshot)?.job);
  const id = asNonEmptyString(job?.id);
  const agent = asNonEmptyString(job?.agent);
  const state = asNonEmptyString(job?.state);
  if (!id || !agent || !state || !SUPPORTED_ROLES.has(agent)) return undefined;
  return {
    id, agent, state,
    mode: job.mode,
    cwd: job.cwd,
    executionActive: (snapshot.job?.interruptCapability && snapshot.execution?.state !== "stopped") || snapshot.processAlive === true || snapshot.childAlive === true ||
      [snapshot.supervisorIdentity, snapshot.childIdentity].some(
        (identity) => identity === "owned" || identity === "unverified",
      ),
  };
}

function jobSnapshots(details) {
  const value = asObject(details);
  if (!value || !JOB_REFERENCE_ACTIONS.has(value.action)) return [];
  if (!Array.isArray(value.jobs)) return [];
  return value.jobs.map(snapshotJob).filter(Boolean);
}

function deriveDelegationState(jobs, pendingStarts, startedJobIds) {
  const activeJobs = jobs.filter(
    (job) => !TERMINAL_JOB_STATES.has(job.state) || job.executionActive,
  );
  return { jobs, startedJobIds, activeJobs, pendingStarts };
}

/**
 * Return the active branch suffix belonging to the current user turn.
 *
 * Test and legacy branches without a user message are treated as one turn so a
 * missing historical entry cannot silently weaken the parent write boundary.
 */
export function currentUserTurnEntries(entries) {
  const branch = Array.isArray(entries) ? entries : [];
  let start = -1;
  for (let index = branch.length - 1; index >= 0; index -= 1) {
    const entry = asObject(branch[index]);
    if (entry?.type === "message" && entry.message?.role === "user") {
      start = index;
      break;
    }
  }
  return start < 0 ? branch : branch.slice(start);
}

/**
 * Collect current-branch jobs and unresolved starts without consulting global job state.
 *
 * Only jobs created by a retained start result establish branch ownership. This
 * prevents a status lookup for an unrelated session from changing a parent's tool
 * permissions. Terminal history does not retain workflow locks; live or
 * unverified execution ownership still protects a workspace during cleanup.
 */
export function collectBranchDelegation(entries) {
  const branch = Array.isArray(entries) ? entries : [];
  const branchJobIds = new Set();
  const startedJobIds = new Set();
  const observedSnapshots = [];

  for (const entry of branch) {
    const message = asObject(asObject(entry)?.message);
    if (
      asObject(entry)?.type !== "message" ||
      message?.role !== "toolResult"
    ) {
      continue;
    }
    const action = detailAction(message.details);
    const startupResult = isSuccessfulStartupResult(message, action);
    if (!startupResult && !isLifecycleJobResult(message, action)) {
      continue;
    }
    const snapshots = jobSnapshots(message.details);
    observedSnapshots.push(snapshots);
    if (!startupResult) continue;
    for (const job of snapshots) {
      branchJobIds.add(job.id);
      startedJobIds.add(job.id);
    }
  }

  const jobs = new Map();
  for (const snapshots of observedSnapshots) {
    for (const job of snapshots) {
      if (branchJobIds.has(job.id)) jobs.set(job.id, job);
    }
  }

  const pendingStarts = pendingStartCalls(branch);
  return deriveDelegationState(
    [...jobs.values()],
    pendingStarts,
    startedJobIds,
  );
}

/**
 * Refresh branch-owned job snapshots against retained job state.
 *
 * A resolver returning undefined marks the reference as cleaned or unknown and
 * drops it, so a historical running snapshot cannot lock the parent forever. A
 * resolver error keeps the last known snapshot, so an unrelated lookup failure
 * cannot clear a genuinely active job. Pending starts always survive refresh and
 * keep blocking same-batch siblings.
 */
export async function refreshBranchDelegation(state, options = {}) {
  const { resolveJob } = options;
  if (typeof resolveJob !== "function" || state.jobs.length === 0) return state;
  const jobs = [];
  for (const historical of state.jobs) {
    let live;
    try {
      live = await resolveJob(historical.id);
    } catch {
      jobs.push(historical);
      continue;
    }
    if (live === undefined || live === null) continue;
    jobs.push(snapshotJob(live) ?? historical);
  }
  return deriveDelegationState(jobs, state.pendingStarts, state.startedJobIds);
}

/** Return true when this extension instance runs inside a delegated child process. */
export function isChildMultiAgentProcess(env = process.env) {
  return Boolean(asNonEmptyString(env?.PI_MULTI_AGENT_ROLE));
}

function pathInside(root, candidate) {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (!relative.startsWith("..") && !path.isAbsolute(relative))
  );
}

function hasPlansDirectory(root, target) {
  return path.relative(root, target).split(path.sep).includes("plans");
}

function hasSymlinkPathSegment(root, target) {
  const relative = path.relative(root, target);
  let current = root;
  for (const segment of relative.split(path.sep)) {
    if (!segment) continue;
    current = path.join(current, segment);
    try {
      if (fs.lstatSync(current).isSymbolicLink()) return true;
    } catch (error) {
      if (error && typeof error === "object" && error.code === "ENOENT") {
        return false;
      }
      return true;
    }
  }
  return false;
}

/**
 * Report whether a read or write target is parent-owned workflow metadata.
 *
 * Only Markdown files below a plans directory are metadata. Existing symlinks
 * are rejected so a lexical in-worktree path cannot redirect a parent write.
 */
export function isParentWorkflowMetadataPath(cwd, inputPath) {
  if (typeof cwd !== "string" || !cwd || typeof inputPath !== "string") {
    return false;
  }
  const root = path.resolve(cwd);
  const raw = inputPath.startsWith("@") ? inputPath.slice(1) : inputPath;
  const target = path.resolve(root, raw);
  if (
    path.extname(target) !== ".md" ||
    !pathInside(root, target) ||
    !hasPlansDirectory(root, target)
  ) {
    return false;
  }

  // Synthetic callers may use a non-existent cwd, but a real workspace must
  // prove that no existing component redirects outside its canonical root.
  if (!fs.existsSync(root)) return true;
  if (hasSymlinkPathSegment(root, target)) return false;
  try {
    return pathInside(fs.realpathSync(root), fs.realpathSync(target));
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ENOENT") {
      let existing = target;
      while (!fs.existsSync(existing)) {
        const parent = path.dirname(existing);
        if (parent === existing) return false;
        existing = parent;
      }
      try {
        return pathInside(fs.realpathSync(root), fs.realpathSync(existing));
      } catch {
        return false;
      }
    }
    return false;
  }
}

/** Return true for shell commands that are constrained to inspection only. */
export function isReadOnlyBash(command) {
  if (typeof command !== "string" || !command.trim()) return false;
  if (/[\n\r><`$\\#]|(?<!&)&(?!&)|\(|\)/.test(command)) {
    return false;
  }

  const segments = command.split(/\|\||&&|\||;/).map((item) => item.trim());
  if (segments.some((item) => item.length === 0)) return false;

  for (const segment of segments) {
    const words = shellWords(segment);
    const executable = words[0] ?? "";
    if (!READ_ONLY_COMMANDS.has(executable)) return false;
    // The bounded parser does not interpret shell quote concatenation.
    if (words.some((word) => /["']/.test(word))) return false;
    if (executable === "git") return false;
    if (executable === "file" && words.slice(1).some((word) =>
      /^-[^-]*C/.test(word) || matchesLongOption(word, "--compile"))) return false;
    if (executable === "find" && hasFindExecFlag(words)) return false;
    if (executable === "fd" && hasFdExecFlag(words)) return false;
    if (
      executable === "rg" &&
      words.some((word) => word === "--pre" || word.startsWith("--pre="))
    ) {
      return false;
    }
    if (
      executable === "sort" &&
      beforeOptionTerminator(words.slice(1)).some(
        (word) =>
          /^-[^-]*o/.test(word) ||
          ["--output", "--compress-program"].some((flag) => matchesLongOption(word, flag)),
      )
    ) {
      return false;
    }
  }
  return true;
}

function isBoundedWorkspacePath(value) {
  return (
    typeof value === "string" &&
    Boolean(value) &&
    !value.startsWith("-") &&
    !value.startsWith("~") &&
    !path.isAbsolute(value) &&
    !path.win32.isAbsolute(value) &&
    !value.split(/[\\/]+/u).includes("..") &&
    !/[?*\[\]{}]/u.test(value)
  );
}

function hasBoundedWorkspacePaths(paths, minimum, maximum) {
  return (
    paths.length >= minimum &&
    paths.length <= maximum &&
    paths.every(isBoundedWorkspacePath)
  );
}

function isNodeCheckInvocation(args) {
  return args.length === 2 && args[0] === "--check" && isBoundedWorkspacePath(args[1]);
}

function isFinalVerificationInvocation(words) {
  if (words.length === 0) return false;
  const executable = words[0];
  const args = words.slice(1);
  if (executable === "sha256sum") {
    return hasBoundedWorkspacePaths(args, 1, MAX_FINAL_VERIFICATION_PATHS);
  }
  if (executable === "cmp") {
    const files = args[0] === "-s" ? args.slice(1) : args;
    return hasBoundedWorkspacePaths(files, 2, 2);
  }
  if (executable === "node" || executable === "bun") {
    return isNodeCheckInvocation(args);
  }
  return false;
}

/**
 * Return true for a bounded integrity or syntax check that cannot execute code.
 *
 * These commands intentionally have no `cd`, pipeline, redirection, shell
 * substitution, option forwarding, or unbounded path expansion support.
 */
export function isFinalVerificationBash(command) {
  if (typeof command !== "string" || !command.trim()) return false;
  if (/[\n\r`<>()$\\|;&]/.test(command)) return false;
  return isFinalVerificationInvocation(shellWords(command.trim()));
}

function activeJobLabels(state) {
  return [
    ...state.activeJobs.map((job) => `${job.id} (${job.agent}:${job.state})`),
    ...state.pendingStarts.map(
      (start) => `pending start ${start.id} (${start.roles.join(",")})`,
    ),
  ];
}

function activeJobBlockReason(state) {
  return [
    `Parent writes and code execution are blocked by workspace conflicts: ${activeJobLabels(state).join(", ")}.`,
    "Conflicts include an active shared workspace writer or reviewer, active feasibility work whose workspace isolation overlaps or is unproven, and pending non-scout or unknown starts.",
    "Inspection and safe plans/ metadata remain available. For pending starts, await the start result to obtain a job ID. For known jobs, use subagent action=wait or wait_many to observe completion, or authorize for pending approvals.",
  ].join(" ");
}

function conflictsWithParent(job, cwd) {
  if (job.agent === "scout") return false;
  if (job.agent === "reviewer" || job.agent === "implementer") return true;
  if (job.mode === "research") return false;
  // Isolated feasibility work is independent only when its writable root is
  // known and disjoint. Missing metadata must not grant concurrent writes.
  if (!["scratch", "worktree"].includes(job.mode) || !path.isAbsolute(job.cwd ?? "")) return true;
  try {
    const parentRoot = fs.realpathSync(cwd);
    const childRoot = fs.realpathSync(job.cwd);
    return pathInside(parentRoot, childRoot) || pathInside(childRoot, parentRoot);
  } catch {
    return true;
  }
}

function terminalResultMarker(entries, ownedJobIds) {
  const branch = Array.isArray(entries) ? entries : [];
  let marker;
  for (let index = 0; index < branch.length; index += 1) {
    const entry = branch[index];
    const message = asObject(asObject(entry)?.message);
    if (asObject(entry)?.type !== "message" || message?.role !== "toolResult") {
      continue;
    }
    const action = detailAction(message.details);
    const startupResult = isSuccessfulStartupResult(message, action);
    if (!startupResult && !isLifecycleJobResult(message, action)) continue;
    for (const job of jobSnapshots(message.details)) {
      if (startupResult) ownedJobIds.add(job.id);
      if (ownedJobIds.has(job.id) && TERMINAL_JOB_STATES.has(job.state)) {
        // Keep one advisory window per user turn, even after repeated result reads.
        marker ??= asNonEmptyString(asObject(entry)?.id) ?? `entry-${index}`;
      }
    }
  }
  return marker;
}

function explorationTargetsWorkflowMetadata(toolName, input, cwd) {
  if (!EXPLORATION_TOOL_NAMES.has(toolName)) return false;
  return isParentWorkflowMetadataPath(cwd, asObject(input)?.path);
}

/**
 * Evaluate parent calls against task consent and shared workspace conflicts.
 *
 * Options provide branch, cwd, mode, environment, an optional live job resolver,
 * and a trusted authorizeParent(event, cwd) callback. Missing or
 * non-true authorization denies project effects. The trusted authorizeExaMcp(name)
 * callback can admit the exact Exa search and fetch tools. Known orchestration
 * and native memory-write tools route to their own validators. Return a block
 * reason or undefined without mutating jobs or leases. Direct mode and children
 * bypass this guard and still go through independent security checks.
 */
export async function evaluateParentToolCall(event, options = {}) {
  const {
    branch = [], cwd = process.cwd(), mode = "strict", env = process.env, resolveJob, authorizeParent, authorizeExaMcp,
  } = options;
  if (mode === "direct" || isChildMultiAgentProcess(env)) return undefined;
  const toolName = event?.toolName;
  const input = asObject(event?.input);
  if (MEMORY_WRITE_TOOL_NAMES.has(toolName)) return undefined;
  if (ORCHESTRATION_TOOL_NAMES.has(toolName)) return undefined;
  if (READ_ONLY_TOOL_NAMES.has(toolName)) return undefined;
  if (EXA_MCP_TOOL_NAMES.includes(toolName)) {
    try {
      if (authorizeExaMcp?.(toolName) === true) return undefined;
    } catch {
      // Unavailable runtime provenance leaves the call subject to the default guard.
    }
  }
  if (EXPLORATION_TOOL_NAMES.has(toolName) && input &&
      (input.path === undefined || (typeof input.path === "string" && input.path.length > 0)) &&
      (toolName !== "read" || typeof input.path === "string") &&
      (toolName !== "grep" || typeof input.pattern === "string") &&
      (toolName !== "find" || typeof input.pattern === "string")) return undefined;
  if ((toolName === "edit" || toolName === "write") &&
      isParentWorkflowMetadataPath(cwd, input?.path)) return undefined;
  if (toolName === "bash" &&
      (isReadOnlyBash(input?.command) || isFinalVerificationBash(input?.command))) return undefined;

  const state = await refreshBranchDelegation(collectBranchDelegation(branch), { resolveJob });
  const conflicts = {
    ...state,
    activeJobs: state.activeJobs.filter((job) => conflictsWithParent(job, cwd)),
    pendingStarts: state.pendingStarts.filter((start) =>
      start.roles.some((role) => role !== "scout")),
  };
  if (conflicts.activeJobs.length || conflicts.pendingStarts.length) {
    return { block: true, reason: activeJobBlockReason(conflicts), state: conflicts };
  }
  if (["bash", "python", "powershell"].includes(toolName)) return undefined;
  try {
    if (["edit", "write"].includes(toolName) && typeof authorizeParent === "function" && await authorizeParent(event, cwd) === true) return undefined;
  } catch {
    // Authorization errors cannot grant effects.
  }
  return { block: true, reason: "Parent effect requires explicit task authorization." };
}

/**
 * Count successful post-result inspection and return at most one advisory per turn.
 *
 * Accept a tool_result event and branch/cwd/mode/env options plus a caller-owned
 * explorationBudget. Mutate only that bounded counter; errors (including denied
 * calls), metadata and static final checks consume nothing. Return advisory text
 * or undefined, without scheduling messages, turns, or log events.
 */
export function parentExplorationAdvisory(event, options = {}) {
  const { branch = [], cwd = process.cwd(), mode = "strict", env = process.env,
    explorationBudget } = options;
  if (!explorationBudget || event?.isError || mode === "direct" || isChildMultiAgentProcess(env)) return undefined;
  const toolName = event?.toolName;
  const input = asObject(event?.input);
  const exploration = EXPLORATION_TOOL_NAMES.has(toolName) ||
    (toolName === "bash" && !isFinalVerificationBash(input?.command) && isReadOnlyBash(input?.command));
  if (!exploration || explorationTargetsWorkflowMetadata(toolName, input, cwd)) return undefined;
  const marker = terminalResultMarker(
    currentUserTurnEntries(branch), collectBranchDelegation(branch).startedJobIds,
  );
  if (marker === undefined) return undefined;
  if (explorationBudget.marker !== marker) {
    explorationBudget.marker = marker;
    explorationBudget.used = 0;
  }
  if (explorationBudget.used > EXPLORATION_BUDGET_LIMIT) return undefined;
  explorationBudget.used += 1;
  if (explorationBudget.used <= EXPLORATION_BUDGET_LIMIT) return undefined;
  return "Delegation advisory: several direct inspection calls followed a delegated result. Reuse the returned evidence; consider a targeted scout if a broader gap remains. Direct inspection remains available.";
}
