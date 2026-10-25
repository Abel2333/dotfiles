import { continuationProvenance, newExecutionEntryFilter } from "./continuation-boundary.mjs";
import { constants as fsConstants } from "node:fs";
import * as fs from "node:fs/promises";

/** Default newest-first selection size for the model-facing metrics tool. */
export const METRICS_DEFAULT_LIMIT = 20;
/** Maximum newest-first selection size for the model-facing metrics tool. */
export const METRICS_MAX_LIMIT = 100;

const MAX_JOB_DIRECTORIES = 400;
const MAX_SESSION_FILES = 8;
const MAX_APPROVAL_FILES = 64;
const MAX_METADATA_BYTES = 128 * 1024;
const MAX_LIVE_BYTES = 128 * 1024;
const MAX_ACTIVITY_BYTES = 512 * 1024;
const MAX_SESSION_BYTES = 512 * 1024;
const MAX_APPROVAL_BYTES = 64 * 1024;
const MAX_SECURITY_LOG_BYTES = 256 * 1024;
const MAX_JSONL_LINES = 1_000;
const MAX_ACTIVITY_EVENTS = 1_000;
const MAX_JSONL_LINE_BYTES = 64 * 1024;
const MAX_OUTPUT_BYTES = 192 * 1024;
const SAFE_JOB_ID = /^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/;
const SAFE_MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/;
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
const AGENTS = new Set(["scout", "feasibility", "reviewer", "implementer"]);
const STATES = new Set([
  "queued",
  "running",
  "aborting",
  "completed",
  "failed",
  "aborted",
  "orphaned",
]);
const THINKING_LEVELS = new Set([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);
const TERMINAL_STATES = new Set(["completed", "failed", "aborted", "orphaned"]);
const ACTIVE_STATES = new Set(["queued", "running", "aborting"]);
const RUNNING_STATES = new Set(["running", "aborting"]);
const TOOL_CATEGORIES = new Set([
  "bash",
  "powershell",
  "read",
  "grep",
  "find",
  "ls",
  "edit",
  "write",
  "python",
  "subagent",
]);
const USAGE_FIELDS = [
  "input",
  "output",
  "cacheRead",
  "cacheWrite",
  "cost",
  "contextTokens",
  "turns",
];
const SESSION_USAGE_FIELDS = USAGE_FIELDS.filter((key) => key !== "turns");
const DESCRIPTOR_ROOT = "/proc/self/fd";

function asRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value
    : undefined;
}

function finiteNumber(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function nonNegativeNumber(value) {
  const number = finiteNumber(value);
  return number !== undefined && number >= 0 ? number : undefined;
}

function safeLeaf(name) {
  return (
    typeof name === "string" &&
    name.length > 0 &&
    name.length <= 255 &&
    name !== "." &&
    name !== ".." &&
    !name.includes("/") &&
    !name.includes("\\")
  );
}

function toIsoUtc(value) {
  if (typeof value !== "string" || !ISO_UTC.test(value)) return undefined;
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return undefined;
  const normalized = new Date(time).toISOString();
  if (value.length === 20 && normalized === `${value.slice(0, 19)}.000Z`) {
    return normalized;
  }
  return normalized === value ? normalized : undefined;
}

function toTimestamp(value) {
  const normalized = toIsoUtc(value);
  return normalized ? Date.parse(normalized) : undefined;
}

function safeModel(value) {
  return typeof value === "string" && SAFE_MODEL.test(value) ? value : "unknown";
}

function safeAgent(value) {
  return typeof value === "string" && AGENTS.has(value) ? value : "unknown";
}

function safeState(value) {
  return typeof value === "string" && STATES.has(value) ? value : "unknown";
}

function safeThinking(value) {
  return typeof value === "string" && THINKING_LEVELS.has(value)
    ? value
    : null;
}

function safeToolCategory(value) {
  return typeof value === "string" && TOOL_CATEGORIES.has(value)
    ? value
    : "other";
}

function increment(target, key, amount = 1) {
  target[key] = (target[key] ?? 0) + amount;
}

function createCounters() {
  return {
    directoriesRead: 0,
    directoriesSkipped: 0,
    directoriesUnsafe: 0,
    metadataRead: 0,
    metadataInvalid: 0,
    metadataUnreadable: 0,
    filesRead: 0,
    filesUnreadable: 0,
    bytesRead: 0,
    linesRead: 0,
    invalidJsonRecords: 0,
  };
}

function createTruncationCounters() {
  return {
    directoriesCapped: 0,
    sessionFilesCapped: 0,
    approvalFilesCapped: 0,
    filesCapped: 0,
    linesCapped: 0,
    longLinesSkipped: 0,
    activityEventsCapped: 0,
    outputCapped: 0,
    outputJobsOmitted: 0,
  };
}

function emptyUsage() {
  return Object.fromEntries(USAGE_FIELDS.map((key) => [key, null]));
}

function emptyUsageFieldCoverage() {
  return Object.fromEntries(USAGE_FIELDS.map((key) => [key, 0]));
}

function emptyUsageFieldSources() {
  return Object.fromEntries(USAGE_FIELDS.map((key) => [key, "unobserved"]));
}

function extractUsage(value) {
  const record = asRecord(value);
  if (!record) return undefined;
  const usage = {
    input: nonNegativeNumber(record.input),
    output: nonNegativeNumber(record.output),
    cacheRead: nonNegativeNumber(record.cacheRead),
    cacheWrite: nonNegativeNumber(record.cacheWrite),
    cost: nonNegativeNumber(
      typeof record.cost === "number" ? record.cost : asRecord(record.cost)?.total,
    ),
    contextTokens: nonNegativeNumber(record.contextTokens ?? record.totalTokens),
    turns: nonNegativeNumber(record.turns),
  };
  return Object.values(usage).some((item) => item !== undefined) ? usage : undefined;
}

function mergeUsage(target, source) {
  for (const key of USAGE_FIELDS) {
    if (source?.[key] !== undefined) target[key] = source[key];
  }
  return target;
}

function hasSessionUsage(source) {
  return SESSION_USAGE_FIELDS.some((key) => source?.[key] !== undefined);
}

function addSessionUsage(target, coverage, source) {
  for (const key of SESSION_USAGE_FIELDS) {
    const value = source?.[key];
    if (value === undefined) continue;
    coverage[key] += 1;
    if (key === "contextTokens") target[key] = value;
    else target[key] = (target[key] ?? 0) + value;
  }
}

function parseFilters(filters) {
  if (filters === undefined) return {
    jobId: undefined,
    since: undefined,
    until: undefined,
    agent: undefined,
    model: undefined,
    state: undefined,
    limit: METRICS_DEFAULT_LIMIT,
  };
  const record = asRecord(filters);
  if (!record) throw new Error("Metrics parameters must be an object");
  const allowed = new Set(["jobId", "since", "until", "agent", "model", "state", "limit"]);
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) throw new Error(`Unsupported metrics parameter: ${key}`);
  }
  const jobId = record.jobId;
  if (jobId !== undefined && (typeof jobId !== "string" || !SAFE_JOB_ID.test(jobId))) {
    throw new Error("jobId must be a safe job ID or unique prefix");
  }
  const since = record.since === undefined ? undefined : toIsoUtc(record.since);
  if (record.since !== undefined && !since) {
    throw new Error("since must be an ISO UTC timestamp");
  }
  const until = record.until === undefined ? undefined : toIsoUtc(record.until);
  if (record.until !== undefined && !until) {
    throw new Error("until must be an ISO UTC timestamp");
  }
  if (since && until && Date.parse(since) > Date.parse(until)) {
    throw new Error("since must not be later than until");
  }
  if (record.agent !== undefined && (typeof record.agent !== "string" || !AGENTS.has(record.agent))) {
    throw new Error("agent must be an existing subagent role");
  }
  if (record.model !== undefined && (typeof record.model !== "string" || !SAFE_MODEL.test(record.model))) {
    throw new Error("model must be a safe exact model identifier");
  }
  if (record.state !== undefined && (typeof record.state !== "string" || !STATES.has(record.state))) {
    throw new Error("state must be an existing job state");
  }
  const limit = record.limit ?? METRICS_DEFAULT_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > METRICS_MAX_LIMIT) {
    throw new Error(`limit must be an integer from 1 through ${METRICS_MAX_LIMIT}`);
  }
  return {
    jobId,
    since,
    until,
    agent: record.agent,
    model: record.model,
    state: record.state,
    limit,
  };
}

function parseNow(value) {
  if (value instanceof Date && Number.isFinite(value.getTime())) return value.getTime();
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && Number.isFinite(Date.parse(value))) return Date.parse(value);
  throw new Error("Metrics clock must be a valid timestamp");
}

function descriptorReaderSupported() {
  return (
    process.platform === "linux" &&
    Number.isInteger(fsConstants.O_DIRECTORY) &&
    Number.isInteger(fsConstants.O_NOFOLLOW) &&
    Number.isInteger(fsConstants.O_NONBLOCK)
  );
}

function descriptorDirectoryFlags() {
  return (
    fsConstants.O_RDONLY |
    fsConstants.O_DIRECTORY |
    fsConstants.O_NOFOLLOW |
    fsConstants.O_NONBLOCK
  );
}

function descriptorFileFlags() {
  return fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK;
}

function descriptorDirectoryPath(directory) {
  return `${DESCRIPTOR_ROOT}/${directory.handle.fd}/.`;
}

function descriptorChildPath(directory, name) {
  return `${DESCRIPTOR_ROOT}/${directory.handle.fd}/${name}`;
}

function sameNode(left, right) {
  return left.dev === right.dev && left.ino === right.ino;
}

async function closePinnedDirectory(directory) {
  const handle = directory?.handle;
  if (!handle) return;
  directory.handle = undefined;
  await handle.close().catch(() => undefined);
}

async function runBeforeChildOpen(testHooks, parentKind, name, type) {
  if (typeof testHooks?.beforeChildOpen !== "function") return;
  await testHooks.beforeChildOpen({ parentKind, name, type });
}

async function safeRoot(storeRoot) {
  if (!descriptorReaderSupported()) {
    throw new Error(
      "Subagent metrics store is unavailable: secure descriptor reads require Linux /proc support",
    );
  }
  let rootKnown = false;
  let handle;
  try {
    const supplied = await fs.lstat(storeRoot);
    rootKnown = true;
    if (!supplied.isDirectory() || supplied.isSymbolicLink()) {
      throw new Error("Subagent metrics store is unavailable");
    }
    const resolved = await fs.realpath(storeRoot);
    const expected = await fs.lstat(resolved);
    if (!expected.isDirectory() || expected.isSymbolicLink()) {
      throw new Error("Subagent metrics store is unavailable");
    }
    handle = await fs.open(resolved, descriptorDirectoryFlags());
    const actual = await handle.stat();
    if (!actual.isDirectory() || !sameNode(actual, expected)) {
      throw new Error("Subagent metrics store is unavailable");
    }
    // A Linux proc descriptor path resolves below this pinned directory FD.
    const probe = await fs.open(descriptorDirectoryPath({ handle }), descriptorDirectoryFlags());
    try {
      if (!sameNode(await probe.stat(), actual)) {
        throw new Error("Subagent metrics store is unavailable");
      }
    } finally {
      await probe.close().catch(() => undefined);
    }
    const root = { handle };
    handle = undefined;
    return root;
  } catch (error) {
    await handle?.close().catch(() => undefined);
    if (!rootKnown && error?.code === "ENOENT") return undefined;
    if (error instanceof Error && error.message.startsWith("Subagent metrics store is unavailable")) {
      throw error;
    }
    throw new Error("Subagent metrics store is unavailable");
  }
}

async function boundedDirectoryEntries(directory, limit) {
  const entries = [];
  let capped = false;
  let handle;
  try {
    handle = await fs.opendir(descriptorDirectoryPath(directory));
    for await (const entry of handle) {
      if (entries.length >= limit) {
        capped = true;
        break;
      }
      entries.push({
        name: entry.name,
        isDirectory: entry.isDirectory(),
        isFile: entry.isFile(),
        isSymbolicLink: entry.isSymbolicLink(),
      });
    }
  } catch {
    return { entries: [], capped: false, unreadable: true };
  } finally {
    await handle?.close().catch(() => undefined);
  }
  entries.sort((left, right) => left.name.localeCompare(right.name));
  return { entries, capped, unreadable: false };
}

async function openPinnedDirectory(parent, name, parentKind, testHooks) {
  if (!safeLeaf(name)) return undefined;
  let handle;
  try {
    const candidate = descriptorChildPath(parent, name);
    const checked = await fs.lstat(candidate);
    if (!checked.isDirectory() || checked.isSymbolicLink()) return undefined;
    await runBeforeChildOpen(testHooks, parentKind, name, "directory");
    handle = await fs.open(candidate, descriptorDirectoryFlags());
    if (!(await handle.stat()).isDirectory()) return undefined;
    const directory = { handle };
    handle = undefined;
    return directory;
  } catch {
    return undefined;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function openPinnedFile(parent, name, parentKind, testHooks) {
  if (!safeLeaf(name)) return undefined;
  let handle;
  try {
    const candidate = descriptorChildPath(parent, name);
    const checked = await fs.lstat(candidate);
    if (!checked.isFile() || checked.isSymbolicLink()) return undefined;
    await runBeforeChildOpen(testHooks, parentKind, name, "file");
    handle = await fs.open(candidate, descriptorFileFlags());
    if (!(await handle.stat()).isFile()) return undefined;
    const file = handle;
    handle = undefined;
    return file;
  } catch {
    return undefined;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function readBoundedFile(handle, maxBytes, scan, truncation) {
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) return { status: "unsafe" };
    const length = Math.min(stat.size, maxBytes);
    const buffer = Buffer.alloc(length);
    let offset = 0;
    while (offset < length) {
      const read = await handle.read(buffer, offset, length - offset, offset);
      if (read.bytesRead === 0) break;
      offset += read.bytesRead;
    }
    increment(scan, "filesRead");
    increment(scan, "bytesRead", offset);
    const capped = stat.size > maxBytes;
    if (capped) increment(truncation, "filesCapped");
    return {
      status: "ok",
      text: buffer.subarray(0, offset).toString("utf8"),
      capped,
    };
  } catch {
    increment(scan, "filesUnreadable");
    return { status: "unreadable" };
  }
}

async function readBoundedChildFile(parent, name, maxBytes, scan, truncation, parentKind, testHooks) {
  const file = await openPinnedFile(parent, name, parentKind, testHooks);
  if (!file) return { status: "missing" };
  try {
    return await readBoundedFile(file, maxBytes, scan, truncation);
  } finally {
    await file.close().catch(() => undefined);
  }
}

async function readJsonFile(parent, name, maxBytes, scan, truncation, parentKind, testHooks) {
  const read = await readBoundedChildFile(
    parent,
    name,
    maxBytes,
    scan,
    truncation,
    parentKind,
    testHooks,
  );
  if (read.status !== "ok") return read;
  if (read.capped) return { status: "capped" };
  try {
    return { status: "ok", value: JSON.parse(read.text) };
  } catch {
    return { status: "invalid" };
  }
}

function parseJsonLines(text, capped, options, scan, truncation, onValue) {
  const rawLines = text.split("\n");
  const completeLineCount = rawLines.length - (capped && !text.endsWith("\n") ? 1 : 0);
  let linesProcessed = 0;
  let values = 0;
  let invalidRecords = 0;
  let lineCapReached = false;
  let longLinesSkipped = 0;
  for (let index = 0; index < completeLineCount; index += 1) {
    if (linesProcessed >= options.maxLines) {
      increment(truncation, "linesCapped");
      lineCapReached = true;
      break;
    }
    const line = rawLines[index];
    if (!line.trim()) continue;
    linesProcessed += 1;
    increment(scan, "linesRead");
    if (Buffer.byteLength(line, "utf8") > MAX_JSONL_LINE_BYTES) {
      increment(truncation, "longLinesSkipped");
      longLinesSkipped += 1;
      continue;
    }
    try {
      const value = JSON.parse(line);
      values += 1;
      onValue(value);
    } catch {
      invalidRecords += 1;
      increment(scan, "invalidJsonRecords");
    }
  }
  if (capped) increment(truncation, "linesCapped");
  return {
    linesProcessed,
    values,
    invalidRecords,
    capped,
    partial: capped || lineCapReached || longLinesSkipped > 0 || invalidRecords > 0,
  };
}

function sanitizeJobMetadata(value, directoryName) {
  const record = asRecord(value);
  if (!record || record.id !== directoryName || !SAFE_JOB_ID.test(directoryName)) {
    return undefined;
  }
  return {
    id: directoryName,
    agent: safeAgent(record.agent),
    model: safeModel(record.model),
    state: safeState(record.state),
    createdAt: toIsoUtc(record.createdAt),
    startedAt: toIsoUtc(record.startedAt),
    endedAt: toIsoUtc(record.endedAt),
    requestedThinking: safeThinking(record.thinking),
    continuation: record.continuation === undefined ? undefined : continuationProvenance(record.continuation) ?? null,
    exitCode: finiteNumber(record.exitCode),
    hasStopReason: typeof record.stopReason === "string" && record.stopReason.length > 0,
    hasErrorMessage: typeof record.errorMessage === "string" && record.errorMessage.length > 0,
  };
}

function matchesFilters(metadata, filters) {
  if (filters.agent && metadata.agent !== filters.agent) return false;
  if (filters.model && metadata.model !== filters.model) return false;
  if (filters.state && metadata.state !== filters.state) return false;
  const created = metadata.createdAt ? Date.parse(metadata.createdAt) : undefined;
  if (filters.since && (created === undefined || created < Date.parse(filters.since))) return false;
  if (filters.until && (created === undefined || created > Date.parse(filters.until))) return false;
  return true;
}

function jobSort(left, right) {
  const leftTime = left.metadata.createdAt ? Date.parse(left.metadata.createdAt) : -Infinity;
  const rightTime = right.metadata.createdAt ? Date.parse(right.metadata.createdAt) : -Infinity;
  if (leftTime !== rightTime) return rightTime - leftTime;
  return left.metadata.id.localeCompare(right.metadata.id);
}

function timingFor(metadata, now) {
  const created = metadata.createdAt ? Date.parse(metadata.createdAt) : undefined;
  const started = metadata.startedAt ? Date.parse(metadata.startedAt) : undefined;
  const ended = metadata.endedAt ? Date.parse(metadata.endedAt) : undefined;
  const terminal = TERMINAL_STATES.has(metadata.state);
  const active = ACTIVE_STATES.has(metadata.state);
  const running = RUNNING_STATES.has(metadata.state);
  const unknown = !terminal && !active;
  const elapsedEnd = terminal ? ended : active ? now : ended;
  const runningEnd = terminal ? ended : running ? now : unknown ? ended : undefined;
  const elapsedMs =
    created !== undefined && elapsedEnd !== undefined && elapsedEnd >= created
      ? elapsedEnd - created
      : null;
  const queueMs =
    created !== undefined &&
    started !== undefined &&
    started >= created &&
    (!unknown || ended !== undefined)
      ? started - created
      : null;
  const runningMs =
    started !== undefined && runningEnd !== undefined && runningEnd >= started
      ? runningEnd - started
      : null;
  return {
    elapsedMs,
    queueMs,
    runningMs,
    elapsedCoverage: terminal
      ? ended === undefined
        ? "missing-ended-at"
        : "recorded"
      : active
        ? metadata.state === "queued"
          ? "queued-to-query-time"
          : "running-to-query-time"
        : ended === undefined
          ? "unknown-state"
          : "recorded-ended-at-unknown-state",
    queueCoverage: unknown
      ? ended === undefined
        ? "unknown-state"
        : "recorded-with-unknown-state"
      : started === undefined
        ? "missing-started-at"
        : "recorded",
    runningCoverage: terminal
      ? ended === undefined
        ? "missing-ended-at"
        : "recorded"
      : running
        ? "running-to-query-time"
        : unknown
          ? ended === undefined
            ? "unknown-state"
            : "recorded-ended-at-unknown-state"
          : "not-running",
  };
}

function summarizeNumbers(values, total = values.length) {
  const sorted = values
    .filter((value) => typeof value === "number" && Number.isFinite(value) && value >= 0)
    .sort((left, right) => left - right);
  const percentile = (fraction) => {
    if (sorted.length === 0) return null;
    const index = Math.max(0, Math.ceil(sorted.length * fraction) - 1);
    return sorted[index];
  };
  const sum = sorted.reduce((totalValue, value) => totalValue + value, 0);
  return {
    sampleCount: sorted.length,
    unknownCount: Math.max(0, total - sorted.length),
    min: sorted.length ? sorted[0] : null,
    mean: sorted.length ? sum / sorted.length : null,
    median: percentile(0.5),
    p90: percentile(0.9),
    p95: percentile(0.95),
    max: sorted.length ? sorted[sorted.length - 1] : null,
  };
}

function unionIntervals(intervals) {
  if (intervals.length === 0) return 0;
  const sorted = [...intervals].sort((left, right) => left.start - right.start || left.end - right.end);
  let total = 0;
  let start = sorted[0].start;
  let end = sorted[0].end;
  for (const interval of sorted.slice(1)) {
    if (interval.start <= end) {
      end = Math.max(end, interval.end);
      continue;
    }
    total += end - start;
    start = interval.start;
    end = interval.end;
  }
  return total + end - start;
}

async function collectActivity(jobDir, scan, truncation, testHooks) {
  const result = {
    eventsObserved: 0,
    startsAfterFirstSequence: false,
    firstSequence: null,
    firstSequenceCoverage: "missing",
    closedIntervals: 0,
    unionMs: null,
    naiveParallelSumMs: null,
    openStarts: 0,
    unmatchedEnds: 0,
    toolFailures: 0,
    invalidRecords: 0,
    coverage: "missing",
  };
  const read = await readBoundedChildFile(
    jobDir,
    "activity.jsonl",
    MAX_ACTIVITY_BYTES,
    scan,
    truncation,
    "job",
    testHooks,
  );
  if (read.status !== "ok") {
    result.coverage = read.status;
    return result;
  }
  const starts = new Map();
  const intervals = [];
  let firstParsedEvent = false;
  let eventCapReached = false;
  const parsed = parseJsonLines(
    read.text,
    read.capped,
    { maxLines: MAX_JSONL_LINES },
    scan,
    truncation,
    (value) => {
      if (!firstParsedEvent) {
        firstParsedEvent = true;
        const sequence = finiteNumber(asRecord(value)?.seq);
        result.firstSequence = sequence ?? null;
        result.firstSequenceCoverage = sequence === 1 ? "complete" : "partial";
        result.startsAfterFirstSequence = sequence !== undefined && sequence > 1;
      }
      if (result.eventsObserved >= MAX_ACTIVITY_EVENTS) {
        eventCapReached = true;
        return;
      }
      const event = asRecord(value);
      if (!event) return;
      result.eventsObserved += 1;
      const eventType = typeof event.type === "string" ? event.type : "";
      const toolCallId = typeof event.toolCallId === "string" ? event.toolCallId : undefined;
      const timestamp = toTimestamp(event.timestamp);
      if (eventType === "tool_start" && toolCallId && timestamp !== undefined) {
        if (starts.has(toolCallId)) result.openStarts += 1;
        starts.set(toolCallId, timestamp);
        return;
      }
      if (eventType === "tool_end") {
        const start = toolCallId ? starts.get(toolCallId) : undefined;
        if (start === undefined || timestamp === undefined || timestamp < start) {
          result.unmatchedEnds += 1;
        } else {
          intervals.push({ start, end: timestamp });
          starts.delete(toolCallId);
          result.closedIntervals += 1;
        }
        const data = asRecord(event.data);
        if (data?.isError === true) result.toolFailures += 1;
      }
    },
  );
  result.invalidRecords = parsed.invalidRecords;
  if (!firstParsedEvent) {
    result.firstSequenceCoverage = parsed.partial ? "unknown" : "empty";
  }
  if (eventCapReached) increment(truncation, "activityEventsCapped");
  result.openStarts += starts.size;
  result.naiveParallelSumMs = intervals.reduce((sum, interval) => sum + interval.end - interval.start, 0);
  result.unionMs = unionIntervals(intervals);
  result.coverage =
    parsed.partial || eventCapReached || result.firstSequenceCoverage === "partial"
      ? "partial"
      : "complete";
  return result;
}

async function collectSessions(jobDir, scan, truncation, testHooks, metadata) {
  const result = {
    assistantMessages: 0,
    durationValues: [],
    durationMissing: 0,
    fallbackUsage: emptyUsage(),
    fallbackUsageCoverage: emptyUsageFieldCoverage(),
    fallbackUsageMessages: 0,
    filesRead: 0,
    filesCapped: 0,
    invalidRecords: 0,
    coverage: "missing",
  };
  const sessionsDir = await openPinnedDirectory(jobDir, "sessions", "job", testHooks);
  if (!sessionsDir) return result;
  try {
    const listed = await boundedDirectoryEntries(sessionsDir, MAX_SESSION_FILES);
    if (listed.unreadable) {
      result.coverage = "unreadable";
      return result;
    }
    if (listed.capped) increment(truncation, "sessionFilesCapped");
    const entries = listed.entries
      .filter((entry) => entry.isFile && !entry.isSymbolicLink && entry.name.endsWith(".jsonl"))
      .sort((left, right) => right.name.localeCompare(left.name));
    let partial = listed.capped;
    for (const entry of entries) {
      const read = await readBoundedChildFile(
        sessionsDir,
        entry.name,
        MAX_SESSION_BYTES,
        scan,
        truncation,
        "sessions",
        testHooks,
      );
      if (read.status !== "ok") {
        partial = true;
        continue;
      }
      result.filesRead += 1;
      if (read.capped) {
        result.filesCapped += 1;
        partial = true;
      }
      const isNewEntry = newExecutionEntryFilter(metadata.continuation, metadata.id);
      const parsed = parseJsonLines(
        read.text,
        read.capped,
        { maxLines: MAX_JSONL_LINES },
        scan,
        truncation,
        (value) => {
          if (!isNewEntry(value)) return;
          const entryValue = asRecord(value);
          const message = asRecord(entryValue?.message);
          if (entryValue?.type !== "message" || message?.role !== "assistant") return;
          result.assistantMessages += 1;
          const duration = nonNegativeNumber(message.durationMs);
          if (duration === undefined) result.durationMissing += 1;
          else result.durationValues.push(duration);
          const usage = extractUsage(message.usage);
          if (hasSessionUsage(usage)) {
            addSessionUsage(result.fallbackUsage, result.fallbackUsageCoverage, usage);
            result.fallbackUsageMessages += 1;
          }
        },
      );
      result.invalidRecords += parsed.invalidRecords;
      if (parsed.partial) partial = true;
    }
    result.coverage = result.filesRead === 0 ? "missing" : partial ? "partial" : "complete";
    return result;
  } finally {
    await closePinnedDirectory(sessionsDir);
  }
}

async function collectApprovals(jobDir, now, scan, truncation, testHooks) {
  const result = {
    requests: 0,
    allowed: 0,
    denied: 0,
    unknownDecisions: 0,
    pending: 0,
    expired: 0,
    unmatchedResponses: 0,
    waitValues: [],
    waitUnknown: 0,
    coverage: "missing",
  };
  const approvalsDir = await openPinnedDirectory(jobDir, "approvals", "job", testHooks);
  if (!approvalsDir) return result;
  try {
    const listed = await boundedDirectoryEntries(approvalsDir, MAX_APPROVAL_FILES);
    if (listed.unreadable) {
      result.coverage = "unreadable";
      return result;
    }
    if (listed.capped) increment(truncation, "approvalFilesCapped");
    const requests = new Map();
    const responses = new Map();
    let partial = listed.capped;
    for (const entry of listed.entries) {
      if (!entry.isFile || entry.isSymbolicLink) continue;
      const requestMatch = /^(.*)\.request\.json$/.exec(entry.name);
      const responseMatch = /^(.*)\.response\.json$/.exec(entry.name);
      if (!requestMatch && !responseMatch) continue;
      const read = await readBoundedChildFile(
        approvalsDir,
        entry.name,
        MAX_APPROVAL_BYTES,
        scan,
        truncation,
        "approvals",
        testHooks,
      );
      if (read.status !== "ok" || read.capped) {
        partial = true;
        continue;
      }
      try {
        const value = asRecord(JSON.parse(read.text));
        if (!value) {
          partial = true;
          continue;
        }
        if (requestMatch) {
          requests.set(requestMatch[1], {
            createdAt: toTimestamp(value.createdAt),
            expiresAt: toTimestamp(value.expiresAt),
          });
        } else if (responseMatch) {
          responses.set(responseMatch[1], {
            decidedAt: toTimestamp(value.decidedAt),
            decision: typeof value.decision === "string" ? value.decision : "unknown",
          });
        }
      } catch {
        partial = true;
      }
    }
    for (const [id, request] of requests) {
      result.requests += 1;
      const response = responses.get(id);
      if (!response) {
        if (request.expiresAt !== undefined && request.expiresAt <= now) result.expired += 1;
        else result.pending += 1;
        continue;
      }
      if (response.decision === "allow") result.allowed += 1;
      else if (response.decision === "deny") result.denied += 1;
      else result.unknownDecisions += 1;
      if (request.createdAt === undefined || response.decidedAt === undefined || response.decidedAt < request.createdAt) {
        result.waitUnknown += 1;
      } else {
        result.waitValues.push(response.decidedAt - request.createdAt);
      }
    }
    for (const id of responses.keys()) {
      if (!requests.has(id)) result.unmatchedResponses += 1;
    }
    result.coverage = requests.size === 0 && responses.size === 0 ? "missing" : partial ? "partial" : "complete";
    return result;
  } finally {
    await closePinnedDirectory(approvalsDir);
  }
}

async function collectSecurity(jobDir, scan, truncation, testHooks) {
  const result = {
    hintCount: 0,
    blockCount: 0,
    allowedCount: 0,
    hintsByTool: {},
    blocksByTool: {},
    invalidRecords: 0,
    coverage: "missing",
  };
  const logsDir = await openPinnedDirectory(jobDir, "security-logs", "job", testHooks);
  if (!logsDir) return result;
  try {
    const read = await readBoundedChildFile(
      logsDir,
      "security.log",
      MAX_SECURITY_LOG_BYTES,
      scan,
      truncation,
      "security-logs",
      testHooks,
    );
    if (read.status !== "ok") {
      result.coverage = read.status;
      return result;
    }
    const parsed = parseJsonLines(
      read.text,
      read.capped,
      { maxLines: MAX_JSONL_LINES },
      scan,
      truncation,
      (value) => {
        const entry = asRecord(value);
        if (!entry) return;
        const tool = safeToolCategory(entry.tool);
        if (entry.action === "hint") {
          result.hintCount += 1;
          increment(result.hintsByTool, tool);
        } else if (entry.action === "blocked") {
          result.blockCount += 1;
          increment(result.blocksByTool, tool);
        } else if (entry.action === "allowed") {
          result.allowedCount += 1;
        }
      },
    );
    result.invalidRecords = parsed.invalidRecords;
    result.coverage = parsed.partial ? "partial" : "complete";
    return result;
  } finally {
    await closePinnedDirectory(logsDir);
  }
}

function failureCategories(metadata, activity, live) {
  const categories = {};
  if (metadata.state === "failed") increment(categories, "job_failed");
  if (metadata.state === "orphaned") increment(categories, "job_orphaned");
  if (metadata.exitCode !== undefined && metadata.exitCode !== 0) {
    increment(categories, "process_exit_nonzero");
  }
  if (metadata.hasStopReason || metadata.hasErrorMessage || live.hasErrorMessage) {
    increment(categories, "recorded_failure");
  }
  if (activity.toolFailures > 0) increment(categories, "tool_error", activity.toolFailures);
  return categories;
}

async function collectJobMetrics(candidate, now, scan, truncation, testHooks) {
  const { jobDir, metadata } = candidate;
  const liveFile = await readJsonFile(
    jobDir,
    "live.json",
    MAX_LIVE_BYTES,
    scan,
    truncation,
    "job",
    testHooks,
  );
  const liveRecord = liveFile.status === "ok" ? asRecord(liveFile.value) : undefined;
  const liveUsage = extractUsage(liveRecord?.usage);
  const live = {
    usage: liveUsage,
    hasErrorMessage: typeof liveRecord?.errorMessage === "string" && liveRecord.errorMessage.length > 0,
    coverage: liveFile.status === "ok" ? "complete" : liveFile.status,
  };
  const [activity, sessions, approvals, security] = await Promise.all([
    collectActivity(jobDir, scan, truncation, testHooks),
    collectSessions(jobDir, scan, truncation, testHooks, metadata),
    collectApprovals(jobDir, now, scan, truncation, testHooks),
    collectSecurity(jobDir, scan, truncation, testHooks),
  ]);
  const usage = emptyUsage();
  const fieldCoverage = emptyUsageFieldCoverage();
  const fieldSources = emptyUsageFieldSources();
  let usageSource = "unavailable";
  if (live.usage) {
    mergeUsage(usage, live.usage);
    usageSource = "live";
    for (const key of USAGE_FIELDS) {
      if (live.usage[key] === undefined) continue;
      fieldCoverage[key] = 1;
      fieldSources[key] = "live";
    }
  } else if (sessions.fallbackUsageMessages > 0) {
    mergeUsage(usage, sessions.fallbackUsage);
    usageSource = "session";
    for (const key of SESSION_USAGE_FIELDS) {
      if (sessions.fallbackUsageCoverage[key] === 0) continue;
      fieldCoverage[key] = 1;
      fieldSources[key] = "session";
    }
  }
  if (usage.turns === null && sessions.assistantMessages > 0) {
    usage.turns = sessions.assistantMessages;
    fieldCoverage.turns = 1;
    fieldSources.turns = "assistant-message-count";
    if (usageSource === "unavailable") usageSource = "assistant-message-count";
  }
  const timing = timingFor(metadata, now);
  const result = {
    id: metadata.id,
    agent: metadata.agent,
    model: metadata.model,
    state: metadata.state,
    createdAt: metadata.createdAt,
    startedAt: metadata.startedAt,
    endedAt: metadata.endedAt,
    requestedThinking: metadata.requestedThinking,
    ...(metadata.continuation ? { continuation: metadata.continuation } : {}),
    timing,
    usage: {
      source: usageSource,
      values: usage,
      coverage: {
        live: live.coverage,
        sessions: sessions.coverage,
        assistantMessagesObserved: sessions.assistantMessages,
        invalidRecords: sessions.invalidRecords,
        fieldCoverage,
        fieldSources,
      },
    },
    modelDurationMs: {
      statistics: summarizeNumbers(
        sessions.durationValues,
        sessions.assistantMessages,
      ),
      recordedMessages: sessions.durationValues.length,
      missingMessages: sessions.durationMissing,
      coverage: sessions.coverage,
      note: "Recorded assistant duration includes provider/server and streaming latency.",
    },
    toolIntervals: {
      closedIntervals: activity.closedIntervals,
      unionMs: activity.unionMs,
      naiveParallelSumMs: activity.naiveParallelSumMs,
      openStarts: activity.openStarts,
      unmatchedEnds: activity.unmatchedEnds,
      activityFirstSequence: activity.firstSequence,
      activityFirstSequenceCoverage: activity.firstSequenceCoverage,
      activityStartsAfterFirstSequence: activity.startsAfterFirstSequence,
      invalidRecords: activity.invalidRecords,
      coverage: activity.coverage,
    },
    approvals: {
      requests: approvals.requests,
      allowed: approvals.allowed,
      denied: approvals.denied,
      unknownDecisions: approvals.unknownDecisions,
      pending: approvals.pending,
      expired: approvals.expired,
      unmatchedResponses: approvals.unmatchedResponses,
      waitMs: summarizeNumbers(approvals.waitValues, approvals.waitValues.length + approvals.waitUnknown),
      coverage: approvals.coverage,
    },
    security,
    failures: failureCategories(metadata, activity, live),
    coverage: {
      legacyOrIncomplete:
        !metadata.createdAt ||
        metadata.state === "unknown" ||
        live.coverage !== "complete" ||
        sessions.coverage !== "complete" ||
        activity.coverage !== "complete",
      running: RUNNING_STATES.has(metadata.state),
    },
  };
  Object.defineProperties(result, {
    _durationValues: { value: sessions.durationValues, enumerable: false },
    _approvalWaitValues: { value: approvals.waitValues, enumerable: false },
    _approvalWaitUnknown: { value: approvals.waitUnknown, enumerable: false },
  });
  return result;
}

function addCategoryCounts(target, source) {
  for (const [key, value] of Object.entries(source ?? {})) {
    increment(target, key, value);
  }
}

function aggregateUsage(items) {
  const totals = Object.fromEntries(USAGE_FIELDS.map((key) => [key, 0]));
  const coverage = Object.fromEntries(USAGE_FIELDS.map((key) => [key, 0]));
  const source = { live: 0, session: 0, "assistant-message-count": 0, unavailable: 0 };
  for (const item of items) {
    increment(source, item.usage.source);
    for (const key of USAGE_FIELDS) {
      const value = item.usage.values[key];
      if (item.usage.coverage.fieldCoverage[key] > 0 && typeof value === "number") {
        totals[key] += value;
        coverage[key] += 1;
      }
    }
  }
  for (const key of USAGE_FIELDS) {
    if (coverage[key] === 0) totals[key] = null;
  }
  return { values: totals, coverage, source };
}

function summarizeGroup(items, agent, model) {
  const states = {};
  const thinking = {};
  const failures = {};
  const hintsByTool = {};
  const blocksByTool = {};
  const approval = {
    requests: 0,
    allowed: 0,
    denied: 0,
    unknownDecisions: 0,
    pending: 0,
    expired: 0,
    unmatchedResponses: 0,
  };
  const tools = {
    closedIntervals: 0,
    unionMs: 0,
    unionCoverage: 0,
    naiveParallelSumMs: 0,
    naiveCoverage: 0,
    openStarts: 0,
    unmatchedEnds: 0,
    completeActivityJobs: 0,
    partialActivityJobs: 0,
  };
  const security = { hintCount: 0, blockCount: 0, allowedCount: 0 };
  const coverage = {
    legacyOrIncomplete: 0,
    running: 0,
    live: {},
    sessions: {},
    activity: {},
    approvals: {},
    security: {},
    invalidRecords: {
      sessions: 0,
      activity: 0,
      security: 0,
    },
  };
  const durationValues = [];
  let durationMessages = 0;
  let durationMissing = 0;
  const approvalWaitValues = [];
  let approvalWaitUnknown = 0;
  for (const item of items) {
    increment(states, item.state);
    increment(thinking, item.requestedThinking ?? "unspecified");
    if (item.coverage.legacyOrIncomplete) coverage.legacyOrIncomplete += 1;
    if (item.coverage.running) coverage.running += 1;
    increment(coverage.live, item.usage.coverage.live);
    increment(coverage.sessions, item.usage.coverage.sessions);
    increment(coverage.activity, item.toolIntervals.coverage);
    increment(coverage.approvals, item.approvals.coverage);
    increment(coverage.security, item.security.coverage);
    coverage.invalidRecords.sessions += item.usage.coverage.invalidRecords;
    coverage.invalidRecords.activity += item.toolIntervals.invalidRecords;
    coverage.invalidRecords.security += item.security.invalidRecords;
    addCategoryCounts(failures, item.failures);
    tools.closedIntervals += item.toolIntervals.closedIntervals;
    tools.openStarts += item.toolIntervals.openStarts;
    tools.unmatchedEnds += item.toolIntervals.unmatchedEnds;
    if (typeof item.toolIntervals.unionMs === "number") {
      tools.unionMs += item.toolIntervals.unionMs;
      tools.unionCoverage += 1;
    }
    if (typeof item.toolIntervals.naiveParallelSumMs === "number") {
      tools.naiveParallelSumMs += item.toolIntervals.naiveParallelSumMs;
      tools.naiveCoverage += 1;
    }
    if (item.toolIntervals.coverage === "complete") tools.completeActivityJobs += 1;
    else tools.partialActivityJobs += 1;
    approval.requests += item.approvals.requests;
    approval.allowed += item.approvals.allowed;
    approval.denied += item.approvals.denied;
    approval.unknownDecisions += item.approvals.unknownDecisions;
    approval.pending += item.approvals.pending;
    approval.expired += item.approvals.expired;
    approval.unmatchedResponses += item.approvals.unmatchedResponses;
    durationMessages += item.modelDurationMs.recordedMessages + item.modelDurationMs.missingMessages;
    durationMissing += item.modelDurationMs.missingMessages;
    durationValues.push(...item._durationValues);
    approvalWaitValues.push(...item._approvalWaitValues);
    approvalWaitUnknown += item._approvalWaitUnknown;
    security.hintCount += item.security.hintCount;
    security.blockCount += item.security.blockCount;
    security.allowedCount += item.security.allowedCount;
    addCategoryCounts(hintsByTool, item.security.hintsByTool);
    addCategoryCounts(blocksByTool, item.security.blocksByTool);
  }
  return {
    agent,
    model,
    jobs: items.length,
    states,
    requestedThinking: thinking,
    timing: {
      elapsedMs: summarizeNumbers(items.map((item) => item.timing.elapsedMs), items.length),
      queueMs: summarizeNumbers(items.map((item) => item.timing.queueMs), items.length),
      runningMs: summarizeNumbers(items.map((item) => item.timing.runningMs), items.length),
    },
    usage: aggregateUsage(items),
    modelDurationMs: {
      statistics: summarizeNumbers(durationValues, durationMessages),
      recordedMessages: durationMessages - durationMissing,
      missingMessages: durationMissing,
      coverage: "per-job recorded samples are summarized without inferring missing durations",
    },
    toolIntervals: {
      ...tools,
      unionMs: tools.unionCoverage ? tools.unionMs : null,
      naiveParallelSumMs: tools.naiveCoverage ? tools.naiveParallelSumMs : null,
      note: "Group totals sum each job's closed-interval union; they do not treat separate jobs as one process.",
    },
    approvals: {
      ...approval,
      waitMs: summarizeNumbers(approvalWaitValues, approvalWaitValues.length + approvalWaitUnknown),
    },
    security: {
      ...security,
      hintsByTool,
      blocksByTool,
    },
    coverage,
    failures,
  };
}

function buildGroups(items) {
  const groups = new Map();
  for (const item of items) {
    const key = `${item.agent}\u0000${item.model}`;
    const values = groups.get(key) ?? [];
    values.push(item);
    groups.set(key, values);
  }
  return [...groups.entries()]
    .map(([key, values]) => {
      const [agent, model] = key.split("\u0000");
      return summarizeGroup(values, agent, model);
    })
    .sort((left, right) => {
      const leftKey = `${left.agent}/${left.model}`;
      const rightKey = `${right.agent}/${right.model}`;
      return leftKey.localeCompare(rightKey);
    });
}

function rebuildReportSummary(report) {
  report.summary.all = summarizeGroup(report.jobs, "all", "all");
  report.summary.roleModel = buildGroups(report.jobs);
  report.summary.scope = "returned-jobs";
}

function reportBytes(report) {
  return Buffer.byteLength(JSON.stringify(report), "utf8");
}

function capReport(report) {
  report.selection.sample.returned = report.jobs.length;
  while (reportBytes(report) > MAX_OUTPUT_BYTES && report.jobs.length > 0) {
    report.jobs.pop();
    report.selection.truncation.outputCapped = 1;
    report.selection.truncation.outputJobsOmitted += 1;
    report.selection.sample.returned = report.jobs.length;
    rebuildReportSummary(report);
  }
  if (reportBytes(report) > MAX_OUTPUT_BYTES) {
    throw new Error("Subagent metrics report exceeds the fixed output cap");
  }
  return report;
}

/**
 * Aggregate bounded, sanitized historical subagent metrics.
 *
 * @param {object} filters Fixed API filters: jobId prefix, ISO UTC range, role,
 * model, state, and limit. No filesystem or code input is accepted.
 * @param {object} options Test-only dependencies: fixed storeRoot, clock, and a
 * deterministic descriptor-open seam. Runtime callers supply only the store and clock.
 * @returns {Promise<object>} Per-job and grouped numeric summaries without task,
 * prompt, path, command, output, error, security reason, or approval detail.
 * @throws {Error} When filters are invalid, a requested prefix is ambiguous, or
 * the fixed store is unsafe.
 */
export async function collectSubagentMetrics(filters = {}, options = {}) {
  const parsedFilters = parseFilters(filters);
  const now = parseNow(options.now ?? Date.now());
  const storeRoot = options.storeRoot;
  if (typeof storeRoot !== "string" || storeRoot.length === 0) {
    throw new Error("Metrics core requires a fixed store root");
  }
  const testHooks = asRecord(options.testHooks);
  const scan = createCounters();
  const truncation = createTruncationCounters();
  const root = await safeRoot(storeRoot);
  const report = {
    version: 1,
    generatedAt: new Date(now).toISOString(),
    selection: {
      limit: parsedFilters.limit,
      scan,
      sample: {
        matched: 0,
        selected: 0,
        returned: 0,
        omittedByLimit: 0,
        scanComplete: true,
      },
      truncation,
    },
    jobs: [],
    summary: {
      all: summarizeGroup([], "all", "all"),
      roleModel: [],
      scope: "returned-jobs",
      percentileMethod: "nearest-rank: sorted sample index ceil(p*n)-1; mean is arithmetic.",
      provenance: {
        usage: "live.json values are authoritative when present; otherwise observed assistant-session fields are summed. Per-field coverage and sources keep unknown usage unknown, and turns from assistant messages are counted separately.",
        modelDuration: "Recorded assistant duration includes provider/server and streaming latency; elapsed time minus tools is not labelled reasoning.",
        activity: "Tool spans use only closed tool_start/tool_end intervals. Open or unpaired spans are counted but not assigned duration.",
      },
    },
  };
  if (!root) return report;

  try {
    const listed = await boundedDirectoryEntries(root, MAX_JOB_DIRECTORIES);
    if (listed.unreadable) {
      report.selection.sample.scanComplete = false;
      return report;
    }
    if (listed.capped) {
      increment(truncation, "directoriesCapped");
      report.selection.sample.scanComplete = false;
    }

    const candidates = [];
    try {
      for (const entry of listed.entries) {
        if (!entry.isDirectory || entry.isSymbolicLink || !SAFE_JOB_ID.test(entry.name)) {
          scan.directoriesSkipped += 1;
          continue;
        }
        const jobDir = await openPinnedDirectory(root, entry.name, "root", testHooks);
        if (!jobDir) {
          scan.directoriesUnsafe += 1;
          continue;
        }
        scan.directoriesRead += 1;
        const jobFile = await readJsonFile(
          jobDir,
          "job.json",
          MAX_METADATA_BYTES,
          scan,
          truncation,
          "job",
          testHooks,
        );
        if (jobFile.status !== "ok") {
          if (jobFile.status === "invalid" || jobFile.status === "capped") scan.metadataInvalid += 1;
          else scan.metadataUnreadable += 1;
          await closePinnedDirectory(jobDir);
          continue;
        }
        scan.metadataRead += 1;
        const metadata = sanitizeJobMetadata(jobFile.value, entry.name);
        if (!metadata) {
          scan.metadataInvalid += 1;
          await closePinnedDirectory(jobDir);
          continue;
        }
        candidates.push({ jobDir, metadata });
      }

      if (parsedFilters.jobId) {
        if (listed.capped) {
          throw new Error("Cannot resolve a job ID prefix while the store scan is capped");
        }
        const matches = candidates.filter((candidate) => candidate.metadata.id.startsWith(parsedFilters.jobId));
        if (matches.length === 0) throw new Error("Unknown subagent job ID or prefix");
        if (matches.length > 1) throw new Error("Ambiguous subagent job ID prefix");
        for (const candidate of candidates) {
          if (candidate !== matches[0]) await closePinnedDirectory(candidate.jobDir);
        }
        candidates.splice(0, candidates.length, matches[0]);
      }

      const filtered = candidates.filter((candidate) => matchesFilters(candidate.metadata, parsedFilters));
      filtered.sort(jobSort);
      report.selection.sample.matched = filtered.length;
      report.selection.sample.omittedByLimit = Math.max(0, filtered.length - parsedFilters.limit);
      const selected = filtered.slice(0, parsedFilters.limit);
      report.selection.sample.selected = selected.length;
      const selectedSet = new Set(selected);
      for (const candidate of candidates) {
        if (!selectedSet.has(candidate)) await closePinnedDirectory(candidate.jobDir);
      }
      const jobs = [];
      for (const candidate of selected) {
        try {
          jobs.push(await collectJobMetrics(candidate, now, scan, truncation, testHooks));
        } finally {
          await closePinnedDirectory(candidate.jobDir);
        }
      }
      report.jobs = jobs;
      rebuildReportSummary(report);
      return capReport(report);
    } finally {
      for (const candidate of candidates) {
        await closePinnedDirectory(candidate.jobDir);
      }
    }
  } finally {
    await closePinnedDirectory(root);
  }
}

function formatNumber(value) {
  return typeof value === "number" ? String(Math.round(value)) : "unknown";
}

/**
 * Format a bounded model-facing metrics overview.
 *
 * @param {object} report Sanitized report returned by collectSubagentMetrics.
 * @returns {string} Summary that does not expose retained task or log content.
 */
export function formatSubagentMetrics(report) {
  const selection = report?.selection ?? {};
  const sample = selection.sample ?? {};
  const all = report?.summary?.all ?? {};
  const usage = all.usage?.values ?? {};
  const lines = [
    `Subagent metrics: returned ${sample.returned ?? 0}/${sample.selected ?? 0} selected job(s), matched ${sample.matched ?? 0}.`,
    `States: ${Object.entries(all.states ?? {}).map(([key, value]) => `${key}=${value}`).join(" ") || "none"}.`,
    `Usage (${all.usage?.source?.live ?? 0} live, ${all.usage?.source?.session ?? 0} session fallback): in=${formatNumber(usage.input)} out=${formatNumber(usage.output)} cache-read=${formatNumber(usage.cacheRead)} cache-write=${formatNumber(usage.cacheWrite)} turns=${formatNumber(usage.turns)}.`,
    `Elapsed p50=${formatNumber(all.timing?.elapsedMs?.median)} p95=${formatNumber(all.timing?.elapsedMs?.p95)}; queued p50=${formatNumber(all.timing?.queueMs?.median)}.`,
    `Tool closed-interval union=${formatNumber(all.toolIntervals?.unionMs)}ms, naive parallel sum=${formatNumber(all.toolIntervals?.naiveParallelSumMs)}ms, open=${all.toolIntervals?.openStarts ?? 0}, unpaired=${all.toolIntervals?.unmatchedEnds ?? 0}.`,
    `Approvals: pending=${all.approvals?.pending ?? 0} expired=${all.approvals?.expired ?? 0} allowed=${all.approvals?.allowed ?? 0} denied=${all.approvals?.denied ?? 0}.`,
  ];
  if (!sample.scanComplete || Object.values(selection.truncation ?? {}).some((value) => value > 0)) {
    lines.push("Coverage is partial where scan or truncation counters are nonzero; missing measurements are not zero-filled.");
  }
  return lines.join("\n").slice(0, 12 * 1024);
}
