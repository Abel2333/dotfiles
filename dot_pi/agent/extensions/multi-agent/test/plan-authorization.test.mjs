import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createPlanAuthorization } from "../plan-authorization.mjs";

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "plan-auth-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const storeDir = path.join(root, "store"); fs.mkdirSync(storeDir, { mode: 0o700 });
  const projectRoot = path.join(root, "project"); fs.mkdirSync(projectRoot);
  const brief = { workId: "task", projectRoot, scopeRevision: "1", title: "Task", objective: "Change files", constraints: ["Keep scope"], verification: ["Run tests"], writeScopes: [{ path: path.join(projectRoot, "src"), type: "directory" }, { path: path.join(projectRoot, "one"), type: "file" }], deploymentTargets: [{ path: path.join(root, "deploy"), type: "file" }], workspacePolicy: ["project"] };
  const request = { kind: "light", brief };
  const manager = (confirm) => createPlanAuthorization({ storeDir, confirm, clock: () => "2026-01-01T00:00:00.000Z" });
  return { root, storeDir, projectRoot, brief, request, manager };
}
const action = (path, tool = "write") => ({ tool, path, workspace: "project" });

test("light approval is reused and enforces native scopes", async t => {
  const f = fixture(t); let count = 0;
  const m = f.manager(async scope => { count++; assert.ok(Object.isFrozen(scope.writeScopes)); return true; });
  const first = await m.authorize(f.request);
  assert.equal((await m.authorize(f.request)).decisionId, first.decisionId);
  assert.equal(count, 1);
  await m.admit(f.request, action(path.join(f.projectRoot, "src", "a")));
  await m.admit(f.request, action(path.join(f.root, "deploy"), "edit"));
  await assert.rejects(m.admit(f.request, action(path.join(f.projectRoot, "one", "child"))), /outside/);
  await assert.rejects(m.admit(f.request, action(path.join(f.projectRoot, "src", "a"), "shell")), /capability/);
  fs.symlinkSync(f.root, path.join(f.projectRoot, "src"));
  await assert.rejects(m.admit(f.request, action(path.join(f.projectRoot, "src", "a"))), /Symlink/);
});

test("plan progress is ignored but a scope change requires a new decision", async t => {
  const f = fixture(t); let count = 0;
  const file = path.join(f.projectRoot, "plan.md");
  const write = progress => fs.writeFileSync(file, `Progress: ${progress}\n<!-- plan-authorization-scope:begin -->\n${JSON.stringify(f.brief)}\n<!-- plan-authorization-scope:end -->\n`);
  write("one"); const req = { kind: "plan", planPath: file }; const m = f.manager(async () => { count++; return true; });
  const first = await m.authorize(req); write("two");
  assert.equal((await m.authorize(req)).decisionId, first.decisionId);
  f.brief.scopeRevision = "2"; f.brief.writeScopes.push({ path: path.join(f.projectRoot, "new"), type: "file" }); write("three");
  await assert.rejects(m.admit(req, action(path.join(f.projectRoot, "new"))), /matching/);
  await m.authorize(req); assert.equal(count, 2);
});

test("missing, denied, cancelled and forged confirmation do not grant", async t => {
  const f = fixture(t);
  await assert.rejects(f.manager().authorize(f.request), /confirmation/);
  await assert.rejects(f.manager(async () => false).authorize(f.request), /denied/);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(f.manager(async () => true).authorize(f.request, { signal: controller.signal }), /cancelled/);
  await assert.rejects(f.manager(async () => ({ approved: true })).authorize(f.request), /denied/);
  assert.equal(await f.manager().status(f.request), null);
});

test("pending scope mutation and revocation reject stale UI decisions", async t => {
  const f = fixture(t); let resolve, shown;
  const ready = new Promise(r => { shown = r; });
  const m = f.manager(() => { shown(); return new Promise(r => { resolve = r; }); });
  const pending = m.authorize(f.request); await ready;
  f.brief.objective = "Changed"; resolve(true);
  await assert.rejects(pending, /changed/);
  let resolve2, shown2; const ready2 = new Promise(r => { shown2 = r; });
  const n = f.manager(() => { shown2(); return new Promise(r => { resolve2 = r; }); });
  const pending2 = n.authorize(f.request); await ready2;
  await n.revoke(f.request); resolve2(true);
  await assert.rejects(pending2, /changed/);
  await assert.rejects(n.admit(f.request, action(path.join(f.projectRoot, "one"))), /matching/);
  const f2 = fixture(t); const initial = f2.manager(async () => true);
  await initial.authorize(f2.request); await initial.revoke(f2.request);
  let resolve3, shown3; const ready3 = new Promise(r => { shown3 = r; });
  const p = f2.manager(() => { shown3(); return new Promise(r => { resolve3 = r; }); });
  const pending3 = p.authorize(f2.request); await ready3;
  await p.revoke(f2.request); resolve3(true);
  await assert.rejects(pending3, /changed/);
});

test("plan block mutation while confirmation is pending is rejected", async t => {
  const f = fixture(t); const file = path.join(f.projectRoot, "plan.md");
  const write = () => fs.writeFileSync(file, `<!-- plan-authorization-scope:begin -->\n${JSON.stringify(f.brief)}\n<!-- plan-authorization-scope:end -->`);
  write(); let resolve, shown; const ready = new Promise(r => { shown = r; });
  const m = f.manager(() => { shown(); return new Promise(r => { resolve = r; }); });
  const req = { kind: "plan", planPath: file }; const pending = m.authorize(req); await ready;
  f.brief.scopeRevision = "2"; write(); resolve(true);
  await assert.rejects(pending, /changed/); assert.equal(await m.status(req), null);
});

test("identical concurrent requests share one decision", async t => {
  const f = fixture(t); let resolve, shown, count = 0;
  const ready = new Promise(r => { shown = r; });
  const m = f.manager(() => { count++; shown(); return new Promise(r => { resolve = r; }); });
  const a = m.authorize(f.request); await ready; const b = m.authorize(f.request); resolve(true);
  assert.equal((await a).decisionId, (await b).decisionId); assert.equal(count, 1);
});

test("separate managers serialize the same confirmation", async t => {
  const f = fixture(t); let resolve, shown, count = 0;
  const ready = new Promise(r => { shown = r; });
  const first = f.manager(() => { count++; shown(); return new Promise(r => { resolve = r; }); });
  const second = f.manager(async () => { count++; return true; });
  const a = first.authorize(f.request); await ready;
  const b = second.authorize(f.request); resolve(true);
  assert.equal((await a).decisionId, (await b).decisionId); assert.equal(count, 1);
});

test("stable references manage grants after plan loss or corruption", async t => {
  for (const [damage, method, state] of [["remove", "revoke", "revoked"], ["corrupt", "complete", "completed"]]) {
    const f = fixture(t); const file = path.join(f.projectRoot, "plan.md");
    fs.writeFileSync(file, `<!-- plan-authorization-scope:begin -->\n${JSON.stringify(f.brief)}\n<!-- plan-authorization-scope:end -->`);
    const request = { kind: "plan", planPath: file }; const m = f.manager(async () => true);
    const grant = await m.authorize(request); const ref = grant.reference;
    if (damage === "remove") fs.unlinkSync(file); else fs.writeFileSync(file, "broken");
    assert.equal((await m.status(ref)).decisionId, grant.decisionId);
    await assert.rejects(m.admit(request, action(path.join(f.projectRoot, "one"))));
    assert.equal((await m[method](ref)).state, state);
    assert.equal((await f.manager().status(ref)).state, state);
  }
});

test("redirected target blocks admission but remains revocable by reference", async t => {
  const f = fixture(t); const m = f.manager(async () => true);
  const grant = await m.authorize(f.request);
  fs.symlinkSync(f.root, path.join(f.projectRoot, "src"));
  await assert.rejects(m.admit(f.request, action(path.join(f.projectRoot, "src", "a"))), /Symlink/);
  assert.equal((await m.status(grant.reference)).state, "active");
  assert.equal((await m.revoke(grant.reference)).state, "revoked");
});

test("references cannot escape the private store and missing closure fences pending UI", async t => {
  const f = fixture(t); let resolve, shown; const ready = new Promise(r => { shown = r; });
  const m = f.manager(() => { shown(); return new Promise(r => { resolve = r; }); });
  await assert.rejects(m.status({ key: "../../outside" }), /reference/);
  await assert.rejects(m.revoke({ key: path.join(f.root, "outside") }), /reference/);
  const ref = m.reference(f.request); const pending = m.authorize(f.request); await ready;
  assert.equal((await m.revoke(ref)).state, "revoked"); resolve(true);
  await assert.rejects(pending, /changed/);
  await assert.rejects(m.authorize(f.request), /terminal/);
  assert.equal((await m.status(ref)).state, "revoked");
});

test("cancelled reuse leaves the underlying active grant intact", async t => {
  const f = fixture(t); f.brief.constraints = [];
  const m = f.manager(async () => true); const grant = await m.authorize(f.request);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(m.authorize(f.request, { signal: controller.signal }), /cancelled/);
  assert.equal((await m.status(grant.reference)).state, "active");
  assert.equal((await m.authorize(f.request)).decisionId, grant.decisionId);
});

test("cancellation during confirmation never activates a grant", async t => {
  const f = fixture(t); let resolve, shown; const ready = new Promise(r => { shown = r; });
  const m = f.manager(() => { shown(); return new Promise(r => { resolve = r; }); });
  const controller = new AbortController(); const ref = m.reference(f.request);
  const pending = m.authorize(f.request, { signal: controller.signal }); await ready;
  controller.abort(); resolve(true);
  await assert.rejects(pending, /cancelled/);
  assert.equal(await m.status(ref), null);
});

test("cancelled concurrent caller cannot claim the other caller's decision", async t => {
  const f = fixture(t); let resolve, shown; const ready = new Promise(r => { shown = r; });
  const m = f.manager(() => { shown(); return new Promise(r => { resolve = r; }); });
  const first = m.authorize(f.request); await ready;
  const controller = new AbortController(); const second = m.authorize(f.request, { signal: controller.signal });
  controller.abort(); resolve(true);
  const grant = await first;
  await assert.rejects(second, /cancelled/);
  assert.equal((await m.status(grant.reference)).state, "active");
});

test("scope paths use lexical ordering independently of locale", t => {
  const f = fixture(t); const m = f.manager();
  f.brief.writeScopes = ["z", "A", "a"].map(name => ({ path: path.join(f.projectRoot, name), type: "file" }));
  assert.deepEqual(m.scope(f.request).writeScopes.map(item => path.basename(item.path)), ["A", "a", "z"]);
});

test("reference admission validates the trusted project and frozen scope", async t => {
  const f = fixture(t); const m = f.manager(async () => true);
  const grant = await m.authorize(f.request);
  await m.active(grant.reference, f.projectRoot, "project");
  await m.admitReference(grant.reference, f.projectRoot, action(path.join(f.projectRoot, "one")));
  await assert.rejects(m.active(grant.reference, f.root, "project"), /project/);
  await assert.rejects(m.admitReference(grant.reference, f.projectRoot, action(path.join(f.projectRoot, "other"))), /outside/);
  await m.revoke(grant.reference);
  await assert.rejects(m.active(grant.reference, f.projectRoot), /active/);
});

test("approved revisions remain independently active until whole-family closure", async t => {
  for (const close of ["revoke", "complete"]) {
    const f = fixture(t); let count = 0; const m = f.manager(async () => { count++; return true; });
    const v1 = await m.authorize(f.request);
    const second = structuredClone(f.request); second.brief.scopeRevision = "2";
    const added = path.join(f.projectRoot, "new"); second.brief.writeScopes.push({ path: added, type: "file" });
    const v2 = await m.authorize(second);
    assert.notEqual(v1.reference.key, v2.reference.key);
    assert.deepEqual((await m.family(v1.reference)).snapshots.map(item => item.reference.key), [v1.reference.key, v2.reference.key]);
    await m.admitReference(v1.reference, f.projectRoot, action(path.join(f.projectRoot, "one")));
    await assert.rejects(m.admitReference(v1.reference, f.projectRoot, action(added)), /outside/);
    await m.admitReference(v2.reference, f.projectRoot, action(added));
    await m[close](v2.reference);
    assert.equal((await m.status(v1.reference)).state, close === "revoke" ? "revoked" : "completed");
    assert.equal((await m.status(v2.reference)).state, close === "revoke" ? "revoked" : "completed");
    await assert.rejects(m.admitReference(v1.reference, f.projectRoot, action(path.join(f.projectRoot, "one"))), /active/);
    const renewed = await m.authorize(second);
    assert.notEqual(renewed.reference.key, v2.reference.key);
    assert.equal((await m.status(v1.reference)).state, close === "revoke" ? "revoked" : "completed");
    assert.equal((await m.status(v2.reference)).state, close === "revoke" ? "revoked" : "completed");
    await assert.rejects(m.admitReference(v2.reference, f.projectRoot, action(added)), /active/);
    assert.equal(count, 3);
    const closedAgain = await m.revoke(v1.reference);
    assert.equal(closedAgain.familyState, "revoked");
    assert.equal((await m.status(renewed.reference)).state, "revoked");
  }
});

test("metadata-only light to plan upgrade reuses scope and decision", async t => {
  const f = fixture(t); let count = 0; const m = f.manager(async () => { count++; return true; });
  const light = await m.authorize(f.request);
  const file = path.join(f.projectRoot, "plan.md");
  const plan = structuredClone(f.brief); plan.title = "Detailed plan";
  fs.writeFileSync(file, `<!-- plan-authorization-scope:begin -->\n${JSON.stringify(plan)}\n<!-- plan-authorization-scope:end -->`);
  const req = { kind: "plan", planPath: file };
  const matched = await m.match(req);
  assert.equal(matched.reference.key, light.reference.key);
  assert.deepEqual(matched.presentation, { kind: "plan", planPath: file, title: "Detailed plan", scopeRevision: plan.scopeRevision });
  const upgraded = await m.authorize(req);
  assert.equal(upgraded.reference.key, light.reference.key);
  assert.equal(upgraded.decisionId, light.decisionId); assert.equal(count, 1);
  await m.admitReference(light.reference, f.projectRoot, action(path.join(f.projectRoot, "one")));
  plan.objective = "Different objective";
  fs.writeFileSync(file, `<!-- plan-authorization-scope:begin -->\n${JSON.stringify(plan)}\n<!-- plan-authorization-scope:end -->`);
  const changed = await m.authorize({ kind: "plan", planPath: file });
  assert.notEqual(changed.reference.key, light.reference.key); assert.equal(count, 2);
});

test("family revocation fences a pending revised scope", async t => {
  const f = fixture(t); const initial = f.manager(async () => true); const v1 = await initial.authorize(f.request);
  const revised = structuredClone(f.request); revised.brief.scopeRevision = "2"; revised.brief.objective = "Revised objective";
  let resolve, shown; const ready = new Promise(r => { shown = r; });
  const m = f.manager(() => { shown(); return new Promise(r => { resolve = r; }); });
  const pending = m.authorize(revised); await ready;
  await initial.revoke(v1.reference); resolve(true);
  await assert.rejects(pending, /changed/);
  assert.equal((await initial.status(v1.reference)).state, "revoked");
  assert.equal((await initial.family(v1.reference)).snapshots.length, 1);
});

test("every rights field change requires a separate decision", async t => {
  const f = fixture(t); let decisions = 0; const m = f.manager(async () => { decisions++; return true; });
  await m.authorize(f.request);
  const changes = [
    b => { b.objective = "Changed objective"; },
    b => { b.constraints.push("New constraint"); },
    b => { b.verification.push("Additional verification"); },
    b => { b.writeScopes.push({ path: path.join(f.projectRoot, "added"), type: "file" }); },
    b => { b.deploymentTargets.push({ path: path.join(f.root, "other-deploy"), type: "file" }); },
    b => { b.workspacePolicy.push("worktree"); },
  ];
  for (const change of changes) {
    const next = structuredClone(f.request); change(next.brief);
    await m.authorize(next);
  }
  assert.equal(decisions, 1 + changes.length);
  const different = structuredClone(f.request); different.brief.workId = "other";
  await m.authorize(different); assert.equal(decisions, 2 + changes.length);
});

test("completion and revocation close admissions idempotently", async t => {
  for (const method of ["complete", "revoke"]) {
    const f = fixture(t); const m = f.manager(async () => true);
    await m.authorize(f.request); const closed = await m[method](f.request);
    assert.equal((await m[method](f.request)).state, closed.state);
    await assert.rejects(m.admit(f.request, action(path.join(f.projectRoot, "one"))), /matching/);
  }
});
