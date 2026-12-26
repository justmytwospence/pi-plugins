---
title: Status footer
description: Read session state and control models, workflow and approvals from a compact, provider-aware footer.
plugin: pi-status-footer
---

## Quick reference

- **Use it for:** See project, Git, model, context, notices and account usage without replacing the editor.
- **Enable:** Select `packages/pi-status-footer/src/index.ts` with [`pi config`](/guides/install/#enable-an-explicit-subset).
- **Controls:** `/status` details/on/all/native/working/mcp; existing model/workflow/approval keys and visible-value clicks in fullscreen Pi. `/waterfall` belongs to the optional model-router extension. No new global shortcut.
- **Settings:** No JSON settings for modes; custom footer, active-provider limits, working stats and MCP chip on by default; selections persist in the session.
- **Requirements, cost & privacy:** TUI; Git/quota sources optional, Nerd Font for icons. No inference calls. Authenticated usage requests send account credentials, not conversation text.
- **Integrations & limits:** Optional companion actions, a plan worker's build and wait-message priority. Missing providers leave their controls absent. Load Vim before the footer. Regular terminals remain keyboard-operated; quota/cost estimates are not invoices and MCP is an approximation.

Status footer replaces Pi's footer, not its task widgets or tool rendering. It keeps Pi's working indicator and only appends run statistics to its message. It emphasizes the current project, model, context usage and account limits, leaving detailed accounting available on demand.

## Enable and requirements

Select `packages/pi-status-footer/src/index.ts` using [Install & select](/guides/install/). All 36 suite entries load by default, and one Git pin versions the selected components together.

The footer runs in Pi's terminal UI; print, JSON and RPC sessions do not start its background work. Git supplies repository measurements. Each footer row leads with a Nerd Font icon (folder, git branch, robot with a brain before the reasoning level, sitemap for workflow, shield for approvals, tachometer, book, cogs, microchip, archive, hourglass; on the context row a plug for MCP and a magic wand for skills; in the notices row a shield for the tool gate, or a bell); without Nerd Font symbol support they draw as placeholders, and the status text stays readable. Use the suite's tested Pi version from the installation guide rather than assuming an older component minimum covers its current UI hooks.

**No Jev or other model calls are made by this extension.** It does perform local Git work, read usage caches and, when credentials are available, make authenticated account-usage requests. Those requests are distinct from paid inference. It does not need a subscription to show ordinary model and context information.

## Controls and layout

| Command | Effect |
| --- | --- |
| `/status` or `/status details` | Show measurements, sources and unavailable reasons, plus controls diagnostics. |
| `/status on` | Show the custom footer with active-provider limits only. |
| `/status all` | Also show other configured remote-provider readings within the footer's row budget. |
| `/status native` | Immediately restore Pi's built-in footer. |
| `/status working on` or `off` | Toggle the working-row statistics (default on). |
| `/status mcp on` or `off` | Toggle the built-in MCP chip (default on). |

The selections are stored in session metadata, excluded from model context, and survive reload/resume. New sessions start with the custom footer and both extras on. Native mode restores the display but still keeps cached account readings fresh; the working row is independent of the footer mode. Unload the extension if you do not want its background work.

The first row shows project and Git state. Model/reasoning and workflow sit on separate rows, and approvals stay separate. While a [worker](/plugins/pi-plan-mode/#choosing-who-implements) builds an approved plan, the model row names it and the model the session returns to, as `opus-5.5 building · then fable-5.2` (an example), and `consulting` while your model answers `ask_planner`; the `then` part is dropped first at narrow widths. A virtual model, such as the waterfall router, shows the model that last answered, as `auto → sonnet-5.5`. Between model and reasoning, the row names the [family](/plugins/pi-model-families/#hybrid-families) whose tier ladder applies to the model that answers: a hybrid while it is on and within quota, as `gpt-6.3-astra · AstraOpus` (hyphens between capitalized words are dropped), else the model's route, as `gpt-6.3-astra · OpenAI`. It is read-only, needs neither pi-model-families nor the waterfall, is absent for a model outside the known routes and for a virtual model that has not answered yet, and is the first part of the row dropped at narrow widths. It appears only in the terminal footer, not in the one-row footer below a dialog. At 60 columns and up, a one-cell inset gives every row breathing room without imposing aligned columns. Labels use natural single-space spacing. Project and model anchor the display with accent color; section labels, ordinary readings and reset countdowns stay subdued. A dim leading icon identifies every row, and a git-branch icon marks the branch. Bold readings and Pi's native thinking-level colors distinguish the model's reasoning setting. Warm caches and ready services are green; warnings and errors keep their semantic colors. Distinct pieces of information share a dim `·` separator; reset countdowns have no parentheses. Quota windows use concise `Claude` or `Codex` labels, and stale readings are muted and explicitly labeled. Recognized companion notices use sentence-case labels without colons: `Gate`, `Plan`, `Marimo`, `Background` (`Bg` when narrow) and `Pressure`. The gate's tally joins Approvals. Standalone plan mode supplies workflow but not approvals. Plan's `/planners` hint and cache qualifiers also use dot separators. Background rows preserve service states and prioritize failed tasks over routine work. Unfamiliar publisher formats and third-party notices remain unchanged. Narrow terminals omit the decorative padding. Context follows. Where supported, the editor's top and bottom borders become the usage gauge while retaining its mode colors and scroll markers, and Pi's working spinner and message stay at the left of the top border. An editor without compatible border hooks keeps its borders and gets a footer gauge instead. A [pi-subagents](/plugins/pi-subagents/) session draws this footer and editor gauge for the child: its directory, model, reasoning level, context and cost, with main's account limits and notices. Other-session chrome is read-only: it does not inherit main's control hints or clickable actions.

Workflow is a bold lowercase landmark: `work`, `chat` or `plan`. Their theme roles are respectively `success`, `thinkingLow` and `customMessageLabel`; actual hues depend on the theme. The badge also marks workflow transitions in the transcript, while explanations, key hints and other secondary details remain quiet. Approvals are a separate axis, not part of the badge; their row leads with the mode (`auto`, `yolo`) in the same bold lowercase style, without a label. When published by tool-gate, `prompts on` or `prompts off` appears on that same row; clicking it opens the same Approvals picker as the mode. Missing state is not assumed to be on.

While a dialog waits on you (an extension holds `herdr:blocked` on Pi's event bus, as the questionnaire, the tool gate and plan approval do), the footer shrinks to one row with no active controls or primary key hints: workflow badge when available, project, branch, model, reasoning and context percentage, plus any active phase. At narrow widths it prioritizes the badge and phase; other details can shorten or disappear. herdr-web-ui reads a Pi dialog off the screen only when no more than two lines follow its key hint, and an activity row (pi-bg's shells, subagents) may take the other. Everything else returns when the dialog closes. The event is the trigger; the footer does not require Herdr itself to be installed.

Terminal labels and rows on this page are examples, not screenshots.

### Control rows and key hints

Each control row has one primary hint immediately after its content, as a dim ` · <key>` suffix without alignment padding: the first effective configured `app.model.select` key for the model row (when it has none, the first `app.thinking.cycle` key for a reasoning model), the provider's workflow key for workflow, and its approval key for Approvals. The layout reserves space for the hint before fitting content, but drops hints at very narrow widths to retain critical state; core control rows never wrap. Context and other telemetry rows gain no invented global keys.

Simplified examples, omitting icons and other rows, with the [optional personal keymap](/guides/keyboard/#optional-personal-profile) (`alt+p` is not a suite default):

Two model/workflow rows:

```text
gpt-6-sol · reasoning high · auto off · alt+p
work · shift+tab
```

While a plan worker builds, the model row also names the model the session returns to (an example, not a screenshot):

```text
opus-5.5 building · then fable-5.2 · reasoning high · alt+p
```

A separate Approvals row follows, for example:

```text
auto · alt+a
```

### Fullscreen clicks

With the actual main editor focused in fullscreen Pi, a plain single left click on a visible value invokes its owner action:

| Visible value | Action |
| --- | --- |
| Model or provider; model-row trailing hint (the effort-cycle key's hint cycles effort instead) | Native model picker. |
| Reasoning level | Stage the next reasoning level, using the same cycle as the configured native key. |
| Work/Chat/Plan badge | Cycle workflow. |
| Approval value (`auto`, `yolo`, etc.) or its trailing hint | Open the approvals picker; do not silently enable Yolo. |
| Context percentage | Open the context breakdown. |
| `S1 Jev`, `S1 OpenAI` or `S1 unavailable` | Open the System 1 waterfall picker when its provider offers the action. |
| Skills | Open the skills preview. |
| Cache | Read-only cache status; no warming, compaction or spending. |
| MCP | Open Pi's native MCP manager when pi-cc-render supplies the bridge. |

Only the visible value and its applicable trailing hint are hit targets. Padding, separators, omitted/truncated labels and row whitespace are inert. Resize or stale session state invalidates old targets. Dialogs, native selectors, overlays, blocked holds and another opening action suspend footer clicks; model/picker mutations also require idle. Selection, dragging, wheel and double-click gestures retain their existing owners. **Regular terminal mode stays keyboard-operated.**

If a click does not work, inspect `/status details` for the current controls state, available layout widths and the last mouse event or refusal reason. Diagnostics retain only the latest event in memory, not draft text or credentials. Check focus, overlays and busy state, then verify in your actual fullscreen terminal: idle with Sidebar closed first, after `/reload`, and with Sidebar open. Isolated component tests alone cannot establish that the complete input path works in a particular terminal.

Actions are optional capabilities, not synthetic prompts or draft replacements. Without the owner, information can remain visible but its action is absent: use `/context`, `/cache-guard status`, `/mcp`, `/mode`, `/approvals` or native controls as applicable. Context and Skills clicks require pi-context plus pi-cc-render's narrow read-only context-metadata bridge, because accurate prompt options are exposed only on the SDK's command context. Without that bridge, `/context` remains available and those click actions are omitted rather than showing an empty breakdown. Neither this metadata bridge nor pi-cc-render's MCP bridge requires its startup splash to be visible. Notebook names keep their existing terminal hyperlinks; this is not a new general mouse layer.

Git uses `branch * ↑N ↓N !` (example; suffix terms are optional), with single
spaces between the branch and each mark. `*` appears iff any staged, unstaged,
untracked or conflicted work exists. `↑N`/`↓N` show nonzero commit divergence;
`!` comes last iff conflicts or an unfinished Git operation exist, or status
is unreadable. Unknown status without a known branch shows only `!`;
a known branch identity remains visible. Clean/zero terms, worktree markers,
no-upstream and upstream-missing labels are hidden. No file, hunk or staging
counts appear in the compact UI.

Detailed `/status` retains unique changed-path and staged/unstaged/untracked/conflict
counts, known upstreams and errors. Staged-and-unstaged paths and renames each
count once. Untracked directories expand to individual files
(`--untracked-files=all`), excluding ignored files. Ahead/behind use the cached
upstream without fetching, with explicit `--ahead-behind`; a missing cached ref
does not imply zero divergence. Detached HEAD uses `detached:<sha7>`; unborn
repositories retain their branch name. Outside a Git repository, the project
remains without a Git segment. Polling retains `--no-optional-locks`.

Extension notices wrap onto their own row. Account limits appear last and explicitly show percent **used**. Narrow terminals shorten secondary segments rather than treating display width as a character count. Warning and error colors begin at 70% and 90% used.

A useful inspection sequence is `/status all`, followed by `/status details` to check every discovered source, window and unavailable reason, then `/status on` to return to the compact active-provider view. The compact footer keeps at most two account rows; additional sources are counted rather than expanding the client row budget.

## Settings-cycle preview

Workflow (including standalone Plan), reasoning and approval cycles share a preview. Repeated or mixed cycles update one combined, UI-only transcript line, with hidden append-only snapshots; preview text does not enter model context. For example, `Settings pending · Workflow plan · Effort high` shows targets, not effective settings. A pending restrictive mode is **not yet protection**. The footer shows targets on existing semantic rows without pending/applying suffixes; only the chat line labels the phase, and the client row budget does not grow. Only final changed settings apply; a round trip to all original values finishes `Settings unchanged` without invoking setters.

Keyboard cycles commit when all participating modifiers are released if release reporting is negotiated through the actual terminal path and the current held state is confirmed. SSH, Herdr and tmux paths are negotiated, not assumed to support it. Otherwise, including first or fast interactions while negotiation or held state is unconfirmed, unmodified keys, pointer and programmatic cycles, the final choice applies after 1000 ms of inactivity; each accepted cycle restarts that fallback. A confirmed hold has no unconditional timeout: if a release is lost with no later input, it cannot be distinguished from a continuing hold. Each batch has its own transaction; consecutive completed successful or unchanged batches reuse one UI-only history row until a boundary such as submit, an explicit choice, unrelated output or navigation. The row shows the latest batch, not an aggregate of earlier changes.

With the custom footer active, the native reasoning key and footer click share staging. Without an active footer, native reasoning retains stock behavior; native model cycling is unchanged. Explicit picker, command and tool choices remain immediate, and plan/tool approvals still require confirmation.

Optional effort keys step the reasoning level one notch up or down instead of cycling, stopping at the model's lowest and highest levels, through the same staging. They are off by default; bind them in `~/.pi/agent/pi-status-footer.json` as `{ "effortKeys": { "up": "ctrl+right", "down": "ctrl+left" } }` and `/reload`. `ctrl+left`/`ctrl+right` are also Pi's stock word-motion keys (with `alt+left`/`alt+right`); the extension shortcut wins in the prompt, and removing them from `tui.editor.cursorWordLeft`/`cursorWordRight` and `app.tree.foldOrUp`/`unfoldOrDown` in `keybindings.json` avoids the conflict warning.

An ordinary prompt flushes the pending selection before it proceeds. If application fails, the message is not sent; recover interactive text from native prompt history. The footer does not replace a newer editor draft. Leaving main focus, opening a dialog or selector, external model or relevant setting changes, session/branch navigation, compaction and shutdown/reload cancel pending previews. Restored interrupted history is never reapplied; compaction does not guarantee retention of old lines. `/status details` includes sanitized preview diagnostics.

## Optional model waterfall

The separate [Model waterfall](/plugins/pi-model-waterfall/) extension owns the startup model choice and `/waterfall` command. The footer shows the session's actual model, which the waterfall may have chosen at startup, and reads its optional, credential-free snapshot; without that extension it remains a standalone status display.

## Working row and MCP chip

While a run streams, Pi's working indicator reads `Working (↓ 1,234 tokens · 12s)` (example) instead of `Working`. Pi's spinner, color and base label stay; only the parenthesized statistics are added through `setWorkingMessage`. Tokens are the streamed text and thinking at four characters per token until the provider's stream reports `usage.output`, which then replaces the estimate. Elapsed time counts from the agent's start across the run's turns and appears once the run has lasted three seconds, or as soon as there are tokens to show. The message refreshes once a second only while a turn is in progress. Normally Pi's default message is restored when a turn or run ends, on shutdown or reload, and when the row is turned off. An active wait override keeps priority until its owner releases. The token count starts over with each turn.

With pi-bg enabled, `bg_wait` (and pi-subagents' turn-end wait for async calls) claims working-message priority through the optional `pi-plugins.working-message.v1` event. Its `Waiting on…` text (example) stays above token/time decoration, so the two timers do not alternate messages. The newest active claim wins, updates preserve its priority, and releases are owner-specific. On the final release, normal decoration resumes if a turn is still active. Both plugins work alone; no companion or new setting is required.

Pi's built-in MCP extension publishes no status; its connections are only visible in `/mcp`. The footer approximates them as `MCP 2/3` (example) on the context row, followed by the number of loaded skills: servers whose tools (from `builtin:mcp`, exposure not `hidden`) are registered, over those plus the servers enabled in `mcp.json` (the user file, and the project's `.pi/mcp.json` when the project is trusted). A shortfall uses the warning color. It is an approximation: a dropped connection keeps its tools, a server with no tools is invisible, and needs-auth, failed and connecting are not told apart, so `/mcp` remains the source of truth. The chip is absent when there is no built-in `/mcp` command, when another extension registers `/mcp`, and whenever an extension publishes an `mcp` status (such as pi-mcp-adapter), whose text then takes the chip's place, unchanged. Tools and `mcp.json` (by modification time) are reread every five seconds, on `mcp_servers_change` and after each turn; rendering itself still reads nothing.

Both features are ported from [pi-cc-extensions](https://github.com/minuque/pi-cc-extensions) by minuque (MIT); the component's `LICENSE` carries that notice.

## Understand the measurements

The optional [System 1](/plugins/pi-system1/) chip shows only the classifier in use on the existing Context row, `S1 Jev` or `S1 OpenAI`: the backend that answered the last main-registry request unless it is cooling down, otherwise the first configured backend that is not. It shows neither the configured order nor a fallback marker; this is recent provenance, not a rewritten preference. `S1 unavailable` marks an exhausted/unavailable chain. A child's notice does not assert a main-registry route. Click the value or use `/system1 status` for order, default targets, actual requests and cooldown details.

System 1 owns failure/fallback notifications and bounded retries; the footer neither classifies nor probes providers to display the chip. Local configuration does not verify entitlement, API credits or the funding source. Compact, blocked and other-session read-only views do not offer the control. This API-classifier waterfall is independent of the chat-model `/waterfall` and its subscription quota readings.

Context is Pi's estimate against the actual model window. An unknown value, including immediately after compaction, is not zero usage. Cache state/timer, MCP and skills belong on this row, not the model row. `Cache cold`, `Cache unknown` and `Cache broken` (cache guard's alarm: requests keep re-billing the conversation) name those states explicitly; `model changed` and `prefix changing` are lower-priority qualifiers. Estimated timers retain their `~` marker (for example, `Cache ~4:12`) on the same Context row, never as a separate notice. The cache-guard provider still owns timer semantics. Cache reuse in details measures the last assistant prompt on the current branch/model; it does not predict the next cache hit. See [Cache and cost](/recipes/cache-cost/).

Estimated session cost uses recorded token-price usage, including tool, summary and warming records and abandoned branches. It is not an invoice or proof of subscription billing. Unreported external-agent work cannot be counted. Git line counts cover all uncommitted tracked changes against HEAD, not only this agent's edits; untracked files affect the changed-path summary but not those counts.

Quota data becomes stale after ten minutes or when its reset time passes. Failed refreshes preserve the last reading and do not invent a reset to zero. Missing percentages remain unknown; subscription allowances, API throttles, balances and session cost are different measurements.

Percentages show **used**, not remaining. Ordinary windows retain routine countdowns when a future reset is known. The selectively displayed Fable window appears above 70% used, including exhaustion, regardless of days remaining; otherwise it appears only when over its seven-day usage trajectory and less than 48 hours from reset. Fable requires a known percentage and future reset. Unknown or past-reset data does not imply replenishment. No provider reports usage past 100%. Each row also shows what the account can spend past its limits: what it has used, what is left, and whether requests draw on it now. Claude shows `extra usage on · $441.50 used · no cap` (example) dimly while it stands by, `$Y left` when a monthly cap is set, and nothing about the cap when it is unknown; at 100% that turns red as `billing extra usage · $76.73 used · $23.27 left` (example), or reads `extra usage cap reached` or `limit reached · extra usage off`. Codex shows `still allowed` while ChatGPT keeps serving, `on credits · N credits left` when prepaid credits pay, `limit reached · no credits` (or the balance) once it stops, and a positive balance dimly below the limit. Antigravity shows its Google One AI credit balance (`N AI credits left`, `no AI credits`) without claiming it is in use, since Pi's Antigravity provider may not spend credits and a full model-scoped window does not block every model.

## Account data and configuration

Claude account readings come from `https://api.anthropic.com/api/oauth/usage` using Pi's own Anthropic subscription login (through Pi's model registry, which handles refresh), so they describe Pi's own account. The shared read-only library caches validated windows for five minutes under `${XDG_CACHE_HOME:-~/.cache}/pi-subscription-usage/`, keyed to a credential digest and guarded by an account lock; the `anthropic-ratelimit-unified-*` headers on each Anthropic response update the 5h and week windows in between. A different or refreshed credential cannot reuse another account's cached allowance. When Pi has no Anthropic subscription login, readings come from Claude Code's shared `oauth-usage.json` in the same directory instead. That is the Claude Code account, which may differ from Pi's account; when refreshing it, the extension reads Claude Code's OAuth token from macOS Keychain or its credentials file, sends it only to the same endpoint, and coordinates through a `.fetch.lock` directory.

Codex readings use Pi's separate `openai-codex` OAuth login and its token's account identifier for `https://chatgpt.com/backend-api/wham/usage`. The footer displays the one Codex account row for both modern `openai` and `openai-codex` models, including by default on modern OpenAI, without claiming its quota governs that inference app. `/status all` and `/status details` deduplicate those provider aliases. The account-bound reader reuses fresh windows for five minutes under `${XDG_CACHE_HOME:-~/.cache}/pi-subscription-usage/`, fetched by one session at a time. Each refresh revalidates Pi's separate Codex login; missing or changed credentials clear the previous account's reading. Passive Codex events and response headers request a reader refresh instead of directly publishing identity-free values. Both usage requests have five-second timeouts and send authentication/account information, not conversation text or file contents.

Modern `openai` Sign in with ChatGPT and `openai-codex` have no verified quota/app mapping in Pi. The latter's OAuth token is used **only** to read ChatGPT's undocumented quota endpoint, never for the waterfall's inference. The modern OAuth and Codex tokens expose non-comparable account identifiers, so a different subject does not establish different accounts; the user reports one OpenAI account. A small modern OAuth model turn succeeded, but did not establish that the Codex allowance governs that app/model. Until identity and plan/app-window applicability are verified, the OpenAI rung is ineligible even when Codex usage is visible. The modern token is not sent to the Codex endpoint. [OpenAI usage settings](https://chatgpt.com/settings/usage) remain available for manual comparison. Verified local Ollama or localhost inference shows `Local · no account quota` (example), not zero or unlimited; unknown remote providers and API-key accounts without subscription data show limits unavailable.

For Google AI Ultra (`google-ai-ultra`, Pi's native Google AI Ultra plan login at `https://generativelanguage.googleapis.com/v1beta`), the footer reads the pooled monthly allowance from `generativelanguage.googleapis.com/v1alpha:getUsagePerUserQuota` using Pi's `google-ai-ultra` OAuth token (cached for 5 minutes and shared across all four Gemini models), showing `Google AI Ultra month <N>% used · resets in <duration>` (and surfacing monthly HTTP 429 `Retry-After` exhaustion immediately). It never sends its OAuth token to Antigravity endpoints and never borrows Antigravity's quota.

For Google Antigravity, local OAuth can supply read-only project and quota information from internal provider endpoints. The `Antigravity` row shows scoped windows such as `Gemini 5h`, `Gemini weekly`, `Neon medium` and `Neon xhigh` (example labels), not an invented overall percentage. For a physical Neon model, the footer derives the exact low/medium/high/xhigh quota variant from its effective thinking level and refreshes when that level changes. All shared Gemini and exact Neon variant windows bind; Neon is the only automatic Google waterfall candidate. At narrow widths the most-used threshold/full window takes priority over healthy detail, with Neon-specific windows winning equal-value ties. Missing, mismatched, malformed or refused quota is unavailable, not spare allowance; stale or reset-due readings remain explicitly marked rather than assuming a reset. `/status details` shows scope, pool, exact variant, usage and reset. A missing project or vault-held credential without quota capability is likewise unavailable. The footer does not onboard a project or switch accounts. Muse SDK availability comes from `PI_MUSE_BINARY` or `muse` via `usage --json`, using the CLI's own login and environment; this read-only collector makes no model call. pi-muse-bridge's `muse-code` models (identified by the bridge's `muse-code-local` key, despite their `http://localhost` URL) run `muse exec` on the same signed-in CLI and read the same usage, except while `META_API_KEY` is set, which could bill an API key instead. A missing CLI or null subscription allowance is unavailable; a window with no usage yet says so rather than showing zero. The CLI's v1 `allowance.window` and `allowance.weekly` windows can provide percent used and millisecond reset times; a null or unknown envelope remains unavailable, never zero. Its signed-in CLI subscription is distinct from a separately billed Meta Model API key. Google and Muse readings are held in memory rather than a new credential-bearing disk cache.

There is no plugin JSON settings file for the footer modes; use the commands above. Without a local Claude Code login, `PI_STATUS_FOOTER_CLAUDE_USAGE_CMD` can name an available command that prints usage JSON. That is an optional external integration, not a bundled command or an automatic remote connection.

## Optional integrations and limitations

No companion is required. Cache guard contributes its clock and trimming estimate. Background work, machine pressure and notebook statuses receive dedicated rows. A pending reload from pi-reload-all leads the footer as its top row with what it waits on, Stash can show a restoration hint, pi-sidebar's waiting heads-up note gets its own row under the editor (clicking it or its key opens Sidebar), and anthropic-billing-guard can annotate the Claude limits row. Unrecognized status shapes remain unchanged rather than disappearing; model and workflow rows are separate, as are approvals; an extension's `mcp` status joins the context row, and planner-run notices stay in the general status row. The remote-client status allowance remains 13 rows for the whole below-editor region, including activity pills and separators.

Load an editor replacement that does not wrap its predecessor, such as pi-vim, before this footer. A wrapping editor integration such as pi-stash does not have that ordering restriction. Disable other footer owners or uncoordinated working-message writers before using `/reload`; pi-bg's wait messages are explicitly coordinated, not a conflict; otherwise it can replace this footer or working row after startup. `/reload` is sufficient to replace footer controls; a full Pi restart should not be necessary. pi-cc-extensions in particular is superseded by the suite and should not be enabled; [pi-cc-render](/plugins/pi-cc-render/) leaves the footer to this component.

In RPC mode, the plugin skips TUI footer, editor, Git, and MCP work and publishes only a concise `subscription-usage` status for the active model's provider; the bundled PiFi adapter renders it as a composer tracker whose popover lists each limit window with its use and reset (falling back to the generic Status panel when the adapter is absent). The adapter reads the plugin's structured usage state (`pifi.state.v1`) and falls back to parsing the status text on older hosts. Where PiFi offers `quota.windows.v1`, the adapter also attaches each window's unrounded percentage, reset, original observation time and a stable id for the limit, with the provider and the sign-in that was read (`pi`, `claude-code` or `muse-cli`), so PiFi can forecast limits; the tracker looks the same. A Codex reading includes an opaque SHA-256 key derived from the provider and its account id, never from a token, so PiFi can match one account across machines. Other providers name no stable account and send no key. A window without a reliable time or id is left out rather than guessed. Rendering itself performs no filesystem, subprocess or network work; asynchronous refreshes supply its data. This separation does not make the whole extension offline. For conflicts and missing readings, see [Troubleshooting](/guides/troubleshooting/) and the [source and tests](https://github.com/justmytwospence/pi-plugins/tree/main/packages/pi-status-footer).
