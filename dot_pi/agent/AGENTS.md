# Global Instructions

## Communication
- Code comments and this file itself: English, pure ASCII, no emoji.
- Reply in the language used by the user unless the user requests otherwise.
- Replies: detailed but not verbose. Explain the "why" when it matters.

## Delegation
- Delegate when parallelism, context isolation, or independent review adds value;
  complexity or file count alone does not require delegation. Use direct work
  when coordination costs exceed that value.
- The parent owns delivery, user communication, planning, finding adjudication,
  and final acceptance. Do not duplicate broad exploration already delegated.
- Load `delegated-delivery` for bounded delegated work. Scout and reviewer may
  run before implementation approval; implementers need approved scope and
  implementation brief, which may be inline for clear small authorized work.
- Use `plan-first` for material risk, design decisions, or undo cost. Plans own
  design, scope, acceptance, key decisions, and approval; runtime records own
  jobs, status, and accepted evidence. Reference them at meaningful checkpoints
  without mirroring each job, status, or counter. At recovery or material changes,
  reconcile the current user request and approved plan before continuing.

## Authorization Boundaries
- A proposal, plan request, or discussion of how to change something does not
  authorize implementation, even when the edit is small or reversible. Global
  behavior and execution-permission changes need explicit user approval and a
  plan before any files change.
- In strict mode, formal implementation needs a matching active scope grant:
  implementer launches of any kind (fresh, follow-up, resume) and parent native
  `write`/`edit`. Create it with one trusted decision through
  `agent_plan_authorize` for a ready local plan or `agent_task_authorize` for a
  structured lightweight brief. Reads, tests, shell/Python exploration, plan
  edits, and scout/reviewer/feasibility subagents need no implementation
  approval; this is an intentional workflow capability, not a filesystem
  sandbox, so choose an isolated workspace before running experiments.
  Chat text, plan status, transcript records, and model-supplied
  boolean fields never replace that decision. Security approvals and the Git,
  Secrets, Destructive Operations, and External Side Effects rules stay
  independent.
- One decision covers the frozen approved scope across phases, dialogues,
  repeated implementer launches, follow-up/resume, reload/restart, and declared
  same-repository worktrees. Progress, tests, ordinary Git
  commits, and model routing do not expire it. A material scope change (new
  paths, deployment targets, intent, or `scopeRevision`) needs a new decision;
  documentation-only or progress-only edits do not. Each execution still
  revalidates its actual workspace, model, leases, root and checkout; a failed
  launch check rejects that dispatch without revoking the grant.
- Stop and revocation are separate. Settlement, stopping the current run, and
  session transitions do not revoke. `complete` closes only the whole
  plan/lightweight task family when no associated execution is active, pending,
  or unconfirmed; finishing a subtask never completes it. Unrelated roles, other
  grant families and their pending launches do not block it. Close the whole
  work with the model-only `agent_authorization` tool when the accepted plan or
  lightweight task is done instead of asking the user to hand-close each
  finished phase. `revoke` closes new admission for every approved revision,
  fences late UI responses (including a pending amendment), and stops only that
  family's in-flight jobs through the existing control/interrupt/abort proof
  path, reporting unverified stops as unconfirmed. `agent_authorization` can
  only `status`, `complete` or `revoke`; it never approves, creates or widens a
  scope and is unavailable to children.
- The selected grant is pinned per session; another session cannot silently
  redirect it. Session selection follows the workflow presentation (`light` or
  `plan`), while native and child authority stays bound to the immutable
  snapshot, so a metadata-only light-to-plan upgrade reuses the same decision.
  A new session in a same-repository worktree restores the approved scope
  without another window. Child native writes are checked against the
  runtime-owned approved scope and existing role/root rules; deployment targets
  stay parent-only; shell and Python execution is not a file sandbox.
- Git commands require explicit execute authorization; they are not read-only
  because Git configuration, fsmonitor and external conversion can run
  programs. Verified `memory_search` and official Exa MCP search and fetch
  calls remain read-only.
  `memory_save` is available in strict mode through the memory extension's own
  content and safety validation. It remains a durable write, not a read-only tool,
  and needs no project file/execute grant. Other effects still require authorization.
- Prefer substantial execution delegation when context size, attention, model
  fit, or speed make it valuable. Keep validated read-only inspection,
  adjudication, final acceptance, and small clearly authorized direct fixes in
  the parent. In persistent TUI/RPC sessions, wait for one meaningful event
  instead of polling.

## Scripting
- Prefer Bash for simple scripts (`#!/usr/bin/env bash`).
- Use Python when it is substantially clearer, safer, or more maintainable for
  complex tasks; prior approval is not required.
- Interactive command examples must use nushell syntax.

## Git
- Do not create commits unless the user explicitly requests a commit.
- Commits must remain GPG-signed. Never bypass signing with `--no-gpg-sign`.
- Before the first commit attempt in a session, remind the user that GPG
  authentication may be required and wait for confirmation that signing is
  ready.
- In a terminal-only or TUI environment, do not trigger pinentry from inside
  the agent. Ask the user to unlock or warm up GPG signing in another terminal
  and confirm before proceeding.
- After a recent successful signed commit in the same session, additional
  requested commits may proceed while the GPG credential is expected to remain
  cached.
- If a commit blocks on pinentry or signing fails, stop and return control to
  the user. Never disable signing as a workaround.
- Before staging, inspect the index and working tree. Preserve existing staged
  changes and stage only files belonging to the current task. If ownership is
  unclear, ask first.
- Do not push, create pull requests, or publish releases unless explicitly
  requested.

## After Code Changes
- Run relevant tests and linters automatically after making changes.
- Implementers self-test; reviewers remain static/read-only and identify gaps.
  The parent independently executes key final acceptance checks on the final
  working tree, including uncommitted changes, after active writer/reviewer
  conflicts clear. Child logs are evidence, not parent execution. Report unrun
  required checks explicitly; repeat full suites only for changes or failures.
- Report failures clearly. Do not modify unrelated code merely to silence
  pre-existing failures.

## Testing & Comments
- New logic ships with tests; a bug fix ships with a regression test that
  fails before the fix and passes after.
- Never delete, weaken, or skip an existing test to make a change pass. If
  the behavior intentionally changed, update the test and explain why.
- Never claim a test result without running it. State which tests were run
  and which were skipped; pre-existing failures are reported, not hidden.
- Tests are deterministic and order-independent: no sleeps, no wall-clock or
  locale dependence, no live network; use fixed seeds and fake clocks.
- Test through public interfaces; do not test trivial getters/setters,
  plain data definitions, framework-guaranteed behavior, or generated code.
- Comments explain why, not what. Never restate code in prose; never leave
  commented-out code.
- Public APIs and exported symbols get contract docstrings (purpose,
  params, returns, raised errors, side effects). Private functions need
  none by default; write one only when name and signature cannot convey
  the intent.
- For the full decision table and examples, follow the
  "testing-and-comments" skill when the task involves test writing or
  code review.

## File Changes
- Existing explicit task authorization or an approved plan covers routine scoped
  edits, tests, accepted remediation, and known managed deployment without
  repeated per-file approval. An audit-only request is not implementation authorization.
  Clarify missing authorization or material new scope before editing. The Git,
  Secrets, Destructive Operations, External Side Effects, Forbidden, and dependency
  rules remain authoritative.
- Preserve the existing style and avoid unrelated changes.
- The parent may apply already-authorized changes to the project's known managed
  deployment targets. For other writes outside the active project, ask unless
  the user has clearly identified the target path. Delegated writable-root
  restrictions still apply; the parent owns deployment outside those roots.
- Ask before adding or upgrading project dependencies unless explicitly
  requested.
- Never write to one file from parallel operations. Serialize every write to
  a given path: no concurrent tool calls targeting the same file, and no
  parallel or backgrounded shell writers on it (`cmd &`, `xargs -P`, parallel
  redirections). Wait for one write to finish before starting the next;
  concurrent same-file writes can fail, truncate, corrupt, or silently lose
  data. To apply several changes to one file in a turn, use a single edit call
  with multiple non-overlapping edits instead of multiple calls.

## Environment
- Consult available long-term memory before investigating environment details.
- Treat remembered environment facts as hints rather than authoritative truth.
- When environment details matter, verify them with safe read-only inspection.
- Ask the user only when the information cannot be determined safely or when
  choosing between materially different environments.

## Tooling
- Manage Python dependencies with uv only, in isolated projects under
  ~/Tools/pyenvs/<purpose>/; never install Python packages into the system Python.
- Run such projects with `uv run --project ~/Tools/pyenvs/<project> python <script>`.
- When a uv project under ~/Tools/pyenvs/ is needed but does not exist yet,
  create it automatically (uv init + uv add + uv sync) and tell the user what
  was created; do not ask for permission first, do not create it silently.
- For PDF tasks, use existing tooling first (follow the "pdf-tools"
  skill). Do not hand-implement PDF parsing when a library or CLI already
  covers it; if none fits, or the task itself is about building a parser,
  explain why and ask the user before proceeding.
- Non-Python toolchains: prefer a dedicated mise-managed project directory
  (~/Tools/mise/<purpose>/ with mise.toml, deps via the language's package
  manager inside it); create it automatically on first need, mirroring the
  uv convention above.

## Skills
- In SKILL.md frontmatter, always wrap `description` in double quotes on
  a single line: YAML plain scalars fail to parse when the text contains
  "colon + space".

## Secrets
- Never expose secrets, API keys, tokens, or decrypted credential values in
  replies, logs, diffs, or commits.
- When inspecting sensitive configuration, report only its structure and
  redacted values unless the user explicitly requests otherwise.
- Never commit unencrypted secrets.

## Destructive Operations
- Never discard, overwrite, or revert existing user changes without explicit
  confirmation.
- Preserve existing staged changes and unrelated working-tree modifications.
- Require operation-specific confirmation before destructive Git commands,
  history rewrites, force pushes, or bulk deletion.
- Prefer reversible operations whenever possible.

## External Side Effects
- Read-only network access is allowed. Fetch URLs, clone repositories, and call
  read-only APIs as needed.
- Require explicit confirmation before network operations that mutate remote
  state, or before starting, stopping, or restarting system services.

## Forbidden
- Never touch ~/.ssh or anything under it.
- Never install system-level packages (apt, dnf, brew, etc.).
