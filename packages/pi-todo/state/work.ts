/** Facts are observations, never acceptance of the work they describe. */
export interface WorkFact {
	sessionId: string;
	producer: "bg" | "subagent";
	id: string;
	status: string;
	kind?: "job" | "service";
	ready?: boolean;
	exitCode?: number | null;
}

export interface WorkLink { producer: "bg" | "subagent" | "pifi"; id: string }
export interface IndexedWork extends WorkFact {
	source: "live" | "history";
	unconfirmed: boolean;
}
export type WorkIndex = ReadonlyMap<string, IndexedWork>;

const statuses: Record<WorkFact["producer"], readonly string[]> = {
	bg: ["queued", "running", "done", "failed", "killed", "timeout"],
	subagent: ["running", "done", "failed", "stopped", "lost"],
};
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const idValid = (v: unknown): v is string => typeof v === "string" && /^[^\s:]+$/u.test(v);
const terminal = (status: string) => status !== "queued" && status !== "running";
const key = (producer: string, id: string) => `${producer}:${id}`;

/** References contain a complete opaque ID, not a label, prefix or whitespace. */
export function parseWorkLink(value: unknown): WorkLink | undefined {
	if (typeof value !== "string") return undefined;
	const match = /^(bg|subagent|pifi):([^\s:]+)$/u.exec(value);
	return match ? { producer: match[1] as WorkLink["producer"], id: match[2]! } : undefined;
}

function factOf(value: unknown, sessionId: string): WorkFact | undefined {
	if (!object(value) || !idValid(sessionId) || value.sessionId !== sessionId || !idValid(value.id)) return undefined;
	const producer = value.producer;
	if (producer !== "bg" && producer !== "subagent") return undefined;
	if (typeof value.status !== "string" || !statuses[producer].includes(value.status)) return undefined;
	if (value.kind !== undefined && value.kind !== "job" && value.kind !== "service") return undefined;
	if (value.ready !== undefined && typeof value.ready !== "boolean") return undefined;
	if (value.exitCode !== undefined && value.exitCode !== null && !Number.isSafeInteger(value.exitCode)) return undefined;
	return { sessionId, producer, id: value.id, status: value.status,
		...(value.kind !== undefined ? { kind: value.kind as WorkFact["kind"] } : {}),
		...(value.ready !== undefined ? { ready: value.ready as boolean } : {}),
		...(value.exitCode !== undefined ? { exitCode: value.exitCode as number | null } : {}) };
}

function insert(index: WorkIndex, fact: WorkFact, source: IndexedWork["source"]): WorkIndex {
	const k = key(fact.producer, fact.id);
	const prior = index.get(k);
	if (prior && terminal(prior.status) && !terminal(fact.status)) return index;
	const next = new Map(index);
	next.set(k, { ...fact, source, unconfirmed: source === "history" && !terminal(fact.status) });
	return next;
}

/** Validate same-session events, keeping terminal observations over late starts. */
export function recordWorkFact(index: WorkIndex, value: unknown, sessionId: string): WorkIndex {
	const fact = factOf(value, sessionId);
	return fact ? insert(index, fact, "live") : index;
}

/** Index only the recognized branch entries, retaining no commands, paths or outputs. */
export function indexWorkHistory(entries: Iterable<unknown>, sessionId: string): WorkIndex {
	let index: WorkIndex = new Map();
	for (const entry of entries) {
		if (!object(entry) || entry.type !== "custom" || !object(entry.data)) continue;
		const producer = entry.customType === "pi-bg:task" ? "bg" : entry.customType === "subagents:run" ? "subagent" : undefined;
		if (!producer || (entry.data.sessionId !== undefined && entry.data.sessionId !== sessionId)) continue;
		if (producer === "bg" && entry.data.version !== 1) continue;
		const fact = factOf({ ...entry.data, producer, sessionId }, sessionId);
		if (fact) index = insert(index, fact, "history");
	}
	return index;
}

/** PiFi links are attribution only; absent and partial IDs never resolve. */
export function lookupWork(index: WorkIndex, link: unknown): IndexedWork | undefined {
	const parsed = parseWorkLink(link);
	if (!parsed || parsed.producer === "pifi") return undefined;
	const found = index.get(key(parsed.producer, parsed.id));
	return found ? { ...found } : undefined;
}
