import { expect, test } from "vitest";
import { LogicalDocument, cellToOffset, graphemeRange, lineSegments, offsetInLine, offsetToCell, positionInLine } from "../src/copy-mode/logical.ts";
import type { Join } from "../src/copy-mode/wraps.ts";

const FAMILY = "\u{1F468}\u200d\u{1F469}\u200d\u{1F467}";

function doc(rows: string[], wraps: Record<number, Join>) {
  const read: number[] = [];
  return { doc: new LogicalDocument(rows, (row) => { read.push(row); return wraps[row]; }), read };
}
const sample = () => doc(["top", " - one two", "   three", "   four", "", "end"], { 1: { gap: "  ", skip: 3 }, 2: { gap: "", skip: 3 } });

test("rows a wrap split read as one line, from any of them", () => {
  const { doc: d } = sample();
  const line = d.line(2);
  expect(line).toEqual({ first: 1, last: 3, text: " - one two  threefour", parts: [
    { row: 1, skip: 0, from: 0, to: 10 }, { row: 2, skip: 3, from: 12, to: 17 }, { row: 3, skip: 3, from: 17, to: 21 },
  ] });
  expect(d.line(1)).toBe(line);
  expect(d.line(3)).toBe(line);
  expect(d.lines).toEqual(["top", " - one two  threefour", "", "end"]);
});

test("one line reads only the wraps around it", () => {
  const { doc: d, read } = sample();
  d.line(5);
  expect(read.every((row) => row >= 4)).toBe(true);
  read.length = 0;
  d.line(5);
  expect(read).toEqual([]);
});

test("positions map both ways; indents, dropped spaces and empty lines have a place", () => {
  const { doc: d } = sample();
  expect(d.at({ row: 2, col: 4 })).toEqual({ row: 1, col: 13 });
  expect(d.screen({ row: 1, col: 13 })).toEqual({ row: 2, col: 4 });
  // The continuation's indent is not text: it stands for the row's first character.
  expect(d.at({ row: 2, col: 0 })).toEqual({ row: 1, col: 12 });
  // Neither is the whitespace the wrap dropped.
  expect(d.screen({ row: 1, col: 11 })).toEqual({ row: 2, col: 3 });
  expect(d.at({ row: 4, col: 0 })).toEqual({ row: 2, col: 0 });
  expect(d.screen({ row: 2, col: 0 })).toEqual({ row: 4, col: 0 });
  const line = d.line(1);
  for (const part of line.parts) for (let at = part.from; at < part.to; at++) expect(offsetInLine(line, positionInLine(line, at))).toBe(at);
  expect(positionInLine(line, line.text.length)).toEqual({ row: 3, col: 7 });
});

test("a range covers one piece per row, without indents or dropped whitespace", () => {
  const { doc: d } = sample();
  expect(d.segments({ row: 1, start: 7, end: 19 })).toEqual([{ row: 1, start: 7, end: 10 }, { row: 2, start: 3, end: 8 }, { row: 3, start: 3, end: 5 }]);
  expect(d.segments({ row: 1, start: 10, end: 12 })).toEqual([]);
  expect(lineSegments(d.line(5), 0, 3)).toEqual([{ row: 5, start: 0, end: 3 }]);
});

test("bounds are the whole lines two positions span, whichever comes first", () => {
  const { doc: d } = sample();
  const whole = [{ row: 1, col: 0 }, { row: 5, col: 2 }];
  expect(d.bounds({ row: 2, col: 5 }, { row: 5, col: 1 })).toEqual(whole);
  expect(d.bounds({ row: 5, col: 1 }, { row: 2, col: 5 })).toEqual(whole);
  expect(d.bounds({ row: 2, col: 5 }, { row: 2, col: 5 })).toEqual([{ row: 1, col: 0 }, { row: 3, col: 6 }]);
  expect(d.bounds({ row: 4, col: 0 }, { row: 4, col: 0 })).toEqual([{ row: 4, col: 0 }, { row: 4, col: 0 }]);
});

test("cells, offsets and whole characters", () => {
  const text = `a日e\u0301${FAMILY}z`;
  const family = 4, end = family + FAMILY.length;
  expect([0, 1, 2, 3, 4, 5, 6, 7, 99].map((cell) => cellToOffset(text, cell))).toEqual([0, 1, 1, 2, family, family, end, end + 1, end + 1]);
  expect([0, 1, 2, 3, family, family + 2, end, end + 1].map((at) => offsetToCell(text, at))).toEqual([0, 1, 3, 3, 4, 4, 6, 7]);
  expect(graphemeRange(text, 3)).toEqual([2, 4]);
  expect(graphemeRange(text, family + 3)).toEqual([family, end]);
  expect(graphemeRange(text, 99)).toEqual([text.length, text.length]);
  expect(graphemeRange("abc", 1)).toEqual([1, 2]);
  expect([cellToOffset("abc", 2), offsetToCell("abc", 2), cellToOffset("abc", 9)]).toEqual([2, 2, 3]);
});
