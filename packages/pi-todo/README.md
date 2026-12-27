# pi-todo

`@justmytwospence/pi-todo` adds the `todo` tool, `/todos`, and a live task widget above Pi's editor. Tasks replay from session history across `/reload` and compaction; each session keeps its own state. No task-state files are written.

## Install

Enable **pi-todo** from the [Pi Plugins suite](https://github.com/justmytwospence/pi-plugins) with `pi config`, or load this component independently:

```sh
pi -e ./packages/pi-todo/index.ts
```

For a persistent local install, use `pi install /absolute/path/to/packages/pi-todo`. Do not enable the upstream and suite copies together.

## Execution memory

Use `todo` when outstanding requirements, handoffs, or parallel work are hard to retain; straightforward work needs no todo calls. Batch related changes with `apply`:

```ts
todo({ action: "apply", goal: "Ship the parser", criteria: ["Tests pass"], items: [{ subject: "Implement parser" }, { subject: "Verify tests", after: [1] }] })
```

An item without an `id` is added; an item with an `id` patches it. IDs in dependencies may refer to existing or earlier added items. The example assumes an empty list with next ID 1; use returned IDs otherwise. `list` shows the execution view and `get` shows item details. See [the tool reference](docs/tool-schema.md) for validation and legacy actions.

An approved plan can seed milestones when pi-plan-mode is present and the plan is eligible. Optional links to background jobs, subagents, or PiFi sessions are attribution, not launches or automatic acceptance: the parent reviews returned work and records evidence. PiFi session IDs are added manually from the existing dispatch workflow; no PiFi core change is required. Completing a checklist does not certify its acceptance criteria.

## Widget

New objectives created with `apply` or an approved plan start collapsed when the toggle is enabled; legacy lists retain their existing behavior. `ctrl+shift+t` collapses or expands the widget. The collapsed heading shows progress and the active or first ready item, or a blocker when nothing is actionable, followed by the key hint. Pi's tool-output expansion (`ctrl+o`) also shows the full list. With the toggle disabled, new objectives start expanded.

Expanded tasks retain the configurable row budget, status glyphs, dependencies, and overflow summary. Completed tasks hide on the next agent turn. `/todos` shows the full execution view. `/todos start|pause|done|edit|delete <id>` changes one task yourself (delete asks first); PiFi offers the same from its `/todos` view. The tool also works without an interactive UI.

## Config

User settings: `~/.pi/agent/pi-todo.json` (or `$PI_CODING_AGENT_DIR/pi-todo.json`). Project overrides: this project's `pi-todo.json` under `~/.pi/agent/projects/` ([Project settings](https://pi-plugins.vercel.app/guides/project-config/)).

```json
{
  "maxWidgetLines": 8,
  "collapseKey": "alt+o",
  "guidance": {
    "promptSnippet": "Track multi-step work",
    "promptGuidelines": ["Update tasks as work progresses."]
  }
}
```

- `maxWidgetLines`: content rows including the heading; default `12`, minimum `3`. Updates on repaint. Pi's expanded-tool mode shows all tasks.
- `collapseKey`: Pi key spec; default `"ctrl+shift+t"`. `"off"` disables the shortcut. Reload to rebind. The hint reads the resolved key on repaint.
- `guidance`: valid nonempty `promptSnippet` and nonempty arrays of nonempty `promptGuidelines` replace the built-ins individually. Reload to apply. Project guidance merges by field; arrays replace rather than append.

When native user config is absent, the old `$XDG_CONFIG_HOME/rpiv-todo/config.json` or `~/.config/rpiv-todo/config.json` is still read. A present XDG file wins over the old home path; a present native file wins over both, even if invalid. Existing `"collapseKey": "ctrl+t"` remains honored. No config files are rewritten. Missing, malformed, and non-object JSON fail soft; project values overlay user values.

Localization is optional: `@juicesharp/rpiv-i18n` activates the bundled locales; without it the UI uses English. No sibling extension is required.

## Development and attribution

```sh
npm ci
npm run check
```

Checks include typechecking and all component tests, with isolated temporary home/project directories.

Adapted from [juicesharp/rpiv-mono](https://github.com/juicesharp/rpiv-mono/tree/7c9bc924c5bfd148f36d7ebc9f7bd0a9469d633f/packages/rpiv-todo), `@juicesharp/rpiv-todo` 2.12.0, imported with package history preserved by git subtree split. The upstream tool, widget, replay, and localization identities remain compatible. Config helpers and test fixtures are adapted from the same repository. See [UPSTREAM.json](UPSTREAM.json) and the unchanged upstream [MIT license](LICENSE).
