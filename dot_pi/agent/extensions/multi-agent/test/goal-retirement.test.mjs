import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { collectBranchDelegation } from "../parent-guard.mjs";
import { collectSubagentHistory } from "../stats.mjs";

const extensionRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ordinaryStarts = ["subagent_start", "subagent_start_many", "subagent_followup", "subagent_resume"];

function fixtureEnv(agentDir) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    !/^PI_(MULTI_AGENT|SECURITY|PLAN_GRANT)_/.test(name),
  ));
  return { ...env, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1", TMPDIR: "/tmp" };
}

test("installed Pi loads the ordinary tools and only strips retired synthetic reminders", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-goal-retirement-"));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  const driver = path.join(root, "driver.ts");
  const report = path.join(root, "report.json");
  const agentDir = path.join(root, "agent");
  fs.writeFileSync(driver, `
import fs from "node:fs";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import multiAgent from ${JSON.stringify(path.join(extensionRoot, "index.ts"))};
import childGuard from ${JSON.stringify(path.join(extensionRoot, "child-guard.ts"))};

const root = ${JSON.stringify(root)};
const report = ${JSON.stringify(report)};
const capture = () => {
  const handlers = new Map();
  const tools = new Map();
  return { handlers, tools, api: {
    on(name, handler) {
      handlers.set(name, [...(handlers.get(name) ?? []), handler]);
    },
    registerTool(tool) { tools.set(tool.name, tool); },
    registerCommand() {},
  } };
};

export default async function () {
  try {
    const parent = capture();
    multiAgent(parent.api);
    const manager = SessionManager.inMemory(root);
    manager.appendMessage({ role: "user", content: "Earlier implementation request", timestamp: 0 });
    manager.appendCustomEntry("multi-agent-goal", { objective: "Earlier objective", status: "active" });
    manager.appendCustomMessageEntry("multi-agent-goal-reminder", "STALE OBJECTIVE", false);
    manager.appendCustomMessageEntry("fixture-other", "Retain unrelated context", false);
    const latest = { role: "user", content: "First explain the current behavior", timestamp: 1 };
    manager.appendMessage(latest);
    const ctx = { cwd: root, sessionManager: manager, hasUI: false };
    const emit = async (fixture, name, event) => {
      let result;
      for (const handler of fixture.handlers.get(name) ?? []) {
        result = await handler(event, ctx) ?? result;
      }
      return result;
    };
    const event = () => ({ type: "context", messages: manager.buildSessionProjection().messages });
    const unmodified = await emit(parent, "context", { type: "context", messages: [latest] });
    await emit(parent, "session_start", { type: "session_start", reason: "startup" });
    const restored = await emit(parent, "context", event());
    manager.appendCompaction("Retained plan checkpoint", manager.getBranch()[2].id, 100);
    await emit(parent, "session_compact", { type: "session_compact", reason: "manual" });
    const compacted = await emit(parent, "context", event());
    const child = capture();
    process.env.PI_MULTI_AGENT_ROLE = "scout";
    process.env.PI_MULTI_AGENT_MODE = "research";
    childGuard(child.api);
    const childContext = await emit(child, "context", event());
    fs.writeFileSync(report, JSON.stringify({ tools: [...parent.tools.keys()], unchanged: unmodified === undefined, restored, compacted, childContext }));
  } catch (error) {
    fs.writeFileSync(report, JSON.stringify({ driverError: error.stack }));
  }
}
`);
  const result = spawnSync("pi", ["--no-extensions", "--extension", driver, "--list-models"], {
    env: fixtureEnv(agentDir),
    encoding: "utf8",
    timeout: 30_000,
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.ok(fs.existsSync(report), result.stderr || "Pi did not run the fixture extension");
  const actual = JSON.parse(fs.readFileSync(report, "utf8"));
  assert.equal(actual.driverError, undefined, actual.driverError);
  assert.deepEqual(actual.tools.filter((name) => /^subagent_(start|followup|resume)/.test(name)).sort(), [...ordinaryStarts].sort());
  assert.ok(!actual.tools.some((name) => /^agent_goal(?:_|$)/.test(name)));
  assert.equal(actual.unchanged, true);
  for (const context of [actual.restored, actual.compacted, actual.childContext]) {
    assert.ok(context.messages.some((message) => message.content === "Retain unrelated context"));
    assert.equal(context.messages.at(-1).content, "First explain the current behavior");
    assert.ok(!context.messages.some((message) => message.customType === "multi-agent-goal-reminder"));
  }
  assert.ok(actual.compacted.messages.some((message) => message.summary === "Retained plan checkpoint"));
});

test("retired launch receipts retain branch ownership and stats without accepting Goal records", () => {
  for (const toolName of ["subagent_start_bound", "subagent_start_many_bound", "subagent_followup_bound", "subagent_resume_bound"]) {
    const entry = (name, isError = false) => ({
      type: "message",
      message: { role: "toolResult", toolName: name, toolCallId: "old-call", isError,
        details: { action: "start", jobs: [{ job: { id: "old-job", agent: "scout", state: "completed" } }] } },
    });
    assert.deepEqual([...collectBranchDelegation([entry(toolName)]).startedJobIds], ["old-job"]);
    assert.deepEqual(collectSubagentHistory([entry(toolName), entry(toolName)]).jobIds, ["old-job"]);
    for (const ignored of [entry(toolName, true), entry("agent_goal_record"), entry("constructor")]) {
      assert.equal(collectBranchDelegation([ignored]).startedJobIds.size, 0);
      assert.deepEqual(collectSubagentHistory([ignored]).jobIds, []);
    }
  }
});
