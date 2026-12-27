import { Container } from "@earendil-works/pi-tui";
import { afterEach, expect, test, vi } from "vitest";
import * as handoffModule from "../src/handoff.ts";
import interactiveShell from "../src/index.ts";

const stdinTTY = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
const stdoutTTY = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
afterEach(() => {
  vi.restoreAllMocks();
  for (const [stream, original] of [[process.stdin, stdinTTY], [process.stdout, stdoutTTY]] as const) {
    if (original) Object.defineProperty(stream, "isTTY", original);
    else delete (stream as any).isTTY;
  }
});

const stopped = { output: "(interactive command stopped)", exitCode: 130, cancelled: true, truncated: false as const };

function harness() {
  for (const stream of [process.stdin, process.stdout]) Object.defineProperty(stream, "isTTY", { configurable: true, value: true });
  const chat = new Container(), document = new Container(), root = new Container();
  document.addChild(new Container()); document.addChild(new Container()); document.addChild(chat); root.addChild(document);
  const tui = Object.assign(root, { requestRender: vi.fn() });

  const dialogs: { dialog: any; signal: AbortSignal; answer: (value: unknown) => void }[] = [];
  const order: string[] = [];
  const panels: { shutdown: ReturnType<typeof vi.fn>; finish: (result?: typeof stopped) => void }[] = [];
  vi.spyOn(handoffModule, "handoff").mockImplementation((_tui, _theme, _command, _cwd, done, _autoClose, _inline, onStarted) => {
    onStarted?.();
    const finish = (result = stopped) => done(result);
    const panel = { shutdown: vi.fn(async () => { finish(); }), finish };
    panels.push(panel);
    return panel as any;
  });

  const handlers = new Map<string, any>();
  interactiveShell({
    registerCommand: vi.fn(), sendMessage: vi.fn(), on: (name: string, fn: any) => handlers.set(name, fn),
    events: { on: vi.fn(), emit: (channel: string, request: any) => {
      if (channel !== "pifi.remote-ui.v1") return;
      request.ui = { present: (dialog: unknown, { signal }: { signal: AbortSignal }) => new Promise((answer) => {
        order.push("present");
        dialogs.push({ dialog, signal, answer });
      }) };
    } },
  } as any);
  const ctx = { mode: "tui", hasUI: true, isIdle: () => true, ui: {
    setWidget: (_key: string, factory: any) => factory?.(tui),
    custom: (factory: any) => new Promise((resolve) => { order.push("custom"); factory(tui, {}, {}, resolve); }),
  } };
  handlers.get("session_start")({}, ctx);
  const bash = (command: string) => handlers.get("user_bash")({ command, cwd: "/tmp", excludeFromContext: false }, ctx);
  return { bash, dialogs, order, panels, handlers };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test("declares a stop-only dialog before the terminal screen, without the command", async () => {
  const h = harness();
  const running = h.bash("i secret-program --flag");
  expect(h.order).toEqual(["present", "custom"]);
  const [{ dialog, signal }] = h.dialogs;
  expect(dialog.presentation).toEqual({ t: "actions", actions: [{ id: "stop", label: "Stop command", tone: "danger" }] });
  expect(JSON.stringify(dialog)).not.toContain("secret-program");
  expect(signal.aborted).toBe(false);
  h.panels[0]!.finish({ ...stopped, exitCode: 0, cancelled: false });
  await running;
  expect(signal.reason).toBe("terminal");
});

test.each([{ kind: "action", actionId: "stop" }, { kind: "cancel" }])("a client stops the running handoff (%j)", async (answer) => {
  const h = harness();
  const running = h.bash("i sleep 100");
  h.dialogs[0]!.answer(answer);
  expect(await running).toEqual({ result: stopped });
  expect(h.panels[0]!.shutdown).toHaveBeenCalledOnce();
});

test("a late answer never stops a finished or a later handoff", async () => {
  const h = harness();
  const first = h.bash("i true");
  h.panels[0]!.finish();
  await first;
  const second = h.bash("i sleep 100");
  h.dialogs[0]!.answer({ kind: "cancel" });
  await settle();
  expect(h.panels[0]!.shutdown).not.toHaveBeenCalled();
  expect(h.panels[1]!.shutdown).not.toHaveBeenCalled();
  h.panels[1]!.finish();
  await second;
});

test("session shutdown retires the dialog as Pi's doing", async () => {
  const h = harness();
  const running = h.bash("i sleep 100");
  await h.handlers.get("session_shutdown")();
  await running;
  expect(h.dialogs[0]!.signal.reason).toBe("pi");
});
