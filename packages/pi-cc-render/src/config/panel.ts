/**
 * /ccstyle config panel UI.
 *
 * Rendering side effects (applyStyleMode / refreshCurrentTranscript) are injected by the renderer via
 * CcstylePanelHooks, avoiding a config -> renderer circular dependency.
 */
import { getSettingsListTheme } from "@earendil-works/pi-coding-agent";
import { Input, SettingsList, matchesKey, truncateToWidth } from "@earendil-works/pi-tui";
import type { CompactThinkingController } from "../feature/compact-thinking.ts";
import { applyStartupHeader, clearStartupHeader } from "../feature/shell/startup-header.ts";
import type { Present } from "../pifi-present.ts";
import type { ToolGroupingHooks } from "../renderer/tool/grouping.ts";
import {
	config,
	DEFAULT_CONFIG,
	DIFF_COLLAPSED_LINES_VALUES,
	DIFF_INDICATOR_MODES,
	DIFF_SPLIT_MIN_WIDTH_VALUES,
	DIFF_VIEW_MODES,
	EXCLUDE_RENDERER_CANDIDATES,
	EXPANDED_CARD_BACKGROUND_SLOTS,
	EXPANDED_INPUT_MAX_LINES_VALUES,
	EXPANDED_OUTPUT_MAX_LINES_VALUES,
	EXPANDED_PREVIEW_MAX_LINES_VALUES,
	formatExcludeRenderers,
	getCompactThinkingConfig,
	pickInputClip,
	pickPositiveInt,
	pickPositiveNumber,
	SCROLL_STEP_LINES_VALUES,
	THINKING_ANIMATION_INTERVAL_VALUES,
	THINKING_PREVIEW_LINES_VALUES,
	INPUT_CLIP_VALUES,
	WRITE_DIFF_COLLAPSED_LINES_VALUES,
	updateConfig,
	type CardBackground,
	type CompactStyleMode,
	type Config,
	type DiffIndicatorMode,
	type DiffViewMode,
} from "./config.ts";
import { editSettingsRemotely, type RemoteSection, type RemoteSetting } from "./remote.ts";

/** Rendering side effects injected by the renderer; the panel itself does not touch rendering state. */
export type CcstylePanelHooks = {
	applyStyleMode: (mode: CompactStyleMode, ctx: any, toolGrouping?: ToolGroupingHooks) => void;
	refreshCurrentTranscript: (ctx?: any, toolGrouping?: ToolGroupingHooks) => void;
};

function modeSettingDescription(mode: CompactStyleMode): string {
	if (mode === "compact") {
		return "(Experimental) One summary line per assistant round; edit/write reuse the same Diff preview settings as on.";
	}
	if (mode === "off") {
		return "Pi native tool rendering. Diff options below still apply independently.";
	}
	return "Claude Code style with rich edit/write diffs. Tune diff options below.";
}

function excludeRenderersDescription(names: readonly string[]): string {
	return names.length === 0
		? "No tools excluded. Agent always keeps its dedicated renderer. Enter to toggle common tools."
		: `Native renderer for: ${names.join(", ")}. Agent is always native. Enter to toggle.`;
}

function diffViewModeDescription(mode: DiffViewMode): string {
	if (mode === "split") return "Force side-by-side diff when width allows; otherwise unified.";
	if (mode === "unified") return "Always render a single unified diff column.";
	return "Auto: split when terminal is wide enough, otherwise unified.";
}

function diffIndicatorDescription(mode: DiffIndicatorMode): string {
	if (mode === "classic") return "Classic +/- gutters on changed lines.";
	if (mode === "none") return "No change indicators; rely on color alone.";
	return "Vertical bar indicators on changed lines (default).";
}

function expandedCardBackgroundDescription(slot: CardBackground): string {
	if (slot === "state") {
		return "Tone of the card: pending, success or error tint; summaries and thinking use the message tint.";
	}
	if (slot === "userMessageBg") {
		return "Expanded cards share the user message background. Pick another slot to tell them apart.";
	}
	if (slot === "toolPendingBg") return "Expanded cards use the theme's neutral tool background.";
	return `Expanded cards use the theme's ${slot} background.`;
}

/** Extra feature toggle item: on/off binary, description switches with state; takes effect after restart. */
function featureToggleSetting(
	id: string,
	label: string,
	onDescription: string,
	offDescription: string,
	current: boolean,
) {
	const setting = {
		id,
		label,
		description: current ? onDescription : offDescription,
		currentValue: current ? "on" : "off",
		values: ["on", "off"],
	};
	return {
		setting,
		apply(on: boolean): void {
			setting.currentValue = on ? "on" : "off";
			setting.description = on ? onDescription : offDescription;
		},
	};
}

function excludeCandidates(): string[] {
	return [...new Set([...EXCLUDE_RENDERER_CANDIDATES, ...config.excludeRenderers])].sort((a, b) =>
		a.localeCompare(b),
	);
}

function setRendererExcluded(name: string, exclude: boolean): void {
	const excluded = new Set(config.excludeRenderers);
	if (exclude) excluded.add(name);
	else excluded.delete(name);
	updateConfig({ excludeRenderers: [...excluded].sort((a, b) => a.localeCompare(b)) });
}

function buildExcludeRenderersSubmenu(
	onClose: () => void,
	onLiveChange: () => void,
): {
	render: (width: number) => string[];
	invalidate: () => void;
	handleInput: (data: string) => void;
} {
	const candidates = excludeCandidates();
	const items = candidates.map((name) => ({
		id: name,
		label: name,
		description:
			name === "Agent"
				? "Agent always uses its dedicated renderer and cannot be forced through ccstyle."
				: `Use Pi native renderer for ${name} instead of Claude Code styling.`,
		currentValue: config.excludeRenderers.includes(name) ? "exclude" : "style",
		values: ["style", "exclude"],
	}));
	const list = new SettingsList(
		items,
		Math.min(8, Math.max(4, items.length)),
		getSettingsListTheme(),
		(id: string, value: string) => {
			setRendererExcluded(id, value === "exclude");
			onLiveChange();
		},
		() => onClose(),
		{ enableSearch: candidates.length > 8 },
	);
	return {
		render: (width: number) => [
			...list.render(width),
			"",
			// Extra hint: Esc returns to the Style section list.
			truncateToWidth("  Esc back to Style settings", width),
		],
		invalidate: () => list.invalidate(),
		handleInput: (data: string) => list.handleInput(data),
	};
}

/** Manual-input submenu for numeric items: prefilled with the current value, Space cycles presets, type a number for a custom value, Enter applies, Esc cancels. */
function buildNumberInputSubmenu(
	theme: any,
	setting: { label: string; values: readonly string[]; currentValue: string },
	closeSubmenu: (selected?: string) => void,
): {
	render: (width: number) => string[];
	invalidate: () => void;
	handleInput: (data: string) => void;
} {
	const input = new Input();
	let error = "";
	input.setValue(setting.currentValue);
	input.onSubmit = (value: string) => {
		const raw = value.trim();
		if (raw === "") {
			closeSubmenu(); // empty input = cancel
			return;
		}
		if (!Number.isFinite(Number(raw))) {
			error = `Invalid number: "${raw}"`;
			return;
		}
		closeSubmenu(raw);
	};
	input.onEscape = () => closeSubmenu();
	return {
		render: (width: number) => {
			const safe = Math.max(0, Math.floor(width));
			const lines = [
				theme.fg("dim", `  ${setting.label} — custom value:`),
				...input.render(safe),
				truncateToWidth(theme.fg("dim", "  Enter to apply · Esc to go back"), safe),
			];
			if (error !== "") lines.push(theme.fg("dim", `  ${error}`));
			return lines;
		},
		invalidate: () => {},
		handleInput: (data: string) => input.handleInput(data),
	};
}

/** Section tabs for /ccstyle — matches Zentui-style "A / B / C" headers. */
type CcstyleSection = {
	id: "style" | "diff" | "thinking" | "ui" | "feature";
	label: string;
	items: any[];
};

function isForwardTabKey(data: string): boolean {
	return data === "\t" || matchesKey(data, "tab");
}

function isBackTabKey(data: string): boolean {
	// CSI Z is the common terminal encoding for Shift+Tab.
	return data === "\x1b[Z" || matchesKey(data, "shift+tab");
}

function renderPanelRule(theme: any, width: number): string {
	return theme.fg("dim", "─".repeat(Math.max(0, width)));
}

function renderSectionTabBar(
	theme: any,
	sections: readonly { label: string }[],
	activeIndex: number,
	width: number,
): string {
	const pieces: string[] = [];
	for (let i = 0; i < sections.length; i++) {
		if (i > 0) pieces.push(theme.fg("dim", " / "));
		const label = sections[i]?.label ?? "";
		pieces.push(
			i === activeIndex
				? theme.fg("text", typeof theme.bold === "function" ? theme.bold(label) : label)
				: theme.fg("dim", label),
		);
	}
	return truncateToWidth(pieces.join(""), Math.max(0, width));
}

export async function showCcstylePanel(
	ctx: any,
	hooks: CcstylePanelHooks,
	toolGrouping?: ToolGroupingHooks,
	compactThinking?: CompactThinkingController,
	/** PiFi's typed dialogs: the same settings for its clients while the panel is open. */
	present?: Present,
): Promise<void> {
	if (ctx?.mode !== "tui" || !ctx?.hasUI || typeof ctx.ui?.custom !== "function") {
		ctx.ui?.notify?.("/ccstyle requires TUI mode", "warning");
		return;
	}

	const remote = new AbortController();
	await ctx.ui.custom((tui: any, theme: any, _keybindings: any, finish: () => void) => {
		let closed = false;
		const done = () => {
			if (closed) return;
			closed = true;
			remote.abort("terminal");
			finish();
		};
		const modeSetting = {
			id: "mode",
			label: "Mode",
			description: modeSettingDescription(config.mode),
			currentValue: config.mode === "compact" ? "compact (Experimental)" : config.mode,
			values: ["on", "compact (Experimental)", "off"],
		};
		// Tracks whether a nested submenu is open so Tab switches sections
		// only at the top level (mirrors Zentui settings: Tab = switch sections).
		let nestedSubmenuOpen = false;
		let nestedHint = "";
		const excludeSetting = {
			id: "excludeRenderers",
			label: "Exclude tools",
			description: excludeRenderersDescription(config.excludeRenderers),
			currentValue: formatExcludeRenderers(config.excludeRenderers),
			submenu: (_current: string, closeSubmenu: (selected?: string) => void) => {
				nestedSubmenuOpen = true;
				nestedHint = "  Enter/Space to toggle · Esc back to Style";
				return buildExcludeRenderersSubmenu(
					() => {
						nestedSubmenuOpen = false;
						nestedHint = "";
						excludeSetting.currentValue = formatExcludeRenderers(config.excludeRenderers);
						excludeSetting.description = excludeRenderersDescription(config.excludeRenderers);
						closeSubmenu();
					},
					() => {
						excludeSetting.currentValue = formatExcludeRenderers(config.excludeRenderers);
						excludeSetting.description = excludeRenderersDescription(config.excludeRenderers);
						hooks.refreshCurrentTranscript(ctx);
					},
				);
			},
		};
		const inputClipSetting = {
			id: "inputClip",
			label: "Input clip",
			description:
				"Max characters for path/command/name in single and grouped tool summaries; 0 fits available width. Enter to type a custom value.",
			currentValue: String(config.inputClip),
			values: [...INPUT_CLIP_VALUES],
			submenu: (_current: string, closeSubmenu: (selected?: string) => void) =>
				buildNumberInputSubmenu(theme, inputClipSetting, closeSubmenu),
		};
		const diffViewSetting = {
			id: "diffViewMode",
			label: "Diff layout",
			description: diffViewModeDescription(config.diffViewMode),
			currentValue: config.diffViewMode,
			values: [...DIFF_VIEW_MODES],
		};
		const diffIndicatorSetting = {
			id: "diffIndicatorMode",
			label: "Diff indicator",
			description: diffIndicatorDescription(config.diffIndicatorMode),
			currentValue: config.diffIndicatorMode,
			values: [...DIFF_INDICATOR_MODES],
		};
		const diffSplitSetting = {
			id: "diffSplitMinWidth",
			label: "Split min width",
			description:
				"Minimum terminal width before auto/split layout uses side-by-side columns. Enter to type a custom value.",
			currentValue: String(config.diffSplitMinWidth),
			values: [...DIFF_SPLIT_MIN_WIDTH_VALUES],
			submenu: (_current: string, closeSubmenu: (selected?: string) => void) =>
				buildNumberInputSubmenu(theme, diffSplitSetting, closeSubmenu),
		};
		const diffCollapsedSetting = {
			id: "editDiffCollapsedLines",
			label: "Edit collapsed lines",
			description:
				"How many edit/diff body lines to show before the expand hint (Ctrl+O / click). Write uses its own setting below.",
			currentValue: String(config.editDiffCollapsedLines),
			values: [...DIFF_COLLAPSED_LINES_VALUES],
			submenu: (_current: string, closeSubmenu: (selected?: string) => void) =>
				buildNumberInputSubmenu(theme, diffCollapsedSetting, closeSubmenu),
		};
		const writeDiffCollapsedSetting = {
			id: "writeDiffCollapsedLines",
			label: "Write collapsed lines",
			description:
				"Write-only collapsed body lines. 0 shows ↳ created + expand hint (stats stay on the title). Enter to type a custom value.",
			currentValue: String(config.writeDiffCollapsedLines),
			values: [...WRITE_DIFF_COLLAPSED_LINES_VALUES],
			submenu: (_current: string, closeSubmenu: (selected?: string) => void) =>
				buildNumberInputSubmenu(theme, writeDiffCollapsedSetting, closeSubmenu),
		};
		const diffWordWrapSetting = {
			id: "diffWordWrap",
			label: "Diff word wrap",
			description: config.diffWordWrap
				? "Long diff lines wrap within the panel width."
				: "Long diff lines are truncated to the panel width.",
			currentValue: config.diffWordWrap ? "on" : "off",
			values: ["on", "off"],
		};
		const expandedInputSetting = {
			id: "expandedInputMaxLines",
			label: "Expanded input lines",
			description:
				"Max Input section lines in an expanded tool card. Overflow shows click to show more. Default 5.",
			currentValue: String(config.expandedInputMaxLines),
			values: [...EXPANDED_INPUT_MAX_LINES_VALUES],
			submenu: (_current: string, closeSubmenu: (selected?: string) => void) =>
				buildNumberInputSubmenu(theme, expandedInputSetting, closeSubmenu),
		};
		const expandedOutputSetting = {
			id: "expandedOutputMaxLines",
			label: "Expanded output lines",
			description:
				"Max Output section lines in an expanded tool card. Overflow shows click to show more. Default 10.",
			currentValue: String(config.expandedOutputMaxLines),
			values: [...EXPANDED_OUTPUT_MAX_LINES_VALUES],
			submenu: (_current: string, closeSubmenu: (selected?: string) => void) =>
				buildNumberInputSubmenu(theme, expandedOutputSetting, closeSubmenu),
		};
		const expandedMaxSetting = {
			id: "expandedPreviewMaxLines",
			label: "Expanded max lines",
			description: "Max TaskList body lines when expanded. Expanded diffs show every line.",
			currentValue: String(config.expandedPreviewMaxLines),
			values: [...EXPANDED_PREVIEW_MAX_LINES_VALUES],
			submenu: (_current: string, closeSubmenu: (selected?: string) => void) =>
				buildNumberInputSubmenu(theme, expandedMaxSetting, closeSubmenu),
		};
		const expandedCardBgSetting = {
			id: "expandedCardBackground",
			label: "Expanded card bg",
			description: expandedCardBackgroundDescription(config.expandedCardBackground),
			currentValue: config.expandedCardBackground,
			values: [...EXPANDED_CARD_BACKGROUND_SLOTS],
		};
		const thinkingTitleSetting = {
			id: "useSummaryTitlesAsThinkingTitle",
			label: "Summary title",
			description: "Use the latest provider summary as the active thinking title.",
			currentValue: config.useSummaryTitlesAsThinkingTitle ? "on" : "off",
			values: ["on", "off"],
		};
		const thinkingPreviewSetting = {
			id: "previewLines",
			label: "Preview lines",
			description: "Thinking preview lines; 0 hides the preview body.",
			currentValue: String(config.previewLines),
			values: [...THINKING_PREVIEW_LINES_VALUES],
			submenu: (_current: string, closeSubmenu: (selected?: string) => void) =>
				buildNumberInputSubmenu(theme, thinkingPreviewSetting, closeSubmenu),
		};
		const thinkingAnimationSetting = {
			id: "animationIntervalMs",
			label: "Animation interval ms",
			description: "Thinking title animation interval for the next thinking run.",
			currentValue: String(config.animationIntervalMs),
			values: [...THINKING_ANIMATION_INTERVAL_VALUES],
			submenu: (_current: string, closeSubmenu: (selected?: string) => void) =>
				buildNumberInputSubmenu(theme, thinkingAnimationSetting, closeSubmenu),
		};
		const thinkingDimSetting = {
			id: "dimThinkingText",
			label: "Dim thinking text",
			description: config.dimThinkingText
				? "Thinking text uses the theme's dim color."
				: "Keep the default thinking text color.",
			currentValue: config.dimThinkingText ? "on" : "off",
			values: ["on", "off"],
		};
		const timestampsSetting = {
			id: "showTimestamps",
			label: "Timestamps",
			description: config.showTimestamps
				? "Right-aligned times on prompts, blocks and event rows."
				: "No times on prompts, blocks or event rows.",
			currentValue: config.showTimestamps ? "on" : "off",
			values: ["on", "off"],
		};
		const startupHeaderSetting = {
			id: "showStartupHeader",
			label: "Startup header",
			description: config.showStartupHeader
				? "Context map and interactive startup resources on new sessions."
				: "Use Pi's native startup header instead.",
			currentValue: config.showStartupHeader ? "on" : "off",
			values: ["on", "off"],
		};
		const scrollStepSetting = {
			id: "scrollStepLines",
			label: "Scroll step",
			description: "Mouse wheel scroll lines in fullscreen mode.",
			currentValue: String(config.scrollStepLines),
			values: [...SCROLL_STEP_LINES_VALUES],
			submenu: (_current: string, closeSubmenu: (selected?: string) => void) =>
				buildNumberInputSubmenu(theme, scrollStepSetting, closeSubmenu),
		};

		// Feature toggles are read at extension load; changes apply after /reload.
		const agentSummaryToggle = featureToggleSetting(
			"enableAgentSummary",
			"Agent summary",
			"Append per-round tool stats after each agent turn. Next restart applies.",
			"Agent summary disabled.",
			config.enableAgentSummary,
		);
		const restorePromptToggle = featureToggleSetting(
			"restoreInterruptedPrompt",
			"Restore interrupted prompt",
			"Escape before the model responds puts the prompt back in the editor. Next restart applies.",
			"Interrupted prompts stay in the transcript only.",
			config.restoreInterruptedPrompt,
		);
		const bashHighlightToggle = featureToggleSetting(
			"highlightBashOutput",
			"Highlight ! output",
			"Syntax-highlight ! command output when its language is known (a file it prints, a diff, JSON).",
			"! command output stays one color.",
			config.highlightBashOutput,
		);
		const featureToggles: Record<string, { apply: (on: boolean) => void; live?: boolean }> = {
			enableAgentSummary: agentSummaryToggle,
			restoreInterruptedPrompt: restorePromptToggle,
			highlightBashOutput: { ...bashHighlightToggle, live: true },
		};

		const onSettingChange = (id: string, value: string) => {
			// Feature toggles map 1:1 to boolean config fields; they apply after restart.
			const featureToggle = featureToggles[id];
			if (featureToggle) {
				updateConfig({ [id]: value === "on" } as Partial<Config>);
				featureToggle.apply(value === "on");
				ctx.ui.notify(`Updated ${id}: ${value}${featureToggle.live ? "" : " (next restart)"}`, "info");
				return;
			}
			switch (id) {
				case "inputClip":
					updateConfig({
						inputClip: pickInputClip(value),
					});
					inputClipSetting.currentValue = String(config.inputClip);
					break;
				case "mode": {
					// Option values carry an Experimental marker; after selection restore to the real mode value.
					const mode: CompactStyleMode =
						value === "compact (Experimental)" ? "compact" : (value as CompactStyleMode);
					modeSetting.description = modeSettingDescription(mode);
					hooks.applyStyleMode(mode, ctx, toolGrouping);
					return;
				}
				case "excludeRenderers":
					excludeSetting.currentValue = formatExcludeRenderers(config.excludeRenderers);
					excludeSetting.description = excludeRenderersDescription(config.excludeRenderers);
					return;
				case "diffViewMode":
					updateConfig({ diffViewMode: value as DiffViewMode });
					diffViewSetting.description = diffViewModeDescription(config.diffViewMode);
					break;
				case "diffIndicatorMode":
					updateConfig({ diffIndicatorMode: value as DiffIndicatorMode });
					diffIndicatorSetting.description = diffIndicatorDescription(config.diffIndicatorMode);
					break;
				case "diffSplitMinWidth":
					updateConfig({
						diffSplitMinWidth: pickPositiveInt(value, DEFAULT_CONFIG.diffSplitMinWidth, 40, 300),
					});
					diffSplitSetting.currentValue = String(config.diffSplitMinWidth);
					break;
				case "editDiffCollapsedLines":
					updateConfig({
						editDiffCollapsedLines: pickPositiveInt(
							value,
							DEFAULT_CONFIG.editDiffCollapsedLines,
							1,
							500,
						),
					});
					diffCollapsedSetting.currentValue = String(config.editDiffCollapsedLines);
					break;
				case "writeDiffCollapsedLines":
					updateConfig({
						writeDiffCollapsedLines: pickPositiveInt(
							value,
							DEFAULT_CONFIG.writeDiffCollapsedLines,
							0,
							500,
						),
					});
					writeDiffCollapsedSetting.currentValue = String(config.writeDiffCollapsedLines);
					break;
				case "diffWordWrap":
					updateConfig({ diffWordWrap: value === "on" });
					diffWordWrapSetting.description = config.diffWordWrap
						? "Long diff lines wrap within the panel width."
						: "Long diff lines are truncated to the panel width.";
					break;
				case "expandedInputMaxLines":
					updateConfig({
						expandedInputMaxLines: pickPositiveInt(
							value,
							DEFAULT_CONFIG.expandedInputMaxLines,
							1,
							5_000,
						),
					});
					expandedInputSetting.currentValue = String(config.expandedInputMaxLines);
					break;
				case "expandedOutputMaxLines":
					updateConfig({
						expandedOutputMaxLines: pickPositiveInt(
							value,
							DEFAULT_CONFIG.expandedOutputMaxLines,
							1,
							5_000,
						),
					});
					expandedOutputSetting.currentValue = String(config.expandedOutputMaxLines);
					break;
				case "expandedPreviewMaxLines":
					updateConfig({
						expandedPreviewMaxLines: pickPositiveInt(
							value,
							DEFAULT_CONFIG.expandedPreviewMaxLines,
							10,
							50_000,
						),
					});
					expandedMaxSetting.currentValue = String(config.expandedPreviewMaxLines);
					break;
				case "expandedCardBackground":
					updateConfig({ expandedCardBackground: value as CardBackground });
					expandedCardBgSetting.description = expandedCardBackgroundDescription(
						config.expandedCardBackground,
					);
					break;
				case "useSummaryTitlesAsThinkingTitle":
					updateConfig({ useSummaryTitlesAsThinkingTitle: value === "on" });
					break;
				case "previewLines":
					updateConfig({ previewLines: pickPositiveInt(value, DEFAULT_CONFIG.previewLines, 0) });
					thinkingPreviewSetting.currentValue = String(config.previewLines);
					break;
				case "animationIntervalMs":
					updateConfig({
						animationIntervalMs: pickPositiveNumber(value, DEFAULT_CONFIG.animationIntervalMs),
					});
					thinkingAnimationSetting.currentValue = String(config.animationIntervalMs);
					break;
				case "dimThinkingText":
					updateConfig({ dimThinkingText: value === "on" });
					thinkingDimSetting.description = config.dimThinkingText
						? "Thinking text uses the theme's dim color."
						: "Keep the default thinking text color.";
					break;
				case "showTimestamps":
					updateConfig({ showTimestamps: value === "on" });
					timestampsSetting.description = config.showTimestamps
						? "Right-aligned times on prompts, blocks and event rows."
						: "No times on prompts, blocks or event rows.";
					break;
				case "showStartupHeader": {
					const enabled = value === "on";
					updateConfig({ showStartupHeader: enabled });
					startupHeaderSetting.description = config.showStartupHeader
						? "Context map and interactive startup resources on new sessions."
						: "Use Pi's native startup header instead.";
					if (enabled) applyStartupHeader(ctx);
					else clearStartupHeader(ctx);
					break;
				}
				case "scrollStepLines":
					updateConfig({
						scrollStepLines: pickPositiveInt(value, DEFAULT_CONFIG.scrollStepLines, 1, 50),
					});
					scrollStepSetting.currentValue = String(config.scrollStepLines);
					break;
				default:
					return;
			}
			compactThinking?.updateConfig(getCompactThinkingConfig());
			hooks.refreshCurrentTranscript(ctx);
			ctx.ui.notify(`Updated ${id}: ${value}`, "info");
		};

		const sections: CcstyleSection[] = [
			{
				id: "style",
				label: "Style",
				items: [modeSetting, excludeSetting],
			},
			{
				id: "feature",
				label: "Features",
				items: [agentSummaryToggle.setting, restorePromptToggle.setting, bashHighlightToggle.setting],
			},
			{
				id: "ui",
				label: "UI",
				items: [
					expandedInputSetting,
					expandedOutputSetting,
					expandedMaxSetting,
					expandedCardBgSetting,
					inputClipSetting,
					startupHeaderSetting,
					scrollStepSetting,
				],
			},
			{
				id: "diff",
				label: "Diff",
				items: [
					diffViewSetting,
					diffIndicatorSetting,
					diffSplitSetting,
					diffCollapsedSetting,
					writeDiffCollapsedSetting,
					diffWordWrapSetting,
				],
			},
			{
				id: "thinking",
				label: "Thinking",
				items: [
					thinkingTitleSetting,
					thinkingPreviewSetting,
					thinkingAnimationSetting,
					thinkingDimSetting,
					timestampsSetting,
				],
			},
		];

		if (present) {
			// The exclude submenu has no values of its own: one choice per tool instead.
			const exclusions = (): RemoteSetting[] =>
				excludeCandidates().map((name) => ({
					id: `exclude:${name}`,
					label: `${name} renderer`,
					currentValue: config.excludeRenderers.includes(name) ? "exclude" : "style",
					values: ["style", "exclude"],
				}));
			const remoteSections = (): RemoteSection[] =>
				sections.map(({ id, label, items }) => ({
					id,
					label,
					items: items.flatMap((item) => (item.id === excludeSetting.id ? exclusions() : [item])),
				}));
			const apply = (setting: RemoteSetting, value: string) => {
				if (setting.id.startsWith("exclude:")) {
					setRendererExcluded(setting.id.slice("exclude:".length), value === "exclude");
					excludeSetting.currentValue = formatExcludeRenderers(config.excludeRenderers);
					excludeSetting.description = excludeRenderersDescription(config.excludeRenderers);
					hooks.refreshCurrentTranscript(ctx);
					return;
				}
				setting.currentValue = value;
				onSettingChange(setting.id, value);
			};
			void editSettingsRemotely(present, remoteSections, apply, remote.signal).then(
				() => {
					if (!remote.signal.aborted) done();
				},
				() => {
					/* the terminal panel stays in charge */
				},
			);
		}

		let activeSection = 0;
		const settingsTheme = getSettingsListTheme();
		const lists = sections.map(
			(section) =>
				new SettingsList(
					section.items,
					Math.min(8, Math.max(section.items.length, 1)),
					settingsTheme,
					onSettingChange,
					() => done(),
					{ enableSearch: false },
				),
		);

		const activeList = () => lists[activeSection]!;

		const switchSection = (delta: number) => {
			if (nestedSubmenuOpen) return;
			activeSection = (activeSection + delta + sections.length) % sections.length;
		};

		/** Numeric item: when the selected item has a submenu + values, Space only cycles presets and does not open the submenu. */
		const cyclePresetInList = (list: InstanceType<typeof SettingsList>): boolean => {
			const internal = list as unknown as {
				submenuComponent: unknown;
				items: {
					id: string;
					currentValue: string;
					submenu?: unknown;
					values?: readonly string[];
				}[];
				selectedIndex: number;
			};
			if (internal.submenuComponent) return false;
			const item = internal.items[internal.selectedIndex];
			if (!item?.submenu || !item.values?.length) return false;
			const i = item.values.indexOf(item.currentValue);
			item.currentValue = item.values[i === -1 ? 0 : (i + 1) % item.values.length]!;
			onSettingChange(item.id, item.currentValue);
			return true;
		};

		return {
			render(width: number): string[] {
				const safeWidth = Math.max(0, Math.floor(width));
				const rule = renderPanelRule(theme, safeWidth);
				const body = activeList().render(safeWidth);
				// Drop SettingsList's built-in hint — the panel footer below is the single source.
				while (body.length > 0 && body[body.length - 1] === "") body.pop();
				const listHintIndex = body.findIndex(
					(line) =>
						typeof line === "string" &&
						(line.includes("Enter/Space to change") || line.includes("Esc to cancel")),
				);
				const listBody = listHintIndex >= 0 ? body.slice(0, listHintIndex) : body;
				while (listBody.length > 0 && listBody[listBody.length - 1] === "") listBody.pop();

				// Frame: top rule · tabs · mid rule · settings · mid rule · footer · bottom rule
				return [
					rule,
					renderSectionTabBar(theme, sections, activeSection, safeWidth),
					rule,
					...listBody,
					rule,
					truncateToWidth(
						theme.fg(
							"dim",
							nestedHint ||
								"  Enter/Space to change · Enter on numbers types a custom value · Tab/Shift+Tab to switch sections · Esc to close",
						),
						safeWidth,
					),
					rule,
				];
			},
			invalidate() {
				for (const list of lists) list.invalidate();
			},
			handleInput(data: string) {
				if (!nestedSubmenuOpen && isForwardTabKey(data)) {
					switchSection(1);
					tui.requestRender();
					return;
				}
				if (!nestedSubmenuOpen && isBackTabKey(data)) {
					switchSection(-1);
					tui.requestRender();
					return;
				}
				const list = activeList();
				// Space cycles presets (numeric items do not enter the submenu); Enter opens the submenu to enter a custom value.
				if (data === " " && cyclePresetInList(list)) {
					tui.requestRender();
					return;
				}
				list.handleInput?.(data);
				tui.requestRender();
			},
		};
	});
	remote.abort("terminal");
	// After the panel is removed the main transcript remounts; refresh once more to catch a switch whose tree scan failed while it was open.
	hooks.refreshCurrentTranscript(ctx, toolGrouping);
}
