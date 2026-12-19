import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  BUILTIN_ROUTES, type FamiliesFile, type ModelInfo, activeHybrid, exhaustedProviders, hybridBlocked, hybridTierModels, setHybridEnabled, parentRoute, compareGeneration, confirmFamily, derivePairs, describeTable, familyOf, familyTable,
  formatId, ignoreFamily, isIgnoredModel, loadFamilyTable, markSeen, modelFamiliesPath, parseId, readFamiliesFile, routeOf, tierModels, writeFamiliesFile,
} from "../src/model-families.ts";

const m = (provider: string, id: string, input = 0, output = 0): ModelInfo => ({ provider, id, cost: { input, output } });
const google = [
  m("google", "gemini-3.5-flash-lite", 0.1, 0.4), m("google", "gemini-3.8-flash", 0.75, 3.75),
  m("google", "gemini-4-argon", 2, 10), m("google", "gemini-4-carbon", 2, 10), m("google", "gemini-4-hydrogen", 1.5, 7.5), m("google", "gemini-4-neon", 3, 15),
  m("google", "gemini-flash-latest"), m("google", "gemini-4-argon-preview"),
  m("google", "antigravity-gemini-3.8-flash"), m("google", "antigravity-gemini-4-argon"),
  m("google", "antigravity-gemini-4-carbon"), m("google", "antigravity-gemini-4-hydrogen"), m("google", "antigravity-gemini-4-neon"),
  m("google", "antigravity-gemini-3.8-flash-lite"), m("google", "antigravity-claude-opus-5-5"), m("google", "antigravity-claude-sonnet-5-5"),
];
const anthropic = [
  m("anthropic", "claude-fable-5-2", 10, 50), m("anthropic", "claude-opus-5-5", 4, 20), m("anthropic", "claude-sonnet-5-5", 2, 10),
  m("anthropic", "claude-haiku-5-5", 0.1, 0.5), m("anthropic", "claude-sonnet-4-5-20250929", 3, 15), m("anthropic", "claude-opus-4-8", 4, 20),
];
const openai = ["gpt-5-mini", "gpt-5.6-cyber", "gpt-6-cyber-pro", "gpt-6-healthcare", "gpt-6-astra", "gpt-6-luna", "gpt-6-sol", "gpt-6.1-sol", "gpt-6.1-terra"].map((id) => m("openai", id, 1, 5));
const catalog = [...google, ...anthropic, ...openai];
const route = (id: string) => BUILTIN_ROUTES.find((r) => r.id === id)!;
let dir: string;
beforeEach(() => { dir = mkdtempSync(path.join(tmpdir(), "families-")); process.env.PI_CODING_AGENT_DIR = dir; });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); delete process.env.PI_CODING_AGENT_DIR; });

describe("ids and routes", () => {
  it("parses families and generations, and rejects other shapes and snapshots", () => {
    expect(parseId(route("google/gemini"), "gemini-4-argon")).toEqual({ family: "argon", generation: [4] });
    expect(parseId(route("google/gemini"), "gemini-3.5-flash-lite")).toEqual({ family: "flash-lite", generation: [3, 5] });
    expect(parseId(route("google/antigravity-gemini"), "antigravity-gemini-3.8-flash")).toEqual({ family: "flash", generation: [3, 8] });
    for (const id of ["gemini-4-argon-preview", "gemini-flash-latest", "gemini-4-pro-image-x"]) expect(parseId(route("google/gemini"), id), id).toBeUndefined();
    expect(parseId(route("google/antigravity-gemini"), "antigravity-gemini-3.8-flash-lite")).toBeUndefined();
    expect(parseId(route("anthropic"), "claude-sonnet-4-5-20250929")).toBeUndefined();
    expect(parseId(route("anthropic"), "claude-opus-5-5")).toEqual({ family: "opus", generation: [5, 5] });
    expect(compareGeneration([4], [3, 8])).toBeGreaterThan(0);
  });
  it("admits unnumbered Gemini ids as newer than any numbered generation", () => {
    expect(parseId(route("google/gemini"), "gemini-helium")).toEqual({ family: "helium", generation: [] });
    expect(parseId(route("google/antigravity-gemini"), "antigravity-gemini-helium")).toEqual({ family: "helium", generation: [] });
    // Only a family marked unnumbered: a bare "gemini-flash" is a moving alias, not a release.
    for (const id of ["gemini-helium-latest", "gemini-helium-preview", "gemini-helium-2", "gemini-flash", "gemini-pro"])
      expect(parseId(route("google/gemini"), id), id).toBeUndefined();
    expect(parseId(route("google/antigravity-gemini"), "antigravity-gemini-hydrogen")).toBeUndefined();
    expect(parseId(route("anthropic"), "claude-opus")).toBeUndefined();
    expect(compareGeneration([], [9, 9])).toBeGreaterThan(0);
    expect(compareGeneration([4], [])).toBeLessThan(0);
    expect(compareGeneration([], [])).toBe(0);
    expect(formatId(route("google/gemini"), "helium", [])).toBe("gemini-helium");
    expect(formatId(route("google/gemini"), "neon", [4])).toBe("gemini-4-neon");
    expect(formatId(route("anthropic"), "opus", [])).toBe("claude-opus");
  });
  it("sends each google id to its own route", () => {
    expect(routeOf(BUILTIN_ROUTES, "google", "antigravity-claude-opus-5-5")?.id).toBe("google/antigravity-claude");
    expect(routeOf(BUILTIN_ROUTES, "google", "antigravity-gemini-4-argon")?.id).toBe("google/antigravity-gemini");
    expect(routeOf(BUILTIN_ROUTES, "google", "gemini-4-argon")?.id).toBe("google/gemini");
    expect(routeOf(BUILTIN_ROUTES, "google", "other")).toBeUndefined();
    expect(routeOf(BUILTIN_ROUTES, "openai-codex", "gpt-6-sol")?.id).toBe("openai");
    expect(routeOf(BUILTIN_ROUTES, "__proto__", "x")).toBeUndefined();
  });
  it("gives a parent outside the id shapes its provider's only route, never a guessed Google route", () => {
    expect(parentRoute(BUILTIN_ROUTES, "openai", "o3")?.id).toBe("openai");
    expect(parentRoute(BUILTIN_ROUTES, "anthropic", "claude")?.id).toBe("anthropic");
    expect(parentRoute(BUILTIN_ROUTES, "google", "other")).toBeUndefined();
    expect(parentRoute(BUILTIN_ROUTES, "lmstudio", "qwen")).toBeUndefined();
  });
});

describe("discovery", () => {
  it("finds nothing on the shipped catalog", () => {
    expect(familyTable(catalog).discoveries).toEqual([]);
  });
  it("prices Antigravity families through their API twin and places them like the nearest cheaper family", () => {
    expect(familyTable(catalog).routes.find((r) => r.id === "google/antigravity-gemini")!.families.find((f) => f.id === "hydrogen")!.price).toBe(9);
    const ag = route("google/antigravity-gemini");
    const unaware = { ...ag, pairs: undefined, families: ag.families.filter((f) => !["hydrogen", "carbon"].includes(f.id)) };
    const table = familyTable(catalog, { version: 1 }, undefined, [unaware, route("google/gemini")]);
    expect(table.discoveries.map((d) => [d.family, d.tiers, d.basis])).toEqual([
      ["carbon", ["fast", "balanced"], "priced like Flash"],
      ["hydrogen", ["fast", "balanced"], "priced like Flash"],
    ]);
    const placed = table.routes[0]!.families.map((f) => `${f.id}:${f.source}`);
    expect(placed).toEqual(["neon:builtin", "pro:builtin", "helium:builtin", "carbon:provisional", "hydrogen:provisional", "flash:builtin"]);
  });
  it("skips families below the route's newest generation and ignored families", () => {
    const withIgnored = familyTable([
      ...catalog,
      m("openai", "gpt-6.1-newname", 3, 9),
      m("openai", "gpt-6.1-cyber", 3, 9),
      m("openai", "gpt-6.1-healthcare", 3, 9),
      m("openai", "gpt-5.6-legacy", 1, 5),
    ]);
    expect(withIgnored.discoveries.map((d) => d.family)).toEqual(["newname"]);
    expect(isIgnoredModel(withIgnored, "openai", "gpt-6.1-cyber")).toBe(true);
    expect(isIgnoredModel(withIgnored, "openai-codex", "gpt-6-cyber-pro")).toBe(true);
    expect(isIgnoredModel(withIgnored, "openai-codex", "gpt-6-healthcare")).toBe(true);
    expect(isIgnoredModel(withIgnored, "google", "antigravity-gemini-4-argon")).toBe(true);
    expect(isIgnoredModel(withIgnored, "google", "gemini-4-argon")).toBe(true);
    expect(isIgnoredModel(withIgnored, "openai", "gpt-6.1-sol")).toBe(false);
    expect(isIgnoredModel(withIgnored, "google", "antigravity-gemini-4-neon")).toBe(false);
    const ignored = familyTable([...catalog, m("openai", "gpt-6.1-newname", 3, 9)], { version: 1, routes: { openai: { ignore: ["newname"] } } });
    expect(ignored.discoveries).toEqual([]);
    expect(isIgnoredModel(ignored, "openai", "gpt-6.1-newname")).toBe(true);
  });
  it("never puts a discovery in premium, even above every ranked price", () => {
    const table = familyTable([...catalog, m("openai", "gpt-6.2-giga", 50, 200)]);
    expect(table.discoveries[0]).toMatchObject({ family: "giga", tiers: ["strong"], basis: "priced like Astra" });
  });
  it("leaves a family without a price unrouted", () => {
    const table = familyTable([...catalog, m("openai", "gpt-6.2-free", 0, 0)]);
    expect(table.discoveries[0]).toMatchObject({ family: "free", tiers: [], basis: "no price" });
  });
  it("applies the user file: add before a family, built-ins win, ignore, invalid file", () => {
    const file = { version: 1 as const, routes: { openai: { add: [{ id: "nova", tiers: ["balanced" as const], before: "terra" }, { id: "sol", tiers: ["fast" as const] }] } } };
    const table = familyTable(catalog, file);
    const ids = table.routes.find((r) => r.id === "openai")!.families.map((f) => f.id);
    expect(ids).toEqual(["astra", "sol", "nova", "terra", "luna"]);
    expect(table.routes.find((r) => r.id === "openai")!.families.find((f) => f.id === "sol")!.source).toBe("builtin");
    writeFileSync(modelFamiliesPath(), "{nope");
    const broken = loadFamilyTable(catalog);
    expect(broken.error).toBeTruthy();
    expect(broken.routes.find((r) => r.id === "openai")!.families).toHaveLength(4);
    writeFileSync(modelFamiliesPath(), JSON.stringify({ version: 1, routes: { openai: { add: [{ id: "x", tiers: ["huge"] }] } } }));
    expect(readFamiliesFile().error).toContain("routes.openai.add");
    expect(describeTable(broken)).toContain("using built-in families");
  });
});

describe("tiers and pairs", () => {
  const table = familyTable(catalog);
  it("orders tier models by family preference then generation", () => {
    expect(tierModels(table, "google/antigravity-gemini-4-neon", google, "balanced")).toEqual([
      "google/antigravity-gemini-4-hydrogen", "google/antigravity-gemini-3.8-flash",
    ]);
    expect(tierModels(table, "google/antigravity-gemini-4-neon", google, "strong")).toEqual([
      "google/antigravity-gemini-4-neon",
    ]);
    expect(tierModels(table, "google/antigravity-gemini-4-neon", google, "premium")).toEqual(["google/antigravity-gemini-4-carbon"]);
    expect(tierModels(table, "google/gemini-4-neon", google, "fast")).toEqual(["google/gemini-3.5-flash-lite"]);
    expect(tierModels(table, "google/antigravity-claude-opus-5-5", google, "fast")).toEqual(["google/antigravity-claude-sonnet-5-5"]);
    expect(tierModels(table, "anthropic/claude-opus-5-5", anthropic, "balanced")).toEqual(["anthropic/claude-sonnet-5-5"]);
    expect(tierModels(table, "lmstudio/qwen", anthropic, "fast")).toEqual([]);
  });
  it("prefers Helium over Hydrogen where it exists, and keeps Hydrogen where it does not", () => {
    const withHelium = [...google, m("google", "gemini-helium", 1.5, 7.5), m("google", "antigravity-gemini-helium")];
    const helium = familyTable(withHelium);
    expect(tierModels(helium, "google/gemini-4-neon", withHelium, "balanced")).toEqual([
      "google/gemini-helium", "google/gemini-4-hydrogen", "google/gemini-3.8-flash",
    ]);
    expect(tierModels(helium, "google/antigravity-gemini-4-neon", withHelium, "fast")[0]).toBe("google/antigravity-gemini-helium");
    expect(helium.routes.find((r) => r.id === "google/antigravity-gemini")!.families.find((f) => f.id === "helium")!.price).toBe(9);
    expect(helium.discoveries).toEqual([]);
    // Ultra lists Helium; Antigravity does not yet, so it keeps Hydrogen.
    const ultraOnly = [...google, m("google-ai-ultra", "gemini-helium", 1.5, 7.5)];
    expect(tierModels(familyTable(ultraOnly), "google/antigravity-gemini-4-neon", ultraOnly, "balanced")[0]).toBe("google/antigravity-gemini-4-hydrogen");
    expect(tierModels(familyTable(ultraOnly), "google-ai-ultra/gemini-4-neon", ultraOnly, "balanced")).toEqual(["google-ai-ultra/gemini-helium"]);
  });
  it("discovers numbered families only, never an unnumbered alias", () => {
    const odd = [...google, m("google", "gemini-xenon", 1.5, 7.5)];
    expect(familyTable(odd).discoveries).toEqual([]);
    expect(familyTable([...google, m("google", "gemini-4-xenon", 1.5, 7.5), m("google", "gemini-helium", 1.5, 7.5)]).discoveries.map((d) => d.family)).toEqual(["xenon"]);
  });
  it("orders numeric generations newest first regardless of parent, without crossing providers", () => {
    const siblings = [...openai, m("openai", "gpt-6.2-sol"), m("openai", "gpt-6.9-sol"), m("openai", "gpt-6.10-sol"), m("openai-codex", "gpt-7-sol")];
    const expected = ["openai/gpt-6.10-sol", "openai/gpt-6.9-sol", "openai/gpt-6.2-sol", "openai/gpt-6.1-sol", "openai/gpt-6-sol"];
    for (const parent of ["openai/gpt-6-sol", "openai/gpt-6.1-sol"]) {
      expect(tierModels(table, parent, siblings, "strong")).toEqual(expected);
    }
    expect(tierModels(table, "openai-codex/gpt-6-sol", siblings, "strong")).toEqual(["openai-codex/gpt-7-sol"]);
  });
  it("derives today's plan pairs", () => {
    expect(derivePairs(table).map((p) => [`${p.provider}/${p.id}`, p.name, p.routes])).toEqual([
      ["anthropic/fableplan", "Fable plan, Opus build", ["anthropic"]],
      ["anthropic/fableplan-sonnet", "Fable plan, Sonnet build", ["anthropic"]],
      ["anthropic/opusplan", "Opus plan, Sonnet build", ["anthropic"]],
      ["openai-codex/astraplan", "Astra plan, Sol build", ["openai"]],
      ["openai-codex/astraplan-terra", "Astra plan, Terra build", ["openai"]],
      ["openai-codex/solplan", "Sol plan, Terra build", ["openai"]],
      ["openai/astraplan", "Astra plan, Sol build", ["openai"]],
      ["openai/astraplan-terra", "Astra plan, Terra build", ["openai"]],
      ["openai/solplan", "Sol plan, Terra build", ["openai"]],
      ["google/carbonplan", "Carbon plan, Neon build", ["google/antigravity-gemini", "google/gemini"]],
      ["google/carbonplan-helium", "Carbon plan, Helium build", ["google/antigravity-gemini", "google/gemini"]],
      ["google/neonplan", "Neon plan, Helium build", ["google/antigravity-gemini", "google/gemini"]],
      ["google-ai-ultra/carbonplan", "Carbon plan, Neon build", ["google/gemini"]],
      ["google-ai-ultra/carbonplan-helium", "Carbon plan, Helium build", ["google/gemini"]],
      ["google-ai-ultra/neonplan", "Neon plan, Helium build", ["google/gemini"]],
    ]);
  });
  it("excludes provisional families and honors user pair overrides", () => {
    const withNew = familyTable([...catalog, m("openai", "gpt-6.2-giga", 50, 200)]);
    expect(derivePairs(withNew).map((p) => p.planner)).not.toContain("giga");
    const custom = familyTable(catalog, { version: 1, routes: { anthropic: { pairs: [{ planner: "opus", worker: "haiku" }] } } });
    expect(derivePairs(custom).find((p) => p.id === "opusplan")!.name).toBe("Opus plan, Haiku build");
  });
  it("finds the family of an id", () => {
    expect(familyOf(table, "google", "antigravity-gemini-4-hydrogen")).toMatchObject({ family: { id: "hydrogen" }, generation: [4] });
    expect(familyOf(table, "google", "gemini-flash-latest")).toBeUndefined();
  });
});

describe("file edits", () => {
  it("are pure and idempotent", () => {
    const base = { version: 1 as const };
    const once = confirmFamily(base, "openai", { id: "nova", tiers: ["balanced"] });
    expect(base).toEqual({ version: 1 });
    expect(confirmFamily(once, "openai", { id: "nova", tiers: ["balanced"] })).toEqual(once);
    const ignored = ignoreFamily(once, "openai", "nova");
    expect(ignored.routes!.openai).toEqual({ ignore: ["nova"] });
    expect(ignoreFamily(ignored, "openai", "nova")).toEqual(ignored);
    expect(confirmFamily(ignored, "openai", { id: "nova", tiers: ["fast"] }).routes!.openai!.ignore).toBeUndefined();
    const seen = markSeen(base, [{ route: "openai", family: "b" }, { route: "openai", family: "a" }]);
    expect(seen.seen).toEqual({ openai: ["a", "b"] });
    expect(markSeen(seen, [{ route: "openai", family: "a" }])).toEqual(seen);
  });
  it("round-trips through the user file", () => {
    const file = confirmFamily({ version: 1 }, "openai", { id: "nova", tiers: ["balanced"], before: "terra" });
    writeFamiliesFile(file);
    expect(JSON.parse(readFileSync(modelFamiliesPath(), "utf8"))).toEqual(file);
    expect(readFamiliesFile()).toEqual({ file });
  });
});

const hybridFile: FamiliesFile = {
  version: 1,
  hybrids: [{
    id: "astra-opus",
    name: "Astra-Opus",
    members: [
      { route: "openai", family: "astra", tiers: ["premium"] },
      { route: "anthropic", family: "opus", tiers: ["strong"] },
      { route: "anthropic", family: "sonnet", tiers: ["balanced", "fast"] },
    ],
  }],
};
const mixedCatalog = [
  ...catalog, m("openai", "gpt-6.3-astra", 8, 40), m("openai-codex", "gpt-6.2-astra", 8, 40), m("openai", "gpt-6.2-astra", 8, 40),
];
const hybridTable = () => familyTable(mixedCatalog, hybridFile);
const write = (body: unknown) => writeFileSync(modelFamiliesPath(), JSON.stringify(body));

describe("hybrid families", () => {
  it("validates the hybrids list", () => {
    write(hybridFile);
    expect(readFamiliesFile().error).toBeUndefined();
    const bad = (hybrids: unknown, message: string) => {
      write({ version: 1, hybrids });
      expect(readFamiliesFile().error).toBe(message);
    };
    const member = { route: "openai", family: "astra", tiers: ["premium"] };
    bad("x", "hybrids must be a list");
    bad([{ id: "a", members: [member] }, { id: "a", members: [member] }], "hybrids[1] needs a unique id");
    bad([{ id: "a", members: [] }], "hybrids[0].members need route, family and tiers from fast, balanced, strong, premium");
    bad([{ id: "a", members: [{ ...member, tiers: ["huge"] }] }], "hybrids[0].members need route, family and tiers from fast, balanced, strong, premium");
    bad([{ id: "a", enabled: "yes", members: [member] }], "hybrids[0].enabled must be true or false");
  });
  it("resolves a default name and enabled", () => {
    const table = familyTable(catalog, { version: 1, hybrids: [{ id: "astra-opus", members: hybridFile.hybrids![0]!.members }] });
    expect(table.hybrids[0]).toMatchObject({ id: "astra-opus", name: "Astra-Opus", enabled: true });
    expect(familyTable(catalog).hybrids).toEqual([]);
  });
  it("applies to its members only, while enabled and every provider has quota", () => {
    const table = hybridTable();
    for (const [provider, id] of [["openai", "gpt-6.3-astra"], ["openai-codex", "gpt-6.2-astra"], ["anthropic", "claude-opus-5-5"], ["anthropic", "claude-sonnet-5-5"]] as const)
      expect(activeHybrid(table, provider, id)?.hybrid.id, id).toBe("astra-opus");
    for (const [provider, id] of [["anthropic", "claude-fable-5-2"], ["openai", "gpt-6.1-sol"], ["google", "antigravity-claude-opus-5-5"]] as const)
      expect(activeHybrid(table, provider, id), id).toBeUndefined();
    expect(activeHybrid(familyTable(mixedCatalog, setHybridEnabled(hybridFile, "astra-opus", false)), "openai", "gpt-6.3-astra")).toBeUndefined();
    for (const provider of ["anthropic", "openai"]) {
      expect(activeHybrid(table, "openai", "gpt-6.3-astra", new Set([provider]))).toBeUndefined();
      expect(hybridBlocked(table, table.hybrids[0]!, new Set([provider]))).toBe(true);
    }
    expect(hybridBlocked(table, table.hybrids[0]!, new Set(["google"]))).toBe(false);
    // The waterfall's own hybrid rung, exhausted at its tighter threshold, blocks it too.
    expect(hybridBlocked(table, table.hybrids[0]!, new Set(["hybrid:astra-opus"]))).toBe(true);
    expect(activeHybrid(table, "openai", "gpt-6.3-astra", new Set(["hybrid:astra-opus"]))).toBeUndefined();
  });
  it("reads exhausted rungs and their members", () => {
    expect([...exhaustedProviders([
      { provider: "openai", state: "available" },
      { provider: "hybrid:x", state: "exhausted", members: [{ provider: "anthropic", state: "exhausted" }, { provider: "openai", state: "available" }] },
      { provider: "google", state: "unknown" },
    ])].sort()).toEqual(["anthropic", "hybrid:x"]);
    expect(exhaustedProviders(undefined).size).toBe(0);
  });
  it("offers each tier's best model", () => {
    const table = hybridTable();
    const hybrid = table.hybrids[0]!;
    const available = mixedCatalog;
    expect(hybridTierModels(table, hybrid, available, "strong")).toEqual(["anthropic/claude-opus-5-5", "anthropic/claude-opus-4-8"]);
    expect(hybridTierModels(table, hybrid, available, "fast")[0]).toBe("anthropic/claude-sonnet-5-5");
    expect(hybridTierModels(table, hybrid, available, "balanced")[0]).toBe("anthropic/claude-sonnet-5-5");
    expect(hybridTierModels(table, hybrid, available, "premium")[0]).toBe("openai/gpt-6.3-astra");
    expect(hybridTierModels(table, hybrid, available, "premium", "openai-codex")[0]).toBe("openai-codex/gpt-6.2-astra");
  });
  it("puts the hybrid first in a parent's tiers and falls back to the route when a provider is exhausted", () => {
    const table = hybridTable();
    const parent = "openai/gpt-6.3-astra";
    expect(tierModels(table, parent, mixedCatalog, "strong")[0]).toBe("anthropic/claude-opus-5-5");
    expect(tierModels(table, parent, mixedCatalog, "strong").some((model) => model.startsWith("openai/gpt-6.1-sol"))).toBe(true);
    const exhausted = new Set(["anthropic"]);
    expect(tierModels(table, parent, mixedCatalog, "strong", exhausted)).toEqual(["openai/gpt-6.1-sol", "openai/gpt-6-sol"]);
    expect(tierModels(table, parent, mixedCatalog, "fast", exhausted)).toEqual(["openai/gpt-6-luna"]);
  });
  it("toggles one hybrid and describes the table", () => {
    expect(setHybridEnabled(hybridFile, "astra-opus", false).hybrids![0]!.enabled).toBe(false);
    expect(setHybridEnabled(hybridFile, "nope", false)).toBe(hybridFile);
    const text = describeTable(hybridTable());
    expect(text).toContain("hybrid Astra-Opus (on)");
    expect(text).toContain("  Astra on openai  premium");
    expect(text).toContain("  Sonnet on anthropic  balanced, fast");
  });
});
