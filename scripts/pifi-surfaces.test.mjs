import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkFixtures, checkInventory, INVENTORY, scanSurfaces } from "./pifi-surfaces.mjs";

const suiteDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function tree(t, files) {
  const root = mkdtempSync(join(tmpdir(), "pifi-surfaces-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [path, source] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), source);
  }
  return root;
}
const demo = (t, source, extra = {}) => scanSurfaces(tree(t, { "packages/demo/src/index.ts": source, ...extra }));
const entry = (path, sites, extra = {}) => ({ package: "demo", workflow: "decide", path, fixture: "surfaces.compat.test.ts#decides", sites, ...extra });
const problems = (scan, ...inventory) => checkInventory(scan, inventory).join("\n");

test("every workflow in the suite is inventoried, current and reachable", () => {
  assert.deepEqual(checkInventory(scanSurfaces(suiteDir)), []);
});

test("a new custom dialog nobody registered fails", (t) => {
  const scan = demo(t, "export default (pi, ctx) => ctx.ui.custom(() => {});");
  assert.match(problems(scan), /uncovered workflow: demo\/src\/index\.ts#custom \(1\)/);
});

test("a second dialog in a declared file, and a removed one, are stale", (t) => {
  const scan = demo(t, "export async function a(ctx) { await ctx.ui.select('a', []); await ctx.ui.select('b', []); }");
  assert.match(problems(scan, entry("generic", { "src/index.ts#select": 1 })), /stale declaration demo\/src\/index\.ts#select: declared 1, found 2/);
  assert.match(
    problems(scan, entry("generic", { "src/index.ts#select": 2, "src/index.ts#confirm": 1 })),
    /stale declaration demo\/src\/index\.ts#confirm: declared 1, found 0/,
  );
});

test("aliases, destructuring, element access, commands and constants are all seen", (t) => {
  const scan = demo(t, `
    import { NAME } from "./name.ts";
    export default function (pi, ctx) {
      const dialogs = ctx.ui; dialogs.confirm("x", "y");
      const { input } = (ctx.ui as any); input("x");
      ctx.ui["editor"]("x");
      ctx.ui[method]("x");
      if (typeof ctx.ui?.custom !== "function") return;
      ctx.ui.setWidget("probe", () => {}); ctx.ui.setWidget("probe", undefined);
      pi.registerCommand(NAME, {});
      for (const alias of ["one", "two"]) pi.registerCommand(alias, {});
    }`, {
    "packages/demo/src/name.ts": 'export const NAME = "decide";',
    "packages/demo/test/ignored.ts": "ctx.ui.custom(() => {});",
    "packages/demo/src/index.test.ts": "ctx.ui.custom(() => {});",
  });
  assert.deepEqual(Object.fromEntries(scan.sites), {
    "demo/src/index.ts#confirm": 1,
    "demo/src/index.ts#input": 1,
    "demo/src/index.ts#editor": 1,
    "demo/src/index.ts#dynamic": 1,
    "demo/src/index.ts#setWidget": 1,
    "demo:command:decide": 1,
    "demo:command:one": 1,
    "demo:command:two": 1,
  });
});

test("web and adapter actions need a declaration", (t) => {
  const scan = demo(t, "export const view = { actions: [{ label: 'Stop', command: `/jobs stop ${id}` }] };", {
    "packages/demo/src/pifi/adapter.ts": "export const node = { t: 'actions', actions: [{ id: `end:${id}`, label: 'End' }] };",
  });
  assert.match(problems(scan), /demo:web-action:\/jobs stop/);
  assert.match(problems(scan), /demo:adapter-action:end:/);
});

test("a new plugin using Pi's dialogs needs a declaration but no adapter", (t) => {
  const scan = demo(t, "export default (pi, ctx) => ctx.ui.select('Which?', ['a']);");
  assert.equal(problems(scan, entry("generic", { "src/index.ts#select": 1 })), "");
});

test("terminal-only is not a pass, and pty belongs to the shell handoff", (t) => {
  const scan = demo(t, "export default (pi, ctx) => ctx.ui.custom(() => {});");
  const sites = { "src/index.ts#custom": 1 };
  assert.match(problems(scan, entry("terminal-only", sites)), /terminal-only is not a pass/);
  assert.match(problems(scan, entry("pty", sites)), /pty is only the shell handoff/);
  assert.match(problems(scan, entry("render", sites, { client: "none" })), /cannot be rendering only/);
  assert.match(problems(scan, entry("action", sites)), /an action cannot answer a custom component/);
});

test("a declared remote path without its producer is a silent fallback", (t) => {
  const scan = demo(t, `export default (pi, ctx) => {
    pi.registerCommand("decide", {});
    ctx.ui.custom(() => {});
    ctx.ui.select("x", []);
  };`);
  const sites = { "src/index.ts#custom": 1, "src/index.ts#select": 1, "command:decide": 1 };
  assert.match(problems(scan, entry("structured", sites)), /no present\(\) producer/);
  assert.match(problems(scan, entry("generic", sites)), /never checks remoteUi\(\)/);
  assert.match(problems(scan, entry("view", sites, { view: "decide" })), /registers no web view/);
  assert.match(problems(scan, entry("client", sites, { client: "composer" })), /a command a client can run needs a remote form/);
});

test("real producers satisfy their paths", (t) => {
  const scan = demo(t, `export default async (pi, ctx) => {
    pi.registerCommand("decide", {});
    onWebCommand(pi, ["decide"], () => true, () => view);
    const remote = remoteUi(pi);
    if (remote) return remote.present!(spec, { signal });
    await ctx.ui.custom(() => {});
    await ctx.ui.select("x", []);
  };`);
  const sites = { "src/index.ts#custom": 1, "src/index.ts#select": 1, "src/index.ts#present": 1, "command:decide": 1 };
  for (const item of [entry("structured", sites), entry("generic", sites), entry("view", sites, { view: "decide" })]) {
    assert.equal(problems(scan, item), "", item.path);
  }
});

test("a workflow without a fixture or declared twice fails", (t) => {
  const scan = demo(t, "export default (pi, ctx) => ctx.ui.select('x', []);");
  const sites = { "src/index.ts#select": 1 };
  assert.match(problems(scan, entry("generic", sites, { fixture: undefined })), /missing fixture/);
  assert.match(problems(scan, entry("generic", sites, { fixture: "somewhere" })), /missing fixture/);
  assert.match(problems(scan, entry("generic", sites), entry("generic", sites)), /declared twice/);
});

test("a source file that does not parse fails instead of hiding its dialogs", (t) => {
  assert.match(problems(demo(t, "export default (pi, ctx) => {")), /cannot parse packages\/demo\/src\/index\.ts/);
});

test("fixtures must exist in PiFi and run", (t) => {
  const core = tree(t, {
    "packages/host-agent/test/compat/surfaces.compat.test.ts": `
      describe("surfaces", () => {
        it("decides", () => {});
        it.skip("is skipped", () => {});
        it.todo("is planned");
        it.skipIf(slow)("may skip", () => {});
        for (const mode of modes) it(\`decides in \${mode} mode\`, () => {});
      });`,
  });
  const wanted = (...fixtures) => checkFixtures(core, fixtures.map((fixture) => ({ fixture }))).join("\n");
  assert.equal(wanted("surfaces.compat.test.ts#decides", "surfaces.compat.test.ts#may skip", "surfaces.compat.test.ts#decides in terminal mode"), "");
  for (const name of ["is skipped", "is planned", "was never written"]) {
    assert.match(wanted(`surfaces.compat.test.ts#${name}`), new RegExp(`missing fixture case surfaces\\.compat\\.test\\.ts#${name}`));
  }
  assert.match(wanted("absent.compat.test.ts#decides"), /missing fixture file absent\.compat\.test\.ts/);
});

test("every inventoried workflow but pure rendering names a fixture", () => {
  for (const item of INVENTORY) {
    if (item.path === "render") assert.ok(item.client, item.workflow);
    else assert.match(item.fixture ?? "", /^[\w-]+\.compat\.test\.ts#./, `${item.package}: ${item.workflow}`);
  }
});
