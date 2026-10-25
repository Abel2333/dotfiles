# Phase 4: messages to running read-only scouts

## Status
- State: Completed
- Last updated: 2026-10-24
- Approval: The user explicitly requested starting running-scout message delivery after discussing the deferred capabilities.

## Goal and Risk
High risk: add a bounded communication channel with truthful receipts and safe completion races, while preserving the existing supervisor, process ownership, permissions and goal provenance. The read-only feasibility assessment found a supported Pi RPC path. This milestone excludes interrupt/resume and writable-role messaging.

## Acceptance Criteria
- P4-1: Add one closed fixed tool, subagent_send({jobId, messageId, message}), with no role/model/path/workspace/binding overrides. Only current-branch-owned, verified live, message-capable scout/research jobs accept new messages. Reject other roles, old JSON jobs, terminal/closing jobs, missing/foreign/unverified sources and changed parent branch. Ordinary jobs do not consult goal state; bound jobs require the current active goal ID/revision/requirements to match their frozen binding. Sending never creates launch ownership or accepts goal evidence.
- P4-2: Maintain a bounded private per-job mailbox/receipt ledger independent of compacted activity logs. Use a shared cross-process admission boundary for message acceptance and closing. Same messageId and body return the original receipt without redelivery; conflicting body rejects. Preserve ordered dispatch and stable correlation. Close admission before draining accepted work and normal shutdown. Crash/orphan paths close admission and resolve pending receipts as failed/unknown with last-confirmed progress; never automatically replay an uncertain send or reopen a terminal job.
- P4-3: New scout/research executions use official Pi RPC, retaining exact job/session identity, configured model/thinking selection, source workspace, role tools and guard. Other roles and existing JSON jobs retain existing behavior. A narrow supervisor-owned adapter handles JSONL stdin/stdout, backpressure, UTF-8 chunking, command IDs, initial state validation, one-at-a-time steering, UI cancellation and process cleanup. Completed scout follow-ups continue official --fork with fresh identity and immutable source history.
- P4-4: Receipts distinguish accepted (durable mailbox admission), RPC ACK disposition (queued/started/handled), delivered (exactly correlated user message_start) and processed (a successful subsequent assistant turn_end after delivery). Errors/aborts/handler consumption/lost evidence never count as processed. processed means one observed runtime processing turn, not model obedience or proof of unchanged provider context. Correlation must match a generated envelope and full expected content, not a substring inside user-controlled text. Retain last-confirmed progress when final outcome is failed/unknown.
- P4-5: Existing status/result expose bounded message IDs and receipts without dumping bodies by default. wait/wait_many can observe new receipt progress without repeatedly waking for an already-observed baseline; preserve terminal/approval/inactivity behavior and 300/600 defaults. Only messages admitted before the closing fence may be drained; idle arrival before that fence can start a further run inside the still-active job. agent_end alone does not finalize an RPC job. Use agent_settled plus state/queue/preflight evidence before EOF and read stdout until close.
- P4-6: Deterministic tests exercise registered send authorization and actual installed Pi RPC with an offline fake provider and explicit gated tool/event handshakes. Prove accepted/ACK precede delivered/processed when a tool is paused; next provider context contains the correction; cover both admission/closing orders, delayed preflight, errors/abort/handled or transformed input, duplicate/conflicting IDs, ordering, crash ambiguity, orphan cleanup, Unicode/backpressure/UI cancellation and legacy/follow-up regressions. No live network or sleep-based ordering proofs. Full offline multi-agent/security checks pass.
- P4-7: Document supported/unsupported states, receipt definitions and limits; update child exclusions and directly affected model/role/skill contracts. Two independent static reviews have no unresolved accepted Major/Critical findings. Parent runs final acceptance on the final working tree, applies only scoped managed targets and verifies deployed bytes and checks. Do not claim current-session availability or real-provider smoke until reload and actual observation.

## Scope and Priorities
Must: the seven criteria, source compatibility and bounded protocol behavior.
Primary scope: multi-agent runner, supervisor, jobs/types, index, observation/presentation and small focused RPC/mailbox modules; relevant tests, child orchestration exclusions, README, four agent role files and delegated-delivery guidance as needed.
Preserve: phases 1-3 uncommitted changes; child/security permissions, writer leases, frozen goals and explicit acceptance; completed follow-up source immutability and new-only result/usage; existing model-routing preferences; 300-second wait and 600-second inactivity defaults.
Deferred: interrupt/resume tools, other-role messaging, long-lived idle workers, model/workspace/goal changes through messages, arbitrary RPC passthrough, teams/recursive delegation, new dependencies/services, automatic replays after uncertain delivery and power-loss durability guarantees.

## Design Decisions
- Public message IDs are bounded safe idempotency keys. Initial limits: 32 messages/job, 16 KiB UTF-8 body/message, and 1 MiB retained ledger. Reject capacity overflow; do not evict idempotency records during the job. Validate paths, regular files and bounded reads; avoid synchronous FIFO/device hangs.
- Authorization occurs at admission. Revalidate branch/ownership/current bound revision after asynchronous preparation and before the atomic commit. Accepted messages retain their admission provenance; a later goal revision does not retroactively rewrite or withdraw them. New messages cannot change frozen authority.
- An existing identical receipt may be observed without a new delivery; define terminal retry behavior explicitly. New IDs cannot enter a closed/terminal job. Preserve source launch provenance, parent lineage and frozen binding reference without duplicating the entire task into every receipt.
- Use prompt with streamingBehavior=steer, not an idle-check-then-steer race. Official prompt emits its authoritative response at preflight via a callback, not after full generation; queued/started/handled dispositions are intermediate evidence only. At most one unacknowledged delivery command; serialized initial state/setup controls must not prevent active-turn message delivery.
- Correlate the full expected fixed wrapper plus generated marker; protect against duplicated bodies, forged marker text and accidental leading-slash extension commands. Handler-modified/lost correlation yields unknown/failed, never a guessed receipt.
- Admission and closing share a real cross-process mutex/lease. A check of job.state followed by rename is insufficient. Reuse existing ownership/lease primitives where suitable; keep the critical section bounded and do not hold it over model execution.
- Once settled, atomically close admission, drain any messages accepted before the fence, and confirm no pending commands/messages/streaming/compaction before EOF. Continue stdout processing until child close. Retain existing abort/process-group/orphan safeguards and never signal unverified processes.
- RPC UI requests requiring an answer are explicitly cancelled, never silently approved. Notifications can be observed without granting authority. Preserve the independent security gate despite RPC having a UI adapter.
- Mailbox persistence covers observable process-crash outcomes, not an unimplemented fsync/power-loss guarantee. Sending into a blocked tool is not an interrupt; processing waits for the next valid boundary. An uncertain pipe/ACK crash window remains unknown rather than exactly-once success.

## Authorized Work and Ownership
User authorization covers this scoped implementation, tests, review fixes and known managed deployment. Preserve Git/signing/dependency/destructive/remote/secrets rules. No staging, commits, pushes, package/system installs or service changes.

Implementers write project source only and report results through retained tool output. They do not write /tmp review artifacts, parent plans or deployed ~/.pi files. The parent owns baseline/diff/hash/evidence artifacts and deployment. Existing tests manage their normal isolated temporary fixtures. Do not repeat the phase-3 artifact ownership mistake.

## Approach and Review Budget
1. Use the completed feasibility evidence and installed RPC implementation; inspect only direct seams before edits.
2. Add bounded mailbox/receipt primitives, scoped send admission and supervisor RPC handling, keeping legacy paths separate and testable.
3. Add public/real-Pi gated tests before claiming message processing. Update intentional registration/exclusion/transport assertions while retaining old-role and follow-up coverage.
4. Implementer self-tests focused suites, then the full offline suite once; rerun only after changes/failures.
5. Two parallel independent static reviews: requirements (authority, atomic admission/close, lifecycle) and maintainability (protocol/receipt truth, integration, tests/compatibility). Parent adjudicates once; one remediation round by default, with a second only for a new severe issue introduced by remediation.
6. Parent independently runs key final checks after all writers/reviewers finish, verifies scoped source/deployed consistency, applies managed files and runs deployed loader/RPC tests. Plan records decisions and evidence references, while runtime owns the job ledger.

## Verification
Use existing Node/Pi tooling, no dependencies. New tests use fake providers and explicit event/pipe/file-gate handshakes with bounded failure timeouts; no sleeps as ordering evidence. Exercise the real RPC transport, not only argv or a mocked supervisor.

```nu
with-env { TMPDIR: "/tmp", PI_OFFLINE: "1" } { node --test --test-concurrency=1 dot_pi/agent/extensions/multi-agent/test/*.test.mjs dot_pi/agent/extensions/security/test/*.test.mjs }
git diff --check
```

The implementer also runs focused mailbox/RPC/send/supervisor/runtime/follow-up/goal/guard tests and syntax checks for changed MJS. Parent final acceptance runs the full offline command on the reviewed final working tree, then deployed-path focused RPC/send/follow-up/resource/runtime checks after exact-byte application. TypeScript is exercised by existing Pi loading; use existing configured lint/type checks only.

Source baseline: /tmp/pi-phase4-review-66pl8yzy/baseline and baseline.json, 57 pre-phase4 files (multi-agent excluding plans, four roles, delegated-delivery). Parent creates the phase4-only patch, hashes, file map and evidence there. New source files are recorded as absent in the baseline. Preserve the baseline and earlier work.

## Risks and Exit Criteria
The principal risks are message acceptance racing completion, confusing ACK with processing, missing RPC events or ID correlation, UI-induced hangs and inherited result/usage regressions. Receipts must be conservative when evidence is incomplete; tests cannot prove semantic obedience by a model.

Exit after all seven criteria have reviewed evidence, required final checks pass, no accepted blocker remains, and managed deployment is verified. Report manual reload/live-smoke status accurately. A running-scout live smoke after reload should verify correction receipt/result, normal auto-exit and completed follow-up using actual model/guard/resource loading; it supplements deterministic tests.

## Progress
- User approved this running-scout milestone. Feasibility completed with a supported RPC direction and no blocking open question; other deferred capabilities remain out of scope.
- Parent spot-check confirmed prompt preflight ACK is emitted by callback before generation completes, and verified the current supervisor owns child spawning/cleanup.
- Baseline captured before edits. Goal reference: multi-agent-phase4-scout-messages-20261024 revision 1 (P4-1 through P4-7); delegated execution state/evidence lives in runtime records.
- Source implementation is complete: 31 changed files, including eight new modules/tests. Implementer self-checks report focused 163/163 and full offline 222/222, no skips, plus changed-MJS syntax and diff checks.
- Parent-generated phase4-only patch, file mapping and hashes are in /tmp/pi-phase4-review-66pl8yzy; all 57 baseline hashes were verified. External artifacts remain parent-owned.
- Two bounded static reviews are in progress. Review focus includes atomic close/admission, lease-release handling, RPC readiness/PID proof, receipt event ordering and privacy, and the startup-UI timeout observed during fixture development. Runtime records hold the job ledger.
- Two static reviews completed. Requirements review found no blocking authority/lifecycle defect and confirmed startup RPC readiness has a 30-second protocol deadline plus owned-child cleanup. A dedicated startup-dialog cleanup fixture remains a nonblocking coverage limitation.
- Accepted remediation: P4M-001 (Major: damaged auxiliary ledger must not break status/result/list; send stays fail-closed), P4M-002 (Minor: compact receipt display with complete bounded detail access), P4M-003 (Minor: avoid idle full-ledger allocation/lease churn without weakening atomic mutations), P4M-004 (Minor: distinct IDs/same bodies and retry/compaction behavior coverage/documentation).
- Parent accepted P4P-001 (Minor protocol-state hardening): if a stable settled, non-streaming, non-compacting state has residual queued work and no pending preflight, the current return-only branch has no progress action. Fail explicitly and close receipts conservatively instead of polling forever; do not resume/replay automatically. Installed Pi normally drains provider-error queues; this is an abnormal/abort/compatibility guard, not a claimed observed production failure.
- Remediation is one bounded round for these IDs. Preserve startup deadlines, private authority, legacy/fork behavior and no uncertain replay; no new public configuration or RPC operations.
- One bounded remediation resolved all accepted P4M-001..004 and P4P-001 findings. Remediation self-tests passed 232/232; red/green regressions and I/O observations are retained in runtime output and the parent evidence report.
- Parent independently ran the final complete offline suite after all delegates finished: 232 passed, 0 failed/skipped. Final source hashes and diff checks passed.
- Exact-target deployment completed for 33 files (9 new), with no independent destination changes overwritten. All deployed bytes match source; deployed RPC/send/follow-up/resources/runtime-focused checks passed 48/48.
- Evidence reference: /tmp/pi-phase4-review-66pl8yzy/evidence.md, phase4.patch, files-changed.json, final-manifest.sha256, parent-full.log and deployed-focused.log. Baseline and first reviewed patch remain preserved; no artifact was placed in managed source.
- Activation/limits: user restarted Pi and the new send tool is available. A real-provider running-message smoke test now passed. Dedicated startup-dialog timeout fixture remains a documented nonblocking gap; normal UI cancellation and bounded readiness failure paths have test/static evidence. Receipt semantics and no uncertain replay are documented.
- Final audit completed: multi-agent-phase4-scout-messages-20261024 revision 1 has accepted evidence for all seven criteria, no active/unadjudicated related jobs, and no unresolved accepted blocking findings.
- Live validation: RPC scout ebad86cb-25d2-459e-94b6-437b1bd6c208 (nilcloud/gpt-6-astra) received message live-correction-20261024-01 while working. The ledger recorded accepted at 08:21:02.054Z, delivered at 08:21:04.806Z and processed at 08:21:09.388Z on 2026-10-24, with RPC ack queued. Its final answer used the replacement label and required final line supplied only by the supplemental message; the job completed normally and closed admission.
- Live compatibility: identical retry after close returned the same processed receipt. Completed follow-up d18c23ee-43ca-40c5-ac7c-3dc0dcb87f73 retrieved the replacement label from inherited history without tools or a repeated label in its assignment. SHA-256 checks show the original job, live, activity, mailbox and session files remained byte-identical through both operations.
- Follow-up: this live sample verifies ordinary running-message delivery and completed continuation with a real provider; bound authorization and negative/race cases remain covered by offline tests. No further reload is needed for this milestone. Interrupt/resume and other-role messaging remain deferred.
