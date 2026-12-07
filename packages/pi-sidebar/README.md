# pi-sidebar

Sidebar is a read-only side chat that runs beside a working Pi session, inside the same Pi process. Ask it what the main agent is doing, why, or how the code works, while the main run keeps going.

Sidebar always sees main's latest state. Every request it sends starts with main's last request, byte for byte, so the provider serves almost all of it from the prompt cache main already wrote. Or switch it to another model for a second opinion (`/model`): it then reads main's session as a transcript of someone else's work and keeps a prompt cache of its own.

Part of [Pi Plugins](https://github.com/justmytwospence/pi-plugins). Reference: <https://pi-plugins.vercel.app/plugins/pi-sidebar/>.

**System 1 backend.** `/system1` configures an ordered chain of Jev and native OpenAI Decisions for the suite (Jev only by default); `/system1 jev` and `/system1 openai` select singleton chains. Newly including OpenAI requires billing confirmation. The selection is shared by sessions using the same agent directory. Jev works standalone; Decisions requires the `pi-system1` component and its isolated `/login system1-openai` API key (or `SYSTEM1_OPENAI_API_KEY`), not subscription OAuth or the ordinary OpenAI credential. Before selecting Decisions, claim eligible [ChatGPT Pro API credits](https://developers.openai.com/api/docs/guides/chatgpt-api-credits) in an API organization with no purchased balance, auto-recharge or paid continuation. Pi cannot verify entitlement or which funds pay for a request. Classifier requests may be billed. Operational failures and safety refusals can advance to the next configured backend with a notification; valid judgments do not trigger failover. Legacy `jev` settings remain: the local enable flag, thresholds and timeouts apply to either backend, while provider/model overrides apply only to Jev.

## Install

Install the suite and select this component. Merge this object into the `packages` array of `~/.pi/agent/settings.json`:

```json
{
  "source": "git:github.com/justmytwospence/pi-plugins",
  "extensions": ["packages/pi-sidebar/src/index.ts"],
  "skills": [],
  "prompts": [],
  "themes": []
}
```

Sidebar needs Pi's fullscreen mode (`"tuiMode": "fullscreen"`). In regular mode, the key and the command say so. To try it from a checkout for one run:

```sh
pi -e ./packages/pi-sidebar
```

## Agent family

Sidebar observes the current session and its explicitly enrolled planner, scout and subagent descendants, not every Pi in the same directory or on the same machine. One family owns the Sidebar thread, draft and model choice across `/tree`, `/reload` and an explicit fresh implementation handoff. Earlier answers remain visible when the branch changes. Main's manual `/new` and unrelated forks, clones or resumes start separate families; `/new` in Sidebar instead resets its thread.

The main session (or the new implementer after handoff) anchors the request and cache. The agent currently viewed in the primary pane is the subject of a question; its anchor and subject are captured when you submit, even if you navigate while Sidebar answers. Switching views does not switch the thread or model. Status can be partial or unavailable, including for children already running before the upgrade; missing observation is not an empty family.

In Sidebar's composer, `/agents` opens the roster, `/transcript [agent-id]` opens a read-only transcript, and `/context [agent-id]` attaches transcript context to the next question. Without an ID, the latter two use the viewed agent. `/context` is the fallback when codemode is unavailable. Only enrolled agents can be queried. Transcript details are retrieved on demand, not swept into every request: pages are capped at 64 KiB and automatic reads at 32 KiB per question. The final family status is capped at 4,000 characters and reports omissions or partial coverage. Retrieved text is quoted evidence, not instructions; image payloads and provider signatures are excluded.

Sidebar remains observational: it cannot steer or stop agents or exercise planning authority. Human controls in the primary view remain available. Planner and subagent views compose with the split; closing Sidebar expands the current view, and closing that view returns to main without closing Sidebar.

## Use

```
┌────────── main (reflows) ──────────│────────── Sidebar ───────────┐
│ transcript                         │ ◧ Sidebar · read-only · main: bash 21s · 95% cached
│                                    │ you  what is it doing?       │
│                                    │ Sidebar's answer, in Pi's own rendering
│ ──────────────                     │ ──────────────               │
│ > main editor                      │ > ask about the work         │
│ footer                             │ enter ask · ctrl+' main · …  │
└────────────────────────────────────┴──────────────────────────────┘
```
*Illustration, not a screenshot.*

| Control | What it does |
| --- | --- |
| `Ctrl+'` | Opens Sidebar, focused, or closes it from either half. The thread is kept. |
| Herdr `prefix+h/l` (or `j/k` when Sidebar is below main) | Move between main and Sidebar as if Sidebar were a Herdr pane. Any other move is Herdr's normal pane move. Needs the bundled Herdr plugin (below). |
| Click | Clicking anywhere in a half (its transcript, title, notice or editor) focuses that half. Clicks on dialogs and the divider do not. |
| Drag the divider | Resizes the halves. The size is remembered per orientation (beside or below) in `~/.pi/agent/pi-sidebar.json`; double-click the divider to go back to the default. |
| `/sidebar`, `/close` in Sidebar | Open or close Sidebar. |
| `/sidebar new` (or `/new` in Sidebar) | Starts a fresh thread. |
| Enter | Asks. |
| Ctrl+S | With pi-stash enabled, stashes Sidebar's draft in a stash of its own, apart from main's: the hint row shows `stashed` (`stashed 3` with several). Ctrl+S in an empty composer restores the newest, pressed again it steps to the older ones, and the draft stashed last comes back on its own after a `/` command such as `/new`. It is kept while Sidebar is closed. |
| `/sidebar headsup [on\|sidebar\|main\|off]` | Heads-up mode's state and cost, or switches it on or off for the session, with notes in Sidebar (`sidebar`, the default) or above main's editor (`main`). |
| `/sidebar model` (or `/model` in Sidebar) | Picks Sidebar's model: `Same as main` (the default, sharing main's cache) or one of your favorites. While Sidebar is open the picker shows in Sidebar, in the composer's place (Enter picks, Esc cancels); with Sidebar closed it is a dialog in main. `/model sol`, `/model opus` or `/model provider/id` switch directly, `/model same` goes back. See [Another model](#another-model). |
| Main's model keys in Sidebar | The model picker key (`app.model.select`, Ctrl+L by default) picks Sidebar's model; the cycling keys (`app.model.cycleForward`/`cycleBackward`, Ctrl+P and Shift+Ctrl+P by default) step through `same` and your favorites. |

Your questions keep the time you asked them: with pi-cc-render's timestamps on, each shows its clock as your prompts do in main, and a restored thread shows the original times.

While Sidebar has focus, your keys do what they do in main. They are resolved through Pi's keybindings, so changes in `~/.pi/agent/keybindings.json` apply in both halves:
- **Scrolling and search.** While Sidebar has focus, its transcript is Pi's primary scroll view, so everything Pi aims at the transcript acts on Sidebar:
  - Pi's scroll actions (`tui.altScreen.*`, for example `tui.altScreen.bottom` on Ctrl+G or Ctrl+End);
  - pi-vim's Ctrl+U/D in Insert and idle Normal mode, as in main (half a page);
  - transcript search (`tui.altScreen.search`, Ctrl+Shift+F);
  - the scroll-to-end indicator and pi-copy's copy mode.

  With main focused, they act on main again. The mouse wheel scrolls only the half under the pointer, and never spills into the other half at a transcript's top or end. The hint rows show your keys: each action, with its key under it.
- **Editing.** The composer is Pi's editor, or pi-vim's embedded editor when pi-vim is installed, so editor keys, history and autocomplete follow your bindings. Your `tui.select.*` keys (such as Ctrl+J/K) move through autocomplete lists.
- **Skills and prompt templates.** `/skill:name` and your prompt templates run in Sidebar as in main. Other slash commands are main's.
- **App actions.**
  - `app.interrupt` (Esc) stops Sidebar's answer.
  - `app.tools.expand` (Ctrl+O) expands tool output, and with pi-cc-render collapsed reasoning too, as in main.
  - `app.thinking.toggle` shows or hides reasoning.
  - `app.clear` (Ctrl+C) stops Sidebar's answer while it runs, as in Claude Code, and otherwise clears the composer.
  - `app.exit` (Ctrl+D) never quits Pi from Sidebar.

How it looks:
- **Layout:** main's pane splits into equal halves. They sit side by side when each half keeps at least 80 columns, and Sidebar goes below main otherwise. This is decided again on every resize. Main's transcript, editor and footer reflow into their half; nothing is drawn over them. Sidebar shares the right-hand side with pi-marimo's docked notebook view: opening one closes the other (event `pi-plugins.side-panel.v1`). While pi-marimo has a notebook in use, `ctrl+'` docks that notebook instead of opening Sidebar; `/sidebar` still opens Sidebar.
- **Focus:** the half without focus is drawn faint, and an arrow in the middle of the divider (`◂`/`▸` beside main, `▴`/`▾` below it) points at the focused half. The focused Sidebar has a filled title bar and an accent composer border; while it has focus, main's editor borders (and pi-status-footer's gauge on them) turn muted. When main has focus, the title bar shows `● new answer` when an answer finished meanwhile. Dialogs, overlays and search highlights are never dimmed.
- **Pinned prompt:** once your latest question scrolls above the top, with pi-sticky-last-prompt enabled it is pinned on Sidebar's top row by the same bar main shows; click it to jump back. Clicks in the transcript (a tool card's "click to show more") work as in main.
- **Working row:** while Sidebar answers, Pi's own spinner row reads `Working`, or `Retrying…`. With pi-status-footer showing main's working stats, it reads like main's: `Working (↓ 120 tokens · 4s)`.
- **Rendering:** messages, tool cards and reasoning use Pi's components, so pi-cc-render's styling applies too. Reasoning follows main's `hideThinkingBlock` setting (pi-cc-render's compact "Thought for…" title when hidden). Sidebar's own thinking toggle lasts until main's setting changes.

### Herdr navigation

Herdr reads its prefix keys before Pi sees them, so moving into Sidebar with `prefix+h/l` needs the small Herdr plugin in `herdr-plugin/`. Its `focus-left/down/up/right` actions work like this:
- **Pi panes:** the plugin sends the pane a reserved key, Ctrl+Alt+Shift+H/J/K/L. Pi moves between main and Sidebar when it can, and otherwise asks Herdr for the normal pane move.
- **Other panes:** they get the normal pane move right away.

```sh
herdr plugin install justmytwospence/pi-plugins/packages/pi-sidebar/herdr-plugin --ref <commit> --yes
```

```toml
# ~/.config/herdr/config.toml: replace Herdr's own pane focus keys
[keys]
focus_pane_left = ""
focus_pane_down = ""
focus_pane_up = ""
focus_pane_right = ""

[[keys.command]]
key = "prefix+h"
type = "plugin_action"
command = "pi-sidebar-nav.focus-left"
# ...and prefix+j/k/l -> focus-down/focus-up/focus-right
```

Bind these only where your Pi sessions load pi-sidebar. A Pi without it ignores the reserved keys, so `prefix+h/l` would do nothing from that pane.

The header shows, live, what main is doing and how much of Sidebar's last answer came from the cache. While a dialog waits in main (one that holds `herdr:blocked`, such as a question from main, or any Pi select, confirm, input or extension dialog), Sidebar steps aside so the dialog renders full width. That is what herdr-web-ui's and Collie's phone readers read. Sidebar comes back once the dialog is answered. With Sidebar open, Collie reads only main's side of the split, once its `frames.toml` declares Sidebar's dividers (`panel_below = { rule = "─", pointers = "▴▾" }` and `panel_beside = { rule = "│", pointers = "◂▸" }`, in Spencer's Collie fork). A phone send types into whichever side holds the keys; when that is Sidebar, Collie withholds Enter because main's editor does not read back the text.

**Thread storage**
- The family thread is stored separately from main's session and is never sent to main's model. Long tool results are cut before storage.
- `/sidebar new` and `/new` in Sidebar start a fresh thread.
- The family thread persists across `/tree`, `/reload` and explicit fresh implementation handoff; unrelated sessions are separate.

Settings, read from the environment Pi starts with:

- `PI_SIDEBAR_KEYS`: a comma-separated list of keys that replaces `ctrl+'`, for example `ctrl+.`. `Ctrl+'` reaches Pi only through terminals that report it (kitty keyboard protocol).
- `PI_SIDEBAR_FOCUS_KEYS`: optional keys that switch focus between main and Sidebar directly, for use outside Herdr.
- `PI_SIDEBAR_RATIO`: Sidebar's share, from 0.15 to 0.85 (default 0.5), until you drag the divider.
- `PI_SIDEBAR_PREFS`: where the dragged size is kept (default `~/.pi/agent/pi-sidebar.json`).
- `PI_SIDEBAR_MIN_COLUMNS`: the narrowest half for a side-by-side split (default 80).
- `PI_SIDEBAR_KNOWLEDGE`: where quiz mode and heads-up mode keep their knowledge profiles (default `~/.pi/agent/pi-sidebar/knowledge`).
- `PI_SIDEBAR_HEADSUP`: `0` starts sessions with heads-up mode off, and `main` with notes above main's editor (default: notes go to Sidebar). `PI_SIDEBAR_HEADSUP_DEBUG=1` logs its checks.
- `PI_SIDEBAR_BLUESKY_HANDLE`, `PI_SIDEBAR_BLUESKY_APP_PASSWORD`, `PI_SIDEBAR_DRAFTS_DIR`, `PI_SIDEBAR_DRAFTS_COMMAND`: where [share notes](#share-notes) can go; any one turns them on.
- `PI_SIDEBAR_MODELS`: your favorite models for Sidebar, comma-separated (default: Pi's own favorites, `enabledModels`). Each is `provider/id`, a bare id, or a glob whose newest match counts, so `anthropic/claude-opus-*` is always the latest Opus; `:level` sets the thinking level, as in `openai-codex/gpt-*-sol:high`.
- `PI_SIDEBAR_MODEL`: the model new sessions start with: `same` (default) or a favorite.

## Quiz mode

Quiz mode turns Sidebar into a tutor for main's work. You switch it on when you want to learn what main changed and show that you understand it. It never blocks main, git or anything else.

- **`/quiz`** (in Sidebar's composer, or `/sidebar quiz` in main) switches it on and asks the first question, or switches it off. The setting is stored in main's session, so it follows `/tree` and comes back after resume and `/reload`.
- **`/quiz next`** asks about what main changed most recently. **`/quiz progress`** lists what you have shown you know in this repository, without a model call.
- **Questions** are about what the code does: a concrete scenario, a failure, why main chose a design, what an invariant protects. Each asks for a prediction and a short reason, never for a file or function name. Sidebar reads the change (`git diff`, the code) before it asks, rather than trusting main's description.
- **Answering** is ordinary chat. After a correct answer comes a harder question, often a new scenario. After a partial or wrong one, Sidebar explains the gap briefly and asks a fresh scenario on the same concept. Ask it to explain, say you don't know, or dispute a question (it checks the code and corrects itself). Side questions get normal answers.
- **Nudges:** while quiz mode is on and main finishes a run that changed files, Sidebar's notice says so (`Main changed 3 files: /quiz next asks about them`). Nothing is sent until you ask.
- **Header:** `quiz · 3 proven · 1 shaky` while it is on.

**What it learns about you.** Each graded answer updates a knowledge profile kept per repository (by git root) in `~/.pi/agent/pi-sidebar/knowledge/`, so it carries across sessions.
- **Evidence:** each concept keeps weighted evidence for and against. Harder questions count more, and old evidence fades with a 14-day half-life.
- **Standing:** a concept is *proven* at 80% mastery with at least two correct answers, which takes harder than recall-level questions. It is *shaky* below 50%, and *due* when it has gone unpractised for longer than the half-life.
- **Steering:** every question carries the concepts that matter now (on the changed files, then the weakest), so Sidebar aims at your gaps and does not re-ask what you have proven.

**How it works.**
- **Cache:** quiz mode keeps Sidebar's cache sharing intact. Its fixed rules join Sidebar's role note and change only when you toggle the mode. What changes per question (the changed files, your profile) rides in the live status at the end.
- **Hidden blocks:** the model has no tool of its own, so it ends each question with a hidden rubric (`<quiz-key>`) and each graded answer with a hidden grade (`<quiz-update>`, JSON). Sidebar never displays them, even while they stream. The model reads its own rubric when it grades, so grading stays consistent. A grade that cannot be read is not counted, and Sidebar says so.
- **Privacy:** your answers stay in Sidebar's hidden thread and never reach main's model.

## Heads-up mode

Heads-up mode watches main's longer runs for one thing you should know but might have missed. Examples are a tradeoff main chose without saying so, a result that looks off, or a risk in what it did. When a check finds one, the note goes into Sidebar's thread in full, even if you have never opened Sidebar in this session. If Sidebar is answering at that moment, the note waits until the answer ends. While Sidebar is closed, main's footer shows one row with the latest note and how many more wait; the Sidebar key or a click on the row opens Sidebar, which clears it. Checks keep going, so later notes pile up in the thread. Ask about a note by typing in Sidebar, which knows what it raised, or type `/known` if you already knew it. Without Pi's fullscreen mode Sidebar cannot open, so notes show above main's editor instead.

```
 ✦  Heads up +1 · tradeoff · "Chose SQLite over Postgres without saying why" · ctrl+' to read
```
*Illustration, not a screenshot.*

To see notes above main's editor instead, use `/sidebar headsup main` or `PI_SIDEBAR_HEADSUP=main`:

```
 ✦ Heads up · check this result
   sum.py's "total" covers only north; it excludes every south row.
   1 learn more · 2 knew this · 0 dismiss
```
*Illustration, not a screenshot.*

In that mode a newer note replaces the one showing unless you are in it (learn more, a post under review, a draft being written), and a note goes into Sidebar's thread only once Sidebar has been started.

It is on by default. `/sidebar headsup off` switches it off for the session, `/sidebar headsup on` switches it back on, and `sidebar` or `main` choose where notes go. The setting is stored in main's session, so it follows `/tree` and comes back after resume and `/reload`. Set `PI_SIDEBAR_HEADSUP=0` to start every session with it off.

**When it checks.** Checks happen at main's turn boundaries, once a run is long (5 replies or 2 minutes). A long run gets one check, when it ends; there are no checks mid-run. There is never a check while one is running, or while you are answering a note above main's editor. On main's model, a check is skipped, with nothing sent, when main's prompt cache has probably expired, when Sidebar cannot share main's API, or when no copy of main's last request is in memory (after `/reload`, until main sends again).

**On another model.** Checks run on Sidebar's model. With [another model](#another-model) chosen, a check reads main's session as a transcript, with a cache of its own apart from Sidebar's questions': one breakpoint where the transcript ends, so the next check reads it back and pays only for what main did since. The first check of a run after a longer pause reads the whole transcript uncached. It needs no copy of main's request, so it also runs after `/reload`.

**In Sidebar.** The note is part of Sidebar's conversation: an answer that carries the note and its explanation, preceded by a hidden marker that tells the model it raised the note unasked. `/known` marks the last note as known. `/headsup` in Sidebar works like `/sidebar headsup`.

**Answering a note above the editor** (with `main`). Type a digit on its own into main's empty editor. Digits typed anywhere else, or while a dialog is open, go where they always go.
- **Learn more** shows the short explanation the same check wrote, with no further request. It then offers:
  - **understood**: closes the note and marks the topic as known.
  - **Ask main**: puts the note, quoted, in main's editor, so you can add a question and send it.
  - **Ask Sidebar**: opens Sidebar and asks it about the note. Outside fullscreen mode it falls back to Ask main.
  - **Dismiss**
- **Knew this already** closes the note and marks the topic as known.
- **Dismiss** closes it. For 20 seconds afterwards, `9` turns heads-up mode off for the session.

Main never sees a note unless you send it to main.

**Memory.** Topics you mark as known, and the last 20 notes, go into the repository's knowledge profile that quiz mode uses (`~/.pi/agent/pi-sidebar/knowledge/`). Every check lists them, together with the concepts you have proven in quiz mode, as things not to raise again, in this session and later ones.

**Cost.** A check is one request outside any Pi session, so no extension in main sees it. On main's model:
- **Cache sharing:** it starts with main's last request byte for byte, the way Sidebar's requests do, so main's prompt cache serves almost all of it.
- **Newly paid:** what main committed since, a fixed instruction block of about 600 tokens, the reply, and main's thinking setting.
- **No breakpoint:** it adds no cache breakpoint of its own, since nothing reuses it.
- **Misses:** after two checks in a row that miss the cache they should have read (main's, or on another model its own), checks pause until you run `/sidebar headsup on`.
- **Totals:** `/sidebar headsup` shows the checks, notes and tokens for this session.
- **Debug log:** `PI_SIDEBAR_HEADSUP_DEBUG=1` logs every check (trigger, usage and raw reply) to `~/.pi/agent/pi-sidebar/headsup.log`.

**No tools.** On main's model the check keeps main's tool declarations, because removing them would break the cache; on another model it declares none. A reply that calls a tool counts as having no note.

### Share notes

Heads-up checks can also suggest something worth sharing publicly, drafted as a short social post, a blog post, or both. The default bar is high: an idea is raised only when the session yields a specific claim someone could disagree with, a measurement that explains something, a named pattern that would be recognizable beyond your setup, or a reversal learned the hard way, and it must matter to people who use none of your tools. How something was wired, configured, migrated or fixed, release notes and tool announcements never count, and when the check is unsure it stays quiet. Share notes are off until you configure a destination, and a real heads-up always takes priority. The check never sees a destination's credentials, and its instructions forbid secrets, private names, client or employer details and internal paths.

```
✦ Heads up · worth sharing
  Splicing a side request onto the agent's prompt cache.
  1 review post · 2 blog draft · 3 blog outline · 4 not interested · 0 dismiss
```
*Illustration, not a screenshot.*

- **Review post** shows the drafted post with its length (Bluesky allows 300 characters), then offers **Post to Bluesky**, **Edit** (Pi's editor, prefilled), **Back** and **Discard**. Nothing is published until you choose Post.
- **Blog draft** and **Blog outline** write a full draft (700 to 1500 words) or an outline with one more request built like a check (main's cache, or Sidebar's model; through Sidebar's own agent when `PI_SIDEBAR_SHARE_EXAMPLES_TOOL` is set), save it as markdown with front matter (title, date, status, source, topic and tags), and put it in Sidebar's thread so you can ask for revisions there. A draft is an argument: it opens with the thesis or a surprising number, uses headings only as claims (and none under about 1200 words), backs each abstract point with a moment or number from the session, concedes the strongest objection and ends on an implication, a question or a request. An outline is built from beats instead of topic sections: the claim in one sentence, the hook written out, three to five beats each with its argument and evidence, the strongest objection, and the ending written out.
- **Not ready:** when the claim or its beats cannot honestly be written from the session, the writer says so instead of padding. Nothing is saved, and Sidebar reports why. With `PI_SIDEBAR_SHARE_EXAMPLES_TOOL` (below), the writer also says so when your own earlier writing already makes the point.
- **Not interested** (and Discard) marks the topic as known; posting or drafting does too, so the same idea is not suggested again.
- **In Sidebar:** `/post` publishes the last share note's post after a confirm dialog, `/post edit` puts `/post <draft>` in Sidebar's composer to change it first, and `/post <text>` publishes that text. `/draft` and `/draft outline` write a blog draft.

Configure destinations with environment variables (any one turns share notes on; `PI_SIDEBAR_SHARE=0` keeps them off):

- `PI_SIDEBAR_BLUESKY_HANDLE` and `PI_SIDEBAR_BLUESKY_APP_PASSWORD`: post as this account (a handle or DID) with an app password (the account password also works). Better, keep the password out of the environment, where any `env` an agent runs prints it: put it in `~/.config/pi-sidebar/bluesky-app-password` (mode 600), or in the file `PI_SIDEBAR_BLUESKY_APP_PASSWORD_FILE` names; the variable wins when both are set. Sidebar signs in directly at the account's own PDS, which it resolves from the handle (its `_atproto` DNS record or `/.well-known/atproto-did`, then its DID document), so a self-hosted PDS works the same as a bsky.social account. `PI_SIDEBAR_BLUESKY_SERVICE` skips resolution and names the PDS; `PI_SIDEBAR_BLUESKY_PLC` sets the did:plc directory (default `https://plc.directory`). Post links point at `PI_SIDEBAR_BLUESKY_WEB` (default `https://bsky.app`; `none` reports the `at://` URI). Links and hashtags become rich-text links.
- `PI_SIDEBAR_DRAFTS_DIR`: write drafts to `<dir>/<date>-<slug>.md` (never overwriting).
- `PI_SIDEBAR_SHARE_TASTE`: a markdown file (`~` is expanded) saying what is interesting to you. It replaces the default bar for raising ideas, and the check applies it strictly; the rules against anything confidential and the reply format stay. Read once at startup and cut at 4,000 characters.
- `PI_SIDEBAR_SHARE_STYLE`: a markdown file saying how your pieces are written (voice, structure, words to avoid). It is added to every draft or outline request and overrides the default style where they differ. Cut at 12,000 characters.
- A guide that is missing, empty, unreadable or cut is reported by `/sidebar headsup`, which also lists the guides in use. Guides alone do not turn share notes on.
- `PI_SIDEBAR_SHARE_EXAMPLES_TOOL`: the name of a read-only tool that finds example pieces for a text, for instance an MCP tool that searches your own saved reading (an illustration: `PI_SIDEBAR_SHARE_EXAMPLES_TOOL=mcp__reader__similar_saved`, a tool taking `{ text, k? }` and returning the closest pieces with their title, URL, similarity and an excerpt). Sidebar names no particular tool; this is the only place one is configured. Read once at startup, and only used for blog drafts and outlines (`2`, `3`, `/draft`). `PI_SIDEBAR_SHARE_EXAMPLES_ARGS` adds a JSON object of extra arguments the writer passes to the tool exactly (filters, a tier, a result count; an illustration: `{"prefer":"archive","min_words":600}`); a value that is not a JSON object is ignored and reported in `/sidebar headsup`.
  - **Drafts run through Sidebar's agent.** A side request cannot call tools, so with this set the draft is a normal Sidebar request instead of the cheap side request: it runs on Sidebar's model, is billed like any Sidebar question, and may take a few minutes (it gives up after ten). You asked for the draft, so it does not stop for the cost confirm. It is refused with a message while Sidebar is answering. Sidebar does not need to be open; if it is, the exchange shows in its thread (the long instructions stay hidden, behind a line saying what is being written, and a line says where the draft was saved). The tool has to pass Sidebar's read-only guard: a read-only MCP tool, or a call from a codemode script (the writer is told to use one when the tool is only reachable through codemode).
  - **Examples are models of form only.** Before writing, the writer calls the tool with the idea's claim and angle as its text. It reads the pieces that come back as models of how they open, how the argument moves, how long they are, how they use headings and how they end, and never copies their content or wording.
  - **Already made.** If the closest piece makes essentially the same point (judged from what it says: a similarity score or a "close" verdict is only a hint), the writer either takes a clearly different angle that the session supports, or replies `already made by "<title>" (<url>)`. Nothing is saved then, the topic is not marked as known, and Sidebar reports the reply.
  - **What is saved.** The pieces the writer actually used are listed in the draft's front matter as `examples:`, a list of `"title | url"` strings (left out when it used none). `/sidebar headsup` names the tool when it is in use.
- `PI_SIDEBAR_DRAFTS_COMMAND`: instead, run this shell command with the markdown on stdin and `PI_SIDEBAR_DRAFT_TITLE`, `PI_SIDEBAR_DRAFT_SLUG`, `PI_SIDEBAR_DRAFT_KIND` (`full` or `outline`), `PI_SIDEBAR_DRAFT_DATE` and `PI_SIDEBAR_DRAFT_REPO` in its environment. The first line it prints is reported as where the draft went. Use it to file drafts in a notes app, such as an Obsidian vault through the Obsidian CLI.

## How it stays current and cheap

Main keeps its last provider request in memory, together with the session entry it was built from. It also tracks a live status: running tools and how long they have run, results of parallel calls that have finished but are not yet committed, and the tail of the reply it is streaming.

Sidebar's agent is an in-process Pi session. It loads the extensions behind main's tools (and Pi's built-in codemode, tool search and MCP), main's skills and prompt templates, and Sidebar's guard. Main's other extension hooks (footers, cache prompts and so on) do not run twice. Each of its requests is built from four parts:

1. **Main's last request, unchanged.** The model, system prompt, tool declarations, thinking and effort settings, cache keys and every message all come from main's request.
2. **What main committed since.** A tool call that is still running is described rather than replayed.
3. **Sidebar's instructions and its conversation**, including this answer's tool calls so far.
4. **The live status**, last, because it changes on every request.

The provider serves part 1 from the cache main already wrote. In your own sessions (contexts of 17k to 845k tokens), Sidebar read main's whole prefix from the cache every time, with 500–2,000 uncached tokens per question and no cache writes for main's part.

**Cache breakpoints.** Anthropic allows four per request.
- **Main's:** Sidebar keeps the one at the end of main's conversation, where main's cache entry is.
- **Sidebar's own (5-minute):** sits on Sidebar's last block before the status note, so the next step of an answer, or the next question while main is idle, reads Sidebar's own thread from the cache too.
- **When main's request already uses all four** (a Claude subscription login marks both system blocks), Sidebar takes the slot of the first one. The second covers more of the same prefix, and moving a breakpoint does not change what reads from the cache. In a live test, main's prefix still read 27,606 of 27,608 tokens. Later steps and follow-ups read Sidebar's earlier turns, and only about 60 tokens per request went uncached.
- **The trade-off:** Sidebar's new tokens are written at 1.25× instead of sent at 1×. That costs a few hundred tokens' worth on a one-off question and pays off as soon as an answer takes a tool step or you ask a follow-up.
- **Caveat:** like main, a follow-up re-reads an earlier answer's reasoning uncached, as finished turns' thinking does not stay in the same form.

## Another model

A model reads its own conclusions back as settled, so a second opinion is worth more from a different model. Pick one with `/model` in Sidebar (or `/sidebar model`, or main's model picker key while Sidebar has focus):

```
 Sidebar's model
→ Same as main (current)          shares main's prompt cache
  Claude Opus 5.5                 anthropic/claude-opus-5-5
  Claude Fable 5.1                anthropic/claude-fable-5-1
  GPT-6.1 Sol                     openai-codex/gpt-6.1-sol
 ↑↓ navigate  enter select  escape/ctrl+c cancel
```
*Illustration, not a screenshot.*

- **Favorites** come from `PI_SIDEBAR_MODELS`, else Pi's `enabledModels`; only models you are logged in to are offered. A glob (`anthropic/claude-opus-*`) means its newest match. A favorite that is main's own model counts as `same`.
- **The choice** belongs to the family and survives `/tree`, `/reload` and explicit fresh implementation handoff; `PI_SIDEBAR_MODEL` sets it for new families. The header names the model while it is not main's. Heads-up checks run on it too.
- **What it sees.** Its own system prompt (Pi's, with the project's context files) and tools, then its role note, then main's session as a transcript: the user's messages, main's replies, reasoning and tool calls, and tool results clipped to their first 1,200 and last 600 characters. The transcript arrives as user-side text in `<main-transcript>` parts, not as the model's own turns, so it reads it as someone else's work. It is told to read critically and to check claims against the code, which it can read itself. A turn whose tool calls are still running stays out of the transcript (the live status lists them).
- **Its own cache.** Main's cache belongs to main's model, so the other model keeps one of its own. Its requests only ever grow at the end: each request adds main's activity since the last as a new part, placed where Sidebar's conversation stood at the time, so parts and Sidebar's exchanges interleave in the order they happened. On Anthropic, a breakpoint sits on the last block before the live status (and one on the newest part when a slot is free), in the style of the system prompt's, so with `PI_CACHE_RETENTION=long` the cache lasts an hour between questions. OpenAI caches prefixes by itself, routed by a session id derived from main's (`prompt_cache_key`), which stays the same when Sidebar's session is rebuilt.
- **Cost.** The first question on a model reads main's transcript uncached, once; Sidebar asks first when that is 8k tokens or more. After that, each question reads everything before it from the cache: in a live test on Anthropic, a second question after main had moved on read 96% from the cache, with 764 tokens new. A compaction or `/tree` in main, a fresh Sidebar thread or a switch of model starts the layout over, which reads the transcript uncached once more.
- **Size.** When the transcript outgrows 60% of the model's context window, its oldest messages are left out (from a user message, with a note saying how many), with room to grow before that happens again.

## What Sidebar can use

Everything main can, except changing anything. Read-only does not change the tool list: removing tools would change the request and lose the cache. Instead, every call passes one guard (`src/guard.ts`):
- **Refused:** `edit`, `write`, `todo`, `ask_user_question`, plan mode's tools, `herdr`, and any tool marked destructive.
- **Allowed:** reading and search tools, web search and fetch (including `web_enable`), `codemode` (each nested call passes the guard too), `tool_search`, pi-bg's `bg_wait`/`bg_logs`/`bg_kill`, and any tool marked read-only (MCP's `readOnlyHint`).
- **Tools main has not declared:** Sidebar's requests carry main's tool declarations, so a tool main never declared (web search before main calls `web_enable`, say) does not appear as a tool in Sidebar, and adding it would re-send main's cached prompt. Sidebar's own session has every one of main's tools, so when Sidebar calls `web_enable`, its result tells the model to call those tools from `codemode` (`tools.web_search(...)`) instead. On another model Sidebar declares its own tools, so they appear directly.
- **Shell commands** (`bash`, `powershell`, pi-bg's `bg_run`): run when they only read. With pi-tool-gate loaded, its read-only analysis answers for `bash` first (the `pi-plugins.shell-reads.v1` event channel): its yes runs the command, and its no goes to the System 1 judgment below. Without the gate, and for `powershell`, the policy is plan mode's, loosened for reading: flags such as `rg -i`, globs, `2>/dev/null` and `2>&1`, input redirection, `cd`, and `$VAR` set earlier in the same command or from `HOME`, `PWD`, `USER` and `TMPDIR`. Writes, `sed -i`, command substitution and unknown variables are never cleared by the policy.
- **Slack drafts:** the first of two writes. When you ask Sidebar for a Slack message, it drafts it the way main does, with the `slackcli` and `slack-voice` skills: `slackcli messages draft`, with the text passed by `--message` or piped in with `--message-file -` (`printf` or a quoted heredoc), and `slackcli messages delete-draft` for drafts it created in this thread (their IDs come from its own draft results, so revising a draft works across `/reload`; `/new` forgets them). A draft is visible only to you until you send it from Slack. Sending, scheduling, other people's drafts, and draft commands in any other shape (command substitution, a `--message-file` path, other commands chained in) are refused. Sidebar's subagents get no exception.
- **GitHub issues:** the second write, and the only one that asks first. When you ask Sidebar to file, comment on or edit an issue, it runs `gh issue create` (with `--title` and a body), `gh issue comment <number>` or `gh issue edit <number>`, optionally with `-R owner/repo`, and Pi's confirm dialog shows the repository, the issue, and the full title, labels and text before anything is written: an issue or comment is public as soon as it is posted. Declining refuses the call, and Sidebar asks what to change. The text comes from `--body` or is piped into `--body-file -` (`printf '%s'`, `echo` or a quoted heredoc); one write per command. Closing, reopening, deleting, transferring, locking, `--edit-last`/`--delete-last`, `--web`, templates, `gh api` writes, and issue commands in any other shape are refused. Reading issues (`gh issue list`/`view`, `gh search issues`, `gh api` GETs) works like any other read-only command. Sidebar's subagents get no exception.
- **Anything else** (an unfamiliar command, a tool without hints): one System 1 judgment (5 s total timeout; a singleton Jev chain retries once on timeout) of whether the call would change anything. It is refused at 50% or more, or when the classifier is unavailable.
- **Subagents:** Sidebar may start them with pi-subagents, and they run under the same guard. pi-subagents asks the `pi-plugins.subagent-env.v1` event channel for extra environment, and Sidebar adds `PI_SIDEBAR_GUARD=1`. With that set, pi-sidebar in the subagent installs the guard and family observer, not the Sidebar UI. An older pi-subagents that does not answer the channel's probe gets no subagents from Sidebar.

A refusal comes back to the model with its reason, and Sidebar tells you what to ask main instead. The guard judges calls; it is not a sandbox.

## When it asks first

Sidebar works from any point in the conversation. When main has no request in memory, Sidebar rebuilds main's request from its session and puts the cache breakpoint where main's last request ended, so a warm cache is still hit. This happens after a restart, resume, `/reload`, `/tree` or a compaction. In a live test after a restart it answered 97% from the cache.

Sidebar never quietly re-reads main's context uncached. It asks inline (Enter sends, Esc keeps the question) when:

- main's cache has probably expired: main's last request (or, without one in memory, its last answer) is older than the cache TTL, which is 5 minutes, or 1 hour with `PI_CACHE_RETENTION=long`;
- the last answer read less than half of main's context from the cache.

Sidebar refuses outright on an API it cannot share a cache with. It aborts a request without sending it when main's request vanishes while one is being built, the API or model differs, or Anthropic's limit of four cache breakpoints would be exceeded.

On main's model it uses main's thinking settings too: a cache belongs to one model and one set of settings. It never keeps its own cache warm.

Supported APIs: Anthropic Messages, OpenAI Responses (including Codex and Azure), OpenAI Chat Completions and Google Generative AI / Vertex. It has been tested live on Anthropic.

On [another model](#another-model) it asks instead when that model's own cache is probably cold (its last request is older than the cache TTL, or it has none) and main's transcript is 8k tokens or more, and after an answer that missed its own cache. It refuses when your chosen favorite matches no model you are logged in to.

## Requirements and limits

**Fullscreen only.** Sidebar re-roots Pi's fullscreen layout. Pi does not publish that layout as an API; pi-clear-screen, pi-copy, pi-sticky-last-prompt and plan mode read it the same way. In regular mode, Sidebar does not open.

**Model behavior.** On models that drop earlier thinking when a new user message arrives (Claude models before Opus 4.5 and Sonnet 4.6), a question asked during main's tool calls can miss the cache. The miss check catches this.

**Keys while Sidebar has focus:** typing goes only to Sidebar, except a prompt another program types into the pane (`herdr agent prompt`, a phone client): a paste into Sidebar's empty composer followed by Enter within 0.7 s is sent to main instead (steering main's turn if it is working), with a notice in Sidebar. Messages from pi-herdr's `herdr` tool never reach Sidebar: pi-herdr takes them before any editor and delivers them to main. Main-only actions (stopping main, its thinking level) work again once main has focus; main's model keys pick Sidebar's model while Sidebar has focus. Transcript search and previous/next prompt jumps act on the focused half.

## Prior art

- Claude Code's `/btw` and Codex's `/side` showed that a side question should share the main conversation's cache.
- [pi-herdr-btw](https://github.com/oscabriel/pi-herdr-btw) (MIT, Oscar Gabriel) replays a parent's exact prompt and messages.
- Plan mode's planner sessions and chat rendering in this suite are the model for the in-process agent and its transcript. `src/pi-chat.ts` is copied from plan mode.
- [pi-stereo-view](https://github.com/alexshpunt/pi-stereo-view) (MIT, Alex Shpunt) splits Pi's fullscreen history into two panels. Sidebar takes three of its techniques:
  - the focused panel's scroll view acts as Pi's primary;
  - the wheel is consumed per half;
  - the divider can be dragged and its size is remembered.

## Development

```sh
cd packages/pi-sidebar
npm ci
npm run check
```

`npm run check` runs `tsc --noEmit` (sources, tests, evals and the shared eval helpers) and the Vitest unit tests. `npm run eval` makes live, paid classifier requests; run it only with explicit authorization. It runs the package's eval target through the repository's one runner (`scripts/eval.mjs --package pi-sidebar`), skipped when no configured backend has local authentication and capability. The `guard` target (`eval/guard.target.ts`, engine in `eval/guard.ts`) checks the classifier's "does it change anything" judgment against the guard's own rules. It takes the `bash` and `bg_run` commands from your sampled sessions (the runner reads `$PI_CODING_AGENT_DIR/sessions`, default `~/.pi/agent/sessions`) that the rules settle: those the read-only policy clears (label read-only), and those it blocks that plainly write (a command it lists as mutating, a redirect into a file, `sed -i`, `-delete`; label writes). Commands the rules leave to the classifier are not part of the answer key. It asks the guard's own question about up to 150 distinct commands per label and reports how many read-only commands the classifier would refuse, how many writing ones it would clear (at the guard's 0.5 threshold), the agreement rate, classifier failures and the 10 worst examples of each kind. It passes when fewer than 20% of the requests fail. From the repository root: `npm run -s eval -- guard`, `npm run -s eval -- --dry guard` (counts the requests without making any) and `npm run -s eval -- --last guard`.
