import * as fs from "node:fs";
import * as path from "node:path";
import {
  isToolCallEventType,
  createBashToolDefinition,
  getAgentDir,
  getShellConfig,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import {
  renderGoalReminder,
  removeGoalReminderMessages,
  resolveFallbackModelTurns,
  GOAL_REMINDER_CUSTOM_TYPE,
} from "./goal-reminder.mjs";
import { validateGoalBinding } from "./goal-state.mjs";
import {
  CHILD_EXCLUDED_ORCHESTRATION_TOOL_NAMES,
} from "./startup-contract.mjs";
import { assertAdmission } from "./control.mjs";
import { captureExaMcpAdmission, EXA_MCP_TOOL_NAMES, roleCanUseExaMcp } from "./exa-mcp.mjs";
import { managedBashOperations } from "./execution.mjs";
import { checkPlanGrantNativeWrite, readPlanGrantContext } from "./plan-execution.mjs";
import type { AgentName, WorkspaceMode } from "./types";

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
  "uniq",
  "cut",
  "realpath",
  "readlink",
]);

const READ_ONLY_GIT_COMMANDS = new Set([
  "status",
  "diff",
  "log",
  "show",
  "rev-parse",
  "ls-files",
  "grep",
  "cat-file",
  "name-rev",
  "describe",
]);

const MUTATING_GIT_PATTERN =
  /\bgit\s+(?:(?:-C|--git-dir|--work-tree)\s+\S+\s+)*(?:add|am|apply|bisect|branch|checkout|cherry-pick|clean|clone|commit|config|fetch|init|merge|mv|pull|push|rebase|remote|reset|restore|revert|rm|stash|switch|tag|worktree)\b/i;
const SYSTEM_INSTALL_PATTERN =
  /\b(?:sudo|doas|rpm-ostree|dnf|yum|apt(?:-get)?|pacman|zypper|apk|brew)\b/i;
const GLOBAL_INSTALL_PATTERN =
  /\b(?:npm|pnpm|yarn)\s+(?:install|add)\b[^\n]*(?:\s-g\b|--global\b)|\bpipx?\s+install\b[^\n]*--user\b|\bcargo\s+install\b|\bgo\s+install\b/i;
const CHILD_EXCLUDED_ORCHESTRATION_TOOLS = new Set(
  CHILD_EXCLUDED_ORCHESTRATION_TOOL_NAMES,
);

interface FrozenGoalContext {
  version: 1;
  jobId: string;
  role: AgentName;
  workspace: WorkspaceMode;
  sourceRoot: string;
  writableRoot: string;
  assignment: string;
  binding: unknown;
}

function loadFrozenGoalContext(
  contextPath: string | undefined,
  runtimeRoot: string | undefined,
  role: AgentName,
  workspace: WorkspaceMode,
): FrozenGoalContext | undefined {
  if (!contextPath || !runtimeRoot) return undefined;
  try {
    const root = fs.realpathSync(runtimeRoot);
    const candidate = fs.realpathSync(contextPath);
    if (!pathInside(root, candidate)) return undefined;
    const value = JSON.parse(fs.readFileSync(candidate, "utf8")) as FrozenGoalContext;
    if (
      value?.version !== 1 ||
      value.jobId !== process.env.PI_MULTI_AGENT_JOB_ID ||
      value.role !== role ||
      value.workspace !== workspace ||
      typeof value.assignment !== "string" ||
      typeof value.jobId !== "string" ||
      !value.jobId ||
      typeof value.sourceRoot !== "string" ||
      typeof value.writableRoot !== "string"
    ) {
      return undefined;
    }
    return { ...value, binding: validateGoalBinding(value.binding) };
  } catch {
    // A malformed or legacy runtime context must not weaken existing job guards.
    return undefined;
  }
}

function stripQuotes(value: string): string {
  if (
    value.length >= 2 &&
    ((value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'")))
  ) {
    return value.slice(1, -1);
  }
  return value;
}

function shellWords(segment: string): string[] {
  return (
    segment.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g)?.map(stripQuotes) ?? []
  );
}

function findGitSubcommand(words: string[]): string | undefined {
  let index = 1;
  while (index < words.length) {
    const word = words[index];
    if (word === "-C" || word === "--git-dir" || word === "--work-tree") {
      index += 2;
      continue;
    }
    if (word.startsWith("-")) {
      index += 1;
      continue;
    }
    return word;
  }
  return undefined;
}

export function checkReadOnlyBash(command: string): string | null {
  if (!command.trim()) return "Empty Bash command";
  if (/\n|\r|>|<|`|\$\(|\$\{|(?<!&)&(?!&)|\(|\)/.test(command)) {
    return "Read-only Bash does not allow redirects, substitutions, background jobs, or grouping";
  }

  const segments = command.split(/\|\||&&|\||;/).map((item) => item.trim());
  if (segments.some((item) => item.length === 0)) {
    return "Invalid or empty shell command segment";
  }

  for (const segment of segments) {
    const words = shellWords(segment);
    const executable = path.basename(words[0] ?? "");
    if (!READ_ONLY_COMMANDS.has(executable)) {
      return `Command is not in the read-only allowlist: ${executable || "unknown"}`;
    }
    if (executable === "git") {
      const subcommand = findGitSubcommand(words);
      if (!subcommand || !READ_ONLY_GIT_COMMANDS.has(subcommand)) {
        return `Git subcommand is not read-only: ${subcommand ?? "unknown"}`;
      }
    }
    if (
      executable === "find" &&
      words.some((word) =>
        ["-delete", "-exec", "-execdir", "-ok"].includes(word),
      )
    ) {
      return "Mutating find actions are not allowed";
    }
    if (
      executable === "rg" &&
      words.some((word) => word === "--pre" || word.startsWith("--pre="))
    ) {
      return "rg --pre is not allowed";
    }
  }
  return null;
}

function pathInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (!relative.startsWith("..") && !path.isAbsolute(relative))
  );
}

async function canonicalTarget(
  cwd: string,
  inputPath: string,
): Promise<string> {
  const raw = inputPath.startsWith("@") ? inputPath.slice(1) : inputPath;
  const absolute = path.resolve(cwd, raw);
  let existing = absolute;
  const missing: string[] = [];

  while (!fs.existsSync(existing)) {
    const parent = path.dirname(existing);
    if (parent === existing) break;
    missing.unshift(path.basename(existing));
    existing = parent;
  }

  const canonicalBase = await fs.promises.realpath(existing);
  return path.join(canonicalBase, ...missing);
}

async function validateWritePath(
  cwd: string,
  writableRoot: string,
  inputPath: string,
  protectedPaths: string[] = [],
): Promise<string | null> {
  const root = await fs.promises.realpath(writableRoot);
  const target = await canonicalTarget(cwd, inputPath);
  for (const protectedPath of protectedPaths) {
    try {
      if (target === (await fs.promises.realpath(protectedPath))) {
        return "The frozen goal context file is immutable";
      }
    } catch {
      // A missing protected path is not a writable target to protect.
    }
  }
  if (!pathInside(root, target)) {
    return `Write target is outside the assigned workspace: ${inputPath}`;
  }
  const relative = path.relative(root, target);
  if (relative.split(path.sep).includes(".git")) {
    return "Writing Git metadata is not allowed";
  }
  return null;
}

async function validateBashWritePath(
  cwd: string,
  roots: string[],
  inputPath: string,
  protectedPaths: string[] = [],
  protectAncestors = false,
): Promise<string | null> {
  const target = await canonicalTarget(cwd, inputPath);
  for (const protectedPath of protectedPaths) {
    try {
      const protectedTarget = await fs.promises.realpath(protectedPath);
      if (
        target === protectedTarget ||
        (protectAncestors && pathInside(target, protectedTarget))
      ) {
        return "The frozen goal context file is immutable";
      }
    } catch {
      // A missing protected path is not a writable target to protect.
    }
  }
  for (const [index, candidateRoot] of roots.entries()) {
    const root = await fs.promises.realpath(candidateRoot);
    if (!pathInside(root, target)) continue;
    if (
      index === 0 &&
      path.relative(root, target).split(path.sep).includes(".git")
    ) {
      return "Writing Git metadata is not allowed";
    }
    return null;
  }
  return `Bash write target is outside the assigned workspace: ${inputPath}`;
}

type MutationTarget = {
  path: string;
  protectAncestors?: boolean;
};

function extractRedirectTargets(command: string): MutationTarget[] {
  const targets: MutationTarget[] = [];
  const pattern = /(?:\d*>>?|&>)\s*("[^"]+"|'[^']+'|[^\s;&|]+)/g;
  for (const match of command.matchAll(pattern)) {
    targets.push({ path: stripQuotes(match[1]) });
  }
  return targets;
}

function extractMutationTargets(command: string): MutationTarget[] {
  const targets: MutationTarget[] = [];
  const segments = command.split(/\|\||&&|\||;/);
  for (const segment of segments) {
    const words = shellWords(segment.trim());
    if (words.length === 0) continue;
    const executable = path.basename(words[0]);
    const operands = words.slice(1).filter((word) => !word.startsWith("-"));
    if (["rm", "rmdir"].includes(executable)) {
      const recursive = words.some(
        (word) =>
          word === "--recursive" ||
          word === "-r" ||
          word === "-R" ||
          /^-[A-Za-z]*[rR][A-Za-z]*$/.test(word),
      );
      targets.push(
        ...operands.map((candidate) => ({
          path: candidate,
          protectAncestors: executable === "rmdir" || recursive,
        })),
      );
    } else if (
      ["mkdir", "touch", "truncate", "chmod", "chown", "tee"].includes(executable)
    ) {
      targets.push(...operands.map((candidate) => ({ path: candidate })));
    } else if (executable === "mv") {
      targets.push(
        ...operands.map((candidate) => ({
          path: candidate,
          protectAncestors: true,
        })),
      );
    } else if (["cp", "ln", "install"].includes(executable) && operands.length > 0) {
      targets.push({ path: operands[operands.length - 1] });
    }
  }
  return targets;
}

export async function checkMutableBash(
  command: string,
  cwd: string,
  writableRoot: string,
  runtimeRoot?: string,
  protectedPaths: string[] = [],
): Promise<string | null> {
  if (MUTATING_GIT_PATTERN.test(command)) {
    return "Mutating Git commands are not allowed in delegated write jobs";
  }
  for (const segment of command.split(/\|\||&&|\||;/)) {
    const words = shellWords(segment.trim());
    if (path.basename(words[0] ?? "") !== "git") continue;
    const subcommand = findGitSubcommand(words);
    if (!subcommand || !READ_ONLY_GIT_COMMANDS.has(subcommand)) {
      return `Git subcommand is not allowed in delegated write jobs: ${subcommand ?? "unknown"}`;
    }
  }
  if (SYSTEM_INSTALL_PATTERN.test(command)) {
    return "System-level package installation is not allowed";
  }
  if (/\bdd\b/.test(command)) {
    return "Raw dd operations are not allowed in delegated write jobs";
  }
  if (
    /\beval\b|\b(?:bash|sh|zsh|fish)\b[^\n]*(?:\s-c\b|\s-lc\b)/.test(command)
  ) {
    return "Nested shell evaluation is not allowed in delegated write jobs";
  }
  if (GLOBAL_INSTALL_PATTERN.test(command)) {
    return "Global or user-level package installation is not allowed";
  }
  if (
    /\b(?:HOME|XDG_CONFIG_HOME|XDG_DATA_HOME|PI_CODING_AGENT_DIR)\s*=/.test(
      command,
    )
  ) {
    return "Overriding protected environment paths is not allowed";
  }
  if (/\bcd\s+(?:\.\.(?:\/|\b)|\/|~)/.test(command)) {
    return "Changing to a directory outside the experiment workspace is not allowed";
  }

  const targets = [
    ...extractRedirectTargets(command),
    ...extractMutationTargets(command),
  ];
  for (const { path: target, protectAncestors = false } of targets) {
    if (target === "/dev/null" || target.startsWith("/dev/fd/")) continue;
    if (/[$*?{}\[\]]/.test(target)) {
      return `Cannot safely validate dynamic write target: ${target}`;
    }
    const violation = await validateBashWritePath(
      cwd,
      [writableRoot, runtimeRoot].filter((root): root is string =>
        Boolean(root),
      ),
      target,
      protectedPaths,
      protectAncestors,
    );
    if (violation) return violation;
  }
  return null;
}

export default function childGuard(pi: ExtensionAPI) {
  const role = process.env.PI_MULTI_AGENT_ROLE as AgentName | undefined;
  const mode = process.env.PI_MULTI_AGENT_MODE as WorkspaceMode | undefined;
  const writableRoot = process.env.PI_MULTI_AGENT_WRITABLE_ROOT;
  const runtimeRoot = process.env.PI_MULTI_AGENT_RUNTIME_ROOT;
  if (!role || !mode) return;
  const controlDir = process.env.PI_MULTI_AGENT_CONTROL_DIR;
  if (controlDir) {
    if (role !== "scout") {
      // Action APIs (including settings) are unavailable while extensions load.
      const operations = managedBashOperations(controlDir, () => getShellConfig(pi.getSettings().shellPath));
      const definition = createBashToolDefinition(process.cwd(), { operations });
      pi.registerTool({
        ...definition,
        async execute(...args) {
          const settings = pi.getSettings();
          return createBashToolDefinition(process.cwd(), {
            operations,
            shellPath: settings.shellPath,
            commandPrefix: settings.shellCommandPrefix,
          }).execute(...args);
        },
      });
    }
    pi.on("input", () => {
      try { assertAdmission(controlDir, undefined, true); }
      catch { return { action: "handled" }; }
    });
  }

  const goalContextPath = process.env.PI_MULTI_AGENT_GOAL_CONTEXT_PATH;
  const goalContext = loadFrozenGoalContext(
    goalContextPath,
    runtimeRoot,
    role,
    mode,
  );
  const grantContextPath = process.env.PI_PLAN_GRANT_CONTEXT_PATH;
  const grantStoreDir = process.env.PI_PLAN_GRANT_STORE_DIR;
  const grantContext = readPlanGrantContext(grantContextPath, runtimeRoot, {
    jobId: process.env.PI_MULTI_AGENT_JOB_ID ?? "",
    role,
    mode,
    sourceRoot: process.env.PI_MULTI_AGENT_SOURCE_ROOT ?? "",
    writableRoot: writableRoot ?? "",
  });
  // A present grant environment always enforces plan scope: an unreadable or
  // mismatched frozen context blocks native writes instead of silently
  // degrading to role/root checks alone.
  const planGrantExpected = Boolean(grantContextPath || grantStoreDir);

  // Normal reminders are request-local; defensively discard any historical copies.
  if (process.env.PI_MULTI_AGENT_FOLLOWUP === "1") {
    pi.on("context", (event) => ({ messages: removeGoalReminderMessages(event.messages) }));
  }

  if (goalContext) {
    const fallbackTurns = resolveFallbackModelTurns();
    let completedTurnsSinceReminder = 0;
    let reminderReserved = false;
    const pendingReasons = new Set<string>(["initial frozen assignment"]);

    const scheduleReminder = (reason: string) => {
      pendingReasons.add(reason);
    };

    pi.on("session_start", () => {
      scheduleReminder("session recovery");
    });
    pi.on("session_compact", () => {
      scheduleReminder("compaction recovery");
    });
    pi.on("session_compact_failed", () => {
      scheduleReminder("compaction recovery");
    });
    pi.on("session_tree", () => {
      scheduleReminder("branch recovery");
    });
    pi.on("context", (event) => {
      const fallbackDue =
        pendingReasons.size === 0 &&
        fallbackTurns > 0 &&
        completedTurnsSinceReminder >= fallbackTurns;
      if (pendingReasons.size === 0 && !fallbackDue) return;
      reminderReserved = true;
      const reasons = fallbackDue
        ? ["periodic fallback"]
        : [...pendingReasons];
      const content = renderGoalReminder({
        childBinding: goalContext.binding,
        role,
        workspace: mode,
        contextPath: goalContextPath,
        reasons,
        fallback: fallbackDue,
      });
      if (!content) {
        const stripped = removeGoalReminderMessages(event.messages);
        return stripped.length === event.messages.length
          ? undefined
          : { messages: stripped };
      }
      return {
        messages: [
          ...removeGoalReminderMessages(event.messages),
          {
            role: "custom",
            customType: GOAL_REMINDER_CUSTOM_TYPE,
            content,
            display: false,
            timestamp: Date.now(),
          },
        ],
      };
    });
    pi.on("turn_end", (event) => {
      if (event.message.role !== "assistant") return;
      const completedModelTurn =
        event.message.stopReason !== "error" &&
        event.message.stopReason !== "aborted";
      if (!completedModelTurn) {
        reminderReserved = false;
        return;
      }
      if (reminderReserved) {
        pendingReasons.clear();
        completedTurnsSinceReminder = 0;
        reminderReserved = false;
      } else {
        completedTurnsSinceReminder += 1;
      }
    });
  }

  const writable =
    (role === "feasibility" && mode !== "research") ||
    (role === "implementer" && mode === "project");
  const readOnly = !writable;
  let admitExaMcp: ReturnType<typeof captureExaMcpAdmission> | undefined;
  if (roleCanUseExaMcp(role)) {
    pi.on("session_start", (_event, ctx) => {
      admitExaMcp = captureExaMcpAdmission(pi, getAgentDir(), ctx);
    });
    pi.on("session_shutdown", () => { admitExaMcp = undefined; });
  }

  pi.on("tool_call", async (event, ctx) => {
    if (controlDir) {
      try { assertAdmission(controlDir, ctx.signal, true); }
      catch { return { block: true, reason: "Job stop gate is closed" }; }
    }
    const toolName = (event as { toolName?: unknown }).toolName;
    if (typeof toolName === "string" && CHILD_EXCLUDED_ORCHESTRATION_TOOLS.has(toolName)) {
      return {
        block: true,
        reason: `${role} cannot manage subagents or branch goals`,
      };
    }
    if (typeof toolName === "string" && EXA_MCP_TOOL_NAMES.includes(toolName)) {
      if (!admitExaMcp?.(toolName, ctx)) {
        return { block: true, reason: "This job requires the approved Exa MCP connection and role." };
      }
      return;
    }
    const writePath = isToolCallEventType("write", event)
      ? event.input.path
      : isToolCallEventType("edit", event)
        ? event.input.path
        : undefined;
    if (writePath !== undefined) {
      if (readOnly || !writableRoot) {
        return { block: true, reason: `${role} is read-only in ${mode} mode` };
      }
      const reason = await validateWritePath(
        ctx.cwd,
        writableRoot,
        writePath,
        goalContext && goalContextPath ? [goalContextPath] : [],
      );
      if (reason) return { block: true, reason };
      if (planGrantExpected) {
        if (!grantContext) {
          return { block: true, reason: "Plan authorization context is unavailable" };
        }
        const target = await canonicalTarget(ctx.cwd, writePath);
        const deny = await checkPlanGrantNativeWrite({
          context: grantContext,
          target,
          tool: isToolCallEventType("edit", event) ? "edit" : "write",
        });
        if (deny) return { block: true, reason: deny };
      }
      return;
    }

    if (isToolCallEventType("bash", event)) {
      const reason = readOnly
        ? checkReadOnlyBash(event.input.command)
        : await checkMutableBash(
            event.input.command,
            ctx.cwd,
            writableRoot!,
            runtimeRoot,
            goalContext && goalContextPath ? [goalContextPath] : [],
          );
      if (reason) return { block: true, reason };
    }
  });
}
