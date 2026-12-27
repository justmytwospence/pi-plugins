# pi-stash

Main-editor draft stashing for Pi SDK 1.1.0. Independently usable; pi-vim is optional.

## Use

- **Ctrl+S** stashes the main draft on top of the stash and clears the editor. The stash is a stack of up to 20 drafts; beyond that the oldest is dropped with a warning.
- Run `/command`: the draft returns when the command starts or finishes and the editor is empty, but never while a selector, dialog or extension UI covers the editor. `/copy`, `/export`, `/share` and `/import` clear the editor when they finish, so restoration waits until after that. Commands that replace the session use the destination's own stash (see below).
- Run `!command` or `!!command`: restoration waits for shell completion.
- Run `/tree`, `/fork` or `/clone`: the draft stays stashed while the selector and its dialogs are open, so Pi can load the message you went back to. If the editor is empty afterwards (a non-message node, a clone or a cancelled `/tree`), the draft comes back. If it holds the loaded message, the draft returns after you submit that message. A cancelled `/fork` keeps the draft until Ctrl+S or the next submit, because a cancel looks the same as a fork in progress.
- **Ctrl+S** with an empty editor restores the newest draft. Pressed again on the draft it just restored (no other key in between), it moves that draft to the bottom and restores the next one, so repeated presses browse every draft and wrap around. Any other key ends browsing.
- Only the draft stashed last comes back automatically. Once a draft is restored, the drafts underneath are shelved until Ctrl+S brings them back.
- **Ctrl+S** with an empty editor and nothing stashed stashes the [pi-next-prompt](../pi-next-prompt) suggestion on screen, if any (optional; asked synchronously over `pi.events` channel `prompt:take-next`, declared in `src/contract.ts`).
- Model and thinking-level selection also restore into an empty editor.

Automatic restoration never replaces a newly typed nonempty draft. The stash stays available for a manual restore. Restoring never submits the prompt. Ctrl+S passes through in embedded editors and when the main editor does not own focus. Attachments are not stashed.

The optional version-1 editor snapshot protocol restores text, cursor, modal mode, selection anchor and in-process history with pi-vim. Supported cursor/mode/anchor fields are persisted with the stashed text; opaque editor history stays in process, within the same session, and is never serialized. Unsupported or mismatched snapshots fall back to text. Without a snapshot provider, restoration uses text only. Symbols are copied structurally from `packages/pi-vim/src/contract.ts`; this package imports no sibling package.

## Saved-session stash

The main editor has one stash per saved Pi session. Reopening the session, restarting Pi or reloading the extension leaves its drafts **stashed**, with the existing indicator/preview, rather than filling the editor. Press **Ctrl+S** to restore one into an empty editor.

- `/new` (and pi-clear-screen's `/clear`) carries the stash into the fresh session, still stashed and not restored when the command starts; the cleared session keeps its own copy. If the command is cancelled, the draft returns as after any slash command. `/resume` and a session-replacing `/import` load only the destination session's stash, not the outgoing one. Sessions in the same cwd and imported copies with the same session ID but different file paths remain separate.
- Interactive forks/clones copy the live parent's stash, including an empty one, and then evolve independently. A CLI fork starts from the latest snapshot in its copied session entries. Restoring in the child does not consume the parent's stash; selected-message prefill remains protected.
- The latest session-wide snapshot wins, not the active tree branch's state. Restoring a draft records the remaining stack, so tree navigation or reopening cannot resurrect a consumed prompt.

Changes are saved as versioned `pi-stash.state` custom session entries: version 1 for an empty stash or a single draft that may still come back on its own (which earlier releases also read), version 2 for the whole stack. A `/reload` from an earlier single-slot release carries its draft into the stack. This is **plaintext session storage**, included in JSONL exports but excluded from model context. Consuming a stash does not erase earlier snapshots from the append-only session history. Only the stash is persisted—not an ordinary current editor draft or attachments. A draft-only session that has never submitted its first user message is not yet saved to disk; `--no-session` keeps the stash in memory only.

If persistence fails, pi-stash warns that changes are in memory only and keeps the stash available. A subsequent stash change retries saving; normal shutdown also retries dirty state. Until a save succeeds, do not rely on recovery after a restart.

Session-local callbacks and timers are invalidated on shutdown; editor factory teardown leaves newer owners alone. Duplicate suite instances are diagnosed rather than stacked. Do not enable the upstream package alongside this package. Editor-replacing extensions should load first.

## Stash service for other editors

Other plugins' editors can get a stash of their own over `pi.events` (channel `pi-plugins.prompt-stash.v1`, declared in `src/contract.ts`): emit `{ version: 1 }`, and an active pi-stash sets `create`. A controller from `create({ editor, notify, changed })` handles Ctrl+S (`handleKey`; pass every key so another key ends browsing) with the same stack, restore and browse rules as main, reports `count`, and `submitted(text)` brings the draft back after a `/` command. Each controller keeps its own drafts, apart from main's, in memory only; these stashes are not saved with the session. pi-sidebar's composer uses it.

## Migrating from @saadjs/pi-stash

Disable the upstream copy and **fully quit and restart Pi** before using this copy; do not hot-switch between these implementations in either direction. `/reload` and session replacement do not clear process-global state: `@saadjs/pi-stash@0.0.3` creates an untagged stash in its factory, even if no draft was ever stashed, and does not delete it on shutdown.

An unrecognized global stash can therefore be retained state from a retired copy or belong to a still-loaded legacy copy. Pi's extension API does not expose a complete loaded-extension inventory, and configured or installed packages do not prove which handlers are running. This copy warns about that uncertainty, stays inactive and leaves the stash and current draft untouched. It does not claim that the legacy copy still owns Ctrl+S, or adopt its stash and risk conflicting handlers. Tagged suite instances continue to use their active-instance lease for duplicate detection.

**Save current and stashed drafts outside Pi before disabling the legacy copy or quitting.** While the legacy copy is still active, restore its stash with Ctrl+S in an empty main editor and save the restored text. If its handlers are no longer available, this inactive suite copy cannot recover the retained stash through Ctrl+S. Leaving an unknown legacy stash untouched does not save it durably: it remains in memory, a full process restart clears it, and the suite's saved-session persistence does not adopt or rescue it. Removing the legacy copy from settings alone cannot resolve an already-retained global stash.

## PiFi

The bundled PiFi adapter (`src/pifi/`) reads the stash from the plugin's structured state (`pifi.state.v1`, key `prompt-stash`), falling back to the `pi-stash.state` entries on older hosts. On PiFi clients with keyboard shortcuts, `ctrl+s` stashes the composer draft and shows a toast. **Load** puts a prompt into the composer and takes that prompt out of the stash. Its command names the prompt (`/stash drop <n> #<id>`), so if the terminal changed the stash meanwhile it still drops the same prompt, or nothing when it is gone; a repeated Load is refused. `/stash drop [n]` works as before.

## Load independently

From this repository:

```bash
pi -e ./packages/pi-stash/src/index.ts
```

Or add the absolute path to this package directory as a local Pi package. The package manifest exposes only `src/index.ts`. Runtime packages are supplied by Pi, not bundled.

## Check

```bash
cd packages/pi-stash
npm ci
npm run check
```

Offline tests cover stash/browse, the stack limit, single-slot upgrades, optional snapshots, focus, autocomplete, shell/slash restoration, new drafts, replacement sessions, retained legacy state, live legacy duplicates, suite duplicate ownership and teardown. They do not establish a full interactive TUI smoke test.

## Origin

Absorbed from the installed **`@saadjs/pi-stash@0.0.3`**, read without modifying it. `UPSTREAM.json` records the exact installed source and SHA-256 hashes. The original MIT license and Saad Bash attribution are preserved in `LICENSE` and source comments. This suite version adds main-only focus handling, structural snapshots, generation-aware restoration and ownership-safe cleanup.
