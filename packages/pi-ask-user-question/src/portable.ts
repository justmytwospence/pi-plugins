// The questionnaire as one typed remote dialog (`pifi.remote-ui.v1` `present`): a single form with
// stable keys `q0`, `q1`, ... (by question index), a note per question and one on all the answers.
// Its answer is decoded back to the terminal dialog's result, never by comparing rendered text.
import { type PortableAnswer, type PortableDialog, type PortableField, portableTitle } from "./pifi-remote.ts";
import { type Choice, type DialogResult, makeAnswer, shownFor, skippedAnswer } from "./result.ts";
import { type Question, TYPE_SOMETHING } from "./schema.ts";

/** A single-select question's "leave unanswered"; labels are trimmed, so none can equal it. */
export const SKIP_VALUE = " skip";
const SKIP_LABEL = "Skip this question";
const NOTE = "note";

const key = (i: number) => `q${i}`;
const noteKey = (i: number) => `q${i}_note`;

/** Each question's field followed by its note field; follow-ups depend on the earlier field's value. */
export function questionFields(questions: readonly Question[]): PortableField[] {
  return questions.flatMap((q, i): PortableField[] => {
    let showIf: PortableField["showIf"];
    if (q.showIf) {
      const { header, answers } = q.showIf;
      const parent = questions.findIndex((p, j) => j < i && p.header === header);
      // `validate` refuses a reference to no earlier question before anything is asked.
      if (parent >= 0) showIf = { field: key(parent), values: [...answers] };
    }
    const condition = showIf ? { showIf } : {};
    const options = q.options.map((o) => ({
      value: o.label,
      label: o.label,
      ...(o.description ? { description: o.description } : {}),
      ...(o.preview !== undefined ? { preview: o.preview } : {}),
    }));
    return [
      {
        kind: q.multiSelect ? "multiselect" : "select",
        name: key(i),
        label: q.question,
        // A multiple choice is skipped by ticking nothing.
        options: q.multiSelect ? options : [...options, { value: SKIP_VALUE, label: SKIP_LABEL }],
        allowOther: { label: TYPE_SOMETHING },
        ...condition,
      },
      { kind: "text", name: noteKey(i), label: `Note on ${q.header || q.question}`, multiline: true, ...condition },
    ];
  });
}

export function askPresentation(questions: Question[], toolCallId?: string): PortableDialog {
  const first = questions[0]!;
  const more = questions.length - 1;
  return {
    version: 1,
    title: portableTitle(more ? `${first.header || first.question} and ${more} more question${more > 1 ? "s" : ""}` : first.question),
    kind: "question",
    display: "dock",
    ...(toolCallId ? { toolCallId } : {}),
    presentation: {
      t: "form",
      formId: "ask-user-question",
      fields: [...questionFields(questions), { kind: "text", name: NOTE, label: "Note on all answers", multiline: true }],
      submitLabel: "Submit answers",
      cancelLabel: "Cancel",
    },
  };
}

const cancelled = (): DialogResult => ({ cancelled: true, answers: [] });

/** The typed reply as the dialog's result. A reply that does not fit the questions declines them. */
export function decodeAnswers(questions: Question[], response: PortableAnswer): DialogResult {
  if (response.kind !== "form") return cancelled();
  const { values } = response;
  const choices: Array<Choice | undefined> = [];
  for (const [i, q] of questions.entries()) {
    // A hidden follow-up's value is never submitted.
    if (!shownFor(questions, choices)[i]) continue;
    const value = values[key(i)];
    if (value === undefined || value === "" || value === SKIP_VALUE) continue;
    const option = (label: string) => q.options.find((o) => o.label === label);
    if (q.multiSelect) {
      if (!Array.isArray(value)) return cancelled();
      const extra = [...new Set(value.filter((v) => !option(v)))];
      if (extra.length > 1) return cancelled();
      const selected = [...q.options.map((o) => o.label).filter((l) => value.includes(l)), ...extra.map((v) => v.trim()).filter(Boolean)];
      if (selected.length) choices[i] = { kind: "multi", selected };
    } else if (typeof value === "string") {
      const chosen = option(value);
      if (!chosen) return cancelled();
      choices[i] = { kind: "option", label: chosen.label, ...(chosen.preview ? { preview: chosen.preview } : {}) };
    } else if (!Array.isArray(value) && typeof value.other === "string") {
      choices[i] = { kind: "custom", text: value.other };
    } else return cancelled();
  }
  const text = (name: string) => {
    const value = values[name];
    return typeof value === "string" ? value.trim() : "";
  };
  const shown = shownFor(questions, choices);
  const note = text(NOTE);
  return {
    cancelled: false,
    answers: questions.map((_, i) => (shown[i] ? makeAnswer(questions, i, choices[i], text(noteKey(i))) : skippedAnswer(questions, i))),
    ...(note ? { note } : {}),
  };
}
