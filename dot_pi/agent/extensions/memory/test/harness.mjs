import { registerHooks, createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { realpathSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";

const requirePi = createRequire(
  realpathSync(execFileSync("which", ["pi"], { encoding: "utf8" }).trim()),
);
const typeboxUrl = pathToFileURL(requirePi.resolve("typebox")).href;
const hook = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "typebox") return next(typeboxUrl, context);
    return next(specifier, context);
  },
});
const { createMemoryExtension } = await import("../index.ts");
hook.deregister();

export function fixture(t, overrides = {}) {
  const root = mkdtempSync(join(tmpdir(), "memory-test-"));
  const tools = new Map(),
    commands = new Map(),
    hooks = new Map(),
    messages = [];
  const pi = {
    registerTool(x) {
      tools.set(x.name, x);
    },
    registerCommand(n, x) {
      commands.set(n, x);
    },
    on(n, fn) {
      const list = hooks.get(n) ?? [];
      list.push(fn);
      hooks.set(n, list);
    },
    sendMessage(...args) {
      messages.push(args);
    },
    sendUserMessage(...args) {
      messages.push(args);
    },
  };
  let now = Date.parse("2026-01-02T00:00:00.000Z");
  createMemoryExtension(pi, {
    memoryDir: root,
    home: "/fixture",
    now: () => now,
    env: {},
    ...overrides,
  });
  const ctx = {
    cwd: "/fixture/project-a",
    mode: "tui",
    hasUI: true,
    isIdle: () => true,
    sessionManager: {
      getSessionId: () => "session-a",
      getSessionFile: () => "/fixture/session",
      getBranch: () => [],
    },
    ui: { notify() {}, confirm: async () => true },
  };
  const emit = async (name, event = {}) => {
    for (const fn of hooks.get(name) ?? []) await fn(event, ctx);
  };
  const rawCall = async (name, params, context = ctx, signal) =>
    tools.get(name).execute("test", params, signal, undefined, context);
  // Exercise both public phases for the existing end-to-end batch scenarios.
  const call = async (name, params, context = ctx, signal) => {
    const prepared = await rawCall(name, params, context, signal);
    if (
      name !== "memory_reconcile" ||
      params.action ||
      prepared.details.status !== "preview"
    )
      return prepared;
    let page = prepared;
    while (page.details.nextOffset !== null)
      page = await rawCall(
        name,
        {
          maintenanceId: params.maintenanceId,
          action: "preview",
          previewId: prepared.details.previewId,
          offset: page.details.nextOffset,
        },
        context,
        signal,
      );
    return rawCall(
      name,
      {
        maintenanceId: params.maintenanceId,
        action: "apply",
        previewId: prepared.details.previewId,
      },
      context,
      signal,
    );
  };
  const save = (params = {}, context = ctx) =>
    call(
      "memory_save",
      {
        scope: "user",
        kind: "preference",
        subject: "preferred-colour",
        content: "User chooses blue.",
        confidence: 1,
        ...params,
      },
      context,
    );
  const db = () => new DatabaseSync(join(root, "memory.db"));
  t.after(async () => {
    await emit("session_shutdown");
    rmSync(root, { recursive: true, force: true });
  });
  return {
    root,
    tools,
    commands,
    hooks,
    messages,
    ctx,
    emit,
    call,
    rawCall,
    save,
    db,
    advance: (delta) => {
      now += delta;
    },
  };
}
