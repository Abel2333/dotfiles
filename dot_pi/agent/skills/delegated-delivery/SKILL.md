---
name: delegated-delivery
description: "Orchestrate bounded delegated repository work: pre-plan investigation, planning, approved implementation, and independent review, with risk budgets, generic model routing, parallel review, and explicit exit rules."
---

# Delegated Delivery

Use this skill when parallelism, context isolation, or independent review adds
value, not because of complexity or file count alone. Scout and reviewer roles may
start before plan approval; implementers need approved scope and implementation
brief with acceptance criteria and checks. For clear small authorized work this
may be inline; use `plan-first` for material risk, design decisions, or undo cost.
Existing explicit task authorization covers routine scoped edits, tests, accepted
remediation, and known managed deployment without repeated per-file approval.
Clarify missing authorization or material new scope; an audit-only request does
not authorize implementation. Follow the authoritative AGENTS.md safety and
dependency rules.

## Parent Responsibilities

The parent agent owns:

- Requirement clarification and user communication.
- Planning and obtaining approval when approval is required.
- Dispatching bounded work, collecting evidence, resolving conflicting findings,
  and delivery, including final acceptance.
- The parent independently executes key final acceptance checks on the final
  working tree, including uncommitted changes, after active writer/reviewer
  conflicts clear. Child logs are evidence, not parent execution. Unrun required
  checks remain explicit gaps. Avoid redundant full-suite loops without changes
  or failures.
- Deciding which Finding IDs are accepted for remediation.
- In strict mode, respecting active shared workspace conflicts: implementers,
  writable jobs, and reviewers exclude parent project writes and executable
  checks while active or pending. Unknown pending starts exclude effects
  conservatively. Reads, searches, and static inspection remain available through
  the independent security gate. Parent-owned Markdown plan metadata below an
  in-worktree `plans/` directory remains readable and writable; code files,
  external paths, and symlink redirects do not qualify for that exemption.
  Terminal execution releases orchestration restrictions, including failed
  history, while actual ownership and leases remain protected. Post-result
  exploration receives at most one advisory per user turn rather than a hard
  call limit; denied calls consume no advisory budget. Reviewers remain
  static/read-only and identify gaps in recorded verification evidence;
  implementers self-test with the delegated executable checks. Adjudicate findings before dispatching approved
  remediation with accepted Finding IDs. `/agent-mode direct` is an intentional
  user override of orchestration, not the independent security gate.

Do not repeat broad exploration or review work that a delegated agent has already
completed. Use the returned evidence, request a targeted follow-up only when a
specific gap remains, and keep the workflow within its approved scope.

## Risk Budget

Classify the task before dispatching work.

| Class | Required budget |
| --- | --- |
| Low | At most one scout, one implementer, and one targeted reviewer. No automatic remediation loop. |
| Medium | At most two scouts, one implementer, two parallel reviewers, and one remediation round. |
| High | A feasibility assessment and an approved plan, one implementer, and two parallel reviewers. One remediation round is the default. A second is allowed only for a new Blocker or Critical introduced by remediation, and the parent must tell the user why before starting it. |
| Full audit | Deliver an audit report only. Any implementation work requires new user approval. |

A budget is a maximum, not a mandate. Omit roles that do not add evidence.

## Model Routing

Every delegated task in a fresh startup request must include an explicit
`model` value. It may be the same as the parent session model; do not omit it to
request implicit inheritance. Use `subagent_start` for ordinary single work,
`subagent_start_many` for ordinary one-or-two-task read-only work,
`subagent_start_bound` for a single required goal-bound task, and
`subagent_start_many_bound` for one or two required goal-bound read-only tasks.
The lifecycle `subagent` tool does not start jobs.

For a fresh assignment after a completed scout/research, reviewer/research or
implementer/project job, use `subagent_followup` with only its owned `jobId`, new
`task`, and `summary`.
Use `subagent_followup_bound` with those fields and a fresh current `goalBinding`
when assigning goal requirements. Follow-up tools freeze the verified source
model, thinking and workspace; they accept no model override. Ordinary follow-up
requires an unbound source. Bound follow-up can use ordinary or bound sources,
but historical binding and acceptance never authorize the new job. A new job
and official Pi session fork preserve the source result; the parent reviews and
accepts the new evidence independently. Completed sources require verified
inactive execution and retained branch ownership. New completed reviewer/writer
sources require normal-completion stop proof, no interruption, released source
resources and strict paired history. Legacy completed scouts retain their history
compatibility; completed feasibility is unsupported. Reuse the active plan/task
scope grant for writer follow-up/resume when it still covers the project; per-execution
workspace/model/lease/branch checks still run before dispatch, and the parent must
obtain a new trusted decision only for a material scope change. Reviewers remain
static/read-only.
Inspect current files; old verdicts, approvals and test results are background.
Current dirty work is preserved. Pending follow-ups protect parent effects as
unknown roles until a retained launch establishes the role. Dispatch commits
ownership: later cancellation or branch/goal changes preserve the retained launch
receipt; association failures become notes. Session history does not restore
Python kernels, processes, or external state and never replays tools. See
[completed follow-up](../../extensions/multi-agent/README.md#completed-follow-up)
for eligibility and history profiles.

For a correction while an owned scout/research job is still running and RPC
message-capable, use `subagent_send` with only `jobId`, stable `messageId`, and
`message`. It supplements the frozen task and never changes model, workspace or
goal binding. Bound jobs require their frozen goal revision and requirements
still to match the active goal; ordinary jobs do not inspect goal state. Accepted
means durable admission, delivered means exact user-message correlation, and
processed means a successful subsequent runtime turn, not semantic obedience.
ACK alone is not processing. Inspect status/result receipts; identical retries
only observe the existing receipt, even after close. New messages reject after
admission closes. Never automatically replay an uncertain outcome. Every child
excludes `subagent_send`. See [running scout messages](../../extensions/multi-agent/README.md#running-scout-messages)
for limits and unsupported states.

For cooperative stopping of an owned new-capability job of any role, use
`subagent_interrupt` with only `jobId`. Requested, acknowledged, stopped and
unconfirmed are distinct receipts; an ACK or terminal job label does not prove
process stop. Stale goal tasks remain stoppable. Unconfirmed execution retains
protection; the existing explicit abort action is the verified termination
fallback. Preserve partial files and experiment artifacts. Every child excludes
`subagent_interrupt`. See
[cooperative interruption](../../extensions/multi-agent/README.md#cooperative-interruption).

For new work after confirmed interruption, use `subagent_resume` with only owned
`jobId`, fresh `task` and `summary`, or `subagent_resume_bound` with a fresh current
`goalBinding`. The source fixes role, exact model/thinking, mode and existing
workspace. All six supported role/mode pairs are eligible only with verified
stopped execution, complete safe history and released source resources. Ordinary
resume requires an unbound source and never reads goal state. Old per-execution
tickets, acceptance, verdicts and tests are historical; the current runtime's
active scope grant can authorize the continuation within its approved scope.
Reinspect current files and rerun relevant verification. Resume creates a new execution and official session fork,
never replays tools, repairs history, recreates missing workspaces or restores
Python/process memory. Both tools are excluded from every child. See
[resume after confirmed interruption](../../extensions/multi-agent/README.md#resume-after-confirmed-interruption)
for eligibility, workspace observations and limits.

Choose the value in this order:

1. A model the task explicitly names, passed exactly.
2. A role preference in the optional local agent-directory
   `multi-agent-routing.json` profile:

   ```json
   { "roles": { "reviewer": "..." } }
   ```

3. A legacy model value in the role definition.
4. The parent session model.

These sources help choose the value, but the selected value must still be
passed explicitly at `subagent_start.model` or `subagent_start_bound.model` for
a single task, and in every `tasks[].model` item for `subagent_start_many` or
`subagent_start_many_bound`. Treat a missing, unreadable, malformed, or invalid
routing profile as absent.
Never assume a provider or model is installed. Do not encode a model in generic
agent definitions.

## Goal-Bound Dispatch

When the loaded multi-agent extension has an active branch goal, delegated work
adds a bounded handoff without changing the existing role, approval, lease, or
workspace rules:

- The parent uses `subagent_start_bound` for one bound task or
  `subagent_start_many_bound` for one or two bound read-only tasks. Every bound
  task includes required `goalBinding` with the expected current goal revision,
  relevant stable requirement IDs, a concise child-owned assignment,
  constraints, and completion conditions. Ordinary `subagent_start` and
  `subagent_start_many` never carry a binding or inspect goal state. The full
  approved task remains in the delegated task itself.
- The extension validates the binding before launch and freezes it in optional
  job metadata and that child's private runtime context. A later root-goal
  revision does not steer a running child.
- Only a retained successful fixed launch result, including follow-up and resume, on the active branch
  establishes job ownership. Historical retained `subagent` `action: "start"`
  results remain readable for compatibility; goal metadata, lifecycle
  observations, send receipts, historical `agent_goal` queries, and fixed goal mutation results
  neither create ownership nor let a foreign job ID pass evidence validation.
- A terminal job is an observation, not requirement acceptance. After result
  review, the parent records an explicit accepted, rejected, or superseded
  disposition and any accepted evidence. An older dispatched result requires
  an explicit `agent_goal_reaccept` request against the current revision; the
  adapter reads its source revision from the validated job binding rather
  than accepting a model-supplied revision number.
- Plans own design, scope, acceptance, key decisions, and approval. Runtime
  records own jobs, status, and accepted evidence. The parent references runtime
  records in the existing plan at meaningful checkpoints without mirroring each
  job, status, or counter. Do not create a second todo document or background
  plan writer.

This skill covers the delegated additions only. A direct task may use goal
state, direct evidence, final audit, and completion with zero child jobs; it
does not need to load `delegated-delivery` merely to use that workflow.

## Dispatch Rules

- A proposal, a plan request, or a discussion of a small edit is not
  implementation authorization. Global behavior and execution-permission changes
  need explicit user approval and a plan before editing. An audit-only request is
  not implementation scope.
- In strict mode, exploration needs no implementation approval: reads, tests,
  shell/Python experiments, plan edits, and scout/reviewer/feasibility subagents
  are available. This is a workflow capability, not a filesystem sandbox; choose
  an isolated workspace for experiments with side effects. Formal implementation
  needs a matching active scope grant: implementer launches of any kind (fresh,
  follow-up, resume) and parent native `write`/`edit`.
- Create the grant with one trusted decision: `agent_plan_authorize` for a ready
  local plan, or `agent_task_authorize` with the structured lightweight brief
  (`workId`, `scopeRevision`, title, objective, constraints, verification, write
  scopes, deployment targets, workspace policy). The window is one short
  `Cancel`/`Approve` selection with no mandatory editor. The same frozen scope is
  reused across phases, repeated implementer launches, follow-up/resume,
  reload/restart, and declared same-repository worktrees; do not ask again per
  launch. Material scope or `scopeRevision` changes need a new decision; progress
  and record-only edits do not.
- Every execution still revalidates its actual workspace, model, leases, root and
  checkout before dispatch, so a changed workspace or identity rejects that
  launch without revoking the grant. Child native writes are checked against the
  propagated approved scope plus existing role/root rules; deployment targets stay
  parent-only. Shell and Python execution is not a file sandbox. Git commands
  require execute authorization when that guard applies.
- Stop and revocation are separate: settlement, stopping the run, and session
  transitions keep the grant. `complete` only closes the whole plan/task family
  when no associated execution is active, pending, or unconfirmed; a finished
  subtask never completes it. Unrelated roles, other grant families and their
  pending launches do not block it, and a family revoke closes every approved
  revision and fences its pending amendment. Use the model-only
  `agent_authorization({action, kind, workId})` tool to close the whole work once
  the accepted task is done; it can only status/complete/revoke, never approve or
  widen, opens no window, and is unavailable to children. `revoke` stops only
  that family's jobs through the existing control/interrupt/abort proof path,
  reporting unverified stops as unconfirmed. Do not claim rollback.
- Give every delegate a specific question, approved scope, constraints, expected
  evidence, and stopping condition. Choose the fixed startup tool from whether
  the task is ordinary or bound and single or one-to-two read-only parallel; do
  not encode that mode in optional fields.
- A scout stops once the delegated question has sufficient evidence. It does not
  become a repository-wide audit.
- A feasibility delegate returns a verdict, constraints, risks, a minimum viable
  direction, and open questions. It does not design an implementation program.
- Scout and reviewer tasks may run before plan approval to gather evidence.
  Initial implementer tasks require approved scope and implementation brief,
  including acceptance criteria and verification commands. A remediation task
  receives only the parent-accepted Finding IDs and their required verification.
- Start the two reviewers in parallel when the budget calls for two. Wait for both,
  then deduplicate and adjudicate findings once before remediation.
- Ask reviewers to use `bounded-code-review` with an explicit review mode.
- In persistent TUI/RPC sessions, omit `waitSeconds` and issue `wait` or
  `wait_many` when independent work is finished. The original tool call remains
  pending and the parent stays busy while runtime UI updates report child state;
  no update wakes a new model turn. Completion/failure, approval, changed
  receipts, or inactivity return bounded evidence through that same call. Use
  one `wait_many` for two observations; all-terminal selections return immediately.
- Explicit finite nonnegative `waitSeconds` below 300 seconds, including 0 and
  fractions, use a 300-second diagnostic observation deadline; values at or above
  300 are preserved. JSON/print one-shot sessions use that fallback when omitted.
  Inactivity defaults to 600 seconds and `stallSeconds: 0` disables it. A diagnostic
  deadline does not complete a parent task that still owns children. Do not poll or
  read running results merely to narrate progress.
- `/agent-wait status` reads the current parent task. `/agent-wait cancel` explicitly
  stops that task and cascades to all of its owned pending and committed children,
  not only jobs selected by a wait call. Session switch, fork, reload and normal exit
  drain owned work first; unconfirmed process groups retain protection. Old detached
  wait registrations are historical only. Completed output remains deduplicated per
  active branch; use explicit `result` with `view=full` for diagnostics, truncated
  results, or deliberate rereads.
- Do not ask a delegate to invoke another agent.

## Review And Remediation

Use review modes deliberately:

- `requirements` checks approved acceptance criteria, behavioral boundaries, and
  compatibility.
- `maintainability` checks the current diff, direct dependencies, and test design.
- `verification` checks only the accepted Finding IDs and their regression tests.

Only accepted Finding IDs may be sent to the implementer for remediation. New
issues discovered during remediation are reported to the parent; they do not
silently expand the work. Minor, Nit, and general refactoring advice do not block
completion.

## Checkpoints And Exit

After plan approval and after finding adjudication, consider a manual context
checkpoint or compaction when the parent context is becoming unwieldy. This skill
does not claim to trigger compaction or model switching automatically.

Exit when all approved acceptance criteria have evidence, required verification
has run, and there is no unresolved in-scope Blocker or Major. Do not continue
reviewing merely to eliminate every suggestion. Report deferred Minor/Nit items
as backlog context, along with verification and residual risks.
