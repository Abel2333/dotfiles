import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { testChildEnv } from "../../multi-agent/test/child-env.mjs";

const SECURITY_ROOT = path.dirname(
  path.dirname(fileURLToPath(import.meta.url)),
);
const GATE_PATH = path.join(SECURITY_ROOT, "gate.ts");
const APPROVAL_PATH = path.join(SECURITY_ROOT, "approval.ts");
const RUNTIME_PATH = path.join(SECURITY_ROOT, "../python-repl/runtime.mjs");

async function runDriver(root, source, env = {}) {
  const driver = path.join(root, `driver-${Date.now()}-${Math.random()}.ts`);
  await fs.promises.writeFile(driver, source);
  const result = spawnSync(
    "pi",
    ["--no-extensions", "--extension", driver, "--list-models"],
    {
      env: testChildEnv({
        HOME: path.join(root, "isolated-home"),
        PI_CODING_AGENT_DIR: path.join(root, "agent"),
        PI_SECURITY_LOG_DIR: path.join(root, "agent", "logs"),
        PI_OFFLINE: "1",
        ...env,
      }),
      encoding: "utf8",
      timeout: 30_000,
    },
  );
  assert.equal(result.status, 0, result.stderr || result.stdout);
}

async function createGateFixture(root) {
  const agentDir = path.join(root, "agent");
  const securityDir = path.join(agentDir, "extensions", "security");
  const runtimePath = path.join(
    agentDir,
    "extensions",
    "python-repl",
    "runtime.mjs",
  );
  await fs.promises.cp(SECURITY_ROOT, securityDir, { recursive: true });
  const controlDir = path.join(agentDir, "extensions", "multi-agent");
  await fs.promises.mkdir(controlDir, { recursive: true });
  for (const name of ["control.mjs", "mailbox.mjs", "lease.mjs"]) {
    await fs.promises.copyFile(path.join(SECURITY_ROOT, "../multi-agent", name), path.join(controlDir, name));
  }
  await fs.promises.mkdir(path.dirname(runtimePath), { recursive: true });
  await fs.promises.writeFile(
    path.join(agentDir, "security-rules.toml"),
    '[[bash]]\nname = "deny-echo"\ncmd = "echo"\ndecision = "deny"\nreason = "blocked by configured rule"\n',
  );
  return { agentDir, gatePath: path.join(securityDir, "gate.ts"), runtimePath };
}

async function runFixtureLoader(root, fixture) {
  const output = path.join(root, "fixture-result.json");
  const driver = path.join(root, "fixture-driver.ts");
  await fs.promises.writeFile(
    driver,
    `import * as fs from "node:fs";
import { registerGate } from ${JSON.stringify(fixture.gatePath)};
let handler;
let result;
let diagnostic;
try {
  registerGate({ on(name, value) { if (name === "tool_call") handler = value; } });
  result = await handler({ toolName: "bash", toolCallId: "fixture-call", input: { command: "echo hello" } }, ${fakeContext(root)});
} catch (error) {
  diagnostic = error instanceof Error ? error.message : String(error);
}
fs.writeFileSync(${JSON.stringify(output)}, JSON.stringify({ result, diagnostic }));
export default function() {}`,
  );
  const result = spawnSync(
    "pi",
    ["--no-extensions", "--extension", driver, "--list-models"],
    {
      env: testChildEnv({
        HOME: path.join(root, "isolated-home"),
        PI_CODING_AGENT_DIR: fixture.agentDir,
        PI_SECURITY_LOG_DIR: path.join(root, "logs"),
        PI_OFFLINE: "1",
      }),
      encoding: "utf8",
      timeout: 30_000,
    },
  );
  return {
    status: result.status,
    output: fs.existsSync(output)
      ? JSON.parse(await fs.promises.readFile(output, "utf8"))
      : undefined,
    diagnostic: `${result.stderr}\n${result.stdout}`,
  };
}

function fakeContext(cwd) {
  return `{
    cwd: ${JSON.stringify(cwd)},
    hasUI: false,
    signal: new AbortController().signal,
    ui: { notify() {} },
    sessionManager: { getEntries() { return []; } },
  }`;
}

test("security gate reports a bounded gate/runtime contract mismatch before registration", async (t) => {
  const validRoot = await fs.promises.mkdtemp(
    path.join(os.tmpdir(), "pi-security-gate-contract-valid-"),
  );
  const mixedRoot = await fs.promises.mkdtemp(
    path.join(os.tmpdir(), "pi-security-gate-contract-mixed-"),
  );
  t.after(() => fs.promises.rm(validRoot, { recursive: true, force: true }));
  t.after(() => fs.promises.rm(mixedRoot, { recursive: true, force: true }));

  const valid = await createGateFixture(validRoot);
  await fs.promises.copyFile(RUNTIME_PATH, valid.runtimePath);
  const validResult = await runFixtureLoader(validRoot, valid);
  assert.equal(validResult.status, 0, validResult.diagnostic);
  assert.equal(validResult.output?.result?.block, true);

  const mixed = await createGateFixture(mixedRoot);
  await fs.promises.writeFile(
    mixed.runtimePath,
    [
      'export const DEFAULT_PROJECT_ID = "legacy-python";',
      'export const PROJECT_ROOT = "/legacy/Tools/pyenvs";',
      'export function describeProject() { return { id: "legacy-python", path: PROJECT_ROOT }; }',
      "",
    ].join("\n"),
  );
  const mixedResult = await runFixtureLoader(mixedRoot, mixed);
  assert.equal(mixedResult.status, 0, mixedResult.diagnostic);
  assert.equal(mixedResult.output?.result, undefined);
  assert.match(
    mixedResult.output?.diagnostic ?? "",
    /Python gate\/runtime compatibility check failed/,
  );
  assert.match(mixedResult.output?.diagnostic ?? "", /missing pythonProjectHome:function/);
  assert.match(
    mixedResult.output?.diagnostic ?? "",
    /gate\.ts and python-repl\/runtime\.mjs as a matched source pair/,
  );
});

test("security gate loads rules and logs from the configured agent directory", async (t) => {
  const root = await fs.promises.mkdtemp(
    path.join(os.tmpdir(), "pi-security-gate-path-"),
  );
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }));
  const agentDir = path.join(root, "agent");
  await fs.promises.mkdir(agentDir, { recursive: true });
  await fs.promises.writeFile(
    path.join(agentDir, "security-rules.toml"),
    '[[bash]]\nname = "deny-echo"\ncmd = "echo"\ndecision = "deny"\nreason = "blocked by configured rule"\n',
  );
  const output = path.join(root, "result.json");

  await runDriver(
    root,
    `import * as fs from "node:fs";
import { registerGate } from ${JSON.stringify(GATE_PATH)};
let handler;
registerGate({ on(name, value) { if (name === "tool_call") handler = value; } });
const result = await handler({ toolName: "bash", input: { command: "echo hello" } }, ${fakeContext(root)});
fs.writeFileSync(${JSON.stringify(output)}, JSON.stringify(result));
export default function() {}`,
  );

  const result = JSON.parse(await fs.promises.readFile(output, "utf8"));
  assert.equal(result.block, true);
  assert.match(result.reason, /configured rule/);
  const log = await fs.promises.readFile(
    path.join(agentDir, "logs", "security.log"),
    "utf8",
  );
  assert.match(log, /deny-echo/);
  assert.equal(
    fs.existsSync(
      path.join(root, "isolated-home", ".pi", "agent", "security-rules.toml"),
    ),
    false,
  );
});

test("interactive Python confirmation displays complete long source", async (t) => {
  const root = await fs.promises.mkdtemp(
    path.join(os.tmpdir(), "pi-security-python-confirmation-"),
  );
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }));
  const agentDir = path.join(root, "agent");
  await fs.promises.mkdir(agentDir, { recursive: true });
  await fs.promises.copyFile(
    path.join(SECURITY_ROOT, "../../security-rules.toml"),
    path.join(agentDir, "security-rules.toml"),
  );
  const output = path.join(root, "result.json");
  const source = `value = ${JSON.stringify("x".repeat(20_000))}`;

  await runDriver(
    root,
    `import * as fs from "node:fs";
import { registerGate } from ${JSON.stringify(GATE_PATH)};
let handler;
let confirmation = "";
registerGate({ on(name, value) { if (name === "tool_call") handler = value; } });
const source = ${JSON.stringify(source)};
const ctx = {
  cwd: ${JSON.stringify(root)},
  hasUI: true,
  signal: new AbortController().signal,
  ui: { theme: { bold: value => value, fg: (_color, value) => value }, notify() {}, async confirm(_title, message) { confirmation = message; return false; } },
  sessionManager: { getEntries() { return []; } },
};
const result = await handler({ toolName: "python", input: { action: "exec", command: source } }, ctx);
fs.writeFileSync(${JSON.stringify(output)}, JSON.stringify({ result, sourceIncluded: confirmation.includes(source), confirmationLength: confirmation.length }));
export default function() {}`,
    { PI_MULTI_AGENT_ROLE: "" },
  );

  const result = JSON.parse(await fs.promises.readFile(output, "utf8"));
  assert.equal(result.result.block, true);
  assert.equal(result.sourceIncluded, true);
  assert.ok(result.confirmationLength > source.length);
});

test("delegated Python rejects before approval and shares the runtime policy root", async (t) => {
  const root = await fs.promises.mkdtemp(
    path.join(os.tmpdir(), "pi-security-python-delegated-"),
  );
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }));
  const agentDir = path.join(root, "agent");
  const approvalDir = path.join(root, "approvals");
  await fs.promises.mkdir(agentDir, { recursive: true });
  await fs.promises.mkdir(approvalDir, { recursive: true });
  await fs.promises.copyFile(
    path.join(SECURITY_ROOT, "../../security-rules.toml"),
    path.join(agentDir, "security-rules.toml"),
  );
  const output = path.join(root, "result.json");
  const policyHome = process.env.PI_SECURITY_POLICY_HOME || os.homedir();
  const source = `value = ${JSON.stringify("x".repeat(20_000))}`;

  await runDriver(
    root,
    `import * as fs from "node:fs";
import { registerGate } from ${JSON.stringify(GATE_PATH)};
import { PythonKernel } from ${JSON.stringify(RUNTIME_PATH)};
const approvalDir = ${JSON.stringify(approvalDir)};
const source = ${JSON.stringify(source)};
let handler;
registerGate({ on(name, value) { if (name === "tool_call") handler = value; } });
const result = await handler({ toolName: "python", input: { action: "exec", project: "pi-python-repl", command: source } }, ${fakeContext(root)});
const status = new PythonKernel().status();
const requests = fs.readdirSync(approvalDir).filter((name) => name.endsWith(".request.json"));
fs.writeFileSync(${JSON.stringify(output)}, JSON.stringify({ result, status, requests }));
export default function() {}`,
    {
      PI_MULTI_AGENT_JOB_ID: "python-approval-job",
      PI_MULTI_AGENT_ROLE: "implementer",
      PI_SECURITY_APPROVAL_DIR: approvalDir,
      PI_SECURITY_LOG_DIR: path.join(root, "job-security-logs"),
      PI_SECURITY_POLICY_HOME: policyHome,
    },
  );

  const result = JSON.parse(await fs.promises.readFile(output, "utf8"));
  const expectedProject = path.join(policyHome, "Tools", "pyenvs", "pi-python-repl");
  assert.equal(result.result.block, true);
  assert.match(result.result.reason, /not enabled for delegated agents/);
  assert.match(result.result.reason, new RegExp(expectedProject.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.equal(result.status.project, expectedProject);
  assert.deepEqual(result.requests, []);
  const log = await fs.promises.readFile(
    path.join(root, "job-security-logs", "security.log"),
    "utf8",
  );
  assert.match(log, /auto-blocked/);
  assert.doesNotMatch(log, /parent-approved/);
});

test("headless implementer ask waits for a bound parent response", async (t) => {
  const root = await fs.promises.mkdtemp(
    path.join(os.tmpdir(), "pi-security-gate-approval-"),
  );
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }));
  const agentDir = path.join(root, "agent");
  const approvalDir = path.join(root, "approvals");
  await fs.promises.mkdir(agentDir, { recursive: true });
  await fs.promises.mkdir(approvalDir, { recursive: true });
  await fs.promises.writeFile(
    path.join(agentDir, "security-rules.toml"),
    '[[bash]]\nname = "ask-echo"\ncmd = "echo"\ndecision = "ask"\nreason = "confirm echo"\n',
  );
  const output = path.join(root, "result.json");

  await runDriver(
    root,
    `import * as fs from "node:fs";
import { registerGate } from ${JSON.stringify(GATE_PATH)};
import { listPendingApprovals, resolveApprovalRequest } from ${JSON.stringify(APPROVAL_PATH)};
const approvalDir = ${JSON.stringify(approvalDir)};
let handler;
registerGate({ on(name, value) { if (name === "tool_call") handler = value; } });
const observed = new Promise((resolve, reject) => {
  const watcher = fs.watch(approvalDir, (_event, file) => {
    if (file?.toString().endsWith(".request.json")) { watcher.close(); resolve(); }
  });
  watcher.on("error", reject);
});
const pendingResult = handler({ toolName: "bash", input: { command: "echo hello" } }, ${fakeContext(root)});
await observed;
const [request] = await listPendingApprovals(approvalDir);
await resolveApprovalRequest(approvalDir, request.id, request.jobId, "allow");
const result = await pendingResult;
fs.writeFileSync(${JSON.stringify(output)}, JSON.stringify({ result: result ?? null, pending: await listPendingApprovals(approvalDir) }));
export default function() {}`,
    {
      PI_MULTI_AGENT_JOB_ID: "job-approval",
      PI_MULTI_AGENT_ROLE: "implementer",
      PI_SECURITY_APPROVAL_DIR: approvalDir,
      PI_SECURITY_LOG_DIR: path.join(root, "job-security-logs"),
      PI_SECURITY_POLICY_HOME: "/home/original-user",
    },
  );

  const result = JSON.parse(await fs.promises.readFile(output, "utf8"));
  assert.equal(result.result, null);
  assert.deepEqual(result.pending, []);
  const log = await fs.promises.readFile(
    path.join(root, "job-security-logs", "security.log"),
    "utf8",
  );
  assert.match(log, /parent-approved/);
});

test("delegated non-implementer ask refuses even when RPC reports hasUI", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-security-delegated-ui-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "agent"), { recursive: true });
  fs.writeFileSync(path.join(root, "agent", "security-rules.toml"), '[[bash]]\nname = "ask-echo"\ncmd = "echo"\ndecision = "ask"\nreason = "confirm echo"\n');
  const output = path.join(root, "result.json");
  await runDriver(root, `
import fs from 'node:fs';
import { registerGate } from ${JSON.stringify(GATE_PATH)};
let handler, asked = 0;
registerGate({ on(name, value) { if (name === 'tool_call') handler = value; } });
const results = [];
for (const role of ['scout', 'reviewer', 'feasibility']) {
  process.env.PI_MULTI_AGENT_ROLE = role;
  results.push(await handler({ toolName: 'bash', input: { command: 'echo hello' } }, {
    ...${fakeContext(root)}, hasUI: true, ui: { notify() {}, async confirm() { asked++; return true; } },
  }));
}
fs.writeFileSync(${JSON.stringify(output)}, JSON.stringify({ results, asked }));
export default function() {}
`, { PI_MULTI_AGENT_JOB_ID: "delegated-ui", PI_SECURITY_APPROVAL_DIR: "" });
  const result = JSON.parse(fs.readFileSync(output, "utf8"));
  assert.equal(result.asked, 0);
  assert.equal(result.results.length, 3);
  assert(result.results.every(item => item.block === true));
});

test("preference hints preserve the existing tool result and never override protected rules", async (t) => {
  const root = await fs.promises.mkdtemp(
    path.join(os.tmpdir(), "pi-security-hint-"),
  );
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }));
  const agentDir = path.join(root, "agent");
  await fs.promises.mkdir(agentDir, { recursive: true });
  await fs.promises.copyFile(
    path.join(SECURITY_ROOT, "../../security-rules.toml"),
    path.join(agentDir, "security-rules.toml"),
  );
  const output = path.join(root, "result.json");

  await runDriver(
    root,
    `import * as fs from "node:fs";
import { registerGate } from ${JSON.stringify(GATE_PATH)};
const handlers = {};
registerGate({ on(name, value) { handlers[name] = value; } });
const ctx = ${fakeContext(root)};
const hintCall = await handlers.tool_call({ toolName: "bash", toolCallId: "hint-call", input: { command: "grep needle src" } }, ctx);
const original = [{ type: "text", text: "original tool output" }];
const hintResult = await handlers.tool_result({
  toolName: "bash",
  toolCallId: "hint-call",
  input: { command: "grep needle src" },
  content: original,
  structuredContent: { preserved: true },
  isError: true,
  usage: { input: 1, output: 2 },
});
fs.appendFileSync(${JSON.stringify(path.join(agentDir, "security-rules.toml"))}, "\\n[[bash]]\\nname = \\\"log-after-hint\\\"\\ncmd = \\\"grep\\\"\\ndecision = \\\"log\\\"\\nreason = \\\"record grep\\\"\\n");
const logCall = await handlers.tool_call({ toolName: "bash", toolCallId: "log-call", input: { command: "grep other src" } }, ctx);
const logResult = await handlers.tool_result({
  toolName: "bash",
  toolCallId: "log-call",
  input: { command: "grep other src" },
  content: original,
  structuredContent: { preserved: true },
  isError: false,
});
const dotenvGrep = await handlers.tool_call({ toolName: "bash", toolCallId: "dotenv-grep", input: { command: "grep needle .env" } }, ctx);
const dotenvFind = await handlers.tool_call({ toolName: "bash", toolCallId: "dotenv-find", input: { command: "find . -name .env" } }, ctx);
const replace = await handlers.tool_call({ toolName: "bash", toolCallId: "replace", input: { command: "rg -r replacement needle src" } }, ctx);
const terminalResult = await handlers.tool_result({
  toolName: "bash",
  toolCallId: "dotenv-grep",
  input: { command: "grep needle .env" },
  content: original,
  structuredContent: { preserved: true },
  isError: false,
});
fs.writeFileSync(${JSON.stringify(output)}, JSON.stringify({
  hintCall: hintCall ?? null,
  hintResult,
  original,
  logCall: logCall ?? null,
  logResult: logResult ?? null,
  dotenvGrep,
  dotenvFind,
  replace,
  terminalResult: terminalResult ?? null,
  registeredEvents: Object.keys(handlers).sort(),
  hintResultKeys: Object.keys(hintResult).sort(),
}));
export default function() {}`,
    {
      PI_MULTI_AGENT_ROLE: "",
      PI_MULTI_AGENT_JOB_ID: "",
      PI_SECURITY_APPROVAL_DIR: "",
    },
  );

  const result = JSON.parse(await fs.promises.readFile(output, "utf8"));
  assert.equal(result.hintCall, null);
  assert.deepEqual(result.hintResult.content[0], result.original[0]);
  assert.match(result.hintResult.content[1].text, /Security advisory: Tool preference: use rg/);
  assert.deepEqual(result.hintResult.structuredContent, { preserved: true });
  assert.equal(result.hintResult.isError, true);
  assert.deepEqual(result.hintResultKeys, ["content", "isError", "structuredContent"]);
  assert.equal(result.logCall, null);
  assert.equal(result.logResult, null);
  assert.equal(result.terminalResult, null);
  assert.equal(result.dotenvGrep.block, true);
  assert.match(result.dotenvGrep.reason, /\.env may contain secrets/);
  assert.equal(result.dotenvFind.block, true);
  assert.match(result.dotenvFind.reason, /\.env may contain secrets/);
  assert.equal(result.replace.block, true);
  assert.match(result.replace.reason, /rewrites matched text/);
  assert.deepEqual(result.registeredEvents, ["tool_call", "tool_result"]);
  const log = await fs.promises.readFile(
    path.join(agentDir, "logs", "security.log"),
    "utf8",
  );
  assert.match(log, /"action":"hint"/);
  assert.match(log, /log-after-hint/);
  assert.match(log, /"action":"blocked"/);
});
