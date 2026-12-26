---
title: Model families
description: One shared model-family table for tiers and plan pairs, with offline discovery of new families.
plugin: pi-model-families
---

## Quick reference

- **Use it for:** Confirming or ignoring model families that appeared in your registry and that the suite's table does not rank yet.
- **Enable:** Select `packages/pi-model-families/src/index.ts` from the suite manifest. pi-subagents and pi-plan-mode carry the same table themselves and work without it.
- **Controls:** `/families` (confirm or ignore a discovery) and `/families list` (the whole table).
- **Settings:** An optional `$PI_CODING_AGENT_DIR/model-families.json` (default `~/.pi/agent/model-families.json`); absent means the built-in table.
- **Requirements, cost & privacy:** None; it reads Pi's model registry only and makes no network or model request.
- **Integrations & limits:** pi-subagents tiers and role profiles, and pi-plan-mode's built-in pairs. Plan pairs update after `/reload`.

[Source: pi-model-families](https://github.com/justmytwospence/pi-plugins/tree/main/packages/pi-model-families)

## How families are ranked

Each route (plain Gemini, Antigravity Gemini, Antigravity Claude, Anthropic, OpenAI, Muse Code) lists its families in preference order with the tiers each fills. A new generation of a known family is picked up with no change. Google dropped version numbers with Helium, so a Gemini family can be marked `unnumbered` (Helium, ranked ahead of Hydrogen): its bare ID (`gemini-helium`) is a release, newer than any numbered one, while a bare alias of another family (`gemini-flash`) never routes. Discovery only sees numbered IDs. Provider route and ID shape are part of the table, so an Antigravity model never becomes a direct API pick.

Within the chosen family, the newest registered numeric generation wins regardless of the parent model's generation, on the same provider and route. Older registered candidates remain available as fallbacks. This plugin does not change Pi's main enabled-model scope.

## Discovery

A family the table does not rank, whose newest generation is at least the route's newest ranked generation, is a discovery. It is placed provisionally like the most expensive ranked family priced at or below it in the registry (`cost.input + cost.output`; Antigravity models take the price of their API twin). A discovery is never premium, a family without a price is left unrouted, and provisional families never become plan-pair planners or workers. It is announced once; `/families` confirms the placement, chooses other tiers or ignores it.

## The user file

The file only adds: `routes.<route>.add` (id, tiers, optional name and `before`), `ignore`, `pairs` overrides and `seen`. Built-in families win over an `add` with the same id, so a later release that ships the family makes the entry inert. An unreadable or invalid file is ignored with a warning.

## Hybrid families

A hybrid family is one tier ladder whose members come from different routes. It is defined, and switched on, in `model-families.json`; the single-provider routes keep their own ladders. This one puts Astra on top, Opus in the middle and Sonnet below:

```json
{
  "version": 1,
  "hybrids": [
    {
      "id": "astra-opus",
      "name": "Astra-Opus",
      "members": [
        { "route": "openai", "family": "astra", "tiers": ["premium"] },
        { "route": "anthropic", "family": "opus", "tiers": ["strong"] },
        { "route": "anthropic", "family": "sonnet", "tiers": ["balanced", "fast"] }
      ]
    }
  ]
}
```

- **Who it applies to.** A session whose model is a member (Astra on `openai` or `openai-codex`, Opus or Sonnet on `anthropic`) uses the hybrid for subagent tiers, plan-approval implementers and the splash. Fable, Sol, Terra, Luna and Haiku keep their route's ladder.
- **Precedence.** For those sessions the hybrid outranks `providerTiers` and `tiers` in pi-subagents' settings. For each tier the hybrid's models come first and the route's own follow, so a hybrid tier with no registered model falls back to the route.
- **Quota.** A hybrid needs every provider it spans. With [pi-model-waterfall](/plugins/pi-model-waterfall/), a provider the waterfall reports as exhausted (95%), or the hybrid's own `hybrid:<id>` rung once either provider reaches 80%, switches the hybrid off until it recovers, and the route ladders apply meanwhile. The splash lists the hybrid at its rung's place in the waterfall order. An unknown reading does not. Without the waterfall nothing blocks. The [status footer](/plugins/pi-status-footer/) shows which ladder applies: `AstraOpus` while this hybrid does, `OpenAI` or `Anthropic` while it is off or blocked.
- **Switching.** `enabled` (default `true`) turns a hybrid off; `/families hybrids` toggles it. Unknown routes or families in `members` yield no models and are not errors.
