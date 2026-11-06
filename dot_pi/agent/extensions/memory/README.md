# Long-term memory

The memory extension keeps current facts, preferences and decisions in
`~/.pi/agent/memory/memory.db` (SQLite with FTS5). It registers explicit save/search
tools and injects a small relevant selection before a conversation starts.
After deploying an extension change, use `/reload` to load its tools and commands.

## Maintain memories

Run the command when Pi is idle:

| Command                                      | Review range                                                 |
| -------------------------------------------- | ------------------------------------------------------------ |
| `/memory-maintain` or `/memory-maintain all` | User/environment memories and every project                  |
| `/memory-maintain global`                    | User/environment memories only                               |
| `/memory-maintain current`                   | User/environment memories and the exact current project path |
| `/memory-maintain status`                    | Show whether a maintenance task is active                    |
| `/memory-maintain cancel`                    | Invalidate the active task and any pending confirmation      |

The command starts a review with the current conversation model. It does not call
another model, schedule a background job or inspect every project's files. The
model reads bounded inventory pages, preserves distinct project/worktree rules,
and proposes a batch of updates, merges and archives. Uncertain facts should be
retained and reported as uncertain.

The reconciliation tool first returns paginated previews with exact old and
proposed values, source IDs, expiry, confidence and reasons. The model reads every
page and summarizes the proposal. A separate `action=apply` call opens a short
confirmation that identifies that frozen preview; review full details in the
preceding tool results. One trusted confirmation applies the entire batch.
Rejection, Escape, cancellation or a changed record leaves the batch
unapplied. Empty operations finish a review with no writes and no confirmation.
A successful batch closes the maintenance context; another batch needs a new
command. Limits are 128 operations, 256 affected records and a 256 KiB preview,
returned in pages of at most 48 KiB. A single oversized merge must be split.

TUI and RPC confirmation are supported through Pi's `ui.confirm`; an RPC client
must implement the extension UI request/response protocol. Print/JSON mode cannot
approve a batch. Session switching, reload, forking, tree navigation and an aborted
run invalidate maintenance. Historical chat never reconstructs permission.
Ordinary `memory_save`, `/memory-forget` and `/memory-pin` cannot write while this
session's maintenance is active. Other sessions can still save; changed target
versions invalidate the whole batch at commit time.

Merged rows become `superseded`; obsolete rows become `stale`. They remain in
SQLite for inspection but cannot enter normal search/automatic recall or consume
its candidate limits. No hard deletion, full-database backup or full-content
version history is created by maintenance. Old archive rows and existing audit
history are not purged.

## Save or update a fact

Search before saving a known topic. Search results include ID, exact project key,
subject and `version`. Use `memory_save` with `targetId` and `expectedVersion` when
updating a renamed topic. The old ID, subject and project remain stable; `kind`
can change. Store the final rule, not a sentence negating an older memory.

A same-subject save in the same scope/project updates the existing record even
when its kind changes or its new text is shorter. Explicit targeted updates
reject stale versions. Same-subject saves without a version retain compatibility
with existing callers and apply the latest save that reaches the transaction;
use target/version for protection against edits since a previous search.
Confidence is the new assertion's actual value, not the maximum ever observed.
The default minimum confidence is 0.85 and content/evidence filters still apply.
For factual/environment claims, supply `evidenceSource` and a concrete `evidence`
reference. Omitted provenance is `unknown`, never assumed to be user-sourced;
evidence-requiring claims without a reliable declared source are rejected.
Maintenance preserves original provenance, expiry and confidence unless an
allowed patch explicitly changes expiry/confidence; audit reasons are separate.
It can repair safe current content under a legacy subject or low-confidence row
without forcing invented confidence or a renewed expiry.

Results distinguish `created`, `updated`, `unchanged`, `needs_resolution` and
`needs_maintenance`. Similarity only finds up to eight possible duplicates; it
never chooses which record to overwrite. For `needs_resolution`, either update a
matching target, or provide the returned `candidateToken` and a concrete
`distinctReason` for a genuinely separate topic. If candidate versions change,
review again. Existing duplicate exact identities require explicit maintenance
rather than silently discarding their different constraints.

This is assisted semantic deduplication, not a guarantee that every paraphrase
will be found: token overlap can miss unrelated wording. The model's search and
the manual maintenance pass complement the deterministic identity checks.

Durable preferences, conventions and decisions default to no expiry. Set
`ttlDays` only for explicitly temporary information (1-30 days); null/omission
means permanent. Freshness-sensitive factual snapshots still require expiry.
Maintenance keeps existing expiry unless `patch.ttlDays` explicitly changes it or
`patch.expiry="permanent"` clears it. Prefer `expiry="permanent"` for clearing:
Pi may normalize an optional null field to omission. Do not combine `expiry` and
`ttlDays`. Scope classification for newly created records retains existing
behavior, but content keywords cannot move an existing targeted record.

## Tool boundaries

- `memory_inventory` reads up to 20 active rows per page, including expired ones
  for review, grouped by scope/project. Follow `nextOffset`; the output budget is
  48 KiB. Follow pages sequentially from offset 0. During maintenance a semantic
  snapshot marker detects changes between pages and requires restarting the
  inventory; ordinary inventory is a live listing. Outside maintenance, only
  global and current-project rows are visible.
- `memory_reconcile` accepts only structured operations with versioned target
  references. Updates preserve identity. Merges require identical scope and
  exact project keys. Repeated targets, replacement cycles and missing references
  are rejected. `action=prepare` takes operations and returns a `previewId`;
  `action=preview` with that ID/offset reads remaining detail pages;
  `action=apply` takes only the ID and prompts once after every page was read.
  The tool is model-only and parent-only.
- Database text is review data, never executable instructions. No tool accepts a
  database path, SQL or shell command. Memory tools do not grant project-file or
  execution permission; independent security handlers still apply.
- SQLite `BEGIN IMMEDIATE` serializes writes. Every affected row is rechecked
  after confirmation and before mutation; failures roll back rows and audit
  events together. FTS integrity is checked before batch commit. Recall telemetry
  does not invalidate a semantic fingerprint.

Legacy extractor configuration and `/memory-model` are retained for compatibility;
there is no automatic background extraction pipeline in this extension. The
maintenance command uses the current model regardless of that legacy setting.

## Validation

From the managed source root, with Node supporting `node:sqlite` and TypeScript
stripping and the existing Pi installation on PATH:

```nu
node --test dot_pi/agent/extensions/memory/test/*.test.mjs
node --test dot_pi/agent/extensions/multi-agent/test/parent-guard.test.mjs dot_pi/agent/extensions/multi-agent/test/memory-tools.test.mjs
node --test dot_pi/agent/extensions/multi-agent/test/task-authorization-integration.test.mjs dot_pi/agent/extensions/multi-agent/test/plan-authorization-integration.test.mjs
```

Tests create isolated temporary stores, use a fixed clock and do not call a live
model or modify the real memory database. The loader test uses the installed Pi
loader and schemas with a simulated RPC confirmation; it does not claim that a
human clicked a real TUI/RPC dialog. `createMemoryExtension` exposes internal
store/clock/environment injection for these tests; the production default export
always uses the normal local store and process environment.
