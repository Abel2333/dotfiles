# Phase 5: confirmed interruption for all four roles

## Status
- State: Completed
- Last updated: 2026-10-24
- Approval: User approved unified interruption for scout, reviewer, implementer and feasibility. Parent must proceed to implementation without another approval loop.

## Goal / Risk
High risk. Add cooperative interruption and truthful stop confirmation for all four roles. Preserve partial edits and experiments, never roll back automatically, and never release writer/workspace/feasibility protection merely because a job is labelled aborted. Resume is a later milestone; interrupted jobs do not become eligible for completed-scout follow-up.

## Acceptance Criteria
- P5-1: Fixed subagent_interrupt({jobId}) works for owned current-branch new-capability jobs of all four roles. It accepts no PID, signal, path, task or privilege override. Requests are durable/idempotent; receipts distinguish requested, acknowledged, stopped and unconfirmed, with last-confirmed evidence. Stop authorization does not require a still-current goal revision. Receipts create no launch ownership, new work or accepted goal evidence.
- P5-2: New executions share cooperative RPC control while role/model/thinking/tool/workspace restrictions remain frozen. Running messages remain scout/research-only. Pending normal commands cannot indefinitely block cancellation control. Use official clear_queue then abort, account for late preflight and settlement, and do not claim stopped from ACK/EOF alone. Legacy jobs without the capability reject cooperative interruption honestly and retain explicit abort support.
- P5-3: A durable stop gate closes new execution, message dispatch and approval admission. Existing RPC implementers keep bound parent-mediated file approvals even though RPC hasUI is true. Late allows cannot authorize a waiting operation after the stop gate; cancellation wins when response and stop are simultaneously ready. Other roles do not gain approval or write rights. Operations already started may leave partial results; preserve them.
- P5-4: Register managed tool execution before user commands may run, using supported tool operations and a safe launch handshake. Verify Pi and registered tool processes/groups have stopped before releasing resource leases. Keep unknown/live/unverified execution protected across status, recovery, cleanup, parent guard and new starts. Verify identity again before signals; never signal unrelated/reused/unverified PIDs. Scope proof to supervised execution and registered ordinary tool groups; arbitrary escaping daemons/external services are explicitly outside the guarantee.
- P5-5: Natural completion versus interruption, queued/startup/ready/preflight races and orphan recovery have explicit outcomes. Completion that wins keeps its result; an interruption request does not rewrite success retroactively. Cooperative timeout is unconfirmed and retains protection; explicit existing abort is the termination fallback, with verified escalation and post-stop proof. Recovery stops/cleans only, never resumes or replays work. Cleanup failure is distinct from execution still running.
- P5-6: Deterministic public-interface and actual installed Pi RPC/fake-provider tests cover all roles, cooperative and signal-resistant tools, pending/late approval, early startup and completion races, descendant/group cleanup, identity mismatch, retained leases and partial artifacts. Existing message/follow-up/goal/guard behavior remains covered; full offline multi-agent/security suite passes. No sleep-based ordering proofs or live network in tests.
- P5-7: Update only affected code/contracts/docs, complete two bounded static reviews, resolve accepted blockers, then parent independently runs final acceptance, applies exact managed targets and verifies deployed bytes/tests. Report live reload/smoke limits accurately. No commits, dependencies, system packages or system services.

## Scope / Ownership
Multi-agent runtime, new small interruption/execution helpers, existing role/skill/README contracts and tests; security gate/approval routing and cancellation are directly coupled and in scope. Do not weaken any allow/deny rule, digest binding, secret handling or project write boundary. Preserve all phases1-4 uncommitted work and defaults300/600.

Parent owns this plan, final verification, deployment and external review artifacts. Implementers edit project source only and report commands/results through retained output. Baseline: /tmp/pi-phase5-review-6dlz44dl/baseline and baseline.json (80 files, plans/vendor excluded). Children do not write that directory or deployed ~/.pi files.

## Design Decisions
- Use one optional interruption record alongside existing job states rather than assuming every terminal state proves stopped. Existing abort remains visibly distinct from cooperative interrupt.
- Reuse verified RPC/process/lease machinery. Separate transport/control capability from supplemental-message capability; migrate all new roles to RPC only with preserved approval routing.
- Implementer approval routing must prefer validated delegated request files regardless of hasUI. The shared stop gate is checked at parent allow publication and child allow consumption; interrupted waits cannot be revived by late responses.
- Official RPC abort waits for idle but does not clear queues or prove process exit. Pending input/preflight may start work after an early abort, so close dispatch first and retain command accounting until settled or unconfirmed.
- Managed shell registration must precede permission to execute the user command. Use the exported createBashToolDefinition/operations and shell configuration seams; preserve command output, cwd/env, timeout and cancellation semantics. A gated wrapper/registered process group is acceptable. Do not introduce cgroups/systemd services or modify Pi upstream in this milestone.
- Stop proof is bounded to the supervisor/Pi process and registered execution groups. Arbitrary setsid/double-fork escape or externally managed services cannot be proven stopped by this mechanism. Unknown proof retains protection and is reported; never substitute a completed tool Promise or a dead group leader for group quiescence.
- Existing work remains on disk after interruption. Do not git reset/clean, discard changes, remove experiment directories, or auto-run a replacement task.

## Approach / Budget
Feasibility is complete: supported with control-priority, approval-gate and process-proof caveats; no dependency blocker. Implement with one delegate, then two parallel static reviews (requirements and maintainability), one accepted-finding remediation round by default. Parent adjudicates and performs final execution checks after writers/reviewers end. Keep execution status/evidence in runtime records, not a duplicate plan ledger.

## Verification
Implementer: focused new interruption/managed-execution/RPC/approval tests, relevant existing leases/guards/messages/follow-ups, changed-MJS syntax, then full offline suite once. Parent: independently run the full suite on the final reviewed tree, followed by deployed focused checks after exact-byte synchronization. Re-run only for changes or failures.

```nu
with-env { TMPDIR: "/tmp", PI_OFFLINE: "1" } { node --test --test-concurrency=1 dot_pi/agent/extensions/multi-agent/test/*.test.mjs dot_pi/agent/extensions/security/test/*.test.mjs }
git diff --check
```

Use explicit IPC/event/file gates and fake clocks for ordering; real deadlines are failure bounds only. Add a cooperative tool fixture; the existing phase4 gated tool ignores AbortSignal and cannot stand in for cooperative cancellation. No new toolchain. Parent creates phase5-only diff/hash/file-map/evidence artifacts and applies only changed ~/.pi/agent targets with conflict checking.

## Exit / Limits
All seven criteria have reviewed evidence, no accepted blocker, parent final checks passed, managed deployment verified. Current-session registration requires user reload if no callable interface exists; do not claim live tool validation before it occurs. Follow-up after interrupted work, writable-role continuation and restoration of external process/kernel state remain unimplemented next-stage work.

## Progress
- Feasibility completed; parent confirmed current role tools and official shell operations exports. The implementation baseline is captured.
- The user reported excessive planning delay. This plan fixes the scope and transitions immediately to implementation; no further broad investigation is needed.
- Goal reference: multi-agent-phase5-interruption-20261024 revision 1, P5-1 through P5-7. Runtime owns delegated jobs and accepted evidence.
- Source implementation and self-verification complete: 40 changed files (5 new), full offline suite 261/261 with zero skips; parent phase5-only artifacts are in /tmp/pi-phase5-review-6dlz44dl and all 80 baseline hashes were preserved.
- Two reviews completed. Accepted blocking findings: P5R-001 (ordinary job-control descendants in other PGIDs within the anchored session escape current proof), P5R-002 (interrupt during readiness strands an idle child), P5M-001 (managed shell output/IPC completion ordering can truncate output or falsely fail).
- Also accepted P5M-002 (reduce guardian/control polling without losing stop/abort handling) and P5M-003 (lazy shell resolution must not discard guard hooks; preserve configured shell path/prefix). Parent treats guard-load failure as a protection invariant, not merely a platform nit.
- Parent P5P-001: current executionProof rechecks old PIDs even after verified closed completion, so later PID reuse can turn a stopped historical writer into unverified and resurrect protection. Preserve an immutable/generation-bound verified stop proof after closed admission; do not trust a bare terminal label, and invalidate stale/mismatched proof.
- The delegated remediation resolved all six accepted IDs and reported final full280/280, but explicitly reported an additional reproduced blocking race rather than claiming acceptance. P5P-002 is accepted: normal atomic replacement can raise ERR_JSON_CHANGED in control reads/lease probes and reject managed command admission before execution.
- Budget exception: the parent performs a narrowly scoped additional fix within the approved control/admission scope, rather than reopening broad review or delegating another implementation round. Only ERR_JSON_CHANGED receives up to three immediate retries. Damage/unsafe files still fail; control disappearing after a detected change never becomes permissive legacy state. Disappearing lease probes remain compatible with fresh atomic acquisition.
- Parent added deterministic control-read regressions: 4 failed and1 passed before the fix. After the fix, the focused control/execution/interrupt/approval/security suite passed51/51. Final full parent acceptance is next. Prior failing timeout attempts remain recorded; a clean isolated/full run alone did not close the race.
- Parent final acceptance after the additional fix passed285/285 offline tests with zero failures/skips; all final hashes and diff checks passed. Source-only implementation reports were not substituted for this execution.
- Exact managed deployment completed for47 files (12 new); all target bytes match source and deployed focused checks passed74/74. No independent target edits were overwritten; no commits/dependencies/services were added.
- Evidence reference: /tmp/pi-phase5-review-6dlz44dl/evidence.md, phase5.patch, files-changed.json, final-manifest.sha256, parent-full.log and deployed-focused.log. The timed-out fixture was verified quiescent and moved intact into this evidence directory.
- Runtime goal multi-agent-phase5-interruption-20261024 completed at revision1 after final audit; all seven criteria have evidence, with no active or unadjudicated related jobs and no unresolved accepted blocker.
- Activation: user reloaded Pi; subagent_interrupt is available and real-provider implementer interruption passed. Job 844f4d6d-b75d-41b8-beb1-e184b9a1e0ba (deepseek/deepseek-flash) ran a parent-prepared, event-waiting probe in a dedicated new project test directory. The marker existed before interruption. Receipt advanced from requested at 2026-10-24T13:08:19.760Z to RPC-idle acknowledgement at 13:08:19.947Z and stopped at 13:08:20.042Z, using rpc-clear-queue-abort without explicit force abort.
- Parent independently verified the probe, Pi child, supervisor and registered guardians were absent, execution proof was stopped, both original leases were released, and partial.txt still contained its exact original bytes. The test-only directory was then moved intact to /tmp/pi-interrupt-live.nw1FYH/probe; no pre-existing project file was modified.
- This live sample validates the writing-role path; all four roles remain covered by offline installed-Pi tests. No further reload is needed for this milestone. Interrupted continuation remains a separate next milestone.
