import assert from "node:assert/strict";
import test from "node:test";
import { fixture } from "./harness.mjs";

const ref = (row) => ({ id: row.id, version: row.version });
const begin = async (f, mode = "") => {
  await f.commands.get("memory-maintain").handler(mode, f.ctx);
  return (await f.call("memory_inventory", {})).details;
};
const readRows = (f) => {
  const db = f.db();
  try {
    return db
      .prepare("SELECT * FROM memories ORDER BY id")
      .all()
      .map((x) => ({ ...x }));
  } finally {
    db.close();
  }
};
const operation = (row, action = "update") => ({
  action,
  target: ref(row),
  reason: "Explicit current user choice.",
  ...(action === "archive"
    ? {}
    : { patch: { content: "User chooses green." } }),
});

test("default all range inventories grouped project partitions; ordinary inventory stays local", async (t) => {
  const f = fixture(t);
  await f.save();
  await f.save({
    scope: "project",
    subject: "theme",
    content: "Project colour is amber.",
  });
  await f.save(
    { scope: "project", subject: "theme", content: "Project colour is red." },
    { ...f.ctx, cwd: "/fixture/project-b" },
  );
  assert.equal((await f.call("memory_inventory", {})).details.total, 2);
  const all = await begin(f);
  assert.equal(all.mode, "all");
  assert.equal(all.total, 3);
  assert.ok(f.messages.at(-1)[0].includes("memory_reconcile"));
  assert.ok(
    f.commands
      .get("memory-maintain")
      .getArgumentCompletions("c")
      .some((x) => x.value === "current"),
  );
  await f.commands.get("memory-maintain").handler("cancel", f.ctx);
  assert.equal((await begin(f, "global")).total, 1);
  await f.commands.get("memory-maintain").handler("cancel", f.ctx);
  assert.equal((await begin(f, "current")).total, 2);
});

test("one confirmed batch updates canonical row and archives merged sources atomically", async (t) => {
  const f = fixture(t);
  const a = await f.save();
  const b = await f.save({
    subject: "favourite-shade",
    content: "The chosen palette is navy.",
  });
  assert.ok(b.details.id);
  const inventory = await begin(f);
  let confirmations = 0;
  f.ctx.ui.confirm = async (_title, text) => {
    confirmations++;
    assert.ok(text.includes("preceding memory_reconcile preview"));
    assert.ok(Buffer.byteLength(text) < 1024);
    return true;
  };
  const reply = await f.call("memory_reconcile", {
    maintenanceId: inventory.maintenanceId,
    operations: [
      {
        ...operation(
          inventory.items.find((x) => x.id === a.details.id),
          "merge",
        ),
        sources: [ref(inventory.items.find((x) => x.id === b.details.id))],
      },
    ],
  });
  assert.equal(confirmations, 1);
  assert.equal(reply.details.updated, 1);
  assert.equal(reply.details.archived, 1);
  const rows = readRows(f);
  assert.equal(rows[0].content, "User chooses green.");
  assert.equal(rows[0].id, a.details.id);
  assert.equal(rows[1].status, "superseded");
  assert.equal(rows[1].content, "The chosen palette is navy.");
  const next = await begin(f);
  assert.equal(next.total, 1);
  assert.equal(
    (
      await f.call("memory_reconcile", {
        maintenanceId: next.maintenanceId,
        operations: [],
      })
    ).details.status,
    "unchanged",
  );
  assert.equal(confirmations, 1);
});

test("cancelled confirmation makes zero changes and clears maintenance", async (t) => {
  const f = fixture(t);
  await f.save();
  const before = readRows(f);
  const inventory = await begin(f);
  f.ctx.ui.confirm = async () => false;
  assert.equal(
    (
      await f.call("memory_reconcile", {
        maintenanceId: inventory.maintenanceId,
        operations: [operation(inventory.items[0])],
      })
    ).details.status,
    "cancelled",
  );
  assert.deepEqual(readRows(f), before);
  await assert.rejects(
    f.call("memory_reconcile", {
      maintenanceId: inventory.maintenanceId,
      operations: [],
    }),
    /memory-maintain/,
  );
});

test("no UI, fake maintenance IDs, child process and session changes cannot authorize writes", async (t) => {
  const f = fixture(t);
  await f.save();
  const inventory = await begin(f);
  await assert.rejects(
    f.call("memory_reconcile", { maintenanceId: "forged", operations: [] }),
    /Invalid/,
  );
  await assert.rejects(
    f.call(
      "memory_reconcile",
      {
        maintenanceId: inventory.maintenanceId,
        operations: [operation(inventory.items[0])],
      },
      { ...f.ctx, hasUI: false },
    ),
    /confirmation/,
  );
  assert.equal(readRows(f)[0].content, "User chooses blue.");
  const child = fixture(t, { env: { PI_MULTI_AGENT_ROLE: "implementer" } });
  await assert.rejects(
    child.commands.get("memory-maintain").handler("all", child.ctx),
    /parent-only/,
  );
  await assert.rejects(child.call("memory_inventory", {}), /parent-only/);
  await assert.rejects(
    child.call("memory_reconcile", { maintenanceId: "forged", operations: [] }),
    /parent session/,
  );
  const other = await begin(f);
  await assert.rejects(
    f.call(
      "memory_reconcile",
      { maintenanceId: other.maintenanceId, operations: [] },
      { ...f.ctx, sessionManager: { getSessionId: () => "other" } },
    ),
    /parent session/,
  );
});

test("save, forget and pin cannot bypass active maintenance confirmation", async (t) => {
  const f = fixture(t);
  const saved = await f.save();
  const before = readRows(f);
  await begin(f);
  await assert.rejects(
    f.save({ content: "User chooses purple." }),
    /maintenance is active/,
  );
  await assert.rejects(
    f.commands.get("memory-forget").handler(String(saved.details.id), f.ctx),
    /maintenance is active/,
  );
  await assert.rejects(
    f.commands.get("memory-pin").handler(String(saved.details.id), f.ctx),
    /maintenance is active/,
  );
  assert.deepEqual(readRows(f), before);
});

test("cross-project merges and out-of-range updates are rejected before confirmation", async (t) => {
  const f = fixture(t);
  await f.save({
    scope: "project",
    subject: "theme",
    content: "Project chooses blue.",
  });
  await f.save(
    { scope: "project", subject: "theme", content: "Project chooses red." },
    { ...f.ctx, cwd: "/fixture/project-b" },
  );
  const all = await begin(f);
  f.ctx.ui.confirm = async () => {
    assert.fail("No confirmation for invalid scope");
  };
  await assert.rejects(
    f.call("memory_reconcile", {
      maintenanceId: all.maintenanceId,
      operations: [
        { ...operation(all.items[0], "merge"), sources: [ref(all.items[1])] },
      ],
    }),
    /same exact scope/,
  );
  await f.commands.get("memory-maintain").handler("cancel", f.ctx);
  const current = await begin(f, "current");
  await assert.rejects(
    f.call("memory_reconcile", {
      maintenanceId: current.maintenanceId,
      operations: [operation(all.items[1])],
    }),
    /outside/,
  );
});

test("concurrent change during confirmation invalidates the entire batch without losing newer state", async (t) => {
  const f = fixture(t);
  await f.save();
  await f.save({ subject: "editor-font", content: "Editor font is mono." });
  const inventory = await begin(f);
  f.ctx.ui.confirm = async () => {
    const db = f.db();
    try {
      db.prepare("UPDATE memories SET content=? WHERE id=?").run(
        "A concurrent newer value.",
        inventory.items[1].id,
      );
    } finally {
      db.close();
    }
    return true;
  };
  await assert.rejects(
    f.call("memory_reconcile", {
      maintenanceId: inventory.maintenanceId,
      operations: inventory.items.map((x) => operation(x)),
    }),
    /changed during confirmation/,
  );
  const rows = readRows(f);
  assert.equal(rows[0].content, "User chooses blue.");
  assert.equal(rows[1].content, "A concurrent newer value.");
});

test("telemetry changes do not invalidate a semantic version", async (t) => {
  const f = fixture(t);
  await f.save();
  const inventory = await begin(f);
  f.ctx.ui.confirm = async () => {
    const db = f.db();
    try {
      db.prepare("UPDATE memories SET last_injected_at=?").run(
        "2026-01-02T12:00:00Z",
      );
    } finally {
      db.close();
    }
    return true;
  };
  assert.equal(
    (
      await f.call("memory_reconcile", {
        maintenanceId: inventory.maintenanceId,
        operations: [operation(inventory.items[0])],
      })
    ).details.status,
    "applied",
  );
});

test("SQLite failure rolls back every row and all audit events", async (t) => {
  const f = fixture(t);
  await f.save();
  await f.save({ subject: "editor-font", content: "Editor font is mono." });
  const inventory = await begin(f);
  const before = readRows(f);
  const db = f.db();
  const count = db.prepare("SELECT count(*) AS n FROM memory_events").get().n;
  db.exec(
    `CREATE TRIGGER fixture_failure BEFORE UPDATE ON memories WHEN old.id=${inventory.items[1].id} BEGIN SELECT RAISE(ABORT,'fixture failure'); END;`,
  );
  db.close();
  await assert.rejects(
    f.call("memory_reconcile", {
      maintenanceId: inventory.maintenanceId,
      operations: inventory.items.map((x) => operation(x)),
    }),
    /fixture failure/,
  );
  assert.deepEqual(readRows(f), before);
  const after = f.db();
  try {
    assert.equal(
      after.prepare("SELECT count(*) AS n FROM memory_events").get().n,
      count,
    );
    after
      .prepare(
        "INSERT INTO memory_fts(memory_fts,rank) VALUES('integrity-check',1)",
      )
      .run();
  } finally {
    after.close();
  }
});

test("duplicate targets, merge cycles and nonexistent references are rejected without writes", async (t) => {
  const f = fixture(t);
  await f.save();
  await f.save({ subject: "editor-font", content: "Editor font is mono." });
  const inventory = await begin(f);
  const before = readRows(f);
  const a = inventory.items[0],
    b = inventory.items[1];
  for (const operations of [
    [operation(a), operation(a)],
    [
      { ...operation(a, "merge"), sources: [ref(b)] },
      { ...operation(b, "merge"), sources: [ref(a)] },
    ],
    [operation({ id: 999, version: a.version })],
  ]) {
    await assert.rejects(
      f.call("memory_reconcile", {
        maintenanceId: inventory.maintenanceId,
        operations,
      }),
      /repeated|missing/,
    );
    assert.deepEqual(readRows(f), before);
  }
});

for (const event of [
  "session_tree",
  "session_shutdown",
  "session_before_switch",
  "session_before_fork",
  "session_before_tree",
]) {
  test(`${event} invalidates pending confirmation even if UI returns true`, async (t) => {
    const f = fixture(t);
    await f.save();
    const inventory = await begin(f);
    f.ctx.ui.confirm = async () => {
      await f.emit(event);
      return true;
    };
    assert.equal(
      (
        await f.call("memory_reconcile", {
          maintenanceId: inventory.maintenanceId,
          operations: [operation(inventory.items[0])],
        })
      ).details.status,
      "cancelled",
    );
    assert.equal(readRows(f)[0].content, "User chooses blue.");
  });
}

test("abort before and during confirmation does not write; bounded pagination has no duplicates", async (t) => {
  const f = fixture(t);
  for (let i = 0; i < 25; i++)
    await f.save({ subject: `topic${i}`, content: `Separate fact ${i}.` });
  const page = await begin(f);
  assert.equal(page.items.length, 20);
  assert.equal(page.nextOffset, 20);
  const tail = (await f.call("memory_inventory", { offset: page.nextOffset }))
    .details;
  assert.equal(tail.items.length, 5);
  assert.equal(tail.nextOffset, null);
  assert.equal(
    new Set([...page.items, ...tail.items].map((x) => x.id)).size,
    25,
  );
  const abort = new AbortController();
  f.ctx.ui.confirm = async () => {
    abort.abort();
    return true;
  };
  const receipt = await f.call(
    "memory_reconcile",
    {
      maintenanceId: page.maintenanceId,
      operations: [operation(page.items[0], "archive")],
    },
    f.ctx,
    abort.signal,
  );
  assert.equal(receipt.details.status, "cancelled");
  assert.equal(readRows(f).filter((x) => x.status === "active").length, 25);
});
