import { afterEach, beforeEach, expect, test } from "vitest";
import promptStash, { LEASE, STASH_KEY, STATUS_ID } from "../src/index.ts";
import { promptId } from "../src/pifi/adapter.ts";
import { harness } from "./harness.ts";

const globals = globalThis as Record<symbol, unknown>;
beforeEach(() => {
  delete globals[LEASE];
  delete globals[STASH_KEY];
});
afterEach(() => {
  delete globals[LEASE];
  delete globals[STASH_KEY];
});

async function start(options: Parameters<ReturnType<typeof harness>["session"]>[0] = {}) {
  const h = harness();
  promptStash(h.pi);
  const s = h.session(options);
  await h.emit("session_start", {}, s.ctx);
  const run = (args: string) => h.commands.get("stash")!.handler(args, s.ctx);
  const saved = () =>
    s.writes.filter((w) => w.customType === "pi-stash.state").map((w) => w.data as Record<string, unknown>);
  return { h, s, run, saved };
}

test("/stash push stashes a JSON string, saves it and sets the status", async () => {
  const { s, run, saved } = await start();
  await run(JSON.stringify("first line\nsecond line"));
  expect(s.notes).toEqual([{ message: 'Usage: /stash push "<text>" | /stash drop [n]', type: "warning" }]);
  s.notes.length = 0;
  await run(`push ${JSON.stringify("first line\nsecond line")}`);
  expect(s.notes.at(-1)).toEqual({ message: "Prompt stashed (1 stashed)", type: "info" });
  expect(s.status.get(STATUS_ID)).toBe("prompt stashed");
  expect(saved().at(-1)).toEqual({ version: 1, prompt: { text: "first line\nsecond line" } });
});

test("/stash push refuses text that is not a JSON string", async () => {
  const { s, run } = await start();
  await run("push not json");
  await run("push 12");
  await run('push "   "');
  expect(s.notes.map((n) => n.message)).toEqual(Array(3).fill('Usage: /stash push "<text>"'));
  expect(s.status.get(STATUS_ID)).toBeUndefined();
});

test("/stash drop removes the newest, or the nth from the newest", async () => {
  const { s, run, saved } = await start();
  for (const text of ["a", "b", "c"]) await run(`push ${JSON.stringify(text)}`);
  await run("drop 2");
  expect(saved().at(-1)).toMatchObject({ prompts: [{ text: "a" }, { text: "c" }] });
  await run("drop");
  expect(saved().at(-1)).toEqual({ version: 1, prompt: { text: "a" } });
  await run("drop 1");
  expect(saved().at(-1)).toEqual({ version: 1, prompt: null });
  expect(s.status.get(STATUS_ID)).toBeUndefined();
});

test("/stash drop with an id drops that prompt wherever it is, or nothing", async () => {
  const { s, run, saved } = await start();
  for (const text of ["a", "b", "c"]) await run(`push ${JSON.stringify(text)}`);
  s.notes.length = 0;
  await run(`drop 1 #${promptId("b")}`); // the client saw b on top, before c was stashed
  expect(saved().at(-1)).toMatchObject({ prompts: [{ text: "a" }, { text: "c" }] });
  await run(`drop 9 #${promptId("a")}`);
  expect(saved().at(-1)).toMatchObject({ prompt: { text: "c" } });
  const writes = saved().length;
  await run(`drop 1 #${promptId("b")}`);
  expect(saved()).toHaveLength(writes);
  expect(s.notes).toEqual([{ message: "pi-stash: that prompt is no longer stashed; nothing was dropped.", type: "warning" }]);
  await run("drop 1 #zz");
  expect(s.notes.at(-1)!.message).toBe("Usage: /stash drop [n]");
});

test("/stash drop refuses a number outside the stash", async () => {
  const { s, run } = await start();
  await run(`push ${JSON.stringify("a")}`);
  s.notes.length = 0;
  await run("drop 9");
  await run("drop x");
  await run("drop 1 2");
  expect(s.notes.map((n) => n.message)).toEqual(Array(3).fill("Usage: /stash drop [n]"));
});

test("/stash needs the terminal editor", async () => {
  const { s, run } = await start({ mode: "rpc" });
  await run('push "x"');
  expect(s.notes).toEqual([{ message: "pi-stash: the stash needs Pi's terminal editor.", type: "warning" }]);
});
