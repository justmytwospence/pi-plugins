/**
 * codemode rendering. Running: the latest sub-calls as a tree, like a tool group. Settled: one summary on the title row,
 * then (mouse) a preview listing every sub-call, then the full input and output.
 *
 * Data comes from `result.details.calls` (CodemodeNestedCall[], also present in partial updates), so sub-call
 * progress is visible while running. Two gotchas:
 *
 * - Sub-calls never get their own rows: pi skips tool_execution_start with `parentToolCallId`, so progress can only be shown here.
 * - Output starts with "Script completed\nWall time …\nOutput:\n" (pi natively strips it too); line counts and expanded body must drop it,
 *   otherwise the collapsed summary overcounts by 3 lines.
 */
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { stripAnsi } from "../../utils/ansi-text.ts";
import { toolLoadingIcon } from "../../utils/tool-loading-icon.ts";
import { sanitizeToolResultText } from "../../utils/tool-result-sanitize.ts";
import { oneLine } from "../../utils/format.ts";
import { mcpToolTitle } from "./mcp-title.ts";
import {
	type ToolCallSummary,
	backgroundTaskTitle,
	humanizeToolLabel,
	readKind,
	renderToolSummary,
	toolCallSummary,
} from "./names.ts";
import { showMoreHintText } from "./show-more-hint.ts";
import { headTruncateToWidth, toolViewportWidth } from "./result.ts";

export const CODEMODE_TOOL_NAME = "codemode";

/** Max sub-calls listed while running (matches pi native; earlier ones fold into one line). */
const LIVE_CALL_LIMIT = 8;
/** Collapsed body indent, aligned with `   ↳ …`. */
const INDENT = "   ";
/** Preview body indent: the expanded card's Box already pads one cell. */
const PREVIEW_INDENT = "  ";
const CODEMODE_FULL_OUTPUT_TEXT = "Show full output";

/** Script result header; only counts as header when the whole body equals it exactly. */
const SCRIPT_HEADER = /^Script (completed|failed)\nWall time [\d.]+ seconds\nOutput:\n$/;

export type CodemodeNestedCall = {
	name?: unknown;
	/** Compact JSON; pi truncates it when too long, after which JSON.parse fails. */
	args?: unknown;
	status?: unknown;
	durationMs?: unknown;
	error?: unknown;
	cost?: unknown;
};

export function codemodeCalls(result: any): CodemodeNestedCall[] {
	const calls = result?.details?.calls;
	return Array.isArray(calls) ? calls : [];
}

/** Output body after stripping the script header (terminal escapes already cleaned). */
export function codemodeOutputText(result: any): string {
	const content = Array.isArray(result?.content) ? result.content : [];
	const blocks = content
		.filter((item: any) => item?.type === "text")
		.map((item: any) => String(item?.text ?? ""));
	if (blocks.length > 0 && SCRIPT_HEADER.test(blocks[0]!)) blocks.shift();
	return sanitizeToolResultText(blocks.join("\n"), 16_384).trim();
}

export function codemodeOutputLineCount(result: any): number {
	const text = codemodeOutputText(result).replace(/\n+$/, "");
	return text ? text.split("\n").length : 0;
}

const plural = (count: number, word: string) => `${count} ${count === 1 ? word : `${word}s`}`;

const failedCount = (calls: readonly CodemodeNestedCall[]) =>
	calls.filter((call) => call?.status === "error").length;

/** Progress segments of a running script (ordered by importance; dropped from the tail at render time to fit width). */
export function codemodeProgressParts(calls: readonly CodemodeNestedCall[]): string[] {
	const failed = failedCount(calls);
	const running = calls.filter((call) => !call?.status || call?.status === "running").length;
	const done = calls.length - running;
	const parts: string[] = [];
	if (running) parts.push(`${plural(running, "call")} running`);
	if (done) parts.push(`${done} done`);
	if (failed) parts.push(`${failed} failed`);
	return parts.length ? parts : ["running…"];
}

/** What the script used, counted by label in first-seen order: `Instructions`, `Skill ×2`, `Bash ×3`. */
export function codemodeBreakdown(calls: readonly CodemodeNestedCall[]): string[] {
	const counts = new Map<string, number>();
	for (const call of calls) {
		const { label } = describeCall(call);
		counts.set(label, (counts.get(label) ?? 0) + 1);
	}
	return [...counts].map(([label, count]) => (count > 1 ? `${label} ×${count}` : label));
}

/** Call and failure totals without the breakdown, for rows that already list the calls. */
function codemodeTotals(calls: readonly CodemodeNestedCall[]): string[] {
	const failed = failedCount(calls);
	return [plural(calls.length, "call"), ...(failed ? [`${failed} failed`] : [])];
}

/**
 * One-line summary of a settled script, `6 calls [Instructions, Skill ×2, Bash ×3] · 2 failed · 4 lines output`.
 * Too narrow: the output count goes first, then breakdown labels from the end, then the total; failures stay longest.
 */
export function formatCodemodeSummary(result: any, width: number): string {
	const calls = codemodeCalls(result);
	const lines = codemodeOutputLineCount(result);
	const output = lines ? `${plural(lines, "line")} output` : "";
	const candidates: string[] = [];
	if (!calls.length) candidates.push(output || "Done");
	else {
		const [total, ...failed] = codemodeTotals(calls);
		const labels = codemodeBreakdown(calls);
		const row = (shown: string[], ...rest: string[]) =>
			[`${total} [${shown.join(", ")}]`, ...failed, ...rest].join(" · ");
		if (output) candidates.push(row(labels, output));
		candidates.push(row(labels));
		for (let kept = labels.length - 1; kept > 0; kept--) candidates.push(row([...labels.slice(0, kept), "…"]));
		candidates.push([total, ...failed].join(" · "), failed[0] ?? total!);
	}
	return candidates.find((text) => visibleWidth(text) <= width) ?? headTruncateToWidth(candidates.at(-1)!, width);
}

/** Color a summary line: failures stand out even when the script itself succeeded. */
export function styleCodemodeSummary(text: string, theme: any, isError = false): string {
	return text
		.split(/((?:^|(?<= · ))\d+ failed)/)
		.filter(Boolean)
		.map((part) => theme.fg(isError || /^\d+ failed$/.test(part) ? "error" : "muted", part))
		.join("");
}

/** Drop segments from the tail when width is short (output line count first, then call count); never splits words. */
function fitSummaryParts(parts: readonly string[], width: number): string {
	const kept = [...parts];
	while (kept.length > 1 && visibleWidth(kept.join(" · ")) > width) kept.pop();
	const text = kept.join(" · ");
	return visibleWidth(text) <= width ? text : headTruncateToWidth(text, width);
}

function formatDuration(ms: number): string {
	return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
}

/** Matches pi native: under 1 cent shows two significant digits. */
function formatCost(cost: number): string {
	return `$${cost >= 0.01 ? cost.toFixed(2) : cost.toPrecision(2)}`;
}

/** Duration/cost of a single sub-call (plain text; caller decides coloring). */
function callMeta(call: CodemodeNestedCall): string[] {
	const out: string[] = [];
	const duration = call?.durationMs;
	if (typeof duration === "number" && Number.isFinite(duration) && duration >= 0) {
		out.push(formatDuration(duration));
	}
	const cost = call?.cost;
	if (typeof cost === "number" && Number.isFinite(cost) && cost > 0) out.push(formatCost(cost));
	return out;
}

/** Object recoverable from truncated compact JSON; complete marks whether it was whole to begin with. */
type ParsedCallArgs = { args: Record<string, unknown>; complete: boolean };

/** Candidate closers appended to a truncated string: try closing a string first, then arrays and objects. */
const REPAIR_CLOSERS = ['"}', '"}]}', '"}}', "}", "]}"];

/**
 * Sub-call args: parse directly first; for strings pi truncated from the tail (over 200 chars), try a rescue:
 * back off char by char appending missing closers, keeping the longest parseable object. Truncation keeps leading fields,
 * so early ones like path/command/pattern survive; the cut-off tail values are unrecoverable anyway.
 */
function parseCallArgs(raw: string): ParsedCallArgs | undefined {
	try {
		const parsed = JSON.parse(raw);
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			return { args: parsed, complete: true };
		}
		return undefined;
	} catch {
		// Truncated string: take the rescue path
	}
	const body = raw.endsWith("...") ? raw.slice(0, -3) : raw;
	if (!body.startsWith("{")) return undefined;
	for (let end = body.length; end > 0; end--) {
		for (const closer of REPAIR_CLOSERS) {
			try {
				const parsed = JSON.parse(body.slice(0, end) + closer);
				if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;
				// Empty object means no fields recovered; shorter only gets emptier
				if (Object.keys(parsed).length === 0) return undefined;
				return { args: parsed, complete: false };
			} catch {
				// Try next closer / next length
			}
		}
	}
	return undefined;
}

type CallDescription = { summary: ToolCallSummary; label: string };

/** Descriptions by call record, so they live as long as the card that owns it. Recovering truncated args is not cheap. */
const descriptions = new WeakMap<object, { key: string; description: CallDescription }>();

function describeCall(call: CodemodeNestedCall, cwd?: string): CallDescription {
	if (!call || typeof call !== "object") return buildCallDescription(call, cwd);
	const key = JSON.stringify([call.name, call.args, cwd]);
	const known = descriptions.get(call);
	if (known?.key === key) return known.description;
	const description = buildCallDescription(call, cwd);
	descriptions.set(call, { key, description });
	return description;
}

/** Sub-call args: reuse the field-chain summary if parseable; if unrecognized (malformed even after rescue), show raw text. */
function buildCallDescription(call: CodemodeNestedCall, cwd?: string): CallDescription {
	const name = String(call?.name ?? "tool");
	const title = oneLine(mcpToolTitle({ toolName: name }) ?? humanizeToolLabel(name), 80);
	const label = backgroundTaskTitle(name) ?? title;
	const raw = typeof call?.args === "string" ? call.args : "";
	if (!raw) return { summary: { main: title, detail: "" }, label };
	const parsed = parseCallArgs(raw);
	if (parsed) {
		const summary = toolCallSummary(name, parsed.args, { title, variant: "default", cwd });
		const path = parsed.args.path;
		// Truncated string recovered only some fields: use them only if the field chain recognizes them, otherwise show raw text,
		// so incomplete JSON is not laid out as if it were complete input.
		if (parsed.complete || summary.payload === undefined) {
			return { summary, label: name === "read" && typeof path === "string" && path ? readKind(path) : label };
		}
	}
	return { summary: { main: title, detail: "", payload: oneLine(raw, 4096) }, label };
}

function statusIcon(status: unknown, theme: any): string {
	switch (status) {
		case "ok":
			return theme.fg("success", "✓");
		case "error":
			return theme.fg("error", "✗");
		case "cancelled":
			return theme.fg("muted", "⊘");
		default:
			// Running: frame is fetched inside render(); the animation timer only calls requestRender
			return theme.fg("accent", toolLoadingIcon());
	}
}

function callRow(call: CodemodeNestedCall, theme: any, rowWidth: number, indent = INDENT, cwd?: string): string {
	const fg = theme.fg.bind(theme);
	const prefix = `${indent}${fg("dim", "├")} ${statusIcon(call?.status, theme)} `;
	// detail (read's offset/limit etc.) follows the title, same as tool group rows
	const { summary } = describeCall(call, cwd);
	const detail = fg("dim", summary.detail);
	const suffix = callMeta(call)
		.map((text) => ` ${fg("dim", text)}`)
		.join("");
	const mainWidth = Math.max(
		0,
		rowWidth - visibleWidth(prefix) - visibleWidth(detail) - visibleWidth(suffix),
	);
	const row = `${prefix}${renderToolSummary(summary, mainWidth, fg)}${detail}${suffix}`;
	return truncateToWidth(row, rowWidth, "");
}

/** Rows under a running script's title: the latest sub-calls use ├, the progress line closes the tree with └. */
export function codemodeLiveLines(result: any, theme: any, width: number, cwd?: string): string[] {
	const fg = theme.fg.bind(theme);
	const calls = codemodeCalls(result);
	const rowWidth = toolViewportWidth(width);
	const shown = calls.slice(-LIVE_CALL_LIMIT);
	const lines: string[] = [];
	if (shown.length < calls.length) {
		const more = `… ${calls.length - shown.length} earlier ${calls.length - shown.length === 1 ? "call" : "calls"}`;
		lines.push(truncateToWidth(`${INDENT}${fg("dim", "├")} ${fg("dim", more)}`, rowWidth, ""));
	}
	for (const call of shown) lines.push(callRow(call, theme, rowWidth, INDENT, cwd));
	// Without sub-calls, draw no connector to avoid a lone └
	const prefix = shown.length > 0 ? `${INDENT}${fg("dim", "└")} ` : INDENT;
	const bodyWidth = Math.max(1, rowWidth - visibleWidth(prefix));
	const body = fg("muted", fitSummaryParts(codemodeProgressParts(calls), bodyWidth));
	lines.push(truncateToWidth(`${prefix}${body}`, rowWidth, ""));
	return lines;
}

function firstErrorLine(call: CodemodeNestedCall): string {
	if (call?.status !== "error" || typeof call.error !== "string") return "";
	const lines = stripAnsi(sanitizeToolResultText(call.error, 4096)).split("\n");
	return oneLine(lines.find((line) => line.trim()) ?? "", 4096).trim();
}

/** The first click on a settled script: every sub-call, with why each failed one did, and the way to the full output. */
export function codemodePreviewLines(result: any, theme: any, width: number, cwd?: string, hovered = false): string[] {
	const fg = theme.fg.bind(theme);
	const rowWidth = toolViewportWidth(width);
	const lines: string[] = [];
	for (const call of codemodeCalls(result)) {
		lines.push(callRow(call, theme, rowWidth, PREVIEW_INDENT, cwd));
		const error = firstErrorLine(call);
		if (!error) continue;
		const prefix = `${PREVIEW_INDENT}${fg("dim", "│")}   `;
		lines.push(`${prefix}${fg("error", headTruncateToWidth(error, Math.max(1, rowWidth - visibleWidth(prefix))))}`);
	}
	lines.push(`${PREVIEW_INDENT}${fg("dim", "└")} ${fg(hovered ? "text" : "dim", CODEMODE_FULL_OUTPUT_TEXT)}`);
	return lines.map((line) => truncateToWidth(line, Math.max(1, width), ""));
}

/** The rest of a settled title row: the summary and expand hint when collapsed, only the totals over the preview's tree. */
export function codemodeTitleSuffix(options: {
	result: any;
	theme: any;
	isError: boolean;
	preview: boolean;
	hovered: boolean;
	width: number;
}): string {
	const { result, theme, isError, preview, width } = options;
	if (preview) {
		const text = fitSummaryParts(codemodeTotals(codemodeCalls(result)), Math.max(1, width - 1));
		return ` ${styleCodemodeSummary(text, theme, isError)}`;
	}
	const hint = ` ${theme.fg("dim", "·")} ${theme.fg(options.hovered ? "text" : "dim", showMoreHintText())}`;
	const text = formatCodemodeSummary(result, Math.max(1, width - 1 - visibleWidth(hint)));
	return ` ${styleCodemodeSummary(text, theme, isError)}${hint}`;
}

/** Expanded body: all sub-calls (with error text) + output minus the script header + full output path. */
export function codemodeExpandedBody(result: any): string {
	const parts: string[] = [];
	const calls = codemodeCalls(result);
	if (calls.length > 0) {
		parts.push(
			calls
				.map((call) => {
					const name = String(call?.name ?? "tool");
					const raw = typeof call?.args === "string" ? call.args : "";
					const meta = callMeta(call);
					const head = [name, raw, ...meta].filter(Boolean).join(" ");
					const error =
						typeof call?.error === "string" && call.error
							? `\n    ${call.error.split("\n").join("\n    ")}`
							: "";
					return `${head}${error}`;
				})
				.join("\n"),
		);
	}
	const output = codemodeOutputText(result);
	if (output) parts.push(output);
	const full = result?.details?.fullOutputPath;
	if (typeof full === "string" && full.trim()) parts.push(`Full output: ${full.trim()}`);
	return parts.join("\n\n");
}

/**
 * Collapsed result component: the live tree while running, nothing once settled, when the title row carries the
 * summary and is the only expand target. Rows are cheap, so no own caching (settled cards have a whole-row paint cache).
 */
export function createCodemodeResultComponent(options: {
	result: any;
	theme: any;
	running: boolean;
	cwd?: string;
}): any {
	const { result, theme, running, cwd } = options;
	return {
		render: (width: number): string[] => (running ? codemodeLiveLines(result, theme, width, cwd) : []),
		invalidate(): void {},
		isCollapsedHintLine(plainLine: string): boolean {
			return !running && /(click to show more|to show more)\s*$/.test(stripAnsi(plainLine));
		},
	};
}
