import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Markdown, type MarkdownTheme, stripTerminalSequences, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import extension, { configuredMeasure, install as acquire, parseMeasure, type Installation } from "../src/index.ts";
import { wrapCodeLine, wrapDisplay } from "../src/wrap.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const leases: Installation[] = [];
const install = (measure: number) => {
  const lease = acquire(measure);
  leases.push(lease);
  return lease;
};
afterEach(() => {
  for (const lease of leases.splice(0)) lease.dispose();
});

const id = (s: string) => s;
const theme: MarkdownTheme = {
  heading: id, link: id, linkUrl: id, code: id, codeBlock: id, codeBlockBorder: id, quote: id,
  quoteBorder: id, hr: id, listBullet: id, bold: id, italic: id, strikethrough: id, underline: id,
};

const LONG = "word ".repeat(40).trim();
const LONG_CODE = `echo ${"x".repeat(110)}`;

function lines(md: string, width = 120): string[] {
  return new Markdown(md, 0, 0, theme).render(width).map((l) => stripTerminalSequences(l).trimEnd());
}
const widest = (ls: string[]) => Math.max(...ls.map((l) => visibleWidth(stripTerminalSequences(l).trimEnd())));

beforeEach(() => {
  install(72);
});

describe("rendering", () => {
  test("paragraphs and headings wrap at the measure", () => {
    expect(widest(lines(LONG))).toBeLessThanOrEqual(72);
    expect(widest(lines(`## ${LONG}`))).toBeLessThanOrEqual(72);
    expect(widest(lines(LONG, 50))).toBeLessThanOrEqual(50);
  });

  test("lists and quotes wrap at the measure", () => {
    expect(widest(lines(`- ${LONG}\n- short`))).toBeLessThanOrEqual(72);
    expect(widest(lines(`> ${LONG}`))).toBeLessThanOrEqual(72);
  });

  test("code blocks and tables keep the full width", () => {
    const code = lines("```sh\n" + LONG_CODE + "\n```");
    expect(code).toContain(`  ${LONG_CODE}`);
    const table = lines(`| a | b |\n|---|---|\n| ${LONG} | x |`);
    expect(widest(table)).toBeGreaterThan(72);
  });

  test("a list holding a long code line keeps the full width", () => {
    const md = `- ${LONG}\n\n  \`\`\`sh\n  ${LONG_CODE}\n  \`\`\``;
    expect(widest(lines(md))).toBeGreaterThan(72);
  });

  test("off and a new measure redraw cached components", () => {
    const md = new Markdown(LONG, 0, 0, theme);
    expect(widest(md.render(120))).toBeLessThanOrEqual(72);
    install(0);
    expect(widest(md.render(120))).toBeGreaterThan(72);
    install(40);
    expect(widest(md.render(120))).toBeLessThanOrEqual(40);
  });
});

describe("long URLs and paths", () => {
  const URL = "https://example.com/some/long/collection/of/items?page=2&limit=100&sort=descending#results";
  const plain = (rows: string[]) => rows.map((row) => stripTerminalSequences(row));

  test("break after a separator in the row's second half", () => {
    expect(wrapDisplay(URL, 30)).toEqual(["https://example.com/some/long/", "collection/of/items?page=2&", "limit=100&sort=descending#", "results"]);
    expect(wrapDisplay("C:\\Users\\someone\\Documents\\report.txt", 20)).toEqual(["C:\\Users\\someone\\", "Documents\\report.txt"]);
    // No separator worth breaking at, and none inside `://`: as much as fits.
    expect(wrapDisplay(`https://${"x".repeat(30)}`, 14)).toEqual([`https://${"x".repeat(6)}`, "x".repeat(14), "x".repeat(10)]);
    expect(wrapDisplay(`averyveryverylongscheme://${"y".repeat(10)}`, 24)[0]).toBe("averyveryverylongscheme:");
  });

  test("leave alone what fits a row and what Pi already wraps well", () => {
    expect(wrapDisplay("see src/some/file.ts now", 40)).toEqual(["see src/some/file.ts now"]);
    // It fits the next row, so it moves there whole.
    expect(wrapDisplay("a few words and then src/some/file.ts", 24)).toEqual(["a few words and then", "src/some/file.ts"]);
    for (const text of [LONG, "x".repeat(90), `${"x".repeat(50)} and/or`]) expect(wrapDisplay(text, 30)).toEqual(wrapTextWithAnsi(text, 30));
    expect(wrapDisplay(URL, 7)).toEqual(wrapTextWithAnsi(URL, 7));
    expect(wrapDisplay(`\x1b[2K${URL}`, 30).join("")).toContain("\x1b[2K");
  });

  test("keep the words around them, and wide characters", () => {
    expect(wrapDisplay(`Open ${URL} and read on until the end`, 30)).toEqual([
      "Open", "https://example.com/some/long/", "collection/of/items?page=2&", "limit=100&sort=descending#", "results and read on until the", "end"]);
    const wide = `https://example.com/${"\u65e5\u672c/".repeat(8)}`;
    for (let width = 8; width < 50; width++) {
      const rows = wrapDisplay(wide, width);
      expect(rows.join("")).toBe(wide);
      expect(widest(rows)).toBeLessThanOrEqual(width);
    }
  });

  test("styles and links end with each row and start again on the next", () => {
    const target = "https://x.io/target";
    const rows = wrapDisplay(`\x1b[1msee\x1b[22m \x1b]8;;${target}\x1b\\\x1b[4;34m${URL}\x1b[24;39m\x1b]8;;\x1b\\ after`, 30);
    expect(plain(rows).join("|")).toBe("see|https://example.com/some/long/|collection/of/items?page=2&|limit=100&sort=descending#|results after");
    for (const row of rows.slice(1, 4)) {
      expect(row).toContain(`\x1b]8;;${target}\x1b\\`);
      expect(row).toContain("\x1b[4;34m");
      expect(row.endsWith("\x1b[24m\x1b]8;;\x1b\\")).toBe(true);
    }
    expect(rows.at(-1)!.indexOf("\x1b]8;;\x1b\\")).toBeLessThan(rows.at(-1)!.indexOf(" after"));
  });

  test("in paragraphs, headings, lists and quotes, narrower than the measure too", () => {
    for (const [md, prefix] of [[URL, ""], [`- ${URL}`, "  "], [`> ${URL}`, "\u2502 "], [`1. a\n   - ${URL}`, "     "]] as const) {
      const rows = lines(md, 40).filter((row) => /example|items|limit|results/.test(row));
      expect(rows[0], md).toMatch(/\/$/);
      for (const row of rows.slice(1)) expect(row.startsWith(prefix), row).toBe(true);
      expect(widest(rows)).toBeLessThanOrEqual(40);
    }
  });
});

describe("wrapped code", () => {
  const COMMAND = 'docker run --rm --volume "$HOME/data:/data" --env NAME=value registry.example.com/team/image:latest';

  test("hangs under its line; lines that fit, fences and blank lines are untouched", () => {
    expect(lines(`\`\`\`sh\n${COMMAND}\n\n    nested ${COMMAND}\nls\n\`\`\``, 46)).toEqual([
      "```sh", "  docker run --rm --volume", '    "$HOME/data:/data" --env NAME=value',
      "    registry.example.com/team/image:latest", "",
      "      nested docker run --rm --volume", '        "$HOME/data:/data" --env NAME=value', "        registry.example.com/team/image:latest",
      "  ls", "```"]);
    const styled = `  \x1b[32m${"ab ".repeat(10)}\x1b[39m`;
    expect(wrapCodeLine(styled, 60)).toEqual([styled]);
  });

  test("in lists and quotes, with the words after a long one kept", () => {
    expect(lines(`- item\n\n  \`\`\`sh\n  ${COMMAND}\n  \`\`\``, 46)).toContain('      "$HOME/data:/data" --env NAME=value');
    expect(lines(`> \`\`\`sh\n> ${COMMAND}\n> \`\`\``, 46)).toContain('\u2502     "$HOME/data:/data" --env NAME=value');
    expect(wrapCodeLine(`    ${"x".repeat(30)} tail`, 26)).toEqual([`    ${"x".repeat(20)}`, `      ${"x".repeat(10)} tail`]);
  });

  test("keeps its colors, never overflows and gives up the indent where there is no room", () => {
    const line = `    \x1b[33mconst\x1b[39m value = \x1b[32m"${"text ".repeat(12)}"\x1b[39m;`;
    for (let width = 1; width < 90; width++) {
      const rows = wrapCodeLine(line, width);
      expect(widest(rows), String(width)).toBeLessThanOrEqual(width);
      expect(stripTerminalSequences(rows.join("")).replace(/\s/g, "")).toBe(stripTerminalSequences(line).replace(/\s/g, ""));
    }
    expect(wrapCodeLine(line, 40)[1]).toMatch(/^ {6}\x1b\[32m/);
    expect(stripTerminalSequences(wrapCodeLine(`  ${"word ".repeat(6)}`, 11)[1]!)).toMatch(/^word/);
  });

  test("off, or opted out, wraps as Pi does", () => {
    const md = `\`\`\`sh\n${COMMAND}\n\`\`\`\n\nhttps://example.com/${"path/".repeat(12)}`;
    const lease = install(0);
    const native = lines(md, 46);
    lease.setMeasure(72);
    expect(lines(md, 46)).not.toEqual(native);
    const marked = new Markdown(md, 0, 0, theme) as Markdown & Record<symbol, unknown>;
    marked[Symbol.for("pi-prose-width.skip")] = true;
    expect(marked.render(46).map((l) => stripTerminalSequences(l).trimEnd())).toEqual(native);
  });

  test("a code block drawn some other way is left as it came", () => {
    const odd = { ...theme, codeBlockBorder: () => "----" };
    const md = `\`\`\`\n${COMMAND}\n\`\`\``;
    const ours = new Markdown(md, 0, 0, odd).render(46);
    install(0);
    expect(ours).toEqual(new Markdown(md, 0, 0, odd).render(46));
  });
});

describe("per-instance opt-out", () => {
  const SKIP = Symbol.for("pi-prose-width.skip");
  const markdown = (text = LONG) => new Markdown(text, 0, 0, theme) as Markdown & { [SKIP]?: unknown };

  test.each([
    LONG,
    `## ${LONG}`,
    `- ${LONG}\n  - ${LONG}\n    - ${LONG}`,
    `> ${LONG}\n>\n> > ${LONG}`,
    `> - ${LONG}\n>   - ${LONG}`,
  ])("marked prose matches original full-width rendering: %s", (text) => {
    const lease = install(0);
    const original = markdown(text).render(120);
    lease.setMeasure(72);
    const marked = markdown(text);
    marked[SKIP] = true;
    expect(marked.render(120)).toEqual(original);
    expect(widest(marked.render(120))).toBeGreaterThan(72);
    expect(widest(markdown(text).render(120))).toBeLessThanOrEqual(72);
    expect(widest(marked.render(50))).toBeLessThanOrEqual(50);
  });

  test("only true opts out and changing the marker requires invalidation", () => {
    const md = markdown();
    md[SKIP] = "true";
    const constrained = md.render(120);
    expect(widest(constrained)).toBeLessThanOrEqual(72);
    md[SKIP] = true;
    expect(md.render(120)).toEqual(constrained);
    md.invalidate();
    const full = md.render(120);
    expect(widest(full)).toBeGreaterThan(72);
    delete md[SKIP];
    expect(md.render(120)).toEqual(full);
    md.invalidate();
    expect(md.render(120)).toEqual(constrained);
  });

  test("measure changes still invalidate marked and normal instances", () => {
    const lease = install(72);
    const marked = markdown();
    marked[SKIP] = true;
    const normal = markdown();
    const full = marked.render(120);
    expect(widest(normal.render(120))).toBeLessThanOrEqual(72);
    const invalidate = vi.spyOn(marked, "invalidate");
    lease.setMeasure(40);
    expect(marked.render(120)).toEqual(full);
    expect(invalidate).toHaveBeenCalledOnce();
    expect(widest(normal.render(120))).toBeLessThanOrEqual(40);
    lease.setMeasure(0);
    expect(marked.render(120)).toEqual(full);
    expect(normal.render(120)).toEqual(full);
  });

  test("the instance marker survives plugin shutdown and reload", () => {
    const marked = markdown();
    marked[SKIP] = true;
    const normal = markdown();
    const full = marked.render(120);
    expect(widest(normal.render(120))).toBeLessThanOrEqual(72);
    for (const lease of leases.splice(0)) lease.dispose();
    expect(marked.render(120)).toEqual(full);
    expect(normal.render(120)).toEqual(full);
    install(40);
    expect(marked.render(120)).toEqual(full);
    expect(widest(normal.render(120))).toBeLessThanOrEqual(40);
  });
});

describe("ownership and lifecycle", () => {
  test("last release restores prototypes and invalidates already-rendered Markdown", () => {
    for (const lease of leases.splice(0)) lease.dispose();
    const proto = Markdown.prototype as unknown as { render: Markdown["render"]; renderToken: unknown };
    const originalRender = proto.render;
    const originalToken = proto.renderToken;
    const lease = install(40);
    const md = new Markdown(LONG, 0, 0, theme);
    expect(widest(md.render(120))).toBeLessThanOrEqual(40);
    lease.dispose();
    lease.dispose();
    expect(proto.render).toBe(originalRender);
    expect(proto.renderToken).toBe(originalToken);
    expect(widest(md.render(120))).toBeGreaterThan(40);
    install(50);
    expect(widest(md.render(120))).toBeLessThanOrEqual(50);
  });

  test("an older owner cannot remove a newer runtime's patch", () => {
    for (const lease of leases.splice(0)) lease.dispose();
    const old = install(40);
    const current = install(60);
    old.dispose();
    old.setMeasure(20);
    expect(current.measure).toBe(60);
    expect(widest(lines(LONG))).toBeGreaterThan(40);
    expect(widest(lines(LONG))).toBeLessThanOrEqual(60);
    current.dispose();
    expect(widest(lines(LONG))).toBeGreaterThan(60);
  });

  test("does not clobber later wrappers and disables retained delegates", () => {
    for (const lease of leases.splice(0)) lease.dispose();
    const proto = Markdown.prototype as unknown as { render: Markdown["render"]; renderToken: (...args: unknown[]) => string[] };
    const originalRender = proto.render;
    const originalToken = proto.renderToken;
    const lease = install(40);
    const delegatedRender = proto.render;
    const delegatedToken = proto.renderToken;
    const render = function (this: Markdown, width: number) { return delegatedRender.call(this, width); };
    const token = function (this: Markdown, ...args: unknown[]) { return delegatedToken.apply(this, args); };
    proto.render = render;
    proto.renderToken = token;
    try {
      const md = new Markdown(LONG, 0, 0, theme);
      expect(widest(md.render(120))).toBeLessThanOrEqual(40);
      lease.dispose();
      expect(proto.render).toBe(render);
      expect(proto.renderToken).toBe(token);
      expect(widest(md.render(120))).toBeGreaterThan(40);
    } finally {
      proto.render = originalRender;
      proto.renderToken = originalToken;
    }
  });

  test("factory/headless load is inert and session shutdown releases the TUI lease", async () => {
    for (const lease of leases.splice(0)) lease.dispose();
    const render = Markdown.prototype.render;
    const handlers = new Map<string, (...args: any[]) => any>();
    let command: any;
    extension({
      on: (name: string, handler: (...args: any[]) => any) => handlers.set(name, handler),
      registerCommand: (_name: string, definition: any) => { command = definition; },
    } as unknown as ExtensionAPI);
    expect(Markdown.prototype.render).toBe(render);
    handlers.get("session_start")!({}, { mode: "rpc" });
    expect(Markdown.prototype.render).toBe(render);
    handlers.get("session_start")!({}, { mode: "tui" });
    expect(Markdown.prototype.render).not.toBe(render);
    const notify = vi.fn();
    await command.handler("45", { ui: { notify } });
    expect(widest(lines(LONG))).toBeLessThanOrEqual(45);
    handlers.get("session_shutdown")!();
    expect(Markdown.prototype.render).toBe(render);
  });
});

describe("settings", () => {
  test("parse", () => {
    expect(parseMeasure("80")).toBe(80);
    expect(parseMeasure("off")).toBe(0);
    expect(parseMeasure("wide")).toBe(undefined);
  });

  test("env wins over the file, the file over the default", () => {
    const home = mkdtempSync(path.join(tmpdir(), "prose-width-"));
    expect(configuredMeasure({}, home)).toBe(80);
    mkdirSync(path.join(home, ".pi/agent"), { recursive: true });
    writeFileSync(path.join(home, ".pi/agent/prose-width.json"), '{ "width": 66 }');
    expect(configuredMeasure({}, home)).toBe(66);
    expect(configuredMeasure({ PROSE_WIDTH: "off" }, home)).toBe(0);
  });
});
