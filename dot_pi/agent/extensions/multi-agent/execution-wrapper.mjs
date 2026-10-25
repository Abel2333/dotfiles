import { spawn } from "node:child_process";
import { constants } from "node:os";
import { processEvidence } from "./execution.mjs";
import { guardExecutionSession } from "./execution-guardian.mjs";
import { withControl, assertAdmission } from "./control.mjs";

const [dir, id] = process.argv.slice(2);
let executing = false;
let cancelled = false;
let shellExited = false;
let sendingResult = false;
const identity = processEvidence(process.pid);
const guardian = guardExecutionSession(identity, {
  canExit: () => !sendingResult && (!executing || shellExited),
  onQuiescent: () => process.exit(0),
});
function stop(signal) {
  cancelled = true;
  guardian.stop(signal);
}
process.on("SIGTERM", () => stop("SIGTERM"));
process.on("SIGINT", () => stop("SIGTERM"));
process.on("SIGUSR2", () => stop("SIGKILL"));
await withControl(dir, control => {
  const record = control?.executions.find(item => item.id === id);
  if (!record || record.phase !== "preparing") throw new Error("Missing execution intent");
  Object.assign(record, identity, { phase: "registered", guardian: true });
});

const check = guardian.check;
process.on("disconnect", () => {
  if (!executing) check();
});
process.on("message", async message => {
  if (message.type !== "execute" || executing) return;
  executing = true;
  try {
    await withControl(dir, control => {
      assertAdmission(dir);
      const record = control?.executions.find(item => item.id === id);
      if (cancelled || record?.phase !== "admitted") throw new Error("Managed execution cancelled before launch");
      const { shell, args, commandTransport } = message.shellConfig;
      const stdin = commandTransport === "stdin";
      const child = spawn(shell, stdin ? args : [...args, message.command], {
        cwd: process.cwd(), env: process.env, detached: false, stdio: [stdin ? "pipe" : "ignore", "inherit", "inherit"],
      });
      if (stdin) { child.stdin.on("error", () => {}); child.stdin.end(message.command); }
      child.once("error", () => finish(1));
      child.once("exit", (code, signal) => finish(code ?? 128 + (constants.signals[signal] ?? 0)));
    });
  } catch { finish(1); }
});
function finish(exitCode) {
  if (shellExited) return;
  shellExited = true;
  if (process.connected) {
    sendingResult = true;
    process.send({ type: "result", exitCode }, () => { sendingResult = false; check(); });
  }
  guardian.watch();
  check();
}
if (process.connected) process.send({ type: "ready" });
else check();
