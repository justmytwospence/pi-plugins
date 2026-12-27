import { initTheme } from "@earendil-works/pi-coding-agent";
import { expect, test } from "vitest";
import { config } from "../src/config/config.ts";
import { showCcstylePanel } from "../src/config/panel.ts";
import { editSettingsRemotely, type RemoteSetting } from "../src/config/remote.ts";
import type { PresentAnswer, PresentDialog } from "../src/pifi-present.ts";

const setting = (extra: Partial<RemoteSetting> & { id: string; currentValue: string }): RemoteSetting => ({
	label: extra.id,
	...extra,
});

test("applies only changed, valid fields of the chosen section, then returns on Done", async () => {
	const items = [
		setting({ id: "mode", currentValue: "on", values: ["on", "off"] }),
		setting({ id: "wrap", currentValue: "on", values: ["on", "off"] }),
		setting({ id: "lines", currentValue: "5", values: ["5", "10"], submenu: true }),
		setting({ id: "scroll", currentValue: "3", values: ["3"], submenu: true }),
	];
	const answers: PresentAnswer[] = [
		{ kind: "action", actionId: "ui" },
		{ kind: "form", values: { mode: "off", wrap: "on", lines: "17", scroll: "many" } },
		{ kind: "action", actionId: "done" },
	];
	const dialogs: PresentDialog[] = [];
	const applied: [string, string][] = [];
	await editSettingsRemotely(
		async (dialog) => {
			dialogs.push(dialog);
			return answers.shift()!;
		},
		() => [{ id: "ui", label: "UI", items }],
		(item, value) => applied.push([item.id, value]),
		new AbortController().signal,
	);
	expect(applied).toEqual([["mode", "off"], ["lines", "17"]]);
	expect(dialogs[1]!.presentation).toMatchObject({
		t: "form",
		fields: [{ kind: "select", initial: "on" }, { kind: "select" }, { kind: "text", prefill: "5" }, { kind: "text" }],
	});
});

test("an abort while the form is open applies nothing", async () => {
	const controller = new AbortController();
	const applied: string[] = [];
	await editSettingsRemotely(
		async (dialog) => {
			if (dialog.presentation.t === "actions") return { kind: "action", actionId: "ui" };
			controller.abort();
			return { kind: "form", values: { mode: "off" } };
		},
		() => [{ id: "ui", label: "UI", items: [setting({ id: "mode", currentValue: "on", values: ["on", "off"] })] }],
		(item) => applied.push(item.id),
		controller.signal,
	);
	expect(applied).toEqual([]);
});

test("the panel applies a client's choices through its own setting code and closes on Done", async () => {
	initTheme("dark", false);
	const answers: PresentAnswer[] = [
		{ kind: "action", actionId: "style" },
		{ kind: "form", values: { "exclude:bash": "exclude" } },
		{ kind: "action", actionId: "done" },
	];
	let closed = false;
	const theme = { fg: (_c: string, s: string) => s, bold: (s: string) => s };
	await showCcstylePanel(
		{
			mode: "tui",
			hasUI: true,
			ui: {
				notify() {},
				custom: (factory: any) =>
					new Promise<void>((resolve) => {
						factory({ requestRender() {} }, theme, {}, () => {
							closed = true;
							resolve();
						});
					}),
			},
		},
		{ applyStyleMode() {}, refreshCurrentTranscript() {} },
		undefined,
		undefined,
		async () => answers.shift()!,
	);
	expect(closed).toBe(true);
	expect(config.excludeRenderers).toContain("bash");
});
