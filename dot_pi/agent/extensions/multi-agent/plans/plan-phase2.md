# Multi-agent workflow: phase 2, completed scout follow-up

## Status
- State: Completed
- Last updated: 2026-10-24
- Note: Completed-scout follow-up is implemented, reviewed, applied to 24 targets, and verified with all 200 deployed offline tests. Parent reload and a live-provider continuation smoke test are now verified.

## Risk Class
High: new execution provenance, retained-session reuse, and goal/startup ownership integration. The completed read-only feasibility assessment supports the direction; two independent bounded reviews are required.

## Goal
Let the parent ask a completed scout a follow-up that reuses its session context without rewriting the original job, session, result, accepted evidence, or disposition. Each follow-up is a new retained job and session with explicit source provenance.

## Acceptance Criteria
- P2-1: Expose fixed single-task follow-up tools for ordinary and freshly goal-bound execution. Inputs name an owned source job and a new task/summary, never arbitrary session paths or privilege/model/workspace overrides. Only completed scout/research sources with verified inactive execution are eligible; unsupported roles/states and unresolved ownership fail closed before launch.
- P2-2: Reuse the installed official Pi CLI `--fork <validated snapshot>` with a fresh `--session-id` and private session directory. A follow-up inherits the source model context, including its previous task and answer, and appends the new assignment. Model, thinking, scout tool policy, cwd/source root and research mode remain constrained to the verified source execution. Unsupported or ambiguous legacy session metadata fails explicitly.
- P2-3: New execution metadata records versioned continuation provenance and the inherited-history boundary. Original job/session/live/activity/result and accepted goal evidence/dispositions remain unchanged. New output and new usage must exclude inherited execution output/usage: failure before a new answer cannot return the old answer as a new result.
- P2-4: Only a retained successful launch on the current parent branch establishes ownership, including follow-up launches. Live/pending guard tracking and child exclusion cover the new tools. Validate source paths, regular session files, header/job identity, bounded supported history, and canonical workspace; reject missing, ambiguous, malformed or escaped sessions. Avoid source mutation and fail safely if source validation/fork preparation fails or the parent branch changes before dispatch.
- P2-5: Ordinary follow-ups are explicitly unbound and initially accept only unbound sources. Bound follow-ups require a fresh valid current goalBinding, may use an owned ordinary or bound completed source, and never copy old authorization/acceptance. Current runtime goal context overrides inherited historical instructions. Old accepted evidence remains unchanged, and the new job requires independent acceptance.
- P2-6: Preserve phase-1 behavior, including 300-second wait default, explicit wait values, independent 600-second inactivity, active resource locks, security gate, approvals and existing retained jobs. Existing result/list/stats/metrics behavior remains correct for new and legacy jobs; provenance must not cause historical usage double counting or expose session content through metrics.
- P2-7: Deterministic offline tests exercise registered tools and real installed Pi fork/context reconstruction with a fake provider or equivalent captured model-request boundary. Prove inherited context reaches the new run and old artifacts remain byte-identical; cover pre-answer failure, invalid sources/bindings, current-branch ownership and phase-1 regressions. Required focused and full offline multi-agent/security checks pass with no unresolved in-scope Major/Critical findings.
- P2-8: Document the new tools, constraints and examples, synchronize directly affected role/skill/tool contracts, apply only task-scoped chezmoi targets, compare deployed files, and run deployed-path offline load/behavior checks. In-memory parent reload remains manual if no reload tool exists; do not claim a live follow-up tool invocation until it is actually available and observed.

## Must / Should / Deferred
Must: P2-1 through P2-8, including source immutability, result/usage boundary and scoped deployment.
Should: reuse existing job launch and binding validation; use one internal continuation path for ordinary/bound adapters; keep new persisted fields optional for legacy jobs.
Deferred: running-agent messaging, interrupt/resume RPC infrastructure, reusable live workers, writable/reviewer continuation, batches, recursive teams, arbitrary cross-branch access, model changes during follow-up, goal/plan redesign, generalized migration of arbitrary interactive sessions, unrelated provider error handling.

## Non-goals / Constraints
- Preserve all existing uncommitted phase-1 changes. Do not stage, commit, push, install dependencies or system packages, or restart services.
- Parent owns plans and deployment. Implementers modify repository source and run tests only; they do not edit deployed ~/.pi files or parent plan metadata.
- No changes to independent security policy, child privileges, actual leases, goal acceptance rules, or secrets handling.
- No hand-built replacement for Pi session history/context algorithms; use its supported fork primitive. A validated immutable private snapshot may protect the source/fork boundary.
- No additional user approval for routine implementation details within this approved milestone. Material expansion beyond the milestone must be reported.

## Scope
Primary: multi-agent startup contract, index/tool adapters, runner, jobs/types, parent ownership guard, goal adapter integration, result/usage extraction and relevant tests. Add a small continuation module if it makes validation and history-boundary handling clearer.
Supporting: multi-agent README, directly affected agent/skill guidance and fixed tool-name exclusion/resource tests. Preserve phase-1 behavior and model routing preferences.
Parent plan: this file. The prior phase-1 plan remains historical and links here.
Deployment targets: ~/.pi/agent/extensions/multi-agent and only those ~/.pi/agent/agents or ~/.pi/agent/skills files actually changed for this phase.

## Approach
1. Use feasibility evidence and installed Pi docs to confirm exact fork flags: `--fork <source>` plus `--session-id <newId>`; do not combine --fork with --session/continue/resume.
2. Capture a temporary phase-2 baseline of intended source files before modifications so reviews isolate phase-2 changes from uncommitted phase-1 work. Record the baseline path and per-file coverage; do not discard existing changes.
3. Add the narrow fixed tool contracts (proposed names subagent_followup and subagent_followup_bound), source/job/branch/session preflight, optional provenance metadata, and a trusted read-only source snapshot. Keep fresh startup APIs stable.
4. Fork the source context into a new one-shot child under the existing supervisor, using new job identity. Revalidate original source invariants and parent branch at the last safe dispatch boundary; failure must not silently start an empty context.
5. Isolate inherited entries from the new run's result and usage accounting. Clearly state that prior tasks/bindings are historical and the new assignment/current binding is authoritative.
6. Add public-interface and real Pi offline context tests; update guidance/docs and run focused then full checks.
7. Two independent reviews (requirements and maintainability) compare against the phase-2 baseline. Parent adjudicates once; default one bounded remediation round.
8. Parent applies the scoped source targets with chezmoi conflict checking, compares deployed files, and runs deployed-path checks. Live follow-up smoke test is performed only when the new tool is callable after reload; it does not substitute for deterministic tests.

## Verification Commands
Nushell examples from the repository root; equivalent Bash env prefixes are permitted in tools.

```nu
node --check dot_pi/agent/extensions/multi-agent/startup-contract.mjs
node --check dot_pi/agent/extensions/multi-agent/parent-guard.mjs
with-env { TMPDIR: "/tmp", PI_OFFLINE: "1" } { node --test --test-concurrency=1 dot_pi/agent/extensions/multi-agent/test/startup-contract.test.mjs dot_pi/agent/extensions/multi-agent/test/runtime.test.mjs dot_pi/agent/extensions/multi-agent/test/integration.test.mjs dot_pi/agent/extensions/multi-agent/test/goal-integration.test.mjs dot_pi/agent/extensions/multi-agent/test/parent-guard.test.mjs }
with-env { TMPDIR: "/tmp", PI_OFFLINE: "1" } { node --test --test-concurrency=1 dot_pi/agent/extensions/multi-agent/test/*.test.mjs dot_pi/agent/extensions/security/test/*.test.mjs }
git diff --check
```

Add new continuation tests to the focused command. Use existing fake-provider/Pi-loader patterns, fixed clocks and isolated temporary source/session stores. Do not make live network calls or use sleeps in tests. Demonstrate new behavioral cases failing before implementation where practicable. Test actual context reconstruction rather than only argv strings. Run existing configured lint/type checks if present; add no toolchain.

## Review Modes / Maximum Remediation Rounds
- Requirements: P2-1 through P2-8; session/goal immutability and authority; new-run output/usage; branch/path/source eligibility; deployment scope.
- Maintainability: phase-2 diff and direct integration only, meaningful tests, compatibility, no duplicate state machine.
- Maximum remediation rounds: one. A second only for a new severe issue introduced by remediation, with parent explanation. Minor/Nit items do not block.

## Exit Criteria
All eight criteria have reviewed evidence and required checks passed; no active or unadjudicated related jobs; scoped deployed files match source. Parent memory reload limitations and any deferred live smoke test are stated accurately. Do not stop after source-only delivery.

## Risks / Alternatives Considered
- CLI --session resumes in place and violates old-session immutability; use --fork.
- Persistent RPC is useful later for running-message delivery but unnecessary for completed-scout follow-up.
- A fork contains historical answers and usage. New execution accounting must start after the inherited boundary, including on failures.
- Reusing inherited goal instructions as new authority would invalidate provenance; require explicit current binding and distinguish historical context.
- A copied session is not a restored Python kernel, subprocess, filesystem snapshot or external tool state.
- Current installed Pi 1.4.0 supports --fork with an explicit new session ID. Unsupported session versions or unavailable exact models must fail clearly.
- User-reported interruption during feasibility had parent log errors 'malformed server-sent event JSON' and nilcloud HTTP 502. Feasibility job completed; no phase-2 source changes had occurred at that point. Provider repair is outside this milestone.

## Progress
- Approval: user said 'start' for the completed-scout follow-up milestone; subsequent crash report was investigated without replacing the objective.
- Feasibility: 6124ac82-d0d2-4f1d-9a12-89dd62c2810b completed; official CLI/session/RPC/SDK implementation inspected read-only. Verdict feasible with source/ownership/result-boundary constraints.
- Parent validation: installed docs/cli.md confirms --fork <path|id> accepts --session-id for a new ID and forbids --session/continue/resume combinations.
- Baseline: phase-1 working-tree changes are present and must be preserved; deployed phase-1 defaults are 300-second wait and 600-second inactivity.
- Goal: multi-agent-phase2-scout-followup-20261024, revision 1, P2-1 through P2-8.
- Implementation dispatched: 9f7b235a-f3d1-4c22-a5c7-2a817d934462 (nilcloud/gpt-6-astra), with complete approved plan and verification criteria.
- Implementation checkpoint: Pi fork preserves entry IDs, allowing a verified inherited-history boundary for new result/usage extraction. The implementer is preparing final-dispatch branch/source/model/binding rechecks. Temporary phase-2 review baseline is under .phase2-review/baseline; it is an internal review artifact, not a deployment target.
- Implementation checkpoint: installed Pi CLI fork with an offline fake provider now captures the old task, old answer, and new follow-up in the request, while emitting only new response/usage. Source job/live/activity/session bytes remain unchanged. A regression reproduced and fixed inherited OLD ANSWER being returned after early failure; final suite and independent reviews are still pending.
- Implementation completed: 9f7b235a-f3d1-4c22-a5c7-2a817d934462. Source milestone adds subagent_followup and subagent_followup_bound; final full suite 198/198 passed, focused suite 86/86, contract recheck 3/3, all 12 changed MJS syntax checks and git diff --check passed.
- Review artifacts: .phase2-review/{phase2.patch,files-changed.json,evidence.md,baseline-manifest.sha256,final-manifest.sha256}; baseline covers 61 pre-edit files. Phase-2 changes comprise 24 files, including four new files; artifacts are not deployment targets and must be relocated before final delivery.
- Reviews dispatched: requirements 68377378-0b9 (nilcloud/gpt-6-astra) and maintainability c5ffafa5-4be (deepseek/deepseek-flash), bound to revision 1. Parent independently inspected the final full-suite log and handoff evidence.
- Reviews completed: requirements 68377378-0b98-47b7-8703-704b9ec1fd46 and maintainability c5ffafa5-4bea-4491-9132-650e156ed2b7.
- Accepted findings: P2R-001 (Major; reject non-regular/FIFO source files without synchronous blocking), P2M-001 (Major; support canonical repository subdirectory cwd while rejecting escaped/widened source roots), P2M-002 (Minor; exercise real fork output through public result/metrics readers), P2M-003 (Minor; explicit follow-up mode flag and fresh-vs-historical goal reminder coverage), P2M-004 (Minor; lifecycle tool guidance must mention both follow-up tools).
- Adjudication detail: simple sourceRoot containment alone is insufficient because it would accept a forged broader root such as /. Preserve root authorization by validating recorded sourceRoot against the actual source-workspace root (or an equivalent trusted invariant), while permitting legitimate descendant cwd. The frozen cwd remains unchanged.
- Remediation budget: one bounded round for these accepted IDs. Add the bound real-context assertion to the existing offline fixture where practical; do not expand messaging or metrics schema just for tests.
- Remediation dispatched: 0704192f-a09d-4ece-a8a2-8d550a43ea8e (nilcloud/gpt-6-astra), accepted P2R-001 and P2M-001 through P2M-004 only, revision 1.
- Remediation completed: 0704192f-a09d-4ece-a8a2-8d550a43ea8e. All accepted P2R-001 and P2M-001 through P2M-004 findings are resolved. Targeted cases: 4/4; focused suite: 88/88; full source suite: 200/200, no failures/skips. The pre-fix FIFO case timed out in its isolated bounded subprocess and now rejects promptly.
- Parent verification: inspected final nonblocking/descriptor-safe source read and trusted workspace-root validation. sha256sum -c verified all 24 final source files; git diff --check passed. This safe read-only checksum check replaces the optional dynamic comparison script rejected by automatic review in the child.
- Deployment: preflight compared all 24 destinations against the captured baseline/current desired bytes and found no independent changes to overwrite. Applied exactly the 24 manifest targets via chezmoi --no-tty --error-on-conflict apply, including four new files, four role definitions and the delegated-delivery skill. All deployed bytes match source.
- Deployed verification: TMPDIR=/tmp PI_OFFLINE=1 node --test --test-concurrency=1 /var/home/abel/.pi/agent/extensions/multi-agent/test/*.test.mjs /var/home/abel/.pi/agent/extensions/security/test/*.test.mjs passed 200/200 with no failures/skips. This includes actual installed Pi fork, ordinary/bound fake-provider request capture, public result/metrics readers, FIFO/subdirectory rejection, goal/lease/security tests and phase-1 compatibility.
- Artifact relocation: .phase2-review was moved intact to /tmp/pi-phase2-review.opxfYF/artifacts after all writers/reviewers finished, preventing accidental chezmoi deployment. Review patch, baseline, manifests and execution logs remain there; historical relative artifact references above describe their original location.
- Reload status: the user reloaded Pi after deployment; subagent_followup is now exposed and was successfully called in this parent session. Offline deployed tool loading/context checks and the subsequent live-provider smoke test have passed.
- Evidence accepted at revision 1: phase2-initial-implementation, phase2-requirements-review, phase2-maintainability-review, phase2-final-remediation-deployment. All four related jobs have explicit accepted dispositions; no accepted findings remain unresolved.
- Final audit: goal multi-agent-phase2-scout-followup-20261024 completed at revision 1, all eight requirements satisfied, no active or unadjudicated related jobs.
- Live validation after user reload: ordinary scout eec3e741-6fb2-48da-b903-32d0e9fd76b7 received a random marker in its initial task and answered only READY. Follow-up ce8226ac-13c3-4786-a43b-eec5cbd65b9b received no marker in its new assignment, used no tools, and returned the exact original marker from inherited context. Both completed successfully with deepseek/deepseek-flash; the follow-up recorded one new assistant turn. SHA-256 checks confirm the original job.json, live.json, activity.jsonl and session JSONL are byte-identical before and after continuation.
- Follow-up: running-message/interrupt and other-role continuation remain deferred. The live smoke test covered ordinary follow-up; bound follow-up is covered by the deployed offline registered-tool and fake-provider checks.
