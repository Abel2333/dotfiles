import type { readFollowupSource, readResumeSource } from "./jobs";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Message } from "@earendil-works/pi-ai";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { EXA_MCP_TOOL_NAMES, roleCanUseExaMcp } from "./exa-mcp.mjs";
import { truncateUtf8 } from "./limits.mjs";
import { validatePlanGrant, writePlanGrantContext } from "./plan-execution.mjs";
import {
  CHILD_EXCLUDED_ORCHESTRATION_TOOL_NAMES,
} from "./startup-contract.mjs";
import type {
  AgentConfig,
  DelegatedTask,
  LaunchConfig,
  PlanGrant,
  PreparedWorkspace,
} from "./types";

const OUTPUT_CAP = 128 * 1024;

export function getFinalOutput(messages: Message[]): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role !== "assistant") continue;
    const text = message.content
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .join("");
    if (text) return text;
  }
  return "";
}

export function truncateOutput(output: string): string {
  return truncateUtf8(output, OUTPUT_CAP, {
    tailBytes: 32 * 1024,
    reportOmitted: true,
  });
}

function getPiInvocation(args: string[]): { command: string; args: string[] } {
  const currentScript = process.argv[1];
  const isBunVirtualScript = currentScript?.startsWith("/$bunfs/root/");
  if (currentScript && !isBunVirtualScript && fs.existsSync(currentScript)) {
    return { command: process.execPath, args: [currentScript, ...args] };
  }

  const execName = path.basename(process.execPath).toLowerCase();
  if (!/^(node|bun)(\.exe)?$/.test(execName)) {
    return { command: process.execPath, args };
  }
  return { command: "pi", args };
}

function toolsFor(task: DelegatedTask): string[] {
  if (task.agent === "scout") {
    return ["read", "grep", "find", "ls", "subagent_metrics"];
  }
  if (task.agent === "reviewer") {
    return ["read", "grep", "find", "ls", "bash", "subagent_metrics"];
  }
  const searchTools = roleCanUseExaMcp(task.agent) ? EXA_MCP_TOOL_NAMES : [];
  if (task.workspace === "research") {
    return [
      "read",
      "grep",
      "find",
      "ls",
      "bash",
      ...searchTools,
      "subagent_metrics",
    ];
  }
  return [
    "read",
    "grep",
    "find",
    "ls",
    "bash",
    "edit",
    "write",
    ...searchTools,
    "subagent_metrics",
  ];
}

function dynamicInstructions(
  task: DelegatedTask,
  workspace: PreparedWorkspace,
  planGrant?: PlanGrant,
): string {
  const lines = [
    "",
    "# Delegated workspace",
    `Role: ${task.agent}`,
    `Mode: ${task.workspace}`,
    `Original source root: ${workspace.sourceRoot}`,
  ];

  if (workspace.writableRoot) {
    lines.push(`Writable root: ${workspace.writableRoot}`);
    lines.push("You may write only inside the writable root.");
  } else {
    lines.push("No writable root is assigned. Remain read-only.");
  }

  if (task.workspace === "project") {
    lines.push(
      "You are modifying the current Git working tree directly. Preserve all existing changes and do not mutate Git state.",
    );
  } else if (task.workspace === "worktree") {
    lines.push(
      workspace.borrowed
        ? "This is an existing registered experimental workspace. Preserve all current partial changes; do not checkout, reset, stash, commit or merge."
        : "This is a detached Git worktree based on HEAD. Changes are experimental and must not be committed or merged.",
    );
  } else if (task.workspace === "scratch") {
    lines.push(
      workspace.borrowed
        ? "Use the original source only as read-only reference. Preserve all current partial artifacts in the scratch root. Continue the existing experiment; do not clear or recreate its workspace."
        : "Use the original source only as read-only reference. Build the minimal independent experiment in the scratch root.",
    );
  }

  if (planGrant) {
    lines.push(
      `Plan grant ${planGrant.workId} revision ${planGrant.scopeRevision} is enforced for native write/edit inside the approved scope.`,
      `Approved project root: ${planGrant.projectRoot}`,
      `Approved write scope: ${planGrant.writeScopes.map((item) => `${item.type}:${item.path}`).join(", ")}`,
      "Native writes outside that scope and parent-only deployment targets are denied even if a shell command could reach them. Do not attempt to bypass the guard.",
    );
  }

  lines.push(
    "The path and command guards are workflow protections, not a security sandbox.",
    "Do not invoke another agent.",
  );
  return lines.join("\n");
}

async function makeRuntimeDirs(
  jobDir: string,
): Promise<Record<string, string>> {
  const runtimeRoot = path.join(jobDir, "runtime");
  const dirs = {
    runtimeRoot,
    home: path.join(runtimeRoot, "home"),
    cache: path.join(runtimeRoot, "cache"),
    config: path.join(runtimeRoot, "config"),
    data: path.join(runtimeRoot, "data"),
    tmp: path.join(runtimeRoot, "tmp"),
  };
  for (const dir of Object.values(dirs)) {
    await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
  }
  return dirs;
}

async function writeFrozenGoalContext(options: {
  dirs: Record<string, string>;
  jobId: string;
  task: DelegatedTask;
  workspace: PreparedWorkspace;
}): Promise<string | undefined> {
  const { dirs, jobId, task, workspace } = options;
  if (!task.goalBinding) return undefined;
  const contextPath = path.join(dirs.runtimeRoot, "goal-context.json");
  const context = {
    version: 1,
    jobId,
    role: task.agent,
    workspace: task.workspace,
    sourceRoot: workspace.sourceRoot,
    writableRoot: workspace.writableRoot ?? "",
    assignment: task.task,
    binding: task.goalBinding,
  };
  await fs.promises.writeFile(contextPath, `${JSON.stringify(context, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o400,
  });
  return contextPath;
}

export async function prepareAgentLaunch(options: {

  jobId: string;
  jobDir: string;
  sessionDir: string;
  config: AgentConfig;
  task: DelegatedTask;
  model: string;
  workspace: PreparedWorkspace;
  guardPath: string;
  planGrant?: PlanGrant;
  followup?: Awaited<ReturnType<typeof readFollowupSource>>;
  resume?: Awaited<ReturnType<typeof readResumeSource>>;
}): Promise<LaunchConfig> {
  const {
    jobId,
    jobDir,
    sessionDir,
    config,
    task,
    model,
    workspace,
    guardPath,
  } = options;
  const dirs = await makeRuntimeDirs(jobDir);
  await fs.promises.mkdir(sessionDir, { recursive: true, mode: 0o700 });

  const goalContextPath = await writeFrozenGoalContext({
    dirs,
    jobId,
    task,
    workspace,
  });
  const planGrant = options.planGrant ? validatePlanGrant(options.planGrant) : undefined;
  const planGrantContextPath = planGrant
    ? await writePlanGrantContext(dirs.runtimeRoot, {
        jobId,
        role: task.agent,
        mode: task.workspace,
        grant: planGrant,
      })
    : undefined;

  const followup = options.resume ?? options.followup;
  const snapshotPath = followup ? path.join(dirs.runtimeRoot, "source-session.jsonl") : undefined;
  if (followup) {
    await fs.promises.writeFile(snapshotPath!, followup.bytes, { flag: "wx", mode: 0o400 });
  }
  const currentAssignment = followup
    ? `\n# Current follow-up assignment\nAll inherited tasks, goal bindings, and acceptance records are historical context only. The assignment below and this run's runtime goal context are authoritative. External processes and Python kernel memory are not restored.\nTask: ${task.task}\n${task.goalBinding ? "Use only the current runtime goal binding." : "This run is unbound; no historical goal binding authorizes this task."}\n`
    : "";
  const continuationInstructions = followup
    ? `\n# Fresh continuation authority\nThis is a new execution ${options.resume ? "after confirmed interruption" : "after completed work"}. Historical tool calls are context only; never automatically replay them. Old per-execution tickets, reminders, reviewer verdicts and test results are historical and do not authorize new scope. ${planGrant ? "The current runtime-provided active scope grant authorizes this continuation within its approved scope and remains subject to its guards and independent security rules. " : "No scope grant is provided by this runtime; historical approvals do not grant authority. "}Inspect the current files and rerun relevant verification for this assignment within your role's permissions. Reviewers remain static/read-only and identify checks for the parent or implementer to rerun. Scouts never execute tests. ${options.resume || task.agent !== "scout" ? "The workspace was checked using bounded current metadata, not a historical content snapshot. " : ""}Ignored/unobserved content and external editors are not controlled by participating-agent leases. Python kernels, processes and external state are not restored. Finalized aborted/error partial assistant text and thinking may be omitted by provider conversion.\n`
    : "";
  const promptPath = path.join(dirs.runtimeRoot, "prompt.md");
  const prompt = `${config.systemPrompt}\n${dynamicInstructions(task, workspace, planGrant)}\n${currentAssignment}${continuationInstructions}`;
  await fs.promises.writeFile(promptPath, prompt, {
    encoding: "utf8",
    mode: 0o600,
  });

  const rpc = true;
  const sessionName = `[subagent:${task.agent}] ${task.task.replace(/\s+/g, " ").slice(0, 80)}`;
  const piArgs = [
    "--mode",
    rpc ? "rpc" : "json",
    ...(rpc ? [] : ["-p"]),
    "--session-dir",
    sessionDir,
    "--session-id",
    jobId,
    ...(snapshotPath ? ["--fork", snapshotPath] : []),
    "--name",
    sessionName,
    ...(followup ? ["--provider", followup.provider] : []),
    "--model",
    followup?.modelId ?? model,
    ...(task.thinking ? ["--thinking", task.thinking] : []),
    // Pi connects configured servers even when the tool list hides their tools.
    ...(roleCanUseExaMcp(task.agent) ? [] : ["--no-mcp"]),
    "--tools",
    toolsFor(task).join(","),
    "--exclude-tools",
    CHILD_EXCLUDED_ORCHESTRATION_TOOL_NAMES.join(","),
    "--extension",
    guardPath,
    "--append-system-prompt",
    promptPath,
    ...(rpc ? [] : [`Task: ${task.task}`]),
  ];
  const invocation = getPiInvocation(piArgs);

  return {
    jobId,
    transport: rpc ? "rpc" : "json",
    ...(rpc ? { initialPrompt: `Task: ${task.task}` } : {}),
    ...(followup ? { expectedIdentity: { provider: followup.provider, modelId: followup.modelId, thinking: followup.thinking } } : {}),
    command: invocation.command,
    args: invocation.args,
    cwd: workspace.cwd,
    env: {
      HOME: dirs.home,
      XDG_CACHE_HOME: dirs.cache,
      XDG_CONFIG_HOME: dirs.config,
      XDG_DATA_HOME: dirs.data,
      TMPDIR: dirs.tmp,
      PI_CODING_AGENT_DIR: getAgentDir(),
      PI_MULTI_AGENT_ROLE: task.agent,
      PI_MULTI_AGENT_MODE: task.workspace,
      PI_MULTI_AGENT_SOURCE_ROOT: workspace.sourceRoot,
      PI_MULTI_AGENT_WRITABLE_ROOT: workspace.writableRoot ?? "",
      PI_MULTI_AGENT_RUNTIME_ROOT: dirs.runtimeRoot,
      PI_MULTI_AGENT_JOB_ID: jobId,
      PI_MULTI_AGENT_CONTROL_DIR: jobDir,
      PI_MULTI_AGENT_FOLLOWUP: followup ? "1" : "",
      PI_MULTI_AGENT_GOAL_CONTEXT_PATH: goalContextPath ?? "",
      PI_PLAN_GRANT_CONTEXT_PATH: planGrantContextPath ?? "",
      PI_PLAN_GRANT_STORE_DIR: planGrant?.storeDir ?? "",
      PI_SECURITY_APPROVAL_DIR:
        task.agent === "implementer" ? path.join(jobDir, "approvals") : "",
      PI_SECURITY_POLICY_HOME: os.homedir(),
      PI_SECURITY_LOG_DIR: path.join(jobDir, "security-logs"),
    },
  };
}
