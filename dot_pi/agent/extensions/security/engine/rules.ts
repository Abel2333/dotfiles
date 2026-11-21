/**
 * TOML rules file loading and validation.
 *
 * The rules file is the security boundary's configuration: a malformed rule
 * must produce a loud error (the caller fails open with a notice), never a
 * silently mis-parsed rule. Validation is therefore strict about field
 * types and decision values.
 *
 * Rule shapes (see security-rules.toml for the full annotated example):
 *
 *   [[bash]]  cmd, subcmd, any, all, args_re, args_glob, redirect_glob,
 *             path_outside, pipe_to, decision, reason, name
 *   [[tool]]  tool, where, decision, reason, name
 */

import { parse } from "../vendor/smol-toml/index.js";

export type Decision = "deny" | "ask" | "log" | "hint";

export interface BashRule {
	name: string;
	cmd?: string[];
	subcmd?: string[];
	/** OR: at least one token condition matches. */
	any?: string[][];
	/** AND of OR-groups: every group has at least one matching token. */
	all?: string[][];
	argsRe?: string[];
	argsGlob?: string[];
	redirectGlob?: string[];
	pathOutside?: string[];
	pipeTo?: string[];
	decision: Decision;
	reason: string;
}

export interface ToolRule {
	name: string;
	tool: string[];
	where?: Record<string, unknown>;
	decision: Decision;
	reason: string;
}

export interface RulesConfig {
	bash: BashRule[];
	tool: ToolRule[];
}

export class RulesConfigError extends Error {}

const BASH_FIELDS = [
	"name", "cmd", "subcmd", "any", "all", "args_re", "args_glob",
	"redirect_glob", "path_outside", "pipe_to", "decision", "reason",
];
const TOOL_FIELDS = ["name", "tool", "where", "decision", "reason"];
const STRING_MATCHERS = ["contains", "prefix", "suffix", "glob", "domain", "re"];

function isTable(value: unknown): value is Record<string, unknown> {
	if (typeof value !== "object" || value === null) return false;
	const prototype = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null;
}

function assertKnownFields(value: Record<string, unknown>, fields: string[], label: string): void {
	for (const key of Object.keys(value)) {
		if (!fields.includes(key)) throw new RulesConfigError(`${label}: unknown field "${key}"`);
	}
}

function asStringArray(value: unknown, field: string, ruleLabel: string): string[] | undefined {
	if (value === undefined) return undefined;
	if (typeof value === "string") return [value];
	if (Array.isArray(value) && value.every((v) => typeof v === "string")) return value as string[];
	throw new RulesConfigError(`${ruleLabel}: field "${field}" must be a string or array of strings`);
}

function validateRegexes(patterns: string[] | undefined, field: string, label: string): void {
	for (const [i, pattern] of (patterns ?? []).entries()) {
		try {
			new RegExp(pattern);
		} catch {
			throw new RulesConfigError(`${label}: field "${field}[${i}]" must be a valid regular expression`);
		}
	}
}

function validateMatcher(value: unknown, field: string, label: string): void {
	if (!isTable(value) || Object.keys(value).length === 0) {
		throw new RulesConfigError(`${label}: field "${field}" must be a nonempty matcher table`);
	}
	for (const [keyword, spec] of Object.entries(value)) {
		const operand = `${field}.${keyword}`;
		if (keyword === "not") {
			validateMatcher(spec, operand, label);
		} else if (keyword === "equals") {
			const values = Array.isArray(spec) ? spec : [spec];
			if (!values.every(item => ["string", "number", "boolean", "bigint"].includes(typeof item))) {
				throw new RulesConfigError(`${label}: field "${operand}" must be a scalar or array of scalars`);
			}
		} else if (STRING_MATCHERS.includes(keyword)) {
			const patterns = asStringArray(spec, operand, label);
			if (keyword === "re") validateRegexes(patterns, operand, label);
		} else {
			throw new RulesConfigError(`${label}: unknown matcher field "${operand}"`);
		}
	}
}

/** Normalize any/all condition groups: elements may be strings or string arrays. */
function asCondGroups(value: unknown, field: string, ruleLabel: string): string[][] | undefined {
	if (value === undefined) return undefined;
	if (!Array.isArray(value)) {
		throw new RulesConfigError(`${ruleLabel}: field "${field}" must be an array`);
	}
	return value.map((entry, i) => {
		if (typeof entry === "string") return [entry];
		if (Array.isArray(entry) && entry.every((v) => typeof v === "string")) return entry as string[];
		throw new RulesConfigError(`${ruleLabel}: field "${field}" entry ${i} must be a string or array of strings`);
	});
}

function asDecision(value: unknown, ruleLabel: string): Decision {
	if (value === "deny" || value === "ask" || value === "log" || value === "hint") return value;
	throw new RulesConfigError(`${ruleLabel}: decision must be "deny", "ask", "log", or "hint" (got ${JSON.stringify(value)})`);
}

function asReason(value: unknown, ruleLabel: string): string {
	if (value === undefined) return "";
	if (typeof value === "string") return value;
	throw new RulesConfigError(`${ruleLabel}: reason must be a string`);
}

function ruleLabel(kind: string, index: number, name: unknown): string {
	if (name !== undefined && typeof name !== "string") {
		throw new RulesConfigError(`${kind} rule #${index}: field "name" must be a string`);
	}
	return name ? `${kind} rule "${name}"` : `${kind} rule #${index}`;
}

function parseBashRule(raw: unknown, index: number): BashRule {
	if (!isTable(raw)) {
		throw new RulesConfigError(`bash rule #${index}: must be a table`);
	}
	const r = raw;
	const label = ruleLabel("bash", index, r.name);
	assertKnownFields(r, BASH_FIELDS, label);
	const argsRe = asStringArray(r.args_re, "args_re", label);
	validateRegexes(argsRe, "args_re", label);
	return {
		name: typeof r.name === "string" ? r.name : `bash#${index}`,
		cmd: asStringArray(r.cmd, "cmd", label),
		subcmd: asStringArray(r.subcmd, "subcmd", label),
		any: asCondGroups(r.any, "any", label),
		all: asCondGroups(r.all, "all", label),
		argsRe,
		argsGlob: asStringArray(r.args_glob, "args_glob", label),
		redirectGlob: asStringArray(r.redirect_glob, "redirect_glob", label),
		pathOutside: asStringArray(r.path_outside, "path_outside", label),
		pipeTo: asStringArray(r.pipe_to, "pipe_to", label),
		decision: asDecision(r.decision, label),
		reason: asReason(r.reason, label),
	};
}

function parseToolRule(raw: unknown, index: number): ToolRule {
	if (!isTable(raw)) {
		throw new RulesConfigError(`tool rule #${index}: must be a table`);
	}
	const r = raw;
	const label = ruleLabel("tool", index, r.name);
	assertKnownFields(r, TOOL_FIELDS, label);
	const { where } = r;
	if (where !== undefined) {
		if (!isTable(where)) throw new RulesConfigError(`${label}: field "where" must be a table`);
		for (const [field, matcher] of Object.entries(where)) {
			validateMatcher(matcher, `where.${field}`, label);
		}
	}
	const tool = asStringArray(r.tool, "tool", label);
	if (!tool) throw new RulesConfigError(`${label}: field "tool" is required`);
	return {
		name: typeof r.name === "string" ? r.name : `tool#${index}`,
		tool,
		where,
		decision: asDecision(r.decision, label),
		reason: asReason(r.reason, label),
	};
}

/** Parse and validate rules TOML text. Throws RulesConfigError on invalid content. */
export function parseRules(text: string): RulesConfig {
	let doc: unknown;
	try {
		doc = parse(text);
	} catch (err) {
		throw new RulesConfigError(`TOML parse error: ${err instanceof Error ? err.message : String(err)}`);
	}
	if (!isTable(doc)) {
		throw new RulesConfigError("rules file must be a TOML document");
	}
	assertKnownFields(doc, ["bash", "tool"], "rules file");
	const bash = doc.bash === undefined ? [] : doc.bash;
	const tool = doc.tool === undefined ? [] : doc.tool;
	if (!Array.isArray(bash)) throw new RulesConfigError('"bash" must be an array of tables ([[bash]])');
	if (!Array.isArray(tool)) throw new RulesConfigError('"tool" must be an array of tables ([[tool]])');
	return {
		bash: bash.map(parseBashRule),
		tool: tool.map(parseToolRule),
	};
}
