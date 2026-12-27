/**
 * The /ccstyle panel's settings as typed dialogs for PiFi clients: pick a section, edit its
 * fields. Values go through the panel's own apply function; only changed fields are applied.
 */
import type { Present, PresentField } from "../pifi-present.ts";

export interface RemoteSetting {
	id: string;
	label: string;
	currentValue: string;
	values?: readonly string[];
	/** Numeric items open a custom-value submenu in the panel. */
	submenu?: unknown;
}

export interface RemoteSection {
	id: string;
	label: string;
	items: readonly RemoteSetting[];
}

/** Returns when the client chooses Done or cancels. `sections` is re-read so values stay current. */
export async function editSettingsRemotely(
	present: Present,
	sections: () => readonly RemoteSection[],
	apply: (setting: RemoteSetting, value: string) => void,
	signal: AbortSignal,
): Promise<void> {
	const base = { version: 1, kind: "question", title: "Tool display settings" } as const;
	while (!signal.aborted) {
		const chosen = await present(
			{
				...base,
				display: "dock",
				presentation: {
					t: "actions",
					actions: [
						...sections().map((section) => ({ id: section.id, label: section.label })),
						{ id: "done", label: "Done", tone: "primary" as const },
					],
				},
			},
			{ signal },
		);
		if (chosen.kind !== "action") return;
		const section = sections().find((candidate) => candidate.id === chosen.actionId);
		if (!section) return;
		const shown = section.items.map((item) => ({ item, before: item.currentValue }));
		const fields: PresentField[] = shown.map(({ item, before }) =>
			item.submenu || !item.values
				? { kind: "text", name: item.id, label: item.label, prefill: before }
				: {
						kind: "select",
						name: item.id,
						label: item.label,
						options: item.values.map((value) => ({ value, label: value })),
						...(item.values.includes(before) ? { initial: before } : {}),
					},
		);
		const answer = await present(
			{
				...base,
				display: "full",
				presentation: { t: "form", formId: `ccstyle-${section.id}`, submitLabel: "Apply", fields },
			},
			{ signal },
		);
		if (signal.aborted || answer.kind !== "form") return;
		for (const { item, before } of shown) {
			const raw = answer.values[item.id];
			const value = typeof raw === "string" ? raw.trim() : "";
			if (!value || value === before) continue;
			// Numbers accept custom values, as in the panel; anything else must be a listed choice.
			const valid = item.submenu ? Number.isFinite(Number(value)) : item.values?.includes(value) === true;
			if (valid) apply(item, value);
		}
	}
}
