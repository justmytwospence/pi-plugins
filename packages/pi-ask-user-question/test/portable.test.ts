import { describe, expect, it } from "vitest";
import { askPresentation, decodeAnswers, SKIP_VALUE } from "../src/portable.js";
import type { Question } from "../src/schema.js";

const options = (...labels: string[]) => labels.map((label) => ({ label, description: "" }));
const questions: Question[] = [
  { question: "Store?", header: "Store", options: [{ label: "SQLite", description: "d", preview: "p" }, ...options("Files")], multiSelect: false },
  { question: "Which index?", header: "Index", options: options("btree", "hash"), multiSelect: true, showIf: { header: "Store", answers: ["SQLite"] } },
];

describe("portable questions", () => {
  it("declares one form with stable keys, notes and conditions on earlier values", () => {
    const dialog = askPresentation(questions, "call-1");
    expect(dialog).toMatchObject({ version: 1, kind: "question", title: "Store and 1 more question", toolCallId: "call-1" });
    const form = dialog.presentation;
    if (form.t !== "form") throw new Error("expected a form");
    expect(form.fields.map((f) => f.name)).toEqual(["q0", "q0_note", "q1", "q1_note", "note"]);
    expect(form.fields[2]).toMatchObject({ kind: "multiselect", showIf: { field: "q0", values: ["SQLite"] }, allowOther: {} });
    expect(askPresentation([{ ...questions[0]!, question: "x".repeat(300) }]).title).toHaveLength(160);
  });

  it("decodes choices, typed Other beside picks, notes and the general note", () => {
    const result = decodeAnswers(questions, { kind: "form", values: { q0: "SQLite", q0_note: " n ", q1: ["mine", "btree"], note: "all" } });
    expect(result).toMatchObject({ cancelled: false, note: "all" });
    expect(result.answers).toMatchObject([
      { index: 0, kind: "option", answer: "SQLite", preview: "p", notes: "n" },
      { index: 1, kind: "multi", selected: ["btree", "mine"] },
    ]);
  });

  it("skips, ignores hidden answers, and declines on cancel or a reply that does not fit", () => {
    expect(decodeAnswers(questions, { kind: "form", values: { q0: { other: "Redis" }, q1: ["hash"] } }).answers).toMatchObject([
      { kind: "custom", answer: "Redis" },
      { kind: "skipped", answer: null },
    ]);
    expect(decodeAnswers(questions, { kind: "form", values: { q0: SKIP_VALUE } }).answers[0]).toMatchObject({ kind: "unanswered" });
    for (const reply of [
      { kind: "cancel" },
      { kind: "action", actionId: "x" },
      { kind: "form", values: { q0: "Postgres" } },
      { kind: "form", values: { q0: "SQLite", q1: ["a", "b"] } },
    ] as const)
      expect(decodeAnswers(questions, reply as never)).toEqual({ cancelled: true, answers: [] });
  });
});
