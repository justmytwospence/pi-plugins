import { getPngDimensions } from "@earendil-works/pi-tui";
import { afterAll, describe, expect, it } from "vitest";
import type { DiagramPalette } from "../src/palette.ts";
import { disposeEngine, MAX_RASTER_PIXELS, renderDiagram } from "../src/render.ts";
import { DiagramView, type Viewport } from "../src/view.ts";

const palette: DiagramPalette = { appearance: "dark", canvas: "#0d1117", ink: "#e6edf3", accent: "#4493f8", surface: "#151b23" };
const vp: Viewport = { cols: 40, rows: 10, cellW: 10, cellH: 20 };
const source = 'flowchart LR\n A[Start] --> B[Docs]\n click B "https://example.com" "Open the docs"';

afterAll(disposeEngine);

async function make() {
  const diagram = await renderDiagram(source, palette);
  const view = new DiagramView(diagram, palette.canvas, palette.accent);
  view.setViewport(vp);
  return { diagram, view };
}

describe("DiagramView", () => {
  it("makes frames of exactly the viewport", async () => {
    const { view } = await make();
    const png = await view.frame(vp);
    expect(getPngDimensions(png)).toMatchObject({ widthPx: 400, heightPx: 200 });
  });

  it("zooms in and out around the pointer", async () => {
    const { view } = await make();
    const before = view.state;
    view.zoomAt(10, 5, 1);
    expect(view.state.level).toBe(1);
    expect(view.state.scale).toBeGreaterThan(before.scale);
    view.zoomAt(10, 5, -1);
    expect(view.state.level).toBe(0);
    expect(view.state.cx).toBeCloseTo(before.cx, 5);
    expect(view.state.cy).toBeCloseTo(before.cy, 5);
  });

  it("pans and resets", async () => {
    const { view } = await make();
    const before = view.state;
    view.zoomAt(20, 5, 1);
    view.panCells(3, 1);
    expect(view.state.cx).not.toBeCloseTo(before.cx, 3);
    view.reset();
    expect(view.state).toEqual(before);
  });

  it("hovers a link and draws it differently", async () => {
    const { diagram, view } = await make();
    const plain = await view.frame(vp);
    const link = diagram.links[0]!;
    // The cell at the link's centre.
    const s = view.state.scale;
    const cellX = ((link.box.x + link.box.w / 2 - view.state.cx) * s + (vp.cols * vp.cellW) / 2) / vp.cellW;
    const cellY = ((link.box.y + link.box.h / 2 - view.state.cy) * s + (vp.rows * vp.cellH) / 2) / vp.cellH;
    expect(view.hover(cellX, cellY)).toBe(link);
    const hovered = await view.frame(vp);
    expect(hovered).not.toBe(plain);
    expect(view.hover(0, 0)).toBeUndefined();
  });

  it("never zooms past the pixel cap", async () => {
    const { diagram, view } = await make();
    for (let i = 0; i < 30; i += 1) view.zoomAt(20, 5, 1);
    const s = view.state.scale;
    expect(diagram.width * s * diagram.height * s).toBeLessThanOrEqual(MAX_RASTER_PIXELS);
    expect(s).toBeLessThanOrEqual(4);
  });
});
