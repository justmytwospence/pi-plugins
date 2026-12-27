import { describe, expect, test, vi } from "vitest";
import type { PortableAnswer, PortableDialog, PortableNode } from "../src/pifi-remote.ts";
import { approvalPresentation, askApprovalPortable } from "../src/portable.ts";
import type { Approval } from "../src/prompt.ts";

const approval: Approval = {
  view: { tool: "bash", subject: "", action: "Run", target: "git push", body: { kind: "code", lang: "bash", text: "git push" } },
  command: "git push origin main",
  held: "it publishes",
  grant: ["Rule: Bash(git push:*)", "Project saves: .pi/tool-gate.json"],
  options: ["Allow once", "Allow rule in this project", "Edit the rule...", "Block"],
  editRow: "Edit the rule...",
  editText: "Bash(git push:*)",
};
const ids = { "Allow once": "allow-once", "Allow rule in this project": "allow-project", "Edit the rule...": "edit-rule", Block: "block" };

const nodes = (node: PortableNode): PortableNode[] => (node.t === "section" ? [node, ...node.children.flatMap(nodes)] : [node]);
const action = (actionId: string): PortableAnswer => ({ kind: "action", actionId });
const replies = (...answers: PortableAnswer[]) => vi.fn<(spec: PortableDialog) => Promise<PortableAnswer>>(async () => answers.shift() ?? { kind: "cancel" });

describe("portable approval", () => {
  test("shows the exact command, grounds and grant with one control and nothing preselected", () => {
    const dialog = approvalPresentation(approval, ids);
    const all = nodes(dialog.presentation);
    expect(dialog).toMatchObject({ kind: "approval", title: "Allow Run: git push?" });
    expect(all).toContainEqual({ t: "code", text: "git push origin main", lang: "bash" });
    expect(JSON.stringify(all)).toContain("Project saves: .pi/tool-gate.json");
    const controls = all.filter((n) => n.t === "actions" || n.t === "form");
    expect(controls).toHaveLength(1);
    expect(controls[0]).toEqual({ t: "actions", actions: [...approval.options.map((label) => ({ id: ids[label as keyof typeof ids], label })), { id: "block-message", label: "Block with a message" }] });
  });

  test("maps IDs, never an unoffered one or a cancel", async () => {
    expect(await askApprovalPortable(replies(action("allow-project")), approval, ids)).toEqual({ choice: "Allow rule in this project" });
    for (const reply of [action("allow-everywhere"), { kind: "cancel" }, { kind: "confirm", confirmed: true }] as PortableAnswer[])
      expect(await askApprovalPortable(replies(reply), approval, ids)).toBeUndefined();
  });

  test("follow-ups for a message and a rule edit; cancelling them never allows", async () => {
    const message = replies(action("block-message"), { kind: "form", values: { message: " no " } });
    expect(await askApprovalPortable(message, approval, ids)).toEqual({ choice: "Block", message: "no" });
    expect(await askApprovalPortable(replies(action("block-message")), approval, ids)).toEqual({ choice: "Block" });
    const edit = replies(action("edit-rule"), { kind: "form", values: { rule: "Bash(git push origin:*)" } });
    expect(await askApprovalPortable(edit, approval, ids)).toEqual({ choice: "Edit the rule...", edited: "Bash(git push origin:*)" });
    expect(JSON.stringify(edit.mock.calls[1]![0])).toContain('"prefill":"Bash(git push:*)"');
    expect(await askApprovalPortable(replies(action("edit-rule")), approval, ids)).toEqual({ choice: "Edit the rule..." });
  });

  test("an aborted signal asks nothing", async () => {
    const present = replies(action("allow-once"));
    expect(await askApprovalPortable(present, approval, ids, AbortSignal.abort())).toBeUndefined();
    expect(present).not.toHaveBeenCalled();
  });
});
