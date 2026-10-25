# Phase 3: parent verification and lighter workflow guidance

## Status
- State: Completed
- Last updated: 2026-10-24
- Approval: The user approved this minimal phase and said to start.

## Goal and Risk
Medium risk: reconcile model-facing workflow/authorization guidance without changing runtime permissions. The parent owns delivery and independently executes key final acceptance checks; implementers self-test and reviewers remain static/read-only.

## Acceptance Criteria
- P3-1: AGENTS, delegation guidance, implementer instructions, README and injected tool guidance consistently assign the parent key final acceptance checks after active writer/reviewer conflicts clear. Child reports remain evidence, not proof that the parent ran a command. Unrun checks are explicit gaps.
- P3-2: Delegation depends on parallelism, context isolation or independent review value. Formal planning depends on risk, material design decisions or undo cost; task complexity or multiple files alone does not require a full delegation/approval ceremony. Preserve scoped handoffs, bounded review and explicit fresh-model/frozen-follow-up contracts.
- P3-3: Existing user authorization covers routine in-scope edits, self-tests, parent checks, accepted remediation and known managed deployment. Do not request approval again per file/action. Missing authorization and material scope expansion still require clarification/approval. Preserve existing Git/signing, dependency, destructive-operation, secrets, external-effect and forbidden-path/package rules.
- P3-4: Plans record design, scope, acceptance, key decisions and approval. Runtime goal/job records own execution status and accepted evidence. Reference runtime records at useful milestones without manually copying every job/counter/status. Keep goal use optional for tasks that do not need durable handoffs; no new runtime state mechanism.
- P3-5: Deliver the genuine current policy defect through investigation, targeted follow-up, implementation, static review, parent-run final checks, scoped chezmoi application and deployed verification. Existing relevant tests intentionally retire old policy expectations without weakening unrelated protection. Record observed work/interruptions/rework and limits; do not invent benchmark improvement.

## Scope and Priorities
Must change only these eight files unless a concrete direct contradiction requires parent adjudication:
- dot_pi/agent/AGENTS.md
- dot_pi/agent/skills/plan-first/SKILL.md
- dot_pi/agent/skills/delegated-delivery/SKILL.md
- dot_pi/agent/agents/implementer.md
- dot_pi/agent/extensions/multi-agent/README.md
- dot_pi/agent/extensions/multi-agent/index.ts (model-visible strings only)
- dot_pi/agent/extensions/multi-agent/test/resources.test.mjs
- dot_pi/agent/extensions/multi-agent/test/runtime.test.mjs

Should shorten/clarify the touched guidance, reuse existing contracts and avoid a new plan field/checklist for every action. An authorized implementation brief may be inline; material work still needs a sufficiently concrete approved scope.

Deferred: new roles, reviewer execution rights, RPC/running messages, goal/plan persistence redesign, new metrics tooling, parser/guard changes and unrelated formatting. Preserve all phase-1/phase-2 uncommitted changes, 300-second waits, 600-second inactivity, goal binding, follow-up semantics, leases and security enforcement. No dependencies, staging, commits, pushes or service changes.

## Approach and Review Budget
1. Use the completed scoped investigation and follow-up; no new broad audit.
2. Reconcile the eight instruction/test surfaces. The demonstrated defect is contradictory/obsolete model-facing policy; no actual false test acceptance incident is claimed.
3. Implementer updates existing policy contract assertions and runs focused checks, then the full offline suite once. Meaningful changed expectations should fail before the instruction fix where practical.
4. One independent requirements review covers all criteria and preserved authorization boundaries. One bounded remediation round if accepted findings require it; Minor/Nit advice does not block.
5. After all writers/reviewers finish, the parent runs the focused acceptance checks directly on the final working tree (including uncommitted changes), checks protected AGENTS sections against baseline, then applies only changed managed targets and verifies deployed files/checks.
6. Runtime tracks job state/evidence. This plan retains decisions and concise final verification/measurement references, not a parallel job ledger.

## Verification and Delivery
Implementer self-checks and parent final acceptance use the existing offline tooling. Parent final verification is a distinct execution after review, not a copied implementer result.

```nu
with-env { TMPDIR: "/tmp", PI_OFFLINE: "1" } { node --test --test-concurrency=1 dot_pi/agent/extensions/multi-agent/test/resources.test.mjs dot_pi/agent/extensions/multi-agent/test/runtime.test.mjs dot_pi/agent/extensions/multi-agent/test/parent-guard.test.mjs }
with-env { TMPDIR: "/tmp", PI_OFFLINE: "1" } { node --test --test-concurrency=1 dot_pi/agent/extensions/multi-agent/test/*.test.mjs dot_pi/agent/extensions/security/test/*.test.mjs }
git diff --check
```

The implementer runs both commands. The parent independently runs the first command plus diff/protected-section checks; repeat the full suite only if changes or failures justify it. Run syntax checks for changed MJS; TypeScript registration is exercised by existing Pi loader tests. No new tooling or prose-only test suite.

Parent applies the changed files under ~/.pi/agent with chezmoi conflict checking after comparing destinations to the pre-phase3 baseline. Run resources/runtime tests from deployed paths and compare all changed bytes. Plan files stay source-only. Parent reload is manual only when no reload tool exists; do not claim in-memory activation without observing it.

## Evidence, Risks and Exit
Baseline: /tmp/pi-phase3-review-sme6rrqw/baseline and baseline.json preserve the eight pre-phase3 working-tree files. The parent alone writes phase-specific patches, hashes, mappings and evidence to this temporary directory. The implementer edits only scoped project files and returns commands/results through retained tool output; it is not assigned writes outside its writable root. If another file is legitimately added to scope, the parent snapshots it before editing and records why.

The key risk is making scoped authorization sound like blanket consent. Keep authoritative safety sections unchanged and refer to them instead of copying/reinterpreting their requirements. Tests can verify declared contracts and runtime guard behavior; they cannot prove future model obedience or an efficiency improvement from one task.

Exit after all five criteria have evidence, no unresolved accepted blocking findings, parent acceptance commands have actually run, and scoped deployment/checks are complete. Report any activation limit and observed sample metrics honestly.

## Progress
- Scoped investigation identified the verification-ownership contradiction and the injected mandatory-delegation guideline. A context-preserving scout follow-up clarified approval boundaries; no unrelated defect was invented for the sample task.
- Phase-3 baseline captured before editing. Earlier working-tree changes and deployed phase-1/phase-2 behavior are preserved.
- Goal reference: multi-agent-phase3-workflow-20261024, revision 2 (P3-1 through P3-5). Runtime records hold delegated job IDs, status and evidence.
- Retry decision: the first implementation attempt made no changes and ran no tests because its assigned artifact directory was outside its writable root. It is superseded. The user requested retry; the corrected assignment leaves all external artifact generation to the parent. No runtime permission is expanded.
- Implementation and one independent requirements review are complete. No blocking review finding remained. Parent clarified a residual managed-deployment wording ambiguity within the approved File Changes scope; no runtime permission changed.
- Final parent acceptance: focused resources/runtime/guard suite passed 61/61 after the final edit; all protected AGENTS sections and dependency rule remain unchanged, source hashes and diff checks passed.
- Scoped deployment is complete for all eight changed files. Final byte comparison matched all targets; deployed resources/runtime checks passed 9/9. Implementer full self-test was 200/200 before the final documentation-only clarification.
- Evidence and observed sample: /tmp/pi-phase3-review-sme6rrqw/evidence.md records actual commands, baseline/patch/manifests, review disposition, the initial assignment failure, and bounded implementation/review metrics. No efficiency improvement is inferred from one task.
- Runtime goal multi-agent-phase3-workflow-20261024 completed at revision 2 after final audit; all five criteria have accepted evidence and no related task remains active or unadjudicated.
- Activation note: source and managed deployment are complete. Reload the parent session to refresh its in-memory AGENTS/skill/tool guidance; no callable reload interface is available here. Fresh deployed-process checks already passed.
