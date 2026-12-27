---
title: pi-todo
description: Track logical tasks with dependencies, a live checklist widget and session replay that survives reload and compaction.
plugin: pi-todo
---

## PiFi

The optional adapter presents tool-provided, non-deleted items. On hosts with adapter contract v2 they are a **Todo** tracker above the input (`Todo 2/5 · writing tests`: done of total, then the item in progress by its `activeForm`), opening to a checklist; each `todo` call is one transcript row (`Completed todo Write the tests · 3/5`) that opens to the list after the call. Older hosts get a **Todo** session panel (desktop tab or portable phone Details) and a noninteractive **Todo: N of M complete** composer pill. Empty lists clear them. Adapter reload restores the saved normalized display without running the todo tool again.

The adapter is read-only presentation, not a second task reducer: it does not edit Pi todos, infer dependencies from text or create PiFi board tasks. Pi owns all mutations.

Running `/todos` from PiFi opens the list; opening a task offers **Start**, **Pause**, **Done**, **Edit** and **Delete** (`/todos start|pause|done|edit|delete <id>`, which also work in the terminal). They go through the same reducer as the `todo` tool, so readiness, linked work and evidence rules hold, and are saved as a session entry that replay reads. Delete confirms first. An action from a view that no longer matches the task is refused, as are changes to inherited work and changes while the agent's own todo result is still being saved. The model is not messaged; it sees the change on its next todo call. Older hosts use the legacy Todo panel; newer hosts remove that duplicate when publishing the portable slots. Terminal widget and footer geometry are unchanged.

See the [PiFi integration contract](/architecture/pifi/).

## Quick reference

- **Use it for:** Track multi-step work, task status and dependencies separately from running processes.
- **Enable:** Select `packages/pi-todo/index.ts` with [`pi config`](/guides/install/#enable-an-explicit-subset).
- **Controls:** Model-callable `todo` tool; `/todos` shows tasks grouped by status. Ctrl+Shift+T collapses/expands the widget by default; stock Ctrl+T still toggles thinking.
- **Settings:** Optional `~/.pi/agent/pi-todo.json` and the project's `pi-todo.json` ([project settings directory](/guides/project-config/)); `collapseKey` defaults to `"ctrl+shift+t"` (`"off"` disables), `maxWidgetLines` to `12` with a floor of `3`, and `guidance` customizes tool prompt copy. Legacy rpiv-todo config remains a fallback.
- **Requirements, cost & privacy:** Task management is local, with no classifier, network, credentials or external executable required. The widget needs an interactive UI. Snapshots live in Pi session tool results; task text is visible to the model and stored with the session.
- **Integrations & limits:** Optional pi-select-nav forwards eligible todo toggle keys in dialogs; optional `@juicesharp/rpiv-i18n` localizes UI with English fallback. No rpiv-config dependency or required sibling. `/todos` is not pi-bg's `/tasks`, and completing a todo does not stop a process.

## Enable and provenance

Select `packages/pi-todo/index.ts` from the suite using [Install & select](/guides/install/). The suite loads all 36 entries by default; every selected component shares one Git pin.

This component imports [`@juicesharp/rpiv-todo`](https://github.com/juicesharp/rpiv-mono/tree/7c9bc924c5bfd148f36d7ebc9f7bd0a9469d633f/packages/rpiv-todo) **2.12.0**, at original commit `7c9bc924c5bfd148f36d7ebc9f7bd0a9469d633f`, with upstream history and MIT attribution preserved. The `todo` tool, `/todos` command, `rpiv-todos` widget key and upstream replay/localization identities stay intact. Do not enable the upstream npm package alongside the suite entry: Pi does not deduplicate different packages with the same registrations.

## Manage logical tasks

Use `todo` when outstanding requirements, handoffs or parallel work are hard to retain; straightforward work needs no todo calls. `/todos` shows the full non-deleted execution view, including criteria, readiness, blockers, links and evidence, independently of the widget's row budget. It requires an interactive UI; the tool does not.

```ts
todo({ action: "apply", goal: "Ship parser", criteria: ["Tests pass"], items: [{ subject: "Implement parser" }, { subject: "Run tests", after: [1] }] })
```

This example assumes a fresh list with next ID 1. An item without `id` adds a task; one with `id` patches it. Use returned IDs on existing lists. `apply` accepts optional `goal`, `criteria`, `items`, `note` and `supersede`; each item accepts `id`, `subject`, `status`, `after`, `blocked`, `evidence` and `links`. `after` replaces prerequisites, `[]` clears them; an empty `blocked` clears the reason and `links: []` detaches links. Criteria append uniquely. Dropping an item requires evidence.

A batch is atomic: invalid dependencies, cycles, duplicate patches or invalid readiness reject the entire change. A new goal with initial items replaces finished work; replacing unfinished work requires a `supersede` reason. Without a goal, `apply` updates the current objective and can adopt open legacy tasks. A completed item cannot be reopened; add corrective work instead. Completing the checklist does not prove its criteria passed.

| Tool action | Required fields | Behavior |
| --- | --- | --- |
| `apply` | A nonempty transaction | Atomically adds or patches an objective and its items. |
| `create` | `subject` | Creates a pending task and assigns an id; optional `blockedBy` records initial dependencies. |
| `update` | `id` and a mutable field | Sets `status`, subject, description, `activeForm`, owner, metadata or dependency changes. |
| `list` | None | Lists tasks; optional `status` filters and `includeDeleted: true` includes tombstones. |
| `get` | `id` | Returns a task, its dependencies and reverse `blocks` edges. |
| `delete` | `id` | Tombstones the task rather than removing its historical identity. |
| `clear` | None | Removes all tasks and resets the id counter. |

A `create`, `update` or `delete` result ends with the whole non-deleted list (`- [X]`/`- [ ]` rows, `(in progress: …)` and `(blocked: waiting on #n)` notes), so the agent sees where the list stands without a `list` call and [Herdr and Ovis](/guides/clients/#herdr-and-ovis) shows the call as a checklist.

Status values are `pending`, `in_progress`, `completed` and `deleted`. Completed tasks cannot return to in-progress; deleted tasks are terminal. Use `addBlockedBy` and `removeBlockedBy` for additive dependency updates rather than resending the whole set. Unknown or deleted dependencies, self-dependencies and cycles are rejected without changing state. Metadata merges by key; an update value of `null` removes that key.

Built-in guidance favors reusing an approved checklist and batching related changes, not routine status bookkeeping or exactly one active item. `activeForm` is a legacy present-continuous label such as `writing tests`; it is not the status field.

An eligible approved plan can seed milestones when pi-plan-mode is present. Optional exact links `bg:<id>`, `subagent:<id>` and `pifi:<sessionId>` attribute work without launching it. PiFi session IDs are recorded manually from the existing dispatch workflow; no PiFi core changes or peer polling are involved. Returned work needs parent review and evidence before completion; missing runs are unknown, not successful. A ready service does not certify a feature. [pi-bg](/plugins/pi-bg/)'s `/tasks` lists actual process activity; neither view automatically completes or stops the other.

## Widget and collapse behavior

The widget appears above the prompt only while overlay-visible tasks exist. Objectives created with `apply` or an approved plan start collapsed when the toggle is enabled; legacy lists retain their existing behavior. The collapsed heading ends with the key hint; `ctrl+shift+t` or Pi's tool-output expansion (`ctrl+o`) shows the full list. With the toggle disabled, new objectives start expanded. The expanded layout retains the upstream heading, tree rows, status glyphs, active-form labels and dependency indicators. Long lines are truncated safely to the available terminal width.

**Collapsed example** (English UI, default key):

```text
● Todos (2/5) · Run tests  ctrl+shift+t to expand

```

The heading shows the active or first ready title, or a blocker when nothing is actionable. The heading and configured-key hint share **one content row**, followed by the usual blank spacer. Narrow widths truncate the combined line without overrunning the terminal. The heading uses a dim `○` when no visible task is active. If `collapseKey` is set to `"off"` while already collapsed, the hint becomes a static `collapsed` label instead of advertising a disabled key.

The expanded widget's `maxWidgetLines` budget includes the heading and any overflow summary, but excludes the trailing spacer: the default `12` uses up to 13 terminal rows. Overflow drops completed rows before truncating unfinished work and shows a `+N more` summary. Pi's tool-output expansion (stock Ctrl+O) temporarily shows all task rows; it does not replace the dedicated collapse toggle.

Displayed completed tasks stay through the current agent run and are hidden on the next agent start. This is presentation state, not deletion; `/todos` still includes them, and replay/reload/compaction resets that hiding.

## Configuration

Create either file only if you want overrides:

- **Global:** `~/.pi/agent/pi-todo.json`; `PI_CODING_AGENT_DIR` relocates the agent directory.
- **Project:** `pi-todo.json` in the [project settings directory](/guides/project-config/), overriding global settings.
- **Legacy fallback:** when the new global file is absent, read `$XDG_CONFIG_HOME/rpiv-todo/config.json` (absolute XDG path) or `~/.config/rpiv-todo/config.json`, then apply project overrides. A missing XDG file falls back to `~/.config`; an existing malformed file does not fall through to another file. Keep legacy files for rollback; migration does not rewrite them.

Project values override the global or legacy base. Guidance fields merge individually, while `promptGuidelines` arrays replace rather than concatenate. A present global file wins over legacy configuration even if malformed. Missing or non-object JSON yields defaults; malformed JSON warns and is treated as an empty object.

An example global or project configuration:

```json
{
  "collapseKey": "ctrl+shift+t",
  "maxWidgetLines": 12,
  "guidance": {
    "promptSnippet": "Use todo to track multi-step work.",
    "promptGuidelines": [
      "Batch related changes when tracking work.",
      "Review returned work and verify outstanding requirements."
    ]
  }
}
```

- `collapseKey` accepts Pi-style key specs, such as `alt+o`, or `"off"` to register no collapse shortcut. Missing, blank or invalid values fall back to `"ctrl+shift+t"`. **Run `/reload` after changing the binding**; the rendered hint may update before the shortcut is rebound.
- `maxWidgetLines` defaults to `12`; a non-number or a number below `3` falls back to `12`, not to `3`. There is no ceiling. It is read on repaint, without requiring a reload.
- `guidance.promptSnippet` must be a non-empty string; `guidance.promptGuidelines` must be a non-empty array of non-empty strings. Valid values replace the corresponding built-in copy; invalid fields fall back to defaults. Run `/reload` after editing guidance.

The suite reads this configuration itself; `@juicesharp/rpiv-config` is not required. `@juicesharp/rpiv-i18n` remains a soft optional integration: UI labels can localize when available, otherwise English labels work without it. Model-facing schema and responses remain English.

## Keyboard ownership and conflicts

**Stock Pi:** Ctrl+T toggles thinking blocks. **Suite default:** Ctrl+Shift+T toggles the todo widget. Installing pi-todo does not relocate any native action.

If you choose `"collapseKey": "ctrl+t"`, first move or disable Pi's `app.thinking.toggle` in `~/.pi/agent/keybindings.json`. Current Pi skips extension shortcuts conflicting with reserved native bindings; the suite does not override them automatically. Choose a free replacement or use `[]`, then `/reload` and inspect `/hotkeys` plus startup diagnostics. A user-bound native action on Ctrl+Shift+T likewise conflicts with the suite default.

[pi-select-nav](/plugins/pi-select-nav/#todo-toggle-in-dialogs) optionally forwards Ctrl+Shift+T and the common Ctrl+T rebind to an eligible registered shortcut while a dialog has focus. It consumes the key only when a handler runs, preserves text-entry/list-navigation safeguards and does not forward arbitrary custom collapse keys. The [optional personal profile](/guides/keyboard/#optional-personal-profile) uses Ctrl+T for todos and explicitly relocates native thinking; that profile is not required for the plugin.

## Persistence and boundaries

Successful mutations store snapshots in Pi session history; approved-plan seeds can also be stored as session entries. Replay restores the latest valid snapshot on the active branch, including existing upstream snapshots. There is no separate todo database or task-file write. A fork's inherited objective is reference-only until adopted or replaced locally.

After actual compaction or explicit resume with open work, a bounded checkpoint helps recover the objective, criteria and outstanding work. Checkpoints are anchored in the request history to preserve prompt-cache prefixes; reload alone does not add a fresh reminder. Stored history remains authoritative, and `list` supplies the full view.

State is partitioned by session id. A detached or child session cannot overwrite or repaint the foreground session's checklist, and its shutdown does not dispose that widget. Compaction and branch replay preserve logical task state, not running subprocesses or a guarantee of restoring UI collapse state.

The [component tests](https://github.com/justmytwospence/pi-plugins/tree/main/packages/pi-todo) cover reducer/dependency behavior, session replay and isolation, shortcut and widget rendering paths. They are not a live-terminal compatibility matrix. If the widget is missing, check that tasks are visible, this entry is selected, no upstream duplicate is loaded and the collapse key is free; `/todos` is the unbudgeted view.

[GitHub source](https://github.com/justmytwospence/pi-plugins/tree/main/packages/pi-todo)
