# pi-cache-guard

A Pi extension that asks before a prompt would re-cache a large conversation, shows how long the prompt cache has left, and, with the selected System 1 classifier (through Pi's classifier models), keeps the context lean: large tool output is trimmed to what the agent needs, and a conversation can be compacted without an LLM summary. Everything but the classifier parts works without the classifier.

It is the Pi member of the cache-guard family: [claude-cache-guard](https://github.com/justmytwospence/claude-cache-guard), [opencode-cache-guard](https://github.com/justmytwospence/opencode-cache-guard) and [codex-cache-guard](https://github.com/justmytwospence/codex-cache-guard) share its core (`src/core.ts`: the clock, costs and settings), its the classifier logic (`src/lean.ts`: trimming and compaction, with no harness imports) and its shared settings file. It replaces pi-lean-context.

Part of [Pi Plugins](https://github.com/justmytwospence/pi-plugins). Reference: <https://pi-plugins.vercel.app/plugins/pi-cache-guard/>.

**System 1 backend.** `/system1` configures an ordered chain of Jev and native OpenAI Decisions for the suite (Jev only by default); `/system1 jev` and `/system1 openai` select singleton chains. Newly including OpenAI requires billing confirmation. The selection is shared by sessions using the same agent directory. Jev works standalone; Decisions requires the `pi-system1` component and its isolated `/login system1-openai` API key (or `SYSTEM1_OPENAI_API_KEY`), not subscription OAuth or the ordinary OpenAI credential. Before selecting Decisions, claim eligible [ChatGPT Pro API credits](https://developers.openai.com/api/docs/guides/chatgpt-api-credits) in an API organization with no purchased balance, auto-recharge or paid continuation. Pi cannot verify entitlement or which funds pay for a request. Classifier requests may be billed. Operational failures and safety refusals can advance to the next configured backend with a notification; valid judgments do not trigger failover. Legacy `jev` settings remain: the local enable flag, thresholds and timeouts apply to either backend, while provider/model overrides apply only to Jev.

## Cache-safe effort changes

Cache guard transports deliberate manual and phase effort changes as `configuration_update` items for supported allowlisted physical models. It never chooses effort. This works even when warnings are off or Pi starts with explicit `--thinking`. Configure `effortUpdates.enabled` and `effortUpdates.models` in `cache-guard.json`; legacy `auto-effort.json` effort-update settings and session entries remain readable. See [Choosing effort](https://pi-plugins.vercel.app/guides/effort/).

## Install

Install the suite and select only this component. Merge this object into the `packages` array of `~/.pi/agent/settings.json` (or a trusted project's `.pi/settings.json`):

```json
{
  "source": "git:github.com/justmytwospence/pi-plugins",
  "extensions": ["packages/pi-cache-guard/src/index.ts"],
  "skills": [],
  "prompts": [],
  "themes": []
}
```

Alternatively, `pi install git:github.com/justmytwospence/pi-plugins` loads every suite component; use `pi config` to keep only the ones you want, then `/reload`. One Git ref versions every selected component. Do not also enable a standalone copy of this component: Pi does not deduplicate different packages that register the same tools, commands or shortcuts.

To try it alone from a checkout of the suite repository, for one run:

```sh
pi -e ./packages/pi-cache-guard
```

No `npm install` is needed to run it: the package.json has no `dependencies`; Pi supplies its peer dependencies.

## Cold-cache warning

A provider keeps a cached prompt prefix for its TTL from the start of the last request that used it. The TTL is the most precise one the provider documents:

- **Pi's model metadata** (`promptCache`, `short`, or `long` with `PI_CACHE_RETENTION=long`): for Anthropic, 5 minutes or 1 hour, a guaranteed minimum.
- **OpenAI API, GPT-5.6 and later** (an API key): the `prompt_cache_options.ttl` Pi sends, read from each request: 30 minutes by default, 12 hours for `"12h"`. A guaranteed minimum, refreshed by every read.
- **The rest of OpenAI** (`prompt_cache_retention`: the Codex backend, `openai` with a ChatGPT sign-in, models before GPT-5.6): no minimum exists. The clock uses the documented typical lifetime of the retention each response reports: about 30 minutes for `24h` (the default, and what the ChatGPT backends use), about 10 for `in_memory`. Past it the cache is probably, not certainly, cold.
- **Anything else** (for example OpenRouter or Azure): no lifetime is known, so it asks after `warn.idleMinutes` (default 180) idle.

`PI_CACHE_RETENTION=none` caches nothing, so there is nothing to guard. The first prompt after the TTL writes the whole conversation to the cache again, at the model's cache-write price from Pi's catalog (always 2x input for the 1-hour tier) instead of the much cheaper cache-read price. When an expired guaranteed lifetime would re-write at least `warn.askMinTokens` tokens (default 400,000; never below `warn.minTokens`; `0` asks on every certain miss), the prompt waits for a choice. A probable miss (an estimated lifetime, or a long idle with none) is sent without asking, and so is the first prompt after a model switch: you chose the switch, and the new model has no cache to keep warm. The question counts tokens, not dollars, so it reads the same on a subscription as on API billing.

Example of the question:

```
Prompt cache miss. The prompt cache expired 10m ago: this prompt re-caches 601k tokens.
Sending re-caches 601k tokens on any model; a summary reads up to 601k, a quick compaction none; a new session starts empty.
-> Send anyway
   Send, and stop asking in this session
   Compact quickly, then send
   Compact with a summary, then send
   Start a new session with this prompt
   Keep the prompt in the editor
```

Model offers require a listener from another extension.

Example of the question with model offers (model names and the note are examples):

```
Prompt cache miss. The prompt cache expired 10m ago: this prompt re-caches 601k tokens.
Sending re-caches 601k tokens on any model; a summary reads up to 601k, a quick compaction none; a new session starts empty.
Recommended: Claude Sonnet 5.5 (routine change).
-> Send with Claude Sonnet 5.5 (recommended)
   Send with Claude Opus 5.5
   Send, and stop asking in this session
   Send with Claude Haiku 5.5 instead
   Compact quickly, then send
   Compact with a summary, then send
   Start a new session with this prompt
   Keep the prompt in the editor
```

The token counts, in the question, are the conversation the miss re-sends uncached: sending writes it to the cache again, a summary reads it once and continues on a small context, a quick compaction needs no summary model, and a new session starts empty.

- **Send anyway**, or **Send, and stop asking in this session.** Sending is first, so Enter sends as if nothing had asked (or on the recommended model, below). The second turns the question off for this session; the clock and the Herdr token keep running. The choice is kept in the session (a `cache-guard:warning` entry, never sent to the model), so it survives `/reload`, resume and a tree move back to that branch.
- **Send with another model** (only when another extension offers models). A miss re-caches the whole conversation whatever the model, so switching now loses no warm cache. An offer marked recommended comes first, as `Send with <model> (recommended)`, so Enter takes it, and **Send anyway** becomes `Send with <current model>`; every other offer follows the mute line as `Send with <model> instead`. The reason (the offer's note) is a `Recommended:` line of the question. Taking one sends the prompt as **Send anyway** does; the extension that made the offer switches the model, cache-guard does not. The question waits for offers at most 2.5 s, while it looks for the classifier. Without offers it is exactly as above (see [Optional integrations](#optional-integrations)).
- **Compact quickly** (when the classifier is set up). The classifier judges every message and tool call against the held prompt, and the summary is written in code from its choices: no LLM reads the history. If the classifier fails, nothing is compacted and the prompt goes back in the editor with the reason.
- **Compact with a summary** (labeled **Compact first** without the classifier). Asks what the summary should keep: Pi's default summary, a summary focused on the held prompt (keep what it needs, drop the rest), or your own guidance. It then runs Pi's compaction and sends the prompt onto the small context. Compacting reads the history once, uncached, then continues on a small context; with the classifier filtering on (`compact.filter`), Pi's summarizer reads only what the classifier did not drop, so the token count shown is an upper bound. If compaction fails (for example the session is too small), the prompt goes back in the editor.
- **Start a new session.** Opens a new session linked to this one (as its parent), on the same model and thinking level, and sends the prompt there, images included. Also available as `/cache-guard fresh`, which takes the editor's text.
- **Keep the prompt in the editor.** Esc does the same, and spends nothing. Images attached to the held prompt are not put back.

When the question holds a prompt it says so out loud, so a prompt you sent just before switching away does not sit there unnoticed. On macOS it plays `warn.sound` (default `Basso`, the system "thunk"; any name from `/System/Library/Sounds` or a sound file path; `""` for silence) whatever has focus. Inside Herdr it also posts a notification naming the project and the held prompt (with Herdr's request sound where no macOS sound played), and holds `herdr:blocked` while open, so the pane shows as needing input (sidebar, phone card) instead of idle. Herdr's own state sound is not enough here: it plays only for a change in a space you are not viewing, and the question opens before you have switched. Elsewhere it rings the terminal bell.

The question only ever opens in answer to a prompt you sent: nothing pops up on its own while you are away, so keys and remote clients (herdr-web-ui, Collie) never type into a dialog they did not expect. The `❄` status and Herdr token show a cold cache ahead of time; `/cache-guard compact` and `/cache-guard fresh` act on it before you type.

When the classifier is not set up (and not turned off), the question ends with a tip: `/cache-guard jev` sets up quick compaction, or turns it (and the tip) off.

It also asks, above the same threshold, when the selected model differs from the one the conversation was cached for (each model has its own cache). It never asks on a likelihood: past a typical lifetime, or `warn.idleMinutes` without one, the status says `cache cold?` and the prompt is sent.

Never held: commands (`/...`), shell input (`!...`), steering and follow-ups while the agent runs, input from other extensions (anything not typed interactively), and sessions without a UI.

## Status clock

The `cache-guard` status reads `cache 4:12` (time left), `cache ~4:12` (estimated time left, without a guaranteed minimum), `cache cold`, `cache cold (model)` or `cache cold?` (probably cold: a typical lifetime passed, or a long idle without one). `cache broken` means the [alarm](#broken-cache-alarm) is up. It updates every second. pi-status-footer folds it into its context row.

## Broken-cache alarm

A cache that keeps missing right after the previous request, with no long idle and no model switch to explain it, means something is changing the start of each request (an extension that rewrites history, for instance), so the whole conversation is re-billed on every call. After `alarm.misses` such requests in a row (default 3) cache guard says so with an error notification (naming the tokens and cost re-billed), the held-prompt sound or Herdr notification, and the status `cache broken`, which stays until a request hits the cache again. With `alarm.abort` (default on) it also stops the run, in a subagent too, so a broken prefix costs a few requests, not a night. It fires once per streak; `/cache-guard off` does not mute it, `alarm.enabled: false` does. A reload does not clear the fault; update or disable the extension that changed the request, then `/reload`.

## Trimming tool output (classifier)

Large text results are trimmed before they enter the context, so the prompt cache is never disturbed: over `trim.minChars` (12,000) characters from `bash`, `grep`, `find`, `ls`, final `codemode` output (not intermediate nested results), MCP tools (`mcp__*`) and tools whose name contains `web`, `fetch`, `search` or `content`; over `trim.readMinChars` (50,000) from `read`. `edit` and `write` results are never trimmed.

The classifier reads your last request, what the agent last said, the tool call and the output, split into at most `trim.maxBlocks` (150) blocks, and says which blocks hold what the agent needs: errors, failures, warnings, requested values, results. The kept blocks plus the first `trim.headLines` (5) and last `trim.tailLines` (20) lines stay, in order, with `[… N lines omitted …]` markers, and a footer points at the full output saved under `~/.pi/agent/cache-guard/tool-output/<session>/<toolCallId>.txt`, to read with `offset`/`limit`.

Output too large for one classifier request (`trim.stateBudgetChars`) is pre-filtered in code first: head, tail, every line that looks like an error or warning with two lines of context, and an even sample. Nothing is trimmed when:

- the classifier thinks the agent wants the whole output (`trim.needsAllThreshold`);
- more than `trim.maxKeptShare` (70%) of lines would be kept;
- the same call (tool and arguments) was already trimmed this turn, so asking again returns everything;
- the call is nested inside another tool call (for example from a codemode script);
- the classifier is unavailable, fails or times out (`jev.timeoutMs`), or the full output cannot be saved.

The classifier's token usage is added to the tool result. The `lean-context` status (`lean: −12k tok`, an estimate of the tokens kept out so far) is what pi-status-footer shows on its context row.

## Compacting with the classifier

The classifier sorts every message and tool call being compacted into *verbatim* (requirements, decisions, exact values, open errors), *summarize*, or *drop* (superseded or noise), in batches of up to 120, with `compact.concurrency` requests in flight. Anything the classifier does not answer is summarized.

- **The cold-cache menu, `/cache-guard compact [focus]` and context-overflow recovery** write the summary in code, with no LLM: the earlier summary, your requests, the verbatim items, one-line notes for the rest, and the files read and modified. The menu and the command cancel when the classifier fails; overflow recovery falls back to Pi's compaction with a warning.
- **`/compact` and automatic compaction** run Pi's own summarizer on the conversation with dropped items removed and summarized ones shortened, then append the verbatim items under `## Kept verbatim`. `"compact": { "filter": false }` leaves them to Pi alone. Any failure falls back to Pi's normal compaction.

A quick-compaction summary is assembled, not written: Pi's summary reads better when the history needs explaining.

## Transcript notices

After a turn that re-billed a significant part of the conversation (from 20k tokens or $0.10), it adds a line such as `Cache miss after 12m idle: 600k tokens re-billed (~$2.88)`; one for each keep-warm refresh (`Cache warmed: $0.0123`); and one for what a compaction billed. These mirror Pi's own `showCacheMissNotices` lines; that setting also prints `Anthropic dropped N thinking blocks`, so leave it off and let this extension print the cache lines. They are custom session entries (`cache-guard-notice`, never sent to the model), so they show again on resume. `/cache-guard off` stops them for the session.

## Keeping the cache warm

Pi warms the cache while the agent runs and for 30 minutes idle: `"cacheWarming": "idle"` in `~/.pi/agent/settings.json` (a global-only setting; `/session` shows its next decision). Pi records those refreshes as `cache_warm` usage entries.

Past Pi's 30 minutes, cache guard continues. Shortly before each expiry it replays the session's last request with a one-token output (a cache read plus a token), while P(you return within the next TTL) × the miss cost − the refresh cost is at least `warm.minSavings`. The return chance decays with idle time (`warm.returnHazard`: a rate of `perMinute · e^(−t/decayMinutes)`, fitted to the maintainer's own sessions); for a 500k Opus context on the 1-hour tier it stops after about two refreshes (roughly 2h45m idle). It warms only guaranteed lifetimes (Anthropic, OpenAI API `prompt_cache_options`), never after `warm.idleMinutes`, never when Pi's `cacheWarming` is not `"idle"`, and only requests this process saw (after a `/reload` or resume, warming resumes after the next request). Budget-thinking Anthropic requests cannot be replayed and are left alone. `/cache-guard status` shows the next refresh or why it stopped.

Each refresh is a `cache-guard:warm` session entry (never sent to the model; it is not in Pi's session totals) with a `Cache warmed (idle keep-warm)` transcript line, and the clock counts it like Pi's own.

## Setting up the classifier

In Jev mode, Pi holds the credentials. With no Jev provider configured, the first available provider is used:

| Provider | Model | Pi credentials |
|---|---|---|
| `typesafe` | `jev-latest` | `TYPESAFE_API_KEY`, or `/login typesafe` with a key from [console.typesafe.ai/keys](https://console.typesafe.ai/keys) |
| `openrouter` | `~typesafe/jev-latest`, `typesafe/jev-1.13` | `OPENROUTER_API_KEY` or `/login openrouter` |
| `vercel-ai-gateway` | `typesafe-ai/jev` | `AI_GATEWAY_API_KEY` |
| `cloudflare-workers-ai` | `typesafe/jev` | `CLOUDFLARE_API_KEY` and `CLOUDFLARE_ACCOUNT_ID` |
| `opencode` | `jev-1.13` | `OPENCODE_API_KEY` |

`/cache-guard jev` is the compatibility command for classifier setup and status; opening it does not send a connectivity probe. It can enable or disable this feature and manage Jev provider choices when Jev is in the order. Use `/system1` to change the suite order. Local choices are saved to `~/.pi/agent/cache-guard.json` (`jev.provider`, `jev.model`, `jev.enabled`); the Jev provider settings apply only to Jev.

## Commands

- `/cache-guard` or `/cache-guard status`: the last request, TTL, time left or why it is cold, whether the next prompt will ask, and which the classifier is in use.
- `/cache-guard compact [focus]`: a classifier compaction now, judged against the focus (or your last requests). Without the classifier it offers Pi's summary instead, or the classifier setup.
- `/cache-guard jev`: classifier setup/status and feature enablement; change the suite order with `/system1`.
- `/cache-guard fresh`: a new linked session that starts with the editor's text.
- `/cache-guard on`, `/cache-guard off`: the warning, the clock, the Herdr token and the transcript lines, for this session, kept across `/reload` and resume like the mute. Trimming and compaction follow the settings.

## Configuration

Read in this order, each merged on top of the last (objects merge, other values replace; unreadable or invalid files are ignored):

1. `~/.config/agents/cache-guard.json` (`$XDG_CONFIG_HOME/agents/` if set), shared with the other ports
2. `~/.pi/agent/cache-guard.json` (`$PI_CODING_AGENT_DIR/` if set), Pi-only; `/cache-guard jev` writes here
3. this project's `cache-guard.json` in its settings directory under `~/.pi/agent/projects/` ([Project settings](https://pi-plugins.vercel.app/guides/project-config/)); a repository's own `.pi/` and `.agents/` files are not read

Pi reads `warm.enabled`, `warm.minSavings`, `warm.idleMinutes` and `warm.returnHazard`; it ignores `warm.continuationProbability`, `warm.prompt` and `warn.confirmSeconds`, which are for ports that have no replay or can only block a prompt. Defaults for the rest:

```json
{
  "enabled": true,
  "warn": { "enabled": true, "minTokens": 100000, "askMinTokens": 400000, "idleMinutes": 180, "sound": "Basso" },
  "warm": { "enabled": true, "minSavings": 0.05, "idleMinutes": { "5m": 30, "1h": 240 }, "returnHazard": { "perMinute": 0.0035, "decayMinutes": 95 } },
  "alarm": { "enabled": true, "misses": 3, "abort": true },
  "herdr": { "enabled": true, "expiringMinutes": 10 },
  "jev": { "enabled": true, "provider": "", "model": "", "timeoutMs": 2500 },
  "trim": { "enabled": true, "minChars": 12000, "readMinChars": 50000, "maxBlocks": 150, "stateBudgetChars": 60000,
            "keepThreshold": 0.4, "needsAllThreshold": 0.6, "maxKeptShare": 0.7, "headLines": 5, "tailLines": 20 },
  "compact": { "filter": true, "timeoutMs": 10000, "concurrency": 4 }
}
```

- `warn.askMinTokens` is the cold-cache question's threshold for every model (a certain miss only; `0` asks on every one). `warn.minTokens` is the smaller threshold behind `cache:state.big`, plan mode's decision and the Herdr tokens. Pi ignores `warn.minCost` (the other ports still use it when they know prices). The Herdr `cache` and `cache_expires` tokens use the same threshold.
- `alarm.misses` is how many unexplained misses in a row raise the broken-cache alarm; `alarm.abort` stops the run when it does; `alarm.enabled: false` turns it off.
- `herdr.expiringMinutes` is how long before expiry an idle session shows `⧗` in the `cache` token and reports `cache_expires`; `0` turns that token off.
- In Jev mode, an empty `jev.provider` picks the first available provider; an empty `jev.model` uses that provider's default from the table.
- `trim.keepThreshold` is the probability at which a block is kept. `compact.timeoutMs` is per the classifier request.
- `"enabled": false` turns everything off, the classifier included; `"jev": { "enabled": false }` turns off only the classifier parts (and the tips).

## Requirements and costs

- The warning, clock and notices need nothing external. They use Pi's model metadata and OpenAI's documented cache lifetimes for TTLs; the transcript notices' costs are estimates at API list prices.
- Classification is optional and needs Pi's classifier API and credentials for the selected backend. Each trim makes one classifier request and each quick compaction one request per batch; these requests can be billed. Opening `/cache-guard jev` makes no classifier request.
- Filtered `/compact` and automatic compaction still call your current model through Pi's summarizer, as Pi's compaction does.
- On disk: it reads the settings files above; writes full tool output under `~/.pi/agent/cache-guard/tool-output/` when it trims; and writes `~/.pi/agent/cache-guard.json` only from `/cache-guard jev`. In the session it appends `cache-guard:jev` decision entries, `cache-guard:warm` refresh entries and `cache-guard-notice` entries (never sent to the model). Idle keep-warm requests are billed at cache-read rates.

## Optional integrations

- pi-status-footer: folds the `cache-guard` and `lean-context` statuses into its context row. Optional; without it Pi shows the statuses as usual.
- [Herdr](https://herdr.dev), through the suite's pi-herdr: the extension emits `herdr:token` on Pi's event bus with the pane token `cache`: `❄ 601k` (or `❄? 180k` for a guess from idle time) while the next prompt would re-cache at least the warning threshold, and `⧗ 8m` (whole minutes left, rounded up) while such a cache is warm, the session idle, and at most `herdr.expiringMinutes` left (neither `⧗` nor `cache_expires` while cache guard has a refresh planned); cleared otherwise (warm with time to spare, small, running) and when the session ends. It resends the token on `herdr:ready`. Without pi-herdr nothing listens. `"herdr": { "enabled": false }` turns it off. Example Herdr sidebar row in `~/.config/herdr/config.toml`:

```toml
[ui.sidebar.agents]
rows = [["state_icon", "workspace", { token = "$cache", fg = "#5f87d7", rules = [{ starts_with = "❄?", dim = true }, { starts_with = "⧗", fg = "#d7875f" }] }]]
```

  It also reports `cache_expires` while the session is idle and its warm cache, at least the warning threshold, has at most `herdr.expiringMinutes` (default 10) left: the expiry as 13-digit epoch milliseconds, so it sorts as text, with the time left as its TTL. It is cleared when a run starts, when the cache goes cold and when the session ends; the TTL drops it if pi dies. A cache shorter than the window (Anthropic's 5 minutes) reports it as soon as the session settles. herdr-plugins' agent-cycle sorts on it to bring such a session up its queue; nothing needs it otherwise.

- Other extensions can read the main session's prompt cache from the `cache:state` event on Pi's event bus: `{ cold: boolean, big: boolean, tokens?: number, model?: "provider/id" }`. `cold` is true when the next request re-writes the cache: expired, probably expired after a long idle, a model switch, or nothing cached yet (a new session, a fresh compaction). `big` is true when a miss would reach the cold-cache warning threshold (`warn.minCost`, or `warn.minTokens` without prices; false when nothing is cached); `tokens` is the cached context the last request left (absent when nothing is cached); `model` is the model that cache belongs to (the session's model when nothing is cached). It is emitted at session start, whenever that view changes (cold and warm, a new response, a model switch), and again before each prompt and at each agent start, so a listener deciding then has a fresh value. The per-session `/cache-guard off` does not stop it; `"enabled": false` does. Without a listener nothing happens.

- Other extensions can offer models in the cold-cache question. Before it opens, cache-guard emits `cache:model-offers` with a mutable payload `{ text, tokens, offers: [] }`: `text` is the held prompt as typed, `tokens` what the miss re-caches. A listener pushes into `offers`, while the emit runs (Pi calls listeners synchronously; anything pushed later is missed), a promise of `ModelOffer[]` or undefined, where `ModelOffer` is `{ model: "provider/id", label: string, recommended?: boolean, note?: string }`. cache-guard waits for all of them at most 2.5 s, keeps what arrived in time, and drops malformed offers, the current model, and repeated models or labels. Only the first `recommended` offer is the recommended one; the rest are listed as plain offers. A `note` is shown in the question as the recommendation, and labels are put on one line and shortened to fit the 42-character option width. When the question is answered, cache-guard emits `cache:model-choice` with `{ text, model }`: the taken offer's `provider/id`, or `null` for every other answer (send on the current model, mute, either compaction, a new session, keep). It is emitted whenever the question was shown, with offers or without. cache-guard never switches the model: the listener that made the offer applies it. The event names and types are exported from `src/index.ts` (`MODEL_OFFERS`, `MODEL_CHOICE`, `ModelOffer`, `ModelOffers`, `ModelChoice`). Without a listener the question has no model lines.

## Limitations

- The clock is the API's guaranteed minimum, measured from each request's start; entries are deleted soon after it, not exactly at it. OpenAI keeps entries at least that long but may keep them longer. Where OpenAI guarantees nothing (`prompt_cache_retention`), entries can also go early, for example when a request lands on another machine. Other invalidations (tool or system prompt changes, an MCP server reconnecting) are not visible to it.
- After a compaction or branch summary there is no cached request to track until the next response.
- The warning needs an interactive UI; prompts sent without one are never held.
- The question is Pi's own select, which wraps a long option onto the next row with no gutter, which Collie cannot read. Every option fits 42 characters (`OPTION_MAX`, the 46-column phone width less the cursor), and the token counts and the classifier's reason are in the question, so herdr-web-ui and Collie read it at every width.

## Development

```sh
cd packages/pi-cache-guard
npm ci
npm run check
```

`npm run check` runs `tsc --noEmit` and the Vitest unit tests (`vitest run`). `npm run eval` makes live, paid classifier requests; run it only with explicit authorization. It runs the package's eval target through the repository's one runner (`scripts/eval.mjs --package pi-cache-guard`; the target shape and the runner are in `evals/shared/`) against the configured System 1 order through the Pi installation on `PATH` (or `PI_PACKAGE_DIR`), and skips when no configured backend has local authentication and capability. The `lean` target (`eval/lean.target.ts`) trims ten long, realistic tool logs (build, test, install and migration output) and compacts one conversation with the selected classifier. Every line that carries a failure must survive the trim, a trim may keep at most 70% of its lines, and the compaction keeps the requirements verbatim and drops the routine exploration. It makes 11 requests and passes when every call answers and every check holds. Run it alone from the repository root with `npm run -s eval -- lean`; the runner prints `spend: $X over N calls` (a catalog estimate, not an invoice or verified credit debit), appends a record to `evals/results/lean.jsonl` (git-ignored), and `npm run -s eval -- --dry lean` counts the requests without making any (`--list` shows every target). For the full suite, the repository root's `npm run check` runs every component's check after the root loader test.

## License

MIT. See [LICENSE](./LICENSE).
