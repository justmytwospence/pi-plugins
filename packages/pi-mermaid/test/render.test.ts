import { getPngDimensions } from "@earendil-works/pi-tui";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { DiagramPalette } from "../src/palette.ts";
import { disposeEngine, encodePng, MAX_PREVIEW_SIDE, previewPng, renderDiagram } from "../src/render.ts";

const palette: DiagramPalette = { appearance: "dark", canvas: "#0d1117", ink: "#e6edf3", accent: "#4493f8", surface: "#151b23" };

afterAll(disposeEngine);

describe("renderDiagram", () => {
  it("renders a flowchart", async () => {
    const d = await renderDiagram("flowchart LR\nA[Start] --> B{Ok?}", palette);
    expect(d.diagramType).toBe("flowchart-v2");
    expect(d.width).toBeGreaterThan(0);
    expect(d.height).toBeGreaterThan(0);
    expect(d.svg).toContain(`width="${d.width}"`);
  });

  it("renders a pie chart and a gantt chart", async () => {
    await renderDiagram('pie title Pets\n "Dogs": 3\n "Cats": 2', palette);
    await renderDiagram("gantt\n dateFormat YYYY-MM-DD\n section A\n t1 :a1, 2024-01-01, 3d", palette);
  });

  it("unwraps a fence", async () => {
    const d = await renderDiagram("```mermaid\nflowchart LR\nA --> B\n```", palette);
    expect(d.diagramType).toBe("flowchart-v2");
  });

  it("rejects empty source", async () => {
    await expect(renderDiagram("  \n ", palette)).rejects.toThrow("source is empty");
  });

  it("reports parse errors", async () => {
    await expect(renderDiagram("flowchart LR\n A --> \n -->> ]]", palette)).rejects.toThrow(
      /^Mermaid could not render this diagram: Diagram parse error/u,
    );
  });

  it("finds click links with their boxes", async () => {
    const d = await renderDiagram('flowchart LR\n A[Start] --> B[Docs]\n click B "https://example.com" "Open the docs"', palette);
    expect(d.links).toHaveLength(1);
    expect(d.links[0]).toMatchObject({ href: "https://example.com/", tooltip: "Open the docs", label: "B" });
    expect(d.links[0]!.box.w).toBe(152);
    expect(d.links[0]!.box.h).toBe(45);
  });

  it("makes a PNG within the size cap", async () => {
    const lines = ["flowchart LR"];
    for (let i = 0; i < 40; i += 1) lines.push(` n${i}[Node ${i}] --> n${i + 1}[Node ${i + 1}]`);
    const d = await renderDiagram(lines.join("\n"), palette);
    const p = await previewPng(d, palette.canvas);
    expect([...p.png.subarray(0, 4)]).toEqual([0x89, 0x50, 0x4e, 0x47]);
    expect(Math.max(p.width, p.height)).toBeLessThanOrEqual(MAX_PREVIEW_SIDE);
  });
});

describe("encodePng", () => {
  it("round-trips its size", () => {
    const png = encodePng(new Uint8Array(2 * 3 * 4).fill(255), 2, 3);
    expect(getPngDimensions(png.toString("base64"))).toMatchObject({ widthPx: 2, heightPx: 3 });
  });
});

describe("resvg setup", () => {
  it("survives a reload that loads this module again", async () => {
    const palette2: DiagramPalette = { appearance: "dark", canvas: "#0d1117", ink: "#e6edf3", accent: "#4493f8", surface: "#151b23" };
    const d = await renderDiagram("flowchart LR\nA-->B", palette2);
    await previewPng(d, palette2.canvas);
    vi.resetModules();
    const fresh = await import("../src/render.ts");
    const p = await fresh.previewPng(d, palette2.canvas);
    expect(p.width).toBeGreaterThan(0);
  });
});
