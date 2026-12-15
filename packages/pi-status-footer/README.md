# pi-status-footer

A [pi](https://pi.dev) extension that replaces only pi's footer using its public API.
It leaves task widgets and tool rendering alone, and keeps whichever editor is
installed (pi's, pi-vim's), redrawing only its two border lines as the context
gauge. It uses pi's current theme, without background color blocks or animation.
While the agent runs, it adds streamed-output and elapsed-time statistics to
pi's own working indicator message, keeping pi's spinner. Other plugins' working
rows (pi-sidebar's) get the same statistics over `pi.events` (channel
`pi-plugins.working-stats.v1`, `src/working.ts`) while they are on. Views of another
session (pi-subagents' subagent sessions) get this footer and the editor gauge filled
with that session's directory, model, thinking level, context and cost, keeping main's
accounts and statuses (channel `pi-plugins.session-chrome.v1`, `src/session-chrome.ts`).
Every footer row
leads with a dim Nerd Font icon: folder (project), git branch, robot
(model) with a brain before the reasoning level, sitemap (workflow), shield (approvals),
tachometer (context), book (marimo), cogs (background), microchip (pressure), refresh
(pending reload), archive (stash), a four-pointed star (heads-up), and hourglass (limits). On the context row a plug marks MCP and a magic
wand skills. In the notices row, the tool gate's shield marks its own notices; the first notice's icon leads the row, a
bell otherwise. Without a Nerd Font they draw as placeholders;
all labels and readings remain readable. Other status text is preserved.
While a dialog holds `herdr:blocked`, the footer shrinks to one row: workflow badge
when available, project, branch, model, reasoning, context and any active phase.
At narrow widths the badge and phase take priority; other details can shorten or
disappear. This leaves herdr-web-ui room to read the dialog and an activity row
such as pi-bg's tasks.

## Install

Install the suite and select `packages/pi-status-footer/src/index.ts` with `pi config`:

```sh
pi install git:github.com/justmytwospence/pi-plugins
pi config
```

One Git revision versions every selected component. Never enable a second standalone copy of the footer. From a local suite checkout, `pi -e ./packages/pi-status-footer` loads this component's own manifest without requiring its siblings. See the [public reference](https://pi-plugins.vercel.app/plugins/pi-status-footer/) for exact subset settings and compatibility.

## Controls

Do not enable `pi-cc-extensions` alongside this footer: its footer and working
message replace this one after startup or reload. Its working-row stats and MCP
chip are part of this component now.

- `/status on`: custom footer, limits for the active provider only (default).
- `/status all`: also show configured subscription accounts within a two-row
  budget (the modern OpenAI and Codex aliases count as one Codex account row).
- `/status native`: restore Pi's built-in footer immediately.
- `/status` or `/status details`: show detailed measurements and explain sources.
- `/status working on|off`: the working-row statistics (default on).
- `/status mcp on|off`: the built-in MCP chip (default on).
The separately selectable [pi-model-waterfall](../pi-model-waterfall/README.md) extension
owns `/waterfall` and may switch a new interactive session to the first subscription model
under quota at startup. This footer neither switches nor routes models: it shows the
session's actual model. When the extension is present, it publishes a detached,
credential-free `pi-plugins.model-waterfall.v1` snapshot, which the footer reads without a
new row, control, or inference request. The footer works without it. pi-muse-bridge's `muse-code` provider (identified by
its `muse-code-local` key) reads the same signed-in Muse CLI usage as `muse-sdk`, despite
its `http://localhost` URL, unless `META_API_KEY` is set.

The selections persist in the session without entering model context. New sessions
start with the custom footer and both extras on. Native mode still keeps the cached account
readings fresh; the working row is independent of the footer mode.

## Layout

1. Project and Git summary, `branch * ↑N ↓N !` (example; optional suffix terms):
   single spaces separate the branch and every mark. Yellow `*` appears iff any
   staged, unstaged, untracked or conflicted work exists; green `↑N` and red `↓N` for nonzero commit divergence;
   red `!` last iff conflicts or an unfinished Git operation exist, or Git status is unreadable. Unknown status
   without a known branch shows only `!`; a known branch identity remains visible.
   Clean/zero terms, worktree markers and absent/missing-upstream labels are hidden.
   No path, hunk or staging counts appear in the compact UI. Detailed `/status`
   retains counts, known upstreams and errors. Unborn repositories keep their
   branch name; detached HEAD shows `detached:<sha7>`. Outside a Git repository,
   the Git summary stays quiet and the project remains visible. Model and labeled
   reasoning level get their own left-aligned row immediately below. Waiting/errors
   appear on that model row and take priority. While a pi-plan-mode worker builds an approved plan, the model row names it and
   the model the session returns to, as `opus-5.5 building · then fable-5.2` (example),
   and `consulting` while your model answers `ask_planner`; the `then` part is dropped
   first at narrow widths. A virtual model such as the waterfall router shows the model
   that last answered, as `auto → sonnet-5.5`. Workflow and Approvals rows follow
   when their respective providers publish them; neither is invented when absent.
2. `Context 32% used`. The gauge itself is the editor's border lines, above and
   below the prompt: the used share of the width in heavy rule (accent, then the
   warning and error colors), the rest in the editor's own border color, so pi-vim's
   mode colors still show. Scroll markers (`↑ 3 more`) stay centered on it, and
   pi's working spinner and message keep their place at the left of the top
   border while the agent works. An
   editor without pi's border hooks keeps its borders, and the gauge stays in the
   footer. An extension that installs an editor without wrapping the previous one
   (pi-vim) must load before this one; pi-stash wraps, so its order is free.
   The rest of what fills the context follows on the same row: the MCP chip
   (below) and the number of loaded skills. Being lowest priority, they are the
   first to go when the row is narrow.
3. Other extensions' status notices, only when present. Notices wrap rather than
   disappearing at the right edge. Existing task widgets are not duplicated.
4. Provider/account limits explicitly labeled as percent **used**, with reset
   countdowns when supported. Last, since they are usually the longest rows.

The bold lowercase workflow badge is a landmark in the footer and on workflow
transitions in the transcript: `work`, `chat` or `plan`.
Their theme roles are `success`, `thinkingLow` and `customMessageLabel`,
respectively; actual hues depend on the theme. Explanations, key hints
and other secondary details stay subdued. Approvals remain a separate axis: their
row leads with the mode itself (`auto`, `yolo`), bold in the same style, without a label.

Terminal labels and rows in this document are examples, not screenshots.

### Companion extensions

None are required. When installed, their statuses move into the row they describe
instead of the status row:

System 1's optional Context chip shows only the classifier in use (`S1 Jev` or `S1 OpenAI`): the backend that answered last unless it is cooling down, otherwise the first configured backend that is not. It does not show the configured order or mark a fallback; `S1 unavailable` marks an unavailable chain. This is recent provenance, not a rewritten preference. Click the value to open the same waterfall picker as `/system1`; `/system1 status` explains targets, attempts and cooldowns. System 1 owns failure notifications. Rendering never classifies, probes or verifies funding, and the control is absent in blocked or other-session read-only chrome. The classifier waterfall is separate from chat-model `/waterfall` routing and subscription quotas.

| Extension | Status | Shown as |
| --- | --- | --- |
| pi-system1 | Structured order, recent-route and health snapshot | `S1 Jev`, `S1 OpenAI` or `S1 unavailable` on Context; no new row |
| pi-cache-guard | `cache 4:12`, `cache cold`, `cache broken` | `Cache 4:12` or `Cache ❄` on the context row (warm in green, cold in the warning color), or `Cache broken` in the error color when cache guard's alarm is up |
| pi-tool-gate | `workflow: work (shift+tab to cycle)` and `⏵⏵ auto mode on (alt+a to cycle)` | separate Workflow and Approvals rows, with key hints and the gate tally on Approvals |
| pi-plan-mode | workflow status | standalone work/plan workflow; any Approvals row remains independent |
| pi-cache-guard (Jev trimming, key `lean-context`) | `lean: −12k tok` | `Lean −12k tok` on the context row |
| anthropic-billing-guard | `extra usage x3` | `3 requests billed to extra usage` on the Claude limits row |
| pi-reload-all | `reload pending: typing` | `Reload pending · typing` as the top row, just under the editor, until the reload runs |
| pi-stash (and @saadjs/pi-stash) | `prompt stashed` | `Stashed · "first line…" +2 lines · ctrl+s to restore` just under the editor (below Reload pending); with several drafts `Stashed 3 · …`, previewing the newest |
| pi-sidebar (key `sidebar-headsup`) | `✦ heads up (2) · tradeoff: text` | `Heads up +1 · tradeoff · "text…" · ctrl+' to read` on its own row under the editor (below Stashed) while notes wait in a closed Sidebar; the text fills the row, and clicking the label, text or key opens Sidebar |
| pi-marimo (keys `marimo`, `marimo-2`, ...) | `marimo: fit.py · running Data loading › Model fit (12s) · 1 error` | `Marimo fit.py · …` on a row per notebook under the context row, in key order: the notebook (bold) and its kernel; when narrow, the section becomes its deepest heading. A notebook that is `not open` (pi-marimo's server waiting for you) is dimmed, and when pi-marimo links its name (OSC 8) the row keeps the link, which Pi's fullscreen TUI opens on a click. An older pi-marimo's single row also names the other notebooks after `also` (a count when narrow) |
| pi-marimo (key `marimo-lens`) | `lens: fit.py · S1 "make this blue" · S2` | `Lens fit.py · S1 make this blue · S2` on its own row under the marimo row (eye icon), only while marimo-lens selections are open; when narrow, notes go first |
| pi-bg | `bg: tests 2:14 · vite ready · lint ✗` | `Background tests 2:14 · vite ready · lint ✗` on its own row under that: running jobs with their time, services with their state, then what ended in the last minute; when narrow, what ended fine goes first |
| pi-pressure | `pressure: cpu 97 ↑ hot · mem warn · top vitest` | `Pressure cpu 97 ↑ · mem warn · top vitest` on its own row under that, values in the level's color, `↑`/`↓` while a signal is moving; when narrow, the process and eased signals go first |

Without them nothing changes. A status whose text no longer has the expected shape,
or a billing notice with no Claude limits row to attach to, stays in the status row
unchanged, so a notice is never lost. Planner-run statuses stay in the status row; the tool-gate count joins the
Approvals row when there is one. The recognized tool-gate status displays as
`Gate 2 auto · 0 pushed back · 1 asked` (example). Recognized planner-run
notices use `Plan A working · /planners` (example). Model-change and
unconfirmed cache states display as `Cache ❄ · model changed` and
`Cache ❄ · unconfirmed`. Background rows shorten their label to `Bg` when
needed, preserve service states, and prioritize failed tasks over routine work.

Estimated session cost, cache reuse, raw token counts, Git line counts, OAuth details, age and compaction
counts are available through `/status details`, not crowded into the footer.

### Working row

While a run streams, pi's working indicator reads `Working (↓ 1,234 tokens · 12s)`
(example) instead of `Working`: pi's spinner, color and base label are kept, and
only the parenthesized statistics are added through `setWorkingMessage`. Tokens
are the streamed text, thinking and tool-call arguments at four characters per
token, or the provider's `usage.output` when that is larger (Anthropic reports
only a placeholder of a few tokens until the response ends).
Elapsed time counts from the agent's start, across the run's turns, and shows
once the run has lasted three seconds or as soon as there are tokens to show;
before that pi's message is left alone. The message refreshes once a second
only while a turn is in progress, and pi's default is restored the moment a
turn or run ends, on shutdown or reload, and when the row is turned off. The
count starts over with each turn. `/status working off` disables it.

With pi-bg enabled, a `bg_wait` message (and pi-subagents' turn-end wait for async calls) takes priority over these statistics through the optional `pi-plugins.working-message.v1` event. Its `{ owner, message? }` payload claims priority when a message exists and releases that owner when omitted. The newest active claim wins; updating it preserves priority, and releasing an older wait cannot clear a newer one. The footer merges the override above its normal message, so timer refreshes do not alternate `Waiting on…` and `Working…` (example labels). After the final release, normal decoration resumes if a turn is active. Neither plugin requires the other; pi-bg also paints its native message directly when standalone. Contract copies in both packages' `src/working-message.ts` stay identical.

### MCP chip

Pi's built-in MCP extension publishes no status: its connections are only
visible in `/mcp`. The footer approximates them as `MCP 2/3` on the context
row: servers whose tools (from `builtin:mcp`, exposure not `hidden`) are
registered, over those plus the servers enabled in `mcp.json` (the user file,
and the project's `.pi/mcp.json` when the project is trusted). A shortfall
takes the warning color. It is an approximation: a dropped connection keeps
its tools, a server with no tools is invisible, and needs-auth, failed and
connecting are not told apart; `/mcp` remains the source of truth. The chip
is absent when no built-in `/mcp` command exists, when another extension
registers `/mcp`, and whenever any extension publishes an `mcp` status
(pi-mcp-adapter), whose text is shown unchanged in its place. Tools are reread
from memory and `mcp.json` by modification time every five seconds, on
`mcp_servers_change` and after each turn; rendering still reads nothing.
`/status mcp off` disables it.

At 60 columns and up, all rows have a one-cell inset. Narrower terminals omit
that padding. Labels use natural single-space spacing, not aligned columns.
Project and model anchor the display with accent color; section labels and
ordinary readings stay neutral. Each row's leading icon identifies it at a glance; wrapped notice lines indent under the first.
Reasoning levels use Pi's native thinking colors. Context and quota percentages
are bold; warm caches and ready services are green, while warnings and errors
retain their semantic colors. Distinct pieces of information use a dim `·`;
reset countdowns have no parentheses. Quota windows are
text-only, labeled `Claude` or `Codex`, with quiet reset countdowns. The model row is separate from the project row;
no background blocks are added.

Rows shorten and drop lower-priority segments to fit actual terminal cell width.
Model/context and the most-used quota win over secondary statistics. At extremely
small widths any remaining text is safely truncated. Colors come from the active
Pi theme, except that the accent (project, model, gauges) is lifted halfway toward the
theme's body text so it stands out from muted text (same hue; pi >= 1.1). Warnings
start at 70% used, errors at 90%. Stale account readings are muted and explicitly
labeled.

## What the numbers mean

- **Context:** Pi's `getContextUsage()` estimate, including its actual model window.
  `unknown` is not zero; this can occur immediately after compaction.
- **Cache reuse (details):** the last measured assistant prompt on the current branch/model:
  `cacheRead / (input + cacheRead + cacheWrite)`. It does not promise that the next
  request will hit a cache. Switching models clears the reading until measured.
- **Estimated session cost (details):** reported token-price estimate, not a subscription charge or invoice.
  Whole-session totals include assistant, tool, compaction, branch-summary and
  standalone usage records (including warming). Like Pi's native footer, the
  totals include recorded abandoned branches. Unreported external-agent usage
  cannot be counted. OAuth describes authentication, not billing.
- **Git measurements:** the detailed `changed` count measures unique uncommitted paths, including staged,
  unstaged, untracked and conflicted paths. A staged-and-unstaged path counts once;
  a rename counts once. Untracked directories are expanded to individual files
  (`--untracked-files=all`); ignored files are excluded. Status explicitly requests
  `--ahead-behind` to compare against the cached upstream; no fetch is performed.
  Status uses `--no-optional-locks` so polling does not take the index lock.
- **Git details:** staged, unstaged, untracked and conflict counts remain available
  in `/status details`; these categories can overlap. Tracked line counts cover
  all uncommitted tracked changes against HEAD, not edits attributed to this
  agent. Untracked files affect the summary but not line counts.
- **Claude acct:** subscription limits from `GET https://api.anthropic.com/api/oauth/usage`,
  the endpoint Claude Code's `/status` uses. Authenticated with Pi's own `anthropic`
  subscription login (via `modelRegistry.getApiKeyForProvider`, so Pi handles refresh),
  so it describes Pi's own account; cached through the shared read-only quota library (below).
  Each Anthropic response's `anthropic-ratelimit-unified-*` headers update the 5h and
  week windows in between, as in Claude Code. When Pi has no Anthropic subscription
  login (an API key), it falls back to the shared Claude Code OAuth usage cache at
  `${CLAUDE_STATUSLINE_CACHE_DIR:-${XDG_CACHE_HOME:-~/.cache}/claude-statusline}/oauth-usage.json`,
  whose Claude Code account may differ from Pi's account. Model-scoped weekly limits
  use their API labels, not a hardcoded model list. Percentages are percentage
  points; 0.5 is 0.5%, not 50%.
- **Codex acct:** ChatGPT-plan limits from `GET https://chatgpt.com/backend-api/wham/usage`,
  the endpoint Codex CLI's `/status` uses. Authenticated with Pi's own `openai-codex`
  OAuth login (via `modelRegistry.getApiKeyForProvider`, so Pi handles refresh) and
  the account id in that token, so it describes the separately signed-in Codex account, not necessarily modern OpenAI inference.
  The URL is fixed; the token is never sent anywhere else. Named pools in
  `additional_rate_limits` (for example a reserve model) keep their API names.
  Both inference providers display one Codex account row while keeping their
  model choices separate; the modern token is never sent to this endpoint.
  The account-bound shared reader reuses fresh windows for five minutes under
  `${XDG_CACHE_HOME:-~/.cache}/pi-subscription-usage/` and rechecks Pi's Codex
  login on every refresh. Missing or changed credentials retire the previous
  account's reading. Stream events and response headers trigger a reader
  refresh; their identity-free values are never assigned directly to a quota
  row. No model call is made. Failed refreshes reuse only a still-valid
  same-account reading and otherwise report limits unavailable.
- **stale:** cache/header snapshot is at least ten minutes old or its reset time
  has passed. Never assume the provider reset a quota to zero without fresh data.
- **extra / credits:** what the account can spend past its limits, what it has
  used, what is left, and whether requests are drawing on it now. Claude:
  `extra usage on · $X used · $Y left` (or `· no cap` when the account reports
  no monthly cap; nothing when the cap is unknown), dim while only standing by.
  An old spent pool is not shown when extra usage is off.
- **at limit:** when a shown window is at 100%, Claude's row turns that red as
  `billing extra usage · $X used · $Y left`, or says `extra usage cap reached`, or
  `limit reached · extra usage off`. Codex's says `still allowed` while ChatGPT
  still serves requests, `on credits · N credits left` when prepaid credits pay
  for them, and `limit reached · no credits` (or the balance) once it stops; a
  positive credit balance shows dimly below the limit too. Antigravity's shows the
  Google One AI credit balance (`N AI credits left`, `no AI credits`) without
  claiming it is in use: Pi's Antigravity provider may not spend credits, and a
  full model-scoped window does not block every model. No provider reports usage
  past 100%, so the overage is the provider's billing and access state, never an
  extrapolated percentage.

Ordinary quota windows retain their routine countdowns when a future reset is known. Percentages are **used**, not remaining. The selectively displayed Fable window appears above 70% used, including exhaustion, regardless of days remaining; otherwise it appears only when over its seven-day usage trajectory and less than 48 hours from reset. Fable requires a known percentage and future reset. Unknown or past-reset data does not imply replenishment.

Other providers get the common session rows, without invented quota information.

## Settings-cycle preview

Workflow (including standalone Plan), native reasoning and approval cycles share a preview. Repeated or mixed cycles update one combined, UI-only transcript line, backed by hidden append-only snapshots; preview text is not model context. For example: `Settings pending · Workflow plan · Effort high`. Target values reuse existing footer rows without pending/applying suffixes or an increased row budget; only the chat line labels the phase. They are not yet effective: a pending restrictive mode does not protect tools. Only final changed settings apply; a full round trip ends `Settings unchanged` without changing settings.

Keyboard cycles commit when all participating modifiers are released if release reporting is negotiated through the actual terminal path and the current held state is confirmed. SSH, Herdr and tmux paths are negotiated, not assumed to support it. Otherwise, including first or fast interactions while negotiation or held state is unconfirmed, unmodified keys, pointer and programmatic cycles, the final choice applies after 400 ms of inactivity; each accepted cycle restarts that deadline. The deadline stays armed during a confirmed hold too, so a release that a terminal or multiplexer misreports or drops never delays a change beyond it; release only commits sooner. Pausing longer than that while still holding commits the batch, and the next press starts a new one. Each batch has its own transaction; consecutive completed successful or unchanged batches reuse one UI-only history row until a boundary such as submit, an explicit choice, unrelated output or navigation. The row shows the latest batch, not an aggregate of earlier changes.

With the custom footer active, the native reasoning key and footer click use the same staging; without it, native reasoning retains stock behavior. Native model cycling is unchanged. Explicit picker, command and tool choices remain immediate; plan and tool approvals still require confirmation.

Optional effort keys step the reasoning level one notch up or down instead of cycling, stopping at the model's lowest and highest levels, through the same staging. They are off by default; bind them in `~/.pi/agent/pi-status-footer.json` as `{ "effortKeys": { "up": "ctrl+right", "down": "ctrl+left" } }` and `/reload`. `ctrl+left`/`ctrl+right` are also Pi's stock word-motion keys (with `alt+left`/`alt+right`); the extension shortcut wins in the prompt, and removing them from `tui.editor.cursorWordLeft`/`cursorWordRight` and `app.tree.foldOrUp`/`unfoldOrDown` in `keybindings.json` avoids the conflict warning.

Submitting an ordinary prompt flushes the preview first. If application fails, the message is not sent; interactive text is recoverable from native prompt history, without replacing a newer editor draft. Focus changes, dialogs/selectors, external model or relevant setting changes, session/branch navigation, compaction and shutdown/reload cancel pending previews. Restored interrupted history never reapplies them; compaction is not guaranteed to retain old lines.

## Performance and lifecycle

Rendering performs no filesystem, subprocess or network operations. Git is read
asynchronously on startup, settlement and branch changes, with a three-second
minimum ordinary refresh interval. A 15-second clock refreshes idle state; shared
quota reads/refreshes run at most once per minute ordinarily. Pi's subscription
Claude reading is cached for five minutes under
`${XDG_CACHE_HOME:-~/.cache}/pi-subscription-usage/`, account-bound and locked
across sessions. Without a Pi login, the footer instead uses the cache Claude
Code's status line keeps (`oauth-usage.json`), refreshing it when stale
with Claude Code's OAuth token from the Keychain (or `~/.claude/.credentials.json`)
under the status line's own `.fetch.lock`. Either token is sent only to
Anthropic's OAuth usage endpoint. Both usage requests are in-process `fetch` calls with a
five-second timeout. Where there is no Claude Code login at all (a
[herdr-machine0](https://github.com/justmytwospence/herdr-machine0) spoke, which
only holds a long-lived setup-token), set `PI_STATUS_FOOTER_CLAUDE_USAGE_CMD` to a
command that prints the usage JSON, such as `spoke usage claude`; its output fills
the same cache.

Timers (including the working row's one-second refresh and the MCP poll), Git
subscriptions and direct child processes are cleaned up on shutdown, reload and
session replacement, and pi's working message is restored. Generation checks
reject late asynchronous work.
Print and JSON modes do not start footer work. RPC mode runs only the lightweight subscription-usage updater (no footer, editor, Git, or MCP work) and publishes a `subscription-usage` status that the bundled PiFi adapter (`src/pifi/`) renders as a composer tracker pill and facts popover (or as a generic Status entry when the adapter is absent). tmux window-tab state comes
from the [tmux-agents](https://github.com/justmytwospence/tmux-agents) plugin, not from this footer.

## Development

```sh
npm ci
npm run check   # tsc against pi's real types, then vitest
```

Tests cover usage accounting, provider switches, unknown/stale data, the Codex usage
response and header merging (with `fetch` and credentials stubbed), Git porcelain,
ANSI/CJK display widths 1–240 in both built-in themes, status preservation, native
fallback, reload/resume, cleanup, the working row's token estimate, provider
usage switch, timer threshold and restoration, the MCP chip's counting, `mcp.json`
reading, yielding and persistence, and loading with pi's actual extension loader.

The working row and MCP chip are ported from
[pi-cc-extensions](https://github.com/minuque/pi-cc-extensions) (MIT, see LICENSE). They
make no model or network requests and touch no real credentials. The lifecycle
fixture uses a temporary home and a non-Anthropic model to avoid invoking the real
account refresher.

Set `STATUS_PREVIEW=1` for sample layouts at 40, 60, 80, 120 and 160 columns.
