# pi-cc-render

Claude Code-style transcript rendering for Pi: one-line tool summaries that expand on click or Ctrl+O, consecutive tool calls grouped into a card, rich side-by-side or unified diffs for `edit` and `write`, codemode calls summed up in one row (what the script used and how many calls failed) that opens into its calls and then its full output, syntax-highlighted `!` command output, compact thinking with the provider's summary as its title (when Pi hides thinking blocks; Ctrl+O opens it with the tool output, as in Claude Code), a per-turn tool summary, and a startup context map with interactive resource listings. In fullscreen mode cards react to hover, click to expand, and a back-to-bottom button appears when you scroll up.

Example of a tool card and a grouped card (illustration, not a screenshot). A bash row says what the command does: a `# description` comment on its first line, else a summary of the parsed command (for example `Run check (npm), then git status in app`); short one-liners such as `ls -la` stay as they are:

~~~
  Read src/index.ts (offset=1, limit=40)
  ↳ 40 lines · click to show more

  Bash Run check (npm) in pi-cc-render · Grep "renderToken" src · Edit src/index.ts (+3 -1)
  ↳ 3 tools · click to show more
~~~

Part of [Pi Plugins](https://github.com/justmytwospence/pi-plugins). Reference: <https://pi-plugins.vercel.app/plugins/pi-cc-render/>.

This component is a port of [pi-cc-extensions](https://github.com/minuque/pi-cc-extensions) by minuque (MIT). Only the renderer and its companions are included here; see [What is not included](#what-is-not-included).

## Install

Install the suite and select only this component. Merge this object into the `packages` array of `~/.pi/agent/settings.json` (or a trusted project's `.pi/settings.json`):

```json
{
  "source": "git:github.com/justmytwospence/pi-plugins",
  "extensions": ["packages/pi-cc-render/src/index.ts"],
  "skills": [],
  "prompts": [],
  "themes": ["packages/pi-cc-render/themes/cc-dark.json", "packages/pi-cc-render/themes/cc-light.json"]
}
```

Alternatively, `pi install git:github.com/justmytwospence/pi-plugins` loads every suite component; use `pi config` to keep only the ones you want, then `/reload`. Do not also enable pi-cc-extensions: both patch the same Pi components and register `/ccstyle`.

To try it alone from a checkout of the suite repository, for one run:

```sh
pi -e ./packages/pi-cc-render
```

Pi supplies the peer dependencies. Syntax highlighting inside diffs uses `@shikijs/cli` when it can be resolved from the package directory (it is an `optionalDependencies` entry, installed by `npm ci` in a checkout); without it diffs render with the theme colours only.

## Commands

| Command | Effect |
|---|---|
| `/ccstyle` or `/ccstyle panel` | Open the settings panel (Style, Features, UI, Diff, Thinking tabs) |
| `/ccstyle on` | Claude Code style with rich diffs (default) |
| `/ccstyle compact` | One summary line per assistant round (experimental) |
| `/ccstyle off` | Pi's native rendering; diff settings still apply to `edit`/`write` |
| `/ccstyle status` | Print the full configuration |

Panel changes apply to the current transcript immediately and are saved. Feature toggles apply after `/reload`.

## Themes

`cc-dark` and `cc-light` are registered through the package manifest; pick them with `/theme` or `theme` in `~/.pi/agent/settings.json`.

## Configuration

`~/.pi/agent/pi-cc-render.json` (`PI_CODING_AGENT_DIR` overrides the directory). The old `pi-cc-extensions.json` is not read. Every key is optional; invalid values fall back to the defaults shown.

```jsonc
{
  // style
  "mode": "on", // on / compact / off
  "excludeRenderers": [], // tools that keep their own renderer; Agent always does

  // features
  "enableAgentSummary": true, // per-turn tool summary after agent_end (2+ tools)
  "restoreInterruptedPrompt": true, // Escape before the model responds puts the prompt back in the editor
  "highlightBashOutput": true, // syntax-highlight ! / !! output when its language is known (applies at once)
  "readableBash": true, // bash rows show a description or summary; expanded Input is the formatted, highlighted command
  "expandedBashInputMaxLines": 20, // expanded Input lines for a bash call (never below expandedInputMaxLines)

  // ui
  "expandedInputMaxLines": 5, // expanded tool Input lines; overflow shows a hint
  "expandedOutputMaxLines": 10, // expanded tool Output lines; overflow shows a hint
  "expandedPreviewMaxLines": 40, // max lines for expanded TaskList bodies
  "expandedCardBackground": "state", // "state" tints a tool card by its tone (pending, success or error; summaries and thinking use customMessageBg), or a fixed theme bg slot: userMessageBg, toolPendingBg, customMessageBg, selectedBg, searchMatchBg, toolSuccessBg, toolErrorBg
  "showTimestamps": true, // right-aligned human-readable times on your prompts, on blocks and on event rows
  "inputClip": 0, // path/command clip length in summaries; 0 = fit width, else 8..500
  "showStartupHeader": true, // suppress native logo/tips; show Models, context map and interactive resource listings; false keeps Pi's native header
  "scrollStepLines": 3, // fullscreen mouse wheel step (1..50)

  // diff
  "diffViewMode": "auto", // auto / split / unified
  "diffIndicatorMode": "bars", // bars / classic / none
  "diffSplitMinWidth": 120, // min terminal width for side-by-side columns (40..300)
  "editDiffCollapsedLines": 24, // edit body lines before the expand hint (1..500)
  "writeDiffCollapsedLines": 0, // write body lines; 0 = creation summary only (0..500)
  "diffWordWrap": true, // wrap long diff lines instead of truncating

  // thinking
  "useSummaryTitlesAsThinkingTitle": true, // latest provider summary as the thinking title
  "previewLines": 3, // thinking preview lines; 0 hides the body
  "animationIntervalMs": 90, // title animation interval
  "dimThinkingText": false // dim thinking body text
}
```

### Startup splash

Once the conversation starts, one blank row separates the splash from the first message. `/splash` adds the splash to the transcript again at that point: resources, the context map and models as they are now, folded to fit one screen. It is a snapshot built once when first drawn, so it neither polls nor re-plans as the chat grows, and it is not sent to the model.

With `showStartupHeader` enabled, the native logo/tips header is suppressed. It stays suppressed through `/reload`, `/new`, `/resume` and forks, which reset extension UI before rebinding; turning the setting off in `/ccstyle` restores it. When startup details are shown, the splash lists Extensions first, followed by Context, Skills, Prompts and MCP, then the occupied-context chart, with Models last. In quiet/details-hidden mode, both the resource listing and map are hidden. The map shows **estimated occupied context**, not the whole model window. It separates known loaded System text, Files, advertised Skills, prepared visible Tools and MCP declarations, and retained History; it does not charge unused skill files, installed-but-undeclared tools or historical system messages again. The splash's sections and chart share Pi's one-cell left inset. The chart is a proportional strip with category labels above it. Within each category, contrasting shades show the largest source, second-largest source, and their combined remainder; each block shows its percentage of that category when the label fits. Sources too small to occupy four cells join the remainder rather than being stretched into false slivers. There are no black dividers or extra chart rows. MCP compares servers; other categories compare their child sources. A "Small category totals" key below the strip gives the amounts that did not fit above their small segments; it does not add tokens to the estimate. The category colors identify sources, not server health. One summary line shows the occupied estimate, its percentage of the selected model's total window, and the current model with its effort level when available; an unknown window or over-capacity estimate is labelled rather than hidden. Before retained history the title says “Starting context”; afterward it says “Context”. The estimate can change with the session, selected model and late tool availability, but is not a measured prefill or billing count: request hooks may add content later, provider framing/tokenization differs, and hidden or unavailable declarations cannot be safely attributed. The chart is display-only within the startup resource listing, above the chat and never in the editor.

Models are grouped by provider ID. With pi-model-waterfall loaded, providers follow its subscription order and are numbered (`1 anthropic`, `2 openai`, ...); a rung it would use shows its most-used quota window (`1 anthropic · week 62%`), and a rung it would skip right now is dimmed and its heading says why: `resets 3h` when an allowance is at 95% or more, `off` when the rung is deliberately disabled, `unverified` when its credentials or quota cannot be checked. That state is read from the router's background assessment, never fetched while rendering. Providers outside the waterfall follow alphabetically. Virtual models, such as plan-mode's planner/worker pairs, are not listed; `/model` selects them. Without the waterfall, providers are alphabetical. The Google group displays available subscription-backed Antigravity Gemini/Gemma routes with `antigravity-` removed from their labels; clicks still use the original model IDs. It does not substitute potentially API-billed native Google routes or show cross-vendor Antigravity Claude/GPT routes; those remain available through native `/model` when authenticated. Favorites retain a muted solid star and appear first within each provider, while the current model retains its green marker. Models, Context and MCP use a balanced, width-aware column layout: ordered groups stack vertically within each column, and even a single MCP scope can split into columns of at least two entries when that saves rows. Skills, Prompts and Extensions use per-column widths rather than leaving space for the longest entry in every column. The collapsed splash measures Pi's header, existing chat, editor and footer once each time it is shown, then fits the terminal rows left after them, its diagnostics and the chart, so a resized pane refits without measuring Pi again; it shows every list when possible, otherwise folds only entire sections or subsections, marked `+N hidden`. Ctrl+O reveals everything in the same styled layout, with normal scrolling when it cannot fit; `/model` and `/mcp` remain keyboard paths to hidden choices. An extremely short pane still scrolls rather than dropping headings, diagnostics or the chart. In fullscreen, an unmodified left click on a model selects it for **this session only**, not the global default. A favorite's displayed thinking suffix applies after successful selection. Switching is refused while a turn runs; use `/model` in regular mode. Model selection changes the active context window shown in the chart above Models.

The MCP section lists all configured servers, including `enabled: false`, grouped by project, user and extension. Disabled server names are dim. In fullscreen, clicking a server opens Pi's native `/mcp` manager after a notification naming that server; it **does not focus the server**, toggle it, sign in or write configuration. Choose any action in the native manager yourself; those actions have Pi's normal persistence behavior. Clicks are refused during a running turn. `/mcp` is the keyboard path in regular mode.

| Marker | Meaning |
| --- | --- |
| Green `■` | Connected (including servers with zero tools) |
| Dim `□` | Disabled, disconnected, connecting or unknown (disabled names are dimmed) |
| Amber `□` | Needs sign-in |
| Red `□` | Failed |

Each MCP row has one square indicating connection state, not context inclusion. A connected row shows `N · ~X tok`: the live tool count and the estimated tokens in that server's directly visible prepared tool declarations, respectively. These are distinct measures and can differ; unavailable counts use `?`, and unavailable token estimates use `? tok`. Non-connected rows show neither metric. Individual rows exclude declarations that cannot be attributed to a server. When origin attribution is known, the MCP heading shows the estimated total, including unattributed MCP declarations; its category swatch corresponds to the chart, not connection state. Estimates are not provider billing.

Models use a muted `★` for favorites and a green highlight and `●` for the current model.

The MCP listing refreshes for as long as the splash exists, including late state, tool-count and configuration changes. Configuration files are stat-checked on polling ticks and parsed only when changed, never during rendering. This updates the display only: Pi still needs `/reload` to apply externally edited MCP configuration; the splash neither applies configuration nor connects servers. Compact warning/error icons and counts in the heading replace Pi's per-server startup warning while the section is shown; configuration warnings remain. Open the native manager for failure details. Use `/mcp` to resolve server problems.

Live state comes from Pi 1.2–1.4's built-in `/mcp` command, source-checked as `builtin:mcp`, through read-only argument completions and its non-TUI status projection. This relies on private text formats, not a public structured status API. Tool presence alone does not establish health: zero-tool and resource-only servers can be connected, and unavailable state is shown as `unknown`. Changes to Pi's projections can make live status unavailable.

### Readable bash calls

A collapsed `bash` row shows, in order: the first line of the command when it is a `# description` comment (not a shebang); otherwise a deterministic summary of the parsed command (no model call), such as `Search "x" in src`, `git log (5 commits)`, `Run check (npm)`, `Read a.ts (lines 1-40)`, `Run python script (30 lines)`, `On nuc: chezmoi update`; otherwise the command. The summary drops `cd x &&` (shown as `in x`), env prefixes, redirects, and trailing `| head` or `| grep` filters, and shows the first step plus `(+N more steps)` for long chains. Commands of 40 characters or fewer on one line show themselves. The expanded Input is the command alone, formatted with shfmt (`sh-syntax`, an optional dependency loaded on first use; without it only the line breaking below applies), with long `&&`, `||`, `|` and `;` chains put one step per line, highlighted as bash, and a `# timeout` line when one was set. Set `readableBash` to `false` for the old rendering.

### Interrupted prompts

As in Claude Code, pressing Escape before the model has streamed anything (text, thinking or a tool call) puts the prompt that started the run back into the editor, so you can edit and resend it. Once output has started, Escape only interrupts. Only prompts typed in the interactive editor are restored, as text (attached images are not); steering and follow-up messages are already returned to the editor by Pi. If the editor then holds text (a restored queue or a draft typed during the run), the prompt goes before it, separated by a blank line.

The interrupted prompt stays in the transcript and the session, so resending it adds a second copy to the context.

## Coexisting with other tool renderers

A tool whose extension provides `renderCall`, `renderResult` or `renderShell: "self"` is still restyled unless its name is listed in `excludeRenderers`. Suite components such as pi-bg and pi-subagents that draw their own tool output should be listed there (the panel's Exclude tools entry toggles common names; any name can be added to the file). The suite's `herdr`, `offer_prompt`, `offer_terminal` and plan-mode tools (`enter_plan_mode`, `plan_mode_complete`, `plan_subagents`, `ask_planner`, `planner_answer`) keep their own renderer without being listed. The `Agent` tool always keeps its dedicated renderer.

A tool can instead keep only its result row: with `ccstyleOwnResult: true` on its definition, pi-cc-render draws the call row and places the tool's own `renderResult` under it (pi-bg uses this for its live task line). pi-bg's `bg_run`, `bg_wait`, `bg_logs` and `bg_kill` read as command rows: `Bash <command> · background job`, `Wait <task>`, `Task log <task>`, `Stop <task>`, in single and grouped cards alike.

## How it works

The renderer patches Pi's `ToolExecutionComponent`, `AssistantMessageComponent` and the interactive mode's `doRender` on the shared class prototypes, and registers the patches in a process-wide registry so a `/reload` replaces rather than stacks them. In TUI mode it also wraps terminal input to see SGR mouse packets for hover, click and wheel.

`write` is re-registered on `session_start` with a wrapper that records the previous file content so the result can be rendered as a diff. If another extension already owns `write`, this component yields and shows a notice instead of a diff.

pi-tui's `Markdown` is not touched, so pi-prose-width's measure applies inside thinking, assistant messages and the agent summary. Compact thinking wraps its plain text itself, at the same measure: it reads pi-prose-width's state from the shared `Markdown` prototype, so `/prose-width` changes it too. The footer is left to Pi or pi-status-footer.

## What is not included

Compared with pi-cc-extensions 0.9.10, this component does not include the custom footer, `/context`, `@` session and subagent references, the `/clear` and `/exit` aliases, the extended Working message, or the Markdown enhancements (Mermaid, admonitions, URL linking). Their configuration keys (`enableSessionReference`, `enableSubagentAutocomplete`, `enableContextCommand`, `enableWorkingMessage`, `enableAliases`, `enableCustomFooter`, `footer*`) are ignored.

## Requirements and costs

Nothing external. It reads `~/.pi/agent/pi-cc-render.json` at load and writes it when the panel changes a value. Diff syntax highlighting loads `@shikijs/cli` lazily and only when it is resolvable; bash formatting loads `sh-syntax` the same way.

## Limitations

The patches rely on private members of pi-coding-agent and pi-tui; a Pi release that renames them disables the affected feature rather than the whole extension. Mouse interaction needs a terminal that reports SGR mouse events.

## Development

```sh
cd packages/pi-cc-render
npm ci
npm run check
```

`check` runs `tsc --noEmit` and then the Vitest suite (`test/**/*.test.ts`). The tests cover configuration, the diff and summary renderers, and a load through Pi 1.1.0's `DefaultResourceLoader`, with no model calls.

## License

MIT. See [LICENSE](./LICENSE), which carries the upstream notices for minuque (pi-cc-extensions), tifandotme (pi-compact-thinking) and MasuRii (pi-tool-display, see [ATTRIBUTION.md](./src/renderer/tool/diff/ATTRIBUTION.md)).
