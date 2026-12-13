import { createHash } from "node:crypto";
import type { TaskState } from "./state.ts";

export interface Seed {
	entry: { type: "custom"; customType: "pi-todo:seed:v2"; data: TaskState };
	brief: string;
}

/** Parse only the approved plan text supplied by the handoff, never a file path. */
export function seedFromPlan(plan: string, planFile: string, sessionId: string, current: TaskState): Seed | undefined {
	if (!planFile.trim() || !sessionId.trim() || plan.length > 200_000) return;
	const currentExecution = (current as TaskState & { execution?: { planKey?: string } }).execution;
	const planKey = createHash("sha256").update(JSON.stringify([planFile, plan])).digest("hex");
	if (currentExecution?.planKey === planKey || current.tasks.some((t) => t.status === "pending" || t.status === "in_progress")) return;
	let section = "", fence = "", goal = "", stepsSections = 0, verificationSections = 0, verification = false, ambiguous = false;
	const titles: string[] = [];
	for (const line of plan.split(/\r?\n/)) {
		const marker = line.match(/^ {0,3}(`{3,}|~{3,})/);
		if (marker) {
			if (!fence) fence = marker[1]!;
			else if (marker[1]![0] === fence[0] && marker[1]!.length >= fence.length) fence = "";
			continue;
		}
		if (fence) continue;
		const heading = line.match(/^#\s+(.+?)\s*#*\s*$/);
		if (heading && !goal) goal = heading[1]!.trim();
		const h2 = line.match(/^##\s+(.+?)\s*#*\s*$/);
		if (h2) {
			section = h2[1]!.trim().toLowerCase();
			if (section === "steps") stepsSections++;
			if (section === "verification") verificationSections++;
			continue;
		}
		if (/^#\s/.test(line)) { section = ""; continue; }
		if (section === "steps") {
			const match = line.match(/^(\d+)\.\s+(.+?)\s*$/);
			if (match) {
				if (Number(match[1]) !== titles.length + 1) ambiguous = true;
				titles.push(match[2]!.trim());
			} else if (/^\s*\d+[.)]\s/.test(line)) ambiguous = true;
		} else if (section === "verification" && line.trim() && !/^#+\s/.test(line)) verification = true;
	}
	if (fence || ambiguous || stepsSections !== 1 || verificationSections > 1 || !goal || goal.length > 200 || titles.length < 2 || titles.length > 12 || titles.some((s) => !s || s.length > 200)) return;
	const firstId = current.nextId;
	if (!Number.isSafeInteger(firstId) || firstId < 1 || !Number.isSafeInteger(firstId + titles.length + 1)) return;
	const tasks = titles.map((subject, i) => ({ id: firstId + i, subject, status: "pending" as const }));
	const allTasks = verification ? [...tasks, { id: firstId + titles.length, subject: "Verify approved acceptance criteria", status: "pending" as const, blockedBy: tasks.map((t) => t.id) }] : tasks;
	const digest = createHash("sha256").update(JSON.stringify([sessionId, planKey])).digest("hex");
	const id = `${digest.slice(0, 8)}-${digest.slice(8, 12)}-4${digest.slice(13, 16)}-a${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
	const data = { tasks: allTasks, nextId: firstId + allTasks.length, execution: { version: 2 as const, id, goal, criteria: [], notes: [], source: "plan" as const, originSession: sessionId, planFile, planKey } } as TaskState;
	return { entry: { type: "custom", customType: "pi-todo:seed:v2", data }, brief: `Todo milestones: ${allTasks.map((t) => `#${t.id} ${t.subject}`).join("; ")}` };
}
