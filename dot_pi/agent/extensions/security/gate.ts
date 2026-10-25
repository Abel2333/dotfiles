/**
 * Permission gate: evaluate tool calls against the TOML rules file and
 * enforce deny / ask / log decisions and non-blocking same-turn hints.
 *
 * Policy:
 * - rules file missing        -> allow silently (fail open)
 * - rules file parse failure  -> allow, but notify: a silently dead guard is
 *   worse than a noisy one
 * - engine error              -> allow, notify
 * - deny                      -> block; reason is fed back to the model
 * - ask                       -> interactive confirmation, or a bounded
 *                                parent-session relay for implementer jobs;
 *                                otherwise deny
 * - log                       -> allow; audit log + notice
 * - hint                      -> allow; append an audited same-turn advisory
 *                                to the completed tool result
 *
 * The rules file is re-read on every tool call: edits take effect without
 * reloading the extension.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readControl } from "../multi-agent/control.mjs";
import { createApprovalRequest, waitForApprovalResponse } from "./approval";
import { evaluate, type MatchedRule } from "./engine/evaluate";
import { parseRules, type RulesConfig } from "./engine/rules";
import { writeLog } from "./logger";
import * as pythonRuntime from "../python-repl/runtime.mjs";
import { requirePythonRuntimeContract } from "./python-runtime-contract.mjs";

const RULES_PATH = join(getAgentDir(), "security-rules.toml");
const MAX_PENDING_HINTS = 256;

type PythonRuntime = {
	DEFAULT_PROJECT_ID: string;
	describeProject(projectId?: string, options?: { projectsRoot?: string }): { path: string };
	PROJECT_ROOT: string;
	pythonProjectHome(environment?: NodeJS.ProcessEnv): string;
};

type PendingHint = Pick<MatchedRule, "name" | "reason">;

function rememberHint(
	pendingHints: Map<string, PendingHint>,
	toolCallId: string,
	hint: PendingHint,
): void {
	if (!pendingHints.has(toolCallId) && pendingHints.size >= MAX_PENDING_HINTS) {
		const oldest = pendingHints.keys().next().value;
		if (typeof oldest === "string") pendingHints.delete(oldest);
	}
	pendingHints.set(toolCallId, hint);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function pythonProjectDisplay(
	toolName: string,
	input: unknown,
	runtime: PythonRuntime,
): { id: string; path?: string; label: string } | undefined {
	if (toolName !== "python" || !isRecord(input) || input.action !== "exec") return undefined;
	const rawId = input.project === undefined ? runtime.DEFAULT_PROJECT_ID : input.project;
	const id = typeof rawId === "string" ? rawId : "<invalid>";
	try {
		const project = runtime.describeProject(id, { projectsRoot: runtime.PROJECT_ROOT });
		return { id, path: project.path, label: `${id} (${project.path})` };
	} catch {
		return { id, label: `${id} (unregistered)` };
	}
}

function isDelegatedPythonExec(toolName: string, input: unknown): boolean {
	return toolName === "python" && isRecord(input) && input.action === "exec" &&
		typeof process.env.PI_MULTI_AGENT_ROLE === "string" && process.env.PI_MULTI_AGENT_ROLE.trim() !== "";
}

/** Collect the model's most recent explanation text for display in ask dialogs. */
function getModelReasoning(ctx: ExtensionContext): string {
	const entries = ctx.sessionManager.getEntries();

	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (entry.type !== "message" || !entry.message) continue;
		if (entry.message.role !== "assistant") continue;

		const content = entry.message.content;
		if (!Array.isArray(content)) continue;

		const textParts: string[] = [];
		for (const block of content) {
			if (block.type === "text" && block.text && block.text.trim()) {
				textParts.push(block.text.trim());
			}
		}
		if (textParts.length > 0) {
			const combined = textParts.join("\n\n");
			return combined.length > 300 ? combined.slice(0, 300) + "..." : combined;
		}

		for (const block of content) {
			if (block.type === "thinking" && block.thinking && block.thinking.trim()) {
				const thinking = block.thinking.trim();
				return thinking.length > 300 ? "(from thinking) " + thinking.slice(0, 300) + "..." : "(from thinking) " + thinking;
			}
		}

		return "(no explanation provided)";
	}

	return "(no explanation provided)";
}

async function handleToolCall(
	toolName: string,
	input: unknown,
	ctx: ExtensionContext,
	toolCallId: string,
	pendingHints: Map<string, PendingHint>,
	runtime: PythonRuntime,
	policyHome: string,
): Promise<{ block: true; reason: string } | undefined> {
	let text: string;
	try {
		text = readFileSync(RULES_PATH, "utf8");
	} catch {
		return undefined; // no rules file -> guard disabled, fail open
	}

	let config: RulesConfig;
	try {
		config = parseRules(text);
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		if (ctx.hasUI) {
			ctx.ui.notify(`security-gate: rules parse failed, allowed (fix ${RULES_PATH}): ${msg}`, "warning");
		}
		writeLog({
			timestamp: new Date().toISOString(),
			module: "gate",
			action: "allowed",
			tool: toolName,
			reason: `rules parse error: ${msg}`,
			userChoice: "auto-approved",
		});
		return undefined;
	}

	let matched: MatchedRule | null;
	try {
		matched = evaluate(config, toolName, input, { cwd: ctx.cwd, home: policyHome });
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		if (ctx.hasUI) {
			ctx.ui.notify(`security-gate: engine error, allowed: ${msg}`, "warning");
		}
		return undefined;
	}
	if (!matched) return undefined;

	const command = isRecord(input) && typeof input.command === "string" ? input.command : undefined;
	const filePath = isRecord(input) && typeof input.path === "string" ? input.path : undefined;
	const pythonProject = pythonProjectDisplay(toolName, input, runtime);
	const reason = matched.reason || matched.name;
	const auditReason = pythonProject
		? `${reason} [project=${pythonProject.id}; path=${pythonProject.path ?? "unregistered"}]`
		: reason;
	const baseLog = {
		timestamp: new Date().toISOString(),
		module: "gate" as const,
		tool: toolName,
		command,
		path: pythonProject?.path ?? filePath,
	};

	if (matched.decision === "hint") {
		rememberHint(pendingHints, toolCallId, {
			name: matched.name,
			reason: auditReason,
		});
		writeLog({
			...baseLog,
			action: "hint",
			reason: `${matched.name}: ${auditReason}`,
			userChoice: "advisory",
		});
		return undefined;
	}

	if (isDelegatedPythonExec(toolName, input)) {
		const delegatedReason = `${auditReason} (Python execution is not enabled for delegated agents.)`;
		writeLog({ ...baseLog, action: "blocked", reason: `${matched.name}: ${delegatedReason}`, userChoice: "auto-blocked" });
		return { block: true, reason: delegatedReason };
	}

	if (matched.decision === "log") {
		writeLog({ ...baseLog, action: "allowed", reason: `${matched.name}: ${auditReason}`, userChoice: "auto-approved" });
		if (ctx.hasUI) {
			ctx.ui.notify(`${auditReason}: ${(command ?? matched.detail).slice(0, 60)}`, "warning");
		}
		return undefined;
	}

	if (matched.decision === "deny") {
		writeLog({ ...baseLog, action: "blocked", reason: `${matched.name}: ${auditReason}`, userChoice: "auto-blocked" });
		return { block: true, reason: auditReason };
	}

	// ask
	if (!ctx.hasUI || process.env.PI_MULTI_AGENT_ROLE) {
		const approvalRoot = process.env.PI_SECURITY_APPROVAL_DIR;
		const jobId = process.env.PI_MULTI_AGENT_JOB_ID;
		const role = process.env.PI_MULTI_AGENT_ROLE;
		if (approvalRoot && jobId && role === "implementer") {
			const controlDir = process.env.PI_MULTI_AGENT_CONTROL_DIR;
			if (controlDir && (approvalRoot !== join(controlDir, "approvals") || readControl(controlDir)?.jobId !== jobId)) {
				return { block: true, reason: "Delegated approval binding is invalid" };
			}
			const request = await createApprovalRequest(approvalRoot, {
				jobId,
				ruleName: matched.name,
				reason: auditReason,
				detail: pythonProject ? `${matched.detail}; project=${pythonProject.label}` : matched.detail,
				toolName,
				input,
				command,
				path: pythonProject?.path ?? filePath,
				explanation: getModelReasoning(ctx),
			});
			try {
				const response = await waitForApprovalResponse(approvalRoot, request, ctx.signal);
				const approved = response.decision === "allow";
				writeLog({
					...baseLog,
					action: approved ? "allowed" : "blocked",
					reason: `${matched.name}: ${auditReason}`,
					userChoice: approved ? "parent-approved" : "parent-denied",
				});
				if (approved) return undefined;
				return { block: true, reason: `Blocked by user. Rule: ${matched.name}. ${auditReason}` };
			} catch (error) {
				const approvalError = error instanceof Error ? error.message : String(error);
				writeLog({
					...baseLog,
					action: "blocked",
					reason: `${matched.name}: ${auditReason} (${approvalError})`,
					userChoice: "auto-blocked",
				});
				return { block: true, reason: `${auditReason} (${approvalError})` };
			}
		}

		writeLog({ ...baseLog, action: "blocked", reason: `${matched.name}: ${auditReason} (no UI)`, userChoice: "auto-blocked" });
		return { block: true, reason: `${auditReason} (no UI available for confirmation)` };
	}

	const theme = ctx.ui.theme;
	const confirmMessage = [
		`${theme.bold("Rule:")} ${matched.name}`,
		"",
		...(pythonProject ? [`${theme.bold("Project:")} ${pythonProject.label}`, ""] : []),
		...(command ? [`${theme.bold("Command:")} ${command}`, ""] : []),
		...(filePath ? [`${theme.bold("Path:")} ${filePath}`, ""] : []),
		`${theme.bold("Reason:")} ${theme.fg("warning", auditReason)}`,
		"",
		`${theme.bold("Model said:")} ${getModelReasoning(ctx)}`,
	].join("\n");

	const approved = await ctx.ui.confirm("Allow this action?", confirmMessage);

	writeLog({
		...baseLog,
		action: approved ? "allowed" : "blocked",
		reason: `${matched.name}: ${auditReason}`,
		userChoice: approved ? "yes" : "no",
	});

	if (!approved) {
		return { block: true, reason: `Blocked by user. Rule: ${matched.name}. ${auditReason}` };
	}
	return undefined;
}

export function registerGate(pi: ExtensionAPI): void {
	const runtime = requirePythonRuntimeContract(pythonRuntime) as PythonRuntime;
	const policyHome = runtime.pythonProjectHome();
	const pendingHints = new Map<string, PendingHint>();
	pi.on("tool_call", async (event, ctx) => {
		return handleToolCall(
			event.toolName,
			event.input,
			ctx,
			event.toolCallId,
			pendingHints,
			runtime,
			policyHome,
		);
	});
	pi.on("tool_result", (event) => {
		const hint = pendingHints.get(event.toolCallId);
		if (!hint) return undefined;
		pendingHints.delete(event.toolCallId);
		return {
			content: [
				...event.content,
				{
					type: "text" as const,
					text: `Security advisory: ${hint.reason || hint.name}`,
				},
			],
			structuredContent: event.structuredContent,
			isError: event.isError,
		};
	});
}
