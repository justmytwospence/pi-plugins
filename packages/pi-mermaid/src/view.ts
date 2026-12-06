// Pan, zoom and hover state of one diagram, and the frames it makes: a crop of the whole diagram
// rasterized at one of a few zoom levels (resvg cannot draw a cropped viewBox without panicking, and a
// level is drawn once, then cropped for every pan). No terminal in here.
import { type Diagram, type DiagramLink, MAX_RASTER_PIXELS, encodePng, rasterize } from "./render.ts";

export interface Viewport {
  cols: number;
  rows: number;
  cellW: number;
  cellH: number;
}

const STEP = 1.5;
const MAX_SCALE = 4;
const KEEP_LEVELS = 2;

function rgb(hex: string): [number, number, number] {
  const n = Number.parseInt(hex.replace("#", "").slice(0, 6), 16);
  return Number.isFinite(n) ? [(n >> 16) & 255, (n >> 8) & 255, n & 255] : [0, 0, 0];
}

interface Raster {
  rgba: Uint8Array;
  width: number;
  height: number;
}

export class DiagramView {
  private vp: Viewport | undefined;
  private k = 0;
  private cx: number;
  private cy: number;
  private readonly rasters = new Map<string, Raster>();
  hovered: DiagramLink | undefined;
  private chain: Promise<unknown> = Promise.resolve();
  private seq = 0;
  private last: string | undefined;

  constructor(
    private readonly diagram: Diagram,
    private readonly background: string,
    private readonly accent: string,
  ) {
    this.cx = diagram.width / 2;
    this.cy = diagram.height / 2;
  }

  get state(): { level: number; cx: number; cy: number; scale: number } {
    return { level: this.k, cx: this.cx, cy: this.cy, scale: this.scale(this.k) };
  }

  setViewport(vp: Viewport): void {
    this.vp = vp;
  }

  private fit(): number {
    const vp = this.vp;
    if (!vp) return 1;
    return Math.min((vp.cols * vp.cellW) / this.diagram.width, (vp.rows * vp.cellH) / this.diagram.height);
  }

  private scale(k: number): number {
    return this.fit() * STEP ** k;
  }

  /** The highest zoom level: scale at most 4 and a raster within the pixel cap (never below the fit level). */
  private maxLevel(): number {
    let k = 0;
    while (true) {
      const s = this.scale(k + 1);
      if (s > MAX_SCALE || this.diagram.width * s * this.diagram.height * s > MAX_RASTER_PIXELS) return k;
      k += 1;
    }
  }

  private toSvg(cellX: number, cellY: number): { x: number; y: number } | undefined {
    const vp = this.vp;
    if (!vp) return undefined;
    const s = this.scale(this.k);
    return {
      x: this.cx + (cellX * vp.cellW - (vp.cols * vp.cellW) / 2) / s,
      y: this.cy + (cellY * vp.cellH - (vp.rows * vp.cellH) / 2) / s,
    };
  }

  private clampCentre(): void {
    this.cx = Math.max(0, Math.min(this.diagram.width, this.cx));
    this.cy = Math.max(0, Math.min(this.diagram.height, this.cy));
  }

  zoomAt(cellX: number, cellY: number, steps: number): void {
    const vp = this.vp;
    const before = this.toSvg(cellX, cellY);
    if (!vp || !before || steps === 0) return;
    const k = Math.max(0, Math.min(this.maxLevel(), this.k + Math.sign(steps)));
    if (k === this.k) return;
    this.k = k;
    const s = this.scale(k);
    this.cx = before.x - (cellX * vp.cellW - (vp.cols * vp.cellW) / 2) / s;
    this.cy = before.y - (cellY * vp.cellH - (vp.rows * vp.cellH) / 2) / s;
    this.clampCentre();
  }

  panCells(dx: number, dy: number): void {
    const vp = this.vp;
    if (!vp) return;
    const s = this.scale(this.k);
    this.cx += (dx * vp.cellW) / s;
    this.cy += (dy * vp.cellH) / s;
    this.clampCentre();
  }

  reset(): void {
    this.k = 0;
    this.cx = this.diagram.width / 2;
    this.cy = this.diagram.height / 2;
  }

  linkAt(cellX: number, cellY: number): DiagramLink | undefined {
    const p = this.toSvg(cellX, cellY);
    if (!p) return undefined;
    return this.diagram.links.find((l) => p.x >= l.box.x && p.x <= l.box.x + l.box.w && p.y >= l.box.y && p.y <= l.box.y + l.box.h);
  }

  hover(cellX: number, cellY: number): DiagramLink | undefined {
    this.hovered = this.linkAt(cellX, cellY);
    return this.hovered;
  }

  /** Hovers a link directly (the keyboard walks them) and centres the view on it. */
  focusLink(link: DiagramLink | undefined): void {
    this.hovered = link;
    if (!link) return;
    this.cx = link.box.x + link.box.w / 2;
    this.cy = link.box.y + link.box.h / 2;
    this.clampCentre();
  }

  get links(): readonly DiagramLink[] {
    return this.diagram.links;
  }

  private async raster(k: number): Promise<Raster & { scale: number }> {
    const scale = this.scale(k);
    const key = `${k}:${scale.toFixed(4)}`;
    let r = this.rasters.get(key);
    if (r) {
      this.rasters.delete(key);
    } else {
      r = await rasterize(this.diagram, scale, this.background);
    }
    this.rasters.set(key, r);
    while (this.rasters.size > KEEP_LEVELS) this.rasters.delete(this.rasters.keys().next().value as string);
    return { ...r, scale };
  }

  /** Base64 PNG of exactly the viewport's pixels. Overlapping calls coalesce: only the latest state renders. */
  frame(vp: Viewport): Promise<string> {
    this.vp = vp;
    const mine = ++this.seq;
    const run = this.chain.then(async () => {
      if (mine !== this.seq && this.last !== undefined) return this.last;
      this.last = await this.draw();
      return this.last;
    });
    this.chain = run.catch(() => undefined);
    return run;
  }

  private async draw(): Promise<string> {
    const vp = this.vp!;
    const W = vp.cols * vp.cellW;
    const H = vp.rows * vp.cellH;
    const k = this.k;
    const cx = this.cx;
    const cy = this.cy;
    const hovered = this.hovered;
    const r = await this.raster(k);
    const s = r.scale;
    const out = new Uint8Array(W * H * 4);
    const [br, bg, bb] = rgb(this.background);
    for (let i = 0; i < out.length; i += 4) {
      out[i] = br;
      out[i + 1] = bg;
      out[i + 2] = bb;
      out[i + 3] = 255;
    }
    const ox = Math.round(cx * s - W / 2);
    const oy = Math.round(cy * s - H / 2);
    const x0 = Math.max(0, -ox);
    const x1 = Math.min(W, r.width - ox);
    if (x1 > x0) {
      for (let y = Math.max(0, -oy); y < Math.min(H, r.height - oy); y += 1) {
        const from = ((y + oy) * r.width + (x0 + ox)) * 4;
        out.set(r.rgba.subarray(from, from + (x1 - x0) * 4), (y * W + x0) * 4);
      }
    }
    if (hovered) {
      const [ar, ag, ab] = rgb(this.accent);
      const left = Math.round((hovered.box.x - cx) * s + W / 2);
      const top = Math.round((hovered.box.y - cy) * s + H / 2);
      const right = left + Math.round(hovered.box.w * s);
      const bottom = top + Math.round(hovered.box.h * s);
      const put = (x: number, y: number) => {
        if (x < 0 || y < 0 || x >= W || y >= H) return;
        const i = (y * W + x) * 4;
        out[i] = ar;
        out[i + 1] = ag;
        out[i + 2] = ab;
      };
      for (let t = 0; t < 2; t += 1) {
        for (let x = left - t; x <= right + t; x += 1) {
          put(x, top - t);
          put(x, bottom + t);
        }
        for (let y = top - t; y <= bottom + t; y += 1) {
          put(left - t, y);
          put(right + t, y);
        }
      }
    }
    return encodePng(out, W, H).toString("base64");
  }
}
