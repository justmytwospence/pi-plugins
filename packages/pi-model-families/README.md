# pi-model-families

One model-family table for the suite, and offline discovery of families it does not know yet. pi-subagents, pi-plan-mode and pi-cc-render each carry an identical copy of the table (`src/model-families.ts`, held byte-identical by the repository's contract test), so each works without this package. This package adds the `/families` command and the notice about new families, and is the only writer of the user file.

## What the table knows

Per route (a provider plus an id shape; Google has three: plain Gemini, Antigravity Gemini and Antigravity Claude), the families in preference order and the tiers each fills (`fast`, `balanced`, `strong`, `premium`). A new generation of a known family (Gemini 5 Neon, Claude Opus 6) needs nothing: the newest registered model of the best family for a tier wins. Google dropped version numbers with Helium, so a Gemini family can be marked `unnumbered` (Helium is): its bare id (`gemini-helium`) is a release, newer than any numbered one, while a bare alias of another family (`gemini-flash`) never routes. Discovery only sees numbered ids. Plan approval's implementers are derived from the same table. A model named in settings (pi-subagents tiers and agent files, pi-plan-mode planners and scouts) names its family the same way: it follows that family's newest registered generation. Ignored families (built-in `cyber` and `healthcare` on OpenAI and `argon` on Google, plus any ignored in `model-families.json`) are skipped by discovery and omitted from pi-cc-render's splash listing unless favorited or currently selected.

Within the chosen family, the newest registered numeric generation wins regardless of the parent model's generation, on the same provider and route. Older registered candidates remain available as fallbacks. This plugin does not change Pi's main enabled-model scope.

## Discovering new families

At session start the registry is matched against each route's id pattern. A family the table does not rank, that you have not ignored, and whose newest generation is at least the route's newest ranked generation is a discovery. It is placed provisionally in the tiers of the most expensive ranked family priced at or below it, by registry price (`cost.input + cost.output`; a subscription route takes the price of its API twin). A discovery is never placed in `premium`, and a family without a price is left unrouted. Provisional families are used for subagent tier picks but never for plan model pairs. No network request is made.

A discovery is announced once. `/families` lists them: confirm the provisional tiers, choose others, or ignore the family. `/families list` prints the whole table. Confirming writes `~/.pi/agent/model-families.json`; subagent picks follow at once and plan approval at once.

## The user file

`$PI_CODING_AGENT_DIR/model-families.json` (default `~/.pi/agent/model-families.json`), version 1. It adds to the built-in table and never replaces it, so a family a later release ships is not hidden:

```json
{
  "version": 1,
  "routes": {
    "google/antigravity-gemini": {
      "add": [{ "id": "xenon", "name": "Xenon", "tiers": ["strong"], "before": "neon" }],
      "ignore": ["lithium"],
      "pairs": [{ "planner": "carbon", "worker": "hydrogen" }]
    }
  },
  "seen": { "google/antigravity-gemini": ["xenon"] }
}
```

A built-in family wins over an `add` with the same id. A file that cannot be read or fails validation is ignored with a warning and the built-in table applies. Routes: `anthropic`, `openai` (also `openai-codex`), `google/antigravity-claude`, `google/antigravity-gemini`, `google/gemini`, `muse-code`.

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
- **Quota.** A hybrid needs every provider it spans. With [pi-model-waterfall](https://pi-plugins.vercel.app/plugins/pi-model-waterfall/), a provider the waterfall reports as exhausted (95%), or the hybrid's own `hybrid:<id>` rung once either provider reaches 80%, switches the hybrid off until it recovers, and the route ladders apply meanwhile. The splash lists the hybrid at its rung's place in the waterfall order. An unknown reading does not. Without the waterfall nothing blocks.
- **Switching.** `enabled` (default `true`) turns a hybrid off; `/families hybrids` toggles it. Unknown routes or families in `members` yield no models and are not errors.
