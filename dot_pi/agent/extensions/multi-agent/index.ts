import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { StringEnum, getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import {
  type ExtensionAPI,
  type ExtensionContext,
  getAgentDir,
  getMarkdownTheme,
} from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Spacer, Text, truncateToWidth } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import type { ApprovalRequest } from "../security/approval";
import { confirmApproval } from "../security/approval-dialog";
import { writeLog } from "../security/logger";
import { findAgent } from "./agents";
import { captureExaMcpAdmission } from "./exa-mcp.mjs";
import {
  collectBranchDelegation,
  evaluateParentToolCall,
  parentExplorationAdvisory,
  refreshBranchDelegation,
} from "./parent-guard.mjs";
import { createPlanAuthorization, validateAuthorizationPath } from "./plan-authorization.mjs";
import { createTaskAuthorization } from "./task-authorization.mjs";
import { START_TOOL_NAMES } from "./startup-contract.mjs";
import { createBranchFence, removeRetiredGoalReminders } from "./branch-fence.mjs";
import {
  abortJob,
  interruptJob,
  acquireFeasibilityLease,
  acquireImplementerLeases,
  cleanupJob,
  createJobId,
  findActiveJobUsingWorkspace,
  findJobUsingWorkspace,
  getJobResult,
  getJobSnapshot,
  readFollowupSource,
  readResumeSource,
  acquireResumeWorktreeLease,
  readMessageSource,
  sendJobMessage,
  hasActiveFeasibilityJob,
  listJobSnapshots,
  inspectGrantJobs,
  stopGrantJobs,
  releaseUnstartedLease,
  releaseUnstartedLeases,
  resolveJobApproval,
  startJob,
  observeJobs,
} from "./jobs";
import { createLaunchHandoff } from "./launch-handoff";
import { assertResumeLaunchLeases } from "./resume";
import { procStartToken, acquireLease, releaseLease, readLeaseRecord, inspectLeaseOwner } from "./lease.mjs";
import { createPlanGrant } from "./plan-execution.mjs";
import { borrowResumeWorkspace } from "./resume-workspace";
import { truncateUtf8 } from "./limits.mjs";
import {
  ParentTaskCoordinator,
  ParentTaskView,
  formatParentTaskStatus,
  formatParentTaskWarning,
  isExecutionActive,
} from "./parent-task.mjs";
import {
  deliveredCompletedJobIds,
  WAIT_WAKE_CUSTOM_TYPE,
} from "./delivery-receipts.mjs";
import { WAIT_REGISTRATION_VERSION } from "./wait-observer.mjs";
import {
  formatAutomaticCompletedResult,
  formatCompactSnapshots,
  formatMessagingDetail,
  formatObservationResult,
  formatResultContent,
  formatStatsSummary,
} from "./presentation.mjs";
import { requiresSingleDispatch, resolveAgentWorkspace } from "./policy.mjs";
import {
  aggregateParentUsage,
  aggregateSubagentStats,
  collectSubagentHistory,
} from "./stats.mjs";
import {
  collectSubagentMetrics,
  formatSubagentMetrics,
  METRICS_DEFAULT_LIMIT,
  METRICS_MAX_LIMIT,
} from "./metrics.mjs";
import { assertImplementerTaskSafe } from "./task-policy.mjs";
import { DEFAULT_STALL_SECONDS, normalizeWaitJobIds } from "./wait-policy.mjs";
import { resolveRoutedModel } from "./routing.mjs";
import { truncateOutput } from "./runner";
import {
  SUMMARY_MAX_CHARS,
  fallbackSummary,
  normalizeSummary,
} from "./summary.mjs";
import {
  TERMINAL_JOB_STATES,
  THINKING_LEVELS,
} from "./types";
import type {
  AgentConfig,
  AgentName,
  DelegatedTask,
  JobObservation,
  JobSnapshot,
  JobState,
  LeaseHandle,
  PreparedWorkspace,
  SubagentDetails,
  SubagentJobRecord,
  ThinkingLevel,
  WaitRegistration,
  WorkspaceMode,
  WorkspaceRecord,
} from "./types";
import {
  cleanupWorkspace,
  inspectGitState,
  listWorkspaces,
  prepareWorkspace,
  pruneMissingWorkspaces,
  releasePreparedWorkspaceLease,
} from "./workspace";

function pathInsideOrEqual(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative === "" || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`));
}

function findGitDirectory(root: string): { repoRoot: string; gitDir: string } | undefined {
  let current = fs.realpathSync(root);
  if (!fs.statSync(current).isDirectory()) current = path.dirname(current);
  for (;;) {
    const dotGit = path.join(current, ".git");
    try {
      const stat = fs.lstatSync(dotGit);
      if (stat.isDirectory()) return { repoRoot: current, gitDir: dotGit };
      if (stat.isFile()) {
        const match = /^gitdir:\s*(.+)\s*$/m.exec(fs.readFileSync(dotGit, "utf8"));
        if (!match) throw new Error("Unsupported Git worktree metadata");
        return { repoRoot: current, gitDir: path.resolve(current, match[1]) };
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

/** Read bounded checkout identity directly from Git metadata, without shelling out. */
function readGitRef(gitDir: string, commonDir: string, ref: string): string | undefined {
  for (const base of [gitDir, commonDir]) {
    try {
      const value = fs.readFileSync(path.join(base, ref), "utf8").trim();
      if (/^[a-f0-9]{40,64}$/.test(value)) return value;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  try {
    for (const line of fs.readFileSync(path.join(commonDir, "packed-refs"), "utf8").split("\n")) {
      const match = /^([a-f0-9]{40,64})\s+(.+)$/.exec(line.trim());
      if (match && match[2] === ref) return match[1];
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return undefined;
}

/** Read bounded checkout identity directly from Git metadata, without shelling out. */
function checkoutIdentity(root: string) {
  try {
    const found = findGitDirectory(root);
    if (!found) return { kind: "none", root: fs.realpathSync(root) };
    const repoRoot = fs.realpathSync(found.repoRoot);
    const gitDir = fs.realpathSync(found.gitDir);
    const head = fs.readFileSync(path.join(gitDir, "HEAD"), "utf8").trim();
    let commonDir = gitDir;
    try {
      commonDir = fs.realpathSync(path.resolve(gitDir, fs.readFileSync(path.join(gitDir, "commondir"), "utf8").trim()));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const ref = /^ref:\s*(.+)$/.exec(head)?.[1];
    const commit = ref ? readGitRef(gitDir, commonDir, ref) : (/^[a-f0-9]{40,64}$/.test(head) ? head : undefined);
    return { kind: "git", repoRoot, gitDir, commonDir, head, commit: commit ?? null };
  } catch {
    return { kind: "unknown" };
  }
}

function assertPreparedWorkspaceRoot(
  workspace: PreparedWorkspace,
  expectedMode: WorkspaceMode,
  authorizationRoot: string,
  workspacePlan: string,
  approvedCwd: string,
): void {
  if (workspace.mode !== expectedMode) {
    throw new Error("Prepared workspace mode changed before dispatch");
  }
  if (!workspace.writableRoot) {
    throw new Error("Prepared writable root is unavailable before dispatch");
  }
  const writable = fs.realpathSync(workspace.writableRoot);
  const sourceRoot = fs.realpathSync(authorizationRoot);
  const sourceCwd = fs.realpathSync(approvedCwd);
  if (!pathInsideOrEqual(sourceRoot, sourceCwd)) {
    throw new Error("Approved launch cwd is outside its authorization root");
  }
  const expectedCwd = workspacePlan === "new-worktree"
    ? fs.realpathSync(path.join(writable, path.relative(sourceRoot, sourceCwd)))
    : sourceCwd;
  const actualCwd = fs.realpathSync(workspace.cwd);
  if (!pathInsideOrEqual(writable, actualCwd) || actualCwd !== expectedCwd) {
    throw new Error("Prepared launch cwd changed from the approved workspace mapping");
  }
  if (expectedMode === "project") {
    if (writable !== fs.realpathSync(authorizationRoot)) {
      throw new Error("Prepared project writable root changed before dispatch");
    }
    return;
  }
  if (expectedMode !== "worktree" || !workspace.record || workspace.record.mode !== "worktree") {
    throw new Error("Prepared worktree metadata is unavailable before dispatch");
  }
  const recordPath = fs.realpathSync(workspace.record.path);
  const recordSourceRoot = fs.realpathSync(workspace.record.sourceRoot);
  if (recordPath !== writable || writable === recordSourceRoot ||
      pathInsideOrEqual(recordSourceRoot, writable) || pathInsideOrEqual(writable, recordSourceRoot)) {
    throw new Error("Prepared worktree is not a disjoint isolated root");
  }
  if (workspacePlan === "new-worktree") {
    if (sourceRoot !== recordSourceRoot) {
      throw new Error("Prepared worktree source changed before dispatch");
    }
  } else if (workspacePlan === "existing-worktree") {
    if (fs.realpathSync(authorizationRoot) !== writable) {
      throw new Error("Prepared existing worktree root changed before dispatch");
    }
  } else {
    throw new Error("Unknown worktree authorization plan");
  }
}

const AGENT_NAMES = [
  "scout",
  "feasibility",
  "reviewer",
  "implementer",
] as const;
const WORKSPACE_MODES = ["research", "scratch", "worktree", "project"] as const;
const LIFECYCLE_ACTIONS = [
  "status",
  "wait",
  "wait_many",
  "result",
  "abort",
  "list",
  "authorize",
  "stats",
] as const;
const READ_ONLY_AGENT_NAMES = ["scout", "reviewer"] as const;
const MAX_PARALLEL = 2;
const SUMMARY_SCHEMA = {
  maxLength: SUMMARY_MAX_CHARS,
  description:
    "One-line title (<= 160 chars) for the delegated task, shown to the user in the UI.",
};
const RESULT_DETAILS_CAP = 256 * 1024;
const GUARD_PATH = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "child-guard.ts",
);

const AgentSchema = StringEnum(AGENT_NAMES);
const ReadOnlyAgentSchema = StringEnum(READ_ONLY_AGENT_NAMES);
const JobStateSchema = StringEnum(
  ["queued", "running", "aborting", "completed", "failed", "aborted", "orphaned"] as const,
);
const WorkspaceSchema = StringEnum(WORKSPACE_MODES, {
  description:
    "research is read-only; scratch writes in /tmp; worktree writes in a detached Git worktree; project writes directly in the current Git repository",
});
const ReadOnlyWorkspaceSchema = StringEnum(["research"] as const, {
  description: "Parallel scout and reviewer tasks use the read-only research workspace.",
});
const ThinkingSchema = StringEnum(THINKING_LEVELS, {
  description:
    "Optional child reasoning level. Omit it to retain the selected model's existing default.",
});
const LifecycleActionSchema = StringEnum(LIFECYCLE_ACTIONS, {
  description:
    "status, wait, wait_many, result, abort, list, authorize, or stats. Launch uses a dedicated fresh startup or source-owned follow-up tool.",
});
const ResultViewSchema = StringEnum(["summary", "full"] as const, {
  description:
    "Result content view. Default summary withholds running progress; full explicitly retrieves diagnostic output and incremental activity.",
});
const MetricsParams = Type.Object({
  jobId: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: 128,
      pattern: "^[A-Za-z0-9][A-Za-z0-9-]*$",
      description: "Full safe job ID or a unique safe prefix.",
    }),
  ),
  since: Type.Optional(
    Type.String({
      pattern: "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d{3})?Z$",
      description: "Inclusive ISO UTC created-at lower bound.",
    }),
  ),
  until: Type.Optional(
    Type.String({
      pattern: "^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d{3})?Z$",
      description: "Inclusive ISO UTC created-at upper bound.",
    }),
  ),
  agent: Type.Optional(AgentSchema),
  model: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: 256,
      pattern: "^[A-Za-z0-9][A-Za-z0-9._:/-]*$",
      description: "Exact sanitized model identifier.",
    }),
  ),
  state: Type.Optional(JobStateSchema),
  limit: Type.Optional(
    Type.Integer({
      minimum: 1,
      maximum: METRICS_MAX_LIMIT,
      default: METRICS_DEFAULT_LIMIT,
      description: "Newest-first selected job limit; defaults to 20.",
    }),
  ),
});

const StartTaskFields = {
  agent: AgentSchema,
  task: Type.String({ description: "Specific task delegated to the agent" }),
  summary: Type.String(SUMMARY_SCHEMA),
  model: Type.String({
    minLength: 1,
    description:
      "Required explicit model for this task. The parent session model is valid when passed exactly.",
  }),
  thinking: Type.Optional(ThinkingSchema),
  workspace: Type.Optional(WorkspaceSchema),
};
const ReadOnlyStartTaskFields = {
  ...StartTaskFields,
  agent: ReadOnlyAgentSchema,
  workspace: Type.Optional(ReadOnlyWorkspaceSchema),
};
const StartTaskSchema = Type.Object(StartTaskFields, {
  additionalProperties: false,
});
const ReadOnlyStartTaskSchema = Type.Object(ReadOnlyStartTaskFields, {
  additionalProperties: false,
});
const SubagentStartParams = StartTaskSchema;
const SubagentStartManyParams = Type.Object({
  tasks: Type.Array(ReadOnlyStartTaskSchema, {
    minItems: 1,
    maxItems: MAX_PARALLEL,
    description:
      "One or two parallel read-only scout or reviewer tasks. Each task supplies its own explicit model.",
  }),
}, { additionalProperties: false });

const SendParams = Type.Object({
  jobId: Type.String({ minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9][A-Za-z0-9-]*$" }),
  messageId: Type.String({ minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9][A-Za-z0-9-]*$" }),
  message: Type.String({ minLength: 1, maxLength: 16384, description: "Supplemental message, at most 16 KiB UTF-8" }),
}, { additionalProperties: false });

const GrantPathSchema = Type.Object({
  path: Type.String({ minLength: 1, maxLength: 4096 }),
  type: StringEnum(["file", "directory"] as const),
}, { additionalProperties: false });
const ParentTaskAuthorizationParams = Type.Object({
  projectRoot: Type.Optional(Type.String({ minLength: 1, maxLength: 4096, description: "Original approved projectRoot when restoring a light task from a linked worktree; omit for the current checkout." })),
  workId: Type.String({ minLength: 1, maxLength: 256 }),
  scopeRevision: Type.String({ minLength: 1, maxLength: 256 }),
  title: Type.String({ minLength: 1, maxLength: 8192 }),
  objective: Type.String({ minLength: 1, maxLength: 8192 }),
  constraints: Type.Array(Type.String({ minLength: 1, maxLength: 8192 }), { maxItems: 128 }),
  verification: Type.Array(Type.String({ minLength: 1, maxLength: 8192 }), { minItems: 1, maxItems: 128 }),
  writeScopes: Type.Array(GrantPathSchema, { maxItems: 256 }),
  deploymentTargets: Type.Array(GrantPathSchema, { maxItems: 256 }),
  workspacePolicy: Type.Array(StringEnum(["project", "worktree"] as const), { minItems: 1, maxItems: 2 }),
}, { additionalProperties: false });

const FollowupFields = {
  jobId: Type.String({ minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9][A-Za-z0-9-]*$", description: "Owned completed scout/research, reviewer/research or implementer/project source ID or unique owned prefix" }),
  task: Type.String({ minLength: 1, description: "New assignment; inherited assignments are historical context" }),
  summary: Type.String(SUMMARY_SCHEMA),
};
const FollowupParams = Type.Object(FollowupFields, { additionalProperties: false });
const ResumeFields = {
  ...FollowupFields,
  jobId: Type.String({ minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9][A-Za-z0-9-]*$", description: "Owned confirmed interrupted source job ID or unique owned prefix" }),
};
const ResumeParams = Type.Object(ResumeFields, { additionalProperties: false });

const SubagentParams = Type.Object({
  action: LifecycleActionSchema,
  jobId: Type.Optional(
    Type.String({ description: "Full job ID or a unique job ID prefix" }),
  ),
  jobIds: Type.Optional(
    Type.Array(Type.String({ description: "Full job ID or unique prefix" }), {
      description:
        "One or two unique job IDs for action=wait_many; duplicates are collapsed before observation.",
    }),
  ),
  requestId: Type.Optional(
    Type.String({
      description:
        "Pending approval request ID or unique prefix for action=authorize",
    }),
  ),
  waitSeconds: Type.Optional(
    Type.Number({
      minimum: 0,
      description:
        "Observation window in seconds. Omit for event-driven waits in persistent TUI/RPC sessions; JSON/print one-shot sessions use the 300-second blocking fallback. Explicit finite nonnegative values below 300, including 0 and fractions, are raised to a 300-second observation deadline; values at or above 300 are preserved. Do not use short polling to narrate progress. Expiry or cancellation never terminates a child. Completion, failure, pending approval, receipt changes, or inactivity can return early.",
    }),
  ),
  stallSeconds: Type.Optional(
    Type.Number({
      minimum: 0,
      description:
        "Independent inactivity threshold in seconds, default 600 for every role. Explicit finite nonnegative values are honored; 0 disables early inactivity return.",
    }),
  ),
  cursor: Type.Optional(
    Type.Integer({
      minimum: 0,
      description: "Activity cursor for incremental result reads",
    }),
  ),
  limit: Type.Optional(
    Type.Integer({
      minimum: 1,
      maximum: 500,
      description: "Result or list page size; list defaults to 20 for history/filter queries",
    }),
  ),
  offset: Type.Optional(
    Type.Integer({ minimum: 0, description: "Zero-based list page offset" }),
  ),
  history: Type.Optional(
    Type.Boolean({ description: "List retained history in pages instead of the default active-plus-five view" }),
  ),
  state: Type.Optional(JobStateSchema),
  role: Type.Optional(AgentSchema),
  session: Type.Optional(
    Type.String({ description: "Filter list by child session directory, path, or job ID (exact match)" }),
  ),
  view: Type.Optional(ResultViewSchema),
}, { additionalProperties: false });

type MetricsParamsType = {
  jobId?: string;
  since?: string;
  until?: string;
  agent?: AgentName;
  model?: string;
  state?: JobState;
  limit?: number;
};

type StartupTaskParams = {
  agent: AgentName;
  task: string;
  summary?: string;
  model?: string;
  thinking?: ThinkingLevel;
  workspace?: WorkspaceMode;
};

type StartupParams = StartupTaskParams | {
  tasks: StartupTaskParams[];
};

type StartupShape = {
  many: boolean;
};

type SubagentParamsType = {
  action: (typeof LIFECYCLE_ACTIONS)[number];
  jobId?: string;
  jobIds?: string[];
  requestId?: string;
  waitSeconds?: number;
  stallSeconds?: number;
  cursor?: number;
  limit?: number;
  offset?: number;
  history?: boolean;
  state?: JobState;
  role?: AgentName;
  session?: string;
  view?: "summary" | "full";
};

function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(seconds / 60);
  const hours = Math.floor(minutes / 60);
  if (hours > 0) return `${hours}h ${minutes % 60}m ${seconds % 60}s`;
  return minutes > 0 ? `${minutes}m ${seconds % 60}s` : `${seconds}s`;
}

function formatTokens(value: number): string {
  if (value < 1000) return String(value);
  if (value < 1_000_000) return `${(value / 1000).toFixed(1)}k`;
  return `${(value / 1_000_000).toFixed(1)}m`;
}

function normalizeTask(input: StartupTaskParams): DelegatedTask {
  if (typeof input.model !== "string" || input.model.trim() === "") {
    throw new Error(
      `Startup requires an explicit model for ${input.agent}; pass the desired model, including the parent session model when appropriate.`,
    );
  }
  if (
    input.thinking !== undefined &&
    !THINKING_LEVELS.some((level) => level === input.thinking)
  ) {
    throw new Error(
      `Startup received an unsupported thinking level: ${String(input.thinking)}`,
    );
  }
  const model = input.model;
  const workspace = resolveAgentWorkspace(
    input.agent,
    input.workspace,
  ) as WorkspaceMode;
  // Summary normalization enforces the one-line title and the shared 160
  // char budget (schema maxLength applies first at the agent loop; this
  // backstops direct callers). See summary.mjs.
  const summary = normalizeSummary(input.summary, input.agent);
  return { agent: input.agent, task: input.task, thinking: input.thinking, model, summary, workspace };
}

function resolveModel(
  task: Pick<DelegatedTask, "agent" | "model">,
  agentModel: string | undefined,
  parentModel: { provider: string; id: string } | undefined,
): string {
  const inherited = parentModel
    ? `${parentModel.provider}/${parentModel.id}`
    : undefined;
  const model = resolveRoutedModel({
    taskModel: task.model,
    agent: task.agent,
    agentDir: getAgentDir(),
    legacyModel: agentModel,
    parentModel: inherited,
  });
  if (!model) {
    throw new Error(
      `No model is available for ${task.agent}. Specify the model parameter.`,
    );
  }
  return model;
}

function jobSummary(job: SubagentJobRecord): string {
  if (job.summary) return job.summary;
  // Fallback for job records written before summaries existed.
  return fallbackSummary(job.task);
}

function snapshotLine(snapshot: JobSnapshot): string {
  const job = snapshot.job;
  const approval = snapshot.pendingApprovals?.[0];
  const activity = approval
    ? ` approval:${approval.id.slice(0, 12)} ${approval.ruleName}`
    : snapshot.live.currentTool
      ? ` tool:${snapshot.live.currentTool.name} ${snapshot.live.currentTool.summary} (${formatDuration(snapshot.toolElapsedMs ?? 0)})`
      : ` activity:${snapshot.live.activity}`;
  return `${job.id.slice(0, 12)} ${job.agent} [${job.mode}] ${job.state} ${formatDuration(snapshot.elapsedMs)} "${jobSummary(job)}"${activity}`;
}

function snapshotText(
  snapshot: JobSnapshot,
  options: { includeOutputs?: boolean } = {},
): string {
  const { job, live } = snapshot;
  const lines = [
    `job: ${job.id}`,
    `agent: ${job.agent}`,
    `summary: ${jobSummary(job)}`,
    `mode: ${job.mode}`,
    `state: ${job.state}`,
    `elapsed: ${formatDuration(snapshot.elapsedMs)}`,
    `model: ${job.model}`,
    `activity: ${live.activity}`,
    `last event: ${live.lastEventAt}`,
    `turns: ${live.usage.turns}`,
    `tokens: in ${formatTokens(live.usage.input)}, out ${formatTokens(live.usage.output)}, cache ${formatTokens(live.usage.cacheRead)}`,
  ];
  if (snapshot.messaging) lines.push(formatMessagingDetail(snapshot.messaging));
  for (const request of snapshot.pendingApprovals ?? []) {
    lines.push(
      `approval required: ${request.id}`,
      `approval rule: ${request.ruleName}`,
      `approval reason: ${request.reason}`,
      `approval tool: ${request.toolName}`,
    );
    if (request.command) lines.push(`approval command: ${request.command}`);
    if (request.path) lines.push(`approval path: ${request.path}`);
  }
  if (snapshot.supervisorIdentity === "unverified") {
    lines.push(
      "supervisor identity: unverified (signals and cleanup disabled)",
    );
  }
  if (snapshot.interruption) lines.push(`interrupt: ${snapshot.interruption.state}; ${snapshot.interruption.method ?? "cooperative"}${snapshot.interruption.reason ? `; ${snapshot.interruption.reason}` : ""}`);
  if (snapshot.execution && snapshot.execution.state !== "legacy") lines.push(`managed execution: ${snapshot.execution.state}`);
  if (snapshot.childIdentity === "unverified") {
    lines.push("child identity: unverified (signals and cleanup disabled)");
  }
  if (live.currentTool) {
    lines.push(
      `current tool: ${live.currentTool.name}`,
      `tool detail: ${live.currentTool.summary}`,
      `tool elapsed: ${formatDuration(snapshot.toolElapsedMs ?? 0)}`,
      `tool arguments: ${JSON.stringify(live.currentTool.arguments)}`,
    );
    if (live.currentTool.partialResult !== undefined) {
      lines.push(
        `partial tool result: ${JSON.stringify(live.currentTool.partialResult)}`,
      );
    } else {
      lines.push("partial tool result: unavailable from this tool");
    }
  }
  if (options.includeOutputs !== false && live.partialAssistantOutput) {
    lines.push(`partial assistant output:\n${live.partialAssistantOutput}`);
  }
  if (options.includeOutputs !== false && live.latestCompletedOutput) {
    lines.push(`latest completed output:\n${live.latestCompletedOutput}`);
  }
  if (job.sessionPath) lines.push(`session: ${job.sessionPath}`);
  else lines.push(`session directory: ${job.sessionDir}`);
  if (job.workspace) lines.push(`workspace: ${job.workspace.path}`);
  if (job.errorMessage || live.errorMessage) {
    lines.push(`error: ${job.errorMessage || live.errorMessage}`);
  }
  return lines.join("\n");
}

function details(
  action: SubagentDetails["action"],
  jobs: JobSnapshot[],
  extras: Omit<Partial<SubagentDetails>, "action" | "jobs"> = {},
): SubagentDetails {
  return { action, jobs, ...extras };
}

function observationDetails(
  observation: JobObservation,
): NonNullable<SubagentDetails["observation"]> {
  return {
    reason: observation.reason,
    stalledJobIds: observation.stalledJobIds,
    pendingApprovalJobIds: observation.pendingApprovalJobIds,
    waitSeconds: observation.waitSeconds,
    stallSeconds: observation.stallSeconds,
  };
}

function waitRegistrationFromDetails(value: unknown): WaitRegistration | undefined {
  if (!value || typeof value !== "object") return undefined;
  const registration = (value as { waitRegistration?: unknown }).waitRegistration;
  if (!registration || typeof registration !== "object") return undefined;
  const candidate = registration as Partial<WaitRegistration>;
  const baseline = candidate.baseline;
  if (
    candidate.version !== WAIT_REGISTRATION_VERSION ||
    typeof candidate.token !== "string" ||
    !candidate.token ||
    typeof candidate.toolCallId !== "string" ||
    !candidate.toolCallId ||
    !Array.isArray(candidate.jobIds) ||
    candidate.jobIds.length < 1 ||
    candidate.jobIds.length > MAX_PARALLEL ||
    candidate.jobIds.some((id) => typeof id !== "string" || !id) ||
    typeof candidate.stallSeconds !== "number" ||
    !Number.isFinite(candidate.stallSeconds) ||
    candidate.stallSeconds < 0 ||
    !baseline || typeof baseline !== "object" ||
    typeof baseline.terminal !== "string" ||
    typeof baseline.approval !== "string" ||
    !Array.isArray(baseline.receipts) ||
    baseline.receipts.length > MAX_PARALLEL ||
    baseline.receipts.some((item) =>
      !item || typeof item.jobId !== "string" ||
      !/^[0-9a-f]{64}$/i.test(String(item.fingerprint ?? "")),
    )
  ) return undefined;
  return {
    version: 1,
    token: candidate.token,
    toolCallId: candidate.toolCallId,
    jobIds: [...new Set(candidate.jobIds)],
    stallSeconds: candidate.stallSeconds,
    baseline: {
      terminal: baseline.terminal,
      approval: baseline.approval,
      receipts: baseline.receipts.map((item) => ({ jobId: item.jobId, fingerprint: item.fingerprint })),
    },
  };
}

function isStandaloneWaitBatch(
  entries: any[],
  resultIndex: number,
  registration: WaitRegistration,
): boolean {
  let assistantIndex = -1;
  for (let index = resultIndex - 1; index >= 0; index -= 1) {
    if (entries[index]?.message?.role === "assistant") {
      assistantIndex = index;
      break;
    }
  }
  if (assistantIndex < 0) return false;
  const assistant = entries[assistantIndex]?.message;
  if (assistant.stopReason === "error" || assistant.stopReason === "aborted") return false;
  const calls = assistant.content
    ?.filter((part: any) => part?.type === "toolCall") ?? [];
  if (calls.length !== 1 || calls[0].id !== registration.toolCallId) return false;
  if (calls.some((call: any) =>
    call?.name !== "subagent" ||
    !["wait", "wait_many"].includes(call?.arguments?.action),
  )) return false;
  const results = entries.slice(assistantIndex + 1, resultIndex + 1)
    .filter((entry: any) => entry?.message?.role === "toolResult");
  return calls.every((call: any) => results.some((entry: any) =>
    entry.message.toolCallId === call.id &&
    entry.message.toolName === "subagent" &&
    entry.message.isError !== true &&
    ["wait", "wait_many"].includes(entry.message.details?.action),
  ));
}

function recoverWaitRegistration(branch: unknown[]): WaitRegistration | undefined {
  const entries = Array.isArray(branch) ? branch as any[] : [];
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    const message = entry?.message;
    if (
      message?.role === "toolResult" &&
      message.toolName === "subagent" &&
      message.isError !== true &&
      ["wait", "wait_many"].includes(message.details?.action)
    ) {
      const registration = waitRegistrationFromDetails(message.details);
      if (!registration || message.toolCallId !== registration.toolCallId ||
          !isStandaloneWaitBatch(entries, index, registration)) continue;
      const later = entries.slice(index + 1);
      const superseded = later.some((candidate: any) =>
        candidate?.message?.role === "user" ||
        candidate?.message?.role === "assistant" ||
        candidate?.message?.role === "toolResult",
      );
      const cancelled = later.some((candidate: any) =>
        (candidate?.type === "custom" &&
          candidate.customType === "multi-agent-wait" &&
          candidate.data?.action === "cancel" &&
          candidate.data?.token === registration.token) ||
        (candidate?.type === "custom_message" &&
          candidate.customType === WAIT_WAKE_CUSTOM_TYPE &&
          candidate.details?.token === registration.token),
      );
      return superseded || cancelled ? undefined : registration;
    }
  }
  return undefined;
}

function hasWaitWakeReceipt(branch: unknown[], token: string, fingerprint: string): boolean {
  return (Array.isArray(branch) ? branch : []).some((entry: any) =>
    entry?.type === "custom_message" &&
    entry.customType === WAIT_WAKE_CUSTOM_TYPE &&
    entry.details?.token === token &&
    entry.details?.fingerprint === fingerprint,
  );
}

async function completedResultDeliveries(
  snapshots: JobSnapshot[],
  branch: unknown[],
): Promise<Array<{ jobId: string; text: string }>> {
  const delivered = deliveredCompletedJobIds(branch);
  const results: Array<{ jobId: string; text: string }> = [];
  for (const snapshot of snapshots) {
    if (snapshot.job.state !== "completed" || delivered.has(snapshot.job.id)) {
      continue;
    }
    const result = await getJobResult(snapshot.job.id);
    if (result.job.state !== "completed") continue;
    const output = result.finalOutput || result.live.latestCompletedOutput || "";
    results.push({
      jobId: result.job.id,
      text: formatAutomaticCompletedResult(result, truncateOutput(output)),
    });
  }
  return results;
}

function requireJobId(params: SubagentParamsType): string {
  if (!params.jobId) throw new Error(`action=${params.action} requires jobId`);
  return params.jobId;
}

function requireJobIds(params: SubagentParamsType): string[] {
  return normalizeWaitJobIds(params.jobIds);
}

function removeOptionalNulls(
  input: Record<string, unknown>,
  keys: readonly string[],
): Record<string, unknown> {
  const normalized = { ...input };
  for (const key of keys) {
    if (normalized[key] === null) delete normalized[key];
  }
  return normalized;
}

/**
 * Remove only documented optional strict-mode null placeholders before raw lifecycle validation.
 *
 * `action` is required and deliberately remains untouched so a required null
 * fails the public TypeBox schema instead of becoming an invented default.
 */
function prepareSubagentArguments(args: unknown): unknown {
  if (!args || typeof args !== "object" || Array.isArray(args)) return args;
  return removeOptionalNulls(args as Record<string, unknown>, [
    "jobId",
    "jobIds",
    "requestId",
    "waitSeconds",
    "stallSeconds",
    "cursor",
    "limit",
    "offset",
    "history",
    "state",
    "role",
    "session",
    "view",
  ]);
}

/**
 * Remove only optional thinking and workspace null placeholders from one fixed startup shape.
 *
 * Required task fields remain untouched so malformed requests fail validation.
 */
function prepareStartupArguments(args: unknown, many: boolean): unknown {
  if (!args || typeof args !== "object" || Array.isArray(args)) return args;
  const root = args as Record<string, unknown>;
  if (!many) return removeOptionalNulls(root, ["thinking", "workspace"]);
  const normalized = { ...root };
  if (Array.isArray(normalized.tasks)) {
    normalized.tasks = normalized.tasks.map((task) =>
      task && typeof task === "object" && !Array.isArray(task)
        ? removeOptionalNulls(task as Record<string, unknown>, ["thinking", "workspace"])
        : task,
    );
  }
  return normalized;
}

function selectPendingApproval(
  snapshot: JobSnapshot,
  reference?: string,
): ApprovalRequest {
  const pending = snapshot.pendingApprovals ?? [];
  if (pending.length === 0) {
    throw new Error(`Job ${snapshot.job.id} has no pending approval request`);
  }
  if (!reference) {
    if (pending.length === 1) return pending[0];
    throw new Error(
      `Job ${snapshot.job.id} has multiple pending approvals; specify requestId: ${pending.map((request) => request.id).join(", ")}`,
    );
  }
  const matches = pending.filter((request) => request.id.startsWith(reference));
  if (matches.length === 0) {
    throw new Error(
      `Unknown pending approval for job ${snapshot.job.id}: ${reference}`,
    );
  }
  if (matches.length > 1) {
    throw new Error(`Ambiguous approval request prefix: ${reference}`);
  }
  return matches[0];
}

function approvalConfirmationText(
  snapshot: JobSnapshot,
  request: ApprovalRequest,
): string {
  return [
    `Job: ${snapshot.job.id}`,
    `Agent: ${snapshot.job.agent}`,
    `Model: ${snapshot.job.model}`,
    `Project: ${snapshot.job.sourceRoot}`,
    `Rule: ${request.ruleName}`,
    `Tool: ${request.toolName}`,
    ...(request.command ? [`Command:\n${request.command}`] : []),
    ...(request.path ? [`Path: ${request.path}`] : []),
    `Reason:\n${request.reason}`,
    ...(request.explanation ? [`Worker explanation:\n${request.explanation}`] : []),
    "Approval applies once to this exact tool call.",
  ].join("\n\n");
}

async function authorizePendingJob(
  reference: string,
  requestReference: string | undefined,
  confirm: (title: string, message: string) => Promise<boolean>,
): Promise<{
  snapshot: JobSnapshot;
  request: ApprovalRequest;
  approved: boolean;
}> {
  const initial = await getJobSnapshot(reference);
  const request = selectPendingApproval(initial, requestReference);
  const approved = await confirm(
    "Authorize implementer action?",
    approvalConfirmationText(initial, request),
  );
  await resolveJobApproval(
    initial.job.id,
    request.id,
    approved ? "allow" : "deny",
  );
  writeLog({
    timestamp: new Date().toISOString(),
    module: "gate",
    action: approved ? "allowed" : "blocked",
    tool: request.toolName,
    command: request.command,
    path: request.path,
    reason: `subagent ${initial.job.id} ${request.ruleName}: ${request.reason}`,
    userChoice: approved ? "parent-approved" : "parent-denied",
  });
  return {
    snapshot: await getJobSnapshot(initial.job.id),
    request,
    approved,
  };
}

async function workspaceCleanupBlocker(
  record: WorkspaceRecord,
): Promise<string | undefined> {
  const activeJob = await findActiveJobUsingWorkspace(record.id);
  if (activeJob) {
    return `Workspace ${record.id} is still used by job ${activeJob.job.id} (${activeJob.job.state}).`;
  }
  return undefined;
}

async function confirmWorktree(
  task: Pick<DelegatedTask, "workspace">,
  cwd: string,
  hasUI: boolean,
  confirm: (title: string, message: string) => Promise<boolean>,
): Promise<void> {
  if (task.workspace !== "worktree") return;
  const git = await inspectGitState(cwd);
  if (!git) throw new Error("Worktree mode requires a Git repository");
  if (!git.dirty) return;
  if (!hasUI) {
    throw new Error(
      "The source repository is dirty. Worktree mode uses HEAD and requires interactive confirmation.",
    );
  }
  const preview = git.status.split("\n").slice(0, 12).join("\n");
  const approved = await confirm(
    "Create worktree from HEAD?",
    `Uncommitted changes will not be included:\n\n${preview}`,
  );
  if (!approved) throw new Error("Worktree experiment cancelled");
}

type StartupDependencies = {
  findAgent: typeof findAgent;
  hasActiveFeasibilityJob: typeof hasActiveFeasibilityJob;
  acquireFeasibilityLease: typeof acquireFeasibilityLease;
  acquireImplementerLeases: typeof acquireImplementerLeases;
  prepareWorkspace: typeof prepareWorkspace;
  startJob: typeof startJob;
  releasePreparedWorkspaceLease: typeof releasePreparedWorkspaceLease;
  releaseUnstartedLeases: typeof releaseUnstartedLeases;
  releaseUnstartedLease: typeof releaseUnstartedLease;
  findJobUsingWorkspace: typeof findJobUsingWorkspace;
  cleanupWorkspace: typeof cleanupWorkspace;
};

type WaitObserverOverrides = {
  now?: () => number;
  schedule?: (callback: () => unknown, delay: number) => unknown;
  cancelSchedule?: (timer: unknown) => void;
  snapshots?: (jobIds: string[]) => Promise<JobSnapshot[]>;
  deliveries?: typeof completedResultDeliveries;
  parentTask?: {
    now?: () => number;
    sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
    interruptJob?: (id: string, authorize: () => void) => Promise<unknown>;
    abortJob?: (id: string) => Promise<unknown>;
    getJobSnapshot?: (id: string) => Promise<JobSnapshot>;
    cooperativeMs?: number;
    pollMs?: number;
  };
};

/**
 * Register the multi-agent lifecycle, startup, continuation, and metrics tools.
 *
 * @param pi Pi extension API receiving registrations and event handlers.
 * @param startupOverrides Optional injected startup operations used only by deterministic offline fixtures.
 * @param waitObserverOverrides Optional observation IO, parent-task IO and scheduler boundaries for deterministic offline fixtures.
 * @returns Nothing; registration occurs through `pi`.
 * @throws Startup handlers surface validation, workspace, lease, and launch errors to Pi.
 */
export function createMultiAgent(
  pi: ExtensionAPI,
  startupOverrides: Partial<StartupDependencies> = {},
  waitObserverOverrides: WaitObserverOverrides = {},
) {
  const startup: StartupDependencies = {
    findAgent,
    hasActiveFeasibilityJob,
    acquireFeasibilityLease,
    acquireImplementerLeases,
    prepareWorkspace,
    startJob,
    releasePreparedWorkspaceLease,
    releaseUnstartedLeases,
    releaseUnstartedLease,
    findJobUsingWorkspace,
    cleanupWorkspace,
    ...startupOverrides,
  };
  let parentMode: "strict" | "direct" = "strict";
  let admitExaMcp: ReturnType<typeof captureExaMcpAdmission> | undefined;
  const explorationBudget: { marker?: string; used: number } = { used: 0 };
  let activeSessionManager: ExtensionContext["sessionManager"] | undefined;
  let branchGeneration = 0;
  let branchToken = "unbound";
  let operationGeneration = 0;
  const pendingApprovals = new Set<AbortController>();
  // A first approval has no selection yet, so the request identity is tracked
  // from the moment the window may open. A revoke command can then fence the
  // exact family without touching any other work's pending window.
  type PendingAuthorization = { kind: "plan" | "light"; workId: string; familyKey: string; projectKey: string; sessionId: string; controller: AbortController };
  const pendingAuthorizations = new Set<PendingAuthorization>();
  const fenceFamily = (familyKey: string) => {
    for (const pending of [...pendingAuthorizations]) {
      if (pending.familyKey !== familyKey) continue;
      pendingAuthorizations.delete(pending);
      pendingApprovals.delete(pending.controller);
      pending.controller.abort();
    }
  };
  const invalidateOperation = () => {
    operationGeneration += 1;
    taskAuthorization.invalidate();
    for (const controller of pendingApprovals) controller.abort();
  };
  const projectRoot = (cwd: string) => {
    const identity = checkoutIdentity(cwd);
    if (identity.kind === "unknown") throw new Error("Project identity is unavailable");
    return identity.kind === "git" ? identity.repoRoot! : fs.realpathSync(cwd);
  };
  // Selection and grant matching use a stable project identity: any checkout of
  // the same Git repository (including linked worktrees) shares one controller
  // identity, while unrelated roots stay isolated even with equal basenames.
  const projectKey = (cwd: string) => {
    const identity = checkoutIdentity(cwd);
    if (identity.kind === "unknown") throw new Error("Project identity is unavailable");
    return identity.kind === "git"
      ? `git:${fs.realpathSync(identity.commonDir!)}`
      : `dir:${fs.realpathSync(cwd)}`;
  };
  const projectMatches = (cwd: string, scopeProjectRoot: string) => {
    const identity = checkoutIdentity(cwd);
    try {
      if (identity.kind === "git") {
        const scopeCommon = checkoutIdentity(scopeProjectRoot).commonDir;
        return Boolean(identity.commonDir && scopeCommon && fs.realpathSync(identity.commonDir) === fs.realpathSync(scopeCommon));
      }
      return identity.kind === "none" && fs.realpathSync(cwd) === fs.realpathSync(scopeProjectRoot);
    } catch {
      return false;
    }
  };
  const grantStore = () => {
    const root = fs.realpathSync(getAgentDir());
    const state = path.join(root, "multi-agent");
    const store = path.join(state, "plan-approvals");
    for (const dir of [state, store]) {
      try { fs.mkdirSync(dir, { mode: 0o700 }); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      const stat = fs.lstatSync(dir);
      if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077) !== 0 || (typeof process.getuid === "function" && stat.uid !== process.getuid())) throw new Error("Unsafe authorization state directory");
    }
    return store;
  };
  const selectionPath = (projectKey: string, sessionId: string) => path.join(grantStore(), `selection-${createHash("sha256").update(`${projectKey}\u0000${sessionId}`).digest("hex")}.json`);
  // The presentation kind drives command routing and the authorization window,
  // while the immutable snapshot kind, digest, decision and family remain the
  // source of native and child authority. A metadata-only light-to-plan upgrade
  // therefore changes only presentation, never authority.
  type GrantSelection = { key: string; familyKey: string; decisionId: string; digest: string; kind: "plan" | "light"; scopeKind: "plan" | "light"; projectKey: string; workId: string };
  type GrantSelectionSet = { version: 2; current: string; selections: GrantSelection[] };
  const MAX_RETAINED_SELECTIONS = 8;
  const sessionIdOf = (ctx: ExtensionContext) => ctx.sessionManager.getSessionId?.() ?? "unknown-session";
  const validSelection = (value: any, projectKey: string): value is GrantSelection =>
    Boolean(value) && Object.keys(value).sort().join(",") === "decisionId,digest,familyKey,key,kind,projectKey,scopeKind,workId" &&
    /^[a-f0-9]{64}$/.test(value.key) && /^[a-f0-9]{64}$/.test(value.familyKey) && /^[a-f0-9]{64}$/.test(value.digest) &&
    typeof value.decisionId === "string" && ["plan", "light"].includes(value.kind) && ["plan", "light"].includes(value.scopeKind) &&
    value.projectKey === projectKey &&
    typeof value.workId === "string" && value.workId.length > 0 && value.workId.length <= 256;
  const readSelections = (projectKey: string, sessionId: string): GrantSelectionSet | undefined => {
    const file = selectionPath(projectKey, sessionId);
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 8192 || (stat.mode & 0o077) !== 0 || (typeof process.getuid === "function" && stat.uid !== process.getuid())) throw new Error("Unsafe authorization selection");
      const value = JSON.parse(fs.readFileSync(file, "utf8"));
      // A pre-family selection is not migrated and grants nothing; the active
      // record itself stays reusable without a second window.
      if (value?.version === 1) return undefined;
      if (!value || Object.keys(value).sort().join(",") !== "current,selections,version" || value.version !== 2 ||
          typeof value.current !== "string" || !Array.isArray(value.selections) ||
          value.selections.length < 1 || value.selections.length > MAX_RETAINED_SELECTIONS ||
          !value.selections.every((item: any) => validSelection(item, projectKey)) ||
          !value.selections.some((item: any) => item.key === value.current)) throw new Error("Invalid authorization selection");
      return value as GrantSelectionSet;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  };
  const writeSelections = (projectKey: string, sessionId: string, value: GrantSelectionSet) => {
    const file = selectionPath(projectKey, sessionId), temp = `${file}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temp, JSON.stringify(value), { flag: "wx", mode: 0o600 });
      fs.renameSync(temp, file);
    } finally { try { fs.unlinkSync(temp); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; } }
  };
  // Selection is pinned to this session (and project) so authorizing another
  // plan elsewhere cannot silently redirect an existing selection. Retained
  // entries keep unconfirmed owned work addressable after a new selection.
  // A provided workflow kind always filters, including work-id lookups, so a
  // wrong-kind command can never close the other workflow's grant.
  const getSelection = (projectKey: string, sessionId: string, kind?: "plan" | "light", workId?: string): GrantSelection | undefined => {
    const set = readSelections(projectKey, sessionId);
    if (!set) return undefined;
    const ofKind = kind ? set.selections.filter((item) => item.kind === kind) : set.selections;
    if (workId) {
      const matches = ofKind.filter((item) => item.workId === workId);
      return matches.length === 1 ? matches[0] : undefined;
    }
    if (!kind) return ofKind.find((item) => item.key === set.current);
    return ofKind.find((item) => item.key === set.current) ?? [...ofKind].reverse().find(Boolean);
  };
  const retainedSelections = (projectKey: string, sessionId: string): GrantSelectionSet | undefined => readSelections(projectKey, sessionId);
  const setSelection = (projectKey: string, sessionId: string, record: any) => {
    const previous = readSelections(projectKey, sessionId);
    const selection: GrantSelection = {
      key: record.reference.key,
      familyKey: record.familyReference.key,
      decisionId: record.decisionId,
      digest: record.digest,
      kind: record.presentation?.kind ?? record.scope.kind,
      scopeKind: record.scope.kind,
      projectKey,
      workId: record.scope.workId,
    };
    // One selection per work family: approving a revision moves the session to
    // the new snapshot without orphaning the family's earlier selection entry.
    const selections = [...(previous?.selections ?? []).filter((item) => item.familyKey !== selection.familyKey), selection].slice(-MAX_RETAINED_SELECTIONS);
    writeSelections(projectKey, sessionId, { version: 2, current: selection.key, selections });
  };
  const controllerLeases = new Map<string, LeaseHandle>();
  const controllerPath = (key: string) => path.join(grantStore(), `controller-${createHash("sha256").update(key).digest("hex")}.lock`);
  const claimController = async (key: string, sessionId: string): Promise<{ lease: LeaseHandle; created: boolean }> => {
    const held = controllerLeases.get(key);
    if (held) return { lease: held, created: false };
    const file = controllerPath(key);
    const existing = readLeaseRecord(file);
    if (existing && existing.jobId === sessionId && inspectLeaseOwner(existing) === "owned") {
      const adopted = { path: file, ...existing } as LeaseHandle;
      controllerLeases.set(key, adopted);
      return { lease: adopted, created: false };
    }
    const lease = await acquireLease(file, { name: `plan-controller:${key.slice(0, 12)}`, jobId: sessionId, waitMs: 0 }) as LeaseHandle;
    controllerLeases.set(key, lease);
    return { lease, created: true };
  };
  const releaseController = async (key: string) => {
    const held = controllerLeases.get(key);
    if (!held) return;
    controllerLeases.delete(key);
    try { await releaseLease(held); } catch { /* The grant stays closed even if controller lease cleanup fails. */ }
  };
  const grantManager = (ctx?: ExtensionContext, ready?: () => boolean) => createPlanAuthorization({
    storeDir: grantStore(),
    confirm: async (scope: any, options: { signal?: AbortSignal }) => {
      if (!ctx?.hasUI || options.signal?.aborted || (ready && !ready())) return false;
      const previewList = (items: string[]) =>
        items.length ? items.map((item) => `- ${item}`).join("\n") : "none";
      const summary = [
        `${scope.title} (${scope.workId}, revision ${scope.scopeRevision})`,
        ...(scope.kind === "plan" ? [`Plan: ${scope.planPath}`] : []),
        `Objective:\n${scope.objective}`,
        `Constraints:\n${previewList(scope.constraints)}`,
        `Verify:\n${previewList(scope.verification)}`,
        `Workspaces: ${scope.workspacePolicy.join(", ")}`,
        `Write:\n${previewList(scope.writeScopes.map((s: any) => `${s.type}: ${s.path}`))}`,
        `Deploy:\n${previewList(scope.deploymentTargets.map((s: any) => `${s.type}: ${s.path}`))}`,
      ].join("\n\n");
      const approved = await confirmApproval(ctx, "Authorize implementation scope?", summary, {
        signal: options.signal,
        choices: ["Cancel", "Approve"],
      });
      return approved && !options.signal?.aborted && (!ready || ready());
    },
  });
  const selectedGrant = async (ctx: ExtensionContext, workspace = "project") => {
    const key = projectKey(ctx.cwd), sessionId = sessionIdOf(ctx), selection = getSelection(key, sessionId);
    if (!selection) throw new Error("No active plan or task authorization for this project");
    const manager = grantManager();
    const current = await manager.status({ key: selection.key });
    if (!current?.scope) throw new Error("No active authorization");
    // A linked worktree of the same repository maps its actual paths back to the
    // approved root; the frozen snapshot stays the only authority either way.
    if (!projectMatches(ctx.cwd, current.scope.projectRoot)) throw new Error("Authorization project mismatch");
    const policyWorkspace = workspace === "worktree" || projectRoot(ctx.cwd) !== current.scope.projectRoot
      ? "worktree" : "project";
    const record = await manager.active({ key: selection.key }, current.scope.projectRoot, policyWorkspace);
    if (record.decisionId !== selection.decisionId || record.digest !== selection.digest ||
        record.familyReference.key !== selection.familyKey || record.scope.kind !== selection.scopeKind) throw new Error("Selected authorization changed; select the approved scope again");
    try { await claimController(selection.familyKey, sessionId); }
    catch (error) { throw new Error(`Selected authorization is controlled by another live session or writer: ${error instanceof Error ? error.message : String(error)}`); }
    return { root: record.scope.projectRoot, sessionId, selection, manager, record };
  };
  const taskAuthorization = createTaskAuthorization({
    confirm: async () => true,
    identity: (root: string) => {
      const checkout = checkoutIdentity(root);
      if (checkout.kind === "unknown") throw new Error("Task checkout identity is unavailable");
      return {
        branch: branchToken,
        mode: parentMode,
        checkout,
      };
    },
  });
  const ticketSelections = new WeakMap<object, GrantSelection>();
  const ticketGrants = new WeakMap<object, any>();
  const requestTaskAuthorization = async (
    ctx: ExtensionContext,
    request: any,
    signal: AbortSignal | undefined,
  ) => {
    const active = await selectedGrant(ctx, request.workspace);
    if (!projectMatches(request.root, active.record.scope.projectRoot)) throw new Error("Implementer source project does not match the selected authorization");
    const ticket = await taskAuthorization.request(request, { signal });
    ticketSelections.set(ticket, active.selection);
    ticketGrants.set(ticket, active.record);
    return ticket;
  };
  const checkTicketGrant = async (ctx: ExtensionContext, ticket: object, workspace: string) => {
    const active = await selectedGrant(ctx, workspace);
    if (JSON.stringify(active.selection) !== JSON.stringify(ticketSelections.get(ticket))) throw new Error("Authorization changed before dispatch");
  };
  const planGrantFor = (ticket: object | undefined, workspace: PreparedWorkspace) => {
    if (!ticket) return undefined;
    const record = ticketGrants.get(ticket);
    if (!record) throw new Error("Selected authorization is unavailable before dispatch");
    return createPlanGrant(record, workspace, grantStore());
  };
  const ticketGrantFamily = (ticket: object | undefined) => ticket ? ticketGrants.get(ticket)?.familyReference?.key : undefined;
  const parentTasks = new ParentTaskCoordinator({
    getJobSnapshot,
    interruptJob,
    abortJob,
    onFence: () => invalidateOperation(),
    ...waitObserverOverrides.parentTask,
  });
  let parentTaskGeneration = 0;
  const ensureParentTask = (ctx: ExtensionContext, fresh = false) => {
    const sessionId = ctx.sessionManager.getSessionId?.() ?? "unknown-session";
    const current = parentTasks.task();
    if (!current || current.state === "stopped" || current.state === "completed") {
      parentTaskGeneration += 1;
      return parentTasks.begin(`${sessionId}:${parentTaskGeneration}:${process.pid}`);
    }
    // Steering/progress and a new user message cannot replace residual owned
    // work, including an unconfirmed stop that still retains protection.
    return current;
  };
  const parentOwner = (ctx: ExtensionContext) => {
    const task = ensureParentTask(ctx);
    const parentStartToken = procStartToken(process.pid);
    if (!parentStartToken) throw new Error("Parent process identity is unavailable");
    return {
      version: 1 as const,
      parentTaskId: task.id,
      parentPid: process.pid,
      parentStartToken,
      sessionId: ctx.sessionManager.getSessionId?.() ?? "unknown-session",
      branchId: branchToken,
    };
  };
  const readWaitSnapshots = waitObserverOverrides.snapshots ??
    ((jobIds: string[]) => Promise.all(jobIds.map((id) => getJobSnapshot(id))));
  // Detached wait observation is retired. Persisted wake registrations remain
  // historical receipts that never manufacture a fresh model turn.
  const parentTaskView = new ParentTaskView({
    createWidget: (lines: string[]) => (_tui: unknown, theme: any) => ({
      render(width: number) {
        return lines.map((line, index) => {
          const styled = index === 0 ? theme.fg("accent", theme.bold(line))
            : /unconfirmed|needs approval|status unknown/.test(line) ? theme.fg("warning", line)
            : line.startsWith("  +") ? theme.fg("dim", line)
            : theme.fg("dim", line.slice(0, 15)) + line.slice(15);
          return truncateToWidth(styled, Math.max(0, width));
        });
      },
      invalidate() {},
    }),
  });
  const branchFence = createBranchFence({
    getBranch: () => activeSessionManager?.getBranch() ?? [],
    getSessionId: () => activeSessionManager?.getSessionId?.() ?? "",
    getBranchToken: () => branchToken,
  });
  const bindSessionBranch = (ctx: ExtensionContext, resetBranch = false) => {
    const sessionManager = ctx.sessionManager;
    if (!sessionManager) return branchToken;
    const changed = activeSessionManager !== sessionManager;
    activeSessionManager = sessionManager;
    if (resetBranch || changed || branchToken === "unbound") {
      branchGeneration += 1;
      branchToken = `${sessionManager.getSessionId?.() ?? "unknown-session"}:${branchGeneration}`;
    }
    return branchToken;
  };
  pi.on("before_agent_start", (event, ctx) => {
    bindSessionBranch(ctx);
    if (event.messageType === "user") ensureParentTask(ctx, true);
  });
  pi.on("agent_start", (_event, ctx) => {
    ensureParentTask(ctx);
  });
  pi.on("session_start", (_event, ctx) => {
    admitExaMcp = captureExaMcpAdmission(pi, getAgentDir(), ctx);
    invalidateOperation();
    bindSessionBranch(ctx, true);
  });
  pi.on("session_before_switch", (_event, ctx) => {
    // A switch the user cancels must not stop owned work; the confirmed
    // transition stops it in session_tree instead.
    invalidateOperation();
    bindSessionBranch(ctx, true);
  });
  pi.on("session_before_fork", (_event, ctx) => {
    invalidateOperation();
    bindSessionBranch(ctx, true);
  });
  pi.on("session_before_tree", (_event, ctx) => {
    invalidateOperation();
    bindSessionBranch(ctx, true);
  });
  pi.on("session_shutdown", async (_event, ctx) => {
    admitExaMcp = undefined;
    const task = parentTasks.task();
    const result = await parentTasks.stop("session shutdown");
    if (task && parentTasks.hasOwnedWork(task)) parentTaskView.finish(ctx, task, result);
    invalidateOperation();
    bindSessionBranch(ctx, true);
    // Ending this session releases execution-controller ownership. Releasing
    // the controller lease is not a grant revocation: a later session can
    // reuse the still-active grant without a new decision.
    for (const key of [...controllerLeases.keys()]) await releaseController(key);
  });
  pi.on("session_tree", async (_event, ctx) => {
    const task = parentTasks.task();
    const result = await parentTasks.stop("confirmed session tree change");
    if (task && parentTasks.hasOwnedWork(task)) parentTaskView.finish(ctx, task, result);
    invalidateOperation();
    for (const key of [...controllerLeases.keys()]) await releaseController(key);
    bindSessionBranch(ctx, true);
  });
  pi.on("context", (event) => {
    const messages = removeRetiredGoalReminders(event.messages);
    return messages.length === event.messages.length ? undefined : { messages };
  });

  // turn_end is still inside Agent.activeRun. Holding agent_before_settle would
  // keep the UI busy after that run's abort controller has already disappeared.
  pi.on("turn_end", async (event, ctx) => {
    const message = event.message;
    if (message.role !== "assistant" || !Array.isArray(message.content) ||
        message.stopReason === "error" || message.stopReason === "aborted" ||
        event.outcome === "aborted" || event.outcome === "error" || event.continue ||
        message.content.some((part) => part.type === "toolCall")) return;
    const task = parentTasks.task();
    if (!task || task.state !== "running" || !parentTasks.hasOwnedWork(task) ||
        event.context?.pendingMessages?.length || ctx.hasPendingMessages()) return;
    const signal = ctx.signal;
    try {
      const snapshots = await parentTasks.snapshots();
      if (!parentTasks.hasActiveChildren(snapshots, task) || ctx.hasPendingMessages()) return;
      if (!snapshots.some(isExecutionActive)) {
        parentTaskView.update(ctx, task, snapshots);
        await parentTasks.waitForPending(task, signal);
        if (parentTasks.task() !== task || task.state !== "running") return;
        parentTaskView.update(ctx, task, await parentTasks.snapshots());
        // A boundary continuation after a plain answer requires runnable input;
        // a bare continue flag is invalid in Pi's turn_end contract.
        return {
          entries: [{
            type: "custom_message",
            customType: "multi-agent-parent-task",
            content: "Child launch preparation changed; inspect the owned tasks and continue the original request.",
            display: true,
            details: { parentTaskId: task.id, pendingLaunches: task.pending.size },
          }],
          continue: !ctx.hasPendingMessages(),
        };
      }
      const active = snapshots.filter(isExecutionActive);
      const observation = await parentTasks.waitForEvent({
        jobIds: active.map((snapshot) => snapshot.job.id),
        initialSnapshots: active,
        refresh: (ids: string[]) => Promise.all(ids.map((id) => parentTasks.readSnapshot(id))),
        signal,
        onUpdate: (next: JobSnapshot[]) => {
          parentTaskView.update(ctx, task, parentTasks.mergeSnapshots(next, task));
        },
      });
      if (signal?.aborted) throw new Error("Parent task stopped");
      parentTaskView.update(ctx, task, parentTasks.mergeSnapshots(observation.snapshots, task));
      const deliveries = await completedResultDeliveries(observation.snapshots, ctx.sessionManager.getBranch());
      if (signal?.aborted) throw new Error("Parent task stopped");
      return {
        entries: [{
          type: "custom_message",
          customType: "multi-agent-parent-task",
          content: [formatObservationResult(observation.snapshots, observation), ...deliveries.map((item) => item.text)].join("\n\n"),
          display: true,
          details: { parentTaskId: task.id, observation, deliveredCompletedJobIds: deliveries.map((item) => item.jobId) },
        }],
        continue: !ctx.hasPendingMessages(),
      };
    } catch (error) {
      if (signal?.aborted) {
        const result = await parentTasks.stop("parent run aborted");
        parentTaskView.finish(ctx, task, result);
        return;
      }
      if (task.state !== "running") return;
      throw error;
    }
  });

  pi.on("agent_before_settle", async (event, ctx) => {
    if (event.outcome !== "error") return;
    const task = parentTasks.task();
    if (!task || !parentTasks.hasActiveChildren(await parentTasks.snapshots(), task)) return;
    const result = await parentTasks.stop("parent run failed");
    parentTaskView.finish(ctx, task, result);
  });

  pi.on("agent_settled", async (event, ctx) => {
    const task = parentTasks.task();
    if (event.aborted && task?.state === "running") {
      const result = await parentTasks.stop("parent run aborted");
      parentTaskView.finish(ctx, task, result);
    } else if (task?.state === "running" && task.stopping) {
      parentTaskView.finish(ctx, task, await task.stopping);
    } else if (task?.state === "running") {
      const snapshots = await parentTasks.snapshots();
      if (parentTasks.hasActiveChildren(snapshots, task)) {
        // A settle that raced an active child must not hide it as success.
        parentTaskView.update(ctx, task, snapshots);
      } else if (parentTasks.hasOwnedWork(task)) {
        parentTaskView.finish(ctx, task, parentTasks.complete(snapshots));
      } else {
        // An ordinary turn without delegated children publishes no parent-task
        // UI or completion notice.
        parentTasks.complete(snapshots);
      }
    } else if (task?.state === "unconfirmed") {
      parentTaskView.finish(ctx, task, {
        state: "unconfirmed",
        jobs: await parentTasks.snapshots(),
        unknownJobIds: [],
      });
    }
    invalidateOperation();
    // Legacy persisted waits are intentionally historical only. Normal waits
    // retain their original tool call and no longer reactivate an idle run.
  });

  // A cleaned or removed job must not lock the parent, while a failed lookup
  // (which may be unrelated) must not clear a genuinely active job: the policy
  // module refreshes retained jobs and keeps the last known state on errors.
  const resolveParentGuardJob = async (
    reference: string,
  ): Promise<JobSnapshot | undefined> => {
    try {
      return await getJobSnapshot(reference);
    } catch (error) {
      if (
        error instanceof Error &&
        error.message.startsWith("Unknown subagent job:")
      ) {
        return undefined;
      }
      throw error;
    }
  };

  pi.on("tool_call", (event, ctx) =>
    evaluateParentToolCall(event, {
      branch: ctx.sessionManager.getBranch(),
      cwd: ctx.cwd,
      mode: parentMode,
      resolveJob: resolveParentGuardJob,
      authorizeExaMcp: (name: string) => admitExaMcp?.(name, ctx),
      authorizeParent: async (event: any, cwd: string) => {
        try {
          const active = await selectedGrant(ctx);
          const actualRoot = projectRoot(cwd);
          const target = validateAuthorizationPath(path.resolve(cwd, event.input.path));
          const mapped = actualRoot !== active.root && pathInsideOrEqual(actualRoot, target)
            ? path.join(active.root, path.relative(actualRoot, target)) : target;
          const record = await active.manager.admitReference({ key: active.selection.key }, active.root, {
            tool: event.toolName, path: mapped, workspace: actualRoot === active.root ? "project" : "worktree",
          });
          return record.decisionId === active.selection.decisionId && record.digest === active.selection.digest;
        } catch { return false; }
      },
    }),
  );
  pi.on("tool_result", (event, ctx) => {
    const advisory = parentExplorationAdvisory(event, {
      branch: ctx.sessionManager.getBranch(),
      cwd: ctx.cwd,
      mode: parentMode,
      explorationBudget,
    });
    if (!advisory) return;
    return {
      content: [...event.content, { type: "text" as const, text: advisory }],
      structuredContent: event.structuredContent,
    };
  });

  pi.registerCommand("agent-mode", {
    description: "Show or set the session-local parent delegation guard mode",
    async handler(args, ctx) {
      const requested = args.trim();
      if (!requested) {
        ctx.ui.notify(
          `Parent agent mode: ${parentMode}. Use /agent-mode strict or /agent-mode direct.`,
          "info",
        );
        return;
      }
      if (requested !== "strict" && requested !== "direct") {
        ctx.ui.notify(
          "Usage: /agent-mode <strict|direct>",
          "warning",
        );
        return;
      }
      parentMode = requested;
      invalidateOperation();
      ctx.ui.notify(
        `Parent agent mode set to ${parentMode}. Pending operation tickets were cleared; persistent scope grants are unchanged.`,
        parentMode === "direct" ? "warning" : "info",
      );
    },
  });

  const executeStartup = async (
    shape: StartupShape,
    rawParams: StartupParams,
    signal: AbortSignal | undefined,
    onUpdate: any,
    ctx: ExtensionContext,
  ) => {
    bindSessionBranch(ctx);
    const manyInput = rawParams as { tasks?: unknown };
    if (shape.many && !Array.isArray(manyInput.tasks)) {
      throw new Error("This startup tool requires a tasks array");
    }
    const taskInputs = shape.many
      ? manyInput.tasks as StartupTaskParams[]
      : [rawParams as StartupTaskParams];
    if (taskInputs.length < 1 || taskInputs.length > MAX_PARALLEL) {
      throw new Error(
        `Parallel startup supports one or two tasks (maximum ${MAX_PARALLEL})`,
      );
    }
    const tasks = taskInputs.map((input) => {
      if (Object.prototype.hasOwnProperty.call(input, "goalBinding")) {
        throw new Error("Startup tools do not accept goalBinding");
      }
      return normalizeTask(input);
    });
    if (
      shape.many &&
      tasks.some((task) => requiresSingleDispatch(task.agent))
    ) {
      throw new Error(
        "Feasibility and implementer roles require single-task startup",
      );
    }
    for (const task of tasks) {
      if (task.agent === "implementer") {
        assertImplementerTaskSafe(task.task);
      }
    }
    if (
      tasks.some((task) => task.agent === "feasibility") &&
      (await startup.hasActiveFeasibilityJob())
    ) {
      throw new Error("A feasibility experiment is already running");
    }
    const parentTask = ensureParentTask(ctx);
    const parentLaunchTokens = new Map<DelegatedTask, string>();
    for (const task of tasks) {
      parentLaunchTokens.set(task, parentTasks.registerPending({ role: task.agent, summary: task.summary }));
    }
    try {

    const launchItems: Array<{
      task: DelegatedTask;
      config: AgentConfig;
      model: string;
      authorizationRoot?: string;
      authorizationPlan?: string;
      authorizationContext?: Record<string, unknown>;
      authorizationTicket?: object;
      parentToken: string;
    }> = [];
    for (const task of tasks) {
      const config = startup.findAgent(task.agent);
      if (!config) {
        throw new Error(
          `Agent definition not found for ${task.agent} in ~/.pi/agent/agents`,
        );
      }
      const model = resolveModel(task, config.model, ctx.model);
      await confirmWorktree(task, ctx.cwd, ctx.hasUI, (title, message) =>
        confirmApproval(ctx, title, message, { signal }),
      );
      let authorizationRoot: string | undefined;
      let authorizationPlan: string | undefined;
      let authorizationContext: Record<string, unknown> | undefined;
      let authorizationTicket: object | undefined;
      if (task.workspace === "project" || task.workspace === "worktree") {
        const git = await inspectGitState(ctx.cwd);
        if (!git) {
          throw new Error(`${task.workspace === "project" ? "Project" : "Worktree"} mode requires a Git repository`);
        }
        authorizationRoot = git.repoRoot;
        authorizationPlan = task.workspace === "project" ? "project" : "new-worktree";
        authorizationContext = {
          summary: task.summary,
          thinking: task.thinking ?? "default",
          repository: git.repoRoot,
          cwd: await fs.promises.realpath(ctx.cwd),
          writableRoot: task.workspace === "project"
            ? git.repoRoot
            : "new isolated worktree under the system temporary directory (not the source checkout)",
          workspacePlan: authorizationPlan,
          gitStatus: git.status
            ? git.status.split("\n").slice(0, 12).join("\n")
            : "(clean working tree)",
        };
        if (task.agent === "implementer") authorizationTicket = await requestTaskAuthorization(ctx, {
          kind: "launch",
          task: task.task,
          root: authorizationRoot,
          model,
          role: task.agent,
          workspace: task.workspace,
          context: authorizationContext,
        }, signal);
        // Associate the pending launch with its trusted family so whole-work
        // completion blocks on this implementation and not on other work.
        if (authorizationTicket) parentTasks.associatePending(parentLaunchTokens.get(task)!, { family: ticketGrantFamily(authorizationTicket), role: task.agent });
      }
      launchItems.push({
        task,
        config,
        model,
        authorizationRoot,
        authorizationPlan,
        authorizationContext,
        authorizationTicket,
        parentToken: parentLaunchTokens.get(task)!,
      });
    }

    const jobs: JobSnapshot[] = [];
    const failures: string[] = [];
    const notes: string[] = [];
    for (const item of launchItems) {
      const jobId = createJobId();
      const dispatchedTask = item.task;
      let workspace: PreparedWorkspace | undefined;
      let feasibilityLease: LeaseHandle | undefined;
      let implementerLeases: LeaseHandle[] | undefined;
      const handoff = createLaunchHandoff(startup);
      const currentAuthorization = (prepared: boolean) => {
        return {
          kind: "launch",
          task: dispatchedTask.task,
          root: prepared && item.task.workspace === "project"
            ? workspace!.writableRoot!
            : item.authorizationRoot!,
          model: item.model,
          role: dispatchedTask.agent,
          workspace: dispatchedTask.workspace,
          context: {
            ...item.authorizationContext,
            cwd: fs.realpathSync(prepared && item.task.workspace === "project" ? workspace!.cwd : ctx.cwd),
          },
        };
      };
      const beforeDispatch = async () => {
        parentTasks.assertDispatch(item.parentToken);
        if (!item.authorizationRoot) return;
        if (signal?.aborted) throw new Error("Task authorization cancelled");
        if (!workspace || !item.authorizationRoot || !item.authorizationPlan) {
          throw new Error("Prepared workspace is unavailable before dispatch");
        }
        assertPreparedWorkspaceRoot(
          workspace,
          item.task.workspace,
          item.authorizationRoot,
          item.authorizationPlan,
          item.authorizationContext!.cwd as string,
        );
        if (signal?.aborted) throw new Error("Task authorization cancelled");
        if (item.authorizationTicket) {
          await checkTicketGrant(ctx, item.authorizationTicket, item.task.workspace);
          taskAuthorization.consume(item.authorizationTicket, currentAuthorization(true));
        }
      };
      try {
        if (item.task.agent === "feasibility") {
          feasibilityLease = await startup.acquireFeasibilityLease(jobId, signal);
        }
        if (item.authorizationTicket) {
          await checkTicketGrant(ctx, item.authorizationTicket, item.task.workspace);
          taskAuthorization.validate(item.authorizationTicket, currentAuthorization(false));
        }
        workspace = await startup.prepareWorkspace(
          item.task.workspace,
          ctx.cwd,
          item.task.task,
          signal,
          jobId,
        );
        if (item.task.agent === "implementer") {
          if (!workspace.writableRoot) {
            throw new Error(
              "Implementer project workspace has no writable root",
            );
          }
          implementerLeases = await startup.acquireImplementerLeases(
            workspace.writableRoot,
            jobId,
            signal,
          );
        }

        const snapshot = await handoff.start({
          id: jobId,
          config: item.config,
          task: dispatchedTask,
          model: item.model,
          workspace,
          feasibilityLease,
          implementerLeases,
          guardPath: GUARD_PATH,
          parentOwner: parentOwner(ctx),
          planGrant: planGrantFor(item.authorizationTicket, workspace),
          beforeDispatch,
        });
        jobs.push(snapshot);
        parentTasks.commit(item.parentToken, snapshot);
        if (snapshot.job.state === "failed") {
          failures.push(
            `${item.task.agent} (${jobId}): ${snapshot.job.errorMessage ?? "startup failed"}`,
          );
        }
        onUpdate?.({
          content: [
            { type: "text", text: `Created ${snapshotLine(snapshot)}` },
          ],
          details: details("start", [...jobs], {
            failures: [...failures],
            notes: [...notes],
          }),
        });
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        failures.push(`${item.task.agent} (${jobId}): ${reason}`);
        if (item.authorizationTicket) {
          taskAuthorization.discard(item.authorizationTicket);
        }
        parentTasks.releasePending(item.parentToken);
        const releaseErrors = await handoff.releaseIfUnstarted({ workspace, implementerLeases, feasibilityLease });
        for (const releaseError of releaseErrors) {
          failures.push(
            `${item.task.agent}: lease release failed: ${releaseError instanceof Error ? releaseError.message : String(releaseError)}`,
          );
        }
        if (workspace?.record) {
          const owner = await startup.findJobUsingWorkspace(workspace.record.id);
          if (!owner) {
            try {
              await startup.cleanupWorkspace(workspace.record.id, {
                canRecoverLease: async () => !handoff.handedOff,
              });
            } catch (cleanupError) {
              const cleanupReason = cleanupError instanceof Error
                ? cleanupError.message
                : String(cleanupError);
              failures.push(
                `${item.task.agent}: failed to clean unowned workspace: ${cleanupReason}`,
              );
            }
          }
        }
      }
    }
    if (jobs.length === 0) {
      throw new Error(`No subagent jobs were started: ${failures.join("; ")}`);
    }
    const text = [
      "Created persistent subagent job(s):",
      ...jobs.map((snapshot) => snapshotLine(snapshot)),
      ...(failures.length
        ? ["", "Startup failures:", ...failures.map((failure) => `- ${failure}`)]
        : []),
      ...(notes.length
        ? ["", "Notes:", ...notes.map((note) => `- ${note}`)]
        : []),
      "",
      "Observe with subagent action=wait or wait_many without waitSeconds for normal waits; use explicit windows only for diagnostics.",
    ].join("\n");
    return {
      content: [{ type: "text" as const, text }],
      details: details("start", jobs, { failures, notes }),
    };
    } finally {
      for (const token of parentLaunchTokens.values()) parentTasks.releasePending(token);
    }
  };

  const registerStartupTool = (options: {
    name: string;
    label: string;
    description: string;
    parameters: unknown;
    shape: StartupShape;
  }) => {
    pi.registerTool({
      name: options.name,
      label: options.label,
      description: options.description,
      promptSnippet: "Start a persistent background subagent with a fixed request shape",
      executionMode: "sequential",
      promptGuidelines: [
        "Use subagent_start for one fresh task and subagent_start_many for one or two fresh read-only tasks.",
        "For an owned completed scout/research, reviewer/research or implementer/project source, use the single-task subagent_followup tool. Implementers require the selected active scope grant. Follow-ups inherit the verified frozen source model, thinking and workspace.",
        "Every fresh startup task requires an explicit model and one-line summary. Omit thinking to keep the selected model default.",
        "While an owned RPC scout/research job is running, use subagent_send with jobId, stable messageId and message. It supplements the frozen task; ACK is not processing.",
        "Do not put top-level single-task fields on a many-task tool.",
        "Do not ask a subagent to invoke another agent.",
      ],
      parameters: options.parameters as any,
      prepareArguments(args) {
        return prepareStartupArguments(args, options.shape.many);
      },
      async execute(_toolCallId, rawParams, signal, onUpdate, ctx) {
        return executeStartup(
          options.shape,
          rawParams as StartupParams,
          signal,
          onUpdate,
          ctx,
        );
      },
      renderCall(args, theme) {
        const tasks = options.shape.many ? args.tasks ?? [] : [args];
        let text = `${theme.fg("toolTitle", theme.bold(options.name))}`;
        if (options.shape.many) text += ` parallel (${tasks.length})`;
        for (const task of tasks) {
          const workspace = task.workspace ??
            (task.agent === "implementer" ? "project" : "research");
          text += `\n  ${theme.fg("accent", task.agent ?? "?")} [${workspace}]${task.summary ? ` ${theme.fg("dim", `"${task.summary}"`)}` : ""}`;
        }
        return new Text(text, 0, 0);
      },
      renderResult(result) {
        const info = result.details as SubagentDetails | undefined;
        const content = result.content[0];
        if (!info?.jobs.length) {
          return new Text(
            content?.type === "text" ? content.text : "(no output)",
            0,
            0,
          );
        }
        return new Text(info.jobs.map(snapshotLine).join("\n"), 0, 0);
      },
    });
  };

  registerStartupTool({
    name: START_TOOL_NAMES[0],
    label: "Start Subagent",
    description:
      "Start one persistent subagent with an explicit model.",
    parameters: SubagentStartParams,
    shape: { many: false },
  });
  registerStartupTool({
    name: START_TOOL_NAMES[1],
    label: "Start Many Subagents",
    description:
      "Start one or two parallel read-only scout or reviewer subagents.",
    parameters: SubagentStartManyParams,
    shape: { many: true },
  });

  pi.registerTool({
    name: "subagent_interrupt",
    label: "Interrupt Subagent",
    description: "Request cooperative interruption of an owned capable job of any role. Receipt distinguishes request, idle acknowledgement, verified stop and unconfirmed execution. Partial work remains on disk; no resume is performed.",
    executionMode: "sequential",
    parameters: Type.Object({ jobId: Type.String({ minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9][A-Za-z0-9-]*$" }) }, { additionalProperties: false }),
    promptGuidelines: ["Use only jobId. Acknowledgement is not process-stop proof. Unconfirmed execution retains protection; explicit subagent abort remains the termination fallback."],
    async execute(_toolCallId, input, signal, _onUpdate, ctx) {
      if (!input || Object.keys(input).some(key => key !== "jobId") || typeof input.jobId !== "string" ||
          !/^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/.test(input.jobId)) throw new Error("Invalid fixed interrupt request");
      bindSessionBranch(ctx);
      const captured = branchFence.capture();
      const manager = ctx.sessionManager;
      const assertOwned = () => {
        if (manager !== activeSessionManager || signal?.aborted) throw new Error("Interrupt branch changed or request aborted");
        const branch = branchFence.assertCurrent(captured);
        const matches = [...collectBranchDelegation(branch).startedJobIds].filter(id => id.startsWith(input.jobId));
        if (matches.length !== 1) throw new Error("Interrupt source must be uniquely owned by this branch's retained launch result");
        return matches[0] as string;
      };
      const id = assertOwned();
      const receipt = await interruptJob(id, () => { if (assertOwned() !== id) throw new Error("Interrupt ownership changed"); });
      return { content: [{ type: "text" as const, text: `Interrupt ${id}: ${receipt.state}${receipt.reason ? `; ${receipt.reason}` : ""}` }], details: { jobId: id, receipt } };
    },
  });

  pi.registerTool({
    name: "subagent_send",
    label: "Send Scout Message",
    description: "Durably admit a supplemental message to an owned running RPC scout/research job. Accepted, delivered and processed are distinct runtime receipts; authority is unchanged.",
    executionMode: "sequential",
    parameters: SendParams,
    promptGuidelines: [
      "Use a stable messageId for retries. An identical retry only observes the existing receipt, even after close; a conflicting body rejects.",
      "Messages supplement the frozen task. Processing waits for a valid tool/turn boundary and does not prove semantic obedience. Use completed follow-up tools after a job ends.",
    ],
    async execute(_toolCallId, input, signal, _onUpdate, ctx) {
      if (!input || Object.keys(input).some(key => !["jobId", "messageId", "message"].includes(key)) ||
          typeof input.jobId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/.test(input.jobId)) throw new Error("Invalid fixed send request");
      bindSessionBranch(ctx);
      const captured = branchFence.capture();
      const manager = ctx.sessionManager;
      const assertOwned = () => {
        if (manager !== activeSessionManager || signal?.aborted) throw new Error("Message branch changed or request aborted");
        const branch = branchFence.assertCurrent(captured);
        const matches = [...collectBranchDelegation(branch).startedJobIds].filter(id => id.startsWith(input.jobId));
        if (matches.length !== 1) throw new Error("Message source must be uniquely owned by this branch's retained launch result");
        return matches[0] as string;
      };
      const id = assertOwned();
      const source = readMessageSource(id);
      const receipt = await sendJobMessage(source, input, (current, retry) => {
        if (assertOwned() !== id) throw new Error("Message source ownership changed");
        if (!retry && current.goalBinding !== undefined) {
          throw new Error("New messages to a legacy goal-bound job are unavailable");
        }
        return { parentSessionId: manager.getSessionId(), jobId: id,
          ...(current.goalBinding ? { goalId: current.goalBinding.goalId, goalRevision: current.goalBinding.goalRevision, requirementIds: current.goalBinding.requirementIds } : {}) };
      });
      return { content: [{ type: "text" as const, text: `Message ${receipt.messageId}: ${receipt.progress}${receipt.outcome ? `; ${receipt.outcome}` : ""}` }],
        details: { jobId: id, receipt } };
    },
  });

  for (const kind of ["followup", "resume"] as const) {
    const followup = kind === "followup";
    const readSource = followup ? readFollowupSource : readResumeSource;
    const operation = followup ? "Follow-up" : "Resume";
    pi.registerTool({
      name: `subagent_${kind}`,
      label: followup ? "Follow Up Subagent" : "Resume Interrupted Subagent",
      description: followup
        ? "Fork one owned completed scout/research, reviewer/research or implementer/project job with a fresh task. Implementers need an active scope grant. Inherit exact role, model, thinking and current workspace; preserve source history and results."
        : "Fork an owned, confirmed interrupted job into a new execution with a fresh task. Implementers need an active scope grant. Derive exact role, model, thinking and existing workspace from verified source records. Never replay historical tools or restore process memory.",
      executionMode: "sequential",
      parameters: (followup ? FollowupParams : ResumeParams) as any,
      promptGuidelines: [
        followup ? "Supply only source jobId, fresh task and summary. New completed reviewer/implementer sources require verified normal completion, inactive execution and complete paired history. Legacy completed scouts remain supported."
          : "Supply only source jobId, fresh task and summary. Resume requires retained current-branch launch ownership, confirmed stopped execution and complete paired history.",
        "Partial workspace changes remain. Reinspect current files and rerun relevant verification; use an active scope grant for implementer work.",
      ],
      async execute(_toolCallId, input: any, signal, _onUpdate, ctx) {
        const allowed = new Set(["jobId", "task", "summary"]);
        if (!input || Object.keys(input).some(key => !allowed.has(key)) ||
            typeof input.jobId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/.test(input.jobId) ||
            typeof input.task !== "string" || !input.task.trim() || typeof input.summary !== "string" || !input.summary.trim()) throw new Error(`Invalid fixed ${kind} request`);
        bindSessionBranch(ctx);
        ensureParentTask(ctx);
        const parentToken = parentTasks.registerPending({ role: "continuation", summary: input.summary });
        try {
        const captured = branchFence.capture();
        const manager = ctx.sessionManager;
        const assertOwned = () => {
          if (manager !== activeSessionManager || signal?.aborted) throw new Error(`${operation} branch changed or request aborted`);
          const branch = branchFence.assertCurrent(captured);
          const matches = [...collectBranchDelegation(branch).startedJobIds].filter(id => id.startsWith(input.jobId));
          if (matches.length !== 1) throw new Error(`${operation} source must be uniquely owned by a current-branch retained launch result`);
          return matches[0] as string;
        };
        const id = assertOwned();
        const source = await readSource(id);
        const task = normalizeTask({ agent: source.snapshot.job.agent, workspace: source.snapshot.job.mode,
          task: input.task, summary: input.summary, model: source.model, thinking: source.thinking });
        if (task.agent === "implementer") assertImplementerTaskSafe(task.task);
        const assertModel = () => {
          const model = ctx.modelRegistry?.find(source.provider, source.modelId);
          if (!model || model.provider !== source.provider || model.id !== source.modelId ||
              !getSupportedThinkingLevels(model).includes(source.thinking)) throw new Error(`Exact ${kind} model/thinking is unavailable or unsupported`);
        };
        assertModel();
        const config = startup.findAgent(task.agent);
        if (!config) throw new Error(`${operation} role definition is unavailable`);
        const gatedWorkspace = task.workspace === "project" || task.workspace === "worktree";
        const authorizationRoot = task.workspace === "project"
          ? source.snapshot.job.sourceRoot
          : task.workspace === "worktree"
            ? source.snapshot.job.workspace?.path
            : undefined;
        const workspacePlan = task.workspace === "project"
          ? "project"
          : task.workspace === "worktree"
            ? "existing-worktree"
            : undefined;
        if (gatedWorkspace && (typeof authorizationRoot !== "string" || !path.isAbsolute(authorizationRoot))) {
          throw new Error(`${operation} ${task.workspace} writable root metadata is unavailable`);
        }
        const dispatchedTask: DelegatedTask = task;
        const authorizationContext = gatedWorkspace
          ? {
              summary: task.summary,
              thinking: task.thinking ?? "default",
              sourceJobId: source.snapshot.job.id,
              repository: source.snapshot.job.sourceRoot,
              cwd: source.snapshot.job.cwd,
              writableRoot: authorizationRoot,
              workspacePlan,
            }
          : undefined;
        const buildAuthorization = (
          current: Awaited<ReturnType<typeof readSource>>,
          actualCwd = current.snapshot.job.cwd,
        ) => ({
          kind: followup ? "followup" : "resume",
          task: dispatchedTask.task,
          root: authorizationRoot!,
          model: source.model,
          role: dispatchedTask.agent,
          workspace: dispatchedTask.workspace,
          context: {
            ...authorizationContext,
            cwd: fs.realpathSync(actualCwd),
            sourceFingerprint: current.fingerprint,
          },
        });
        const authorizationTicket = task.agent === "implementer"
          ? await requestTaskAuthorization(ctx, buildAuthorization(source), signal)
          : undefined;
        if (authorizationTicket) parentTasks.associatePending(parentToken, { family: ticketGrantFamily(authorizationTicket), role: task.agent });
        const jobId = createJobId();
        let workspace: PreparedWorkspace | undefined;
        let feasibilityLease: LeaseHandle | undefined;
        let implementerLeases: LeaseHandle[] | undefined;
        const handoff = createLaunchHandoff(startup);
        let dispatchError: unknown;
        const checkCurrent = async () => {
          const current = await readSource(id);
          if (current.fingerprint !== source.fingerprint) throw new Error(`${operation} source or current workspace changed before dispatch`);
          assertOwned();
          assertModel();
          assertResumeLaunchLeases([feasibilityLease, ...(implementerLeases ?? []), workspace?.lease].filter(Boolean) as LeaseHandle[], jobId);
          return current;
        };
        const preflight = async () => { await checkCurrent(); };
        const beforeDispatch = async () => {
          parentTasks.assertDispatch(parentToken);
          try {
            if (signal?.aborted) throw new Error(`${operation} request aborted`);
            const current = await checkCurrent();
            if (gatedWorkspace) {
              if (!workspace || !authorizationRoot || !workspacePlan) {
                throw new Error(`${operation} prepared workspace is unavailable before dispatch`);
              }
              assertPreparedWorkspaceRoot(workspace, dispatchedTask.workspace, authorizationRoot, workspacePlan, source.snapshot.job.cwd);
              if (signal?.aborted) throw new Error(`${operation} request aborted`);
              if (authorizationTicket) {
                await checkTicketGrant(ctx, authorizationTicket, task.workspace);
                taskAuthorization.consume(authorizationTicket, buildAuthorization(current, workspace.cwd));
              }
            }
          } catch (error) { dispatchError = error; throw error; }
        };
        try {
          await preflight();
          if (task.agent === "feasibility") feasibilityLease = await startup.acquireFeasibilityLease(jobId, signal, true);
          if (authorizationTicket) {
            const current = await checkCurrent();
            await checkTicketGrant(ctx, authorizationTicket, task.workspace);
            taskAuthorization.validate(authorizationTicket, buildAuthorization(current));
          }
          // Legacy scout follow-up retains its historical workspace eligibility.
          workspace = followup && task.agent === "scout"
            ? { mode: "research", cwd: source.snapshot.job.cwd, sourceRoot: source.snapshot.job.sourceRoot }
            : await borrowResumeWorkspace(source.snapshot.job, jobId, signal);
          if (task.agent === "implementer") implementerLeases = await startup.acquireImplementerLeases(workspace.writableRoot!, jobId, signal, 0, true);
          else if (task.workspace === "worktree") implementerLeases = [await acquireResumeWorktreeLease(workspace.writableRoot!, jobId, signal)];
          const snapshot = await handoff.start({ id: jobId, config, task: dispatchedTask,
            model: source.model, workspace, feasibilityLease, implementerLeases, guardPath: GUARD_PATH,
            parentOwner: parentOwner(ctx), planGrant: planGrantFor(authorizationTicket, workspace),
            ...(followup ? { followup: source } : { resume: source }), beforeDispatch });
          if (dispatchError) throw dispatchError;
          parentTasks.commit(parentToken, snapshot);
          // Dispatch commits ownership. Cancellation or branch changes after it must
          // not turn a live job's retained launch receipt into a preflight error.
          const notes: string[] = [];
          return { content: [{ type: "text" as const, text: `Created ${followup ? "follow-up" : "resumed execution"} of ${id}: ${snapshotLine(snapshot)}` }],
            details: details("start", [snapshot], { notes }) };
        } finally {
          // Borrowed workspaces are retained even when preparation fails.
          if (authorizationTicket) taskAuthorization.discard(authorizationTicket);
          if (!handoff.handedOff) {
            parentTasks.releasePending(parentToken);
            const errors = await handoff.releaseIfUnstarted({ workspace, implementerLeases, feasibilityLease });
            if (errors.length) throw new AggregateError(errors, `${operation} preparation resource release failed`);
          }
        }
        } finally {
          parentTasks.releasePending(parentToken);
        }
      },
    });
  }

  pi.registerTool({
    name: "subagent",
    label: "Subagent",
    description: [
      "Observe and control retained persistent scout, feasibility, reviewer, or implementer jobs.",
      "Use subagent_start or subagent_start_many for fresh tasks with an explicit model. For an owned completed scout/research, reviewer/research or implementer/project source, use the single-task subagent_followup tool. Follow-ups inherit the verified frozen source model, thinking and workspace. Implementer follow-ups require an active selected scope grant.",
      "For a confirmed interrupted source with retained current-branch launch ownership and verified stopped execution, use subagent_resume. Resume inherits the verified source model, thinking and workspace.",
      "Use status, wait, wait_many, result, abort, list, authorize, or stats to inspect and control retained jobs.",
      "In persistent TUI/RPC sessions, wait with omitted waitSeconds parks a standalone tool continuation until an event. Explicit waitSeconds and one-shot sessions retain bounded waiting (default 300 seconds). Observation never terminates a child. Completed output is automatically delivered once per active branch. Default running results withhold progress; use result/full only for deliberate diagnostics or rereads.",
      "Default list shows every active job and the five newest finished jobs; history and filters use pages of 20 (limit and offset supported).",
    ].join(" "),
    promptSnippet:
      "Observe and control persistent background subagents",
    executionMode: "sequential",
    promptGuidelines: [
      "Delegate for parallelism, context isolation, or independent review value, not complexity or file count alone. Use a dedicated startup tool: subagent_start for a single task or subagent_start_many for one or two parallel read-only tasks. For an owned completed scout/research, reviewer/research or implementer/project source, use the single-task subagent_followup tool. Keep simple commands, single-file lookups, and narrow tasks direct.",
      "Do not duplicate broad exploration already delegated to a subagent; use subagent action=wait, action=wait_many, or action=result to consume its evidence, and keep parent read/bash for narrow checks, adjudication, and final verification.",
      "For a confirmed interrupted source with retained current-branch launch ownership and verified stopped execution, use subagent_resume. Resume inherits the verified source model, thinking and workspace. Implementers require an active matching scope grant; reinspect partial work and rerun relevant verification.",
      "Every fresh startup task requires an explicit model and a one-line summary. Follow-up tools inherit the verified frozen exact source model. Omit thinking on fresh startup to preserve the selected model default.",
      "Use the implementer agent only with approved scope and an implementation brief including constraints, acceptance criteria, and verification commands; clear small authorized work may use an inline brief. Formal planning depends on material risk, design decisions, or undo cost. Existing explicit task authorization covers routine scoped edits, tests, accepted remediation, and known managed deployment without repeated per-file approval. Clarify missing authorization or material new scope; an audit-only request does not authorize implementation. Follow authoritative AGENTS.md safety and dependency rules.",
      "Proposal or plan discussion never authorizes implementation. Use agent_plan_authorize for a ready local plan or agent_task_authorize for a structured lightweight task; one trusted decision covers the frozen scope until whole-task completion or revocation. Close the whole accepted work with agent_authorization (action complete) instead of asking the user to hand-close finished phases; it can only status/complete/revoke and never approves or widens. Implementer launches, follow-ups and resumes require the selected active project grant. Known shell and Python exploration remains subject to independent security and workspace conflict checks; it is not sandboxed. Parent native file writes require a matching scope. Memory writes retain their independent validation. Stop and ordinary settlement do not revoke scope grants. Running execution and revocation are separate; retain workspace and stop-proof protections. Adjudicate findings before remediation; reviewers remain static and the parent independently verifies final results.",
      "Parent acceptance: the parent independently executes key final acceptance checks on the final working tree, including uncommitted changes, after active writer and reviewer conflicts clear. Child logs are evidence, not parent execution. Unrun required checks remain explicit gaps; avoid repeating full suites without changes or failures.",
      "Post-result exploration receives at most one advisory per user turn after four successful inspection results; it is not a hard limit. Denied calls do not consume the advisory budget.",
      "When wait or status reports a pending approval, use subagent action=authorize for that job; the tool itself asks the user and records a one-shot decision.",
      "For persistent TUI/RPC waits, omit waitSeconds to park the tool-only continuation until an event-driven wake. Explicit finite nonnegative values below 300 seconds, including 0 and fractions, use a 300-second observation deadline; values at or above 300 are preserved. JSON/print one-shot sessions use that fallback when omitted. stallSeconds independently defaults to 600, and 0 disables inactivity. Do not use short waits to narrate progress; follow UI status instead.",
      "Use action=wait_many with one or two retained job IDs to park until a terminal/error, pending approval, changed receipt, or inactivity wake. Explicit finite waits retain the legacy baseline behavior. A completed result is automatically delivered once per active branch as a bounded preview; use action=result with view=full for deliberate diagnostics or rereads.",
      "Use subagent_send for supplemental messages to an owned running RPC scout/research job. Supply only jobId, messageId and message. Stable IDs make identical retries observations, including after close. Accepted means durable admission; delivered means exact user-message correlation; processed means a successful subsequent runtime turn, not semantic obedience. Failed/unknown outcomes retain last-confirmed progress. Do not replay uncertain messages. New messages to legacy-bound running jobs are unavailable.",
      "Use action=stats to inspect unique child usage from this active parent branch. It is separate from footer accounting.",
      "Use subagent action=abort only after inspecting the job and deciding it should be stopped; cancelling a wait does not stop the child.",
      "Use subagent action=list with role to filter retained jobs by delegated role.",
      "Do not ask a subagent to invoke another agent.",
    ],
    parameters: SubagentParams,
    prepareArguments: prepareSubagentArguments,

    async execute(toolCallId, rawParams, signal, onUpdate, ctx) {
      const params = rawParams as SubagentParamsType;
      const action = params.action;
      bindSessionBranch(ctx);

      const normalPersistentWait =
        (action === "wait" || action === "wait_many") &&
        params.waitSeconds === undefined &&
        (ctx.mode === "tui" || ctx.mode === "rpc");
      if (normalPersistentWait) {
        ensureParentTask(ctx);
        const jobIds = action === "wait_many"
          ? requireJobIds(params)
          : [requireJobId(params)];
        const snapshots = await readWaitSnapshots(jobIds);
        if (snapshots.some(isExecutionActive)) {
          try {
            const observation = await parentTasks.waitForEvent({
              jobIds: snapshots.map((snapshot) => snapshot.job.id),
              initialSnapshots: snapshots,
              refresh: readWaitSnapshots,
              signal,
              stallSeconds: params.stallSeconds ?? DEFAULT_STALL_SECONDS,
              onUpdate: (next: JobSnapshot[]) => {
                parentTaskView.update(ctx, parentTasks.task(), parentTasks.mergeSnapshots(next));
                onUpdate?.({
                  content: [{ type: "text", text: `Waiting; ${formatCompactSnapshots(next)}` }],
                  details: details(action, next),
                });
              },
            });
            // Owned children that this wait did not select must stay visible
            // after the selected child wakes the parent.
            parentTaskView.update(ctx, parentTasks.task(), await parentTasks.snapshots());
            const deliveries = await completedResultDeliveries(observation.snapshots, ctx.sessionManager.getBranch());
            return {
              content: [{
                type: "text" as const,
                text: [
                  formatObservationResult(observation.snapshots, observation),
                  ...deliveries.map((delivery) => delivery.text),
                ].join("\n\n"),
              }],
              details: details(action, observation.snapshots, {
                observation: observationDetails(observation),
                deliveredCompletedJobIds: deliveries.map((delivery) => delivery.jobId),
              }),
            };
          } catch (error) {
            if (signal?.aborted || parentTasks.task()?.state !== "running") {
              const task = parentTasks.task();
              const result = await parentTasks.stop("normal wait cancelled");
              if (task) parentTaskView.finish(ctx, task, result);
            }
            throw error;
          }
        }
        // Settled selections use the ordinary immediate result path below.
      }

      if (action === "list") {
        const jobs = await listJobSnapshots({
          history: params.history,
          state: params.state,
          agent: params.role,
          session: params.session,
          limit: params.limit,
          offset: params.offset,
        });
        const text = jobs.length
          ? [
              jobs.map(snapshotLine).join("\n"),
              ...(params.history || params.state || params.role || params.session
                ? [`Page offset ${params.offset ?? 0}; next page: offset=${(params.offset ?? 0) + jobs.length}`]
                : []),
            ].join("\n")
          : "No retained subagent jobs.";
        return {
          content: [{ type: "text", text }],
          details: details("list", jobs),
        };
      }

      if (action === "stats") {
        const branch = ctx.sessionManager.getBranch();
        const history = collectSubagentHistory(branch);
        const snapshots: JobSnapshot[] = [];
        for (const reference of history.jobIds) {
          try {
            snapshots.push(await getJobSnapshot(reference));
          } catch {
            // Retained jobs may have been explicitly cleaned after this branch observed them.
          }
        }
        const stats = {
          parent: aggregateParentUsage(branch),
          ...aggregateSubagentStats({
            snapshots,
            actionEvents: history.actionEvents,
            referencedJobIds: history.jobIds,
          }),
        };
        return {
          content: [{ type: "text", text: formatStatsSummary(stats) }],
          details: details("stats", snapshots, { stats }),
        };
      }

      if (action === "wait_many") {
        const observation = await observeJobs(requireJobIds(params), {
          waitSeconds: params.waitSeconds,
          stallSeconds: params.stallSeconds,
          signal,
          onUpdate: (snapshots) => {
            onUpdate?.({
              content: [
                {
                  type: "text",
                  text: `Waiting; ${formatCompactSnapshots(snapshots)}`,
                },
              ],
              details: details("wait_many", snapshots),
            });
          },
        });
        const deliveries = await completedResultDeliveries(
          observation.snapshots,
          ctx.sessionManager.getBranch(),
        );
        return {
          content: [
            {
              type: "text",
              text: [
                formatObservationResult(observation.snapshots, observation),
                ...deliveries.map((delivery) => delivery.text),
              ].join("\n\n"),
            },
          ],
          details: details("wait_many", observation.snapshots, {
            observation: observationDetails(observation),
            deliveredCompletedJobIds: deliveries.map((delivery) => delivery.jobId),
          }),
        };
      }

      const jobId = requireJobId(params);
      if (action === "authorize") {
        if (!ctx.hasUI) {
          throw new Error(
            "action=authorize requires an interactive parent session",
          );
        }
        const outcome = await authorizePendingJob(
          jobId,
          params.requestId,
          (title, message) => confirmApproval(ctx, title, message, { signal, initialChoice: "approve" }),
        );
        const decision = outcome.approved ? "allowed" : "denied";
        return {
          content: [
            {
              type: "text",
              text: `Authorization ${decision} for request ${outcome.request.id}. The subagent will continue.\n\n${snapshotText(outcome.snapshot)}`,
            },
          ],
          details: details("authorize", [outcome.snapshot]),
        };
      }

      if (action === "status") {
        const snapshot = await getJobSnapshot(jobId);
        return {
          content: [{ type: "text", text: formatCompactSnapshots([snapshot]) }],
          details: details("status", [snapshot]),
        };
      }

      if (action === "wait") {
        const observation = await observeJobs([jobId], {
          waitSeconds: params.waitSeconds,
          stallSeconds: params.stallSeconds,
          signal,
          onUpdate: (snapshots) => {
            onUpdate?.({
              content: [
                {
                  type: "text",
                  text: `Waiting; ${formatCompactSnapshots(snapshots)}`,
                },
              ],
              details: details("wait", snapshots),
            });
          },
        });
        const deliveries = await completedResultDeliveries(
          observation.snapshots,
          ctx.sessionManager.getBranch(),
        );
        return {
          content: [
            {
              type: "text",
              text: [
                formatObservationResult(observation.snapshots, observation),
                ...deliveries.map((delivery) => delivery.text),
              ].join("\n\n"),
            },
          ],
          details: details("wait", observation.snapshots, {
            observation: observationDetails(observation),
            deliveredCompletedJobIds: deliveries.map((delivery) => delivery.jobId),
          }),
        };
      }

      if (action === "result") {
        const result = await getJobResult(
          jobId,
          params.cursor ?? 0,
          params.limit ?? 100,
        );
        const output =
          result.finalOutput ||
          result.live.partialAssistantOutput ||
          result.live.latestCompletedOutput ||
          "(no assistant output yet)";
        const boundedOutput = truncateOutput(output);
        const view = params.view ?? "summary";
        const diagnosticResult =
          view === "full" || !["queued", "running"].includes(result.job.state);
        const text = formatResultContent(result, boundedOutput, view);
        const {
          activities: _activities,
          nextCursor: _nextCursor,
          finalOutput: _finalOutput,
          messages: _messages,
          ...resultSnapshot
        } = result;
        const {
          partialAssistantOutput: _partialAssistantOutput,
          latestCompletedOutput: _latestCompletedOutput,
          latestToolResult: _latestToolResult,
          currentTool,
          ...boundedLive
        } = resultSnapshot.live;
        const boundedCurrentTool = currentTool
          ? {
              ...currentTool,
              summary: truncateUtf8(currentTool.summary, 2048),
              arguments: undefined,
              partialResult: undefined,
            }
          : undefined;
        const detailSnapshot: JobSnapshot = {
          ...resultSnapshot,
          job: {
            ...resultSnapshot.job,
            task: truncateUtf8(resultSnapshot.job.task, 16 * 1024),
            errorMessage: resultSnapshot.job.errorMessage
              ? truncateUtf8(resultSnapshot.job.errorMessage, 8 * 1024)
              : undefined,
            workspace: resultSnapshot.job.workspace
              ? {
                  ...resultSnapshot.job.workspace,
                  task: truncateUtf8(
                    resultSnapshot.job.workspace.task,
                    4 * 1024,
                  ),
                }
              : undefined,
          },
          live: {
            ...boundedLive,
            activity: truncateUtf8(boundedLive.activity, 2048),
            errorMessage: boundedLive.errorMessage
              ? truncateUtf8(boundedLive.errorMessage, 8 * 1024)
              : undefined,
            currentTool: boundedCurrentTool,
          },
        };
        const detailActivities = diagnosticResult
          ? result.activities
              .slice(0, 200)
              .map(({ data: _data, ...event }) => ({
                ...event,
                summary: event.summary
                  ? truncateUtf8(event.summary, 512)
                  : undefined,
              }))
          : [];
        const resultDetails = details("result", [detailSnapshot], {
          ...(diagnosticResult
            ? {
                activities: detailActivities,
                nextCursor: result.nextCursor,
                resultOutput: boundedOutput,
              }
            : {}),
          ...(result.job.state === "completed"
            ? { deliveredCompletedJobIds: [result.job.id] }
            : {}),
        });
        while (
          resultDetails.activities?.length &&
          Buffer.byteLength(JSON.stringify(resultDetails), "utf8") >
            RESULT_DETAILS_CAP
        ) {
          resultDetails.activities.pop();
        }
        if (
          Buffer.byteLength(JSON.stringify(resultDetails), "utf8") >
          RESULT_DETAILS_CAP
        ) {
          detailSnapshot.job.task = truncateUtf8(detailSnapshot.job.task, 1024);
          detailSnapshot.job.workspace = undefined;
          detailSnapshot.live.currentTool = undefined;
          detailSnapshot.live.errorMessage = detailSnapshot.live.errorMessage
            ? truncateUtf8(detailSnapshot.live.errorMessage, 1024)
            : undefined;
        }
        for (const outputCap of [64 * 1024, 16 * 1024, 4 * 1024]) {
          if (
            Buffer.byteLength(JSON.stringify(resultDetails), "utf8") <=
            RESULT_DETAILS_CAP
          ) {
            break;
          }
          resultDetails.resultOutput = truncateUtf8(
            resultDetails.resultOutput ?? "",
            outputCap,
            { tailBytes: Math.min(1024, Math.floor(outputCap / 4)), reportOmitted: true },
          );
        }
        return {
          content: [{ type: "text", text }],
          details: resultDetails,
        };
      }

      if (action === "abort") {
        const snapshot = await abortJob(jobId);
        return {
          content: [
            {
              type: "text",
              text: `Abort requested. The session and logs are retained.\n\n${snapshotText(snapshot)}`,
            },
          ],
          details: details("abort", [snapshot]),
        };
      }

      throw new Error(`Unsupported subagent action: ${action}`);
    },

    renderCall(args, theme) {
      const action = args.action ?? "unknown";
      let text = `${theme.fg("toolTitle", theme.bold("subagent"))} ${theme.fg("accent", action)}`;
      if (args.jobId) text += ` ${theme.fg("muted", args.jobId)}`;
      if (args.jobIds?.length) {
        text += ` ${theme.fg("muted", args.jobIds.join(","))}`;
      }
      if (args.role) text += ` ${theme.fg("accent", args.role)}`;
      return new Text(text, 0, 0);
    },

    renderResult(result, { expanded }, theme) {
      const info = result.details as SubagentDetails | undefined;
      if (!info?.jobs.length) {
        const content = result.content[0];
        return new Text(
          content?.type === "text" ? content.text : "(no output)",
          0,
          0,
        );
      }
      if (!expanded) {
        return new Text(info.jobs.map(snapshotLine).join("\n"), 0, 0);
      }
      const container = new Container();
      for (const [index, snapshot] of info.jobs.entries()) {
        if (index > 0) container.addChild(new Spacer(1));
        container.addChild(
          new Text(
            theme.bold(
              `${snapshot.job.id.slice(0, 12)} ${snapshot.job.agent}`,
            ) +
              theme.fg("dim", ` "${jobSummary(snapshot.job)}"`) +
              theme.fg(
                "dim",
                ` ${snapshot.job.state} ${formatDuration(snapshot.elapsedMs)}`,
              ),
            0,
            0,
          ),
        );
        container.addChild(new Text(snapshotText(snapshot), 0, 0));
      }
      const content = result.content[0];
      if (info.action === "result" && info.resultOutput !== undefined) {
        const output = info.resultOutput;
        const label =
          info.jobs[0]?.job.state === "completed"
            ? "Final output:"
            : "Current output:";
        container.addChild(new Spacer(1));
        container.addChild(
          new Markdown(`${label}\n${output}`, 0, 0, getMarkdownTheme()),
        );
      } else if (content?.type === "text" &&
          (info.action === "stats" || info.deliveredCompletedJobIds?.length)) {
        container.addChild(new Spacer(1));
        container.addChild(new Markdown(content.text, 0, 0, getMarkdownTheme()));
      }
      return container;
    },
  });

  pi.registerTool({
    name: "subagent_metrics",
    label: "Subagent Metrics",
    description:
      "Read bounded, sanitized metrics from retained subagent jobs. It cannot launch, manage, execute, write, or access arbitrary paths.",
    promptSnippet:
      "Inspect bounded sanitized metrics for retained subagent jobs",
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    parameters: MetricsParams,
    async execute(_toolCallId, rawParams) {
      const report = await collectSubagentMetrics(
        rawParams as MetricsParamsType,
        {
          storeRoot: path.join(getAgentDir(), "subagent-sessions"),
          now: Date.now(),
        },
      );
      return {
        content: [{ type: "text", text: formatSubagentMetrics(report) }],
        details: report,
      };
    },
    renderCall(args, theme) {
      const count = args.limit ?? METRICS_DEFAULT_LIMIT;
      const suffix = args.jobId ? ` ${args.jobId}` : "";
      return new Text(
        `${theme.fg("toolTitle", theme.bold("subagent_metrics"))} ${theme.fg("accent", `newest ${count}`)}${theme.fg("muted", suffix)}`,
        0,
        0,
      );
    },
  });

  const authorizeGrant = async (ctx: ExtensionContext, request: any, signal?: AbortSignal) => {
    const generation = operationGeneration;
    const checkout = projectRoot(ctx.cwd);
    const key = projectKey(ctx.cwd);
    const sessionId = sessionIdOf(ctx);
    const ready = request.kind === "plan" ? () => /^<!-- plan-authorization:ready -->\s*$/m.test(fs.readFileSync(request.planPath, "utf8")) : undefined;
    const manager = grantManager(ctx, ready);
    const scope = manager.scope(request);
    // The approved scope stays anchored to its original root. A linked worktree
    // of the same repository may reuse it; an unrelated checkout may not.
    if (!projectMatches(ctx.cwd, scope.projectRoot)) throw new Error("Authorization scope is outside the current project");
    if (checkout !== scope.projectRoot && !scope.workspacePolicy.includes("worktree")) {
      throw new Error("Authorization scope does not permit this linked worktree");
    }
    if (request.kind === "plan" && !pathInsideOrEqual(scope.projectRoot, request.planPath) && !pathInsideOrEqual(checkout, request.planPath)) throw new Error("Authorization plan is outside the current project");
    // Reuse is decided by the authorization core's frozen-rights match, not by
    // plan text, title or presentation metadata. A matching active snapshot is
    // ready without another window even when only its metadata was upgraded.
    const matching = await manager.match(request);
    if (signal?.aborted || generation !== operationGeneration) throw new Error("Authorization cancelled or stale");
    if (!matching && ready && !ready()) return { discussion: true };
    const familyKey = matching?.familyReference.key ?? manager.reference(request).key;
    // Claim the whole-family controller before any decision so two live sessions
    // cannot race to replace the same work's execution ownership.
    let claimed = false;
    try { claimed = (await claimController(familyKey, sessionId)).created; }
    catch (error) { throw new Error(`Authorization is controlled by another live session or writer: ${error instanceof Error ? error.message : String(error)}`); }
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (signal?.aborted) abort(); else signal?.addEventListener("abort", abort, { once: true });
    const pending: PendingAuthorization = { kind: request.kind, workId: scope.workId, familyKey, projectKey: key, sessionId, controller };
    pendingApprovals.add(controller);
    pendingAuthorizations.add(pending);
    let succeeded = false;
    try {
      const record = await manager.authorize(request, { signal: controller.signal });
      if (controller.signal.aborted || generation !== operationGeneration || projectRoot(ctx.cwd) !== checkout) throw new Error("Authorization cancelled or project changed");
      setSelection(key, sessionId, record);
      succeeded = true;
      return { record };
    } finally {
      pendingApprovals.delete(controller);
      pendingAuthorizations.delete(pending);
      signal?.removeEventListener("abort", abort);
      // A controller lease acquired only for this failed request must not keep
      // another session from trying; a pre-existing grant of this session stays
      // owned because its valid authority may still be needed.
      if (!succeeded && claimed) await releaseController(familyKey);
    }
  };

  pi.registerTool({
    name: "agent_task_authorize",
    label: "Authorize Parent Task",
    description: "Request one persistent lightweight scope grant for the current project.",
    exposure: "model-only",
    executionMode: "sequential",
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    promptSnippet: "Authorize a structured lightweight task scope",
    promptGuidelines: ["Use a stable workId and scopeRevision. Paths are project-relative or absolute. To restore a light task in an allowed linked worktree without a plan file, pass the original projectRoot from the saved scope; relative scopes resolve against that approved root and unrelated repositories remain rejected. One trusted selection approves the frozen scope until complete or revoke. A matching active scope derived from an earlier lightweight or plan entry reuses the same decision without a new window. Close the finished whole task with agent_authorization instead of asking the user to close each phase. Independent security rules remain in force."],
    parameters: ParentTaskAuthorizationParams,
    async execute(_toolCallId, rawParams, signal, _onUpdate, ctx) {
      const input = rawParams as any;
      if (!input || typeof input !== "object" || !Array.isArray(input.writeScopes) || !Array.isArray(input.deploymentTargets)) throw new Error("Invalid lightweight authorization brief");
      if (input.projectRoot !== undefined && (typeof input.projectRoot !== "string" || !path.isAbsolute(input.projectRoot))) {
        throw new Error("The original authorization projectRoot must be absolute");
      }
      const root = projectRoot(input.projectRoot ?? ctx.cwd);
      const resolveScopes = (values: any[]) => values.map(value => ({ ...value, path: path.resolve(root, value.path) }));
      const request = { kind: "light", brief: { ...input, projectRoot: root, writeScopes: resolveScopes(input.writeScopes), deploymentTargets: resolveScopes(input.deploymentTargets) } };
      const result = await authorizeGrant(ctx, request, signal);
      return { content: [{ type: "text" as const, text: `Light task authorization active: ${result.record!.scope.workId}` }], details: { reference: result.record!.reference, familyReference: result.record!.familyReference, scope: result.record!.scope, decisionId: result.record!.decisionId, digest: result.record!.digest } };
    },
    renderCall(args, theme) {
      const paths = Array.isArray(args.writeScopes) ? args.writeScopes.length : 0;
      return new Text(
        `${theme.fg("toolTitle", theme.bold("agent_task_authorize"))} ${theme.fg("dim", `${paths} scopes`)}`,
        0,
        0,
      );
    },
  });

  pi.registerTool({
    name: "agent_plan_authorize",
    label: "Authorize Plan",
    description: "Authorize a local ready plan's frozen implementation scope.",
    promptSnippet: "Authorize one ready local plan scope",
    promptGuidelines: ["Call only after the user accepts the local plan. The file must contain an `<!-- plan-authorization:ready -->` marker and exactly one `<!-- plan-authorization-scope:begin -->`/`end` JSON block whose projectRoot is the current project or a same-repository worktree. The first decision opens one short selection; an already active scope with equal rights returns without a window, and a metadata-only upgrade keeps the original snapshot. Scope changes need a new revision decision. Close the finished whole plan with agent_authorization rather than asking the user to close each phase."],
    exposure: "model-only",
    executionMode: "sequential",
    parameters: Type.Object({ planPath: Type.String({ minLength: 1, maxLength: 4096 }) }, { additionalProperties: false }),
    async execute(_toolCallId, input, signal, _onUpdate, ctx) {
      if (!input || Object.keys(input).join(",") !== "planPath" || typeof input.planPath !== "string") throw new Error("Invalid plan authorization request");
      const request = { kind: "plan", planPath: path.resolve(ctx.cwd, input.planPath) };
      const result = await authorizeGrant(ctx, request, signal);
      return { content: [{ type: "text" as const, text: result.discussion ? "Plan is draft; discuss the scope before execution." : `Plan authorization active: ${result.record!.scope.workId}` }], details: result.discussion ? { discussion: true } : { reference: result.record!.reference, familyReference: result.record!.familyReference, scope: result.record!.scope, decisionId: result.record!.decisionId, digest: result.record!.digest } };
    },
  });

  type GrantNotice = { text: string; level: "info" | "warning" };

  /**
   * Shared bounded status/complete/revoke logic for one scope grant kind.
   *
   * The user commands and the model-only `agent_authorization` tool call this
   * function so both routes validate the same session, project, kind, work and
   * family identity. It can only inspect or close existing authority; it never
   * creates, widens or approves a scope and it opens no UI. A missing selection
   * is a no-op except for a user-command revoke of a first pending decision,
   * which fences only that exact family.
   *
   * @param kind Workflow kind selected by the caller (`light` or `plan`).
   * @param action `status`, `complete` or `revoke`.
   * @param workIdArg Optional work identity narrowing the selection.
   * @param ctx Trusted extension context for cwd, session and branch.
   * @param options allowPendingFence permits user commands to fence a pending
   *   first decision; the model tool may not.
   * @returns Bounded notices for the caller to display or return.
   * @throws {Error} When completion is blocked or a selected record is invalid.
   */
  const manageGrant = async (
    kind: "light" | "plan",
    action: string,
    workIdArg: string | undefined,
    ctx: ExtensionContext,
    options: { allowPendingFence: boolean },
  ): Promise<GrantNotice[]> => {
    const notices: GrantNotice[] = [];
    const notify = (text: string, level: "info" | "warning" = "info") => { notices.push({ text, level }); };
    const command = kind === "light" ? "agent-task" : "agent-plan";
    if (!["status", "complete", "revoke"].includes(action)) { notify(`Usage: /${command} status | complete | revoke [workId]`, "warning"); return notices; }
    const key = projectKey(ctx.cwd), sessionId = sessionIdOf(ctx);
    if (action === "status" && !workIdArg) {
      const set = retainedSelections(key, sessionId);
      const ofKind = set?.selections.filter((item) => item.kind === kind) ?? [];
      if (!ofKind.length) { notify(`No selected ${kind} authorization for this session and project.`); return notices; }
      const manager = grantManager();
      const lines: string[] = [];
      for (const item of ofKind) {
        let state = "missing";
        try {
          const record = await manager.status({ key: item.key });
          state = record ? `${record.state} revision ${record.scope?.scopeRevision ?? "?"}` : "missing";
        } catch (error) { state = `unreadable: ${error instanceof Error ? error.message : String(error)}`; }
        lines.push(`${item.key === set.current ? "*" : "-"} ${item.workId}: ${state}`);
      }
      notify(`Selected ${kind} authorizations for this session/project (use /${command} status|complete|revoke <workId> for details):\n${lines.join("\n")}`);
      return notices;
    }
    const selection = getSelection(key, sessionId, kind, workIdArg);
    if (!selection) {
      // A first approval has no selection yet. A public revoke for this exact
      // kind and work tombstones its family so a late decision cannot publish.
      if (action === "revoke" && options.allowPendingFence) {
        const pending = [...pendingAuthorizations].filter((item) => item.projectKey === key && item.sessionId === sessionId && item.kind === kind && (!workIdArg || item.workId === workIdArg));
        if (pending.length && !workIdArg && new Set(pending.map((item) => item.familyKey)).size > 1) {
          notify(`Multiple pending ${kind} authorizations; specify a workId to revoke one family.`, "warning");
          return notices;
        }
        if (pending.length) {
          const manager = grantManager();
          for (const item of pending) {
            try { await manager.revoke({ key: item.familyKey }); }
            catch (error) { notify(`Pending ${kind} authorization ${item.workId} could not be fenced: ${error instanceof Error ? error.message : String(error)}`, "warning"); continue; }
            fenceFamily(item.familyKey);
            notify(`Pending ${kind} authorization ${item.workId} revoked before approval; the late decision cannot publish.`, "info");
          }
          return notices;
        }
      }
      notify(workIdArg ? `No selected ${kind} authorization named ${workIdArg} for this session and project.` : `No selected ${kind} authorization for this session and project.`);
      return notices;
    }
    const manager = grantManager();
    const record = await manager.status({ key: selection.key });
    if (!record?.scope) throw new Error("Selected authorization record is missing");
    if (record.decisionId !== selection.decisionId || record.digest !== selection.digest ||
        record.familyReference.key !== selection.familyKey || record.scope.kind !== selection.scopeKind ||
        !projectMatches(ctx.cwd, record.scope.projectRoot)) throw new Error("Selected authorization record is missing or changed");
    const familyKey = selection.familyKey;
    const scopes = record.scope.writeScopes.map((item: any) => `${item.type}:${item.path}`).join(", ") || "none";
    const targets = record.scope.deploymentTargets.map((item: any) => `${item.type}:${item.path}`).join(", ") || "none";
    if (action === "status") {
      const executions = await inspectGrantJobs(familyKey);
      const delegation = collectBranchDelegation(ctx.sessionManager.getBranch());
      const activeIds = executions.active.join(", ") || "none";
      notify(`${kind} ${record.scope.workId} revision ${record.scope.scopeRevision}: ${record.state}. Write: ${scopes}. Deploy: ${targets}. Associated active/unconfirmed jobs: ${activeIds}${executions.unconfirmed.length ? ` (unreadable: ${executions.unconfirmed.join(", ")})` : ""}. Branch-owned active jobs: ${delegation.activeJobs.length}; pending starts: ${delegation.pendingStarts.length}. Stop and grant completion are separate; revoke closes implementation admission and stops associated execution.`, record.state === "active" ? "info" : "warning");
      return notices;
    }
    try { await claimController(familyKey, sessionId); }
    catch (error) { throw new Error(`Selected authorization is controlled by another live session or writer: ${error instanceof Error ? error.message : String(error)}`); }
    if (record.state !== "active") {
      await releaseController(familyKey);
      notify(`${kind} ${record.scope.workId} is already ${record.state}.`, "warning");
      return notices;
    }
    if (action === "complete") {
      // Completion requires every associated snapshot's execution to be settled.
      const executions = await inspectGrantJobs(familyKey);
      if (executions.active.length || executions.unconfirmed.length) {
        throw new Error("Cannot complete authorization while associated work is active or unconfirmed");
      }
      // Only pending implementations of this family (or with no trusted family)
      // block completion; unrelated pending launches keep running.
      const pending = parentTasks.pendingEntries(parentTasks.task());
      if (pending.some((item) => item.role === "implementer" && (item.family === undefined || item.family === familyKey))) {
        throw new Error("Cannot complete authorization while an associated implementation launch is pending");
      }
      // A branch-owned implementation whose persisted grant association cannot
      // be proven stays conservative; unrelated roles and other families do not.
      const unknown: string[] = [];
      const delegation = collectBranchDelegation(ctx.sessionManager.getBranch());
      for (const job of delegation.activeJobs) {
        if (job.agent !== "implementer") continue;
        try {
          const snapshot = await getJobSnapshot(job.id);
          if (!snapshot.job.planGrant) unknown.push(job.id);
        } catch { unknown.push(job.id); }
      }
      const pendingImplementations = delegation.pendingStarts.filter((item) => item.roles.includes("implementer"));
      if (unknown.length || pendingImplementations.length) {
        throw new Error("Cannot complete authorization while an implementation with unknown grant association is active or pending");
      }
      await manager.complete({ key: familyKey });
      fenceFamily(familyKey);
      await releaseController(familyKey);
      notify(`${kind} ${record.scope.workId} completed. Implementation admission is closed; the plan file and discussion remain available.`);
      return notices;
    }
    // Close future admission atomically for every revision of this family, fence
    // its pending decision, then stop only its associated executions through the
    // existing control/interrupt protections. Other grants and sessions are
    // untouched and keep their own pending windows.
    await manager.revoke({ key: familyKey });
    fenceFamily(familyKey);
    const stopped = await stopGrantJobs(familyKey);
    await releaseController(familyKey);
    notify(`${kind} ${record.scope.workId} revoked. Future implementation admission is closed; stopped jobs: ${stopped.stopped.join(", ") || "none"}; unconfirmed stops: ${stopped.unconfirmed.join(", ") || "none"}. Only this grant's executions were affected.`, stopped.unconfirmed.length ? "warning" : "info");
    return notices;
  };

  for (const [command, kind] of [["agent-task", "light"], ["agent-plan", "plan"]] as const) pi.registerCommand(command, {
    description: "Show, complete, or revoke this session's selected scope grant",
    async handler(args, ctx) {
      const [actionArg, workIdArg, ...extra] = args.trim().split(/\s+/).filter(Boolean);
      if (extra.length) { ctx.ui.notify(`Usage: /${command} status | complete | revoke [workId]`, "warning"); return; }
      const notices = await manageGrant(kind, actionArg || "status", workIdArg, ctx, { allowPendingFence: true });
      for (const notice of notices) ctx.ui.notify(notice.text, notice.level);
    },
  });

  const AuthorizationManagementParams = Type.Object({
    action: StringEnum(["status", "complete", "revoke"] as const),
    kind: StringEnum(["light", "plan"] as const),
    workId: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
  }, { additionalProperties: false });

  pi.registerTool({
    name: "agent_authorization",
    label: "Manage Scope Authorization",
    description: "Inspect or close an existing plan or lightweight scope grant; it can never create or widen authorization.",
    exposure: "model-only",
    executionMode: "sequential",
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    },
    promptSnippet: "Close a finished whole-work scope grant",
    promptGuidelines: ["Call complete once the whole approved plan or lightweight task is accepted, not after a phase, turn or single subagent. Call revoke only when the user asks to revoke. It cannot approve, create or expand a scope and opens no window; a wrong kind or work identity leaves other grants and pending windows untouched."],
    parameters: AuthorizationManagementParams,
    async execute(_toolCallId, rawParams, _signal, _onUpdate, ctx) {
      const input = rawParams as any;
      if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Invalid authorization management request");
      const fields = Object.keys(input).sort().join(",");
      if (fields !== "action,kind" && fields !== "action,kind,workId") throw new Error("Invalid authorization management request");
      if (!["status", "complete", "revoke"].includes(input.action) || !["light", "plan"].includes(input.kind) ||
          (input.workId !== undefined && (typeof input.workId !== "string" || !input.workId.trim() || input.workId.length > 256))) {
        throw new Error("Invalid authorization management request");
      }
      const notices = await manageGrant(input.kind, input.action, input.workId, ctx, { allowPendingFence: false });
      return {
        content: [{ type: "text" as const, text: notices.map((notice) => notice.text).join("\n") || "No matching authorization." }],
        details: { kind: input.kind, action: input.action, notices },
      };
    },
    renderCall(args, theme) {
      const target = args.workId ? ` ${args.workId}` : "";
      return new Text(
        `${theme.fg("toolTitle", theme.bold("agent_authorization"))} ${theme.fg("accent", `${args.action ?? "status"} ${args.kind ?? "light"}`)}${theme.fg("muted", target)}`,
        0,
        0,
      );
    },
  });

  pi.registerCommand("agent-wait", {
    description: "Show the current parent task or stop all of its owned subagent work",
    async handler(args, ctx) {
      const action = args.trim() || "status";
      if (action === "status") {
        const task = parentTasks.task();
        const snapshots = await parentTasks.snapshots();
        const text = task?.state === "unconfirmed"
          ? formatParentTaskWarning(task, snapshots).split("\n").join("; ")
          : (formatParentTaskStatus(task, snapshots) ?? "No active parent task.");
        ctx.ui.notify(text, task?.state === "unconfirmed" ? "warning" : "info");
        return;
      }
      if (action === "cancel") {
        const task = parentTasks.task();
        const stopped = await parentTasks.stop("/agent-wait cancel");
        if (stopped.state === "idle") {
          ctx.ui.notify("No active parent task is running.", "info");
          return;
        }
        parentTaskView.finish(ctx, task, stopped);
        return;
      }
      ctx.ui.notify("Usage: /agent-wait <status|cancel>", "warning");
    },
  });

  pi.registerCommand("agent-jobs", {
    description:
      "List, inspect, authorize, abort, or clean retained subagent jobs",
    async handler(args, ctx) {
      const [action, id, requestId] = args.trim().split(/\s+/, 3);
      if (!action || action === "list") {
        const options: {
          history?: boolean;
          state?: JobState;
          agent?: AgentName;
          session?: string;
          limit?: number;
          offset?: number;
        } = {};
        const tokens = action ? args.trim().split(/\s+/).slice(1) : [];
        for (const token of tokens) {
          if (token === "history") {
            options.history = true;
            continue;
          }
          const [key, value, extra] = token.split("=");
          if (!value || extra !== undefined) {
            ctx.ui.notify(`Invalid list option: ${token}`, "warning");
            return;
          }
          if (key === "state" && ["queued", "running", "aborting", "completed", "failed", "aborted", "orphaned"].includes(value)) {
            options.state = value as JobState;
          } else if ((key === "role" || key === "agent") && AGENT_NAMES.some((name) => name === value)) {
            options.agent = value as AgentName;
          } else if (key === "session") {
            options.session = value;
          } else if ((key === "limit" || key === "offset") && /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) && (key === "offset" || Number(value) > 0) && (key === "offset" || Number(value) <= 500)) {
            options[key] = Number(value);
          } else {
            ctx.ui.notify(`Invalid list option: ${token}`, "warning");
            return;
          }
        }
        const jobs = await listJobSnapshots(options);
        ctx.ui.notify(
          jobs.length
            ? [
                jobs.map(snapshotLine).join("\n"),
                ...(options.history || options.state || options.agent || options.session
                  ? [`Page offset ${options.offset ?? 0}; next page: offset=${(options.offset ?? 0) + jobs.length}`]
                  : []),
              ].join("\n")
            : "No retained subagent jobs.",
          "info",
        );
        return;
      }
      if (!id) {
        ctx.ui.notify(
          "Usage: /agent-jobs <status|authorize|abort|clean> <job-id> [request-id]",
          "warning",
        );
        return;
      }
      if (action === "status") {
        ctx.ui.notify(snapshotText(await getJobSnapshot(id)), "info");
        return;
      }
      if (action === "authorize") {
        if (!ctx.hasUI) {
          ctx.ui.notify(
            "Authorization requires an interactive session.",
            "error",
          );
          return;
        }
        const outcome = await authorizePendingJob(
          id,
          requestId,
          (title, message) => confirmApproval(ctx, title, message, { initialChoice: "approve" }),
        );
        ctx.ui.notify(
          `${outcome.approved ? "Allowed" : "Denied"} request ${outcome.request.id}.`,
          outcome.approved ? "info" : "warning",
        );
        return;
      }
      if (action === "abort") {
        const approved = await ctx.ui.confirm(
          "Abort subagent job?",
          `Job ${id}\n\nThe child session and logs will be retained.`,
        );
        if (!approved) return;
        const snapshot = await abortJob(id);
        ctx.ui.notify(snapshotLine(snapshot), "info");
        return;
      }
      if (action === "clean") {
        const snapshot = await getJobSnapshot(id);
        const approved = await ctx.ui.confirm(
          "Remove retained subagent job?",
          `${snapshot.job.id}\n${snapshot.job.jobDir}\n\nThe child session and logs will be deleted.`,
        );
        if (!approved) return;
        const cleaned = await cleanupJob(id);
        ctx.ui.notify(`Removed job ${cleaned.id}.`, "info");
        return;
      }
      ctx.ui.notify(`Unknown action: ${action}`, "warning");
    },
  });

  pi.registerCommand("agent-workspaces", {
    description:
      "List, prune, or clean retained subagent experiment workspaces",
    async handler(args, ctx) {
      const [action, id] = args.trim().split(/\s+/, 2);
      if (action === "prune") {
        const count = await pruneMissingWorkspaces({
          canRecoverLease: async (record) =>
            (await workspaceCleanupBlocker(record)) === undefined,
        });
        ctx.ui.notify(`Pruned ${count} missing workspace record(s).`, "info");
        return;
      }
      if (action === "clean") {
        if (!id) {
          ctx.ui.notify("Usage: /agent-workspaces clean <id>", "warning");
          return;
        }
        const records = await listWorkspaces();
        const record = records.find((item) => item.id === id);
        if (!record) {
          ctx.ui.notify(`Unknown workspace: ${id}`, "error");
          return;
        }
        const blocker = await workspaceCleanupBlocker(record);
        if (blocker) {
          ctx.ui.notify(blocker, "error");
          return;
        }
        const approved = await ctx.ui.confirm(
          "Remove experiment workspace?",
          `${record.mode} ${record.id}\n${record.path}\n\nUncommitted experiment files will be deleted.`,
        );
        if (!approved) return;
        const recheckedBlocker = await workspaceCleanupBlocker(record);
        if (recheckedBlocker) {
          ctx.ui.notify(`${recheckedBlocker} Cleanup cancelled.`, "error");
          return;
        }
        await cleanupWorkspace(id, {
          canRecoverLease: async () =>
            (await workspaceCleanupBlocker(record)) === undefined,
        });
        ctx.ui.notify(`Removed workspace ${id}.`, "info");
        return;
      }
      const records = await listWorkspaces();
      if (records.length === 0) {
        ctx.ui.notify("No retained experiment workspaces.", "info");
        return;
      }
      const lines = records.map(
        (record) =>
          `${record.id} [${record.mode}] ${record.createdAt}\n  ${record.path}\n  ${record.task.slice(0, 100)}`,
      );
      ctx.ui.notify(
        `${lines.join("\n\n")}\n\nClean with: /agent-workspaces clean <id>`,
        "info",
      );
    },
  });
}

/**
 * Register the standard multi-agent extension through Pi's default extension entry point.
 *
 * @param pi Pi extension API receiving registrations and event handlers.
 * @returns Nothing; registration occurs through `pi`.
 */
export default function multiAgent(pi: ExtensionAPI) {
  return createMultiAgent(pi);
}
