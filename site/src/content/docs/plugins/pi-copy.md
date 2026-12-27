---
title: pi-copy
description: Pick messages, Markdown fragments, commands, paths, and URLs to copy, with optional classifier ranking.
plugin: pi-copy
---

The global [System 1](/plugins/pi-system1/) configuration (`/system1`) sets an ordered chain of Jev and native OpenAI Decisions (Jev only by default). The legacy `jev` settings still control this feature, including its enabled flag and timeout; provider/model overrides apply only to Jev. Decisions requires pi-system1 and its isolated API credential; it uses API billing, not subscription OAuth. Pi does not verify credit funding. Operational failures and safety refusals can advance to the next configured backend with a notification; valid judgments do not trigger failover.

## Quick reference

- **Use it for:** Copy a message fragment, code block, command, path or URL instead of a whole response.
- **Enable:** Select `packages/pi-copy/src/index.ts` with [`pi config`](/guides/install/#enable-an-explicit-subset).
- **Controls:** `/yank`, Ctrl+Shift+X; `/copy-mode`, Alt+S (or `/` `?` in pi-vim Normal mode) for vim-style copy mode over the whole transcript. Pi `/copy` remains separate. Mouse selections in the fullscreen transcript copy wrapped lines whole. There, double click copies a paragraph, code block or address, and triple click the message. `/paste-unwrap` previews and inserts a paste without its wrapping.
- **Settings:** `copy.json` user/project layers; last 30 turns, 120-piece ceiling, classifier ranking on when available; `shortcut` registers at load.
- **Requirements, cost & privacy:** TUI and Pi clipboard support. Local recency/filtering is free; optional ranking sends candidate excerpts and recent requests externally.
- **Integrations & limits:** Optional Herdr blocked state; handles Ctrl+J/K itself. No judgments means recency; clipboard success cannot prove OSC 52 delivery.

## Picker and copied content

Run **`/yank`**, or press **Ctrl+Shift+X** by default, to choose text from the current session branch. This is a separate command: Pi's built-in `/copy` and Ctrl+X retain their existing behavior. The picker requires the interactive terminal UI; RPC, JSON, and print workflows are not supported by this command. It does not register a model-callable copy tool.

Entry: `packages/pi-copy/src/index.ts`. Follow [Install & select](/guides/install/) for suite selection. Every suite entry loads by default and selected components share one Git pin.

The default window covers the last 30 user turns. Whole user messages and assistant replies are available, alongside pieces extracted from replies: sections, fenced code, lists and their introductory lines, nested list items, tables, quotes, commit messages, and sufficiently long paragraphs. It also recognizes commands, useful inline snippets, paths, and URLs. Assistant `bash` tool-call commands are included; arbitrary tool results and thinking blocks are not treated as whole copyable messages.

The picker is always a search field: printable keys, including `j` and `k`, go into a fuzzy filter. Move with Pi's configured `tui.select.up`/`tui.select.down` bindings (arrows by default) or Ctrl+K/Ctrl+J; PageUp/PageDown move by a page of rows. Tab switches **Suggested** and **All**. Right arrow, or Space with an empty filter, toggles a preview; left arrow collapses it. `tui.select.confirm` (Enter) copies and closes. `tui.select.cancel` (Escape) first clears a nonempty filter, then closes on another press.

Because the filter is a text field, Ctrl+U and Ctrl+D keep text meanings: Ctrl+U clears the query, and Ctrl+D is delete-forward at the end of the query, which has nothing to delete. Neither scrolls the list. Backspace removes the last character; a bracketed paste goes into the filter with control characters replaced by spaces. Preview length is limited, but copying uses the selected piece's text, not the truncated preview. Extracted commands can omit shell prompts, and code pieces omit their enclosing fences: inspect the selected kind rather than assuming every piece is a byte-for-byte message copy.

## In PiFi

While a PiFi host that takes typed dialogs is attached, `/yank` also asks its clients, beside the terminal picker: a query over the Suggested or All list, up to 50 matching pieces, then the whole piece. The client copies with its own clipboard from that code block; the host's clipboard is untouched. **Add to draft** appends the piece to Pi's editor draft (not the client's own message box) without sending it. The first side to finish closes the other. The `/copy-mode` command has the same remote controls, with a transcript filter. Terminal shortcuts, mouse selection and your past searches stay local.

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

## Requirements, privacy, and costs

Extraction, filtering, and recency ordering happen locally. **Classifier ranking is optional and can incur charges**, and is enabled by default when the configured classifier and credentials are available. The Jev default is Pi's `typesafe` provider with `jev-latest`. Pi resolves credentials, including `TYPESAFE_API_KEY` for that provider. Classifier integration requires Pi 0.99 or newer; that component requirement is not a compatibility promise for every other suite entry.

Opening the picker can send candidate text and recent user messages to the classifier before you select anything. By default, each candidate is clipped to 600 characters for ranking; the last three nonempty user messages are clipped to 500 characters each. Candidates are limited by both a piece count and a character-budget estimate. Treat this as external processing of session content, not merely a local clipboard operation. Disable ranking before opening sensitive sessions if you do not want those requests.

Clipboard writes use Pi's `copyToClipboard` helper, not a plugin-specific executable. In the inspected Pi 1.2.0 helper, platform fallbacks include `pbcopy` on macOS, `clip` on Windows, `wl-copy` on Wayland, and `xclip` or `xsel` on X11. These are fallback routes, not a list of programs everyone must install. Native clipboard availability and display access also matter. Remote or headless terminal copying may rely on OSC 52, whose delivery cannot be verified by Pi. This does not establish end-to-end support for every terminal, SSH setup, or multiplexer combination.

## Settings and ranking

Settings load from `~/.pi/agent/copy.json`, then the project's `copy.json` in its [project settings directory](/guides/project-config/). `PI_CODING_AGENT_DIR` changes the global directory. Nested objects merge; other values replace earlier values. Unreadable or invalid JSON files are ignored. The complete defaults include a request-budget field omitted from the README's shorter example:

```json
{
  "jev": {
    "enabled": true,
    "provider": "typesafe",
    "model": "jev-latest",
    "timeoutMs": 5000
  },
  "rank": {
    "maxPieces": 120,
    "pieceChars": 600,
    "stateBudgetChars": 60000,
    "copyableThreshold": 0.3,
    "wantWeight": 0.6
  },
  "maxTurns": 30,
  "shortcut": "ctrl+shift+x",
  "copyModeShortcut": "alt+s",
  "nativeSelection": true
}
```

To avoid classifier requests, use this partial override:

```json
{
  "jev": {
    "enabled": false
  }
}
```

Settings are reread when the picker opens, except that the shortcuts are registered when the extension loads and `nativeSelection` is read when a session starts. **Source/README discrepancy:** the README describes the shortcut as global-only, but the implementation calls the merged loader with `process.cwd()` at registration. A project file present in that startup directory can therefore affect registration. A later working-directory change does not re-register the key. Set the shortcut globally for a predictable baseline and check startup project overrides when diagnosing conflicts.

The picker opens without waiting for ranking. Suggested combines likelihood and recency, with default weights of 0.6 and 0.4; prose below the copyability threshold is excluded only from Suggested. All stays newest-first. Judgments are cached by content and effective classifier target within the session and cleared on session start. The 120-piece limit is a ceiling, not a promise: the estimated 60,000-character budget can select fewer. Disabling new requests does not explicitly clear already cached judgments in the running session.

## Interactions and troubleshooting

If a wanted item is missing from Suggested, switch to All before changing extraction settings. The classifier may have judged prose unsuitable for pasting, but that does not remove it from All. If it is absent there too, check the current branch, the `maxTurns` window, and parser boundaries. Repeated identical pieces are deduplicated. Short standalone prose and introductory lines are not always separate pieces; templated URLs such as `http://127.0.0.1:<port>/x` are deliberately skipped. Copy the whole reply when an exact fragment is not offered.

A missing classifier, absent credentials, timeout, or classification error does not prevent opening the picker. Without judgments it uses recency ordering; existing cached judgments can still influence Suggested. Closing the picker aborts the outstanding ranking request. Ranking updates preserve a piece you navigated to if it remains in the list; an untouched cursor stays at the top of the newly ordered results.

While open, the picker emits paired `herdr:blocked` events with the label `Yank picker`. Herdr integration is optional; without a listener these events are inert. `pi-select-nav` is also optional: the picker handles Ctrl+J/Ctrl+K itself and declares a filter input context, so select-nav leaves its keys alone and literal letters reach the search field.

`Nothing to copy yet` means extraction found no pieces. `Copy failed: ...` is a clipboard-backend error, not a classifier failure. Investigate display access, backend availability, and terminal clipboard permissions. A success notification confirms the helper returned, but an OSC 52 route cannot confirm the destination clipboard actually changed. No paid live evaluation is needed to use local recency mode.

[GitHub source](https://github.com/justmytwospence/pi-plugins/tree/main/packages/pi-copy)
