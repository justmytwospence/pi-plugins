import { ToolExecutionComponent, initTheme } from "@earendil-works/pi-coding-agent";
import {
	Container, ScrollView, stripTerminalSequences, TuiAltScreen, TuiMainScreen, visibleWidth, VStack, type Terminal,
} from "@earendil-works/pi-tui";
import { createInteractiveTuiReference } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/tui-renderer.js";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { config, setConfig } from "../src/config/config.ts";
import { installDefaultMode, installToolExpandedBackground } from "../src/renderer/default-mode.ts";
import { installToolMouseInteraction, teardownToolMouseInteraction } from "../src/renderer/mouse/interaction.ts";
import { codemodeBreakdown, codemodeExpandedBody, codemodePreviewLines, formatCodemodeSummary } from "../src/renderer/tool/codemode.ts";
import { installToolGrouping } from "../src/renderer/tool/grouping.ts";
import { readKind, toolCallSummary } from "../src/renderer/tool/names.ts";
import { setToolTuiFullscreen } from "../src/renderer/tool/show-more-hint.ts";

const piSetExpanded = ToolExecutionComponent.prototype.setExpanded;
const theme = { fg: (_: string, text: string) => text, bg: (_: string, text: string) => text, bold: (text: string) => text };
const plain = (lines: string[]) => lines.map((line) => stripTerminalSequences(line).trimEnd());

const call = (name: string, args: unknown, status = "ok", extra: object = {}) =>
	({ name, args: typeof args === "string" ? args : JSON.stringify(args), status, durationMs: 3, ...extra });
const script = (calls: object[], output = "", isError = false) => ({
	content: [
		{ type: "text", text: `Script ${isError ? "failed" : "completed"}\nWall time 0.1 seconds\nOutput:\n` },
		...(output ? [{ type: "text", text: output }] : []),
	],
	details: { calls }, isError,
});
const mixed = () => script([
	call("read", { path: "/repo/AGENTS.md" }),
	call("read", { path: "/skills/marimo-style/SKILL.md" }),
	call("read", { path: "/skills/marimo-pair/SKILL.md" }),
	call("bash", { command: "git status" }),
	call("bash", { command: "npm test" }, "error", { error: "\n\x1b[31mMissing script: test\x1b[0m\nsecond line" }),
	call("bash", { command: "npm run build" }, "error", { error: "Missing script: build" }),
], "one\ntwo");
const FULL = "6 calls [Instructions, Skill ×2, Bash ×3] · 2 failed";

describe("read labels", () => {
	test("skills and instructions are told apart from ordinary reads by exact file name", () => {
		expect(["/a/SKILL.md", "C:\\s\\SKILL.md", "SKILL.md"].map(readKind)).toEqual(["Skill", "Skill", "Skill"]);
		expect(["AGENTS.md", "C:\\p\\AGENTS.md"].map(readKind)).toEqual(["Instructions", "Instructions"]);
		expect(["/a/MY-SKILL.md", "/a/skill.md", "/SKILL.md/x", "/a/AGENTS.md.bak", ""].map(readKind)).toEqual(Array(5).fill("Read"));
	});

	test.each(["default", "grouping"] as const)("%s rows name the skill and keep paths and line ranges", (variant) => {
		const row = (path: string, more = {}) => {
			const { main, detail } = toolCallSummary("read", { path, ...more }, { title: "Read", variant, cwd: "/repo" });
			return main + detail;
		};
		expect(row("/skills/marimo-style/SKILL.md", { limit: 5 })).toBe("Skill marimo-style (limit=5)");
		expect(row("C:\\skills\\herdr\\SKILL.md")).toBe("Skill herdr");
		for (const bare of ["SKILL.md", "/SKILL.md", "./SKILL.md", "C:\\SKILL.md"]) expect(row(bare)).toBe("Skill SKILL.md");
		expect(row("/repo/packages/x/AGENTS.md")).toBe("Instructions packages/x/AGENTS.md");
		expect(row("/repo/src/a.ts", { offset: 2 })).toBe("Read src/a.ts (offset=2)");
	});
});

describe("codemode summary", () => {
	test("counts labels in first-seen order, also when arguments are unusable", () => {
		expect(codemodeBreakdown([
			call("bash", { command: "ls" }), call("mcp__ynab__list", {}), call("read", "{not json"),
			call("read", { path: "a.ts" }), call("web_search", { query: "x" }), call("bash", "", "cancelled"),
			call("read", `{"path":"/s/herdr/SKILL.md","note":"${"x".repeat(200)}...`),
		])).toEqual(["Bash ×2", "mcp__ynab__list", "Read ×2", "Web Search", "Skill"]);
	});

	test("drops output, then labels, then totals; failures last", () => {
		const at = (width: number) => formatCodemodeSummary(mixed(), width);
		expect(at(200)).toBe(`${FULL} · 2 lines output`);
		expect(at(visibleWidth(FULL))).toBe(FULL);
		expect(at(visibleWidth(FULL) - 1)).toBe("6 calls [Instructions, Skill ×2, …] · 2 failed");
		expect(at(20)).toBe("6 calls · 2 failed");
		expect(at(10)).toBe("2 failed");
		for (let width = 1; width < 80; width++) expect(visibleWidth(at(width))).toBeLessThanOrEqual(width);
	});

	test("singular, cancelled and call-free scripts", () => {
		expect(formatCodemodeSummary(script([call("bash", {}, "cancelled")], "x"), 99)).toBe("1 call [Bash] · 1 line output");
		expect(formatCodemodeSummary(script([], "a\nb"), 99)).toBe("2 lines output");
		expect(formatCodemodeSummary(script([]), 99)).toBe("Done");
		expect(formatCodemodeSummary({}, 99)).toBe("Done");
	});

	test.each([46, 120, 180])("the preview lists every call and why it failed at %i columns", (width) => {
		const many = script([...mixed().details.calls, ...Array.from({ length: 6 }, (_, i) => call("bash", { command: `echo ${i}` }))]);
		const lines = plain(codemodePreviewLines(many, theme, width));
		expect(lines).toHaveLength(12 + 2 + 1);
		expect(lines[0]).toMatch(/├ ✓ Instructions .*AGENTS\.md/);
		expect(lines[5]).toBe("  │   Missing script: test");
		expect(lines.join("\n")).not.toContain("second line");
		expect(lines.at(-1)).toBe("  └ Show full output");
		for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(width);
		expect(codemodeExpandedBody(many)).toContain("second line");
	});
});

const terminal = (onStart?: (input: (data: string) => void) => void): Terminal => ({
	columns: 120, rows: 60, kittyProtocolActive: false,
	start(onInput) { onStart?.(onInput); }, stop() {}, async drainInput() {}, write() {}, moveBy() {}, hideCursor() {},
	showCursor() {}, clearLine() {}, clearFromCursor() {}, clearScreen() {}, setTitle() {}, setProgress() {}, setProgramStatus() {},
});

describe("codemode cards", () => {
	const saved = { ...config };
	const cleanup: Array<() => void> = [];
	beforeEach(() => {
		initTheme("dark", false);
		setConfig({ ...saved, mode: "on" });
		const mode = installDefaultMode(new Map() as any);
		cleanup.push(() => mode.shutdown(), installToolExpandedBackground());
	});
	afterEach(() => {
		teardownToolMouseInteraction();
		for (const undo of cleanup.splice(0).reverse()) undo();
		setToolTuiFullscreen(true);
		setConfig(saved);
	});

	let nextId = 0;
	function card(name: string, args: object, result?: any, partial = false): any {
		const ui = { requestRender() {} } as any;
		const tool = new ToolExecutionComponent(name, `t${nextId++}`, args, {}, { name, label: name } as any, ui, "/repo") as any;
		tool.markExecutionStarted();
		if (result) tool.updateResult(result, partial);
		return tool;
	}
	const codemode = (result: any = mixed(), partial = false) => card("codemode", { code: "return FULL_SOURCE" }, result, partial);
	const text = (component: any, width = 120) => plain(component.render(width)).join("\n");

	/** Real renderer and input path; clicks land on the row and column where `needle` is drawn. */
	function mount(mode: "fullscreen" | "regular", ...tools: any[]) {
		const root = new Container();
		for (const tool of tools) root.addChild(tool);
		let native: (data: string) => void = () => {};
		let extension: ((data: string) => unknown) | undefined;
		let tui: any;
		let reference: any;
		const io = terminal((input) => { native = input; });
		if (mode === "fullscreen") {
			tui = new TuiAltScreen(io);
			tui.setLayoutRoot(new VStack([{ component: new ScrollView(root, { primary: true, scrollbar: "hidden" }), basis: 0, grow: 1 }]));
			reference = createInteractiveTuiReference(() => tui);
		} else {
			tui = reference = new TuiMainScreen(io);
			tui.addChild(root);
		}
		tui.start();
		cleanup.push(() => tui.stop());
		installToolMouseInteraction({ mode: "tui", hasUI: true, ui: {
			setWidget: (_: string, factory: any) => factory?.(reference, theme),
			onTerminalInput: (listener: any) => { extension = listener; return () => {}; },
		} });
		const paint = () => mode === "fullscreen" ? tui.renderNow() : tui.doRender();
		const rows = () => plain(root.render(120));
		const send = (data: string) => {
			if (mode === "fullscreen") native(data);
			else extension!(data);
			paint();
		};
		const locate = (needle: string) => {
			const y = rows().findIndex((line) => line.includes(needle));
			expect(y, `${needle} in\n${rows().join("\n")}`).toBeGreaterThanOrEqual(0);
			return { x: visibleWidth(rows()[y]!.slice(0, rows()[y]!.indexOf(needle))) + 2, y: y + 1 };
		};
		paint();
		return {
			screen: () => rows().join("\n"),
			click(needle: string) {
				const { x, y } = locate(needle);
				send(`\x1b[<0;${x};${y}M`);
				send(`\x1b[<0;${x};${y}m`);
			},
			drag(needle: string) {
				const { x, y } = locate(needle);
				send(`\x1b[<0;${x};${y}M`);
				send(`\x1b[<32;${x + 9};${y}M`);
				send(`\x1b[<0;${x + 9};${y}m`);
			},
		};
	}

	test("a running script shows its latest calls, then settles into one row", () => {
		const calls = Array.from({ length: 10 }, (_, i) => call("bash", { command: `echo ${i}` }, i === 9 ? "running" : "ok"));
		const tool = codemode(script(calls), true);
		expect(text(tool)).toContain("… 2 earlier calls");
		expect(text(tool)).toContain("1 call running · 9 done");
		tool.updateResult(mixed());
		expect(text(tool, 160)).toBe(`\n ✓ Codemode ${FULL} · 2 lines output · click to show more`);
		tool.updateResult(script([]));
		expect(text(tool)).toContain("Codemode Done · click to show more");
	});

	test.each([46, 120, 180])("the settled row keeps its hint within %i columns", (width) => {
		const lines = plain(codemode().render(width)).filter(Boolean);
		expect(lines).toHaveLength(1);
		expect(lines[0]).toMatch(/click to show more$/);
		expect(visibleWidth(lines[0]!)).toBeLessThanOrEqual(width);
	});

	test.each(["fullscreen", "regular"] as const)("%s clicks go summary, calls, full output, summary", (mode) => {
		const tool = codemode();
		const view = mount(mode, tool);
		view.click("to show more");
		expect(view.screen()).toContain("Codemode 6 calls · 2 failed\n");
		expect(view.screen()).toContain("Missing script: build");
		expect(view.screen()).not.toContain("FULL_SOURCE");
		tool.invalidate();
		expect(text(tool, 60)).toContain("Show full output");
		view.click("Show full output");
		expect(view.screen()).toContain("FULL_SOURCE");
		expect(view.screen()).not.toContain("Show full output");
		view.click("FULL_SOURCE");
		expect(view.screen()).toContain(FULL);
		expect(tool.expanded).toBe(false);
	});

	test.each(["fullscreen", "regular"] as const)("%s: dragging a selection leaves the preview", (mode) => {
		const view = mount(mode, codemode());
		view.click("to show more");
		view.drag("Missing script: test");
		expect(view.screen()).toContain("Show full output");
	});

	test("Ctrl+O goes straight to full output from the summary and the preview", () => {
		const tool = codemode();
		tool.setExpanded(true);
		expect(text(tool)).toContain("FULL_SOURCE");
		tool.setExpanded(false);
		mount("fullscreen", tool).click("to show more");
		expect(text(tool)).toContain("Show full output");
		tool.setExpanded(true);
		expect(text(tool)).toContain("FULL_SOURCE");
	});

	test("a script without calls opens in full", () => {
		const view = mount("fullscreen", codemode(script([], "hello")));
		view.click("to show more");
		expect(view.screen()).toContain("FULL_SOURCE");
	});

	test.each(["fullscreen", "regular"] as const)("%s: a group previews and opens as one card", (mode) => {
		const grouping = installToolGrouping(() => true);
		grouping.setTheme(theme);
		cleanup.push(() => grouping.shutdown());
		const tools = [codemode(), card("bash", { command: "BASH_SOURCE" }, { content: [{ type: "text", text: "out" }] }), codemode()];
		const view = mount(mode, ...tools);
		expect(view.screen()).toContain(`├ ✓ Codemode ${FULL} · 2 lines output`);
		view.click("to show more");
		expect(view.screen().match(/Show full output/g)).toHaveLength(2);
		expect(view.screen()).toContain("BASH_SOURCE");
		view.click("BASH_SOURCE");
		expect(view.screen()).not.toContain("Show full output");
		expect(view.screen().match(/FULL_SOURCE/g)).toHaveLength(2);
		view.click("FULL_SOURCE");
		expect(view.screen()).toContain(`├ ✓ Codemode ${FULL}`);
		// The header's own hint collapses a preview instead of opening it further; the rest of the header opens it.
		view.click("to show more");
		view.click(mode === "fullscreen" ? "↑ Collapse" : "to collapse");
		expect(view.screen()).toContain(`├ ✓ Codemode ${FULL}`);
		view.click("to show more");
		view.click("Multiple Tools");
		expect(view.screen().match(/FULL_SOURCE/g)).toHaveLength(2);
	});

	test("shutdown restores Pi's setExpanded", () => {
		expect(ToolExecutionComponent.prototype.setExpanded).not.toBe(piSetExpanded);
		for (const undo of cleanup.splice(0).reverse()) undo();
		expect(ToolExecutionComponent.prototype.setExpanded).toBe(piSetExpanded);
	});
});
