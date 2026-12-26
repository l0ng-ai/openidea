import { describe, expect, it, vi } from "vitest";
import { compareLineFragments, compareLinesInner, compareWords } from "@/editor/comparison";
import { DiffTooBigError } from "@/editor/comparison/lcs";
import { hunkWords } from "./words";

vi.mock("@/editor/comparison", async (original) => {
  const comparison = await original<typeof import("@/editor/comparison")>();
  return {
    ...comparison,
    compareLineFragments: vi.fn(comparison.compareLineFragments),
    compareLinesInner: vi.fn(comparison.compareLinesInner),
  };
});

// One 4000+ character Markdown paragraph, wrapped by the editor, not by line breaks.
const sentence = "Сборщик читает очередь, проверяет подписи и складывает готовые пакеты на склад. ";
const paragraph = (middle: string) =>
  `${sentence.repeat(26)}Старый формат ${middle} поддерживается. ${sentence.repeat(26)}\n`;
const before = paragraph("все еще");
const after = paragraph("всё ещё");

const slices = (text: string, ranges: readonly { from: number; to: number }[]) =>
  ranges.map((r) => text.slice(r.from, r.to));

describe("hunkWords", () => {
  it("marks only the replaced words of a long paragraph, on both sides", () => {
    expect(before.length).toBeGreaterThan(4000);
    const words = hunkWords(before, after);
    expect(slices(before, words.old)).toEqual(["все еще"]);
    expect(slices(after, words.new)).toEqual(["всё ещё"]);
    expect(words.gaps).toEqual([]);
    expect([...words.oldLines]).toEqual([0]);
    expect([...words.newLines]).toEqual([0]);
  });

  it("marks the same words as the gutter's change popup", () => {
    const popup = compareWords(before, after, "default");
    expect(hunkWords(before, after).new).toEqual(popup.map((r) => ({ from: r.start2, to: r.end2 })));
  });

  it("leaves a gap in the current text where a word was removed", () => {
    const words = hunkWords("alpha beta gamma delta\n", "alpha gamma delta\n");
    expect(slices("alpha beta gamma delta\n", words.old).join("").trim()).toBe("beta");
    expect(words.new).toEqual([]);
    expect(words.gaps).toHaveLength(1);
    expect([...words.newLines]).toEqual([0]);
  });

  it("marks no words in a rewritten line", () => {
    const words = hunkWords("the quick brown fox jumps\n", "a slow red hen sleeps soundly\n");
    expect(words.old).toEqual([]);
    expect(words.new).toEqual([]);
    expect(words.newLines.size).toBe(0);
  });

  it("marks no words in a line over 10 000 characters", () => {
    const long = "word ".repeat(10_000);
    expect(hunkWords(`${long}one\n`, `${long}two\n`).new).toEqual([]);
  });

  it("marks no words in added or removed lines", () => {
    expect(hunkWords("", "new line\n").new).toEqual([]);
    expect(hunkWords("old line\n", "").old).toEqual([]);
  });

  it.each([
    ["lines", compareLineFragments],
    ["words", compareLinesInner],
  ])("marks no words when the comparison of %s is too big", (name, compare) => {
    vi.mocked(compare).mockImplementationOnce(() => {
      throw new DiffTooBigError();
    });
    const words = hunkWords(`${name} before\n`, `${name} after\n`);
    expect([words.old, words.new, words.gaps, words.newLines.size]).toEqual([[], [], [], 0]);
  });

  it("computes a pair of texts once", () => {
    expect(hunkWords("one two\n", "one three\n")).toBe(hunkWords("one two\n", "one three\n"));
  });
});
