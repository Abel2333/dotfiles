---
name: plan-first
description: "Plan work with material risk, design decisions, or undo cost using scoped acceptance criteria, verification, review budgets, and approval."
---

# Plan-First Workflow

Use this workflow for material risk, design decisions, or undo cost, such as
incompatible API or persisted-format changes. Complexity or multiple files alone
does not require a formal plan. Clear small authorized work may use inline scope,
acceptance criteria, and checks. Reuse an existing approved plan when it covers
the work.

## 1. Clarify Before Planning

Before writing a plan, establish:

- Exact requirements, constraints, priorities, and explicit non-goals.
- Existing patterns, ownership boundaries, and relevant tests.
- Whether implementation needs user approval before any files change.
- Which outcomes are required now versus intentionally deferred.

Ask focused questions only when the answer cannot be found safely from the
repository or materially changes the design.

## 2. Write An Approval-Ready Plan

Create `plans/plan.md` for a project task. Put substantial phases in sibling
sub-plans such as `plans/plan-runtime.md`. Keep the top-level plan concise enough
to review quickly and link to sub-plans rather than duplicating implementation
detail.

Every plan includes this status block near the top:

```markdown
## Status
- State: Draft | Approved | In Progress | Paused | Completed | Abandoned
- Last updated: YYYY-MM-DD
- Note: one short line describing the current situation
```

Every non-trivial plan also includes:

- `Risk Class`: Low, Medium, High, or another explicitly defined class.
- `Goal`: the intended outcome.
- Numbered `Acceptance Criteria`, using stable identifiers such as `AC-1`.
- `Must / Should / Deferred`: required work, desired work, and intentionally
  postponed work.
- `Non-goals`: work that must not be included.
- `Scope`: files or modules to touch and important boundaries to preserve.
- `Approach` or phased sub-plans: ordered changes and why they belong there.
- `Verification Commands`: deterministic commands and resource/discovery checks,
  distinguishing implementer self-tests from key final acceptance checks the
  parent independently executes on the final working tree, including uncommitted
  changes, after active writer/reviewer conflicts clear. Reviewers inspect evidence
  statically and identify gaps; child logs do not count as parent execution.
- `Review Modes`: whether requirements, maintainability, or verification review
  is needed, with the intended scope.
- `Maximum Remediation Rounds`: normally one; define any exception explicitly.
- `Exit Criteria`: evidence required to finish, including unresolved blocking
  findings, verification, rollout, and ownership handoff.
- `Risks / Alternatives Considered`: material tradeoffs and why the selected
  direction is preferable.

For large work, write all sub-plans before requesting approval. Each sub-plan
keeps the same status and evidence discipline while staying within one phase.

## 3. Confirm Scope Authorization

Reuse existing explicit task authorization or plan approval for routine scoped
edits, tests, accepted remediation, and known managed deployment; do not ask again
per file or action. Follow the authoritative AGENTS.md safety and dependency rules.
An audit-only request does not authorize implementation.

A proposal, a request for a plan, or "how would you change this?" is discussion,
not implementation permission. Mark an unapproved plan `Draft`, present it, and
wait for approval before editing. If reality materially diverges, clarify and
obtain updated approval before expanding the design.

When the loaded multi-agent extension is in strict mode, exploration is
available before approval: reads, tests, shell/Python experiments, plan edits,
and scout/reviewer/feasibility subagents. Formal implementation needs a matching
active scope grant: implementer launches of any kind (fresh, follow-up, resume)
and parent native `write`/`edit`. Create it with one trusted decision through
`agent_plan_authorize` for a ready local plan or `agent_task_authorize` for a
structured lightweight brief. A full plan keeps one `<!--
plan-authorization-scope:begin/end -->` JSON block and an
`<!-- plan-authorization:ready -->` marker; the lightweight brief carries
`workId`, `scopeRevision`, title, objective, constraints, verification, write
scopes, deployment targets, and workspace policy. The first accepted scope opens
one short selection (`Cancel` first), never a mandatory editor.

Approval freezes a scope snapshot keyed by `workId` and project identity and is
reused across phases, dialogues, repeated implementer launches,
follow-up/resume, reload/restart, and declared same-repository worktrees. Workflow
metadata is presentation only: a metadata-only light-to-plan upgrade reuses the
same decision, and the snapshot keeps its original kind. Progress, tests, goal
revisions, ordinary commits, and model routing do not expire it; only a material
scope change or `scopeRevision` bump needs a new decision. Each execution still
revalidates its actual workspace, model, leases, root and checkout. Child native
writes are checked against the propagated approved scope plus existing role/root
rules; deployment targets stay parent-only. Shell and Python execution is
explicitly not a file sandbox.

Stop and revocation are separate: settlement, stopping the current run, and
session transitions keep the grant. `complete` closes the whole plan/task family
only when no associated execution is active, pending, or unconfirmed; a finished
subtask never completes it and unrelated work does not block it. `revoke` closes
admission for every approved revision, fences late UI responses (including a
pending amendment), and stops only that family's jobs through the existing
control/interrupt/abort proof path, reporting unverified stops as unconfirmed.
Call the model-only `agent_authorization({action, kind, workId})` tool to close
the whole work at acceptance; it can only status/complete/revoke and never
approves, widens or prompts. Chat text, plan status, goal state, transcript
records, and model-supplied booleans are not approval.
Git verification commands need explicit execute authorization. Verified
`memory_search` and official Exa MCP search and fetch calls remain read-only.
`memory_save` is a native durable write through its own content and safety
validators. Other file and execution effects still require authorization.

## 4. Goal Continuity When Available

When the loaded multi-agent extension exposes the read-only `agent_goal` query and
fixed `agent_goal_*` mutation tools, and a planned task may span long tool loops, compaction, branches, or delegated
handoffs, include conditional goal continuity in the plan:

- The parent creates an explicit branch-local goal after approval, with a
  current objective, constraints, stable requirement IDs, and an optional plan
  reference. Do not infer it from the newest user message or a child summary.
- Planned direct work can use the goal workflow with zero child jobs: use
  `agent_goal_record` to record actual file, artifact, command, or test evidence
  explicitly, query `agent_goal` for a final audit, then use
  `agent_goal_complete` only after every current requirement has accepted
  evidence.
- A revision requires the expected current revision and clears current
  acceptance while preserving audit history. Requirement IDs must not be
  reused for unrelated work.
- Plans own design, scope, acceptance, key decisions, and approval. Runtime goal
  and job records own execution status and accepted evidence. At meaningful
  checkpoints, reference the goal ID/revision and relevant runtime evidence,
  blockers, or decisions without mirroring every job, status, or counter.
  Goal tools and context hooks never write the plan or a separate todo file.
- Direct and strict/delegated mode changes retain branch goal state; goal use
  does not itself launch a child or alter delegation guards.

Use this section only when the extension is loaded. The plan must not claim
that an unloaded extension provides goal state or reminders.

## 5. Hand Off Delegated Delivery

For approved medium- or high-risk delegated work, load `delegated-delivery`.
That skill owns risk budgets, role/model routing, parallel-review coordination,
remediation limits, and workflow exit rules. Do not copy its full decision tables
into plans or agent prompts.

Use `bounded-code-review` when a review is required. Its finding schema and
blocking policy govern review findings; the plan records only which review modes
and budget apply.

## 6. Maintain Plan State

Update the status when the plan meaningfully changes state. Do not mark it
`Completed` until its explicit exit criteria, including any parent-owned review or
rollout check stated in the plan, have evidence. Unrun required checks remain
explicit gaps; avoid redundant full-suite loops without changes or failures.
Keep a paused or partially
executed plan available for the next session rather than deleting it.
