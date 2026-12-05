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

The row above PiFi's composer orders every tracker and pill by its contribution's `order` (lower first; a phone shows only the first few without a swipe). The suite's adapters use one scale: Sidebar heads-up -30, Reload -20, the tool-gate mode -10, Plan 0, Subagents 10, Background 20, Stash 30, Todo 40, the provider usage footer 60, Pressure 70 and Cache 80. Two move with their state: Pressure comes up to 0 while a hot reading holds things up, and Cache climbs over a warm cache's last two minutes to -100, the very front, where it also sits while requests keep missing the cache.

