/**
 * The step between a codemode card's summary and its full output, reached only with the mouse: a card opened by a click
 * lists its sub-calls first, and the next click shows everything. Pi only knows `expanded`, so preview is an extra mark on
 * an expanded tool's renderer state. Any other setExpanded (Ctrl+O, a collapse) clears it.
 */
import { COMPONENT_TOOL_RENDER_MODE } from "../../utils/patch-keys.ts";
import { CODEMODE_TOOL_NAME, codemodeCalls } from "./codemode.ts";

const previews = new WeakSet<object>();
let openingByMouse = false;

export function isPreview(state: unknown): boolean {
	return typeof state === "object" && state !== null && previews.has(state);
}

/** A settled script that called tools and is drawn by this package; without calls there is nothing between summary and output. */
function canPreview(tool: any): boolean {
	return (
		tool?.toolName === CODEMODE_TOOL_NAME &&
		tool[COMPONENT_TOOL_RENDER_MODE] === true &&
		tool.isPartial !== true &&
		codemodeCalls(tool.result).length > 0
	);
}

/** Runs before every tool setExpanded. */
export function syncPreview(tool: any, expanded: boolean): void {
	const state = tool?.rendererState;
	if (!state || typeof state !== "object") return;
	if (expanded && openingByMouse && canPreview(tool)) previews.add(state);
	else previews.delete(state);
}

/** Run a synchronous mouse action whose setExpanded(true) opens previews. */
export function openByMouse<T>(action: () => T): T {
	const outer = openingByMouse;
	openingByMouse = true;
	try {
		return action();
	} finally {
		openingByMouse = outer;
	}
}

export function openToolCard(card: any): void {
	openByMouse(() => card.setExpanded(true));
}

/** Whether an expanded tool, or any tool of an expanded group, is in preview. */
export function hasPreview(card: any): boolean {
	if (!card?.expanded) return false;
	if (card.rendererState) return isPreview(card.rendererState);
	return Array.isArray(card.children) && card.children.some((tool: any) => isPreview(tool?.rendererState));
}

/** Take a preview, or every preview of a group, to the full output. False when there is none. */
export function advancePreview(card: any): boolean {
	if (!hasPreview(card)) return false;
	card.setExpanded(true);
	return true;
}
