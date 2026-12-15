import { readFileSync } from "node:fs";
import { join } from "node:path";
import { mainCheckout, projectConfigDir } from "./project-config.ts";
import { DEFAULT_WATERFALL_ORDER, HYBRID_RUNG, SUPPORTED_WATERFALL_MODELS, type WaterfallEntry } from "./decision.ts";

/** Only supported subscription-verified providers, with no implicit additions. */
export function parseWaterfallOrder(value: unknown): WaterfallEntry[] {
  if (!Array.isArray(value)) throw new Error("order must be an array of supported provider IDs.");
  const order: WaterfallEntry[] = [];
  for (const provider of value) {
    if (typeof provider !== "string" || !(HYBRID_RUNG.test(provider) || SUPPORTED_WATERFALL_MODELS.some(model => model.provider === provider)))
      throw new Error("order contains an unsupported provider ID or hybrid.");
    if (order.includes(provider as WaterfallEntry)) throw new Error("order contains duplicate provider IDs.");
    order.push(provider as WaterfallEntry);
  }
  return order;
}

/** Project order replaces global order. Invalid policy fails closed, without exposing contents. */
export function loadWaterfallConfig(cwd: string, agentDir: string): { order: WaterfallEntry[]; error?: string } {
  let result: { order: WaterfallEntry[]; error?: string } = { order: [...DEFAULT_WATERFALL_ORDER] };
  for (const path of [join(agentDir, "model-waterfall.json"), join(projectConfigDir(mainCheckout(cwd), agentDir), "model-waterfall.json")]) {
    let contents: string;
    try { contents = readFileSync(path, "utf8"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") result = { order: [], error: `${path}: cannot read configuration.` };
      continue;
    }
    let config: unknown;
    try { config = JSON.parse(contents); }
    catch { result = { order: [], error: `${path}: malformed JSON.` }; continue; }
    if (!config || typeof config !== "object" || Array.isArray(config)) {
      result = { order: [], error: `${path}: expected a configuration object.` };
      continue;
    }
    if (!Object.hasOwn(config, "order")) continue;
    try { result = { order: parseWaterfallOrder((config as Record<string, unknown>).order) }; }
    catch (error) { result = { order: [], error: `${path}: ${(error as Error).message}` }; }
  }
  return result;
}
