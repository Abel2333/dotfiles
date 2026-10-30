import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const EXTENSION_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const RUNNER_PATH = path.join(EXTENSION_ROOT, "runner.ts");
const CHILD_GUARD_PATH = path.join(EXTENSION_ROOT, "child-guard.ts");
const LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

test("all roles preserve configured thinking/model and frozen tool sets over RPC", async (t) => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-ma-thinking-"));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }));
  const output = path.join(root, "result.json");
  const driver = path.join(root, "driver.ts");
  await fs.promises.writeFile(
    driver,
    `import * as fs from "node:fs";
import * as path from "node:path";
import { prepareAgentLaunch } from ${JSON.stringify(RUNNER_PATH)};
const root = ${JSON.stringify(root)};
const levels = ${JSON.stringify(LEVELS)};
const launches = [];
for (const [index, thinking] of levels.entries()) {
  const jobDir = path.join(root, "job-" + index);
  const launch = await prepareAgentLaunch({
    jobId: "thinking-" + index,
    jobDir,
    sessionDir: path.join(jobDir, "sessions"),
    config: { name: "scout", description: "test", systemPrompt: "test", filePath: "test" },
    task: { agent: "scout", task: "inspect " + thinking, summary: "Inspect " + thinking, model: "provider/model:high", workspace: "research", thinking },
    model: "provider/model:high",
    workspace: { mode: "research", cwd: root, sourceRoot: root },
    guardPath: ${JSON.stringify(CHILD_GUARD_PATH)},
  });
  launches.push({ thinking, args: launch.args, initialPrompt: launch.initialPrompt });
}
const omittedDir = path.join(root, "job-omitted");
const omitted = await prepareAgentLaunch({
  jobId: "thinking-omitted",
  jobDir: omittedDir,
  sessionDir: path.join(omittedDir, "sessions"),
  config: { name: "scout", description: "test", systemPrompt: "test", filePath: "test" },
  task: { agent: "scout", task: "inspect default", summary: "Inspect default", model: "provider/model:high", workspace: "research" },
  model: "provider/model:high",
  workspace: { mode: "research", cwd: root, sourceRoot: root },
  guardPath: ${JSON.stringify(CHILD_GUARD_PATH)},
});
const roleSpecs = [
  { agent: "scout", workspace: "research" },
  { agent: "reviewer", workspace: "research" },
  { agent: "feasibility", workspace: "research" },
  { agent: "implementer", workspace: "project" },
];
const roleLaunches = [];
for (const spec of roleSpecs) {
  const jobDir = path.join(root, "role-" + spec.agent);
  const launch = await prepareAgentLaunch({
    jobId: "role-" + spec.agent,
    jobDir,
    sessionDir: path.join(jobDir, "sessions"),
    config: { name: spec.agent, description: "test", systemPrompt: "test", filePath: "test" },
    task: { agent: spec.agent, task: "inspect role tools", summary: "Inspect role tools", model: "provider/model", workspace: spec.workspace },
    model: "provider/model",
    workspace: { mode: spec.workspace, cwd: root, sourceRoot: root, ...(spec.workspace === "project" ? { writableRoot: root } : {}) },
    guardPath: ${JSON.stringify(CHILD_GUARD_PATH)},
  });
  roleLaunches.push({
    agent: spec.agent,
    transport: launch.transport,
    initialPrompt: launch.initialPrompt,
    last: launch.args.at(-1),
    tools: launch.args[launch.args.indexOf("--tools") + 1].split(","),
    excluded: launch.args[launch.args.indexOf("--exclude-tools") + 1],
  });
}
fs.writeFileSync(${JSON.stringify(output)}, JSON.stringify({ launches, omitted: omitted.args, omittedPrompt: omitted.initialPrompt, roleLaunches }));
export default function() {}`,
  );
  const result = spawnSync(
    "pi",
    ["--no-extensions", "--extension", driver, "--list-models"],
    {
      env: {
        ...process.env,
        PI_CODING_AGENT_DIR: path.join(root, "agent"),
        PI_OFFLINE: "1",
      },
      encoding: "utf8",
      timeout: 30_000,
    },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const data = JSON.parse(await fs.promises.readFile(output, "utf8"));
  assert.equal(data.launches.length, LEVELS.length);
  for (const launch of data.launches) {
    const index = launch.args.indexOf("--thinking");
    assert.ok(index >= 0, launch.thinking);
    assert.equal(launch.args[index + 1], launch.thinking);
    assert.equal(launch.args[launch.args.indexOf("--model") + 1], "provider/model:high");
    assert.equal(launch.args[launch.args.indexOf("--mode") + 1], "rpc");
    assert.equal(launch.initialPrompt, `Task: inspect ${launch.thinking}`);
    assert.ok(index < launch.args.length - 1);
  }
  assert.equal(data.omitted.includes("--thinking"), false);
  assert.equal(data.omitted[data.omitted.indexOf("--model") + 1], "provider/model:high");
  assert.equal(data.omittedPrompt, "Task: inspect default");
  const roleTools = Object.fromEntries(
    data.roleLaunches.map((launch) => [launch.agent, launch]),
  );
  for (const launch of Object.values(roleTools)) {
    assert.equal(launch.transport, "rpc");
    assert.equal(launch.initialPrompt, "Task: inspect role tools");
    assert.ok(launch.tools.includes("subagent_metrics"));
    assert.equal(launch.tools.includes("subagent"), false);
    for (const tool of [
      "agent_goal",
      "agent_goal_set",
      "agent_goal_revise",
      "agent_goal_record",
      "agent_goal_reaccept",
      "agent_goal_complete",
      "agent_goal_abandon",
    ]) {
      assert.equal(launch.tools.includes(tool), false, tool);
    }
    assert.equal(
      launch.excluded,
      "subagent,agent_goal,agent_goal_set,agent_goal_revise,agent_goal_record,agent_goal_reaccept,agent_goal_complete,agent_goal_abandon,subagent_start,subagent_start_many,subagent_start_bound,subagent_start_many_bound,subagent_followup,subagent_followup_bound,subagent_resume,subagent_resume_bound,subagent_send,subagent_interrupt,agent_task_authorize,agent_plan_authorize,agent_authorization",
    );
  }
  assert.equal(roleTools.scout.tools.includes("bash"), false);
  assert.equal(roleTools.reviewer.tools.includes("bash"), true);
  assert.equal(roleTools.feasibility.tools.includes("write"), false);
  assert.equal(roleTools.implementer.tools.includes("write"), true);
});
