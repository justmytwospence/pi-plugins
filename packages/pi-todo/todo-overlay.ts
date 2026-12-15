/**
 * todo-overlay.ts — Persistent widget showing todo list above the editor.
 *
 * Lifecycle controller for Pi's `setWidget` contract: factory-form
 * registration in widgetContainerAbove, register-once + requestRender()
 * refresh, configurable collapse-not-scroll (default 12 content rows via
 * getMaxWidgetLines(); plus a trailing spacer row so the widget renders up
 * to 13 lines), Pi tool-output expansion awareness, auto-hide when empty.
 *
 * Reads live state via `getRenderState()` (the ctx-less foreground slot) at render
 * time — NEVER `replayFromBranch` from `tool_execution_end` (branch is stale;
 * `message_end` runs after).
 */

import type { ExtensionUIContext, Theme } from "@earendil-works/pi-coding-agent";
import { type TUI, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { COLLAPSE_KEY_OFF, getMaxWidgetLines, resolveCollapseKey } from "./config.ts";
import { formatStatusLabel, t } from "./state/i18n-bridge.ts";
import { executionView, selectHasActive, selectOverlayLayout, selectShowTaskIds, selectTodoCounts, type WorkLookup } from "./state/selectors.ts";
import { getRenderState } from "./state/store.ts";
import { formatOverlayTaskLine } from "./view/format.ts";
import { sanitizeTerminalText } from "./tool/sanitize.ts";

const WIDGET_KEY = "rpiv-todos";

// English fallbacks for localized overlay chrome strings.
const OVERLAY_HEADING = "Todos";
const OVERLAY_MORE = "more";
const OVERLAY_EXPAND_HINT = "{key} to expand";
const OVERLAY_COLLAPSED = "collapsed";

type TailDoc = { children?: unknown[]; addChild(c: unknown): void; removeChild(c: unknown): void };

export class TodoOverlay {
	private uiCtx: ExtensionUIContext | undefined;
	private widgetRegistered = false;
	private tui: TUI | undefined;
	private completedTaskIdsPendingHide = new Set<number>();
	private hiddenCompletedTaskIds = new Set<number>();
	private lastNextId: number | undefined;
	private collapsed: boolean | undefined;

	constructor(private readonly work?: () => WorkLookup) {}

	private isCollapsed(): boolean {
		return this.collapsed ?? (!!getRenderState().execution && resolveCollapseKey() !== COLLAPSE_KEY_OFF);
	}
	/** The user expanded the panel while every task is complete (which collapses it by itself). */
	private expandedWhenAllDone = false;
	private suppressed = false;

	/** Hide the widget while a dialog waits on the user (it needs the rows), keeping its state. */
	setSuppressed(suppressed: boolean): void {
		if (suppressed === this.suppressed) return;
		this.suppressed = suppressed;
		this.tui?.requestRender(true);
	}

	setUICtx(ctx: ExtensionUIContext): void {
		// Identity-compare so repeat session_start handlers are idempotent;
		// on identity change (/reload) invalidate so update() re-registers.
		if (ctx !== this.uiCtx) {
			this.detachTail();
			this.uiCtx = ctx;
			this.widgetRegistered = false;
			this.tui = undefined;
		}
	}

	update(): void {
		if (!this.uiCtx) return;
		const snapshot = this.getSnapshot();
		const visible = this.selectOverlayTasks(snapshot);

		if (visible.length === 0) {
			if (this.widgetRegistered) {
				this.uiCtx.setWidget(WIDGET_KEY, undefined);
				this.widgetRegistered = false;
				this.tui = undefined;
			}
			return;
		}

		if (!this.widgetRegistered) {
			this.uiCtx.setWidget(
				WIDGET_KEY,
				(tui, factoryTheme) => {
					this.tui = tui;
					this.ensureTail();
					return {
						render: (width: number) =>
							this.tail ? [] : this.renderWidget(this.uiCtx?.theme ?? factoryTheme, width),
						invalidate: () => {
							// No rendered strings are cached. Pi invalidates on theme changes;
							// the next render reads uiCtx.theme.
						},
					};
				},
				{ placement: "aboveEditor" },
			);
			this.widgetRegistered = true;
		} else {
			this.ensureTail();
			this.tui?.requestRender();
		}
	}

	resetCompletedDisplayState(): void {
		this.completedTaskIdsPendingHide.clear();
		this.hiddenCompletedTaskIds.clear();
		this.lastNextId = undefined;
	}

	hideCompletedTasksFromPreviousTurn(): void {
		if (this.completedTaskIdsPendingHide.size === 0) return;
		for (const taskId of this.completedTaskIdsPendingHide) {
			this.hiddenCompletedTaskIds.add(taskId);
		}
		this.completedTaskIdsPendingHide.clear();
		this.tui?.requestRender();
	}

	toggleCollapse(): void {
		if (this.allDone) {
			// Fully completed lists start collapsed; the shortcut opens or closes them.
			const open = this.isCollapsed() || !this.expandedWhenAllDone;
			this.collapsed = false;
			this.expandedWhenAllDone = open;
			if (!open) this.collapsed = true;
		} else {
			this.collapsed = !this.isCollapsed();
		}
		// Forced full redraw on the collapsed↔expanded height step, mirroring the
		// lane-dock's requestRender(shapeChanged); distinct from the non-forced
		// requestRender() refresh paths in update()/hideCompletedTasksFromPreviousTurn().
		this.tui?.requestRender(true);
	}

	isRegistered(): boolean {
		return this.widgetRegistered;
	}

	private allDone = false;

	/**
	 * In fullscreen the panel is the last child of the scrolling document (after the chat container, so new
	 * messages land above it): it sits at the end of the history and scrolls away with it. Without a
	 * scroll view (inline mode) it stays a dock widget.
	 */
	private tail: { render(width: number): string[]; invalidate(): void } | undefined;
	private tailDoc: { children?: unknown[]; addChild(c: unknown): void; removeChild(c: unknown): void } | undefined;
	/** The scroll view around the document, for its viewport and content heights. */
	private tailView: { viewportHeight?: number; contentHeight?: number } | undefined;
	/** Rows the tail returned on its last render, to tell the rest of the document's height from the total. */
	private lastTailRows = 0;
	private lastTotal = -1;
	private lastPad = 0;

	private findDocument(): { doc: TailDoc; view: NonNullable<TodoOverlay["tailView"]> } | undefined {
		const seen = new Set<unknown>();
		const walk = (node: unknown, depth: number): { doc: TailDoc; view: NonNullable<TodoOverlay["tailView"]> } | undefined => {
			if (!node || typeof node !== "object" || seen.has(node) || depth > 6) return undefined;
			seen.add(node);
			const c = node as { primary?: unknown; scrollToEnd?: unknown; child?: unknown; entries?: { component?: unknown }[] };
			if (c.primary === true && typeof c.scrollToEnd === "function") {
				const doc = c.child as Partial<TailDoc> | undefined;
				if (doc && typeof doc.addChild === "function" && typeof doc.removeChild === "function") {
					return { doc: doc as TailDoc, view: node as NonNullable<TodoOverlay["tailView"]> };
				}
			}
			for (const entry of Array.isArray(c.entries) ? c.entries : []) {
				const found = walk(entry?.component, depth + 1);
				if (found) return found;
			}
			return undefined;
		};
		const root = (this.tui as unknown as { layoutRoot?: unknown } | undefined)?.layoutRoot;
		return walk(root, 0);
	}

	private ensureTail(): void {
		if (!this.tui) return;
		const found = this.tailDoc ? undefined : this.findDocument();
		const doc = this.tailDoc ?? found?.doc;
		if (!doc) return;
		if (found) this.tailView = found.view;
		if (!this.tail) {
			this.tail = {
				render: (width: number) => {
					const theme = this.uiCtx?.theme;
					if (!theme) return [];
					const lines = this.renderWidget(theme, width);
					// No trailing blank: the dock's own spacer above the editor already provides one.
					while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
					if (lines.length === 0) {
						this.lastTailRows = 0;
						return lines;
					}
					// A transcript shorter than the window leaves the panel right under it; push it down to the
					// bottom of the window, just above the editor. Measured from the previous frame.
					const view = this.tailView;
					const viewport = view?.viewportHeight ?? 0;
					const total = view?.contentHeight ?? 0;
					// A render without a new frame in between (same total) keeps the pad, so it cannot oscillate.
					if (total !== this.lastTotal) {
						const others = Math.max(0, total - this.lastTailRows);
						this.lastPad = viewport > 0 ? Math.max(0, viewport - others - lines.length - 1) : 0;
						this.lastTotal = total;
					}
					const pad = this.lastPad;
					const out = [...Array<string>(pad).fill(""), "", ...lines];
					const changed = out.length !== this.lastTailRows;
					this.lastTailRows = out.length;
					if (changed) queueMicrotask(() => this.tui?.requestRender());
					return out;
				},
				invalidate: () => {},
			};
		}
		this.tailDoc = doc;
		if (!doc.children?.includes(this.tail)) doc.addChild(this.tail);
	}

	private detachTail(): void {
		if (this.tail && this.tailDoc) this.tailDoc.removeChild(this.tail);
		this.tail = undefined;
		this.tailDoc = undefined;
		this.tailView = undefined;
		this.lastTailRows = 0;
		this.lastTotal = -1;
		this.lastPad = 0;
	}

	private getSnapshot() {
		const state = getRenderState();
		if (this.lastNextId !== undefined && state.nextId < this.lastNextId) {
			this.resetCompletedDisplayState();
		}
		this.lastNextId = state.nextId;
		const completedTaskIds = new Set(
			state.tasks.filter((task) => task.status === "completed").map((task) => task.id),
		);
		for (const taskId of this.completedTaskIdsPendingHide) {
			if (!completedTaskIds.has(taskId)) this.completedTaskIdsPendingHide.delete(taskId);
		}
		for (const taskId of this.hiddenCompletedTaskIds) {
			if (!completedTaskIds.has(taskId)) this.hiddenCompletedTaskIds.delete(taskId);
		}
		return { tasks: [...state.tasks], nextId: state.nextId };
	}

	private selectOverlayTasks(snapshot: ReturnType<TodoOverlay["getSnapshot"]>) {
		return snapshot.tasks.filter((task) => task.status !== "deleted" && !this.shouldHideCompletedTask(task));
	}

	private shouldHideCompletedTask(task: ReturnType<TodoOverlay["getSnapshot"]>["tasks"][number]): boolean {
		return task.status === "completed" && this.hiddenCompletedTaskIds.has(task.id);
	}

	/** The panel, indented one column so it lines up with the transcript and other widgets. */
	private renderWidget(theme: Theme, width: number): string[] {
		return this.renderPanel(theme, Math.max(0, width - 1)).map((line) => (line ? ` ${line}` : line));
	}

	private renderPanel(theme: Theme, width: number): string[] {
		if (this.suppressed) return [];
		const snapshot = this.getSnapshot();
		const overlayTasks = this.selectOverlayTasks(snapshot);
		if (overlayTasks.length === 0) return [];

		const overlayState = { tasks: overlayTasks, nextId: snapshot.nextId };
		this.allDone = overlayTasks.every((task) => task.status === "completed");
		if (!this.allDone) this.expandedWhenAllDone = false;
		// Pi's tool-output expansion (ctrl+o by default) also opens a collapsed panel.
		const toolsExpanded = this.uiCtx?.getToolsExpanded?.() === true;
		const collapsed = !toolsExpanded && (this.allDone ? this.isCollapsed() || !this.expandedWhenAllDone : this.isCollapsed());
		if (collapsed && this.allDone) {
			// Collapsed, but still hides after the user's next message.
			for (const task of overlayTasks) {
				if (!this.hiddenCompletedTaskIds.has(task.id)) this.completedTaskIdsPendingHide.add(task.id);
			}
		}
		const truncate = (line: string): string => truncateToWidth(line, width, "…");
		const counts = selectTodoCounts(overlayState);
		const hasActive = selectHasActive(overlayState);
		const showIds = selectShowTaskIds(overlayState);

		const headingColor = hasActive ? "accent" : "dim";
		const headingIcon = hasActive ? "●" : "○";
		const label = t("overlay.heading", OVERLAY_HEADING);
		const countText = `(${counts.completed}/${counts.total})`;
		const headingText = `${label} ${countText}`;
		const heading = truncate(`${theme.fg(headingColor, headingIcon)} ${theme.fg(headingColor, headingText)}`);

		// One compact heading plus the trailing spacer; no separate hint row.
		// Short-circuit before budget math and completed-display tracking so tasks
		// not displayed while collapsed aren't queued to hide. Resolve the key live
		// (rebinding still needs /reload). "off" can occur after collapsing and
		// editing config, so show a static localized label rather than a fake key.
		if (collapsed) {
			const key = resolveCollapseKey();
			if (getRenderState().execution) {
				const rows = executionView(getRenderState(), this.work?.());
				const current = rows.find((row) => row.status === "active") ?? rows.find((row) => row.status === "ready");
				const unresolved = rows.find((row) => row.status !== "done");
				const detail = current?.task.subject ?? (unresolved && (unresolved.task.blocked ?? `${unresolved.status}: ${unresolved.task.subject}`));
				// The key hint stays visible; the detail gives way to it on narrow widths.
				const hint = key === COLLAPSE_KEY_OFF ? "" : theme.fg("dim", ` · ${t("overlay.expandHint", OVERLAY_EXPAND_HINT).replace("{key}", key)}`);
				const room = width - visibleWidth(heading) - visibleWidth(hint);
				if (room < 4) return this.withTrailingSpacer([truncate(heading + hint)]);
				const body = detail ? truncateToWidth(` · ${sanitizeTerminalText(detail)}`, room, "…") : "";
				return this.withTrailingSpacer([truncate(heading + body + hint)]);
			}
			const hint =
				key === COLLAPSE_KEY_OFF
					? t("overlay.collapsed", OVERLAY_COLLAPSED)
					: t("overlay.expandHint", OVERLAY_EXPAND_HINT).replace("{key}", key);
			return this.withTrailingSpacer([
				this.renderCollapsedHeading(theme, width, headingColor, headingIcon, label, countText, hint),
			]);
		}

		const lines: string[] = [heading];
		// Budget for content rows (heading + tasks/summary). The rendered widget is
		// one line taller — withTrailingSpacer() appends a blank row below the panel.
		// Pi's global tool-output expansion mode is read on every render so its
		// expand/collapse shortcut also expands this live widget. Optional chaining
		// preserves compatibility with hosts predating getToolsExpanded().
		const bodyBudget = this.uiCtx?.getToolsExpanded?.() === true ? overlayTasks.length : getMaxWidgetLines() - 1;
		const layout = selectOverlayLayout(overlayState, bodyBudget);
		for (const task of layout.visible) {
			lines.push(truncate(`${theme.fg("dim", "├─")} ${formatOverlayTaskLine(task, theme, showIds)}`));
		}

		const newlyDisplayedCompletedTaskIds = overlayTasks
			.filter(
				(task) =>
					task.status === "completed" &&
					!this.completedTaskIdsPendingHide.has(task.id) &&
					!this.hiddenCompletedTaskIds.has(task.id),
			)
			.map((task) => task.id);
		for (const taskId of newlyDisplayedCompletedTaskIds) {
			this.completedTaskIdsPendingHide.add(taskId);
		}

		if (layout.hiddenCompleted === 0 && layout.truncatedTail === 0) {
			const last = lines.length - 1;
			lines[last] = lines[last].replace("├─", "└─");
			return this.withTrailingSpacer(lines);
		}

		const totalHidden = layout.hiddenCompleted + layout.truncatedTail;
		const overflowParts: string[] = [];
		if (layout.hiddenCompleted > 0) overflowParts.push(`${layout.hiddenCompleted} ${formatStatusLabel("completed")}`);
		if (layout.truncatedTail > 0) overflowParts.push(`${layout.truncatedTail} ${formatStatusLabel("pending")}`);
		const more = t("overlay.more", OVERLAY_MORE);
		const summary =
			overflowParts.length > 0 ? `+${totalHidden} ${more} (${overflowParts.join(", ")})` : `+${totalHidden} ${more}`;
		lines.push(truncate(`${theme.fg("dim", "└─")} ${theme.fg("dim", summary)}`));
		return this.withTrailingSpacer(lines);
	}

	/** Reserve counts before spending columns on the translated label or hint.
	 * ANSI-aware width/truncation matters for themes and wide-character locales.
	 * At extremely narrow widths drop label/icon before truncating the counts. */
	private renderCollapsedHeading(
		theme: Theme,
		width: number,
		color: "accent" | "dim",
		icon: string,
		label: string,
		counts: string,
		hint: string,
	): string {
		const countWidth = visibleWidth(counts);
		const prefix = `${theme.fg(color, icon)} `;
		const prefixWidth = visibleWidth(prefix);
		if (width < prefixWidth + countWidth) {
			return truncateToWidth(theme.fg(color, counts), Math.max(0, width), "…");
		}
		const labelBudget = width - prefixWidth - countWidth - 1;
		if (labelBudget < 1) return `${prefix}${theme.fg(color, counts)}`;
		const heading = `${prefix}${theme.fg(color, truncateToWidth(label, labelBudget, "…"))} ${theme.fg(color, counts)}`;
		const hintBudget = width - visibleWidth(heading) - 2;
		if (hintBudget < 1) return heading;
		return `${heading}  ${truncateToWidth(theme.fg("dim", hint), hintBudget, "…")}`;
	}

	/**
	 * Append a trailing blank line so the overlay isn't flush against the
	 * editor box. Pi's host adds a leading spacer above the widget but none
	 * below, which leaves the last "└─" row (or the "+N more" summary) glued
	 * to the input box. The empty string gives the "Todos" panel a little
	 * breathing room.
	 */
	private withTrailingSpacer(lines: string[]): string[] {
		if (lines.length === 0) return lines;
		lines.push("");
		return lines;
	}

	dispose(): void {
		this.detachTail();
		if (this.uiCtx) this.uiCtx.setWidget(WIDGET_KEY, undefined);
		this.widgetRegistered = false;
		this.tui = undefined;
		this.uiCtx = undefined;
		this.collapsed = false;
		this.expandedWhenAllDone = false;
		this.resetCompletedDisplayState();
	}
}
