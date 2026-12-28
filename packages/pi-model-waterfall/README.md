# pi-model-waterfall

Starts new Pi sessions on the first eligible subscription model under quota. It is not a provider or virtual model: it uses `pi.setModel` once, when an interactive session starts (`startup` or `new`), then leaves model choice to you. It does nothing for resumed, forked or reloaded sessions, headless sessions, or when the command line names a model (`--model`, `-m`, `--provider`). The extension does not require the status footer.

The default order is Anthropic Opus, OpenAI Sol, then Google AI Ultra Neon (`google-ai-ultra`). Each provider rung switches to the newest registered generation of its family (Opus 5.6 once Pi registers it), never a pinned release. A rung is skipped when any applicable window is at 95% used or more, or when quota is unknown, stale, reset-due or unreadable. The 95% waterfall threshold is a safety margin, not proof of actual 100% exhaustion or provider rejection. No API-key or pay-as-you-go fallback is permitted.

- **Anthropic:** Pi's own subscription OAuth; the all-models weekly window must be known, a 5h window binds when reported, and weekly limits scoped to another model (such as Fable) are ignored while one naming Opus binds.
- **OpenAI:** the signed-in Codex account's windows, and a blocked account (`limit_reached` or `allowed: false`) is skipped even below 95%.
- **Google AI Ultra (`google-ai-ultra`):** Pi's native Google AI Ultra plan login (`gemini-4-neon`), gated on the pooled monthly allowance from `generativelanguage.googleapis.com/v1alpha:getUsagePerUserQuota` (shared across all four Gemini models, never borrowing Antigravity's quota).
- **Google Antigravity (`google`):** optional legacy opt-in. Shared Gemini 5h and weekly and the exact low/medium/high/xhigh Neon reasoning variant for the physical model's thinking level must all be known and below threshold. Neon is the only automatic Google candidate; healthy shared quota cannot rescue missing or exhausted Neon variant quota, and no other Google model or lower reasoning level is substituted.
- **Muse:** still supported for manual selection, favorites and explicit opt-in. Its signed-in CLI's usage gates the rung when configured; a window with no usage yet counts as available.

The session switches only if you have not changed model or sent a turn while quota was being read. Successful selection is silent. If no rung qualifies, it warns `Waterfall: no subscription under quota; staying on <model>` and keeps Pi's default. `/waterfall` shows the startup choice and active rungs' states (`available`, `exhausted` with its reset, `disabled` or `unknown`), assessed in the background from cached quota reads; it does not fetch quota or call a model. The same detached, credential-free `pi-plugins.model-waterfall.v1` snapshot is available to the footer and startup splash. An exhausted Google rung can name its blocking shared, model or variant quota; invalid or stale observations remain unknown.

## Configuration

Set `order` in `~/.pi/agent/model-waterfall.json` or this project's `model-waterfall.json` under `~/.pi/agent/projects/` ([Project settings](https://pi-plugins.vercel.app/guides/project-config/)). For example, to opt Muse in after the default three:

```json
{ "order": ["anthropic", "openai", "google", "muse-code"] }
```

A project order replaces the global order; a missing file or field retains the lower-precedence order. Entries must be unique supported provider IDs. An empty array disables automatic checks and selection. Malformed or unreadable configuration, invalid orders, duplicate or unknown IDs fail closed with no quota checks or selection; a valid explicit project order can override a global error. Configuration is resolved at session start and remains fixed for that session; new or reloaded sessions read it again.

## Hybrid rungs

An `order` entry `hybrid:<id>` names a hybrid family from `model-families.json` (see [pi-model-families](https://pi-plugins.vercel.app/plugins/pi-model-families/)). It is chosen only when **every provider the hybrid spans** passes the usual checks: with `astra-opus`, both the OpenAI and the Anthropic subscription must be verified, with every window known and below **80%**, not the 95% a provider rung uses. A hybrid draws on two subscriptions at once, so it yields early: once either is at 80%, the session falls through to the next rung (Opus alone, say) while that provider still has room. It then starts the session on the hybrid's top model (Astra).

```json
{ "order": ["hybrid:astra-opus", "anthropic", "openai", "google-ai-ultra"] }
```

A hybrid that is not defined, or is switched off, is `unknown` and skipped; it is not a configuration error. `/waterfall` lists the rung with one indented line per provider it gates on. The snapshot carries the rung as `provider: "hybrid:<id>"` with its per-provider `members`, and pi-subagents, pi-plan-mode and the splash switch the hybrid off while the session runs when the rung itself is `exhausted` (a member at 80%) or a member is (its provider at 95%). Members report their provider's own 95% state, so a hybrid that yields does not take its providers out of subagent routing. The Anthropic check binds the gate model's own family window (an Opus window for Opus, not a Fable one).
