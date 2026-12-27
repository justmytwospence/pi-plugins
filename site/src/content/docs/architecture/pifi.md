---
title: PiFi integration
description: Ownership and compatibility boundaries between Pi plugins, optional adapters and PiFi.
---

Plugins own their replaceable within-session workflows and remain independently usable without PiFi. An optional adapter lives alongside its plugin and translates plugin-owned semantics into portable UI; it is not a second workflow engine. PiFi core owns hosts, sessions, workspaces, board tasks, dispatch, synchronization, review, notification delivery, authorization, takeover and policy enforcement.

For example, Pi planning and todo items remain plugin workflows, distinct from PiFi board tasks. Pi background subprocess jobs and subagent workflows are distinct from host-service lifecycle. An approval UI may be plugin-provided, but core security and policy must not depend exclusively on an optional plugin. Existing core agent and task primitives remain core.

When changing an integration, identify the authoritative state and behavior without the plugin or adapter, preserve a portable fallback, and test relevant compatibility across both repositories. Classify each changed surface as adapter-backed, adequately generic or explicitly terminal-only; not every plugin needs an adapter. The [public PiFi plugin-development skill](https://github.com/justmytwospence/pifi/tree/dev/skills/pifi-plugin-development) provides the authoring and verification workflow. Generalize a primitive only when two independent integrations need it, not a whole workflow.

PiFi's structured adapter and remote-UI contract is separate from the terminal screen-reading contract used by Ovis and Collie. Passing one does not verify the other. Custom terminal UI is not universally converted. Adapter inspection, safe reload and portable preview depend on the PiFi version: use its adapter-development capability and documented authoring tools when available, and keep legacy portable panels working when they are not.

## Adapter contract v2

PiFi's adapter contract is one dependency-free type file, `packages/adapter-sdk/src/contract.ts` in PiFi. Every adapter directory here keeps an identical copy as `src/pifi/contract.ts`, with the PiFi commit it came from in its header, and imports it with `import type` only; `scripts/test-contracts.mjs` checks the copies match and that nothing else is imported. Refresh all copies together from a PiFi release.

Contract v2 adds tool views (one transcript line per tool call, with a verb, target, short facts and a detail node), dialog kinds (question, approval, plan), composer trackers, session badges and the `checklist`, `facts`, `rows` and `badge` nodes. A host from before v2 rejects those nodes and placements and disables the adapter, so every adapter guards them with the same `supports(ctx, feature)` check on `ctx.features` (undefined before v2) and keeps its v1 panels and pills as the fallback. A v1 host never calls `toolView` and ignores `Claim.kind`, so those need no guard. Adapters still read only what their plugin publishes (tool arguments and results, `details`, session entries, statuses); a plugin publishes a structured session entry when an adapter would otherwise have to parse display text.

Questions, tool-gate approvals and plan reviews also describe themselves as typed dialogs. When PiFi's `pifi.remote-ui.v1` service offers `present` (a host that validates and acknowledges typed answers), `pi-ask-user-question`, `pi-tool-gate` and `pi-plan-mode` send the remote side one form or one set of actions, with the context as inert nodes, instead of a series of select and input dialogs; no adapter is involved. The terminal dialog is unchanged and the first answer still wins. Choices carry stable IDs or values, and a reply that does not fit declines the question, refuses the call or keeps planning. Without `present` (older PiFi, RPC) the previous dialogs and adapters apply. Plan editing still uses Pi's editor dialog, and `pi-compact-plan` asks for text in Pi's own input or editor, rather than its suite editor, while a PiFi host is attached.

## Workflow inventory

`scripts/pifi-surfaces.mjs` lists every way a plugin asks, shows or does something, and how a PiFi client reaches it. It reads each package's runtime source with the TypeScript parser: dialogs and `ui.custom` calls, widget, footer and editor factories, key handlers, shortcuts, commands, web-view and adapter actions, and `present` calls. `INVENTORY` groups them by package and user action. A new call, a changed count, a removed call or an unpaired workflow fails.

| Path | Meaning | Checked in this repository |
| --- | --- | --- |
| `structured` | A typed dialog through `present` | The entry has a `present` call |
| `generic` | Pi's select, confirm, input or editor | The entry has such a call; a custom component's `chooser` file asks `remoteUi()` |
| `view` | A `pifi.web-command.v1` view | The package registers the command and its view |
| `action` | A command or adapter action | No custom component |
| `client` | A component only a local key or click opens | No command; names the client's replacement |
| `pty` | The shell handoff, run in PiFi's authorized terminal | Only `pi-interactive-shell` |
| `render` | Drawing and key handling, never a question | No dialog, custom component or command; names the client's counterpart |

There is no terminal-only path. A plugin that only uses Pi's own dialogs or commands needs an entry, not an adapter.

Every path except `render` names a case as `<file>.compat.test.ts#<case>` in PiFi's `packages/host-agent/test/compat/`, so pair a change in this order:

1. Change the plugin and its `INVENTORY` entry here, then run `node --test scripts/pifi-surfaces.test.mjs`.
2. In PiFi, add or update the case under exactly that name. It drives the real plugin in a terminal session, answers from the client side and asserts the plugin's result, not only that something rendered.
3. Run `npm run check:pifi` against that checkout. It runs the inventory test, fails on a named case that is missing, skipped or `todo`, then runs PiFi's compatibility tests.
4. Publish PiFi first, then move `.github/compat-pifi.json` to that commit. Until then this repository's PiFi workflow cannot pass for a new case.

The parser checks that a remote path exists in the source, not that it behaves; only the named case does that.

## Composer trackers

The row above PiFi's composer orders every tracker and pill by its contribution's `order` (lower first; a phone shows only the first few without a swipe). The suite's adapters use one scale: Sidebar heads-up -30, Reload -20, the tool-gate mode -10, Plan 0, Subagents 10, Background 20, Stash 30, Todo 40, the provider usage footer 60, Pressure 70 and Cache 80. Two move with their state: Pressure comes up to 0 while a hot reading holds things up, and Cache climbs over a warm cache's last two minutes to -100, the very front, where it also sits while requests keep missing the cache.

