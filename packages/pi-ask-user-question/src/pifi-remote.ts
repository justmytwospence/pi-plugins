// PiFi's web-only dialogs, for an extension that draws its own terminal dialog.
//
// When this Pi runs as a PiFi terminal session, PiFi's terminal extension answers a
// synchronous request over `pi.events` with `ui`: select/confirm/input/editor dialogs (and `present`, a typed one) shown only to
// remote clients (phones, browsers). The extension races its terminal dialog against them; the
// first answer wins. Without PiFi the request comes back unanswered. Copied per package;
// nothing imports across package directories.
export const REMOTE_UI_CHANNEL = "pifi.remote-ui.v1";

export type PortableField = { name: string; label: string; showIf?: { field: string; values: string[] } } & (
  | {
      kind: "select" | "multiselect";
      options: { value: string; label: string; description?: string; preview?: string }[];
      initial?: string;
      allowOther?: { label: string; placeholder?: string };
    }
  | { kind: "text"; multiline?: boolean; prefill?: string; placeholder?: string }
);

/** The response control (exactly one per dialog) and the inert context around it. */
export type PortableNode =
  | { t: "text"; text: string }
  | { t: "markdown"; text: string }
  | { t: "code"; text: string; lang?: string }
  | { t: "diff"; patch: string }
  | { t: "facts"; items: { label: string; value: string; mono?: boolean }[] }
  | { t: "section"; title?: string; children: PortableNode[] }
  | { t: "form"; formId: string; fields: PortableField[]; submitLabel: string; cancelLabel?: string }
  | { t: "actions"; actions: { id: string; label: string; tone?: "default" | "primary" | "danger" }[] };

export interface PortableDialog {
  version: 1;
  /** Nonblank, at most 160 characters. */
  title: string;
  kind: "question" | "approval" | "plan";
  display: "dock" | "full";
  presentation: PortableNode;
  toolCallId?: string;
  devicePrompt?: true;
}

export type PortableFormValue = string | string[] | { other: string };
export type PortableAnswer =
  | { kind: "form"; values: Record<string, PortableFormValue> }
  | { kind: "confirm"; confirmed: boolean }
  | { kind: "action"; actionId: string }
  | { kind: "cancel" };

/** A dialog title: one line, cut to the protocol's 160 characters (the body carries the whole text). */
export function portableTitle(text: string): string {
  const line = text.replace(/\s+/gu, " ").trim();
  return line.length > 160 ? `${line.slice(0, 159)}…` : line;
}

export interface RemoteUi {
  /** A typed dialog; absent on hosts that cannot take one (use the four dialogs below then). */
  present?(
    spec: PortableDialog,
    opts?: {
      signal?: AbortSignal;
      getDevicePrompt?(): { verificationUri: string; userCode: string; expiresAt: string } | null;
    },
  ): Promise<PortableAnswer>;
  select(title: string, options: string[], opts?: { signal?: AbortSignal }): Promise<string | undefined>;
  confirm(title: string, message: string, opts?: { signal?: AbortSignal }): Promise<boolean>;
  input(title: string, placeholder?: string, opts?: { signal?: AbortSignal }): Promise<string | undefined>;
  editor(title: string, prefill?: string, opts?: { signal?: AbortSignal }): Promise<string | undefined>;
}

/** PiFi's web-only dialogs when this Pi runs as a PiFi terminal session. */
export function remoteUi(pi: { events?: { emit?(channel: string, data: unknown): void } }): RemoteUi | undefined {
  const request: { version: 1; ui?: RemoteUi } = { version: 1 };
  try {
    pi.events?.emit?.(REMOTE_UI_CHANNEL, request);
  } catch {
    /* optional provider */
  }
  return request.ui;
}

/** Race a terminal dialog against web-only dialogs: the remote side starts first; the loser is aborted. */
export async function raceRemote<T>(
  terminal: (signal: AbortSignal) => Promise<T | undefined>,
  remote: (signal: AbortSignal) => Promise<T | undefined>,
  outer?: AbortSignal,
): Promise<{ value: T | undefined; from: "terminal" | "remote" }> {
  if (outer?.aborted) return { value: undefined, from: "terminal" };
  const rc = new AbortController();
  const tc = new AbortController();
  const onOuter = () => {
    rc.abort("pi");
    tc.abort();
  };
  outer?.addEventListener("abort", onOuter, { once: true });
  try {
    // Capture synchronous throws too, without delaying remote-first registration.
    const start = (dialog: (signal: AbortSignal) => Promise<T | undefined>, signal: AbortSignal) => {
      try {
        return Promise.resolve(dialog(signal));
      } catch (error) {
        return Promise.reject(error);
      }
    };
    const r = start(remote, rc.signal).then((value) => ({ value, from: "remote" as const }));
    void r.catch(() => {});
    const t = start(terminal, tc.signal).then((value) => ({ value, from: "terminal" as const }));
    void t.catch(() => {});
    const winner = await Promise.race([r, t]);
    if (winner.from === "terminal") rc.abort("terminal");
    return winner;
  } finally {
    // Failure is not a reason to reopen an approval. Retire both dialog owners on every exit.
    rc.abort("pi");
    tc.abort();
    outer?.removeEventListener("abort", onOuter);
  }
}
