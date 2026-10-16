import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { collectSubagentMetrics } from "../metrics.mjs";

const NOW = "2026-01-01T00:10:00.000Z";
const SECRET = "METRICS-SECRET-CANARY-9a6f";

function usage(input, output, cacheRead, cacheWrite, cost, contextTokens, turns) {
  return { input, output, cacheRead, cacheWrite, cost, contextTokens, turns };
}

async function writeJson(file, value) {
  await fs.promises.writeFile(file, `${JSON.stringify(value)}\n`);
}

async function createJob(root, options) {
  const {
    id,
    agent = "scout",
    model = "test/model",
    state = "completed",
    createdAt = "2026-01-01T00:00:00.000Z",
    startedAt = "2026-01-01T00:01:00.000Z",
    endedAt = "2026-01-01T00:02:00.000Z",
    thinking,
    exitCode,
    stopReason,
    errorMessage,
    live,
    activity,
    sessions,
    approvals,
    securityLog,
    task = `Task ${SECRET}`,
    summary = `Summary ${SECRET}`,
  } = options;
  const jobDir = path.join(root, id);
  const sessionDir = path.join(jobDir, "sessions");
  await fs.promises.mkdir(sessionDir, { recursive: true });
  await writeJson(path.join(jobDir, "job.json"), {
    version: 1,
    id,
    agent,
    model,
    state,
    task,
    summary,
    cwd: `/private/${SECRET}`,
    sourceRoot: `/private/${SECRET}`,
    jobDir: `/private/${SECRET}`,
    sessionDir: `/private/${SECRET}`,
    createdAt,
    startedAt,
    ...(state === "running" ? {} : { endedAt }),
    ...(thinking ? { thinking } : {}),
    ...(exitCode === undefined ? {} : { exitCode }),
    ...(stopReason ? { stopReason } : {}),
    ...(errorMessage ? { errorMessage } : {}),
  });
  if (live !== undefined) {
    await writeJson(path.join(jobDir, "live.json"), live);
  }
  if (activity) {
    await fs.promises.writeFile(
      path.join(jobDir, "activity.jsonl"),
      `${activity.map((event) => JSON.stringify(event)).join("\n")}\n`,
    );
  }
  if (sessions) {
    for (const [name, entries] of Object.entries(sessions)) {
      await fs.promises.writeFile(
        path.join(sessionDir, name),
        `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`,
      );
    }
  }
  if (approvals) {
    const approvalsDir = path.join(jobDir, "approvals");
    await fs.promises.mkdir(approvalsDir, { recursive: true });
    for (const [name, value] of Object.entries(approvals)) {
      await writeJson(path.join(approvalsDir, name), value);
    }
  }
  if (securityLog) {
    const logsDir = path.join(jobDir, "security-logs");
    await fs.promises.mkdir(logsDir, { recursive: true });
    await fs.promises.writeFile(
      path.join(logsDir, "security.log"),
      `${securityLog.map((entry) => JSON.stringify(entry)).join("\n")}\n`,
    );
  }
  return jobDir;
}

test("collects bounded sanitized metrics with authoritative live usage and closed interval union", async (t) => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-ma-metrics-"));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }));
  const firstId = "metrics-first-0000-0000-0000-000000000000";
  const secondId = "metrics-second-0000-0000-0000-000000000000";
  const runningId = "metrics-running-0000-0000-0000-000000000000";
  await createJob(root, {
    id: firstId,
    agent: "scout",
    model: "provider/model-a",
    state: "completed",
    createdAt: "2026-01-01T00:00:00.000Z",
    startedAt: "2026-01-01T00:01:00.000Z",
    endedAt: "2026-01-01T00:05:00.000Z",
    thinking: "low",
    live: {
      usage: usage(10, 20, 30, 40, 1.25, 50, 2),
      errorMessage: `raw error ${SECRET}`,
    },
    activity: [
      { seq: 2, timestamp: "2026-01-01T00:01:00.000Z", type: "tool_start", toolCallId: "a", toolName: "bash" },
      { seq: 3, timestamp: "2026-01-01T00:01:10.000Z", type: "tool_start", toolCallId: "b", toolName: "grep" },
      { seq: 4, timestamp: "2026-01-01T00:01:20.000Z", type: "tool_end", toolCallId: "a", toolName: "bash", data: { isError: false, command: SECRET } },
      { seq: 5, timestamp: "2026-01-01T00:01:30.000Z", type: "tool_end", toolCallId: "b", toolName: "grep", data: { isError: true, command: SECRET } },
      { seq: 6, timestamp: "2026-01-01T00:01:35.000Z", type: "tool_end", toolCallId: "missing", toolName: "read" },
    ],
    sessions: {
      "2026-01-01T00-00-00.jsonl": [
        {
          type: "message",
          message: {
            role: "assistant",
            durationMs: 100,
            usage: usage(900, 901, 902, 903, 9.99, 904, 1),
            content: [{ type: "text", text: SECRET }],
          },
        },
        { type: "message", message: { role: "assistant", content: [{ type: "text", text: SECRET }] } },
      ],
    },
    approvals: {
      "approval-a.request.json": {
        createdAt: "2026-01-01T00:02:00.000Z",
        expiresAt: "2026-01-01T00:04:00.000Z",
        command: SECRET,
      },
      "approval-a.response.json": {
        decidedAt: "2026-01-01T00:02:10.000Z",
        decision: "allow",
        explanation: SECRET,
      },
    },
    securityLog: [
      { action: "hint", tool: "grep", reason: SECRET },
      { action: "blocked", tool: "bash", reason: SECRET },
    ],
  });
  await createJob(root, {
    id: secondId,
    agent: "reviewer",
    model: "provider/model-b",
    state: "failed",
    createdAt: "2026-01-01T00:03:00.000Z",
    startedAt: "2026-01-01T00:03:10.000Z",
    endedAt: "2026-01-01T00:04:00.000Z",
    exitCode: 1,
    errorMessage: SECRET,
    sessions: {
      "2026-01-01T00-03-00.jsonl": [
        {
          type: "message",
          message: {
            role: "assistant",
            durationMs: 80,
            usage: usage(7, 8, 9, 10, 0.5, 11, 1),
            content: [{ type: "text", text: SECRET }],
          },
        },
      ],
    },
    approvals: {
      "approval-b.request.json": {
        createdAt: "2026-01-01T00:03:20.000Z",
        expiresAt: "2026-01-01T00:03:30.000Z",
        command: SECRET,
      },
    },
  });
  await createJob(root, {
    id: runningId,
    agent: "implementer",
    model: "provider/model-c",
    state: "running",
    createdAt: "2026-01-01T00:06:00.000Z",
    startedAt: "2026-01-01T00:06:30.000Z",
  });

  const report = await collectSubagentMetrics({}, { storeRoot: root, now: NOW });
  assert.deepEqual(report.jobs.map((job) => job.id), [runningId, secondId, firstId]);
  const first = report.jobs.find((job) => job.id === firstId);
  const second = report.jobs.find((job) => job.id === secondId);
  const running = report.jobs.find((job) => job.id === runningId);
  assert.equal(first.usage.source, "live");
  assert.equal(first.usage.values.input, 10);
  assert.equal(first.toolIntervals.unionMs, 30_000);
  assert.equal(first.toolIntervals.naiveParallelSumMs, 40_000);
  assert.equal(first.toolIntervals.activityStartsAfterFirstSequence, true);
  assert.equal(first.toolIntervals.unmatchedEnds, 1);
  assert.equal(first.modelDurationMs.statistics.sampleCount, 1);
  assert.equal(first.modelDurationMs.statistics.unknownCount, 1);
  assert.equal(first.approvals.allowed, 1);
  assert.equal(first.approvals.waitMs.median, 10_000);
  assert.equal(first.security.hintCount, 1);
  assert.equal(first.security.blockCount, 1);
  assert.deepEqual(first.failures, { recorded_failure: 1, tool_error: 1 });
  assert.equal(second.usage.source, "session");
  assert.equal(second.usage.values.input, 7);
  assert.equal(second.usage.values.turns, 1);
  assert.equal(second.approvals.expired, 1);
  assert.equal(second.failures.process_exit_nonzero, 1);
  assert.equal(running.timing.elapsedCoverage, "running-to-query-time");
  assert.equal(running.timing.elapsedMs, 240_000);
  assert.equal(running.endedAt, undefined);
  assert.equal(report.summary.all.requestedThinking.low, 1);
  assert.equal(report.summary.all.requestedThinking.unspecified, 2);
  assert.equal(report.summary.all.modelDurationMs.statistics.sampleCount, 2);
  assert.equal(report.summary.roleModel.length, 3);
  assert.match(report.summary.percentileMethod, /nearest-rank/);
  const serialized = JSON.stringify(report);
  assert.doesNotMatch(serialized, new RegExp(SECRET));
  assert.doesNotMatch(serialized, /private\//);
  assert.doesNotMatch(serialized, /command/);
});

test("filters newest-first samples and rejects ambiguous or unsafe job identifiers", async (t) => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-ma-metrics-filter-"));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }));
  const older = "filter-alpha-old";
  const newer = "filter-alpha-new";
  const other = "filter-beta-new";
  await createJob(root, {
    id: older,
    agent: "scout",
    model: "provider/model-a",
    createdAt: "2026-01-01T00:00:00.000Z",
  });
  await createJob(root, {
    id: newer,
    agent: "reviewer",
    model: "provider/model-b",
    createdAt: "2026-01-01T00:03:00.000Z",
    state: "failed",
  });
  await createJob(root, {
    id: other,
    agent: "reviewer",
    model: "provider/model-b",
    createdAt: "2026-01-01T00:04:00.000Z",
    state: "failed",
  });

  const newest = await collectSubagentMetrics({ limit: 1 }, { storeRoot: root, now: NOW });
  assert.deepEqual(newest.jobs.map((job) => job.id), [other]);
  const filtered = await collectSubagentMetrics({
    since: "2026-01-01T00:02:00Z",
    until: "2026-01-01T00:04:00.000Z",
    agent: "reviewer",
    model: "provider/model-b",
    state: "failed",
  }, { storeRoot: root, now: NOW });
  assert.deepEqual(filtered.jobs.map((job) => job.id), [other, newer]);
  const exactPrefix = await collectSubagentMetrics({ jobId: "filter-alpha-o" }, { storeRoot: root, now: NOW });
  assert.deepEqual(exactPrefix.jobs.map((job) => job.id), [older]);
  await assert.rejects(
    () => collectSubagentMetrics({ jobId: "filter-alpha" }, { storeRoot: root, now: NOW }),
    /Ambiguous subagent job ID prefix/,
  );
  await assert.rejects(
    () => collectSubagentMetrics({ jobId: "../outside" }, { storeRoot: root, now: NOW }),
    /safe job ID/,
  );
  await assert.rejects(
    () => collectSubagentMetrics({ limit: 101 }, { storeRoot: root, now: NOW }),
    /limit must be an integer/,
  );
});

test("rejects symlink escapes and reports partial bounded records without exposing canaries", async (t) => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-ma-metrics-safe-"));
  const outside = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-ma-metrics-outside-"));
  t.after(async () => {
    await fs.promises.rm(root, { recursive: true, force: true });
    await fs.promises.rm(outside, { recursive: true, force: true });
  });
  const outsideJob = path.join(outside, "outside-job");
  await fs.promises.mkdir(path.join(outsideJob, "sessions"), { recursive: true });
  await writeJson(path.join(outsideJob, "job.json"), {
    id: "outside-job",
    agent: "scout",
    model: "provider/model",
    state: "completed",
    task: SECRET,
    createdAt: "2026-01-01T00:00:00.000Z",
  });
  await fs.promises.symlink(outsideJob, path.join(root, "escape-job"), "dir");

  const safeJob = await createJob(root, {
    id: "safe-partial-job",
    createdAt: "2026-01-01T00:01:00.000Z",
    live: undefined,
  });
  await fs.promises.writeFile(path.join(safeJob, "activity.jsonl"), `${JSON.stringify({ seq: 1, timestamp: NOW, type: "assistant_message" })}\n${"x".repeat(70 * 1024)}${SECRET}\n`);
  await fs.promises.symlink(
    path.join(outside, "not-live.json"),
    path.join(safeJob, "live.json"),
  );
  await fs.promises.mkdir(path.join(outside, "session-target"), { recursive: true });
  await fs.promises.writeFile(path.join(outside, "session-target", "secret.jsonl"), SECRET);
  await fs.promises.rm(path.join(safeJob, "sessions"), { recursive: true, force: true });
  await fs.promises.symlink(path.join(outside, "session-target"), path.join(safeJob, "sessions"), "dir");

  const partialJob = await createJob(root, {
    id: "partial-json-job",
    createdAt: "2026-01-01T00:00:30.000Z",
    live: undefined,
  });
  await fs.promises.writeFile(
    path.join(partialJob, "live.json"),
    `{"usage":{"input":1,"secret":"${SECRET}`,
  );

  const sessionLongJob = await createJob(root, {
    id: "session-long-job",
    createdAt: "2026-01-01T00:00:45.000Z",
    live: undefined,
  });
  await fs.promises.writeFile(
    path.join(sessionLongJob, "sessions", "long.jsonl"),
    `${JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: SECRET.repeat(8_000) }] } })}\n`,
  );

  const hugeDir = path.join(root, "huge-metadata-job");
  await fs.promises.mkdir(hugeDir, { recursive: true });
  await fs.promises.writeFile(
    path.join(hugeDir, "job.json"),
    `${JSON.stringify({ id: "huge-metadata-job", task: SECRET, padding: "x".repeat(140 * 1024) })}\n`,
  );

  const report = await collectSubagentMetrics({}, { storeRoot: root, now: NOW });
  assert.deepEqual(report.jobs.map((job) => job.id), ["safe-partial-job", "session-long-job", "partial-json-job"]);
  const safe = report.jobs.find((job) => job.id === "safe-partial-job");
  const sessionLong = report.jobs.find((job) => job.id === "session-long-job");
  const partial = report.jobs.find((job) => job.id === "partial-json-job");
  assert.equal(safe.usage.coverage.live, "missing");
  assert.equal(safe.usage.coverage.sessions, "missing");
  assert.equal(safe.toolIntervals.coverage, "partial");
  assert.equal(sessionLong.usage.coverage.sessions, "partial");
  assert.equal(partial.usage.coverage.live, "invalid");
  assert.ok(report.selection.truncation.longLinesSkipped >= 2);
  assert.equal(report.summary.all.coverage.sessions.partial, 1);
  assert.ok(report.selection.truncation.filesCapped >= 1);
  assert.ok(report.selection.scan.directoriesSkipped >= 1);
  assert.ok(report.selection.scan.metadataInvalid >= 1);
  assert.doesNotMatch(JSON.stringify(report), new RegExp(SECRET));
});

test("preserves unknown session usage fields with explicit field coverage", async (t) => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-ma-metrics-usage-"));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }));
  const id = "usage-partial-fields-job";
  await createJob(root, {
    id,
    live: undefined,
    sessions: {
      "partial.jsonl": [
        {
          type: "message",
          message: {
            role: "assistant",
            usage: { input: 7 },
          },
        },
      ],
    },
  });

  const report = await collectSubagentMetrics({}, { storeRoot: root, now: NOW });
  const job = report.jobs.find((item) => item.id === id);
  assert.ok(job);
  assert.equal(job.usage.source, "session");
  assert.equal(job.usage.values.input, 7);
  assert.equal(job.usage.values.output, null);
  assert.equal(job.usage.values.cacheRead, null);
  assert.equal(job.usage.values.cacheWrite, null);
  assert.equal(job.usage.values.cost, null);
  assert.equal(job.usage.values.contextTokens, null);
  assert.equal(job.usage.values.turns, 1);
  assert.deepEqual(job.usage.coverage.fieldCoverage, {
    input: 1,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cost: 0,
    contextTokens: 0,
    turns: 1,
  });
  assert.deepEqual(job.usage.coverage.fieldSources, {
    input: "session",
    output: "unobserved",
    cacheRead: "unobserved",
    cacheWrite: "unobserved",
    cost: "unobserved",
    contextTokens: "unobserved",
    turns: "assistant-message-count",
  });
  assert.deepEqual(report.summary.all.usage.coverage, {
    input: 1,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cost: 0,
    contextTokens: 0,
    turns: 1,
  });
  assert.match(report.summary.provenance.usage, /field coverage/);
});

test("marks malformed JSONL records partial without exposing their payloads", async (t) => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-ma-metrics-jsonl-"));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }));
  const id = "malformed-jsonl-job";
  const jobDir = await createJob(root, {
    id,
    live: { usage: usage(1, 2, 3, 4, 0.5, 5, 1) },
    activity: [{ seq: 1, timestamp: NOW, type: "assistant_message" }],
    sessions: {
      "valid.jsonl": [
        {
          type: "message",
          message: { role: "assistant", usage: { input: 3 } },
        },
      ],
    },
    securityLog: [{ action: "hint", tool: "grep" }],
  });
  await fs.promises.appendFile(
    path.join(jobDir, "activity.jsonl"),
    `\n{"seq":"${SECRET}`,
  );
  await fs.promises.appendFile(
    path.join(jobDir, "sessions", "valid.jsonl"),
    `\n{"type":"${SECRET}`,
  );
  await fs.promises.appendFile(
    path.join(jobDir, "security-logs", "security.log"),
    `\n{"action":"${SECRET}`,
  );

  const report = await collectSubagentMetrics({}, { storeRoot: root, now: NOW });
  const job = report.jobs.find((item) => item.id === id);
  assert.ok(job);
  assert.equal(job.usage.coverage.sessions, "partial");
  assert.equal(job.usage.coverage.invalidRecords, 1);
  assert.equal(job.toolIntervals.coverage, "partial");
  assert.equal(job.toolIntervals.invalidRecords, 1);
  assert.equal(job.security.coverage, "partial");
  assert.equal(job.security.invalidRecords, 1);
  assert.equal(report.selection.scan.invalidJsonRecords, 3);
  assert.equal(report.summary.all.coverage.invalidRecords.sessions, 1);
  assert.equal(report.summary.all.coverage.invalidRecords.activity, 1);
  assert.equal(report.summary.all.coverage.invalidRecords.security, 1);
  assert.doesNotMatch(JSON.stringify(report), new RegExp(SECRET));
});

test("does not advance unknown legacy state timing to the query clock", async (t) => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-ma-metrics-state-"));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }));
  const id = "unknown-state-timing-job";
  await createJob(root, {
    id,
    state: "retired",
    createdAt: "2026-01-01T00:00:00.000Z",
    startedAt: "2026-01-01T00:01:00.000Z",
    endedAt: "2026-01-01T00:02:00.000Z",
  });

  const first = await collectSubagentMetrics({}, {
    storeRoot: root,
    now: "2026-01-01T00:10:00.000Z",
  });
  const second = await collectSubagentMetrics({}, {
    storeRoot: root,
    now: "2026-01-01T00:20:00.000Z",
  });
  const firstJob = first.jobs.find((item) => item.id === id);
  const secondJob = second.jobs.find((item) => item.id === id);
  assert.ok(firstJob);
  assert.ok(secondJob);
  assert.equal(firstJob.state, "unknown");
  assert.equal(firstJob.coverage.running, false);
  assert.equal(firstJob.timing.elapsedCoverage, "recorded-ended-at-unknown-state");
  assert.equal(firstJob.timing.runningCoverage, "recorded-ended-at-unknown-state");
  assert.equal(firstJob.timing.elapsedMs, 120_000);
  assert.equal(firstJob.timing.runningMs, 60_000);
  assert.equal(secondJob.timing.elapsedMs, firstJob.timing.elapsedMs);
  assert.equal(secondJob.timing.runningMs, firstJob.timing.runningMs);
  assert.equal(second.summary.all.coverage.running ?? 0, 0);
});

test("requires sequence one on the first parsed activity event", async (t) => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-ma-metrics-sequence-"));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }));
  const events = (first) => [
    first,
    { seq: 1, timestamp: "2026-01-01T00:01:01.000Z", type: "assistant_message" },
  ];
  await createJob(root, {
    id: "activity-sequence-control",
    activity: events({ seq: 1, timestamp: "2026-01-01T00:01:00.000Z", type: "assistant_message" }),
  });
  await createJob(root, {
    id: "activity-sequence-absent",
    activity: events({ timestamp: "2026-01-01T00:01:00.000Z", type: "assistant_message" }),
  });
  await createJob(root, {
    id: "activity-sequence-zero",
    activity: events({ seq: 0, timestamp: "2026-01-01T00:01:00.000Z", type: "assistant_message" }),
  });
  await createJob(root, {
    id: "activity-sequence-late",
    activity: events({ seq: 2, timestamp: "2026-01-01T00:01:00.000Z", type: "assistant_message" }),
  });
  await createJob(root, {
    id: "activity-sequence-empty",
    activity: [],
  });

  const report = await collectSubagentMetrics({}, { storeRoot: root, now: NOW });
  const byId = new Map(report.jobs.map((job) => [job.id, job]));
  const control = byId.get("activity-sequence-control");
  const absent = byId.get("activity-sequence-absent");
  const zero = byId.get("activity-sequence-zero");
  const late = byId.get("activity-sequence-late");
  const empty = byId.get("activity-sequence-empty");
  assert.ok(control && absent && zero && late && empty);
  assert.equal(control.toolIntervals.coverage, "complete");
  assert.equal(control.toolIntervals.activityFirstSequenceCoverage, "complete");
  assert.equal(absent.toolIntervals.coverage, "partial");
  assert.equal(absent.toolIntervals.activityFirstSequence, null);
  assert.equal(absent.toolIntervals.activityFirstSequenceCoverage, "partial");
  assert.equal(zero.toolIntervals.coverage, "partial");
  assert.equal(zero.toolIntervals.activityFirstSequence, 0);
  assert.equal(zero.toolIntervals.activityFirstSequenceCoverage, "partial");
  assert.equal(late.toolIntervals.coverage, "partial");
  assert.equal(late.toolIntervals.activityStartsAfterFirstSequence, true);
  assert.equal(empty.toolIntervals.coverage, "complete");
  assert.equal(empty.toolIntervals.activityFirstSequenceCoverage, "empty");
  for (const job of [absent, zero, late]) {
    assert.equal(job.toolIntervals.closedIntervals, 0);
    assert.equal(job.toolIntervals.unionMs, 0);
  }
  assert.equal(report.summary.all.coverage.activity.complete, 2);
  assert.equal(report.summary.all.coverage.activity.partial, 3);
});

test("caps the entire report and scopes summaries to returned jobs", async (t) => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-ma-metrics-cap-"));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }));
  const numeric = 9_000_000_000_000_000;
  for (let index = 0; index < 100; index += 1) {
    const suffix = `-${String(index).padStart(3, "0")}`;
    const model = `provider/${"m".repeat(256 - "provider/".length - suffix.length)}${suffix}`;
    await createJob(root, {
      id: `cap-report-job-${String(index).padStart(3, "0")}`,
      model,
      live: {
        usage: usage(
          numeric - index,
          numeric - index,
          numeric - index,
          numeric - index,
          numeric - index,
          numeric - index,
          numeric - index,
        ),
      },
    });
  }

  const report = await collectSubagentMetrics({ limit: 100 }, { storeRoot: root, now: NOW });
  const repeated = await collectSubagentMetrics({ limit: 100 }, { storeRoot: root, now: NOW });
  assert.ok(Buffer.byteLength(JSON.stringify(report), "utf8") <= 192 * 1024);
  assert.equal(report.selection.truncation.outputCapped, 1);
  assert.ok(report.selection.truncation.outputJobsOmitted > 0);
  assert.ok(report.jobs.length < 100);
  assert.equal(report.selection.sample.returned, report.jobs.length);
  assert.equal(report.summary.scope, "returned-jobs");
  assert.equal(report.summary.all.jobs, report.jobs.length);
  assert.equal(
    report.summary.roleModel.reduce((count, group) => count + group.jobs, 0),
    report.jobs.length,
  );
  assert.deepEqual(repeated, report);
});

test("rejects deterministic ancestor swaps before descriptor-bound reads", async (t) => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-ma-metrics-descriptor-"));
  const sessionRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-ma-metrics-descriptor-session-"));
  const outside = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-ma-metrics-descriptor-outside-"));
  t.after(async () => {
    await fs.promises.rm(root, { recursive: true, force: true });
    await fs.promises.rm(sessionRoot, { recursive: true, force: true });
    await fs.promises.rm(outside, { recursive: true, force: true });
  });

  const jobId = "descriptor-job-ancestor";
  await createJob(root, { id: jobId, model: "inside-model", live: undefined });
  await createJob(outside, {
    id: jobId,
    model: "outside-model",
    live: { usage: usage(999, 999, 999, 999, 999, 999, 999) },
    task: `outside ${SECRET}`,
  });
  let jobAncestorSwapped = false;
  const jobReport = await collectSubagentMetrics({}, {
    storeRoot: root,
    now: NOW,
    testHooks: {
      beforeChildOpen: async ({ parentKind, name, type }) => {
        if (jobAncestorSwapped || parentKind !== "root" || name !== jobId || type !== "directory") return;
        jobAncestorSwapped = true;
        await fs.promises.rename(path.join(root, jobId), path.join(root, `${jobId}-checked`));
        await fs.promises.symlink(path.join(outside, jobId), path.join(root, jobId), "dir");
      },
    },
  });
  assert.equal(jobAncestorSwapped, true);
  assert.equal(jobReport.jobs.length, 0);
  assert.ok(jobReport.selection.scan.directoriesUnsafe >= 1);
  assert.doesNotMatch(JSON.stringify(jobReport), /outside-model|999|METRICS-SECRET/);

  const sessionsId = "descriptor-sessions-ancestor";
  const sessionJob = await createJob(sessionRoot, {
    id: sessionsId,
    model: "inside-session-model",
    live: undefined,
    sessions: {
      "inside.jsonl": [
        { type: "message", message: { role: "assistant", usage: { input: 1 } } },
      ],
    },
  });
  const outsideSessions = path.join(outside, "outside-sessions");
  await fs.promises.mkdir(outsideSessions, { recursive: true });
  await fs.promises.writeFile(
    path.join(outsideSessions, "outside.jsonl"),
    `${JSON.stringify({ type: "message", message: { role: "assistant", usage: { input: 999 }, content: SECRET } })}\n`,
  );
  let sessionsAncestorSwapped = false;
  const sessionsReport = await collectSubagentMetrics({}, {
    storeRoot: sessionRoot,
    now: NOW,
    testHooks: {
      beforeChildOpen: async ({ parentKind, name, type }) => {
        if (sessionsAncestorSwapped || parentKind !== "job" || name !== "sessions" || type !== "directory") return;
        sessionsAncestorSwapped = true;
        await fs.promises.rename(path.join(sessionJob, "sessions"), path.join(sessionJob, "sessions-checked"));
        await fs.promises.symlink(outsideSessions, path.join(sessionJob, "sessions"), "dir");
      },
    },
  });
  const sessionsJob = sessionsReport.jobs.find((job) => job.id === sessionsId);
  assert.equal(sessionsAncestorSwapped, true);
  assert.ok(sessionsJob);
  assert.equal(sessionsJob.usage.source, "unavailable");
  assert.equal(sessionsJob.usage.values.input, null);
  assert.equal(sessionsJob.usage.coverage.sessions, "missing");
  assert.doesNotMatch(JSON.stringify(sessionsReport), /999|METRICS-SECRET/);
});
