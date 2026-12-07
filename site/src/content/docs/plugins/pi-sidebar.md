---
title: pi-sidebar
description: A live, read-only side chat beside a working Pi session, in the same Pi process, built on the main session's prompt cache so a question costs little, or on another model for a second opinion.
plugin: pi-sidebar
---

## PiFi

The optional adapter turns the `sidebar-headsup` status into a **Heads-up** chip above PiFi's input. The chip only says that a note waits (with a count when there are several); opening it shows the latest note's kind and text in full. It is a marker only (the note is in its detail), and read-only: the Sidebar itself is terminal-only. Without the adapter the generic chip shows the note. The adapter reads the plugin's structured state (`pifi.state.v1`) when PiFi supports it, and falls back to parsing the status text.

See the [PiFi integration contract](/architecture/pifi/).

## Quick reference

- **Use it for:** Ask what the main agent is doing, why, or how the code works, without interrupting it. Switch it to another model (`/model`) for a second opinion. Quiz mode (`/quiz`) also quizzes you on main's changes and tracks what you know. Heads-up mode, on by default, notes one thing worth knowing in Sidebar's thread during longer runs, with a footer row in main while Sidebar is closed (or above main's editor with `/sidebar headsup main`).
- **Enable:** Select `packages/pi-sidebar/src/index.ts` with [`pi config`](/guides/install/#enable-an-explicit-subset).
- **Controls:** Ctrl+' opens or closes Sidebar. In Herdr, `prefix+h/l` moves between main and Sidebar as if Sidebar were a pane (with the bundled Herdr plugin). In Sidebar, your own keybindings apply: pi-vim's Ctrl+U/D (in Insert and idle Normal mode, as in main) and your transcript scroll keys (such as Ctrl+G) scroll it, Esc or Ctrl+C stops an answer, Ctrl+O expands tools and collapsed reasoning, and your thinking toggle shows or hides reasoning.
- **Settings:** `PI_SIDEBAR_KEYS` replaces the key. `PI_SIDEBAR_RATIO` sets Sidebar's share (default 0.5) until you drag the divider, which is remembered. `PI_SIDEBAR_MIN_COLUMNS` is the narrowest half for a side-by-side split (default 80). `PI_SIDEBAR_MODELS` lists favorite models for Sidebar (default: Pi's `enabledModels`), and `PI_SIDEBAR_MODEL` sets the one new sessions start with (default `same`, main's).
- **Requirements, cost & privacy:** Requires Pi's fullscreen mode. On main's model, each question reads main's context from main's cache, plus a small new part, and Sidebar asks first when that cache has probably expired. On another model, the first question reads main's transcript uncached once, and later ones read it from that model's own cache. The thread is stored separately for the agent family and is not sent to main's model.
- **Integrations & limits:** Works with Anthropic Messages, OpenAI Responses (including Codex) and Chat Completions. Sidebar uses main's tools, skills and templates; a guard refuses calls that would change anything, but it is not a sandbox. An optional pi-vim composer is supported. Sidebar steps aside while a dialog waits in main.

`pi-sidebar` splits Pi's fullscreen layout in two. Main's transcript, editor and footer reflow into one half, and Sidebar fills the other: side by side when each half keeps 80 columns, otherwise below main. Sidebar shares the right-hand side with pi-marimo's docked notebook view: opening one closes the other (event `pi-plugins.side-panel.v1`). One physical `ctrl+'` press toggles exactly once: an already-open Sidebar owns the key; otherwise an active notebook docks or closes before Sidebar gets a turn, regardless of which extension registered its listener first. A key held down does not toggle repeatedly, and release does nothing. With no eligible notebook, the key opens Sidebar; `/sidebar` always chooses Sidebar explicitly.

Sidebar is a second agent inside main's Pi process. It sees main's latest state:
- everything main has committed;
- what main is doing this second: the running tool and how long it has run, results of parallel calls that have finished, and the reply it is writing.

It cannot change anything.

Tool cards use renderer definitions from Sidebar's own live session, then Pi's built-in renderers. Unknown tools get humanized names and compact labeled argument previews; expand them to inspect bounded nested fields and literal multiline values. Results keep literal text and images, using readable structured details only when no text is available, with explicit working, error and empty states. This changes presentation only: tool arguments, result payloads, IDs and the stored conversation stay unchanged. Sidebar remains a local read-only view, not a remote-client conversation target. Your questions keep the time you asked them, so with pi-cc-render's timestamps on each shows its clock as in main, restored threads included.

The family roster and transcript tools have their own cards: roster rows show the enrolled label, kind, phase and coverage rather than treating an agent ID as a name. Transcript calls resolve the label from the current family snapshot, with honest `Unnamed agent` or `Agent unavailable` fallbacks. Transcript results show the quoted evidence literally, with compact previews and expanded text. Their intentional JSON/structured results and pagination handles remain unchanged; only these known tools decode their own JSON for display. Generic tool output is never automatically JSON-parsed.

The global [System 1](/plugins/pi-system1/) configuration (`/system1`) sets an ordered chain of Jev and native OpenAI Decisions for Sidebar's read-only guard (Jev only by default). Decisions requires pi-system1 and its isolated API credential; it uses API billing, not subscription OAuth. Pi does not verify credit funding. Operational failures and safety refusals can advance to the next configured backend with a notification; valid judgments do not trigger failover. An unconfirmed call is refused after the chain is exhausted.

## Enable and requirements

Entry: `packages/pi-sidebar/src/index.ts`. To load it alone, merge this object into your `packages` array:

```json
{
  "packages": [
    {
      "source": "git:github.com/justmytwospence/pi-plugins",
      "extensions": ["packages/pi-sidebar/src/index.ts"],
      "skills": [],
      "prompts": [],
      "themes": []
    }
  ]
}
```

Use Pi's fullscreen mode (`"tuiMode": "fullscreen"`). In regular mode, the key and the command explain that Sidebar needs it.

## Controls

| Control | What it does |
| --- | --- |
| Ctrl+' | Toggles the active notebook when one is available and Sidebar is closed; otherwise opens or closes Sidebar. One press toggles once; held repeats and release do nothing. The Sidebar thread is kept. |
| Herdr `prefix+h/l` (`j/k` when Sidebar is below) | Moves between main and Sidebar as if Sidebar were a Herdr pane. Other moves are Herdr's normal pane moves. |
| Click | Clicking anywhere in a half focuses it. Clicks on dialogs and the divider do not. |
| Drag the divider | Resizes the halves, remembered per orientation. A double-click goes back to the default. |
| `/sidebar`, `/close` in Sidebar | Open or close Sidebar. |
| Ctrl+S | With pi-stash enabled, stashes Sidebar's draft in a stash of its own, apart from main's: the hint row shows `stashed` (`stashed 3` with several). Ctrl+S in an empty composer restores the newest, pressed again it steps to the older ones, and the draft stashed last comes back on its own after a `/` command such as `/new`. It is kept while Sidebar is closed. |
| `/sidebar new`, `/new` in Sidebar | Starts a fresh thread. |
| `/sidebar model`, `/model` in Sidebar | Picks Sidebar's model: `Same as main` (the default) or a favorite, in Sidebar while it is open. `/model sol` or `/model provider/id` switches directly, `/model same` goes back. |

While Sidebar has focus, your keys do what they do in main, through Pi's keybindings:
- **Scrolling and search.** The focused half is Pi's primary scroll view, so these act on Sidebar while it has focus: your transcript scroll actions (such as Ctrl+G to the end), pi-vim's Ctrl+U/D in Insert and idle Normal mode (half a page; Sidebar has no checkpoints to jump between), transcript search (Ctrl+Shift+F) and pi-copy's copy mode. The mouse wheel scrolls only the half under the pointer.
- **Editing.** Editor keys, history and autocomplete work as in main, including your list keys such as Ctrl+J/K.
- **Skills and prompt templates.** `/skill:name` and your templates run in Sidebar.
- **App actions.** Esc or Ctrl+C stops an answer, Ctrl+O expands tools and collapsed reasoning, your thinking toggle shows or hides reasoning, Ctrl+C clears an idle composer, and Ctrl+D never quits Pi.
- **Model keys.** Your model picker key (Ctrl+L by default) picks Sidebar's model, and your model cycling keys (Ctrl+P, Shift+Ctrl+P) step through `same` and your favorites.

Ctrl+' needs a terminal that reports it (the kitty keyboard protocol). Set `PI_SIDEBAR_KEYS=ctrl+.` (or a comma-separated list) to use other keys.

Herdr reads its prefix keys first, so `prefix+h/l` into Sidebar needs the Herdr plugin in `packages/pi-sidebar/herdr-plugin`.
- **The plugin:** bind its `pi-sidebar-nav.focus-left/down/up/right` actions in place of Herdr's `focus_pane_*` keys (the package README has the config).
- **In a Pi pane:** it hands the move to Pi as a reserved key (Ctrl+Alt+Shift+H/J/K/L). Pi moves between main and Sidebar when it can, and otherwise asks Herdr for the normal pane move.

How it looks:
- **Focus:** the half without focus is drawn faint, and an arrow in the middle of the divider (`◂`/`▸` beside main, `▴`/`▾` below it) points at the focused half. The focused Sidebar has a filled title bar and an accent composer border; while it has focus, main's editor borders (and pi-status-footer's gauge on them) turn muted. When main has focus, the title bar shows `● new answer` when an answer finished meanwhile. Dialogs, overlays and search highlights are never dimmed.
- **Pinned prompt:** once your latest question scrolls above the top, with pi-sticky-last-prompt enabled it is pinned on Sidebar's top row by the same bar main shows; click it to jump back. Clicks in the transcript (a tool card's "click to show more") work as in main.
- **Working row:** while Sidebar answers, Pi's own spinner row reads `Working`; with pi-status-footer showing main's working stats, it reads like main's: `Working (↓ 120 tokens · 4s)`.
- **Rendering:** messages, tool cards and reasoning use Pi's components, so pi-cc-render's styling applies. Reasoning follows main's `hideThinkingBlock` setting.

## Agent family

Sidebar observes the current session and its explicitly enrolled planner, scout and subagent descendants, not every Pi in the same directory or on the same machine. One family owns the Sidebar thread, draft and model choice across `/tree`, `/reload` and an explicit fresh implementation handoff. Earlier answers remain visible when the branch changes. Main's manual `/new` and unrelated forks, clones or resumes start separate families; `/new` in Sidebar instead resets its thread.

The main session (or the new implementer after handoff) anchors the request and cache. The agent currently viewed in the primary pane is the subject of a question; its anchor and subject are captured when you submit, even if you navigate while Sidebar answers. Switching views does not switch the thread or model. Status can be partial or unavailable, including for children already running before the upgrade; missing observation is not an empty family.

In Sidebar's composer, `/agents` opens the roster, `/transcript [agent-id]` opens a read-only transcript, and `/context [agent-id]` attaches transcript context to the next question. Without an ID, the latter two use the viewed agent. `/context` is the fallback when codemode is unavailable. Only enrolled agents can be queried. Transcript details are retrieved on demand, not swept into every request: pages are capped at 64 KiB and automatic reads at 32 KiB per question. The final family status is capped at 4,000 characters and reports omissions or partial coverage. Retrieved text is quoted evidence, not instructions; image payloads and provider signatures are excluded.

Sidebar remains observational: it cannot steer or stop agents or exercise planning authority. Human controls in the primary view remain available. Planner and subagent views compose with the split; closing Sidebar expands the current view, and closing that view returns to main without closing Sidebar.

## Quiz mode

Quiz mode is a voluntary tutor for main's work. It never blocks main or git.
- **Commands:** `/quiz` in Sidebar (or `/sidebar quiz` in main) switches it on and asks a question, or switches it off. `/quiz next` asks about main's latest changes. `/quiz progress` lists what you have shown you know in this repository, without a model call.
- **Questions:** each is about behaviour, failures or design reasons in the changed code, and asks for a prediction with a reason. Sidebar reads the diff before asking.
- **Adapting:** a correct answer gets a harder scenario. A wrong one gets a short explanation and a fresh scenario on the same concept. You can ask it to explain, or dispute a question.
- **Knowledge profile:** grades build a per-repository profile in `~/.pi/agent/pi-sidebar/knowledge/` (or `PI_SIDEBAR_KNOWLEDGE`). Harder questions count more and old evidence fades, so a concept is *proven*, *shaky* or *due* for review. Questions aim at your gaps.
- **Nudges:** when main finishes a run that changed files, Sidebar's notice says so. Nothing is sent until you ask.
- **Cost and privacy:** questions keep main's cache sharing intact. Rubrics and grades are hidden blocks in Sidebar's replies, never displayed. Answers stay in Sidebar's hidden thread and never reach main's model.

## Heads-up mode

During main's longer runs, heads-up mode occasionally checks for one thing you should know but might have missed: an unstated tradeoff, a result that looks off, or a risk. The note goes into Sidebar's thread, even if Sidebar was never opened, after any answer in progress; ask about it there, or type `/known` if you knew it. While Sidebar is closed, main's footer shows one row with the latest note, and its key or a click opens Sidebar. Checks keep going, so later notes pile up in the thread. The examples below are illustrations:

```
 ✦  Heads up +1 · risk · "Main skipped the failing integration tests." · ctrl+' to read
```

With `/sidebar headsup main` (or `PI_SIDEBAR_HEADSUP=main`) the note shows above main's editor instead, and goes into Sidebar's thread once Sidebar has been started:

```
 ✦ Heads up · risk
   Main skipped the failing integration tests.
   1 learn more · 2 knew this · 0 dismiss
```

- **Switch:** on by default. `/sidebar headsup off`, `on`, `sidebar` or `main` sets it per session (stored in main's session), `/sidebar headsup` shows its cost so far, and `PI_SIDEBAR_HEADSUP=0` starts sessions with it off, and `main` with notes above main's editor.
- **When:** once, when a run that had 5 replies or went on for 2 minutes ends. A check is skipped when main's cache has probably expired.
- **Answering above the editor:** type the digit on its own into main's empty editor.
  - **Learn more** shows an explanation the check already wrote. From there you can mark it understood, quote it into main's editor (**Ask main**), or ask Sidebar about it.
  - **Knew this already** marks the topic as known.
  - **Dismiss** closes it, and for 20 seconds `9` turns the mode off.
  
  Main never sees a note unless you send it there.
- **Memory:** known topics and recent notes go into quiz mode's per-repository knowledge profile. Each check lists them, along with the concepts proven in quiz mode, so it does not repeat itself across sessions.
- **Model:** checks run on Sidebar's model. On another model, a check reads main's session as a transcript with a cache of its own, so it pays for what main did since the last check; the first check after a pause longer than the cache's lifetime reads the whole transcript uncached.
- **Cost:** on main's model, a check is one request built from main's last request, so main's prompt cache serves almost all of it. You pay for main's activity since, about 600 tokens of instructions, the reply, and main's thinking setting. Checks pause after two in a row miss the cache. `PI_SIDEBAR_HEADSUP_DEBUG=1` logs each check to `~/.pi/agent/pi-sidebar/headsup.log`.

### Share notes

Checks can also suggest something worth sharing, as a drafted short post, a blog post, or both. The default bar is high: a specific claim someone could disagree with, a measurement that explains something, a named pattern recognizable beyond your setup, or a reversal learned the hard way, and it must matter to people who use none of your tools. Plumbing (how something was wired, configured, migrated or fixed), release notes and tool announcements never qualify, and an unsure check stays quiet. They are off until a destination is configured, a real heads-up always wins, and the check is told never to include secrets, private names or internal details. The example below is an illustration:

```
✦ Heads up · worth sharing
  Splicing a side request onto the agent's prompt cache.
  1 review post · 2 blog draft · 3 blog outline · 4 not interested · 0 dismiss
```

- **Review post:** shows the draft and its length, then **Post to Bluesky**, **Edit** (Pi's editor), **Back** or **Discard**. Nothing is published until you choose Post.
- **Blog draft / outline:** one more request (built like a check, or run through Sidebar's own agent when an examples tool is set) writes a full draft (700 to 1500 words, an argument that opens with its thesis and uses claim-style headings only in long pieces) or a beat-based outline (claim, written-out hook, three to five beats with their evidence, strongest objection, written-out ending), saves it as markdown with front matter (title, date, status, source, topic and tags), and adds it to Sidebar's thread for revisions.
- **Not ready:** if the claim or beats cannot honestly be written from the session, the writer says so; nothing is saved and Sidebar reports why. With an examples tool (below), it also says so when your own earlier writing already makes the point: `already made by "<title>" (<url>)`.
- **Memory:** posting, drafting, Not interested and Discard mark the topic as known.
- **In Sidebar:** `/post` (with a confirm dialog), `/post edit`, `/post <text>`, `/draft`, `/draft outline`.
- **Configuration:** `PI_SIDEBAR_BLUESKY_HANDLE` + the app password, preferably in `~/.config/pi-sidebar/bluesky-app-password` (or the file `PI_SIDEBAR_BLUESKY_APP_PASSWORD_FILE` names) rather than `PI_SIDEBAR_BLUESKY_APP_PASSWORD`, since anything in the environment is printed by an agent's `env` (sign-in goes straight to the account's PDS, resolved from the handle, so self-hosted PDSes work; `PI_SIDEBAR_BLUESKY_SERVICE` names it instead, `PI_SIDEBAR_BLUESKY_WEB` sets the post links' web app, default `https://bsky.app`, or `none`), and `PI_SIDEBAR_DRAFTS_DIR` or `PI_SIDEBAR_DRAFTS_COMMAND` (markdown on stdin, `PI_SIDEBAR_DRAFT_TITLE`, `_SLUG`, `_KIND`, `_DATE`, `_REPO` in the environment; its first output line is reported). `PI_SIDEBAR_SHARE=0` keeps share notes off.
- **Guides:** `PI_SIDEBAR_SHARE_TASTE` and `PI_SIDEBAR_SHARE_STYLE` name markdown files (`~` expanded, read once at startup). The taste guide (cut at 4,000 characters) replaces the default bar for raising ideas and is applied strictly; confidentiality rules and the reply format stay. The style guide (cut at 12,000) is added to every draft and outline request and overrides the default style where they differ. Missing, empty or cut guides are reported by `/sidebar headsup`, which also lists the guides in use. Guides alone do not turn share notes on.
- **Examples tool:** `PI_SIDEBAR_SHARE_EXAMPLES_TOOL` names a read-only tool that finds example pieces for a text, such as an MCP tool that searches your own saved reading; Sidebar names no particular tool, and `PI_SIDEBAR_SHARE_EXAMPLES_TOOL=mcp__reader__similar_saved` is only an illustration. A side request cannot call tools, so with the tool set, drafts and outlines run through Sidebar's own agent instead: a normal Sidebar request on Sidebar's model (not the cheap side request), asked without the cost confirm because you asked for the draft, refused while Sidebar is answering, and given up after ten minutes. Sidebar need not be open; if it is, the exchange shows in its thread with the long instructions hidden and a line saying where the draft was saved. The tool must pass Sidebar's read-only guard (a read-only MCP tool, or a call from a codemode script, which the writer is told to use when the tool is only reachable there). `PI_SIDEBAR_SHARE_EXAMPLES_ARGS` adds a JSON object of extra arguments the writer passes to the tool exactly (filters, a tier, a result count; an illustration: `{"prefer":"archive","min_words":600}`); a value that is not a JSON object is ignored and reported in `/sidebar headsup`.
  - **Models of form only:** before writing, the writer calls the tool with the idea's claim and angle, and reads what comes back only as models of how pieces open, how the argument moves, length, headings and endings. It never copies their content or wording.
  - **Already made:** if the closest piece makes essentially the same point (judged from what it says: a similarity score or a "close" verdict is only a hint), the writer takes a clearly different angle the session supports, or replies `already made by "<title>" (<url>)`. Nothing is saved, and the topic is not marked as known.
  - **Front matter:** the pieces the writer used are listed as `examples:`, a list of `"title | url"` strings, and left out when it used none.

## Why it costs little

Main keeps its last provider request in memory. Each Sidebar request is built from four parts:

1. **Main's last request, unchanged.** The model, system prompt, tool declarations, thinking and effort settings, cache keys and every message all come from it.
2. **What main committed since.**
3. **Sidebar's instructions and conversation**, including this answer's tool calls.
4. **The live status**, last.

The provider serves the first part from the cache main already wrote. In real sessions of 17k to 845k tokens, Sidebar read main's whole prefix from the cache every time, with 500–2,000 uncached tokens per question.

Sidebar also caches its own part. It puts a 5-minute breakpoint on its last block before the status note. With a Claude subscription login, whose request already uses all four breakpoints, it takes the slot of the redundant first system one; main's prefix still reads fully from the cache. Later steps of an answer and follow-ups while main is idle then read Sidebar's earlier turns from the cache too. Its new tokens are written at 1.25× instead of sent at 1×.

To keep that prefix identical, Sidebar keeps main's tool declarations and refuses calls instead of removing tools.

## Another model

A second opinion is worth more from a model that did not write the work. `/model` in Sidebar (or `/sidebar model`) offers `Same as main` and your favorites that you are logged in to; the header names the model while it is not main's, and heads-up checks follow it. The choice belongs to the family.
- **Favorites:** `PI_SIDEBAR_MODELS`, comma-separated, else Pi's `enabledModels`. Each is `provider/id`, a bare id, or a glob whose newest match counts (`anthropic/claude-opus-*` is always the latest Opus); `:level` sets the thinking level. A favorite that is main's own model counts as `same`.
- **What it reads:** its own system prompt (with the project's context files) and tools, its role note, then main's session as user-side `<main-transcript>` parts: the user's messages, main's replies, reasoning and tool calls, and tool results clipped to their first 1,200 and last 600 characters. It is told the work is another agent's, to read it critically and check claims against the code.
- **Its own cache:** each request adds main's activity since the last as a new part, placed among Sidebar's exchanges in the order things happened, so every request extends the previous one and the model's cache serves everything but the end. On Anthropic, the breakpoint takes the system prompt's style, so `PI_CACHE_RETENTION=long` keeps it for an hour; on OpenAI, a session id derived from main's routes it. In a live test on Anthropic, a second question after main had moved on read 96% from the cache.
- **When it asks first:** before reading 8k tokens or more into a cold cache, and after an answer that missed its own cache.
- **Size:** past 60% of the model's context window, the oldest messages are left out, with a note saying how many.

## What it can use

Everything main can, except changing anything. Sidebar loads the extensions behind main's tools, Pi's codemode, tool search and MCP, and main's skills and templates. One guard judges every call:
- **Refused:** `edit`, `write`, `todo`, `ask_user_question`, plan mode's tools, `herdr` (except its reads), and tools marked destructive.
- **Allowed:** reading, search and web tools, codemode (its nested calls are judged one by one), tool search, pi-bg's job readers, tools marked read-only, and calls their tool's owner declares reads on the `pi-plugins.read-only-call.v1` channel (`herdr` list, read, wait and crew status).
- **Tools main has not declared:** Sidebar's requests carry main's tool declarations, so a tool main never declared, such as web search before main calls `web_enable`, cannot appear in Sidebar without re-sending main's cached prompt. When Sidebar calls `web_enable`, its result points the model at codemode (`tools.web_search(...)`), which reaches all of Sidebar's tools. On another model Sidebar declares its own tools.
- **Shell commands** (including pi-bg's `bg_run`): run when they only read. Plan mode's policy, loosened for flags like `rg -i`, globs, `2>/dev/null`, `cd` and variables set in the same command.
- **Anything else:** a classifier judgment of whether the call would change anything, refused at 50% or more, or when the selected classifier is unavailable.
- **Slack drafts:** the first of two writes. When you ask Sidebar for a Slack message, it drafts it the way main does, with the `slackcli` and `slack-voice` skills: `slackcli messages draft`, with the text passed by `--message` or piped in with `--message-file -` (`printf` or a quoted heredoc), and `slackcli messages delete-draft` for drafts it created in this thread (their IDs come from its own draft results, so revising a draft works across `/reload`; `/new` forgets them). A draft is visible only to you until you send it from Slack. Sending, scheduling, other people's drafts, and draft commands in any other shape (command substitution, a `--message-file` path, other commands chained in) are refused. Sidebar's subagents get no exception.
- **GitHub issues:** the second write, and the only one that asks first. When you ask Sidebar to file, comment on or edit an issue, it runs `gh issue create`, `gh issue comment` or `gh issue edit`, and Pi's confirm dialog shows the repository, the issue and the full text before anything is written, since an issue or comment is public as soon as it is posted. The text comes from `--body` or is piped into `--body-file -`; one write per command. Closing, reopening, deleting, transferring, `gh api` writes and issue commands in any other shape are refused. Reading issues works like any other read-only command. Sidebar's subagents get no exception.
- **Subagents:** allowed, and they run under the same guard. [pi-subagents](/plugins/pi-subagents/) passes `PI_SIDEBAR_GUARD=1` to them through its subagent-environment channel.

It works from any point in the conversation. With no request of main's in memory, Sidebar rebuilds it from main's session and still lands on main's warm cache. This happens after a restart, resume, `/reload`, `/tree` or a compaction.

Sidebar never quietly re-reads main's context uncached. It asks inline (Enter sends, Esc keeps the question) when:
- main's cache has probably expired;
- the last answer missed the cache.

It aborts, sending nothing, if main's request vanishes mid-build, on an API or model mismatch, or too many cache breakpoints. It never keeps a cache warm with requests of its own. On [another model](#another-model), the questions it asks first are about that model's own cache.

## Limits

- Sidebar uses Pi's fullscreen layout, which Pi does not publish as an API. [pi-clear-screen](/plugins/pi-clear-screen/), [pi-copy](/plugins/pi-copy/) and [pi-sticky-last-prompt](/plugins/pi-sticky-last-prompt/) read it the same way and work with Sidebar open.
- While a dialog waits in main (one that holds `herdr:blocked`, such as a question from main, or any Pi select, confirm, input or extension dialog), Sidebar steps aside so the dialog renders full width for Herdr and its phone cards (herdr-web-ui, Collie).
- With Sidebar open, Collie reads only main's side of the split once `frames.toml` declares Sidebar's dividers (`panel_below` and `panel_beside`; see [remote clients](/guides/clients/)). A phone send types into whichever side holds the keys; when Sidebar does, Collie withholds Enter.
- Models that drop earlier thinking when a new user message arrives (Claude models before Opus 4.5 and Sonnet 4.6) can miss the cache when asked during main's tool calls. The miss check catches it.

## Checking the guard against your sessions

The repository's `guard` eval compares the selected classifier's judgment with the guard's own rules. It takes shell commands from your saved sessions that the read-only policy settles (cleared as read-only, or plainly writing), asks the guard's question about up to 150 of each kind, and reports how many read-only commands the classifier would refuse and how many writing ones it would clear, with the worst examples. It makes live, paid classifier requests, so it runs only on request (`npm run -s eval -- guard` from a checkout; `--dry` counts the requests first).

Claude Code's `/btw` and Codex's `/side` showed that a side question should reuse the main conversation's cache. [pi-herdr-btw](https://github.com/oscabriel/pi-herdr-btw) showed exact prompt replay; no code was copied from it.

[GitHub source](https://github.com/justmytwospence/pi-plugins/tree/main/packages/pi-sidebar)
