# Final closeout: completed collaboration and shared history primitives

## Status
- State: Completed
- Last updated: 2026-10-25
- Approval: User explicitly requested all three remaining listed items. This is the final agreed bundle, not a new open-ended roadmap.

## Goal / Risk
High risk because completed writer follow-up reacquires write resources. Finish: (1) committed follow-up receipt survives cancellation, (2) completed implementer/project and reviewer/research collaboration, (3) shared history primitives without policy weakening.

## Acceptance Criteria
- C-1: Both existing follow-up tools retain a successful owned launch receipt after dispatch even if cancellation or branch/goal changes arrive later, following the tested resume commit rule. Pre-dispatch failures still reject and release only new resources. Active writer/reviewer protection cannot disappear with a failed-looking tool result.
- C-2: Extend existing follow-up eligibility only to completed reviewer/research and implementer/project, preserving legacy completed scout/research compatibility. New roles require normal completion with verified closed stop proof, no interruption, inactive actual PID/token pairs, released resources and frozen launch/model/thinking/workspace identity. Resume remains interruption-only; completed feasibility is not added.
- C-3: New review/remediation assignments use fresh task scope/safety/project authorization, current workspace observation, and fresh role resources. Writer/capacity leases and before-dispatch source/branch/model/goal/workspace/resource revalidation reuse the established resume mechanics. Old approvals, verdicts, tests and accepted evidence are historical. Ordinary sources are unbound; bound work requires fresh current binding. Pending follow-ups protect effects conservatively until the role is established.
- C-4: Extract common bounded regular-file reading, shared entry/content/projection support and provenance hashing, while making eligibility/history profiles explicit. Preserve old scout tolerance and strict interrupted validation; new completed writer/reviewer history uses strict pairing/reference/duplicate-key checks plus normal final completion. Do not silently apply a stricter profile to legacy scouts or weaken strict profiles for reuse.
- C-5: Every continuation is a new job/session via official Pi fork. Source artifacts/evidence remain immutable; only new output/usage is reported, historical tools are never automatically replayed. Dirty/current work is preserved and reinspected; no reset/stash/empty workspace recreation, privilege/model override or kernel/process-memory restoration.
- C-6: Deterministic public/installed-Pi tests cover all three completed role pairs, both APIs and receipt cancellation/branch races, fresh writer resources/approval/current-state rejection, profile compatibility differences, source immutability/chains/new-only accounting and prior resume/interruption/message behavior. Full offline suite passes without caller environment workarounds.
- C-7: Affected docs/skills/contracts agree; two bounded reviews resolve accepted blockers; parent independently checks final source, applies only exact managed targets and verifies deployed bytes/tests. State reload/live observations honestly and close all three listed items without adding another automatic stage.

## Scope / Ownership
Multi-agent continuation/resume/history/dispatch/resource seams and direct tests/docs/role guidance. A small shared session-history module and shared continuation-launch helper are allowed if they remove actual duplication. No new public tools or optional mode soup. Preserve all phases1-6 uncommitted work and all permissions, lease, stop, message, goal and300/600 contracts.

Parent owns plans, temporary review artifacts, final verification and deployment. Children edit project source/tests/docs only and report through retained output. Baseline: /tmp/pi-closeout-review-g4nkbd2y/baseline + baseline.json (103 files). No external report writes, source scratch directories, commits/staging, dependencies, system installs/services or unrelated refactors.

## Design Decisions
- Extend subagent_followup/subagent_followup_bound, deriving the source role. Do not add completed-feasibility support or expand running messages beyond scout.
- New completed role checks share read-only frozen-source/resource validation with resume, but normal completion and confirmed interruption stay distinct eligibility policies. Never reconcile or manufacture source proof during continuation.
- Shared dispatch code retains successful receipts after commit and preserves source ownership/parent guards. Applicable authorization and task safety are repeated for the new assignment; source permission is not a blanket new-work approval.
- History profiles: legacy completed scout preserves its established parsing/newline/content tolerance; strict completed writer/reviewer requires complete valid normal context; strict interrupted resume retains its established aborted/error/user-only behavior. Extract identical mechanics, keep differences explicit and tested.
- No restoration to an old tree. Reviewers inspect the current version and writers preserve current partial/user changes, using current bounded workspace observations and fresh verification.

## Approach / Budget
Feasibility completed and identified existing reusable seams. One implementer, two parallel static reviews (requirements/authority and compatibility/refactor/tests), one bounded remediation round by default. Parent handles final adjudication and execution after delegates finish. Runtime records hold jobs/evidence; plan records scope/decisions and final evidence references.

## Verification
Extend existing follow-up/resume fixtures rather than introducing a test framework. Pin legacy tolerance as well as strict rejection, and use installed Pi tool-result persistence for cancellation races. Use explicit barriers/fake providers and fixed clocks; no live network or sleep ordering. Historical tools and approval receipts must not be replayed.

```nu
with-env { TMPDIR: "/tmp", PI_OFFLINE: "1" } { node --test --test-concurrency=1 dot_pi/agent/extensions/multi-agent/test/*.test.mjs dot_pi/agent/extensions/security/test/*.test.mjs }
git diff --check
```

Implementer self-tests focused cases, changed-MJS syntax and full suite. Parent independently runs full final checks, preflights and applies exact changed ~/.pi/agent targets with conflict checks, compares bytes and runs deployed follow-up/resume/resource checks. Use sufficient execution timeout (the current suite takes about130 seconds), without clearing ambient delegated state as a workaround; fixtures own isolation.

## Exit / Limits
All seven criteria have evidence, no accepted blocker, managed deployment verified and no related live/unadjudicated job. No additional feature phase is automatically introduced. Current parent reload may remain manual if no callable interface exists; real-provider completed-writer/reviewer observations are claimed only after actual invocation. An eligible interrupted implementer has already been live-validated in phase6; that does not substitute for new completed-role validation.

## Progress
- User approved the complete remaining three-item bundle.
- Read-only feasibility confirmed existing APIs/helpers can support the scope while keeping distinct profiles; no upstream/dependency blocker.
- Baseline captured before edits. Goal reference: multi-agent-final-closeout-20261025 revision1, C-1 through C-7. Runtime owns job state and evidence.
- Implementation/self-verification complete:22 changed files (2 new), full356/356 with zero failures/skips, changed-MJS syntax and diff checks passed. Parent-created closeout-only patch/mapping/hashes are in /tmp/pi-closeout-review-g4nkbd2y and all103 baseline hashes were preserved.
- Both bounded reviews completed with no Critical/Major findings. Parent accepted and completed CM-001 strict hardlink rejection coverage (reviewer and writer) and CM-002 focused-command documentation; no approved item is deferred.
- Parent ran the updated focused command:92/92. Final complete offline suite:356/356, zero failures/skips; all22 source hashes and diff/index checks passed.
- Exact managed deployment completed for22 files (2 new), preserving independent changes. All deployed bytes match source; deployed focused checks passed71/71.
- Evidence: /tmp/pi-closeout-review-g4nkbd2y/evidence.md, closeout.patch, files-changed.json, final-manifest.sha256, parent-focused.log, parent-full.log and deployed-focused.log. Runtime owns job dispositions and acceptance.
- Final runtime audit passed; multi-agent-final-closeout-20261025 completed at revision1 with evidence for all seven criteria, no related active/unadjudicated jobs and no unresolved findings in the approved bundle.
- Activation: user reloaded Pi and both completed-role live checks passed. Completed implementer follow-up2ab7a4e0-9161-4264-9a02-c3a960208828 reused source5f38659e-5ca5-4636-985e-711a7e803982, recovered inherited probe context and created only the fresh authorized result. Reviewer source3eb37b98-3efd-499e-8743-e42e11bb886f completed an initial static check; follow-upe0c87e6e-45b6-40d6-a01b-e3dffb6ab2a2 reread the updated file, recovered CHECK-A/CHECK-B from history and explicitly treated the old verdict as historical.
- Parent live verification: exact result bytes matched before and after the controlled review update; all seven hashed source records for each original writer/reviewer stayed identical, as did the archived input. All three new executions completed/stopped, processes were absent and leases released. Tool activity confirmed scoped writes, reviewer read-only behavior and no old waiting-command replay. The test-only directory was moved intact to /tmp/pi-interrupt-live.nw1FYH/closeout-probe.
- Final closeout: all three approved implementation, review, deployment and activation items are complete. No further reload or automatically scheduled development phase remains.
