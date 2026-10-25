import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { continuationProvenance, newExecutionEntryFilter, buildContinuationProvenance } from "./continuation-boundary.mjs";
import { SESSION_ENTRY_TYPES, readSessionBytes, sessionContent, projectSession } from "./session-history";
import { resolveSourceRoot } from "./workspace";
import { THINKING_LEVELS, type JobSnapshot, type ContinuationProvenance } from "./types";

/**
 * Validate retained storage before reading a source, without filesystem writes.
 * @param root Fixed job store root.
 * @param id Exact safe job ID, already authorized on the parent branch.
 * @returns Canonical job directory.
 * @throws On missing, escaped, non-regular or malformed metadata.
 */
export function assertSourceDirectory(root: string, id: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/.test(id)) throw new Error("Invalid follow-up source job ID");
  const dir = path.join(fs.realpathSync(root), id);
  if (fs.realpathSync(dir) !== dir || !fs.lstatSync(dir).isDirectory()) throw new Error("Escaped source directory");
  for (const name of ["job.json", "process.json", "live.json"]) {
    const file = path.join(dir, name);
    if (name !== "job.json" && !fs.existsSync(file)) continue;
    if (!fs.lstatSync(file).isFile() || fs.realpathSync(file) !== file) throw new Error("Invalid source metadata file");
    if (name === "process.json") {
      const record = JSON.parse(readSessionBytes(file, "legacy-scout", 1024 * 1024).toString("utf8"));
      if (record.jobId !== id || !Number.isSafeInteger(record.supervisorPid) || record.supervisorPid <= 0 ||
          (record.childPid !== undefined && (!Number.isSafeInteger(record.childPid) || record.childPid <= 0))) {
        throw new Error("Unverified source process metadata");
      }
    }
  }
  return dir;
}

/**
 * Validate an inactive scout and its bounded v3 session without writing it.
 * @param snapshot Read-only retained snapshot with current process identities.
 * @param root Fixed job store root.
 * @returns Private source bytes, resolved execution settings and bounded provenance.
 * @throws On invalid paths, unsupported history or ambiguous model/thinking metadata.
 */
export async function validateFollowupSource(snapshot: JobSnapshot, root: string) {
  const job = snapshot.job;
  const dir = assertSourceDirectory(root, job.id);
  if (job.version !== 1 || job.agent !== "scout" || job.mode !== "research" || job.state !== "completed" ||
      snapshot.interruption || (job.interruptCapability && snapshot.execution?.state !== "stopped") ||
      [snapshot.supervisorIdentity, snapshot.childIdentity].some(s => s !== "dead" && s !== "foreign")) {
    throw new Error("Follow-up requires a completed scout/research source with verified inactive execution");
  }
  const relativeCwd = path.relative(job.sourceRoot, job.cwd);
  if (job.jobDir !== dir || job.sessionDir !== path.join(dir, "sessions") ||
      fs.realpathSync(job.sessionDir) !== job.sessionDir || !fs.lstatSync(job.sessionDir).isDirectory() ||
      fs.realpathSync(job.cwd) !== job.cwd || fs.realpathSync(job.sourceRoot) !== job.sourceRoot ||
      !fs.statSync(job.cwd).isDirectory() || job.workspace ||
      relativeCwd === ".." || relativeCwd.startsWith(".." + path.sep) || path.isAbsolute(relativeCwd) ||
      await resolveSourceRoot(job.cwd) !== job.sourceRoot) {
    throw new Error("Unsupported or escaped source workspace/session directory");
  }
  const names = fs.readdirSync(job.sessionDir).filter(name => name.endsWith(".jsonl"));
  if (names.length !== 1) throw new Error("Missing or ambiguous source session");
  const sessionPath = path.join(job.sessionDir, names[0]);
  if (job.sessionPath && job.sessionPath !== sessionPath) throw new Error("Source session path mismatch");
  const bytes = readSessionBytes(sessionPath, "legacy-scout");
  const lines = bytes.toString("utf8").trimEnd().split("\n");
  if (lines.length > 50001) throw new Error("Unsupported source history size");
  const entries = lines.map(line => JSON.parse(line));
  const [header, ...history] = entries;
  if (header.type !== "session" || header.version !== 3 || header.id !== job.id || header.cwd !== job.cwd || !history.length) {
    throw new Error("Unsupported source session header/version/identity");
  }
  const ids = new Set<string>();
  for (const entry of history) {
    if (!SESSION_ENTRY_TYPES.has(entry.type) || !/^[A-Za-z0-9-]{1,128}$/.test(entry.id ?? "") || ids.has(entry.id) ||
        (entry.parentId !== null && !ids.has(entry.parentId)) || typeof entry.timestamp !== "string") throw new Error("Malformed source history tree");
    if (entry.type === "message" && (!entry.message || !["system", "user", "assistant", "toolResult", "custom", "bashExecution", "branchSummary", "compactionSummary"].includes(entry.message.role) ||
        !sessionContent(entry.message.content, "legacy-scout"))) throw new Error("Malformed source message");
    if (entry.type === "message" && entry.message.role === "assistant" &&
        (!Array.isArray(entry.message.content) || !["provider", "model", "api"].every(key => typeof entry.message[key] === "string" && entry.message[key]) ||
          !["stop", "length", "toolUse", "error", "aborted"].includes(entry.message.stopReason))) throw new Error("Unsupported source assistant metadata");
    if (entry.type === "compaction" && entry.firstKeptEntryId !== entry.id && !ids.has(entry.firstKeptEntryId)) throw new Error("Malformed source compaction boundary");
    if (entry.type === "context_edit" && !ids.has(entry.targetId)) throw new Error("Malformed source context edit");
    ids.add(entry.id);
  }
  // Use Pi's tree/context algorithms for model and thinking selection, including compaction.
  const { context, branch, lastAssistant: assistant } = projectSession(job.cwd, entries);
  const model = context.model;
  const thinking = context.thinkingLevel;
  if (!model || !assistant || assistant.message.stopReason !== "stop" || assistant.message.provider !== model.provider || assistant.message.model !== model.modelId ||
      !branch.some(e => e.type === "thinking_level_change") || !THINKING_LEVELS.includes(thinking as any) ||
      (assistant.message.thinkingLevel !== undefined && assistant.message.thinkingLevel !== thinking)) {
    throw new Error("Unsupported or ambiguous source model/thinking metadata");
  }
  if (job.continuation !== undefined) {
    const filter = newExecutionEntryFilter(job.continuation, job.id);
    const newAnswer = entries.some(e => filter(e) && e.type === "message" && e.message?.role === "assistant");
    if (!continuationProvenance(job.continuation) || !newAnswer) throw new Error("Invalid inherited source boundary");
  }
  const provenance: ContinuationProvenance = buildContinuationProvenance(job.id, header.id, history);
  return { snapshot, bytes, provenance, workspace: { mode: job.mode, cwd: job.cwd, sourceRoot: job.sourceRoot },
    model: `${model.provider}/${model.modelId}`, provider: model.provider,
    modelId: model.modelId, thinking: thinking as typeof THINKING_LEVELS[number],
    fingerprint: createHash("sha256").update(JSON.stringify(job)).update(bytes).digest("hex") };
}
