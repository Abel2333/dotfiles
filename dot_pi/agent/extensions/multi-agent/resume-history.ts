import { convertToLlm } from "@earendil-works/pi-coding-agent";
import { continuationProvenance, newExecutionEntryFilter, buildContinuationProvenance } from "./continuation-boundary.mjs";
import { SESSION_ENTRY_TYPES, readSessionBytes, sessionContent, projectSession } from "./session-history";
import { THINKING_LEVELS, type SubagentJobRecord, type ContinuationProvenance } from "./types";

const object = (value: any) => value !== null && typeof value === "object" && !Array.isArray(value);
const text = (value: any) => typeof value === "string" && value.length > 0;

/** Read a bounded, stable regular file without following a redirect; throw on unsupported or changing storage. */
export function readResumeBytes(file: string, cap = 16 * 1024 * 1024): Buffer {
  return readSessionBytes(file, "strict", cap);
}

/** Parse strict bounded JSON without duplicate keys or excessive nesting; errors never echo retained content. */
export function parseResumeJson(raw: string): any {
  let value;
  try { value = JSON.parse(raw); }
  catch { throw new Error("Malformed resume JSON record"); }
  const stack: Array<Set<string> | undefined> = [];
  const tokens = /"(?:\\.|[^"\\])*"|[{}\[\]]/g;
  for (const token of raw.matchAll(tokens)) {
    if (token[0] === "{") stack.push(new Set());
    else if (token[0] === "[") stack.push(undefined);
    else if (token[0] === "}" || token[0] === "]") stack.pop();
    else {
      let next = token.index! + token[0].length;
      while (/\s/.test(raw[next] ?? "") && next < raw.length) next++;
      if (raw[next] === ":") {
        const key = JSON.parse(token[0]);
        const keys = stack.at(-1)!;
        if (keys.has(key)) throw new Error("Duplicate resume JSON key");
        keys.add(key);
      }
    }
    if (stack.length > 128) throw new Error("Resume JSON nesting bounds exceeded");
  }
  return value;
}

function content(value: any, allowed: string[], stringAllowed = true): boolean {
  return sessionContent(value, "strict", allowed, stringAllowed);
}
function usage(value: any): boolean {
  return object(value) && ["input", "output", "cacheRead", "cacheWrite", "totalTokens"].every(key => Number.isFinite(value[key]) && value[key] >= 0) &&
    object(value.cost) && Number.isFinite(value.cost.total) && value.cost.total >= 0;
}
function message(value: any): boolean {
  if (!object(value) || !Number.isFinite(value.timestamp)) return false;
  switch (value.role) {
    case "system": return content(value.content, ["text"]);
    case "user": return content(value.content, ["text", "image"]);
    case "custom": return text(value.customType) && typeof value.display === "boolean" && content(value.content, ["text", "image"]);
    case "assistant": return content(value.content, ["text", "thinking", "toolCall"], false) &&
      ["provider", "model", "api"].every(key => text(value[key])) && usage(value.usage) &&
      ["stop", "length", "toolUse", "error", "aborted"].includes(value.stopReason) &&
      (value.thinkingLevel === undefined || THINKING_LEVELS.includes(value.thinkingLevel));
    case "toolResult": return text(value.toolCallId) && text(value.toolName) && typeof value.isError === "boolean" && content(value.content, ["text", "image"], false);
    case "bashExecution": return typeof value.command === "string" && typeof value.output === "string" &&
      typeof value.cancelled === "boolean" && typeof value.truncated === "boolean" && (value.exitCode === undefined || Number.isInteger(value.exitCode));
    case "branchSummary": return typeof value.summary === "string" && (value.fromId === null || text(value.fromId));
    case "compactionSummary": return typeof value.summary === "string" && Number.isFinite(value.tokensBefore);
    default: return false;
  }
}

function assertPairs(messages: any[]) {
  const seen = new Set<string>();
  const pending = new Map<string, string>();
  for (const msg of messages) {
    if (msg.role === "system") continue;
    if (msg.role === "toolResult") {
      if (pending.get(msg.toolCallId) !== msg.toolName) throw new Error("Orphaned, duplicate or mismatched effective tool result");
      pending.delete(msg.toolCallId);
      continue;
    }
    if (pending.size) throw new Error("Unanswered effective tool call");
    if (msg.role !== "assistant") continue;
    for (const call of msg.content.filter((part: any) => part.type === "toolCall")) {
      // Providers omit these assistants entirely, leaving their results orphaned.
      if (["aborted", "error"].includes(msg.stopReason)) throw new Error("Aborted/error tool calls cannot be safely converted");
      if (seen.has(call.id)) throw new Error("Duplicate effective tool call");
      seen.add(call.id);
      pending.set(call.id, call.name);
    }
  }
  if (pending.size) throw new Error("Unanswered effective tool call");
}

/**
 * Validate strict v3 JSONL, ancestry and official projected context for a retained job.
 * @param job Frozen source job with verified RPC identity and session path.
 * @param policy Interrupted permits supported partial endings; completed requires a successful final answer.
 * @returns Immutable source bytes, exact model/thinking and inherited-prefix provenance.
 * @throws On damaged, unsupported, ambiguous or unpaired history; never repairs or writes history.
 */
export function validateResumeHistory(job: SubagentJobRecord, policy: "interrupted" | "completed" = "interrupted") {
  const bytes = readResumeBytes(job.sessionPath!);
  const raw = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  if (bytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))) throw new Error("Unsupported resume JSONL byte-order mark");
  if (!raw.endsWith("\n")) throw new Error("Truncated resume JSONL");
  const lines = raw.slice(0, -1).split("\n");
  if (lines.length < 2 || lines.length > 50001 || lines.some(line => !line.trim() || Buffer.byteLength(line) > 4 * 1024 * 1024)) throw new Error("Unsupported resume history bounds");
  const entries = lines.map(parseResumeJson);
  const [header, ...history] = entries;
  if (!object(header) || header.type !== "session" || header.version !== 3 || header.id !== job.id || header.cwd !== job.cwd || !text(header.timestamp)) throw new Error("Invalid resume session header");
  const byId = new Map<string, any>();
  let referenceSteps = 0;
  const ancestor = (id: string, parent: string | null) => {
    for (let cursor = parent; cursor !== null; cursor = byId.get(cursor).parentId) {
      if (++referenceSteps > 2_000_000) throw new Error("Resume reference traversal bounds exceeded");
      if (cursor === id) return true;
    }
    return false;
  };
  for (const e of history) {
    if (!object(e) || !SESSION_ENTRY_TYPES.has(e.type) || !/^[A-Za-z0-9-]{1,128}$/.test(e.id ?? "") || byId.has(e.id) ||
        (e.parentId !== null && !byId.has(e.parentId)) || !text(e.timestamp) || !Number.isFinite(Date.parse(e.timestamp))) throw new Error("Malformed resume history tree");
    let valid = true;
    switch (e.type) {
      case "message": valid = message(e.message); break;
      case "model_change": valid = text(e.provider) && text(e.modelId); break;
      case "thinking_level_change": valid = THINKING_LEVELS.includes(e.thinkingLevel); break;
      case "usage": valid = text(e.kind) && text(e.provider) && text(e.model) && usage(e.usage); break;
      case "compaction": valid = typeof e.summary === "string" && Number.isFinite(e.tokensBefore) && e.tokensBefore >= 0 &&
        (e.firstKeptEntryId === e.id || ancestor(e.firstKeptEntryId, e.parentId)) &&
        (e.systemMessage === undefined || (e.systemMessage.role === "system" && message(e.systemMessage))); break;
      case "context_edit": {
        const target = byId.get(e.targetId);
        const role = target?.type === "custom_message" ? "custom" : target?.message?.role;
        valid = ancestor(e.targetId, e.parentId) && ["user", "assistant", "toolResult", "custom"].includes(role) &&
          (e.replacement === null || (object(e.replacement) && content(e.replacement.content,
            role === "assistant" ? ["text", "thinking", "toolCall"] : ["text", "image"])));
        break;
      }
      case "branch_summary": valid = typeof e.summary === "string" && (e.fromId === null || byId.has(e.fromId)); break;
      case "custom": valid = text(e.customType); break;
      case "custom_message": valid = text(e.customType) && typeof e.display === "boolean" && content(e.content, ["text", "image"]); break;
      case "label": valid = byId.has(e.targetId) && (e.label === undefined || typeof e.label === "string"); break;
      case "session_info": valid = typeof e.name === "string"; break;
    }
    if (!valid) throw new Error(`Malformed or unsupported resume ${e.type}`);
    byId.set(e.id, e);
  }
  const { context, branch, lastAssistant } = projectSession(job.cwd, entries);
  const identity = job.rpcIdentity!;
  if (!context.model || context.model.provider !== identity.provider || context.model.modelId !== identity.modelId ||
      context.thinkingLevel !== identity.thinking || !branch.some(e => e.type === "thinking_level_change") ||
      !branch.some(e => e.type === "message" && e.message.role === "user")) throw new Error("Ambiguous resume model/thinking or active task");
  if (policy === "completed") {
    const finalMessage = [...branch].reverse().find(e => e.type === "message") as any;
    if (!lastAssistant || finalMessage !== lastAssistant || lastAssistant.message.stopReason !== "stop") {
      throw new Error("Completed follow-up history requires a final normally completed assistant answer");
    }
  }
  if (lastAssistant && (lastAssistant.message.provider !== identity.provider || lastAssistant.message.model !== identity.modelId ||
      (lastAssistant.message.thinkingLevel !== undefined && lastAssistant.message.thinkingLevel !== identity.thinking))) throw new Error("Resume assistant identity mismatch");
  for (const msg of context.messages) if (!message(msg)) throw new Error("Malformed effective resume message");
  assertPairs(convertToLlm(context.messages));
  if (job.continuation !== undefined) {
    const prior = continuationProvenance(job.continuation);
    const filter = newExecutionEntryFilter(job.continuation, job.id);
    const currentEntries = entries.filter(e => filter(e));
    const currentUserIds = new Set(currentEntries.filter(e => e.type === "message" && e.message?.role === "user").map(e => e.id));
    if (!prior || !branch.some(e => currentUserIds.has(e.id)) ||
        (policy === "completed" && !currentEntries.includes(lastAssistant))) throw new Error("Invalid inherited resume boundary");
  }
  const provenance: ContinuationProvenance = buildContinuationProvenance(job.id, header.id, history);
  return { bytes, provenance, model: `${identity.provider}/${identity.modelId}`, provider: identity.provider,
    modelId: identity.modelId, thinking: identity.thinking as typeof THINKING_LEVELS[number] };
}
