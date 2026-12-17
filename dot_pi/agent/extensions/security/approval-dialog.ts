import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, type Terminal, Text, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

type ApprovalOptions = {
	signal?: AbortSignal;
	choices?: readonly [cancel: string, approve: string];
	initialChoice?: "cancel" | "approve";
};

const MAX_HEIGHT_PERCENT = 88;

// Keep approval details in Pi, and let Kitty decide whether it has focus.
const KITTY_APPROVAL_NOTIFICATION =
	"\x1b]99;o=unfocused:d=0;Pi \u2014 Approval required\x1b\\" +
	"\x1b]99;p=body;Return to Pi to review the request.\x1b\\";

function visibleControls(text: string): string {
	// Show terminal and bidi controls literally so request data cannot spoof the review.
	return text.replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g, (character) => {
		const code = character.charCodeAt(0);
		return code <= 0xff
			? `\\x${code.toString(16).padStart(2, "0")}`
			: `\\u${code.toString(16).padStart(4, "0")}`;
	});
}

/**
 * Ask for one explicit decision on a read-only approval preview.
 * @param ctx Pi context providing the display mode, UI and current abort signal.
 * @param title Short, trusted dialog heading.
 * @param message Full preview text, or selector title in RPC when choices are supplied.
 * @param options Optional cancellation signal, decision labels and initial TUI choice.
 * @returns True only when the user explicitly confirms the approval choice.
 * @remarks An interactive Kitty overlay requests a best-effort desktop notification on mount.
 */
export async function confirmApproval(
	ctx: Pick<ExtensionContext, "mode" | "hasUI" | "ui" | "signal">,
	title: string,
	message: string,
	options: ApprovalOptions = {},
): Promise<boolean> {
	const signal = options.signal ?? ctx.signal;
	if (!ctx.hasUI || signal?.aborted) return false;
	let detachAbort: (() => void) | undefined;
	try {
		if (ctx.mode !== "tui" || typeof ctx.ui.custom !== "function") {
			const approved = options.choices
				? (await ctx.ui.select(message, [...options.choices], { signal })) === options.choices[1]
				: (await ctx.ui.confirm(title, message, { signal })) === true;
			return approved && !signal?.aborted;
		}

		const choices = options.choices ?? ["Deny", "Allow"];
		let terminal: Terminal | undefined;
		const approved = await ctx.ui.custom<boolean>((tui, theme, keybindings, done) => {
			terminal = tui.terminal;
			const body = new Text(visibleControls(message), 0, 0);
			let selection = options.initialChoice === "approve" ? 1 : 0;
			let start = 0;
			let pageSize = 0;
			let maxStart = 0;
			let renderedRows = 0;
			let renderedColumns = 0;
			let closed = false;

			const finish = (allow: boolean) => {
				if (closed) return;
				closed = true;
				detachAbort?.();
				done(allow && !signal?.aborted);
			};
			const cancel = () => finish(false);
			detachAbort = () => signal?.removeEventListener("abort", cancel);
			if (signal?.aborted) cancel();
			else signal?.addEventListener("abort", cancel, { once: true });

			return {
				render(width) {
					renderedRows = tui.terminal.rows;
					renderedColumns = tui.terminal.columns;
					// Match the overlay's row budget to keep the confirmation controls visible.
					const height = Math.max(1, Math.floor(renderedRows * MAX_HEIGHT_PERCENT / 100));
					if (width < 18 || height < 6) {
						// Keep the initial choice until the terminal has shown a usable frame.
						if (pageSize > 0) selection = 0;
						pageSize = 0;
						return [theme.fg("warning", "Enlarge terminal"), "Esc cancel"]
							.slice(0, height)
							.map((line) => truncateToWidth(line, width));
					}

					const framed = width >= 46 && height >= 12;
					const inset = framed ? "  " : " ";
					const innerWidth = width - (framed ? 6 : 2);
					const border = (line: string) => theme.fg("borderMuted", line);
					const surface = (line: string) => theme.bg("toolPendingBg", line);
					const edge = framed ? border("│") : "";
					const row = (left = "", right = "") => {
						const padded = truncateToWidth(left, innerWidth - visibleWidth(right), "…", true);
						return surface(`${edge}${inset}${padded}`) + right + surface(`${inset}${edge}`);
					};
					const gap = framed ? "  " : " ";
					const keyHint = (key: string, label: string) => `${theme.fg("text", key)} ${theme.fg("muted", label)}`;
					const chooseHint = innerWidth >= 40
						? [keyHint("←→", "choose"), keyHint("Enter", "confirm"), keyHint("Esc", "cancel")].join("   ")
						: theme.fg("muted", "←→  Enter  Esc");
					const buttons = choices.map((label, i) => {
						const selected = i === selection;
						const text = selected ? theme.bold(`[${label}]`) : ` ${label} `;
						if (!framed && !selected) return surface(theme.fg("text", label));
						const pad = framed ? " " : "";
						return theme.bg(selected ? "selectedBg" : "toolPendingBg", `${pad}${theme.fg("text", text)}${pad}`);
					}).join(surface(gap));
					const inlineChoices = visibleWidth(chooseHint) + visibleWidth(buttons) + 2 <= innerWidth;
					const actions = inlineChoices ? [row(chooseHint, buttons)] : [row("", buttons), row(chooseHint)];

					const details = body.render(innerWidth);
					const lines = details.length ? details : ["(No details)"];
					const capacity = height - (framed ? 5 : 1) - actions.length;
					const scrollable = lines.length > capacity;
					pageSize = capacity - (scrollable ? 1 : 0);
					maxStart = Math.max(0, lines.length - pageSize);
					start = Math.min(start, maxStart);
					const end = Math.min(lines.length, start + pageSize);
					const progress = surface(theme.fg("muted", `${start + 1}–${end} / ${lines.length}`));
					const heading = row(theme.fg("accent", theme.bold(title)), framed && scrollable ? progress : "");
					const scrollHint = framed
						? [keyHint("↑↓", "scroll"), keyHint("PgUp/PgDn", "page"), keyHint("Home/End", "jump")].join("  ")
						: theme.fg("muted", "↑↓ PgUp/PgDn");
					const progressFits = !framed && visibleWidth(scrollHint) + visibleWidth(progress) + 2 <= innerWidth;
					const navigation = scrollable ? [row(scrollHint, progressFits ? progress : "")] : [];
					const preview = lines.slice(start, end).map((line) => row(theme.fg("text", line)));
					if (!framed) return [heading, ...preview, ...actions, ...navigation];

					const rule = "─".repeat(width - 2);
					return [
						surface(border(`╭${rule}╮`)),
						heading,
						row(),
						...preview,
						surface(border(`├${rule}┤`)),
						...actions,
						...navigation,
						surface(border(`╰${rule}╯`)),
					];
				},
				handleInput(data) {
					if (closed) return;
					if (matchesKey(data, "escape") || keybindings.matches(data, "tui.select.cancel")) return cancel();
					// A choice is actionable only after the current terminal size was rendered.
					if (!pageSize || renderedRows !== tui.terminal.rows || renderedColumns !== tui.terminal.columns) return;
					const page = Math.max(1, pageSize - 1);
					if (matchesKey(data, "left")) selection = 0;
					else if (matchesKey(data, "right")) selection = 1;
					else if (matchesKey(data, "up") || keybindings.matches(data, "tui.select.up")) start--;
					else if (matchesKey(data, "down") || keybindings.matches(data, "tui.select.down")) start++;
					else if (matchesKey(data, "pageUp") || keybindings.matches(data, "tui.select.pageUp")) start -= page;
					else if (matchesKey(data, "pageDown") || keybindings.matches(data, "tui.select.pageDown")) start += page;
					else if (matchesKey(data, "home")) start = 0;
					else if (matchesKey(data, "end")) start = maxStart;
					else if (matchesKey(data, "enter") || keybindings.matches(data, "tui.select.confirm")) return finish(selection === 1);
					else return;
					start = Math.max(0, Math.min(start, maxStart));
					tui.requestRender();
				},
				invalidate: () => body.invalidate(),
				dispose: cancel,
			};
		}, {
			overlay: true,
			overlayOptions: {
				anchor: "center",
				width: "90%",
				maxHeight: `${MAX_HEIGHT_PERCENT}%`,
				margin: { left: 1, right: 1 },
			},
			blocked: { kind: "permission", message: title },
			onHandle: () => {
				if (!terminal || signal?.aborted || !process.stdout.isTTY || !process.env.KITTY_WINDOW_ID) return;
				try {
					terminal.write(KITTY_APPROVAL_NOTIFICATION);
				} catch {
					// The dialog must remain usable even if the notification write fails.
				}
			},
		});
		return approved === true && !signal?.aborted;
	} catch {
		return false;
	} finally {
		detachAbort?.();
	}
}
