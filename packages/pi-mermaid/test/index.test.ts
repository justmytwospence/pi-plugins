import { afterAll, describe, expect, it } from "vitest";
import extension, { ENTRY } from "../src/index.ts";
import { disposeEngine } from "../src/render.ts";

afterAll(disposeEngine);

function fakePi() {
  const tools: any[] = [];
  const renderers = new Map<string, unknown>();
  const commands = new Map<string, unknown>();
  const entries: Array<{ type: string; data: unknown }> = [];
  const pi = {
    on() {},
    registerTool: (t: unknown) => tools.push(t),
    registerEntryRenderer: (type: string, r: unknown) => renderers.set(type, r),
    registerCommand: (name: string, c: unknown) => commands.set(name, c),
    appendEntry: (type: string, data: unknown) => entries.push({ type, data }),
  };
  extension(pi as never);
  return { tools, renderers, commands, entries };
}

const ctx = (hasUI: boolean) => ({ hasUI, ui: { theme: { appearance: "dark", colors: {} } } });

describe("pi-mermaid", () => {
  it("registers the tool, entry renderer and command", () => {
    const { tools, renderers, commands } = fakePi();
    expect(tools.map((t) => t.name)).toEqual(["show_mermaid"]);
    expect(tools[0].promptGuidelines.length).toBeGreaterThan(0);
    expect(renderers.has(ENTRY)).toBe(true);
    expect(commands.has("mermaid")).toBe(true);
  });

  it("returns text and a PNG and appends one entry", async () => {
    const { tools, entries } = fakePi();
    const result = await tools[0].execute("1", { source: "flowchart LR\nA-->B", title: "Tiny" }, undefined, undefined, ctx(true));
    expect(result.content[0].type).toBe("text");
    expect(result.content[1]).toMatchObject({ type: "image", mimeType: "image/png" });
    expect(entries).toEqual([{ type: ENTRY, data: { source: "flowchart LR\nA-->B", title: "Tiny" } }]);
  });

  it("appends no entry without a UI", async () => {
    const { tools, entries } = fakePi();
    await tools[0].execute("1", { source: "flowchart LR\nA-->B" }, undefined, undefined, ctx(false));
    expect(entries).toEqual([]);
  });

  it("rejects a parse error", async () => {
    const { tools } = fakePi();
    await expect(tools[0].execute("1", { source: "nonsense\n x" }, undefined, undefined, ctx(true))).rejects.toThrow(/Mermaid could not render/u);
  });
});
