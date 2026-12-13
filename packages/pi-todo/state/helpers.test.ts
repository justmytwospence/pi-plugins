import { describe, expect, it } from "vitest";
import { checkpoint, placeCheckpoint, projectReceipts } from "./context.ts";
import { seedFromPlan } from "./plan.ts";
import { isInherited, replayFromBranch } from "./replay.ts";

const empty = { tasks: [], nextId: 1 };
const plan = "# Goal\n\n## Steps\n1. First\n2. Second\n\n## Verification\nRun checks";

describe("execution recovery helpers", () => {
	it("seeds ordered independent milestones and verification, deterministically", () => {
		const seed = seedFromPlan(plan, "plan.md", "s", empty)!;
		expect(seed).toEqual(seedFromPlan(plan, "plan.md", "s", empty));
		expect(seed.entry.data.tasks).toEqual([{ id: 1, subject: "First", status: "pending" }, { id: 2, subject: "Second", status: "pending" }, { id: 3, subject: "Verify approved acceptance criteria", status: "pending", blockedBy: [1, 2] }]);
		expect(seedFromPlan(plan, "plan.md", "s", seed.entry.data)).toBeUndefined();
		expect(seedFromPlan(plan.replace("2. Second", "3. Second"), "p", "s", empty)).toBeUndefined();
		expect(seedFromPlan(plan + "\n## Steps\n1. Extra", "p", "s", empty)).toBeUndefined();
	});
	it("replays only valid successful entries without aliases and identifies forks", () => {
		const seed = seedFromPlan(plan, "p", "parent", empty)!;
		const entries = [seed.entry, { type: "message", message: { role: "toolResult", toolName: "todo", isError: true, details: empty } }, { type: "custom", customType: "pi-todo:seed:v2", data: { tasks: [], nextId: 1, execution: { version: 3 } } }];
		const state = replayFromBranch({ sessionManager: { getBranch: () => entries } });
		expect(state).toEqual(seed.entry.data);
		expect(isInherited(state, "child")).toBe(true);
		state.tasks[0]!.subject = "changed";
		expect(seed.entry.data.tasks[0]!.subject).toBe("First");
	});
	it("projects only the matching original receipt and keeps the input intact", () => {
		const msg = { role: "toolResult", toolName: "todo", details: { action: "apply", receipt: { version: 2, text: "Added #1." } }, content: [{ type: "text", text: "Added #1.\n\nTodo list (0/1 done):\n    - [ ] #1 First" }] };
		expect(projectReceipts([msg])[0]!.content[0]!.text).toBe("Added #1.");
		expect(msg.content[0]!.text).toContain("Todo list");
		expect(projectReceipts([{ ...msg, content: [{ type: "text", text: "other" }] }])[0]!.content[0]!.text).toBe("other");
	});
	it("anchors recovery at an immutable position and bounds checkpoints", () => {
		const seed = seedFromPlan(plan, "p", "s", empty)!;
		expect(checkpoint(seed.entry.data)!.length).toBeLessThanOrEqual(1200);
		const first = placeCheckpoint([{ timestamp: 1 }], [], { text: "checkpoint", timestamp: 2 });
		const next = placeCheckpoint([{ timestamp: 1 }, { timestamp: 3 }], first.anchors);
		expect(next.messages.map((x) => x.timestamp)).toEqual([1, 2, 3]);
		expect(placeCheckpoint([{ timestamp: 9 }], first.anchors).anchors).toEqual([]);
	});
});
