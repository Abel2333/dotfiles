import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { createPlanAuthorization, readAuthorizationRecord } from "../plan-authorization.mjs";

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "plan-recovery-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const storeDir = path.join(root, "store"), projectRoot = path.join(root, "project");
  fs.mkdirSync(storeDir, { mode: 0o700 }); fs.mkdirSync(projectRoot);
  const request = { kind: "light", brief: { workId: "recover", projectRoot, scopeRevision: "1", title: "Recover", objective: "Test recovery", constraints: ["Scope"], verification: ["Tests"], writeScopes: [{ path: path.join(projectRoot, "file"), type: "file" }], deploymentTargets: [], workspacePolicy: ["project"] } };
  return { root, storeDir, projectRoot, request };
}

test("fresh manager and separate process recover without confirmation", async t => {
  const f = fixture(t); const options = { storeDir: f.storeDir, confirm: async () => true, clock: () => "2026-01-01T00:00:00.000Z" };
  const record = await createPlanAuthorization(options).authorize(f.request);
  const fresh = createPlanAuthorization({ storeDir: f.storeDir });
  assert.equal((await fresh.authorize(f.request)).decisionId, record.decisionId);
  const moduleUrl = new URL("../plan-authorization.mjs", import.meta.url).href;
  const script = `import { createPlanAuthorization } from ${JSON.stringify(moduleUrl)}; const m = createPlanAuthorization({storeDir: process.argv[1]}); const r = await m.authorize(JSON.parse(process.argv[2])); process.stdout.write(r.decisionId);`;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", script, f.storeDir, JSON.stringify(f.request)], { encoding: "utf8" });
  assert.equal(child.status, 0, child.stderr); assert.equal(child.stdout, record.decisionId);
});

test("corrupt version, digest, identity and symlink records fail closed", async t => {
  const f = fixture(t); const m = createPlanAuthorization({ storeDir: f.storeDir, confirm: async () => true });
  const grant = await m.authorize(f.request);
  const file = path.join(f.storeDir, `${grant.familyReference.key}.json`);
  const original = fs.readFileSync(file, "utf8"), record = JSON.parse(original);
  for (const change of [r => { r.version = 3; }, r => { r.snapshots[0].digest = "bad"; }, r => { r.snapshots[0].scope.workId = "other"; }, r => { r.extra = true; }]) {
    const value = structuredClone(record); change(value); fs.writeFileSync(file, JSON.stringify(value));
    await assert.rejects(m.authorize(f.request), /record/);
    await assert.rejects(m.status(grant.reference), /record/);
    await assert.rejects(m.revoke(grant.reference), /record/);
  }
  fs.unlinkSync(file); const other = path.join(f.root, "other"); fs.writeFileSync(other, original, { mode: 0o600 }); fs.symlinkSync(other, file);
  await assert.rejects(m.authorize(f.request), /Symlink/);
});

test("snapshot index recovery fails closed for missing and unpublished pointers", async t => {
  const f = fixture(t); let decisions = 0;
  const m = createPlanAuthorization({ storeDir: f.storeDir, confirm: async () => { decisions++; return true; } });
  const first = await m.authorize(f.request);
  const secondRequest = structuredClone(f.request); secondRequest.brief.scopeRevision = "2"; secondRequest.brief.objective = "Revised";
  const second = await m.authorize(secondRequest);
  assert.equal(readAuthorizationRecord(f.storeDir, first.reference.key).decisionId, first.decisionId);
  const moduleUrl = new URL("../plan-authorization.mjs", import.meta.url).href;
  const script = `import { readAuthorizationRecord } from ${JSON.stringify(moduleUrl)}; process.stdout.write(JSON.stringify(process.argv.slice(2).map(key => readAuthorizationRecord(process.argv[1], key).state)));`;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", script, f.storeDir, first.reference.key, second.reference.key], { encoding: "utf8" });
  assert.equal(child.status, 0, child.stderr); assert.deepEqual(JSON.parse(child.stdout), ["active", "active"]);
  const fresh = createPlanAuthorization({ storeDir: f.storeDir });
  assert.equal((await fresh.authorize(f.request)).decisionId, first.decisionId);
  assert.equal((await fresh.authorize(secondRequest)).decisionId, second.decisionId);
  assert.equal(decisions, 2);
  const pointer = path.join(f.storeDir, `${first.reference.key}.json`), bytes = fs.readFileSync(pointer);
  fs.unlinkSync(pointer);
  assert.throws(() => readAuthorizationRecord(f.storeDir, second.reference.key), /index/);
  await assert.rejects(fresh.authorize(secondRequest), /index/);
  await assert.rejects(fresh.status(first.familyReference), /index/);
  await assert.rejects(fresh.revoke(first.reference), /missing authorization snapshot index/);
  fs.writeFileSync(pointer, bytes, { mode: 0o600 });
  assert.equal(readAuthorizationRecord(f.storeDir, first.reference.key).state, "active");
  const orphan = "a".repeat(64);
  fs.writeFileSync(path.join(f.storeDir, `${orphan}.json`), JSON.stringify({ version: 2, type: "snapshot", key: orphan, familyKey: first.familyReference.key }), { mode: 0o600 });
  assert.throws(() => readAuthorizationRecord(f.storeDir, orphan), /not published/);
  await fresh.revoke(first.reference);
  assert.equal(readAuthorizationRecord(f.storeDir, first.reference.key).state, "revoked");
  assert.equal(readAuthorizationRecord(f.storeDir, second.reference.key).state, "revoked");
  const renewed = await m.authorize(secondRequest);
  const after = spawnSync(process.execPath, ["--input-type=module", "-e", script, f.storeDir, first.reference.key, second.reference.key, renewed.reference.key], { encoding: "utf8" });
  assert.equal(after.status, 0, after.stderr); assert.deepEqual(JSON.parse(after.stdout), ["revoked", "revoked", "active"]);
});

test("oversized publication leaves existing snapshots and indexes intact", async t => {
  const f = fixture(t); const m = createPlanAuthorization({ storeDir: f.storeDir, confirm: async () => true });
  const first = await m.authorize(f.request);
  const files = fs.readdirSync(f.storeDir).sort();
  const expanded = structuredClone(f.request);
  expanded.brief.scopeRevision = "2";
  expanded.brief.constraints = Array.from({ length: 128 }, () => "x".repeat(8192));
  await assert.rejects(m.authorize(expanded), /size limit/);
  assert.deepEqual(fs.readdirSync(f.storeDir).sort(), files);
  assert.equal(readAuthorizationRecord(f.storeDir, first.reference.key).state, "active");
});

test("invalid paths and unknown schema never create a grant", async t => {
  const f = fixture(t); const m = createPlanAuthorization({ storeDir: f.storeDir, confirm: async () => true });
  f.request.brief.writeScopes[0].path = path.join(f.root, "outside");
  await assert.rejects(m.authorize(f.request), /escapes/);
  f.request.brief.writeScopes[0].path = path.join(f.projectRoot, "file"); f.request.brief.approved = true;
  await assert.rejects(m.authorize(f.request), /schema/);
});
