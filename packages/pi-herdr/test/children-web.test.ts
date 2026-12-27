import { expect, test } from "vitest";
import { ChildrenActivity } from "../src/children-activity.ts";
import { Children, type ChildRecord } from "../src/core/children.ts";
import { fakeCall } from "./core/fake.ts";

const record: ChildRecord = { name: "child", paneId: "w1:p2", where: "tab", cwd: "/repo", task: "Review auth", createdAt: 1_000, awaiting: true, baseline: { completionSeq: 1 } };

function fixture() {
  const f = fakeCall({
    "agent.get": () => ({ result: { agent: { agent_status: "working", completion_seq: 1 } } }),
    "agent.read": () => ({ result: { read: { text: "Working screen" } } }),
  });
  const children = new Children({ call: f.call, selfPane: "w1:p1", agent: { kind: "pi", args: () => [], reply: async () => undefined }, exec: async () => ({ code: 0, stdout: "", stderr: "" }), persist: () => undefined, deliver: () => undefined, hold: () => undefined, pollMs: 60_000 });
  const activity = new ChildrenActivity(children, { changed: () => undefined, now: () => 2_000 });
  children.restore([record]);
  activity.restored();
  return { f, children, activity };
}

test("/children lists the session's children and reads one without touching its pane", async () => {
  const x = fixture();
  const list = await x.activity.webView("");
  expect(list.body).toMatchObject({ t: "table", columns: ["Name", "State", "Where and task"] });
  expect(list.actions).toEqual([{ label: "child", command: "/children child" }]);

  const one = await x.activity.webView("child");
  expect(one.title).toBe("Herdr child child");
  const body = JSON.stringify(one.body);
  expect(body).toContain("Review auth");
  expect(body).toContain("Working screen");
  expect(one.actions?.map((a) => a.command)).toEqual(["/children", "/children child"]);
  expect(x.f.log.filter((c) => /focus|close|split|create|send/u.test(c.method))).toEqual([]);
  x.children.shutdown();
});

test("/children says when a name is unknown or the owning branch is gone", async () => {
  const x = fixture();
  expect((await x.activity.webView("other")).body).toMatchObject({ t: "text", text: "No herdr child named other." });
  const pending = x.activity.webView("child");
  x.activity.dispose();
  expect((await pending).body).toMatchObject({ text: "This session's herdr children are no longer current." });
  x.children.shutdown();
});
