import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { createTaskAuthorization } from "../task-authorization.mjs";
import {
  confirmTaskAuthorization,
  formatTaskAuthorizationRequest,
} from "../task-authorization.mjs";
import { evaluateParentToolCall } from "../parent-guard.mjs";

async function workspace(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-task-auth-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, "src"));
  return root;
}

function launch(root) {
  return { kind: "launch", task: "Implement the assigned change", root,
    model: "provider/model", role: "implementer", workspace: "project",
    context: { plan: "revision 1", goal: 3 } };
}

function parent(root, capabilities = ["write"]) {
  return { kind: "parent", task: "Implement the assigned change", root,
    paths: [{ path: "src", type: "directory" }], capabilities };
}

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

test("launch approval freezes the displayed request and consumes only an exact ticket once", async t => {
  const root = await workspace(t);
  let displayed;
  const auth = createTaskAuthorization({ confirm: async value => { displayed = value; return true; } });
  const input = launch(root);
  const ticket = await auth.request(input);
  assert(Object.isFrozen(displayed.context));
  input.context.goal = 4;
  assert.throws(() => auth.consume(ticket, input), /changed/);
  assert.throws(() => auth.consume(ticket, launch(root)), /invalid or consumed/);
  assert.throws(() => auth.consume({}, launch(root)), /invalid or consumed/);
  const next = await auth.request(launch(root));
  assert.equal(auth.consume(next, launch(root)).task, launch(root).task);
  assert.throws(() => auth.consume(next, launch(root)), /invalid or consumed/);
});

test("denial, cancellation, late UI response and revoke fail closed", async t => {
  const root = await workspace(t);
  for (const result of [false, undefined]) {
    const auth = createTaskAuthorization({ confirm: async () => result });
    await assert.rejects(auth.request(launch(root)), /denied/);
  }
  const gate = deferred();
  const auth = createTaskAuthorization({ confirm: () => gate.promise });
  const pending = auth.request(launch(root));
  auth.invalidate();
  gate.resolve(true);
  await assert.rejects(pending, /stale/);
  const approved = createTaskAuthorization({ confirm: async () => true });
  const ticket = await approved.request(launch(root));
  approved.revoke();
  assert.throws(() => approved.consume(ticket, launch(root)), /invalid/);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(approved.request(launch(root), { signal: controller.signal }), /cancelled/);
});

test("parent effects require explicit capabilities, canonical scope and no active conflicts", async t => {
  const root = await workspace(t);
  const outside = await workspace(t);
  await fs.symlink(outside, path.join(root, "src", "escape"));
  const auth = createTaskAuthorization({ confirm: async () => true });
  const request = parent(root);
  auth.consume(await auth.request(request), request);
  const check = (toolName, input, branch = []) => evaluateParentToolCall({ toolName, input },
    { env: {}, cwd: root, branch, authorizeParent: auth.allowsParent });
  assert.equal(await check("edit", { path: "src/new.mjs" }), undefined);
  assert.equal((await check("write", { path: "src/escape/out" }))?.block, true);
  assert.equal((await check("write", { path: "other" }))?.block, true);
  // Shell and Python exploration no longer requires a per-execution parent
  // ticket; only native write/edit stay scope-gated. This guard is not an OS
  // filesystem sandbox, so the contract is explicit rather than silent.
  assert.equal(await check("bash", { command: "touch src/new" }), undefined);
  assert.equal((await check("unknown", {}))?.block, true);
  await fs.symlink(path.join(outside, "not-yet-created"), path.join(root, "src", "dangling"));
  assert.equal((await check("write", { path: "src/dangling" }))?.block, true);
  const branch = [{ type: "message", message: { role: "assistant", content: [
    { type: "toolCall", id: "pending", name: "subagent_start", arguments: { agent: "implementer", task: "work" } },
  ] } }];
  assert.match((await check("edit", { path: "src/new.mjs" }, branch)).reason, /workspace conflicts/);
  auth.revoke();
  assert.equal((await check("edit", { path: "src/new.mjs" }))?.block, true);
});

test("parent request changes while UI is pending cannot widen the approved scope", async t => {
  const root = await workspace(t);
  const gate = deferred();
  const auth = createTaskAuthorization({ confirm: () => gate.promise });
  const request = parent(root);
  const pending = auth.request(request);
  request.paths[0].path = ".";
  gate.resolve(true);
  const ticket = await pending;
  assert.throws(() => auth.consume(ticket, request), /changed/);
  assert.equal(auth.allowsParent({ toolName: "write", input: { path: "other" } }, root), false);
});

test("execute capability is explicit and does not grant file tools or unknown tools", async t => {
  const root = await workspace(t);
  const auth = createTaskAuthorization({ confirm: async () => true });
  const request = parent(root, ["execute"]);
  auth.consume(await auth.request(request), request);
  assert.equal(auth.allowsParent({ toolName: "bash", input: { command: "anything" } }, root), true);
  assert.equal(auth.allowsParent({ toolName: "write", input: { path: "src/x" } }, root), false);
  assert.equal(auth.allowsParent({ toolName: "nested", input: {} }, root), false);
});

test("a scoped directory redirected after approval cannot widen the grant", async t => {
  const root = await workspace(t);
  const outside = await workspace(t);
  const auth = createTaskAuthorization({ confirm: async () => true });
  const request = parent(root);
  auth.consume(await auth.request(request), request);
  await fs.rename(path.join(root, "src"), path.join(root, "original"));
  await fs.symlink(outside, path.join(root, "src"));
  assert.equal(auth.allowsParent({ toolName: "write", input: { path: "src/x" } }, root), false);
});

test("trusted UI shows the complete request and requires an explicit non-default approval", async t => {
  const root = await workspace(t);
  const request = launch(root);
  const calls = { editor: [], select: [], notify: [] };
  const ui = {
    hasUI: true,
    async editor(title, prefill) { calls.editor.push({ title, prefill }); return prefill; },
    async select(title, options) { calls.select.push({ title, options }); return "Approve this task"; },
    notify(message, level) { calls.notify.push({ message, level }); },
  };
  assert.equal(await confirmTaskAuthorization(ui, request, { requestId: "request-1" }), true);
  assert.equal(calls.editor.length, 1);
  const shown = calls.editor[0].prefill;
  assert(shown.includes(request.task));
  assert(shown.includes(root));
  assert(shown.includes("provider/model"));
  assert(shown.includes("implementer"));
  assert(shown.includes("project"));
  assert(shown.includes("request-1"));
  assert.match(shown, /one execution/);
  assert.match(shown, /Only the trusted selection below grants permission/);
  assert.deepEqual(calls.select[0].options, ["Cancel", "Approve this task"]);

  assert.equal(await confirmTaskAuthorization({ ...ui, hasUI: false }, request), false);
  const cancelled = { ...ui, hasUI: true, editor: async () => undefined };
  assert.equal(await confirmTaskAuthorization(cancelled, request), false);
  const edited = {
    ...ui,
    editor: async () => `${formatTaskAuthorizationRequest(request)}\nwidened`,
    select: async () => { throw new Error("edited request must not reach selection"); },
  };
  assert.equal(await confirmTaskAuthorization(edited, request), false);
  assert.equal(calls.notify.at(-1)?.level, "warning");
  assert.equal(await confirmTaskAuthorization({ ...ui, editor: async () => { throw new Error("closed"); } }, request), false);
  assert.equal(await confirmTaskAuthorization({ ...ui, select: async () => "Cancel" }, request), false);
  assert.equal(await confirmTaskAuthorization({ ...ui, select: async () => undefined }, request), false);
});

test("runtime identity is captured per request and mismatches fail at consumption and effect time", async t => {
  const root = await workspace(t);
  let identity = { branch: "branch-1", mode: "strict" };
  const auth = createTaskAuthorization({ confirm: async () => true, identity: () => identity });
  const ticket = await auth.request(launch(root));
  identity = { branch: "branch-2", mode: "strict" };
  assert.throws(() => auth.consume(ticket, launch(root)), /changed/);

  const request = parent(root);
  const parentTicket = await auth.request(request);
  auth.consume(parentTicket, request);
  assert.equal(auth.allowsParent({ toolName: "edit", input: { path: "src/x" } }, root), true);
  identity = { branch: "branch-3", mode: "strict" };
  assert.equal(auth.allowsParent({ toolName: "edit", input: { path: "src/x" } }, root), false);
  identity = { branch: "branch-2", mode: "strict" };
  assert.equal(auth.allowsParent({ toolName: "edit", input: { path: "src/x" } }, root), false);
  assert.equal(auth.status().parent, undefined);
});

test("runtime changes during approval reject before preparation and validation cannot revive a ticket", async t => {
  const root = await workspace(t);
  let revision = 1;
  const gate = deferred();
  const auth = createTaskAuthorization({ confirm: () => gate.promise, identity: () => ({ revision }) });
  const pending = auth.request(launch(root));
  revision = 2;
  gate.resolve(true);
  await assert.rejects(pending, /stale|changed/);
  assert.equal(auth.status().pending.length, 0);

  const ready = createTaskAuthorization({ confirm: async () => true, identity: () => ({ revision }) });
  const ticket = await ready.request(launch(root));
  ready.validate(ticket, launch(root));
  assert.equal(ready.status().pending.length, 1, "preparation validation does not consume");
  revision = 3;
  assert.throws(() => ready.validate(ticket, launch(root)), /changed/);
  revision = 2;
  assert.throws(() => ready.consume(ticket, launch(root)), /invalid/);
});

test("unavailable checkout identity fails closed and permanently clears parent authority", async t => {
  const root = await workspace(t);
  let broken = false;
  const auth = createTaskAuthorization({
    confirm: async () => true,
    identity: () => {
      if (broken) throw new Error("Checkout identity unavailable");
      return { checkout: "known" };
    },
  });
  const request = parent(root);
  auth.consume(await auth.request(request), request);
  broken = true;
  assert.equal(auth.allowsParent({ toolName: "edit", input: { path: "src/x" } }, root), false);
  broken = false;
  assert.equal(auth.allowsParent({ toolName: "edit", input: { path: "src/x" } }, root), false);
});

test("status, discard, execute-only grants and revoke expose runtime-owned state", async t => {
  const root = await workspace(t);
  const auth = createTaskAuthorization({ confirm: async () => true });
  const ticket = await auth.request(launch(root));
  assert.equal(auth.status().pending.length, 1);
  assert.equal(auth.discard(ticket), true);
  assert.equal(auth.discard(ticket), false);
  assert.equal(auth.status().pending.length, 0);
  assert.throws(() => auth.consume(ticket, launch(root)), /invalid or consumed/);

  const request = { kind: "parent", task: "Run the approved checks", root,
    paths: [], capabilities: ["execute"] };
  auth.consume(await auth.request(request), request);
  const status = auth.status();
  assert.equal(status.parent.task, request.task);
  assert.deepEqual(status.parent.capabilities, ["execute"]);
  assert.equal(auth.allowsParent({ toolName: "bash", input: { command: "anything" } }, root), true);
  const revoked = auth.revoke();
  assert(revoked.requestId);
  assert.equal(auth.status().parent, undefined);
  assert.equal(auth.allowsParent({ toolName: "bash", input: { command: "anything" } }, root), false);
});

test("an aborted approval signal invalidates the one-use ticket after UI success", async t => {
  const root = await workspace(t);
  const gate = deferred();
  const controller = new AbortController();
  const auth = createTaskAuthorization({ confirm: () => gate.promise });
  const pending = auth.request(launch(root), { signal: controller.signal });
  gate.resolve(true);
  const ticket = await pending;
  controller.abort();
  assert.throws(() => auth.consume(ticket, launch(root)), /cancelled/);
  assert.equal(auth.status().pending.length, 0);
});

test("interleaved approvals are separate one-use tickets and invalidation clears both", async t => {
  const root = await workspace(t);
  const first = deferred();
  const second = deferred();
  let count = 0;
  const auth = createTaskAuthorization({
    confirm: () => (++count === 1 ? first.promise : second.promise),
  });
  const firstPending = auth.request(launch(root));
  const secondPending = auth.request({ ...launch(root), task: "Implement the second change" });
  first.resolve(true);
  second.resolve(true);
  const firstTicket = await firstPending;
  const secondTicket = await secondPending;
  assert.equal(auth.status().pending.length, 2);
  assert.equal(auth.consume(firstTicket, launch(root)).task, launch(root).task);
  auth.invalidate();
  assert.throws(() => auth.consume(secondTicket, launch(root)), /invalid/);
});

test("parent finalization clears effects without clearing later launch tickets or claiming a stop", async t => {
  const root = await workspace(t);
  const auth = createTaskAuthorization({ confirm: async () => true });
  const request = parent(root, ["execute"]);
  auth.consume(await auth.request(request), request);
  assert.equal(auth.allowsParent({ toolName: "bash", input: { command: "anything" } }, root), true);
  const pendingTicket = await auth.request(launch(root));
  const finalized = auth.finalizeParent();
  assert(finalized.requestId);
  assert.equal(auth.status().parent, undefined);
  assert.equal(auth.status().pending.length, 1);
  assert.equal(auth.allowsParent({ toolName: "bash", input: { command: "anything" } }, root), false);
  assert.equal(auth.consume(pendingTicket, launch(root)).task, launch(root).task);
});

test("request text shows actual scope, finalization boundaries and worktree planning", async t => {
  const root = await workspace(t);
  const parentText = formatTaskAuthorizationRequest(parent(root, ["write", "execute"]));
  assert.match(parentText, /Task brief:/);
  assert.match(parentText, /Parent finalization\/deploy: only if explicitly listed/);
  assert.match(parentText, /complete frozen scope, constraints, non-goals, verification/);
  const worktreeText = formatTaskAuthorizationRequest({
    ...launch(root),
    workspace: "worktree",
    context: {
      cwd: root,
      writableRoot: "new isolated worktree under the system temporary directory (not the source checkout)",
      workspacePlan: "new-worktree",
    },
  });
  assert.match(worktreeText, /Writable root: new isolated worktree/);
  assert.match(worktreeText, /Workspace plan: new-worktree/);
  assert.match(worktreeText, /Parent finalization\/deploy: NOT INCLUDED/);
});
