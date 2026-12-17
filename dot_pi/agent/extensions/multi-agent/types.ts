import type { Message } from "@earendil-works/pi-ai";
import type { ApprovalRequest } from "../security/approval";

export type AgentName = "scout" | "feasibility" | "reviewer" | "implementer";
export type WorkspaceMode = "research" | "scratch" | "worktree" | "project";
export type ProcessIdentityState = "owned" | "dead" | "foreign" | "unverified";
export type JobState =
  | "queued"
  | "running"
  | "aborting"
  | "completed"
  | "failed"
  | "aborted"
  | "orphaned";

export const THINKING_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export interface AgentConfig {
  name: AgentName;
  description: string;
  model?: string;
  systemPrompt: string;
  filePath: string;
}

export interface UsageStats {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  contextTokens: number;
  turns: number;
}

export interface LeaseReference {
  path: string;
  token: string;
  name: string;
  jobId?: string;
}

export interface LeaseHandle extends LeaseReference {
  version: 1;
  ownerPid: number;
  ownerStartToken: string;
  phase: "preparing" | "supervisor";
  createdAt: string;
  updatedAt?: string;
}

export interface WorkspaceRecord {
  id: string;
  jobId?: string;
  mode: "scratch" | "worktree";
  path: string;
  sourceRoot: string;
  repoRoot?: string;
  gitCommonDir?: string;
  createdAt: string;
  task: string;
}

export interface PreparedWorkspace {
  mode: WorkspaceMode;
  cwd: string;
  sourceRoot: string;
  writableRoot?: string;
  record?: WorkspaceRecord;
  lease?: LeaseHandle;
  borrowed?: boolean;
}

interface LegacyGoalBinding {
  version: 1;
  goalId: string;
  goalRevision: number;
  requirementIds: string[];
  assignment: string;
  constraints: string[];
  completionConditions: string[];
}

export interface DelegatedTask {
  agent: AgentName;
  task: string;
  summary: string;
  model: string;
  workspace: WorkspaceMode;
  thinking?: ThinkingLevel;
}

export interface CurrentToolSnapshot {
  id: string;
  name: string;
  arguments: unknown;
  summary: string;
  startedAt: string;
  partialResult?: unknown;
}

export interface ActivityEvent {
  seq: number;
  timestamp: string;
  type: string;
  toolCallId?: string;
  toolName?: string;
  summary?: string;
  data?: unknown;
}

export interface JobLiveSnapshot {
  jobId: string;
  state: JobState;
  updatedAt: string;
  lastEventAt: string;
  activitySeq: number;
  activity: string;
  currentTool?: CurrentToolSnapshot;
  partialAssistantOutput?: string;
  latestCompletedOutput?: string;
  latestToolResult?: string;
  usage: UsageStats;
  stopReason?: string;
  errorMessage?: string;
}

export interface ContinuationProvenance {
  version: 1;
  sourceJobId: string;
  sourceSessionId: string;
  inheritedEntries: number;
  inheritedLeafId: string;
  historySha256: string;
}

export interface ParentTaskOwner {
  version: 1;
  parentTaskId: string;
  parentPid: number;
  parentStartToken: string;
  sessionId: string;
  branchId: string;
}

export interface PlanGrant {
  version: 2;
  storeDir: string;
  key: string;
  familyKey: string;
  decisionId: string;
  digest: string;
  kind: "plan" | "light";
  workId: string;
  scopeRevision: string;
  projectRoot: string;
  /** Actual authorization location; a project-mode job can run in a linked worktree. */
  workspace: "project" | "worktree";
  sourceRoot: string;
  writableRoot: string;
  gitCommonDir: string | null;
  writeScopes: Array<{ path: string; type: "file" | "directory" }>;
  workspacePolicy: Array<"project" | "worktree">;
}

export interface SubagentJobRecord {
  version: 1;
  id: string;
  agent: AgentName;
  task: string;
  summary?: string;
  mode: WorkspaceMode;
  model: string;
  thinking?: ThinkingLevel;
  state: JobState;
  cwd: string;
  sourceRoot: string;
  jobDir: string;
  sessionDir: string;
  sessionPath?: string;
  createdAt: string;
  startedAt?: string;
  updatedAt: string;
  endedAt?: string;
  exitCode?: number;
  stopReason?: string;
  errorMessage?: string;
  abortRequestedAt?: string;
  workspace?: WorkspaceRecord;
  leases?: LeaseReference[];
  // Keep the original on-disk key because continuation fingerprints include it.
  goalBinding?: LegacyGoalBinding;
  planGrant?: PlanGrant;
  continuation?: ContinuationProvenance;
  interruptCapability?: 1;
  transport?: "rpc" | "json";
  rpcIdentity?: { sessionId: string; sessionFile: string; provider: string; modelId: string; thinking: string };
}

export interface ProcessRecord {
  jobId: string;
  supervisorPid: number;
  supervisorStartToken?: string;
  phase?: "launching" | "supervisor";
  childPid?: number;
  childStartToken?: string;
  transport?: "rpc" | "json";
  role?: AgentName;
  mode?: WorkspaceMode;
  rpcSessionId?: string;
  updatedAt: string;
}

export interface LaunchConfig {
  transport?: "rpc" | "json";
  initialPrompt?: string;
  expectedIdentity?: { provider: string; modelId: string; thinking: string };
  jobId: string;
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
}

export interface MessageReceipt {
  messageId: string;
  ordinal: number;
  progress: "accepted" | "delivered" | "processed";
  acceptedAt: string;
  dispatchStartedAt?: string;
  deliveredAt?: string;
  processedAt?: string;
  ack?: "started" | "queued" | "handled";
  outcome?: "failed" | "unknown";
  reason?: string;
}

export interface JobSnapshot {
  execution?: { state: string; groups?: { id: string; state: string }[] };
  interruption?: { state: string; method?: string; lastEvidence?: unknown; reason?: string; ackKind?: string; cleanupError?: string };
  messaging?: { revision: number; admission: string; receipts: MessageReceipt[]; availability?: never }
    | { availability: "unavailable"; admission: "unavailable"; receipts: []; revision?: never };
  job: SubagentJobRecord;
  live: JobLiveSnapshot;
  elapsedMs: number;
  toolElapsedMs?: number;
  processAlive?: boolean;
  childAlive?: boolean;
  supervisorIdentity: ProcessIdentityState;
  childIdentity: ProcessIdentityState;
  pendingApprovals?: ApprovalRequest[];
}

export interface JobResultSnapshot extends JobSnapshot {
  activities: ActivityEvent[];
  nextCursor: number;
  finalOutput?: string;
  messages?: Message[];
}

export type WaitObservationReason =
  | "terminal"
  | "pending-approval"
  | "message-progress"
  | "interrupt-progress"
  | "stall"
  | "deadline";

export interface JobObservation {
  snapshots: JobSnapshot[];
  reason: WaitObservationReason;
  stalledJobIds: string[];
  pendingApprovalJobIds: string[];
  waitSeconds: number;
  stallSeconds: number;
}

export interface WaitObservationDetails {
  reason: WaitObservationReason;
  stalledJobIds: string[];
  pendingApprovalJobIds: string[];
  waitSeconds: number;
  stallSeconds: number;
}

export interface WaitRegistrationBaseline {
  terminal: string;
  approval: string;
  receipts: Array<{ jobId: string; fingerprint: string }>;
}

export interface WaitRegistration {
  version: 1;
  token: string;
  toolCallId: string;
  jobIds: string[];
  stallSeconds: number;
  baseline: WaitRegistrationBaseline;
}

export interface SubagentDetails {
  action:
    | "start"
    | "status"
    | "wait"
    | "wait_many"
    | "result"
    | "abort"
    | "list"
    | "authorize"
    | "stats";
  jobs: JobSnapshot[];
  activities?: ActivityEvent[];
  nextCursor?: number;
  failures?: string[];
  notes?: string[];
  observation?: WaitObservationDetails;
  deliveredCompletedJobIds?: string[];
  waitRegistration?: WaitRegistration;
  resultOutput?: string;
  stats?: unknown;
}

export const TERMINAL_JOB_STATES = new Set<JobState>([
  "completed",
  "failed",
  "aborted",
  "orphaned",
]);
