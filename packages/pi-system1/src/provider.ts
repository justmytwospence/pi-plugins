import type { ClassifierModel, Provider } from "@earendil-works/pi-ai";
import {
  GEMINI_BASE_URL,
  GEMINI_MODEL,
  GEMINI_PROVIDER,
  classifyGemini,
  geminiModel,
  nativeGeminiTarget,
} from "./gemini.ts";

const PROVIDER = "system1-openai";
const MODEL = "gpt-6-luna";
const BASE_URL = "https://api.openai.com/v1";
const SETUP = "OpenAI Decisions is unavailable; enable pi-system1 and configure /login system1-openai";
const UNSUPPORTED = "OpenAI Decisions API usage requires Pi's native Decisions adapter; update Pi";
const GEMINI_SETUP = "Gemini Decisions is unavailable; enable pi-system1 and configure /login system1-gemini";
const INVALID_GEMINI_TARGET =
  "Gemini Decisions usage requires system1-gemini/gemini-decision-2 and the official Gemini API endpoint";
const INVALID_TARGET = "OpenAI Decisions API usage requires system1-openai/gpt-6-luna, the native Decisions API and the official OpenAI endpoint";

function nativeTarget(model: unknown): model is ClassifierModel<"openai-decisions"> {
  if (!model || typeof model !== "object") return false;
  const entry = model as Record<string, unknown>;
  return entry.type === "classifier" && entry.provider === PROVIDER && entry.id === MODEL &&
    entry.api === "openai-decisions" && (entry.baseUrl === BASE_URL || entry.baseUrl === `${BASE_URL}/`);
}

/** Optional on older Pi hosts: Jev must remain usable without the native Decisions APIs. */
export async function createDecisionsProvider(): Promise<Provider | undefined> {
  try {
    // Pi explicitly aliases providers/all for extensions. Arbitrary provider/API
    // subpaths are swallowed by its root compatibility alias in the real loader.
    const [{ createProvider, envApiKeyAuth }, { builtinProviders }] = await Promise.all([
      import("@earendil-works/pi-ai"),
      import("@earendil-works/pi-ai/providers/all"),
    ]);
    if (typeof createProvider !== "function" || typeof envApiKeyAuth !== "function" ||
        typeof builtinProviders !== "function") return undefined;
    const nativeProvider = builtinProviders().find((provider) => provider.id === "openai");
    const native = nativeProvider?.getAllModels?.().find((model) =>
      model.type === "classifier" && model.id === MODEL && model.api === "openai-decisions");
    // Provider.classify is wire dispatch, not Models.classify/auth resolution.
    // The host still resolves credentials for system1-openai before invoking it.
    const classify = nativeProvider?.classify?.bind(nativeProvider);
    if (!native || native.type !== "classifier" || !classify) return undefined;
    // Use only the classifier catalog metadata, never the built-in provider's chat/auth/headers.
    const { headers: _headers, ...metadata } = native;
    const provider = createProvider({
      id: PROVIDER,
      name: "OpenAI Decisions (API credits)",
      baseUrl: BASE_URL,
      auth: { apiKey: envApiKeyAuth("OpenAI Decisions API key", ["SYSTEM1_OPENAI_API_KEY"]) },
      models: [{ ...structuredClone(metadata), provider: PROVIDER, baseUrl: BASE_URL }],
      classifiers: { "openai-decisions": { classify } },
    });
    const dispatch = provider.classify;
    if (!dispatch) return undefined;
    return {
      ...provider,
      // models.json and request-time auth can override model endpoints. Guard the final model
      // before dispatch, including nonnative API overrides that would bypass the adapter map.
      classify: async (model, context, options) => {
        if (!nativeTarget(model)) {
          return {
            api: "openai-decisions", provider: PROVIDER, model: MODEL,
            answers: {}, stopReason: "error", timestamp: Date.now(), errorMessage: INVALID_TARGET,
          };
        }
        return dispatch(model, context, { ...options, maxRetries: 0 });
      },
    };
  } catch {
    // Missing exports, module paths or classifier metadata are a capability failure, not a
    // reason to break suite loading or expose a host/import exception in the status UI.
    return undefined;
  }
}

/** Optional: Gemini Decisions uses this component's own adapter, not a Pi built-in. */
export async function createGeminiDecisionsProvider(): Promise<Provider | undefined> {
  try {
    const { createProvider, envApiKeyAuth } = await import("@earendil-works/pi-ai");
    if (typeof createProvider !== "function" || typeof envApiKeyAuth !== "function") return undefined;
    const provider = createProvider({
      id: GEMINI_PROVIDER,
      name: "Gemini Decisions (Google AI plan credits)",
      baseUrl: GEMINI_BASE_URL,
      auth: { apiKey: envApiKeyAuth("Gemini Decisions API key", ["SYSTEM1_GEMINI_API_KEY"]) },
      models: [structuredClone(geminiModel) as never],
      classifiers: { "gemini-decisions": { classify: classifyGemini as never } },
    });
    const dispatch = provider.classify;
    if (!dispatch) return undefined;
    return {
      ...provider,
      classify: async (model, context, options) => {
        if (!nativeGeminiTarget(model)) {
          return {
            api: "gemini-decisions", provider: GEMINI_PROVIDER, model: GEMINI_MODEL,
            answers: {}, stopReason: "error", timestamp: Date.now(), errorMessage: INVALID_GEMINI_TARGET,
          };
        }
        return dispatch(model, context, { ...options, maxRetries: 0 });
      },
    } as Provider;
  } catch {
    return undefined;
  }
}

/** Registers each native provider this host supports; true when at least one registered. */
export async function registerDecisionsProvider(registry: { registerProvider(provider: Provider): void }): Promise<boolean> {
  let registered = false;
  for (const provider of [await createDecisionsProvider(), await createGeminiDecisionsProvider()]) {
    if (!provider) continue;
    registry.registerProvider(provider);
    registered = true;
  }
  return registered;
}

type Availability = { availability: "configured" | "unavailable"; reason?: string };
type AvailabilityRegistry = {
  findOfType?(type: "classifier", provider: string, model: string): unknown;
  getModelOfType?(type: "classifier", provider: string, model: string): unknown;
  checkAuth?(provider: string): Promise<{ type?: string } | undefined>;
  getProviderAuthStatus?(provider: string): { configured: boolean };
  isConfigured?(provider: string): boolean | Promise<boolean>;
};

type NativeSpec = {
  provider: string;
  model: string;
  guard: (model: unknown) => boolean;
  invalid: string;
  setup: string;
  failure: string;
};

/** Local capability/auth inspection only: no inference, OAuth refresh or request-auth lookup. */
async function inspectNative(registry: unknown, spec: NativeSpec): Promise<Availability> {
  const reg = registry as AvailabilityRegistry | undefined;
  try {
    const lookup = reg?.findOfType ?? reg?.getModelOfType;
    if (typeof lookup !== "function") return { availability: "unavailable", reason: UNSUPPORTED };
    const model = lookup.call(reg, "classifier", spec.provider, spec.model);
    if (!model) return { availability: "unavailable", reason: spec.setup };
    if (!spec.guard(model)) return { availability: "unavailable", reason: spec.invalid };
    let configured: boolean;
    if (typeof reg?.checkAuth === "function") {
      configured = (await reg.checkAuth(spec.provider))?.type === "api_key";
    } else if (typeof reg?.getProviderAuthStatus === "function") {
      // ModelRegistry's synchronous configured-auth snapshot; unlike getProviderAuth it never
      // resolves credentials or refreshes OAuth. ModelRuntime exposes checkAuth directly.
      configured = reg.getProviderAuthStatus(spec.provider).configured === true;
    } else if (typeof reg?.isConfigured === "function") {
      configured = await reg.isConfigured(spec.provider);
    } else {
      return { availability: "unavailable", reason: "This Pi cannot inspect local Decisions credentials; update Pi" };
    }
    return configured ? { availability: "configured" } : { availability: "unavailable", reason: spec.setup };
  } catch {
    return { availability: "unavailable", reason: spec.failure };
  }
}

export const inspectDecisionsAvailability = (registry: unknown): Promise<Availability> =>
  inspectNative(registry, {
    provider: PROVIDER,
    model: MODEL,
    guard: nativeTarget,
    invalid: INVALID_TARGET,
    setup: SETUP,
    failure: "OpenAI Decisions local configuration could not be inspected",
  });

export const inspectGeminiDecisionsAvailability = (registry: unknown): Promise<Availability> =>
  inspectNative(registry, {
    provider: GEMINI_PROVIDER,
    model: GEMINI_MODEL,
    guard: nativeGeminiTarget,
    invalid: INVALID_GEMINI_TARGET,
    setup: GEMINI_SETUP,
    failure: "Gemini Decisions local configuration could not be inspected",
  });
