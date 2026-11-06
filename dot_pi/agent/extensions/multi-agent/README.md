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
| `subagent_followup` | Root `jobId`, new `task`, and `summary` | Unbound; accepts an owned completed unbound scout/research, reviewer/research or implementer/project source. |
| `subagent_followup_bound` | Root `jobId`, new `task`, `summary`, and required fresh `goalBinding` | Validates the active goal anew; accepts eligible ordinary or bound completed sources. |
| `subagent_resume` | Root `jobId`, fresh `task`, and `summary` | Unbound; accepts an owned, confirmed interrupted unbound source. |
| `subagent_resume_bound` | Root `jobId`, fresh `task`, `summary`, and fresh `goalBinding` | Requires current goal authority independently of any historical binding or acceptance. |

Every startup root is closed: a single tool cannot carry `tasks`, a many-tool
cannot carry top-level task fields, ordinary tools cannot carry a binding, and
bound tools do not infer or repair one. Each fresh startup task has an explicit
`model`; follow-up and resume tools inherit the verified exact source model.

`subagent` is lifecycle-only: `status`, `wait`, `wait_many`, `result`, `abort`,
`list`, `authorize`, and `stats`. It does not accept startup task fields or
`action: "start"`. Use `role` to filter a lifecycle `list` request.

## Scope Authorization

Discussing an approach, asking for a plan, or naming a small edit is not
implementation authorization. Global behavior and execution-permission changes
need explicit user approval before editing. Strict mode separates two layers:

- **Exploration** is available before any approval: reads, tests, shell and Python
  experiments, plan edits, and non-implementer subagents. This is an intentional
  workflow capability, not a filesystem sandbox; scripts can still have side
  effects, so choose an isolated workspace before running them.
- **Formal implementation** needs a matching active scope grant: an implementer
  launch of any kind (fresh, follow-up, resume), or a parent native `write`/`edit`.
  Chat text, a plan marked approved, goal state, transcript records, and
  model-supplied booleans never create a grant.

The model chooses the workflow after normal orientation and states the choice in
one progress sentence. Do not add a separate "light or full plan?" approval step.

- Full plan: keep a local plan file, discuss it, and authorize it once with
  `agent_plan_authorize({planPath})`.
- Lightweight task: describe the goal, write scope and verification inline, then
  authorize once with `agent_task_authorize` using the closed structured brief
  (`workId`, `scopeRevision`, `title`, `objective`, `constraints`, `verification`,
  `writeScopes`, `deploymentTargets`, `workspacePolicy`). No Markdown file or
  extra plan confirmation is required. When restoring the same light work from
  an approved linked worktree, pass the saved scope's optional `projectRoot`;
  relative paths stay anchored to that original root and no new decision is
  needed. The runtime verifies repository identity and the `worktree` policy,
  rejects unrelated roots, and checks actual paths before mapping them. The
  workspace policy describes the physical checkout, even when an implementer
  uses project mode inside an existing worktree.

A full plan contains exactly one authorization scope block and, once the user
accepts it, a ready marker:

```markdown
<!-- plan-authorization:ready -->
<!-- plan-authorization-scope:begin -->
{
  "workId": "plan-work",
  "projectRoot": "/absolute/project/root",
  "scopeRevision": "1",
  "title": "Plan name",
  "objective": "What is implemented",
  "constraints": ["Keep scope"],
  "verification": ["node --test"],
  "writeScopes": [{"path": "/absolute/project/root/src", "type": "directory"}],
  "deploymentTargets": [],
  "workspacePolicy": ["project", "worktree"]
}
<!-- plan-authorization-scope:end -->
```

While the ready marker is absent the tool reports that the plan is still a draft
and shows no approval window. The first accepted scope opens exactly one short
selection with `Cancel` first and `Approve` second; there is no mandatory editor.
Identical concurrent requests share one window, and an already active identical
scope returns its record without prompting.

Approval freezes a scope snapshot and creates a durable private record keyed by
`workId` and canonical project identity. Metadata such as the workflow kind,
plan path, title or revision label never changes authority: upgrading a
lightweight task to a local plan with the same rights reuses the same snapshot
and decision without another window, and the snapshot keeps its original kind.
The grant stays active across phases, dialogues, new implementer launches,
follow-up/resume work, reload, restart, and declared same-repository worktrees.
Editing progress, tests, goals, or ordinary Git commits does not expire it. Only
a changed `scopeRevision` or material scope needs a new decision; documentation
or progress-only edits do not. `deploymentTargets` stay parent-only and never
widen a child.

A grant may only be used from its approved project. A registered worktree of the
same repository may map relative paths back to the approved scope when
`workspacePolicy` allows it and the actual Git common directory matches; an
unrelated root or worktree is rejected. Status and revocation work by stable
reference even if the plan file changed or was removed. Corrupt or unverifiable
records block effects instead of being repaired or auto-approved.

Selection is pinned per session and project, so authorizing another plan in
another session cannot silently redirect it. A controller lease keeps two live
parents from hijacking one grant; releasing that lease is not a revocation. A
retained selection stays addressable by `workId` after another selection, so
unconfirmed owned work is not forgotten.

### Lifecycle and commands

- `/agent-plan status|complete|revoke [workId]` manages full-plan grants;
  `/agent-task ...` manages lightweight grants. A command only addresses its own
  kind, so a wrong-kind command never cancels the other kind's pending window.
  A user revoke with no existing selection for that kind fences the matching
  first pending decision, so a late approval cannot publish.
- `agent_authorization({action, kind, workId})` is the model-only management
  entry with the same validators. It can only `status`, `complete` or `revoke`
  an existing grant: it never approves, creates, widens or prompts, and it is
  excluded from children. Close the whole work with `complete` when the accepted
  plan/task is finished instead of asking the user to hand-close every finished
  phase.
- Ordinary settlement, stopping the current run, session transitions, and
  reload do not revoke a grant. Stop and revocation are separate.
- `complete` closes the whole work family only when nothing associated with it
  is active, pending, or unconfirmed. Unrelated roles, other grant families and
  other pending launches do not block it. Finishing a subtask never completes
  the grant.
- `revoke` atomically closes every approved revision of the family, invalidates
  pending derived launch tickets, fences its late approval responses (including
  a pending amendment presented as another workflow kind), and stops only the
  in-flight jobs tied to that family through the existing control, interrupt and
  abort/proof paths. Other grants, sessions, and unrelated process ownership are
  untouched. Unverified stops are reported as unconfirmed, never as success.
- Supervisors and cross-process monitors re-read the durable record, so closure
  is observed across processes rather than only in the parent's memory.

### Child enforcement

Every implementer launch carries a runtime-owned grant reference copied from the
persistent record: immutable snapshot key and decision ID, digest, approved scope
revision and write scopes, the whole-work family key, project identity, workspace
type, and the actual source/execution root mapping. Monitors and family
completion/revocation match either the snapshot or the family, so a job bound to
an earlier approved revision is still found. The child re-reads and validates
that record for each native `write`/`edit`, in addition to its existing role,
writable-root and protected-path rules. Paths outside the approved scope, symlink
redirects, and parent-only deployment targets are denied. Shell/Python execution
remains governed by the existing role and workspace contract and is explicitly
not a file sandbox.

Known orchestration and goal tools route to their own validators in strict mode;
verified `memory_search`, `memory_inventory` and `exa_search` remain read-only.
`memory_save` and `memory_reconcile` route to the memory extension's own content,
scope and concurrency validators without a project file/execute grant.
`memory_reconcile` additionally requires a parent-session `/memory-maintain`
context and one trusted UI confirmation for the exact batch; child processes
cannot inventory or reconcile the whole store. Active maintenance blocks ordinary
memory saves from bypassing that confirmation. See [Memory maintenance](../memory/README.md).
Project writer/reviewer conflicts do not block that separate memory store.
Unknown tools remain effects.
Independent security approvals, Git, secret, destructive-operation, and
external-side-effect rules still apply.

Prefer substantial execution delegation when context size, attention, model fit, or
speed make it valuable. Keep validated read-only inspection, adjudication, final
acceptance, and small clearly authorized direct fixes in the parent. In persistent
TUI/RPC sessions, wait for one meaningful event rather than polling.

## Live Child Status

The editor-adjacent panel shows only unfinished children and pending launches.
Confirmed completed, failed, aborted and orphaned jobs remain in retained history,
but do not occupy live rows or contribute to the active count. The panel clears
as soon as its next update contains no live or pending work, even while the parent
continues processing the results.

The panel uses a compact `Agents` heading, at most four active rows and an overflow
count. Approval requests and uncertain execution are prioritized. The footer uses
a short `agents N` indicator instead of repeating the full panel heading. TUI rows
use the current theme and terminal-column truncation, including Chinese titles;
RPC clients receive the same bounded live rows as plain strings.

A terminal job label without verified execution stop stays visible as
`execution unconfirmed` or `stop unconfirmed`. Missing snapshots remain visible
as unknown. These display changes do not release ownership, discard job history
or change cancellation/approval rules. `/agent-wait status` and retained job
results remain explicit diagnostics, including historical ownership totals.

## Cooperative Interruption

Use `subagent_interrupt({"jobId":"owned-job-id"})` for a new-capability job of
any of the four roles. The only field is `jobId`, an exact owned ID or unique
owned prefix on the current branch. Stop authorization does not require the
job's frozen goal revision to remain current. Interrupt receipts do not create
launch ownership or accept evidence. Identical retries observe the retained
request; they never start replacement work.

| Receipt state | Meaning |
| --- | --- |
| `requested` | The shared stop gate is durably closed before the request returns. |
| `acknowledged` | Correlated RPC `clear_queue` and `abort` returned idle acknowledgement; process stop is still pending. |
| `stopped` | Supervised Pi and registered tool groups have been verified quiescent. |
| `unconfirmed` | A deadline, damaged identity, unresolved preflight, or surviving group prevents stop proof; protection stays in place. |

Receipts retain the last evidence, acknowledgement kind, method and reason.
Status/result expose the receipt and managed execution proof independently of
job labels. `aborted`, `orphaned`, EOF and an RPC ACK alone never prove stop.
The supervisor has a bounded cancellation command path independent of a pending
prompt. It clears queues, aborts, accounts for late input/preflight responses,
then repeats cancellation and verifies idle state before closing stdin. The
cooperative deadline is 30 seconds; expiry never sends a termination signal.
Use the existing explicit `subagent` `abort` action for verified SIGTERM/SIGKILL
fallback. Legacy jobs without the capability reject cooperative requests.

The shared stop gate orders execution admission and approval publication and
consumption. RPC implementers retain bound parent-mediated file approval even
though RPC reports `hasUI=true`. Other delegated roles gain no approval rights;
generic RPC dialogs are cancelled. Late allows and cancelled waits cannot revive
pending writes. Already-started operations may leave partial files. No automatic
rollback, scratch deletion, worktree deletion, replay, or resume is performed.
Natural completion that wins the gate keeps its successful output. Interrupted
jobs are ineligible for completed follow-up.

Bash uses Pi's supported operations interface and a gated group guardian. Its
identity is registered before a user command can run; the guardian stays until
ordinary descendants stop, including after the command shell exits. Command,
cwd, environment, output and timeout behavior are retained. As in Pi's local
Bash backend, a tool AbortSignal or timeout kills its verified group; that native
tool cancellation is separate from escalating an unresponsive RPC runtime.
Managed execution records cap at 4096 per job and fail closed at capacity.

Lease release, status reconciliation, workspace cleanup and parent write guards
all consult managed execution proof. Unknown, reused or foreign identities are
never signalled or accepted as stopped. Orphan recovery may terminate verified
owned groups and clean leases, but never restarts work. A cleanup error is
reported separately from stop failure. This Linux `/proc` proof covers supervised
Pi and registered ordinary shell process groups. Deliberate `setsid`/double-fork
escapes, independently managed services and whole-host process state are outside
its guarantee. Extensions are trusted code, not a sandbox.

## Running Scout Messages

Use `subagent_send` to supplement a running scout's frozen assignment:

```json
{
  "jobId": "owned-running-job-id",
  "messageId": "cache-correction-1",
  "message": "Check the invalidation path for renamed cache keys as well."
}
```

This is a closed tool with exactly those three fields. The ID may be an exact
owned job ID or unique owned prefix. New messages require a current-branch launch
result, scout/research role, verified live RPC execution and open admission.
Queued, closing, terminal, foreign, unverified, old JSON jobs and other roles
reject new messages. Ordinary jobs never inspect goal state. A bound job requires
its original goal ID, revision and assigned requirements still to match the
current active goal. Authorization is checked again inside the admission gate
after asynchronous preparation. A later goal revision does not withdraw messages
already admitted. Messages cannot replace the task, change model/workspace/goal
binding, create launch ownership, or accept evidence.

| Receipt field | Observed meaning |
| --- | --- |
| `progress: accepted` | The private mailbox durably admitted the message. |
| `ack: started/queued/handled` | Pi's correlated prompt preflight disposition; not delivery or processing. A handled prompt was consumed by an input handler. |
| `progress: delivered` | A user `message_start` exactly matched the generated marker and full canonical envelope content. |
| `progress: processed` | After delivery, a subsequent assistant turn started and successfully ended. |
| `outcome: failed/unknown` | Processing failed, or evidence was incomplete. `progress` retains the last confirmed stage. |

Processed does not prove semantic obedience or that extensions left provider
context unchanged. A paused tool delays steering until the next valid turn
boundary; sending is not an interrupt. Transformed input, missing correlation,
provider errors and aborts never imply processing. An observed failed associated
turn keeps its failed receipt even if Pi later retries that context successfully.
Compaction and retry events alone do not advance receipts; this conservative
runtime evidence is separate from transport replay and model obedience. A body
beginning with `/` is wrapped as ordinary text, so it cannot directly invoke an
extension command.

Each job retains at most 32 messages, each body at most 16 KiB of valid UTF-8,
and at most 1 MiB of serialized ledger data. IDs use 1-128 ASCII letters, digits
or hyphens, starting with a letter or digit. Capacity overflow rejects without
evicting idempotency records. Same ID and exact body return the existing receipt
without another dispatch; different bodies reject. An identical retry remains a
read-only observation after close, terminal state or a goal revision, provided
the source is still owned on this branch. Distinct IDs with identical bodies have
separate envelopes, ordinals and receipts. New IDs never reopen a job.

The private mailbox is independent of activity-log compaction. Admission and
closing share a cross-process lease; the supervisor closes admission, drains all
prior admissions, confirms settled/idle state with no pending commands or queues,
and only then closes stdin. It reads stdout through process close. An admitted
message whose preflight finishes after an earlier run settles can start another
run within the same still-active job. The dispatch intent is persisted before
writing to the pipe: a crash between intent, pipe write and ACK remains unknown,
with no automatic replay or restart. Persistence covers process crashes, not
power-loss durability or exactly-once delivery. If a stable settled state still
reports queued work with no active run, compaction or pending command, execution
fails explicitly and resolves outstanding receipts conservatively. This guards
abnormal or incompatible runtime states; it never resumes or replays the queue.
Unchanged active polling uses a file-change hint to avoid opening the ledger or
acquiring its lease. Every dispatch and close decision still reads under the
shared lease, and polling continues to detect later admissions.

All new launches and continuation forks use installed Pi RPC under
the existing supervisor. Supplemental messages remain scout/research-only. `get_state`
verifies session/path/readiness and freezes the actual model/thinking selected by
the existing CLI rules. PID start tokens, supervisor handshake and the frozen job
environment verify RPC process ownership even when Pi rewrites its process title.
All answering UI requests are cancelled; notifications grant no authority.
`subagent_send` is excluded and guarded in every child.

Status includes bounded receipt summaries without bodies. Default `result` output for queued or
running jobs contains minimal state and any actionable approval or stop information;
it deliberately omits assistant prose and activity. Use `subagent` with
`action: "result", view: "full"` for bounded current
output, the activity cursor, and retained public receipts, including older failures.
Explicit status detail also retains all receipts. An invalid, missing or unsafe RPC
mailbox appears as messaging metadata
`unavailable`; retained job status/output and goal audits remain readable, while
new sends fail closed. Unavailable metadata contains no raw parse errors or
message bodies and does not repeatedly wake a wait.

`wait` and `wait_many` in persistent TUI and RPC sessions keep the original tool
call pending when `waitSeconds` is omitted. The parent remains busy while a runtime
observer updates bounded UI status for running, approval-pending, failed, stalled,
stopping, and stop-unconfirmed children. No progress update starts a provider call.
A terminal state, pending approval, changed receipt, or inactivity returns through
that original tool call, so the parent continues without a user query or a detached
wake message.

Pass an explicit finite nonnegative `waitSeconds` for a bounded diagnostic
observation. Explicit values below 300 seconds, including `0` and fractions, are
raised to a 300-second observation deadline; values at or above 300 are preserved.
JSON and print one-shot sessions use the same 300-second blocking fallback when
`waitSeconds` is omitted. `stallSeconds` independently defaults to 600 seconds;
`0` disables inactivity. A deadline is diagnostic only and never declares the
parent task complete while it still owns active children.

`/agent-wait status` is read-only. `/agent-wait cancel` stops the current parent
task: it fences pending launches and approvals, closes every owned child stop gate,
requests cooperative interruption, and escalates through verified abort handling
when necessary. It never targets jobs merely listed or read from another session.
Partial files and unconfirmed execution protection are retained. A retained
unconfirmed stop keeps new child launches closed in that session until a repeated
`/agent-wait cancel` or an explicit job stop proves execution stopped. Old persisted
background-wait registrations and wake receipts are historical delivery data only;
they are not restored and cannot create a new model turn.

A successful wait automatically includes a bounded completed-job output preview once
per active branch and identifies `action=result jobId=<id> view=full` for retained
bounded output and activity when that preview is truncated. This delivery is
observation only: it neither establishes job ownership nor accepts goal evidence.
There is no generic RPC passthrough, team platform, writable-role messaging, or
long-lived idle worker.

## Completed Follow-Up

Call `subagent_followup` after an owned scout/research, reviewer/research or
implementer/project job has normally completed on the current parent branch:

```json
{
  "jobId": "owned-source-job-id",
  "task": "Explain how the cache invalidation affects the function you inspected.",
  "summary": "Clarify cache invalidation"
}
```

`jobId` is a full retained ID or unique prefix among this branch's owned jobs.
Neither follow-up tool accepts session paths, role/model/thinking overrides,
workspace changes, batches, or running-agent messages. Completed feasibility is
not supported. Every source requires verified inactive execution; new completed
reviewer/research and implementer/project sources additionally require RPC
capability, a closed valid normal-completion stop seal with no interruption,
inactive actual PID/start-token pairs, released source leases/control ownership,
and matching frozen launch and RPC identity. Validation reads source records
without reconciling them, recovering stale leases or manufacturing stop proof.
Lifecycle lookups do not establish branch ownership. All eight launch tools are
excluded from every child, alongside lifecycle and goal tools.

The runner validates canonical retained storage and workspace, a single regular
v3 session with matching identity/cwd, bounded history (16 MiB and 50,000 entries),
and unambiguous actual model/thinking metadata. The canonical cwd may be the
source root or a descendant directory within that repository, and remains frozen
unchanged. The recorded source root must equal the workspace resolver's actual
Git repository root (or cwd outside Git); containment alone does not authorize a
broader root such as `/`. Unsupported legacy histories,
missing or malformed sessions, unavailable exact models, and escaped paths fail
explicitly. It copies the validated bytes into a private read-only snapshot and
uses installed Pi's `--fork`, `--session-id`, and `--session-dir` to create a new
job/session. It rechecks source and branch authorization after asynchronous
preparation, before dispatch. The original job, session, live output, activity,
and result are preserved. Successful dispatch commits ownership: cancellation or
branch/goal changes afterward preserve the successful retained launch receipt.
A failed goal association is reported in receipt notes. Before dispatch, changed
authority rejects and releases only new resources.

Legacy completed scouts retain their existing JSON parsing, `trimEnd`, missing
final newline, content and regular-file hardlink tolerance. New completed roles
use the [strict resume history checks](#resume-after-confirmed-interruption), plus
a final active normally completed assistant answer from the source execution.
Strict interrupted history still permits supported aborted/error and user-only
endings. Shared safe file reading, content shapes, official Pi projection and
provenance hashing do not merge these eligibility policies.

Follow-up is a fresh assignment. Reviewers remain static/read-only and inspect
current files; old verdicts and test evidence are background. Implementers need
an active scope grant covering the assignment or accepted remediation, plus
task-safety checks. Existing active scope can authorize a continuation without
a new scope decision; new scope requires authorization. They acquire fresh canonical writer/capacity
leases without stale ownership recovery. Both new completed roles use bounded current workspace
observations and recheck source, workspace, branch, exact model/thinking, goal
binding and new lease ownership immediately before dispatch. Dirty/current work
is preserved; no reset, stash or recreation is performed. Pending follow-ups
protect parent writes and executable checks as an unknown role until a retained
launch establishes the role. Actual active scouts remain independent/read-only.
Historical tools are never replayed; every fork has a new runtime, approval owner,
control directory and session.

For goal work, call `subagent_followup_bound` with the same three fields and a
fresh `goalBinding` in the format below under [Delegated Workflow](#delegated-workflow).
The binding must match the current active goal and revision, even if the source
was already bound or accepted. The new assignment and runtime binding override
historical task instructions; old evidence and dispositions remain unchanged.
The new result requires independent parent acceptance. Follow-up request context
defensively removes any historical custom goal reminders before adding the fresh
frozen assignment reminder. Normal reminders are request-local and are not
persisted; this filtering also handles histories that contain custom copies.

Optional versioned `continuation` job metadata records the source IDs, inherited
entry count, final inherited entry ID, and history digest. Result extraction and
metrics fallback verify that boundary and exclude inherited answers, turns, and
tokens. Failure before a new answer cannot return the old answer. Live accounting
uses only new execution events. Metrics expose bounded provenance without transcript
content. Older jobs without continuation metadata keep their existing behavior.
A session fork restores model context, not Python kernel memory, processes, or
external state. After source deployment, the parent must reload Pi before these
new tools become callable; offline tests do not constitute a live smoke test.

## Resume After Confirmed Interruption

Use `subagent_resume` for a new assignment after an owned job was explicitly
interrupted and confirmed stopped:

```json
{
  "jobId": "owned-interrupted-job-id",
  "task": "Inspect the current partial changes, finish the approved fix, and rerun its verification.",
  "summary": "Finish interrupted fix"
}
```

Use `subagent_resume_bound` with those fields plus a fresh current `goalBinding`
for goal work. Ordinary resume accepts only unbound sources and never reads goal
state. Bound resume can use ordinary or bound sources; old evidence, acceptance,
per-execution tickets, reviewer conclusions and test results remain historical.
An active runtime-provided scope grant can still authorize the continuation within
its approved scope. Both tools
are launches for ownership, statistics and goal association. Pending resumes
protect parent effects as an unknown role until their launch result resolves.
Every child excludes both tools.

Supported pairs are scout/research, reviewer/research, implementer/project, and
feasibility/research, scratch or worktree. The verified source fixes role, model,
thinking, mode, cwd and writable root. Public requests cannot override them or
supply session paths. Eligibility requires a retained successful launch result on
the current parent branch, an aborted source with an explicit stopped interruption
receipt, a valid closed stop seal, verified inactive execution and released source
leases. Resume does not reconcile the source, recover stale ownership or create a
stop seal. Legacy, missing and ambiguous metadata reject. Completed follow-up
uses separate normal-completion eligibility; legacy scout compatibility is
preserved.

Strict JSONL validation precedes Pi's tolerant loader: at most 16 MiB, 50,000
entries and 4 MiB per record, valid UTF-8, complete newline-terminated records,
valid tree references and finalized messages. Pi's official projection supplies
active ancestry, compaction and context edits. Effective tool calls must have
exactly one correctly named result before another turn. Missing, duplicate,
orphaned and mismatched results reject; no checkpoint, fabricated outcome or
provider-generated "No result provided" repairs history. Finalized aborted/error
assistants without effective tool calls and user-only interruptions with exact
frozen RPC identity are supported. Providers may omit aborted/error partial text
and thinking; raw retained history remains intact. Aborted/error assistants with
effective tool calls reject because provider conversion would omit the call.

A new job receives private runtime, approval and control files and uses official
`--fork` with a new session ID. The original source files remain unchanged. Prefix
provenance excludes inherited output and usage even if startup fails. The fresh
prompt starts new work; historical tool calls are never automatically executed.
Repeated resume can reuse the original workspace creator record through multiple
interrupted descendants.

Project writers repeat task-safety checks and use an active scope grant covering
the continuation; new scope requires a new authorization. They then reacquire
canonical writer and capacity leases. Feasibility reacquires its
exclusive lease; scratch/worktree reuse also holds the registered workspace's
lifecycle lease, and worktrees acquire canonical writer protection. Existing
scratch/worktree directories and relative cwd must match registry, frozen launch
and actual filesystem/Git identities. Preparation failure releases new resources
without deleting borrowed work. Cleanup and pruning cannot pass active reuse.
Missing workspaces are never recreated, and resume never checks out HEAD, resets,
stashes or reapplies patches.

Dispatch compares bounded observations of the **current** workspace: canonical
repository/worktree/common-directory identity, HEAD, index hash, status and
no-follow metadata of changed/untracked paths; scratch uses registered-directory
identity and bounded artifact metadata. Git observations cap command output at
1 MiB and index bytes at 8 MiB; changed paths and scratch artifacts cap at 4096.
Unsupported encodings, bounds, redirects and special files reject. These checks
collect no raw diffs or file-content snapshots. They do not establish equality
with interruption-time files, observe all ignored content, follow symlinks, or
control external editors. The new worker must inspect current files and rerun
relevant verification. Read-only scout and static reviewer policies still apply.
Branch ownership, source/control/history, model, goal, workspace and newly
acquired lease ownership are rechecked after asynchronous preparation before
supervisor dispatch.

Python kernel memory, processes and external state are not restored. Deployment,
reload and live-provider validation remain parent-controlled; installed-Pi tests
with offline providers verify the fork/RPC protocol only.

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
the initial task is sent through RPC `prompt` for every role. Omitting thinking leaves model suffix behavior and the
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

A direct task does not need a child job or a goal. Use formal planning for material
risk, design decisions, or undo cost; clear small authorized work may use inline
scope and checks. When durable continuity is useful and the extension is loaded:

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

Delegate for parallelism, context isolation, or independent review value, not
complexity or file count alone. Implementers need approved scope and an
implementation brief with acceptance criteria and checks. Existing explicit task
authorization covers routine scoped edits, tests, accepted remediation, and known
managed deployment without repeated per-file approval. Clarify missing
authorization or material new scope; an audit-only request does not authorize
implementation. The AGENTS.md safety and dependency rules remain authoritative.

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
user message. Root-goal revisions never rewrite a running child's snapshot.
Running RPC scouts accept supplemental messages only while the frozen binding
still matches the active goal; messages cannot replace that binding or task.

`subagent_start` and `subagent_start_many` are independent of goal state: they
work with no goal or a completed goal and never attach a goal binding. Use one
of the bound names only when the work is explicitly assigned to active goal
requirements.

After a related job reaches a terminal state, the parent retrieves its result
and explicitly records a disposition of `accepted`, `rejected`, or
`superseded` and, where appropriate, requirement evidence. A disposition alone
does not satisfy a requirement. Job IDs are accepted only when a retained
a retained successful fixed launch result (including follow-up and resume) on the current branch established
ownership. Historical retained `subagent` `action: "start"` results remain
readable as ownership evidence, but lifecycle observations, historical
`agent_goal` queries, fixed goal mutation results and send receipts do not establish ownership.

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

Plans own design, scope, acceptance, key decisions, and approval. Runtime goal
and job records own execution status and accepted evidence; they never write
`plans/plan.md`, a todo file, or a shared checklist. The parent references runtime
records at meaningful plan checkpoints without mirroring every job, status, or
counter. A plan checklist does not silently accept a runtime requirement.

## Strict Workflow Boundaries

In strict mode, parent reads, searches, and bounded static inspection remain
available during delegation through the independent security gate. Without a valid
frozen task authorization, parent file effects and executable checks are denied even
when no child is active. Known orchestration and goal tools route to their own
validators; unknown tools fail closed. Active implementers and reviewers also exclude
parent project writes and executable checks
to protect the shared workspace. Tests may write artifacts, so they are not
read-only inspection. Active scouts do not exclude independent parent work once task
authorization exists. Active feasibility work permits independent writes only when it is research-only
or its scratch/worktree root is known to be disjoint; overlapping roots or
unproven isolation retain the conflict. Pending non-scout starts, including
feasibility and unknown roles, exclude effects until their start results resolve.
Conflict reasons include known job IDs and pending tool-call IDs. Await a pending
start result to obtain its job ID, then use `wait` or `wait_many` to observe
completion, or `authorize` when that job needs approval.

Parent-owned Markdown metadata below an in-worktree `plans/` directory remains
readable and writable, including nested plugin plans. Non-Markdown files,
external paths, and symlink redirects do not qualify for the metadata exemption.

Completed, failed, aborted, and orphaned labels release workflow restrictions
only when execution is inactive. Live or unverified processes and registered
execution groups still protect the workspace; retained changes, failure records, and
actual resource leases are preserved. `/agent-mode direct` bypasses the parent
orchestration guard only, not the independent security gate or child boundaries.

After four successful post-result inspection calls, the next inspection result
may carry one advisory to reuse delegated evidence or request a targeted scout.
This is not a hard limit: inspection remains available. The advisory is bounded
to one per user turn, ignores denied/error results and plan metadata, and never
starts an extra model turn or emits log-driven reminders. Static final checks
also do not consume its budget: bounded `sha256sum`, `cmp`, `git diff --check`,
and `node --check` commands. Implementers self-test; reviewers remain
static/read-only and identify verification gaps. The parent owns delivery and
independently executes key final acceptance checks on the final working tree,
including uncommitted changes, after all workspace conflicts described above
have cleared. Child logs are evidence, not parent execution. Unrun required
checks remain explicit gaps. Avoid redundant full-suite loops without changes
or failures.

## Observation Waits

In persistent TUI and RPC sessions, omitting `waitSeconds` keeps the original
`wait` or `wait_many` tool call pending. The main task remains busy and the runtime
updates status without polling the provider. Completion, failure, approval, receipt
change, or inactivity resolves that same call. A model that answers early while it
still owns children is held inside the same active run: the boundary `turn_end`
hook keeps the run open and republishes live parent-task status until an
actionable child result, launch outcome, or stop proof arrives.

Because that hold runs before the run settles, `ctx.signal` stays live: an Escape
or RPC abort during the held wait cancels it, cascades verified stop to every owned
child, and clears the live keys with stop proof or an unconfirmed warning. No core
change is required for this cancellation. `agent_before_settle` remains registered
only to drain owned children when the run ends with a fatal error; it is not the
normal early-answer guard.

Explicit finite waits retain the 300-second minimum diagnostic window. A diagnostic
deadline does not finish an active parent task. `/agent-wait status` reads current
parent-task state. `/agent-wait cancel` is an explicit parent-task stop and cascades
to every job owned by that task, including a committed launch not selected by
`wait_many`; it reports unconfirmed process groups instead of claiming success.
Old detached observer registrations are historical only and are never restored.

## Verification

Run the scope authorization checks without live provider calls:

```nu
node --check dot_pi/agent/extensions/multi-agent/plan-authorization.mjs
node --check dot_pi/agent/extensions/multi-agent/plan-execution.mjs
node --check dot_pi/agent/extensions/multi-agent/parent-guard.mjs
with-env { TMPDIR: "/tmp", PI_OFFLINE: "1" } { node --test --test-concurrency=1 dot_pi/agent/extensions/multi-agent/test/plan-authorization.test.mjs dot_pi/agent/extensions/multi-agent/test/plan-authorization-integration.test.mjs dot_pi/agent/extensions/multi-agent/test/plan-authorization-recovery.test.mjs dot_pi/agent/extensions/multi-agent/test/plan-execution.test.mjs dot_pi/agent/extensions/multi-agent/test/plan-revocation.test.mjs dot_pi/agent/extensions/multi-agent/test/task-authorization.test.mjs dot_pi/agent/extensions/multi-agent/test/task-authorization-integration.test.mjs dot_pi/agent/extensions/multi-agent/test/parent-guard.test.mjs }
```

Parent verification that runs Git commands must first obtain explicit execute
authorization for that verification task. `git status`, `git diff`, and
`git diff --check` are intentionally not classified as read-only because Git
configuration, fsmonitor and external conversion can execute programs. Non-Git
bounded checks such as `sha256sum`, `cmp`, and `node --check` remain read-only.

Run the focused observation checks without live provider calls:

```nu
with-env { TMPDIR: "/tmp", PI_OFFLINE: "1" } { node --test --test-concurrency=1 dot_pi/agent/extensions/multi-agent/test/delivery-receipts.test.mjs dot_pi/agent/extensions/multi-agent/test/presentation.test.mjs dot_pi/agent/extensions/multi-agent/test/wait-policy.test.mjs dot_pi/agent/extensions/multi-agent/test/wait-observer.test.mjs dot_pi/agent/extensions/multi-agent/test/wait-lifecycle.test.mjs dot_pi/agent/extensions/multi-agent/test/wait-loop.test.mjs dot_pi/agent/extensions/multi-agent/test/parent-task.test.mjs dot_pi/agent/extensions/multi-agent/test/parent-task-integration.test.mjs dot_pi/agent/extensions/multi-agent/test/runtime.test.mjs dot_pi/agent/extensions/multi-agent/test/goal-integration.test.mjs }
```

Other source-path checks:

```nu
with-env { TMPDIR: "/tmp", PI_OFFLINE: "1" } { node --test --test-concurrency=1 dot_pi/agent/extensions/multi-agent/test/resume.test.mjs dot_pi/agent/extensions/multi-agent/test/resume-history.test.mjs dot_pi/agent/extensions/multi-agent/test/resume-workspace.test.mjs dot_pi/agent/extensions/multi-agent/test/resume-rpc.test.mjs }
node --check dot_pi/agent/extensions/multi-agent/control.mjs
node --check dot_pi/agent/extensions/multi-agent/execution.mjs
node --check dot_pi/agent/extensions/multi-agent/execution-wrapper.mjs
with-env { TMPDIR: "/tmp", PI_OFFLINE: "1" } { node --test --test-concurrency=1 dot_pi/agent/extensions/multi-agent/test/interrupt.test.mjs dot_pi/agent/extensions/multi-agent/test/execution.test.mjs dot_pi/agent/extensions/security/test/approval.test.mjs }
node --check dot_pi/agent/extensions/multi-agent/mailbox.mjs
node --check dot_pi/agent/extensions/multi-agent/rpc-protocol.mjs
node --check dot_pi/agent/extensions/multi-agent/scout-rpc.mjs
with-env { TMPDIR: "/tmp", PI_OFFLINE: "1" } { node --test --test-concurrency=1 dot_pi/agent/extensions/multi-agent/test/mailbox.test.mjs dot_pi/agent/extensions/multi-agent/test/rpc-protocol.test.mjs dot_pi/agent/extensions/multi-agent/test/scout-rpc.test.mjs dot_pi/agent/extensions/multi-agent/test/send.test.mjs }
node --check dot_pi/agent/extensions/multi-agent/startup-contract.mjs
node --check dot_pi/agent/extensions/multi-agent/goal-state.mjs
node --check dot_pi/agent/extensions/multi-agent/goal-reminder.mjs
with-env { TMPDIR: "/tmp", PI_OFFLINE: "1" } { node --test --test-concurrency=1 dot_pi/agent/extensions/multi-agent/test/followup.test.mjs dot_pi/agent/extensions/multi-agent/test/followup-contract.test.mjs dot_pi/agent/extensions/multi-agent/test/followup-completed.test.mjs dot_pi/agent/extensions/multi-agent/test/goal-api.test.mjs dot_pi/agent/extensions/multi-agent/test/goal-state.test.mjs dot_pi/agent/extensions/multi-agent/test/goal-integration.test.mjs dot_pi/agent/extensions/multi-agent/test/startup-contract.test.mjs dot_pi/agent/extensions/multi-agent/test/parent-guard.test.mjs dot_pi/agent/extensions/multi-agent/test/runtime.test.mjs dot_pi/agent/extensions/multi-agent/test/thinking.test.mjs }
with-env { TMPDIR: "/tmp", PI_OFFLINE: "1" } { node --test --test-concurrency=1 dot_pi/agent/extensions/multi-agent/test/*.test.mjs dot_pi/agent/extensions/security/test/*.test.mjs }
```

The final command includes the existing offline Pi loader/resource checks.
Managed-source delivery and any Pi reload remain parent/user-controlled; this
extension does not synchronize runtime files or reload itself.
