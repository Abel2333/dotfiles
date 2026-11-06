import assert from "node:assert/strict";
import test from "node:test";
import { fixture } from "./harness.mjs";

test("shorter explicit same-topic update keeps ID and does not inherit inflated confidence", async (t) => {
  const f = fixture(t);
  const a = await f.save({
    content: "User chooses a very long and detailed blue colour specification.",
  });
  const b = await f.save({ content: "User chooses red.", confidence: 0.9 });
  assert.equal(b.details.id, a.details.id);
  const db = f.db();
  try {
    const row = db
      .prepare("SELECT * FROM memories WHERE id=?")
      .get(a.details.id);
    assert.equal(row.content, "User chooses red.");
    assert.equal(row.confidence, 0.9);
  } finally {
    db.close();
  }
});

test("same subject with a different kind remains one identity", async (t) => {
  const f = fixture(t);
  const a = await f.save();
  const b = await f.save({ kind: "decision", content: "User chooses red." });
  assert.equal(b.details.id, a.details.id);
});

test("durable preference mentioning current documentation is permanent by default", async (t) => {
  const f = fixture(t);
  const result = await f.save({
    subject: "documentation-language",
    content: "User prefers current documentation in Chinese.",
  });
  assert.ok(result.details?.id);
  const db = f.db();
  try {
    assert.equal(
      db.prepare("SELECT expires_at FROM memories").get().expires_at,
      null,
    );
  } finally {
    db.close();
  }
});

test("renamed topic with explicit version preserves subject, project and ID despite classifier keywords", async (t) => {
  const f = fixture(t);
  const a = await f.save({
    scope: "project",
    subject: "runtime-route",
    content: "Runtime route uses alpha.",
  });
  const b = await f.save({
    scope: "project",
    kind: "decision",
    subject: "different-name",
    content: "Runtime route uses Pi extension beta.",
    evidenceSource: "user",
    evidence: "User explicitly selected the runtime route.",
    targetId: a.details.id,
    expectedVersion: a.details.memory.version,
  });
  assert.equal(b.details.id, a.details.id);
  assert.equal(b.details.memory.subject, "runtime-route");
  assert.equal(b.details.memory.projectKey, "~/project-a");
  await assert.rejects(
    f.save({
      scope: "project",
      targetId: a.details.id,
      expectedVersion: a.details.memory.version,
    }),
    /changed/,
  );
  await assert.rejects(
    f.save(
      {
        scope: "project",
        targetId: a.details.id,
        expectedVersion: b.details.memory.version,
      },
      { ...f.ctx, cwd: "/fixture/project-b" },
    ),
    /outside/,
  );
});

test("candidate ambiguity does not write and distinct-topic receipt binds the reviewed versions", async (t) => {
  const f = fixture(t);
  const a = await f.save({
    subject: "render-colour-palette",
    content: "Charts render with a blue colour palette.",
  });
  const newFact = {
    subject: "render-colour-print",
    content: "Printed charts render with a red colour palette.",
  };
  const pending = await f.save(newFact);
  assert.equal(pending.details.status, "needs_resolution");
  assert.equal(pending.details.candidates[0].id, a.details.id);
  assert.ok(
    pending.content[0].text.includes(pending.details.candidates[0].version),
  );
  assert.equal(
    (
      await f.save({
        ...newFact,
        distinctReason: "Printed chart output is a separate output medium.",
      })
    ).details.status,
    "needs_resolution",
  );
  const created = await f.save({
    ...newFact,
    candidateToken: pending.details.candidateToken,
    distinctReason: "Printed chart output is a separate output medium.",
  });
  assert.equal(created.details.status, "created");
  assert.notEqual(created.details.id, a.details.id);
  assert.equal((await f.call("memory_inventory", {})).details.total, 2);
});

test("exact historical duplicates request maintenance rather than discard unique constraints", async (t) => {
  const f = fixture(t);
  const a = await f.save();
  const db = f.db();
  try {
    db.exec(
      "INSERT INTO memories(scope,kind,subject,content,confidence,created_at,updated_at) VALUES('user','decision','preferred-colour','Also preserve dark mode.',1,'2026-01-01','2026-01-01')",
    );
  } finally {
    db.close();
  }
  const result = await f.save({
    targetId: a.details.id,
    expectedVersion: a.details.memory.version,
  });
  assert.equal(result.details.status, "needs_maintenance");
  assert.equal((await f.call("memory_inventory", {})).details.total, 2);
});

test("unchanged saves are idempotent and explicit temporary values expire without hiding inventory", async (t) => {
  const f = fixture(t);
  const a = await f.save();
  const b = await f.save();
  assert.equal(b.details.status, "unchanged");
  assert.equal(b.details.memory.version, a.details.memory.version);
  const temporary = await f.save({
    subject: "service-quota-value",
    content: "Service quota is 20 calls.",
    ttlDays: 1,
  });
  assert.ok(temporary.details.memory.expiresAt);
  f.advance(86400000);
  const results = (await f.call("memory_search", { query: "quota", limit: 20 }))
    .details.results;
  assert.ok(!results.some((x) => x.id === temporary.details.id));
  assert.ok(
    (await f.call("memory_inventory", {})).details.items.some(
      (x) => x.id === temporary.details.id,
    ),
  );
});

test("invalid, low-confidence, secret and unsupported evidence claims never write", async (t) => {
  const f = fixture(t);
  for (const params of [
    { confidence: 0.1 },
    { scope: "other" },
    { ttlDays: -1 },
    { content: "password=not-a-real-secret" },
    {
      kind: "fact",
      content: "A Pi extension is installed.",
      evidenceSource: "assistant",
    },
    { content: "This is a one-off observation." },
  ]) {
    await assert.rejects(f.save(params));
  }
  assert.equal((await f.call("memory_inventory", {})).details.total, 0);
});

test("archived, expired and unrelated-project FTS hits cannot crowd out the live global hit", async (t) => {
  const f = fixture(t);
  const a = await f.save({
    subject: "quartz-rule",
    content: "Use quartz for the display.",
  });
  const db = f.db();
  try {
    const insert = db.prepare(
      "INSERT INTO memories(scope,project_key,kind,subject,content,confidence,status,pinned,expires_at,created_at,updated_at) VALUES(?,?,?,?,?,1,?,1,?,?,?)",
    );
    for (let i = 0; i < 150; i++) {
      const status = i % 3 === 0 ? "superseded" : "active";
      const scope = i % 3 === 2 ? "project" : "user";
      insert.run(
        scope,
        scope === "project" ? "~/other" : null,
        "fact",
        "quartz",
        "quartz",
        status,
        i % 3 === 1 ? "2026-01-01T00:00:00Z" : null,
        "2026-01-03",
        "2026-01-03",
      );
    }
    db.prepare("UPDATE memories SET updated_at=? WHERE id=?").run(
      "2020-01-01",
      a.details.id,
    );
  } finally {
    db.close();
  }
  const result = await f.call("memory_search", { query: "quartz", limit: 20 });
  assert.deepEqual(
    result.details.results.map((x) => x.id),
    [a.details.id],
  );
  assert.ok(result.content[0].text.includes("version="));
});
