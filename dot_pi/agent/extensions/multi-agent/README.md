# Multi-Agent Startup And Goal Continuity

`multi-agent` can keep one explicit, branch-local goal alongside its existing
subagent jobs. Goal state works in both `/agent-mode strict` and
`/agent-mode direct`; changing that mode does not create, revise, complete, or
abandon a goal, and it does not change job ownership or lifecycle.

The goal feature is available only while this extension is loaded. It does not
infer an objective from a user message, a title, or a child result.

## Startup Tools

Startup and lifecycle control use separate fixed tools:

| Tool | Request shape | Goal behavior |
| --- | --- | --- |
| `subagent_start` | One root `agent`, `task`, `summary`, and `model`; optional `workspace` and `thinking` | Ordinary; no `goalBinding`, and it does not read branch goal state. |
| `subagent_start_many` | Root `tasks` array with one or two scout or reviewer items | Ordinary read-only parallel work; no binding. |
| `subagent_start_bound` | One root task plus required `goalBinding` | Requires an active goal, matching revision, and assigned requirement IDs. |
| `subagent_start_many_bound` | Root `tasks` array with one or two scout or reviewer items, each with required `goalBinding` | Bound read-only parallel work. |

Every startup root is closed: a single tool cannot carry `tasks`, a many-tool
cannot carry top-level task fields, ordinary tools cannot carry a binding, and
bound tools do not infer or repair one. Each task has an explicit `model`.

`subagent` is lifecycle-only: `status`, `wait`, `wait_many`, `result`, `abort`,
`list`, `authorize`, and `stats`. It does not accept startup task fields or
`action: "start"`. Use `role` to filter a lifecycle `list` request.

## Optional Thinking

A `subagent_start` or `subagent_start_bound` request may opt into a child
reasoning level with `thinking`. `subagent_start_many` and
`subagent_start_many_bound` allow it independently on each task. Valid values
are `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, and `max`.

```json
{
  "agent": "scout",
  "task": "Inspect the metrics reader boundary.",
  "summary": "Inspect metrics boundary",
  "model": "provider/model",
  "thinking": "low"
}
```

The child receives `--thinking <level>` only when this field is supplied, before
its initial `Task:` argument. Omitting it leaves model suffix behavior and the
selected model's existing default unchanged. The requested override is retained
as optional job metadata; older jobs without it remain readable.

## Read-Only Metrics

`subagent_metrics` is a separate read-only tool available to the parent and all
four child roles. It reads only the fixed per-user `subagent-sessions` store; it
cannot start or manage jobs, run code, access the network, modify files, accept
a path, or evaluate input.

Its optional filters are `jobId` (a safe full ID or unique prefix), `since` and
`until` (inclusive ISO UTC job-created bounds), `agent`, exact `model`, `state`,
and `limit`. Results are newest-first by created time, default to 20 selected
jobs, and cap the request at 100. An ambiguous prefix is rejected.

The result contains sanitized per-job and role/model summaries only. It reports
elapsed, queued, and running times in milliseconds; usage and cost; requested
thinking; state and failure categories; recorded model-call durations; closed
activity tool spans; approval decisions and waits; and security hint/block
counts. It never returns task text, summary text, commands, paths, prompts,
reasoning, raw errors, raw security reasons, approval details, or log content.

Percentiles use nearest rank: sort the observed values, then select index
`ceil(p*n)-1`; mean is arithmetic. `durationMs` is recorded assistant duration,
which includes provider/server and streaming latency. The metrics reader does
not call elapsed time minus tool time "reasoning." Tool duration reports the
union of only closed `tool_start`/`tool_end` intervals separately from the naive
parallel sum; open and unpaired spans remain explicit counts.

Coverage fields and scan/truncation counters are part of the contract. Usage values have
per-field numeric coverage and provenance: a never-observed field remains `null`,
and assistant-message turns are counted separately from observed usage fields.
Invalid nonblank JSONL records increment only safe numeric counters and make their
affected activity, session, or security coverage partial; blank lines are valid.
A nonempty activity file is complete only when its first parsed event has sequence
exactly `1`; an empty valid file remains distinguishable. Unknown legacy states do
not run to the query clock; a recorded historical end is labelled accordingly.
Capped files, unavailable files, and incomplete scans remain unknown or partial
rather than being reported as zero.

The structured report is capped at 192 KiB as a whole. When output truncation drops
jobs, `summary.scope` is `returned-jobs`, its all/role-model summaries are recomputed
from those returned jobs, and `outputJobsOmitted` records the difference from the
selected sample. Results therefore never pair a reduced job list with an unlabeled
larger summary.

On Linux, the reader pins the fixed store root and every descendant with no-follow
file descriptors, resolving children only through `/proc/self/fd` paths anchored at
the pinned parent. It fails closed when that descriptor capability is unavailable;
it does not fall back to path-string reads. Usage prefers authoritative `live.json`;
only when it is unavailable does the reader use observed assistant-session fields,
never combining duplicate usage sources.

## Security Preference Hints

The `prefer-ripgrep` and `prefer-fd` rules are non-blocking same-turn
advisories. A completed `grep` or `find` result retains its original content,
structured result, error state, and usage while receiving one advisory text
item; it does not trigger another model turn. Real `deny`, `ask`, and `log`
rules take precedence over an advisory. In particular, `.env` reads through
`grep` or `find` remain protected, and `rg --replace` remains denied.

## Direct Workflow

A direct task does not need a child job:

1. Create a goal with the agreed objective, constraints, and stable requirement
   IDs.
2. Do the authorized work directly.
3. Record explicit file, artifact, command, or test evidence for each
   requirement.
4. Request a final audit, update the existing parent-owned plan checkpoint, and
   complete the goal only after the audit is clear.

Use fixed goal tools. `agent_goal` is the read-only query: call it with `{}`
for an ordinary read, or with only `finalAudit: true` when preparing the final
audit. Each mutation has its own closed root tool, so no call contains an
operation selector, request wrapper, or another operation payload. Strict
transports may use `null` only for documented optional fields.

Create a goal with `agent_goal_set`:

```json
{
  "goalId": "docs-refresh",
  "objective": "Refresh the operator documentation.",
  "constraints": ["Keep examples deterministic."],
  "requirements": [
    { "id": "AC-1", "description": "Document the new workflow." },
    { "id": "AC-2", "description": "Run the documented focused checks." }
  ],
  "planReference": "plans/plan.md"
}
```

`goalId` is optional; when omitted, the extension creates a stable ID. A branch
may have only one active goal. Use `revise` rather than replacing an active
goal. A goal ID cannot be reused anywhere in that raw branch lineage, including
a completed or abandoned snapshot; create the replacement with a new ID.

Record direct evidence with `agent_goal_record` and no job ID:

```json
{
  "expectedRevision": 1,
  "evidence": {
    "requirementIds": ["AC-2"],
    "reference": "artifact:focused-checks",
    "description": "Focused deterministic checks passed."
  }
}
```

A record is an explicit parent acceptance action. A checklist mark, child
summary, or finished process does not satisfy a requirement by itself.

## Goal Operations

| Tool | Required root fields | Result |
| --- | --- | --- |
| `agent_goal_set` | objective, constraints, requirements | Creates a new active goal. |
| `agent_goal` | None; only optional `finalAudit` | Reads branch state and related-job observations without appending state. |
| `agent_goal_revise` | expectedRevision and full replacement definition | Creates the next revision and clears current acceptance. |
| `agent_goal_record` | expectedRevision and evidence and/or disposition | Records direct evidence, current-revision delegated evidence, and/or an adjudication. |
| `agent_goal_reaccept` | expectedRevision, branch-owned terminal jobId, evidence | Explicitly accepts an older delegated result using its trusted frozen binding. |
| `agent_goal_complete` | expectedRevision | Closes only when structural completion checks pass. |
| `agent_goal_abandon` | expectedRevision, reason | Closes without changing independent jobs. |

`agent_goal` accepts `finalAudit: true`. It schedules one final-audit reminder
for the next existing model request but does not append a goal entry.

Completion requires all current requirements to have accepted evidence, no
related job to be active, and no related terminal result to remain
unadjudicated. The structural check does not replace parent review of the cited
evidence.

A revision preserves historical evidence and dispatched job snapshots but makes
old acceptance historical. Requirement IDs are stable audit IDs: an ID cannot
later describe an unrelated requirement, including after an intermediate
revision removes it.

## Delegated Workflow

A goal-bound delegated task uses `subagent_start_bound`:

```json
{
  "agent": "reviewer",
  "task": "Review the current implementation against AC-1.",
  "summary": "Review AC-1 evidence",
  "model": "provider/model",
  "goalBinding": {
    "expectedRevision": 2,
    "requirementIds": ["AC-1"],
    "assignment": "Review AC-1 evidence and report findings.",
    "constraints": ["Do not modify files.", "Stay within AC-1."],
    "completionConditions": ["Cite inspected evidence.", "Report blocking findings." ]
  }
}
```

Binding text uses Unicode code points: `assignment` is at most 1024 code
points; every constraint and completion condition is at most 256 code points.
There may be at most eight constraints and eight completion conditions. The
independent UTF-8 budgets are 4096 bytes for the assignment and 8192 bytes for
each list, so valid ASCII, Chinese, and supplementary-character inputs at the
published per-item limits remain valid. Values are rejected rather than
truncated.

The binding is validated against the active branch goal and frozen into:

- Optional, versioned job metadata with goal ID, dispatched revision, relevant
  requirement IDs, concise assignment, constraints, and completion conditions.
- A per-job read-only runtime context file. Its exact path is supplied only to
  that child in `PI_MULTI_AGENT_GOAL_CONTEXT_PATH`; it also retains the full
  original task assignment.

The role prompt remains a system prompt and the full task remains the initial
user message. Root-goal revisions never rewrite a running child's snapshot, and
there is no task-update channel for a running child.

`subagent_start` and `subagent_start_many` are independent of goal state: they
work with no goal or a completed goal and never attach a goal binding. Use one
of the bound names only when the work is explicitly assigned to active goal
requirements.

After a related job reaches a terminal state, the parent retrieves its result
and explicitly records a disposition of `accepted`, `rejected`, or
`superseded` and, where appropriate, requirement evidence. A disposition alone
does not satisfy a requirement. Job IDs are accepted only when a retained
a retained successful fixed startup result on the current branch established
ownership. Historical retained `subagent` `action: "start"` results remain
readable as ownership evidence, but lifecycle observations, historical
`agent_goal` queries, and fixed goal mutation results do not establish ownership.

When evidence comes from a child dispatched on an older goal revision, use
`agent_goal_reaccept` after reviewing the terminal result against the current
revision. The adapter reads the source revision from the validated frozen binding, rejects current or future bindings, and records
both dispatched and accepted revisions in the audit snapshot. `record` rejects
older delegated evidence, and direct evidence cannot use `reaccept`.

## Branches And Reminders

Goal snapshots are versioned `custom` session entries with custom type
`multi-agent-goal`. Pi keeps them on the raw active branch and excludes them
from normal model context. This lets state reconstruct after compaction, resume,
fork, and tree navigation without creating a second database. A branch before
the goal entry has no goal.

The main session receives one request-local reminder only after a relevant
boundary:

- Goal creation or revision.
- Successful goal-bound dispatch.
- Related result retrieval or an acceptance record.
- Compaction, resume, fork, or tree recovery.
- An explicit final audit.

Several boundaries before the next model request coalesce into one reminder.
Ordinary requests receive unchanged messages. The reminder is neither persisted
as a session message nor allowed to create another model turn. If request
preparation or a provider attempt fails, the pending event remains available to
the retry; a completed model turn is the only event that consumes it.

An optional completed-model-turn fallback is disabled by default. Set
`PI_MULTI_AGENT_GOAL_REMINDER_TURNS` to a decimal integer from `1` through
`10000` to enable it. It counts completed model turns since the last delivered
reminder; provider retries, status/wait observations, and wall-clock time do
not advance it. Fallback reminders cap at 4096 UTF-8 bytes; event reminders cap
at 8192 bytes.

A bound child follows the same event-driven policy using only its own frozen
context. Legacy jobs without a binding and no-goal branches receive no goal
reminder.

## Parent-Owned Progress

The runtime goal record is task context and evidence tracking. It never writes
`plans/plan.md`, a todo file, or any shared checklist. The parent updates the
existing plan's `Progress` section at meaningful phase boundaries, including
the goal ID/revision, evidence references, related branch-owned jobs, blockers,
and next steps. A plan checklist does not silently accept a runtime
requirement.

## Strict Workflow Boundaries

In strict mode, the parent may update only Markdown plan metadata below a
`plans/` directory inside the current worktree. This includes nested plugin
plans such as `dot_pi/agent/extensions/multi-agent/plans/plan.md`. Source,
configuration, non-Markdown, external, and symlink-redirected paths are not
parent metadata and remain protected while a child is active.

After a delegated result, the parent may run bounded final checks without using
a broad exploration slot: `sha256sum` for up to eight relative paths, `cmp`
(with optional `-s`) for two relative paths, `git diff --check` with optional
relative paths, and `node --check` for one relative path. Chaining, pipes,
redirection, substitution, arbitrary Node or Python execution, and writes stay
blocked. Reviewers inspect the implementation and recorded verification evidence
read-only; implementers run the plan's executable checks.

## Verification

Run these source-path checks without live provider calls:

```nu
node --check dot_pi/agent/extensions/multi-agent/startup-contract.mjs
node --check dot_pi/agent/extensions/multi-agent/goal-state.mjs
node --check dot_pi/agent/extensions/multi-agent/goal-reminder.mjs
with-env { TMPDIR: "/tmp", PI_OFFLINE: "1" } { node --test --test-concurrency=1 dot_pi/agent/extensions/multi-agent/test/goal-api.test.mjs dot_pi/agent/extensions/multi-agent/test/goal-state.test.mjs dot_pi/agent/extensions/multi-agent/test/goal-integration.test.mjs dot_pi/agent/extensions/multi-agent/test/startup-contract.test.mjs dot_pi/agent/extensions/multi-agent/test/parent-guard.test.mjs dot_pi/agent/extensions/multi-agent/test/runtime.test.mjs dot_pi/agent/extensions/multi-agent/test/thinking.test.mjs }
with-env { TMPDIR: "/tmp", PI_OFFLINE: "1" } { node --test --test-concurrency=1 dot_pi/agent/extensions/multi-agent/test/*.test.mjs dot_pi/agent/extensions/security/test/*.test.mjs }
```

The final command includes the existing offline Pi loader/resource checks.
Managed-source delivery and any Pi reload remain parent/user-controlled; this
extension does not synchronize runtime files or reload itself.
