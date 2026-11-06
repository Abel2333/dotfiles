import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fixture } from "./harness.mjs";

const begin = async (f) => {
  await f.commands.get("memory-maintain").handler("all", f.ctx);
  return (await f.call("memory_inventory", {})).details;
};
const update = (row) => ({
  action: "update",
  target: { id: row.id, version: row.version },
  reason: "Verified current statement.",
  patch: { content: "Pi docs currently list the context window as 400k." },
});

test("RQ-001 content keywords never assign exact identity to unrelated settings topics", async (t) => {
  const f = fixture(t);
  const a = await f.save({
    subject: "theme-setting",
    content: "Use a dark theme in settings.json.",
  });
  const b = await f.save({
    subject: "font-setting",
    content: "Use a monospace font in settings.json.",
  });
  assert.ok(["created", "needs_resolution"].includes(b.details.status));
  assert.notEqual(b.details.id, a.details.id);
});

test("RQ-002 expired duplicate candidates do not hide a live match", async (t) => {
  const f = fixture(t);
  const a = await f.save({
    subject: "editor-colour-choice",
    content: "Editor colour selection is blue.",
  });
  const db = f.db();
  try {
    for (let i = 0; i < 10; i++)
      db.prepare(
        "INSERT INTO memories(scope,kind,subject,content,confidence,status,expires_at,created_at,updated_at) VALUES('user','preference',?,?,1,'active','2026-01-01','2026-01-01','2026-01-01')",
      ).run(
        `editor-colour-selection-${i}`,
        "Editor colour selection is green.",
      );
  } finally {
    db.close();
  }
  const b = await f.save({
    subject: "editor-colour-selection",
    content: "Editor colour selection is green.",
  });
  assert.equal(b.details.status, "needs_resolution");
  assert.deepEqual(
    b.details.candidates.map((x) => x.id),
    [a.details.id],
  );
});

test("RQ-003 environment facts without explicit provenance cannot claim user evidence", async (t) => {
  const f = fixture(t);
  const params = {
    scope: "env",
    kind: "fact",
    subject: "installed-runtime",
    content: "Pi extension uses SQLite.",
  };
  await assert.rejects(f.save(params), /evidence/);
  const saved = await f.save({
    ...params,
    evidenceSource: "tool",
    evidence: "Inspected the extension source.",
  });
  assert.ok(saved.details.id);
});

test("RQ-004 a long first recalled memory cannot exceed automatic injection budget", async (t) => {
  const f = fixture(t);
  await f.save({ content: "Colour policy ".repeat(100) });
  writeFileSync(
    join(f.root, "config.json"),
    JSON.stringify({ autoInjectTokenBudget: 30 }),
  );
  f.ctx.sessionManager.getBranch = () => [
    { type: "message", message: { role: "user", content: "colour policy" } },
  ];
  const returned = await f.hooks.get("before_agent_start")[0]({}, f.ctx);
  assert.ok(
    !returned ||
      returned.message.content.length <= 30 * 4 + "Relevant memory:\n".length,
  );
});

test("MT-2 content updates preserve an existing factual expiry without forcing new TTL", async (t) => {
  const f = fixture(t);
  await f.save({
    scope: "env",
    kind: "fact",
    subject: "provider-window",
    content: "Pi docs currently list the context window as 200k.",
    ttlDays: 7,
    evidenceSource: "tool",
    evidence: "Observed in local provider docs.",
  });
  const inventory = await begin(f),
    row = inventory.items[0];
  const result = await f.call("memory_reconcile", {
    maintenanceId: inventory.maintenanceId,
    operations: [update(row)],
  });
  assert.equal(result.details.status, "applied");
  const db = f.db();
  try {
    assert.equal(
      db.prepare("SELECT expires_at FROM memories").get().expires_at,
      row.expiresAt,
    );
  } finally {
    db.close();
  }
});

test("MT-2/3 maintenance can repair legacy subjects without increasing confidence or fabricating provenance", async (t) => {
  const f = fixture(t);
  await f.save({
    evidenceSource: "tool",
    evidence: "Observed in project configuration.",
  });
  const db = f.db();
  try {
    db.exec(
      "UPDATE memories SET subject='cleanup-policy',confidence=0.5,source_entry_ids='[\"original\"]'",
    );
  } finally {
    db.close();
  }
  const inventory = await begin(f),
    op = update(inventory.items[0]);
  op.patch.content = "User chooses green.";
  const reply = await f.call("memory_reconcile", {
    maintenanceId: inventory.maintenanceId,
    operations: [op],
  });
  assert.equal(reply.details.status, "applied");
  const check = f.db();
  try {
    const row = check.prepare("SELECT * FROM memories").get();
    assert.equal(row.confidence, 0.5);
    assert.equal(row.evidence_source, "tool");
    assert.equal(row.evidence, "Observed in project configuration.");
    assert.equal(row.source_entry_ids, '["original"]');
  } finally {
    check.close();
  }
});

test("MT-4 concurrent membership changes invalidate an inventory continuation", async (t) => {
  const f = fixture(t);
  for (let i = 0; i < 22; i++)
    await f.save({ subject: `topic${i}`, content: `Separate fact ${i}.` });
  const inventory = await begin(f);
  const db = f.db();
  try {
    db.prepare("UPDATE memories SET status='stale' WHERE id=?").run(
      inventory.items[0].id,
    );
  } finally {
    db.close();
  }
  await assert.rejects(
    f.call("memory_inventory", { offset: inventory.nextOffset }),
    /changed|restart/i,
  );
});

test("MT-1 exact previews are paginated before a compact confirmation and cannot be skipped", async (t) => {
  const f = fixture(t);
  for (let i = 0; i < 18; i++)
    await f.save({ subject: `topic${i}`, content: `Separate fact ${i}.` });
  const db = f.db();
  try {
    db.prepare("UPDATE memories SET content=?").run(
      "Old detailed rule. ".repeat(100),
    );
  } finally {
    db.close();
  }
  const inventory = await begin(f);
  let confirmations = 0;
  f.ctx.ui.confirm = async (_title, text) => {
    confirmations++;
    assert.ok(Buffer.byteLength(text) < 1024);
    assert.ok(text.includes("Update 18"));
    assert.ok(text.includes("preceding"));
    return true;
  };
  const operations = inventory.items.map((row) => ({
    ...update(row),
    patch: { content: "New detailed rule. ".repeat(100) },
  }));
  const first = await f.rawCall("memory_reconcile", {
    maintenanceId: inventory.maintenanceId,
    operations,
  });
  assert.equal(first.details.status, "preview");
  assert.equal(confirmations, 0);
  assert.ok(first.content[0].text.includes("Old detailed rule."));
  assert.ok(first.content[0].text.includes("New detailed rule."));
  assert.notEqual(first.details.nextOffset, null);
  const apply = {
    maintenanceId: inventory.maintenanceId,
    action: "apply",
    previewId: first.details.previewId,
  };
  await assert.rejects(
    f.rawCall("memory_reconcile", apply),
    /all preview pages/,
  );
  const seen = new Set(first.details.items.map((x) => x.before.id));
  let page = first;
  while (page.details.nextOffset !== null) {
    page = await f.rawCall("memory_reconcile", {
      maintenanceId: inventory.maintenanceId,
      action: "preview",
      previewId: first.details.previewId,
      offset: page.details.nextOffset,
    });
    assert.ok(Buffer.byteLength(page.content[0].text) < 48 * 1024);
    for (const item of page.details.items) seen.add(item.before.id);
  }
  assert.equal(seen.size, 18);
  assert.equal(
    (await f.rawCall("memory_reconcile", apply)).details.status,
    "applied",
  );
  assert.equal(confirmations, 1);
});

test("permanent expiry uses an explicit value that survives optional-null normalization", async (t) => {
  const f = fixture(t);
  await f.save({ ttlDays: 7 });
  const inventory = await begin(f);
  const op = update(inventory.items[0]);
  op.patch = { content: "User chooses blue.", expiry: "permanent" };
  const receipt = await f.call("memory_reconcile", {
    maintenanceId: inventory.maintenanceId,
    operations: [op],
  });
  assert.equal(receipt.details.status, "applied");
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
