// Mermaid source to a picture, with no browser: Merman (Mermaid 12 in Rust, as WASM) draws an SVG,
// resvg (WASM, so that a panic is an exception and not the end of Pi) rasterizes it.
import fs from "node:fs";
import { createRequire } from "node:module";
import zlib from "node:zlib";
import type { DiagramPalette } from "./palette.ts";

export const MAX_PREVIEW_SIDE = 1568;
export const MAX_RASTER_PIXELS = 24_000_000;

export interface DiagramLink {
  href: string;
  tooltip: string | undefined;
  label: string;
  /** SVG units, relative to the viewBox origin. */
  box: { x: number; y: number; w: number; h: number };
}

export interface Diagram {
  svg: string;
  width: number;
  height: number;
  diagramType: string | undefined;
  links: DiagramLink[];
}

interface Engine {
  renderSvg(source: string, options?: { timeoutMs?: number; signal?: AbortSignal; optionsJson?: string }): Promise<string>;
  dispose(): Promise<void>;
}

let engine: Promise<Engine> | undefined;

function getEngine(): Promise<Engine> {
  engine ??= import("@mermanjs/node-wasm").then((m) => m.createNodeEngine() as Promise<Engine>);
  engine.catch(() => {
    engine = undefined;
  });
  return engine;
}

export async function disposeEngine(): Promise<void> {
  const current = engine;
  engine = undefined;
  if (current) await (await current.catch(() => undefined))?.dispose();
}

const FENCE = /^```[ \t]*(?:mermaid)?[ \t]*\n([\s\S]*?)\n?```$/iu;

function attr(tag: string, name: string): string | undefined {
  return new RegExp(`\\s${name}="([^"]*)"`, "u").exec(tag)?.[1];
}

function unescapeXml(text: string): string {
  return text.replace(/&(amp|lt|gt|quot|#39);/gu, (_m, e: string) => ({ amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'" })[e] ?? _m);
}

function findLinks(svg: string, vbx: number, vby: number): DiagramLink[] {
  const links: DiagramLink[] = [];
  for (const m of svg.matchAll(/<a\s[^>]*>\s*<g\s[^>]*>[\s\S]*?(?=<\/a>)/gu)) {
    const chunk = m[0];
    const aTag = /^<a\s[^>]*>/u.exec(chunk)?.[0] ?? "";
    const href = attr(aTag, "xlink:href") ?? attr(aTag, "href");
    if (!href) continue;
    const url = unescapeXml(href);
    if (!/^(https?|file):/iu.test(url)) continue;
    const t = /translate\(\s*(-?[\d.]+)[ ,]+(-?[\d.]+)\s*\)/u.exec(aTag);
    const cx = t ? Number(t[1]) : 0;
    const cy = t ? Number(t[2]) : 0;
    const gTag = /<g\s[^>]*class="node[^"]*"[^>]*>/u.exec(chunk)?.[0] ?? "";
    const rect = /<rect\s[^>]*>/u.exec(chunk)?.[0];
    let box = { x: cx - 20 - vbx, y: cy - 20 - vby, w: 40, h: 40 };
    if (rect) {
      const [x, y, w, h] = ["x", "y", "width", "height"].map((n) => Number(attr(rect, n)));
      if ([x, y, w, h].every((n) => Number.isFinite(n))) box = { x: cx + x! - vbx, y: cy + y! - vby, w: w!, h: h! };
    }
    const title = attr(gTag, "title");
    links.push({ href: url, tooltip: title ? unescapeXml(title) : undefined, label: attr(gTag, "data-id") ?? "", box });
  }
  return links;
}

export async function renderDiagram(source: string, palette: DiagramPalette, signal?: AbortSignal): Promise<Diagram> {
  let text = source.trim();
  const fenced = FENCE.exec(text);
  if (fenced) text = fenced[1]!.trim();
  if (!text) throw new Error("source is empty: pass the Mermaid diagram text");
  const options = {
    theme: {
      document: {
        schema_version: 2,
        extends: "studio",
        seed: { canvas: palette.canvas, ink: palette.ink, accent: palette.accent, surface: palette.surface },
      },
      appearance: palette.appearance,
    },
    svg: { pipeline: "resvg-safe" },
  };
  let svg: string;
  try {
    svg = await (await getEngine()).renderSvg(text, { timeoutMs: 15000, ...(signal ? { signal } : {}), optionsJson: JSON.stringify(options) });
  } catch (error) {
    throw new Error(`Mermaid could not render this diagram: ${error instanceof Error ? error.message : String(error)}`);
  }
  const root = /<svg\s[^>]*>/u.exec(svg)?.[0] ?? "";
  const vb = attr(root, "viewBox")?.trim().split(/\s+/u).map(Number);
  if (!vb || vb.length !== 4 || vb.some((n) => !Number.isFinite(n)) || vb[2]! <= 0 || vb[3]! <= 0) {
    throw new Error("Mermaid could not render this diagram: the result has no size");
  }
  const [vbx, vby, width, height] = vb as [number, number, number, number];
  const sized = root.replace(/\swidth="100%"/u, ` width="${width}" height="${height}"`).replace(/\sstyle="max-width:[^"]*"/u, "");
  return {
    svg: svg.replace(root, sized),
    width,
    height,
    diagramType: attr(root, "aria-roledescription"),
    links: findLinks(svg, vbx, vby),
  };
}

// --- rasterizing -------------------------------------------------------------------------------

const FONTS: Array<{ path: string; family: string }> = [
  { path: "/System/Library/Fonts/Supplemental/Arial.ttf", family: "Arial" },
  { path: "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf", family: "DejaVu Sans" },
  { path: "/usr/share/fonts/TTF/DejaVuSans.ttf", family: "DejaVu Sans" },
  { path: "/usr/share/fonts/dejavu/DejaVuSans.ttf", family: "DejaVu Sans" },
];

let font: { data: Uint8Array; family: string } | undefined;

function loadFont(): { data: Uint8Array; family: string } {
  if (font) return font;
  const chosen = process.env.PI_MERMAID_FONT?.trim();
  const candidates = chosen ? [{ path: chosen, family: "sans-serif" }] : FONTS;
  for (const c of candidates) {
    try {
      font = { data: fs.readFileSync(c.path), family: c.family };
      return font;
    } catch {
      // next
    }
  }
  throw new Error("no font found for diagram text; set PI_MERMAID_FONT to a .ttf file");
}

type ResvgModule = typeof import("@resvg/resvg-wasm");
let resvg: Promise<ResvgModule> | undefined;

function getResvg(): Promise<ResvgModule> {
  resvg ??= (async () => {
    const mod = await import("@resvg/resvg-wasm");
    const wasm = createRequire(import.meta.url).resolve("@resvg/resvg-wasm/index_bg.wasm");
    try {
      await mod.initWasm(fs.readFileSync(wasm));
    } catch (error) {
      // After /reload this module is fresh but Node keeps resvg's WASM module, which is already set up.
      if (!/already initialized/iu.test(error instanceof Error ? error.message : String(error))) throw error;
    }
    return mod;
  })();
  resvg.catch(() => {
    resvg = undefined;
  });
  return resvg;
}

export async function rasterize(
  diagram: Diagram,
  scale: number,
  background: string,
): Promise<{ rgba: Uint8Array; width: number; height: number }> {
  const f = loadFont();
  const { Resvg } = await getResvg();
  const limit = Math.sqrt(MAX_RASTER_PIXELS / (diagram.width * diagram.height));
  const zoom = Math.min(scale, limit);
  try {
    const r = new Resvg(diagram.svg, {
      fitTo: { mode: "zoom", value: zoom },
      background,
      font: { fontBuffers: [f.data], defaultFontFamily: f.family, sansSerifFamily: f.family, serifFamily: f.family, monospaceFamily: f.family },
    });
    const img = r.render();
    const out = { rgba: new Uint8Array(img.pixels), width: img.width, height: img.height };
    img.free();
    r.free();
    return out;
  } catch {
    throw new Error("could not draw this diagram");
  }
}

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function chunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}

export function encodePng(rgba: Uint8Array, width: number, height: number): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0;
    raw.set(rgba.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
  }
  return Buffer.concat([SIGNATURE, chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(raw, { level: 1 })), chunk("IEND", Buffer.alloc(0))]);
}

export async function previewPng(diagram: Diagram, background: string): Promise<{ png: Buffer; width: number; height: number }> {
  const scale = Math.max(0.02, Math.min(2, MAX_PREVIEW_SIDE / Math.max(diagram.width, diagram.height)));
  const r = await rasterize(diagram, scale, background);
  return { png: encodePng(r.rgba, r.width, r.height), width: r.width, height: r.height };
}
