// A Mermaid diagram in the chat transcript. On Kitty-graphics terminals it is live, as pi-marimo's
// charts are: frames are placed by the painter (no flicker), the mouse over it zooms (wheel), pans
// (drag), resets (double-click) and follows the diagram's click links. Elsewhere it is one picture.
import { execFile } from "node:child_process";
import type { Theme } from "@earendil-works/pi-coding-agent";
import {
  type Component,
  Image,
  type TuiMouseEvent,
  type TuiMouseEventResult,
  getCapabilities,
  getCellDimensions,
  matchesKey,
  truncateToWidth,
} from "@earendil-works/pi-tui";
import { Painter } from "./painter.ts";
import { type DiagramPalette, diagramPalette } from "./palette.ts";
import { type Diagram, type DiagramLink, previewPng, renderDiagram } from "./render.ts";
import { DiagramView, type Viewport } from "./view.ts";

export interface DiagramEntry {
  source: string;
  title?: string;
}

/** The chart text's columns from the component's left edge. */
const LEFT = 2;
/** At least this many rows; otherwise as tall as the screen allows, leaving room for the editor and footer. */
const MIN_ROWS = 24;
const RESERVED_ROWS = 10;
const KEY_PAN = 4;

/** Every diagram in the transcript, newest last: for `/mermaid inspect`, and to free their images. */
const diagrams: DiagramComponent[] = [];

export function latestDiagram(): DiagramComponent | undefined {
  return diagrams.at(-1);
}

export function disposeDiagrams(): void {
  for (const d of diagrams.splice(0)) d.dispose();
}

/** The image's size in cells: as wide as allowed, as high as its aspect says, within `maxRows`. */
export function liveGeometry(maxCols: number, maxRows: number, aspect: number): Viewport {
  const cell = getCellDimensions();
  let cols = Math.max(10, maxCols);
  let rows = Math.max(2, Math.round((cols * cell.widthPx * aspect) / cell.heightPx));
  if (rows > maxRows) {
    rows = Math.max(2, maxRows);
    cols = Math.max(10, Math.min(cols, Math.floor((rows * cell.heightPx) / (cell.widthPx * aspect))));
  }
  return { cols, rows, cellW: cell.widthPx, cellH: cell.heightPx };
}

function openLink(href: string): void {
  const command = process.platform === "darwin" ? "open" : "xdg-open";
  try {
    execFile(command, [href], () => undefined).unref();
  } catch {
    // no opener
  }
}

type Phase =
  | { kind: "drawing" }
  | { kind: "failed"; message: string }
  | { kind: "ready"; diagram: Diagram; view: DiagramView; palette: DiagramPalette };

const samePalette = (a: DiagramPalette, b: DiagramPalette): boolean =>
  a.appearance === b.appearance && a.canvas === b.canvas && a.ink === b.ink && a.accent === b.accent && a.surface === b.surface;

export class DiagramComponent implements Component {
  private phase: Phase | undefined;
  private generation = 0;
  private slot: number | undefined;
  private geometry: Viewport | undefined;
  private still: { png: string; image: Image } | undefined;
  private stillStarted = false;
  private busy = false;
  private dirty = false;
  private drag: { x: number; y: number } | undefined;
  private linkIndex = -1;
  private boundView: DiagramView | undefined;
  inspecting = false;

  constructor(
    readonly entry: DiagramEntry,
    private theme: Theme,
    private readonly requestRender: () => void,
    private readonly tui: () => unknown,
  ) {
    diagrams.push(this);
    if (diagrams.length > 8) diagrams.shift()?.dispose();
  }

  /** The tallest the diagram may be: most of the terminal's height. */
  private maxRows(): number {
    const rows = (this.tui() as { terminal?: { rows?: number } } | undefined)?.terminal?.rows ?? process.stdout.rows ?? 0;
    return Math.max(MIN_ROWS, rows - RESERVED_ROWS);
  }

  private start(): void {
    const generation = ++this.generation;
    const palette = diagramPalette(this.theme);
    this.phase = { kind: "drawing" };
    this.still = undefined;
    this.stillStarted = false;
    renderDiagram(this.entry.source, palette)
      .then((diagram) => {
        if (generation !== this.generation) return;
        this.phase = { kind: "ready", diagram, view: new DiagramView(diagram, palette.canvas, palette.accent), palette };
        this.requestRender();
      })
      .catch((error: unknown) => {
        if (generation !== this.generation) return;
        this.phase = { kind: "failed", message: error instanceof Error ? error.message : String(error) };
        this.requestRender();
      });
  }

  private caption(width: number): string {
    const th = this.theme;
    const ready = this.phase?.kind === "ready" ? this.phase.diagram.diagramType : undefined;
    const name = this.entry.title ?? ready ?? "diagram";
    return truncateToWidth(`${th.fg("accent", "▍")} ${th.fg("dim", `mermaid · ${name}`)}`, width);
  }

  render(width: number): string[] {
    if (!this.phase) this.start();
    const th = this.theme;
    const pad = " ".repeat(LEFT);
    const lines = [this.caption(width)];
    const phase = this.phase!;
    if (phase.kind === "drawing") return [...lines, th.fg("dim", `${pad}[diagram: drawing…]`)];
    if (phase.kind === "failed") return [...lines, truncateToWidth(th.fg("dim", `${pad}[diagram: ${phase.message.split("\n")[0]}]`), width)];
    const images = getCapabilities().images;
    if (!images) return [...lines, th.fg("dim", `${pad}[diagram: this terminal does not show images]`)];
    const painter = images === "kitty" ? Painter.for(this.tui()) : undefined;
    if (painter) {
      const geometry = liveGeometry(width - LEFT - 1, this.maxRows(), phase.diagram.height / phase.diagram.width);
      const changed =
        !this.geometry || this.geometry.cols !== geometry.cols || this.geometry.rows !== geometry.rows || this.geometry.cellW !== geometry.cellW || this.geometry.cellH !== geometry.cellH;
      if (this.slot === undefined || changed) {
        if (this.slot !== undefined) painter.remove(this.slot);
        this.geometry = geometry;
        this.slot = painter.add({ cols: geometry.cols, rows: geometry.rows });
      }
      if (this.boundView !== phase.view || changed) {
        this.boundView = phase.view;
        phase.view.setViewport(geometry);
        if (changed) phase.view.reset();
        this.schedule();
      }
      lines.push(...painter.lines(this.slot, geometry.rows).map((l, i) => (i === 0 ? `${pad}${l}` : "")));
      const hovered = phase.view.hovered;
      const hint = hovered
        ? `${pad}↗ ${hovered.href}${hovered.tooltip ? ` · ${hovered.tooltip}` : ""}`
        : `${pad}wheel zoom · drag pan · double-click reset · /mermaid inspect`;
      lines.push(truncateToWidth(th.fg("dim", hint), width));
      return lines;
    }
    // Static picture.
    if (!this.stillStarted) {
      this.stillStarted = true;
      const generation = this.generation;
      previewPng(phase.diagram, phase.palette.canvas)
        .then((p) => {
          if (generation !== this.generation) return;
          const png = p.png.toString("base64");
          this.still = { png, image: new Image(png, "image/png", { fallbackColor: (t) => th.fg("dim", t) }, { maxWidthCells: Math.max(10, width - LEFT - 1), maxHeightCells: this.maxRows() }) };
          this.requestRender();
        })
        .catch((error: unknown) => {
          if (generation !== this.generation) return;
          this.phase = { kind: "failed", message: error instanceof Error ? error.message : String(error) };
          this.requestRender();
        });
    }
    if (!this.still) return [...lines, th.fg("dim", `${pad}[diagram: drawing…]`)];
    lines.push(...this.still.image.render(Math.max(10, width - LEFT)).map((l, i) => (i === 0 || l ? `${pad}${l}` : l)));
    return lines;
  }

  /** Draws the view's current state: one frame at a time, the latest wins. */
  private schedule(): void {
    this.dirty = true;
    if (this.busy) return;
    this.busy = true;
    void (async () => {
      try {
        while (this.dirty) {
          this.dirty = false;
          const phase = this.phase;
          const slot = this.slot;
          const geometry = this.geometry;
          if (phase?.kind !== "ready" || slot === undefined || !geometry) continue;
          const png = await phase.view.frame(geometry);
          if (slot !== this.slot) continue;
          Painter.for(this.tui())?.present(slot, png);
          this.requestRender();
        }
      } catch (error) {
        this.phase = { kind: "failed", message: error instanceof Error ? error.message : String(error) };
        this.requestRender();
      } finally {
        this.busy = false;
      }
    })();
  }

  private setHovered(view: DiagramView, link: DiagramLink | undefined): void {
    if (view.hovered?.href !== link?.href || view.hovered?.label !== link?.label) {
      view.hovered = link;
      this.schedule();
    }
  }

  handleMouse(e: TuiMouseEvent): TuiMouseEventResult | undefined {
    const phase = this.phase;
    const g = this.geometry;
    if (phase?.kind !== "ready" || !g || this.slot === undefined) return undefined;
    const view = phase.view;
    const x = e.x - LEFT + 0.5;
    const y = e.y - 1 + 0.5;
    const inside = x >= 0 && x < g.cols && y >= 0 && y < g.rows;
    if (e.type === "release") {
      const was = this.drag !== undefined;
      this.drag = undefined;
      return was ? { handled: true } : undefined;
    }
    if (e.type === "drag" && this.drag) {
      view.panCells(this.drag.x - x, this.drag.y - y);
      this.drag = { x, y };
      this.schedule();
      return { handled: true };
    }
    if (!inside) {
      if (e.type === "move") this.setHovered(view, undefined);
      return undefined;
    }
    switch (e.type) {
      case "wheel":
        view.zoomAt(x, y, (e.wheelDelta ?? 0) < 0 ? 1 : -1);
        this.setHovered(view, view.linkAt(x, y));
        this.schedule();
        return { handled: true };
      case "press":
        this.drag = { x, y };
        return { handled: true, capture: true };
      case "move":
        this.setHovered(view, view.linkAt(x, y));
        return { handled: true };
      case "click": {
        if ((e.clickCount ?? 1) >= 2) {
          view.reset();
          this.schedule();
        } else {
          const link = view.linkAt(x, y);
          if (link) openLink(link.href);
        }
        return { handled: true };
      }
      default:
        return { handled: true };
    }
  }

  /** Starts the keyboard mode on a live diagram; false when it is not one. */
  startInspect(): boolean {
    if (this.phase?.kind !== "ready" || this.slot === undefined) return false;
    this.inspecting = true;
    this.linkIndex = -1;
    return true;
  }

  /** One key in keyboard mode; false once the mode has ended. */
  key(data: string): boolean {
    const phase = this.phase;
    const g = this.geometry;
    if (!this.inspecting || phase?.kind !== "ready" || !g) {
      this.inspecting = false;
      return false;
    }
    const view = phase.view;
    if (matchesKey(data, "escape")) {
      this.inspecting = false;
      this.setHovered(view, undefined);
      this.requestRender();
      return false;
    }
    const pan = (dx: number, dy: number) => {
      view.panCells(dx * KEY_PAN, dy * KEY_PAN);
      this.schedule();
    };
    if (matchesKey(data, "left") || data === "h") pan(-1, 0);
    else if (matchesKey(data, "right") || data === "l") pan(1, 0);
    else if (matchesKey(data, "up") || data === "k") pan(0, -1);
    else if (matchesKey(data, "down") || data === "j") pan(0, 1);
    else if (data === "+" || data === "=") {
      view.zoomAt(g.cols / 2, g.rows / 2, 1);
      this.schedule();
    } else if (data === "-") {
      view.zoomAt(g.cols / 2, g.rows / 2, -1);
      this.schedule();
    } else if (data === "0") {
      view.reset();
      this.schedule();
    } else if (matchesKey(data, "tab") || matchesKey(data, "shift+tab")) {
      const links = view.links;
      if (links.length) {
        const step = matchesKey(data, "shift+tab") ? -1 : 1;
        this.linkIndex = (this.linkIndex + step + links.length) % links.length;
        view.focusLink(links[this.linkIndex]);
        this.schedule();
      }
    } else if (matchesKey(data, "enter")) {
      if (view.hovered) openLink(view.hovered.href);
    }
    this.requestRender();
    return true;
  }

  invalidate(): void {
    this.still?.image.invalidate();
    if (this.phase?.kind === "ready" && !samePalette(this.phase.palette, diagramPalette(this.theme))) {
      const slot = this.slot;
      this.start();
      this.slot = slot;
    }
  }

  dispose(): void {
    this.generation += 1;
    if (this.slot !== undefined) Painter.for(this.tui())?.remove(this.slot);
    this.slot = undefined;
  }
}
