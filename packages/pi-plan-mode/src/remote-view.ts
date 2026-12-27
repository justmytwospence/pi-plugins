// A full-screen app's pages as typed forms for PiFi (pifi.remote-ui.v1 `present`), shown beside the
// terminal screen: one card at a time, rebuilt after each answer and whenever what it shows changed.
// The fields and actions call the same handlers as the terminal's rows and keys.
import {
  type PortableDialog,
  type PortableField,
  type PortableFormValue,
  type PortableNode,
  portableTitle,
  type RemoteUi,
} from "./pifi-remote.ts";

export type RemoteField = { name: string; label: string; showIf?: { field: string; values: string[] } } & (
  | {
      kind: "choice";
      /** What the card was shown with; `set` runs only for a different answer. */
      value: string;
      options: { value: string; label: string; description?: string }[];
      allowOther?: { label: string };
      set?(value: PortableFormValue): void;
    }
  | { kind: "text"; value: string; multiline?: boolean; placeholder?: string; set?(value: string): void }
);

export interface RemoteAction {
  value: string;
  label: string;
  description?: string;
  run?(): void | Promise<void>;
}

export interface RemoteView {
  title: string;
  kind: "question" | "plan";
  context?: PortableNode[];
  fields: RemoteField[];
  /** The first is preselected, so it must be harmless. */
  actions: RemoteAction[];
  /** Runs after the fields' setters, before the action. */
  submit?(): void;
}

export interface RemoteSource {
  view(): RemoteView;
  /** What the card depends on: a change replaces it, and an answer to the old one is dropped. */
  signature(): string;
  /** The card was dismissed. */
  dismissed(): void;
  failed(error: unknown): void;
}

const ACTION = "next";

export function viewDialog(view: RemoteView): PortableDialog {
  const fields: PortableField[] = view.fields.map((field) => {
    const base = { name: field.name, label: field.label, ...(field.showIf ? { showIf: field.showIf } : {}) };
    if (field.kind === "text")
      return {
        ...base,
        kind: "text",
        prefill: field.value,
        ...(field.multiline ? { multiline: true } : {}),
        ...(field.placeholder ? { placeholder: field.placeholder } : {}),
      };
    return {
      ...base,
      kind: "select",
      options: field.options,
      initial: field.value,
      ...(field.allowOther ? { allowOther: field.allowOther } : {}),
    };
  });
  const first = view.actions[0]?.value;
  fields.push({
    kind: "select",
    name: ACTION,
    label: "Then",
    options: view.actions.map(({ value, label, description }) => ({
      value,
      label,
      ...(description ? { description } : {}),
    })),
    ...(first ? { initial: first } : {}),
  });
  return {
    version: 1,
    title: portableTitle(view.title),
    kind: view.kind,
    display: "full",
    presentation: {
      t: "section",
      children: [
        ...(view.context ?? []),
        { t: "form", formId: "planners", fields, submitLabel: "Apply", cancelLabel: "Close" },
      ],
    },
  };
}

/**
 * Apply a form answer: the changed fields, then `submit`; returns the chosen action. An answer that
 * does not fit the card changes nothing.
 */
export function applyAnswer(view: RemoteView, values: Record<string, PortableFormValue>): RemoteAction | undefined {
  const action = view.actions.find((candidate) => candidate.value === values[ACTION]);
  if (!action) return undefined;
  const changes: Array<() => void> = [];
  const visible = new Map<string, PortableFormValue>();
  for (const field of view.fields) {
    const shown = field.showIf;
    if (shown) {
      const given = visible.get(shown.field);
      if (typeof given !== "string" || !shown.values.includes(given)) continue;
    }
    const value = values[field.name];
    if (field.kind === "text") {
      if (value === undefined) continue;
      if (typeof value !== "string") return undefined;
      if (value !== field.value) changes.push(() => field.set?.(value));
    } else {
      if (typeof value === "string") {
        if (!field.options.some((option) => option.value === value)) return undefined;
      } else if (!field.allowOther || !value || !("other" in value) || !value.other.trim()) return undefined;
      if (value !== field.value) changes.push(() => field.set?.(value));
    }
    visible.set(field.name, value);
  }
  for (const change of changes) change();
  view.submit?.();
  return action;
}

export interface RemoteViews {
  /** Show the current view; nothing when a card is already up. Presents synchronously. */
  start(): void;
  /** Replace the card when what it shows changed. */
  refresh(): void;
  /** Withdraw the card: "terminal" when the screen closed there, else "pi". */
  stop(reason: "terminal" | "pi"): void;
}

export function remoteViews(present: NonNullable<RemoteUi["present"]>, source: RemoteSource): RemoteViews {
  let generation = 0;
  let running = false;
  let card: { controller: AbortController; signature: string } | undefined;
  const loop = async (mine: number) => {
    while (mine === generation) {
      const signature = source.signature();
      const view = source.view();
      const controller = new AbortController();
      card = { controller, signature };
      const reply = await present(viewDialog(view), { signal: controller.signal });
      if (mine !== generation) return;
      card = undefined;
      if (controller.signal.aborted) continue;
      if (reply.kind !== "form") return source.dismissed();
      if (source.signature() !== signature) continue;
      await applyAnswer(view, reply.values)?.run?.();
    }
  };
  return {
    start() {
      if (running) return;
      running = true;
      const mine = ++generation;
      void loop(mine)
        .catch((error: unknown) => {
          if (mine === generation) source.failed(error);
        })
        .finally(() => {
          if (mine === generation) running = false;
        });
    },
    refresh() {
      if (card && !card.controller.signal.aborted && card.signature !== source.signature()) card.controller.abort("pi");
    },
    stop(reason) {
      generation++;
      running = false;
      card?.controller.abort(reason);
      card = undefined;
    },
  };
}
