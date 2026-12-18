import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, test, vi } from "vitest";
import piHerdr from "../src/index.ts";

// Capture the actual model-facing registration without starting sessions, sockets, or panes.
afterEach(() => vi.unstubAllEnvs());

test("Herdr guidance separates report-back delegation from persistent handoffs and checkout isolation", () => {
  vi.stubEnv("HERDR_ENV", "1");
  vi.stubEnv("HERDR_SOCKET_PATH", "/unused/herdr.sock");
  vi.stubEnv("HERDR_PANE_ID", "w1:p1");
  const channels: string[] = [];
  let registered: Parameters<ExtensionAPI["registerTool"]>[0] | undefined;
  piHerdr({
    events: { on(channel: string) { channels.push(channel); } },
    on() {},
    registerTool(tool: Parameters<ExtensionAPI["registerTool"]>[0]) { registered = tool; },
  } as unknown as ExtensionAPI);
  expect(registered?.name).toBe("herdr");
  expect(channels).not.toContain("worktree:place");
  expect(registered?.description).toContain("persistent, human-led");
  expect(registered?.description).toContain("use a headless subagent instead");
  expect(registered?.description).toContain("even for long or multi-step tasks");
  const guidelines = registered?.promptGuidelines?.join("\n") ?? "";
  expect(guidelines).toContain("Duration, complexity");
  expect(guidelines).toContain("explicit interactive-session request");
  expect(guidelines).toContain("where=tab in the existing Herdr space");
  expect(guidelines).toContain("Tabs and splits share files");
  expect(guidelines).toContain("where=split only for deliberate side-by-side");
  expect(guidelines).toContain("otherwise ask before creating one");
  expect(guidelines).toContain("already open");
  expect(guidelines).toContain("herdr action=spawn where=worktree fork=true");
  expect(guidelines).toContain("this session stays in the main checkout");
  expect(guidelines).toContain("a new checkout starts from origin's default branch");
  expect(guidelines).not.toContain("pi-worktree");
  expect(guidelines).not.toContain("move its existing Herdr pane");
  expect(guidelines).not.toContain("Use herdr_child when the work is long or open-ended");
  // Messaging any agent goes through the tool, not bash `herdr agent prompt`.
  expect(guidelines).toContain("not `herdr agent prompt` in bash");
  expect(guidelines).toContain("screen read and can be cut short");
  expect(guidelines).not.toContain("background job");
  // Hearing back: await_reply, bg_wait, and no ping-pong.
  expect(guidelines).toContain("send with await_reply and end your turn");
  expect(guidelines).toContain("bg_wait herdr:<name>");
  expect(guidelines).toContain("Do not start a back-and-forth");
  expect(guidelines).toContain("held because the user is typing");
  expect(guidelines).toContain("Broadcast sparingly");
  expect(guidelines).toContain("reaches up to 20 agents");
  expect(registered?.description).toContain("await_reply");
  const props = JSON.stringify(registered?.parameters);
  for (const key of ["await_reply", "names", "cwd_prefix", "timeout_ms"]) expect(props).toContain(`"${key}"`);
  const schema = JSON.stringify(registered?.parameters);
  expect(schema).toContain("user-requested independent branch/checkout");
  expect(schema).toContain("do not create a worktree without the user's request");
  expect(schema).toContain('"fork"');
});

test("with orchestration off the tool offers no spawn, send, interrupt or close, and refuses them", async () => {
  vi.stubEnv("HERDR_ENV", "1");
  vi.stubEnv("HERDR_SOCKET_PATH", "/unused/herdr.sock");
  vi.stubEnv("HERDR_PANE_ID", "w1:p1");
  let registered: Parameters<ExtensionAPI["registerTool"]>[0] | undefined;
  piHerdr({
    events: { on() {} },
    on() {},
    registerTool(tool: Parameters<ExtensionAPI["registerTool"]>[0]) { registered = tool; },
  } as unknown as ExtensionAPI, { orchestration: false });
  expect(registered?.name).toBe("herdr");
  const schema = JSON.stringify(registered?.parameters);
  for (const action of ["list", "read", "wait", "crew"]) expect(schema).toContain(`"${action}"`);
  for (const action of ["spawn", "send", "interrupt", "close"]) expect(schema).not.toContain(`"const":"${action}"`);
  for (const key of ["await_reply", "names", "cwd_prefix", "task", "fork", "message", "delivery"]) expect(schema).not.toContain(`"${key}"`);
  expect(registered?.description).toContain("orchestration=false");
  expect(registered?.description).not.toContain("spawn takes");
  const guidelines = registered?.promptGuidelines?.join("\n") ?? "";
  expect(guidelines).not.toContain("worktree-reaper");
  expect(guidelines).toContain("Moving a Herdr pane");
  expect(guidelines).toContain("action=crew");
  for (const gone of ["action=spawn", "action=send", "await_reply", "Broadcast"]) expect(guidelines).not.toContain(gone);
  for (const action of ["spawn", "send", "interrupt", "close"]) {
    await expect(registered!.execute("id", { action } as never, undefined, undefined, {} as never)).rejects.toThrow("orchestration=false");
  }
});
