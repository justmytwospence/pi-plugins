import { describe, expect, it } from "vitest";
import adapter from "../src/switchyard/adapter.ts";

describe("next-prompt Switchyard tool views", () => {
  it("an offer is one row with its text and how it landed", () => {
    expect(adapter.toolView({ toolCallId: "1", name: "offer_prompt", args: { text: "/reload" } })).toEqual({
      kind: "other", verb: "Offered prompt", activeVerb: "Offering prompt", target: "/reload", meta: [],
    });
    expect(adapter.toolView({ toolCallId: "1", name: "offer_prompt", args: { text: "/reload" }, result: {}, details: { status: "queued" } })).toMatchObject({
      meta: ["queued behind a draft"],
    });
    expect(adapter.toolView({ toolCallId: "1", name: "offer_terminal", args: { command: "npm test" }, result: {}, isError: true, details: { status: "blocked", reason: "no terminal" } })).toMatchObject({
      verb: "Offered command", target: "npm test", meta: ["blocked", "no terminal"],
    });
  });

  it("a multi-line offer opens to the whole text", () => {
    expect(adapter.toolView({ toolCallId: "1", name: "offer_terminal", args: { command: "make \\\n  all" } })).toMatchObject({
      target: "make \\…", detail: { t: "code", text: "make \\\n  all", lang: "bash" },
    });
    expect(adapter.toolView({ toolCallId: "1", name: "read", args: {} })).toBeUndefined();
  });

  it("publishes and clears composer.suggestion from next-prompt:offer entries", () => {
    const store = new Map<string, unknown>();
    const contributions = new Map<string, unknown>();
    const ctx = {
      features: ["composer.suggestions.v1"] as const,
      state: {
        get: <T>(k: string) => store.get(k) as T | undefined,
        set: (k: string, v: unknown) => { store.set(k, v); },
        delete: (k: string) => { store.delete(k); },
        keys: () => [...store.keys()],
      },
      setContribution: (id: string, c: unknown) => { contributions.set(id, c); },
    };
    adapter.onEntry({ type: "custom", customType: "next-prompt:offer", data: { version: 1, text: "ship it to prod", kind: "prompt" } }, ctx);
    expect(contributions.get("suggestion")).toEqual({
      placement: "composer.suggestion",
      title: "Next prompt",
      suggestion: { text: "ship it to prod", kind: "prompt" },
      node: { t: "text", text: "ship it to prod" },
      mobileFallback: "ship it to prod",
    });
    contributions.clear();
    adapter.onRestore(ctx);
    expect(contributions.get("suggestion")).toMatchObject({ placement: "composer.suggestion", suggestion: { text: "ship it to prod" } });
    adapter.onEntry({ type: "custom", customType: "next-prompt:offer", data: { version: 1, text: null } }, ctx);
    expect(contributions.get("suggestion")).toBeNull();
  });

  it("no-ops on hosts without composer.suggestions.v1", () => {
    const store = new Map<string, unknown>();
    const contributions = new Map<string, unknown>();
    const ctx = {
      features: ["tool.views.v1"] as const,
      state: {
        get: <T>(k: string) => store.get(k) as T | undefined,
        set: (k: string, v: unknown) => { store.set(k, v); },
        delete: (k: string) => { store.delete(k); },
        keys: () => [...store.keys()],
      },
      setContribution: (id: string, c: unknown) => { contributions.set(id, c); },
    };
    adapter.onEntry({ type: "custom", customType: "next-prompt:offer", data: { version: 1, text: "ship it", kind: "prompt" } }, ctx);
    expect(contributions.size).toBe(0);
  });
});
