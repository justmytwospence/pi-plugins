/**
 * PiFi's typed remote dialog (`pifi.remote-ui.v1` `present`), narrowed to what this package
 * asks. Absent without PiFi, on a host that takes no typed dialogs, and in RPC.
 * Package-local: nothing imports across package directories.
 */
export type PresentOption = { value: string; label: string; preview?: string };
export type PresentField = { name: string; label: string } & (
  | { kind: "select"; options: PresentOption[]; initial?: string }
  | { kind: "text"; prefill?: string; placeholder?: string }
);
export type PresentNode =
  | { t: "text"; text: string }
  | { t: "code"; text: string; lang?: string }
  | { t: "section"; title?: string; children: PresentNode[] }
  | { t: "form"; formId: string; fields: PresentField[]; submitLabel: string }
  | { t: "actions"; actions: { id: string; label: string; tone?: "default" | "primary" | "danger" }[] };
export interface PresentDialog {
  version: 1;
  title: string;
  kind: "question";
  display: "dock" | "full";
  presentation: PresentNode;
  devicePrompt?: true;
}
export type PresentAnswer =
  | { kind: "form"; values: Record<string, unknown> }
  | { kind: "action"; actionId: string }
  | { kind: "confirm"; confirmed: boolean }
  | { kind: "cancel" };
export type Present = (
  dialog: PresentDialog,
  opts: {
    signal: AbortSignal;
    getDevicePrompt?(): { verificationUri: string; userCode: string; expiresAt: string } | null;
  },
) => Promise<PresentAnswer>;

export function remotePresent(pi: { events?: { emit?(channel: string, data: unknown): void } }): Present | undefined {
  const request: { version: 1; ui?: { present?: Present } } = { version: 1 };
  try {
    pi.events?.emit?.("pifi.remote-ui.v1", request);
  } catch {
    /* optional provider */
  }
  const ui = request.ui;
  const present = ui?.present;
  return typeof present === "function" ? present.bind(ui) : undefined;
}
