# Multi-agent workflow: phase 1

## Status
- State: Completed
- Last updated: 2026-10-23
- Note: Phase 1 source delivery passed both reviews, bounded remediation, and all 189 offline tests; runtime activation remains separate.

## Risk Class
Medium. This changes orchestration restrictions while preserving the independent security gate, child permissions, approvals, goal provenance, and writer leases.

## Goal
Keep the parent able to inspect evidence and perform independent work while delegated jobs run; protect shared writes and review consistency; make observation waits responsive without terminating children.

## Acceptance Criteria
- AC-1: In strict mode, active scouts and other delegated jobs do not block parent read/search/static inspection through the existing security gate. Parent workflow metadata is readable and writable under its existing safe path constraints.
- AC-2: Active or pending shared-workspace writers retain conservative single-writer exclusion. Active reviews retain a stable reviewed workspace by excluding parent writes while review runs. Unknown pending starts fail closed for conflicting effects. Read access remains available. Direct mode and child security boundaries remain compatible.
- AC-3: Completed, failed, aborted, and orphaned jobs release orchestration restrictions when their execution is terminal; failed history alone never locks future turns. Do not weaken actual resource ownership/lease handling. Retained changes and failure records are preserved.
- AC-4: Post-result exploration is advisory rather than a four-call hard stop. Denied calls do not consume its budget. Advisories are bounded/coalesced and do not start extra model turns.
- AC-5: Wait defaults to 300 seconds independently of role. Explicit finite nonnegative waitSeconds is honored, including zero. Inactivity uses its own default (retain 600 seconds) and explicit finite nonnegative stallSeconds, with zero disabling inactivity return. Observation timeout/cancellation never terminates children. Existing approval and terminal early returns work; wait_many can return for a newly terminal/error job without requiring all selected jobs to finish and without repeatedly waking for an already-terminal initial snapshot.
- AC-6: Runtime tool schemas, injected guidance, extension README, and directly affected delegation skill instructions describe the new policy consistently. Add deterministic regression coverage for the above, retain security/lease/goal coverage, and run the offline multi-agent plus security suites.

## Must / Should / Deferred
Must: implement AC-1 through AC-6, preserve authorization and security checks, and report actual verification.
Should: reuse existing parsers and snapshot observation mechanisms; keep the change small and maintainable; make resource conflict reasons actionable.
Deferred: send/interrupt/resume protocols, reusable child sessions, task/run separation, goal/plan state redesign, reviewer execution permissions, model-routing changes, implementer worktrees, general permission/parser redesign, automatic runtime deployment/reload, model benchmarks, and new persistent event infrastructure.

## Non-goals
No system packages, dependencies, commits, pushes, external service changes, live model tests, or edits to deployed files outside this repository. No change to secret protection, security gate policy, task approval requirements, child guards, or goal acceptance semantics.

## Scope
Primary: dot_pi/agent/extensions/multi-agent/parent-guard.mjs, wait-policy.mjs, index.ts and their direct callers/tests/docs.
Supporting: dot_pi/agent/skills/delegated-delivery/SKILL.md and other tracked workflow text only where it directly contradicts phase-1 behavior. Keep later-stage skill restructuring deferred. Review adjudication adds narrow .chezmoiignore exclusions and resources.test.mjs behavioral coverage for source-only root and extension plans; this is necessary packaging for the new plan artifact.
Parent metadata: dot_pi/agent/extensions/multi-agent/plans/plan.md.

## Approach
1. Inspect relevant Pi extension/tool-event documentation and the existing guard/wait integration before editing.
2. Add behavior regressions and demonstrate failures against original behavior where applicable. Existing assertions encoding deliberately changed policy may be updated with an explanation; unrelated protections remain tested.
3. Separate read access from conflicting writes. Use conservative shared-workspace writer/reviewer exclusion rather than unrestricted shell execution. Release terminal workflow locks, retain safe metadata paths, and replace hard exploration rejection with a bounded advisory.
4. Separate wait window and inactivity thresholds. Reuse the snapshot loop and cancellation handling; expose terminal transitions without busy return loops.
5. Synchronize model-visible instructions and README/skill contracts. Run focused tests, then the full offline multi-agent/security suite once; rerun only when fixes or review findings warrant it.
6. Two independent bounded reviews: requirements and maintainability. Parent adjudicates findings once; at most one remediation round by default. Parent records evidence and completes the goal after final acceptance.

## Verification Commands
Commands below are Nushell examples, executed from the repository root.

```nu
node --check dot_pi/agent/extensions/multi-agent/parent-guard.mjs
node --check dot_pi/agent/extensions/multi-agent/wait-policy.mjs
with-env { TMPDIR: "/tmp", PI_OFFLINE: "1" } { node --test --test-concurrency=1 dot_pi/agent/extensions/multi-agent/test/parent-guard.test.mjs dot_pi/agent/extensions/multi-agent/test/wait-policy.test.mjs dot_pi/agent/extensions/multi-agent/test/integration.test.mjs dot_pi/agent/extensions/multi-agent/test/runtime.test.mjs }
with-env { TMPDIR: "/tmp", PI_OFFLINE: "1" } { node --test --test-concurrency=1 dot_pi/agent/extensions/multi-agent/test/*.test.mjs dot_pi/agent/extensions/security/test/*.test.mjs }
git diff --check
```

Use equivalent environment-prefixed Bash commands in the execution tool. Run existing lint/type/resource checks if the inspected project provides them; do not add dependencies or a framework. Tests use fake clocks and controlled snapshots, never real waits or live networks.

## Review Modes
- Requirements: AC-1 through AC-6, write exclusion and read access, terminal recovery, wait/approval/cancellation behavior, instruction consistency.
- Maintainability: current diff and direct integration only; command classification boundaries, state transitions, meaningful regression design, bounded notifications.

## Maximum Remediation Rounds
One. Minor/Nit advice does not block. A new severe issue introduced by remediation requires explicit parent adjudication before more work.

## Exit Criteria
All acceptance criteria have reviewed evidence; focused and full offline checks have run; no unresolved in-scope Critical or Major findings; plan and goal state reflect the delivered result. Delivery is tracked source only, with deployed-runtime activation reported separately.

## Risks / Alternatives Considered
- Read access does not imply arbitrary shell commands are safe. Preserve existing command classification and the independent security gate.
- Tests may write build artifacts. Reviewer test execution remains deferred; parent checks must still respect an active writer/review lock.
- Terminal process state and resource ownership can diverge during cleanup. Do not release a real lease merely because a retained result says terminal.
- Full workspace single-writer/reviewer exclusion is conservative but avoids introducing path-level ownership in this phase.
- Runtime policy in this active session remains the deployed old version until deliberate synchronization/reload. Source edits must not be used to bypass current-session restrictions.

## Progress
- User approval: received in this session for the staged proposal, beginning with phase 1.
- Baseline: working tree and index were clean before this task.
- Prior investigation: local source/skill audit and upstream comparison are available in this session; do not repeat the broad audit.
- Goal: multi-agent-phase1-20261023, revision 1 (AC-1 through AC-6).
- Implementation: c82b3b7e-081b-40f1-b93c-a70ca83ae4d8 completed. Focused suite: 72/72 passed. Full offline suite: 172 passed, 1 failed (existing resources.test.mjs assertion for missing /plans/ in .chezmoiignore). Syntax and git diff --check passed.
- Parent check: confirmed the resource assertion and current ignore contents; newly added nested plan delivery needs review alongside that existing failure.
- Acceptance: all six criteria have accepted evidence after independent reviews and bounded remediation; no unresolved accepted findings.
- Reviews completed: requirements d17aaf6b-d106-4f30-ac8d-d47ef6c72f31; maintainability 5f963906-5ac1-479b-9e36-85203c3844a0. No executable checks were run by reviewers.
- Accepted findings: RQ-001 (Major; reject effectful git-grep pager and file compilation flags), MT-002 (Major; preserve bare end-of-options separator for inspection), RQ-002 (Minor; source-plan ignore and behavioral packaging coverage), MT-003 (Minor; remove obsolete verification helper/vacuous tests while retaining real guard coverage), MT-004 (Minor; align conflict reasons and docs with pending/isolation cases).
- Deduplication: MT-001 is covered by RQ-001, including attached short pager flags; do not implement it twice.
- Remediation budget: one round, limited to the accepted IDs above. All other later-phase work remains deferred.
- Remediation completed: 6aaad569-6a67-477b-8aa3-7e8a96347613. All accepted findings are resolved; MT-001 remains deduplicated into RQ-001.
- Final regression evidence: 21 targeted cases failed before remediation and passed afterward. Final focused suite: 101 passed. Full offline multi-agent/security suite: 189 passed, 0 failed, 0 skipped. Changed MJS syntax checks passed.
- Packaging correction: installed chezmoi rejects leading-slash /plans/ patterns. Valid target-relative exclusions (plans and .pi/agent/extensions/multi-agent/plans) are verified using isolated actual chezmoi managed-path fixtures; root/nested source plans are excluded and adjacent runtime files remain managed.
- Parent verification: inspected final guard, option-terminator and side-effect handling, advisory integration, skill guidance, packaging fixture and ignore diff. Independently ran node --check on parent-guard.mjs and wait-policy.mjs, plus git diff --check; all exited 0.
- Goal evidence: phase1-initial-implementation, phase1-requirements-review, phase1-maintainability-review, phase1-final-remediation-and-verification. All four related jobs have accepted dispositions at revision 1.
- Delivery: tracked-source changes plus this parent plan; no staging, commits, deployed-runtime synchronization, reload, or dependency changes. Current-session runtime behavior remains the previously loaded version.
- Final audit: passed; goal multi-agent-phase1-20261023 completed at revision 1 with all requirements satisfied and no active or unadjudicated jobs.
- Follow-up: phase 2 completed-scout continuation is approved and tracked in [plan-phase2.md](plan-phase2.md). Later messaging and workflow changes remain deferred.
- Subsequent user-approved adjustment: increase the default observation window from 30 to 300 seconds to reduce idle model/tool round trips. Explicit wait values and the 600-second inactivity default are unchanged. The completed revision-1 goal records the original phase-1 delivery; this adjustment updates source, guidance, and existing default-value tests.
- Adjustment verification: offline wait-policy and runtime suites passed 18/18 with no skips; wait-policy syntax and git diff --check passed. The prior full-suite result applies to the original phase-1 delivery; the full suite was not rerun for this default-only adjustment.
- Subsequent user-authorized deployment: applied only ~/.pi/agent/extensions/multi-agent and ~/.pi/agent/skills/delegated-delivery with chezmoi --no-tty --error-on-conflict apply. All 11 changed deployed files match source byte-for-byte. Running the wait-policy and runtime suites from the deployed paths passed 18/18 with no skips. Default wait in deployed source is 300 seconds. The already-running parent session has no exposed reload tool; loading the updated extension into that process still requires /reload or a new Pi process.
