import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { truncateHead } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import { Type, type Static } from "typebox";
import { PythonKernel } from "./runtime.mjs";

const parameters = Type.Object({
  action: StringEnum(["exec", "status", "reset"] as const),
  project: Type.Optional(Type.String({ description: "Registered Python environment ID (default pi-python-repl); never a filesystem path.", maxLength: 128 })),
  command: Type.Optional(Type.String({ description: "Python source for exec; globals persist between calls.", maxLength: 100000 })),
  timeout: Type.Optional(Type.Number({ description: "Execution deadline in seconds, including startup (default 30).", minimum: 1, maximum: 600 })),
});

/** Input contract for the python tool; command is required only for exec. */
export type PythonInput = Static<typeof parameters>;

function bounded(text: string): string {
  const result = truncateHead(text, { maxBytes: 48 * 1024, maxLines: 1950 });
  return result.content + (result.truncated ? "\n[Output truncated; excess discarded. Narrow the query or explicitly save results.]" : "");
}

/** Register a lazy, session-scoped uv Python tool and its cleanup hooks. */
export default function pythonRepl(pi: ExtensionAPI, kernelOptions: Record<string, unknown> = {}): void {
  const kernel = new PythonKernel(kernelOptions);
  let sessionId: string | undefined;
  let notice = "Python memory is not restored from chat history. Use python status to inspect the live kernel.";

  const resetLifecycle = async (reason: string) => {
    await kernel.reset(reason);
    kernel.selectDefaultProject();
  };

  pi.on("session_shutdown", async () => { await resetLifecycle("Session ended or reloaded."); });
  pi.on("session_tree", async () => {
    await resetLifecycle("Session branch changed.");
    notice = kernel.status().reason;
  });
  pi.on("session_compact", () => {
    notice = "Context was compacted. Python memory has not been reset; use python status before relying on old variables.";
  });
  pi.on("before_agent_start", () => {
    if (!notice) return;
    const content = notice;
    notice = "";
    return { message: { customType: "python-repl-state", content, display: false } };
  });

  pi.registerTool({
    name: "python",
    label: "Python",
    description: "Execute Python with persistent globals in a registered uv project under ~/Tools/pyenvs. project is an environment ID, not a path; it defaults to pi-python-repl. Actions: exec, status, reset. Changing project clears globals, imports, _, history and cwd before lazy startup. Returns stdout, stderr, final expression and PNGs. Matplotlib figures are returned and closed automatically; display_png(path_or_bytes) attaches a PNG. Text is bounded to 50 KiB/2000 lines (excess discarded); at most four PNGs, 1 MiB each and 4096 pixels per side. Timeout/cancellation/reset/branch change clears memory, but does not undo files or external effects. No stdin interaction, notebook magics, or top-level await. Execution uses the existing security confirmation gate; this is local code execution, not a sandbox.",
    promptSnippet: "Run Python with persistent variables, return plots, inspect or reset the kernel",
    promptGuidelines: [
      "Use python for iterative calculations and data exploration; use python status after compaction or whenever variable state is uncertain.",
      "project is a registered environment ID under ~/Tools/pyenvs, never a path. Omitting project selects pi-python-repl; when another project is active, specify its ID explicitly to avoid an implicit switch.",
      "Python executes with local user permissions. Apply the same file, network, secret and approval rules as bash; never use python to bypass a denied tool action or protected path.",
      "Serialize python calls and other tools that write the same files. Do not start background threads/processes in python; extract reusable work into scripts. Python globals are discarded on reset, timeout, cancellation, reload, session changes and tree navigation.",
    ],
    parameters,
    executionMode: "sequential",
    async execute(_id, params, signal, _onUpdate, ctx) {
      if (params.action === "exec" && process.env.PI_MULTI_AGENT_ROLE) {
        throw new Error("Python execution is not enabled for delegated agents: their workspace boundaries cannot be enforced for arbitrary Python.");
      }
      const currentSession = ctx.sessionManager.getSessionId();
      if (sessionId !== undefined && sessionId !== currentSession) await resetLifecycle("Session identity changed.");
      sessionId = currentSession;
      if (params.action === "exec") {
        const result = await kernel.exec(params.command ?? "", { project: params.project, cwd: ctx.cwd, timeout: params.timeout, signal });
        const text = bounded([
          `Execution ${result.execution}: ${result.error ? `failed (${result.error}); partial changes remain` : "ok"}`,
          ...(result.stdout ? [`stdout:\n${result.stdout}`] : []),
          ...(result.stderr ? [`stderr:\n${result.stderr}`] : []),
          ...(result.value ? [`result:\n${result.value}`] : []),
          ...(result.images.length ? [`${result.images.length} PNG image(s) attached.`] : []),
        ].join("\n\n"));
        if (result.error) throw new Error(text);
        const content: (TextContent | ImageContent)[] = [
          { type: "text", text },
          ...result.images.map((data: string): ImageContent => ({ type: "image", mimeType: "image/png", data })),
        ];
        return { content, details: { execution: result.execution, generation: kernel.status().generation, projectId: kernel.status().projectId, project: kernel.status().project, truncated: result.truncated } };
      }
      const switched = await kernel.selectProject(params.project, { requireEnvironment: params.project !== undefined });
      if (params.action === "reset" && !switched) await kernel.reset();
      const status = kernel.status();
      return { content: [{ type: "text", text: bounded(JSON.stringify(status, null, 2)) }], details: status };
    },
  });
}
