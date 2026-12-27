// A held call as typed remote dialogs (`pifi.remote-ui.v1` `present`), built from the same
// `Approval` the terminal dialog draws. Choices carry stable IDs; anything but an offered ID (or a
// filled follow-up form) is no answer, which refuses the call.
import { type PortableAnswer, type PortableDialog, type PortableNode, portableTitle, type RemoteUi } from "./pifi-remote.ts";
import type { Approval, ApprovalAnswer } from "./prompt.ts";

/** The added choice that refuses with a message. */
const MESSAGE_ID = "block-message";

function context(approval: Approval): PortableNode[] {
  const { view } = approval;
  const facts = [
    { label: "Action", value: view.action ?? view.tool },
    ...(view.target ? [{ label: "Target", value: view.target, mono: true }] : []),
    ...(approval.directory ? [{ label: "Directory", value: approval.directory, mono: true }] : []),
    ...(approval.held !== undefined ? [{ label: "Held", value: approval.held }] : []),
    ...(approval.note ? [{ label: "Note", value: approval.note }] : []),
    ...(view.note ? [{ label: "Change", value: view.note }] : []),
  ];
  const body: PortableNode =
    approval.command !== undefined
      ? { t: "code", text: approval.command, lang: "bash" }
      : view.body.kind === "diff"
        ? { t: "diff", patch: view.body.text }
        : { t: "code", text: view.body.text, ...(view.body.kind === "code" && view.body.lang ? { lang: view.body.lang } : {}) };
  return [
    { t: "facts", items: facts },
    body,
    ...(approval.agentCase ? [{ t: "section" as const, title: "The agent's case", children: [{ t: "markdown" as const, text: approval.agentCase }] }] : []),
    // What an allow would add, and where it would be saved.
    ...(approval.grant?.length ? [{ t: "text" as const, text: approval.grant.join("\n") }] : []),
    ...(approval.editError ? [{ t: "text" as const, text: approval.editError }] : []),
  ];
}

const dialog = (title: string, children: PortableNode[]): PortableDialog => ({
  version: 1,
  title: portableTitle(title),
  kind: "approval",
  display: "full",
  presentation: { t: "section", children },
});

export function approvalPresentation(approval: Approval, ids: Readonly<Record<string, string>>): PortableDialog {
  const { view } = approval;
  return dialog(`Allow ${view.action ?? view.tool}${view.target ? `: ${view.target}` : ""}?`, [
    ...context(approval),
    {
      t: "actions",
      actions: [
        ...approval.options.map((label) => ({ id: ids[label]!, label })),
        { id: MESSAGE_ID, label: "Block with a message" },
      ],
    },
  ]);
}

function followUp(title: string, children: PortableNode[], name: string, label: string, submitLabel: string, prefill?: string): PortableDialog {
  return dialog(title, [
    ...children,
    {
      t: "form",
      formId: `tool-gate-${name}`,
      fields: [{ kind: "text", name, label, multiline: true, ...(prefill !== undefined ? { prefill } : {}) }],
      submitLabel,
      cancelLabel: "Cancel",
    },
  ]);
}

const field = (response: PortableAnswer, name: string): string => {
  const value = response.kind === "form" ? response.values[name] : undefined;
  return typeof value === "string" ? value.trim() : "";
};

/** Ask through typed dialogs; undefined (the call is refused) when dismissed or the reply does not fit. */
export async function askApprovalPortable(
  present: NonNullable<RemoteUi["present"]>,
  approval: Approval,
  ids: Readonly<Record<string, string>>,
  signal?: AbortSignal,
): Promise<ApprovalAnswer | undefined> {
  if (signal?.aborted) return undefined;
  const reply = await present(approvalPresentation(approval, ids), { signal });
  if (signal?.aborted || reply.kind !== "action") return undefined;
  const refuse = approval.options[approval.options.length - 1]!;
  if (reply.actionId === MESSAGE_ID) {
    const answer = await present(followUp("Message for the agent", context(approval), "message", "Why, or what to do instead", "Block"), { signal });
    if (signal?.aborted) return undefined;
    const message = field(answer, "message");
    return message ? { choice: refuse, message } : { choice: refuse };
  }
  const choice = approval.options.find((label) => ids[label] === reply.actionId);
  if (choice === undefined) return undefined;
  if (choice !== approval.editRow) return { choice };
  const answer = await present(followUp("Edit the rule", context(approval), "rule", "Rule", "Review", approval.editText), { signal });
  if (signal?.aborted) return undefined;
  const edited = field(answer, "rule");
  // Without an edit the approval is shown again, as when the terminal field is left.
  return edited ? { choice, edited } : { choice };
}
