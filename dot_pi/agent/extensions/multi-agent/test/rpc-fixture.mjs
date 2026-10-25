import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { testChildEnv } from "./child-env.mjs";
import { initializeMailbox, readMailbox, readRegularJson } from "../mailbox.mjs";
import { initializeControl } from "../control.mjs";
import { procStartToken, acquireLease, leaseReference } from "../lease.mjs";

const extension = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

/** Watch an explicit persisted handshake; timeout is only a failure bound, never an ordering proof. */
export function watchUntil(dir, check, timeout = 15000) {
  return new Promise((resolve, reject) => {
    let watcher;
    const timer = setTimeout(() => { watcher.close(); reject(new Error(`Handshake timed out in ${dir}`)); }, timeout);
    const inspect = () => {
      try {
        const value = check();
        if (value) { clearTimeout(timer); watcher.close(); resolve(value); }
      } catch (error) {
        if (!["ENOENT", "ERR_JSON_CHANGED"].includes(error.code) && !(error instanceof SyntaxError)) {
          clearTimeout(timer); watcher.close(); reject(error);
        }
      }
    };
    watcher = fs.watch(dir, inspect);
    inspect();
  });
}

/** Launch the production supervisor and installed Pi with an offline provider and explicitly gated read tool. */
export async function rpcFixture(t, options = {}) {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "pi-scout-rpc-"));
  const agentDir = path.join(root, "agent");
  const id = "rpc-scout";
  const jobDir = path.join(agentDir, "subagent-sessions", id);
  const sessionDir = path.join(jobDir, "sessions");
  fs.mkdirSync(sessionDir, { recursive: true });
  fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ retry: { enabled: false } }));
  if (options.setup) await options.setup(root);
  const provider = path.join(root, "provider.ts");
  if (options.approval) fs.writeFileSync(path.join(agentDir, "security-rules.toml"), '[[bash]]\nname = "ask-shell"\ncmd = "echo"\ndecision = "ask"\nreason = "test approval"\n');
  const configuration = JSON.stringify({ root, ...options });
  fs.writeFileSync(provider, `
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Type } from 'typebox';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import { registerGate } from ${JSON.stringify(path.join(extension, "../security/gate.ts"))};
const config = ${configuration};
const mark = (name, value = true) => fs.writeFileSync(path.join(config.root, name), JSON.stringify(value));
const wait = name => new Promise(resolve => {
  const file = path.join(config.root, name);
  const watcher = fs.watch(config.root, () => { if (fs.existsSync(file)) { watcher.close(); resolve(); } });
  if (fs.existsSync(file)) { watcher.close(); resolve(); }
});
export default function(pi) {
  if (config.approval) registerGate(pi);
  if (config.readiness) pi.on('session_start', async () => { mark('readiness-entered'); await wait('readiness-release'); });
  let calls = 0;
  pi.registerCommand('danger', { description: 'must never execute from a supplemental body', handler: async () => mark('slash-executed') });
  pi.on('input', async (event, ctx) => {
    if (config.preflight && event.text.startsWith('Task:')) { mark('input-entered'); await wait('input-release'); }
    if (config.ui && event.text.startsWith('Task:')) {
      const values = [await ctx.ui.confirm('Approve?', 'Never approve'), await ctx.ui.select('Pick', ['allow']), await ctx.ui.input('Input'), await ctx.ui.editor('Editor')];
      ctx.ui.notify('notification is not authority', 'info');
      mark('ui-result', { mode: ctx.mode, hasUI: ctx.hasUI, values });
    }
  });
  pi.on('input', async event => {
    if (!event.text.startsWith('Delegated scout supplemental')) return;
    if (event.text.includes('DELAY')) { mark('input-entered'); await wait('input-release'); }
    if (event.text.includes('HANDLE')) return { action: 'handled' };
    if (event.text.includes('TAMPER')) return { action: 'transform', text: event.text + ' extra content' };
    if (event.text.includes('TRANSFORM')) return { action: 'transform', text: 'changed by handler' };
    return { action: 'continue' };
  });
  pi.registerTool({ name: 'read', label: 'Gated read', description: 'Offline explicitly gated read', parameters: Type.Object({ path: Type.String() }),
    async execute(_id, _params, signal) {
      mark('tool-entered');
      if (config.cooperative) await new Promise(resolve => {
        if (signal?.aborted) { mark('tool-aborted'); resolve(); return; }
        signal?.addEventListener('abort', () => { mark('tool-aborted'); resolve(); }, { once: true });
      });
      else await wait('tool-release');
      return { content: [{ type: 'text', text: 'gate released' }], details: {} };
    }
  });
  pi.registerProvider('fixture', { api: 'openai-completions', baseUrl: 'https://offline.invalid', apiKey: 'offline-fixture',
    models: [{ id: 'exact', name: 'Exact', reasoning: false, input: ['text'], contextWindow: 128000, maxTokens: 1024, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
    streamSimple(model, context) {
      const call = ++calls;
      mark('context-' + call, context);
      const stream = createAssistantMessageEventStream();
      void (async () => {
        const message = { role: 'assistant', content: [], api: model.api, provider: model.provider, model: model.id, timestamp: call, stopReason: 'pending',
          usage: { input: 7, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 9, cost: { total: 0 } } };
        stream.push({ type: 'start', partial: message });
        if (call === 1 && !config.noTool) {
          message.content = [{ type: 'toolCall', id: 'gate', name: config.bash ? 'bash' : 'read', arguments: config.bash ? { command: config.bash } : { path: path.join(config.root, 'reference') } }];
          message.stopReason = 'toolUse';
          stream.push({ type: 'done', reason: 'toolUse', message });
        } else {
          if (config.holdResponse && call === 2) await wait('response-release');
          if (config.failure && call >= 2) {
            message.stopReason = config.failure;
            message.errorMessage = 'offline failure';
            stream.push({ type: 'error', reason: config.failure, error: message });
          } else {
            message.content = [{ type: 'text', text: 'answer ' + call + ' \\u{1f600}' }];
            stream.push({ type: 'text_start', contentIndex: 0, partial: message });
            stream.push({ type: 'text_delta', contentIndex: 0, delta: message.content[0].text, partial: message });
            if (config.holdAfterDelta) { mark('delta-sent'); await wait('delta-release'); }
            stream.push({ type: 'text_end', contentIndex: 0, content: message.content[0].text, partial: message });
            message.stopReason = 'stop'; stream.push({ type: 'done', reason: 'stop', message });
          }
        }
        stream.end();
      })();
      return stream;
    }
  });
}
`);
  const now = "2026-01-01T00:00:00.000Z";
  const role = options.role ?? "scout";
  const mode = options.mode ?? (role === "implementer" ? "project" : "research");
  const job = { version: 1, id, agent: role, mode, model: "fixture/exact", task: "Read reference", state: "queued",
    ...(options.control ? { interruptCapability: 1 } : {}),
    transport: "rpc", cwd: root, sourceRoot: root, jobDir, sessionDir, createdAt: now, updatedAt: now };
  if (options.lease) {
    const lease = await acquireLease(path.join(root, "writer.lock"), { name: "test-writer", jobId: id });
    job.leases = [leaseReference(lease)];
  }
  fs.writeFileSync(path.join(jobDir, "job.json"), JSON.stringify(job));
  fs.writeFileSync(path.join(jobDir, "live.json"), JSON.stringify({ jobId: id, state: "queued", updatedAt: now, lastEventAt: now, activitySeq: 0,
    activity: "queued", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 } }));
  initializeMailbox(jobDir, id);
  if (options.control) initializeControl(jobDir, id);
  const env = testChildEnv({ PI_OFFLINE: "1", PI_CODING_AGENT_DIR: agentDir, PI_MULTI_AGENT_ROLE: role, PI_MULTI_AGENT_MODE: mode,
    PI_MULTI_AGENT_CONTROL_DIR: options.control ? jobDir : "", PI_SECURITY_APPROVAL_DIR: role === "implementer" ? path.join(jobDir, "approvals") : "", PI_SECURITY_LOG_DIR: path.join(jobDir, "security-logs"),
    PI_MULTI_AGENT_JOB_ID: id, PI_MULTI_AGENT_SOURCE_ROOT: root, PI_MULTI_AGENT_WRITABLE_ROOT: mode === "project" || mode === "scratch" ? root : "", PI_MULTI_AGENT_RUNTIME_ROOT: path.join(jobDir, "runtime"), PI_MULTI_AGENT_GOAL_CONTEXT_PATH: "", PI_MULTI_AGENT_FOLLOWUP: "" });
  fs.writeFileSync(path.join(jobDir, "launch.json"), JSON.stringify({ jobId: id, transport: "rpc", initialPrompt: "Task: Read reference", command: "pi",
    args: ["--mode", "rpc", "--session-dir", sessionDir, "--session-id", id, "--provider", "fixture", "--model", "exact", "--thinking", "off", "--tools", options.bash ? "bash,read" : "read",
      "--no-extensions", "--extension", provider, "--extension", path.join(extension, "child-guard.ts"), "--no-skills", "--no-prompt-templates", "--no-context-files", "--no-mcp"], cwd: root, env }));
  const supervisor = spawn(process.execPath, [path.join(extension, "supervisor.mjs"), jobDir], { detached: true, stdio: ["ignore", "pipe", "pipe"] });
  let logs = "";
  supervisor.stdout.on("data", chunk => { logs += chunk; });
  supervisor.stderr.on("data", chunk => { logs += chunk; });
  const closed = new Promise(resolve => supervisor.once("close", code => resolve(code)));
  t.after(async () => {
    if (t.signal.aborted) {
      const evidence = {};
      for (const name of ["job.json", "control.json", "process.json", "stderr.log"]) {
        try { evidence[name] = fs.readFileSync(path.join(jobDir, name), "utf8"); } catch {}
      }
      t.diagnostic(JSON.stringify({ supervisor: logs, evidence }));
    }
    try {
      if (options.control) {
        const { signalManagedExecutions } = await import("../execution.mjs");
        signalManagedExecutions(job, "SIGKILL");
      }
      const record = readRegularJson(path.join(jobDir, "process.json"));
      if (record.childPid && procStartToken(record.childPid) === record.childStartToken) {
        try { process.kill(-record.childPid, "SIGKILL"); } catch {}
      }
    } catch {}
    if (supervisor.exitCode === null && supervisor.signalCode === null) supervisor.kill("SIGKILL");
    await closed;
    await fs.promises.rm(root, { recursive: true, force: true });
  });
  fs.writeFileSync(path.join(jobDir, "process.json"), JSON.stringify({ jobId: id, supervisorPid: supervisor.pid, supervisorStartToken: procStartToken(supervisor.pid), phase: "supervisor", updatedAt: now }));
  if (options.ready !== false) fs.writeFileSync(path.join(jobDir, "launch.ready"), "ready\n");
  return { root, jobDir, agentDir, supervisor, closed, env,
    ready: () => fs.writeFileSync(path.join(jobDir, "launch.ready"), "ready\n"),
    mark: name => fs.writeFileSync(path.join(root, name), "true"),
    wait: name => watchUntil(root, () => fs.existsSync(path.join(root, name)) && readRegularJson(path.join(root, name))).catch(error => {
      throw new Error(`${name}: ${error.message}; job=${fs.readFileSync(path.join(jobDir, "job.json"), "utf8")}; live=${fs.readFileSync(path.join(jobDir, "live.json"), "utf8")}; control=${options.control ? fs.readFileSync(path.join(jobDir, "control.json"), "utf8") : "legacy"}; supervisor=${logs}; stderr=${fs.existsSync(path.join(jobDir, "stderr.log")) ? fs.readFileSync(path.join(jobDir, "stderr.log"), "utf8") : ""}`);
    }),
    ledger: () => readMailbox(jobDir),
    receipt: (id, predicate) => watchUntil(jobDir, () => { const item = readMailbox(jobDir).messages.find(item => item.messageId === id); return item && predicate(item) && item; }),
    logs: () => logs,
    job: () => readRegularJson(path.join(jobDir, "job.json")),
  };
}
