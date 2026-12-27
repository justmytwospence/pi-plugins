# pi-copy

A Pi extension: `/yank` (or `ctrl+shift+x`) opens a scrollable picker of things you might want to copy from the session, and copies the one you pick to the clipboard. `/copy-mode` (or `alt+s`) is a vim-style copy mode over the whole transcript: search, hints, jumps and yank. Mouse selections in Pi's fullscreen transcript copy wrapped lines whole. `/paste-unwrap` repairs a paste that arrived with someone else's line breaks.

The picker opens at once in recency order. If a classifier model is available, the classifier then ranks the newest pieces by how likely you are to want to copy each one now, and the list reorders in place. Pi's built-in `/copy` (the last reply) and `ctrl+x` are left as they are.

Part of [Pi Plugins](https://github.com/justmytwospence/pi-plugins). Reference: <https://pi-plugins.vercel.app/plugins/pi-copy/>.

**System 1 backend.** `/system1` configures an ordered chain of Jev and native OpenAI Decisions for the suite (Jev only by default); `/system1 jev` and `/system1 openai` select singleton chains. Newly including OpenAI requires billing confirmation. The selection is shared by sessions using the same agent directory. Jev works standalone; Decisions requires the `pi-system1` component and its isolated `/login system1-openai` API key (or `SYSTEM1_OPENAI_API_KEY`), not subscription OAuth or the ordinary OpenAI credential. Before selecting Decisions, claim eligible [ChatGPT Pro API credits](https://developers.openai.com/api/docs/guides/chatgpt-api-credits) in an API organization with no purchased balance, auto-recharge or paid continuation. Pi cannot verify entitlement or which funds pay for a request. Classifier requests may be billed. Operational failures and safety refusals can advance to the next configured backend with a notification; valid judgments do not trigger failover. Legacy `jev` settings remain: the local enable flag, thresholds and timeouts apply to either backend, while provider/model overrides apply only to Jev.

## Install

Install the suite and select only this component. Merge this object into the `packages` array of `~/.pi/agent/settings.json` (or a trusted project's `.pi/settings.json`):

```json
{
  "source": "git:github.com/justmytwospence/pi-plugins",
  "extensions": ["packages/pi-copy/src/index.ts"],
  "skills": [],
  "prompts": [],
  "themes": []
}
```

Alternatively, `pi install git:github.com/justmytwospence/pi-plugins` loads every suite component; use `pi config` to keep only the ones you want, then `/reload`. One Git ref versions every selected component. Do not also enable a standalone copy of this component: Pi does not deduplicate different packages that register the same tools, commands or shortcuts.

To try it alone from a checkout of the suite repository, for one run:

```sh
pi -e ./packages/pi-copy
```

No `npm install` is needed to run it: the package.json has no `dependencies`; Pi supplies its peer dependencies.

## What it finds

Pieces are found in code, over the last 30 user turns on the current branch (`maxTurns`):

- Your messages and the agent's replies, in full.
- Inside replies, the logical groups of their Markdown, from a small block parser: sections (a heading and everything under it); fenced code blocks of any fence length (a ````-fenced prompt holding its own ``` blocks is one piece, and its own sections and lists are pieces too); lists together with the line that introduces them; list items that carry a nested list or code; tables; quotes; commit messages; and paragraphs. Lines that only introduce what follows ("Run this:") are not pieces of their own.
- Shell commands: from shell code blocks, unlabeled blocks that read as commands, inline code, and the agent's bash calls, with prompts and `\` continuations handled.
- Other inline code worth copying (identifiers, versions, hashes).
- File paths, including ones with spaces written in parentheses.
- URLs. Templated ones such as `http://127.0.0.1:<port>/x` are skipped.

Each row shows a badge (`you`, `reply`, `sect`, `code`, `cmd`, `snip`, `path`, `url`, `table`, `list`, `quote`, `commit`, `text`) and its age in user turns.

## How it ranks

The selected System 1 classifier, called through Pi's classifier models (`ctx.modelRegistry.findOfType("classifier", ...)` and `ctx.modelRegistry.classify`), judges up to 120 of the newest pieces in one request (`rank.maxPieces`, also capped by `rank.stateBudgetChars` of state; each piece is clipped to `rank.pieceChars`). Its input is the pieces plus your last three user messages. For each piece it scores how likely you want to copy it now (0-3); for prose pieces (paragraphs, lists, sections, quotes, whole replies) it also judges whether the piece is something worth pasting elsewhere rather than explanation.

- Suggested is ordered by `wantWeight * (score / 3) + (1 - wantWeight) * recency` (default `0.6` / `0.4`); unjudged pieces get the recency term alone.
- Prose the classifier judges below `rank.copyableThreshold` (default `0.3`) is left out of Suggested. It stays in All.
- If you have moved or filtered, the cursor stays on the same piece while the list reorders; otherwise it goes to the top.
- Judgments are cached by piece content for the session and cleared on `session_start`. Each successful request appends a `copy:decision` custom entry to the session (piece count, latency, input tokens).
- Without the classifier (off, no classifier model, no credentials, timeout or error), Suggested stays in recency order and the header shows `(recency order)`.

## Keys

The picker is always a search field: typing filters the current tab (fuzzy). It reports the suite's input context `filter`, so text-editing keys keep their text meaning.

| Key | Action |
| --- | --- |
| Pi's `tui.select.up` / `tui.select.down` (default Up/Down), `ctrl+k` / `ctrl+j` | Move the selection |
| PageUp / PageDown | Move by a page of rows (12) |
| Typing, bracketed paste | Add to the filter (pasted control characters become spaces) |
| Backspace | Delete the last character (grapheme) of the filter |
| `ctrl+u` | Clear the filter |
| `ctrl+d` | Delete forward at the end of the filter: does nothing |
| Tab | Switch between Suggested and All (everything, newest first) |
| Right, or Space with an empty filter | Toggle the expanded preview of the selected piece |
| Left | Collapse the preview |
| Pi's `tui.select.confirm` (default Enter) | Copy the selected piece and close |
| Pi's `tui.select.cancel` (default Esc) | Clear a non-empty filter; with an empty filter, close |

The footer hint shows the keys currently bound to the `tui.select.*` actions. After copying, a notification reports the kind, line count and character count.

## Copy mode

`/copy-mode` (or `alt+s`, or `/` and `?` in pi-vim's idle Normal mode) opens a vim-style copy mode over the whole fullscreen transcript, like herdr's or tmux's copy mode. Those only see the screen, while this one covers the history above it. It takes a snapshot of every rendered transcript line, folded tool output as folded, and opens where you were looking. Esc clears the search highlights, then closes; `q` closes.

| keys | action |
|---|---|
| `h j k l`, arrows, `{ }` | move by screen rows and characters; counts work (`5j`) |
| `w b e W B E`, `0 ^ $` | move by words, or to the ends of the line, over the whole line when Pi wrapped it |
| `gg G` (`12G`), `H M L`, Ctrl+U/D/F/B/E/Y, Space | jump or scroll |
| `/` `?` then Enter, `n N` | search forward or back with every match highlighted as you type. Smartcase (`\c`, `\C` force it); JavaScript regular expressions, literal if invalid; wraps with a notice; `[3/17]` counter; Up and Down recall earlier searches; an empty search repeats the last. Text a wrap split is found, counted and highlighted as one match |
| `*` `#` | search the word under the cursor |
| `gu` `gf` `gh` `ge` | preset searches: URLs, file paths (with `:line`), git hashes, error lines; then `n N` |
| `f` | label every URL, path, hash and quoted string on screen: the label copies it, Shift+label inserts it into the prompt. All of it, also when it wraps or runs off the screen |
| `v` `V`, `o`, then `y` | select and copy: `v` exactly what you select, `V` whole lines. `yy`/`Y` copy whole lines (`2Y` two of them) |
| `I`, `>` | insert the selection (or the whole line) into the prompt, or insert it as a `>` quote, and close |
| `[[ ]]`, `[t ]t`, `[e ]e`, `[m ]m` | previous or next prompt you sent, tool call or shell command, error, reply |
| Enter | close and scroll Pi's transcript to the cursor's line |

A line Pi wrapped to fit the screen counts as one line for whole-line yanks, searches, hints, word motions and line ends, and it copies as the one line the message wrote, at any pane width. pi-copy joins two rows only when it can prove the break was a wrap, by rendering that text again without wrapping. Tables, boxes, tool cards with their own layout, and very long lines (over 4,000 columns) copy as drawn. What you copy is the text as displayed: list bullets and quote bars are included, and a link gives its label. Use `/yank` for the Markdown source, a code block as written, or a link's address.

Outside fullscreen mode (`tuiMode: "regular"`, where the terminal's own scrollback and copy mode work), it falls back to the session's text, marked `(session text)`. The snapshot does not follow output that arrives while it is open.

## In PiFi

While a [PiFi](https://github.com/justmytwospence/pifi) host that takes typed dialogs is attached, `/yank` and `/copy-mode` also ask its clients, beside the terminal view: a query over a list, up to 50 matching pieces, then the whole piece. `/yank` searches its Suggested or All list. `/copy-mode` searches the same transcript snapshot as the terminal view, with the same pattern rules as `/`, over everything or only your prompts, replies, tool calls and shell commands, or errors; a piece is one message, tool call or shell command as displayed.

The client copies with its own clipboard; the host's is untouched. **Add to draft** appends the whole piece to Pi's editor draft without sending it. The first side to finish closes the other. Only this session's text is sent, never earlier searches. The shortcuts, and `/` and `?` in pi-vim, open the terminal view alone. Without such a host nothing changes.

## Mouse selection

In fullscreen mode Pi draws every row itself, so a drag used to copy a line break wherever the pane ran out of columns. With pi-copy, Pi's own mouse selection copies wrapped lines whole, at any pane width. Real line breaks, blank lines and indentation stay.

| mouse | copies |
|---|---|
| drag | exactly what is selected, with wrapped rows joined |
| double click in a message | the first of these under the pointer: a link's address, the code of a fenced block without its fences, a URL or file path, the paragraph |
| triple click in a message | the whole message |
| double or triple click elsewhere | the word (a whole URL or path when a wrap split it), or the whole line |

Repeated clicks copy a message's Markdown source, so emphasis marks, tabs and real line breaks are as written; a drag copies the text as displayed. A message is one prompt or one reply's text, without its thinking and tool calls. Headings, lists, quotes and tables have no block of their own: a double click there takes the address or word, and `/yank` offers the pieces. The source is copied only when pi-copy can prove it draws the rows on screen; otherwise, for example in a code block that is still streaming, you get the word or line. A double click that you turn into a drag selects by words, and a triple click by lines.

A single click on a link in a message opens it half a second later, once it cannot be the start of a double click. Clicks on anything else act at once. With copy on select, a triple click copies twice: first what the double click takes, then the message.

Everything else is Pi's: highlighting, scrolling while you drag, the `Copied!` notice and the clipboard. With `fullscreenCopyOnSelect` on (Pi's default) releasing the button copies, and `ctrl+x` still copies the last reply. With it off, `ctrl+x` copies the selection. Changing the pane's width drops the selection, because its rows no longer exist.

For drags, two rows are joined under the same rule as in copy mode: only when pi-copy can prove the break was a wrap. Text it cannot prove, other panels and dialogs copy as Pi copies them. The feature wraps private methods of Pi's fullscreen renderer; if a Pi release changes them, selection falls back to Pi's own behavior. Set `nativeSelection` to `false` and `/reload` to turn it off.

### Which program owns the selection

Only a selection Pi makes can be joined. A terminal or multiplexer sees finished rows:

- Holding the terminal's override key while dragging (often Shift) makes a terminal selection, with a line break per row.
- The copy modes of tmux and Herdr, and selections in any terminal while Pi runs with `tuiMode: "regular"`, also copy rows. Use `/copy-mode` or `/yank` there.
- Pi needs mouse input to reach it. In tmux that takes `set -g mouse on`.

Where the text lands is a separate question. On your own machine Pi writes the system clipboard. Over SSH it sends OSC 52, which every terminal and multiplexer on the way has to allow, and which Pi cannot confirm.

## Repair a wrapped paste

Text copied from a PDF, an email or another program's terminal output often arrives with a line break wherever that program wrapped. `/paste-unwrap` fixes it before it reaches your prompt:

1. Paste into the dialog it opens and press Enter.
2. Check the repaired text, edit it if needed, and press Enter to insert it at the cursor. Esc at either step inserts nothing.

| command | repair |
|---|---|
| `/paste-unwrap` or `/paste-unwrap prose` | Joins the lines of ordinary paragraphs with a space. Keeps blank lines, fenced and indented code, headings, lists, quotes, tables, rules, diffs and Markdown's explicit line breaks |
| `/paste-unwrap token` | Joins each paragraph's lines with nothing between them, for one broken URL or path |
| `/paste-unwrap command` | Joins each paragraph's lines with a space and drops the trailing backslashes that continued them |

Prose mode cannot tell unindented code from a paragraph, so read the preview. The dialogs are Pi's own editor: tabs become spaces, and whitespace around the whole text is trimmed, so this is not a way to import a file exactly. A paste with escape or control characters is refused, and so is inserting when the draft changed meanwhile. The text is not sent, run, ranked, stored or written to the clipboard, and ordinary pastes are never changed.

The command takes your paste rather than reading the clipboard itself, because over SSH that would be the wrong machine's.

## Configuration

`~/.pi/agent/copy.json` (or `$PI_CODING_AGENT_DIR/copy.json`), with this project's `copy.json` in its settings directory under `~/.pi/agent/projects/` ([Project settings](https://pi-plugins.vercel.app/guides/project-config/)) merged on top. Objects merge key by key; other values replace only when the type matches. Unreadable or invalid files are ignored. Defaults:

```json
{
  "jev": { "enabled": true, "provider": "typesafe", "model": "jev-latest", "timeoutMs": 5000 },
  "rank": { "maxPieces": 120, "pieceChars": 600, "stateBudgetChars": 60000, "copyableThreshold": 0.3, "wantWeight": 0.6 },
  "maxTurns": 30,
  "shortcut": "ctrl+shift+x",
  "copyModeShortcut": "alt+s",
  "nativeSelection": true
}
```

Settings are reread each time the picker opens. `shortcut` and `copyModeShortcut` (empty to register none) are read once when the extension loads (the global file, plus this project's `copy.json`, for the directory Pi was started from); a change takes effect after `/reload` or a restart. `nativeSelection` is read when a session starts.

## Requirements and costs

- Interactive terminal UI only. In other modes `/yank`, `/copy-mode` and `/paste-unwrap` show a warning and do nothing.
- Copying uses Pi's clipboard helper (`copyToClipboard`). A failure is reported as `Copy failed: ...`.
- Ranking is optional. It needs a Pi with classifier models (Pi 0.99 or newer) and a configured classifier model; Pi resolves the credentials (`TYPESAFE_API_KEY` for its `typesafe` provider). Each `/yank` with unjudged pieces makes one classifier request, which can be billed. Set `jev.enabled` to `false` to turn it off.
- On disk it reads only the settings files above. It writes nothing outside the session, where it appends the `copy:decision` entries.

## Optional integrations

- [Herdr](https://herdr.dev): while the picker is open it emits `herdr:blocked` on Pi's event bus (`{ active: true, label: "Yank picker" }`, then `{ active: false }` when it closes), so Herdr shows the pane as blocked. Outside Herdr nothing listens and the events do nothing.
- [pi-vim](https://pi-plugins.vercel.app/plugins/pi-vim/): `/` and `?` in idle Normal mode open copy mode with the search line active. They emit `copy-mode:open { direction, handled }` on Pi's event bus; any extension can do the same.
- Suite key handlers such as pi-vim and pi-select-nav read the picker's `filter` input context and leave its text input alone. Neither is required.

## Limitations

- Pi's interactive editor handles `/copy` before extension commands and reports an extension `/copy` as a conflict, so this extension uses `/yank` instead.
- Only the last `maxTurns` user turns of the current branch are covered, and only up to `rank.maxPieces` pieces are ranked per request.

## Development

```sh
cd packages/pi-copy
npm ci
npm run check
```

`npm run check` runs `tsc --noEmit` and the Vitest unit tests (`vitest run`). `npm run eval` makes live, paid classifier requests; run it only with explicit authorization. It runs the package's eval target through the repository's one runner (`scripts/eval.mjs --package pi-copy`; the target shape and the runner are in `evals/shared/`) against the configured System 1 order through the Pi installation on `PATH` (or `PI_PACKAGE_DIR`), and skips when no configured backend has local authentication and capability. The `rank` target (`eval/rank.target.ts`) ranks five hand-written sessions with the selected classifier and passes when the piece the user is after is in the top 3 of Suggested in every one of them. It makes five requests. Run it alone from the repository root with `npm run -s eval -- rank`; the runner prints `spend: $X over N calls` (a catalog estimate, not an invoice or verified credit debit), appends a record to `evals/results/rank.jsonl` (git-ignored), and `npm run -s eval -- --dry rank` counts the requests without making any (`--list` shows every target). For the full suite, the repository root's `npm run check` runs every component's check after the root loader test.

## License

MIT. See [LICENSE](./LICENSE).

Vim checkpoint navigation, copy mode and sticky prompts use one shared row index. Plugin artifacts explicitly declare their checkpoints; copyable text and pinned user words remain separate selections. See [transcript architecture](https://pi-plugins.vercel.app/architecture/transcript/) for the annotation and component hooks.
