import { describe, expect, it } from "vitest";
import { spanStyle } from "@/ui/ansi";
import { statusLineSegments } from "./segments";

describe("Claude status line segments", () => {
  it("keeps the first 200 visible characters and the style of the clipped segment", () => {
    const prefix = "x".repeat(197);
    const { segments, plain } = statusLineSegments(prefix + "\x1b[1;32mabcdef\x1b[0m tail");
    expect(segments).toEqual([{ text: prefix }, { text: "abc", bold: true, fg: "var(--ansi-green)" }]);
    expect(plain).toBe(prefix + "abc");
    expect(plain).toBe(segments.map((segment) => segment.text).join(""));
  });

  it("keeps HTML markup as literal text", () => {
    const { segments, plain } = statusLineSegments("<b>x</b>");
    expect(segments).toEqual([{ text: "<b>x</b>" }]);
    expect(plain).toBe("<b>x</b>");
  });

  it("counts a letter and its combining accent as one character across styles", () => {
    const prefix = "x".repeat(199);
    const { segments, plain } = statusLineSegments(prefix + "e\x1b[32m\u0301tail");
    expect(plain).toBe(prefix + "e\u0301");
    expect(segments.at(-1)).toEqual({ text: "\u0301", fg: "var(--ansi-green)" });
  });

  it("drops the OSC 8 target and keeps the link label as text", () => {
    const { segments, plain } = statusLineSegments("see \x1b]8;;https://example.org\x1b\\docs\x1b]8;;\x1b\\");
    expect(segments).toEqual([{ text: "see docs" }]);
    expect(plain).toBe("see docs");
  });

  it.each([
    ["32", "var(--ansi-green)"],
    ["38;2;12;34;56", "rgb(12, 34, 56)"],
  ])("renders SGR %s with the console color %s", (sgr, color) => {
    const { segments, plain } = statusLineSegments("\x1b[" + sgr + "mready\x1b[0m");
    expect(segments.map((segment) => spanStyle(segment)?.color)).toEqual([color]);
    expect(plain).toBe("ready");
  });

  it("builds accessible text from the displayed segments without ANSI", () => {
    const { segments, plain } = statusLineSegments("model \x1b[32mready\x1b[0m 42%");
    expect(plain).toBe("model ready 42%");
    expect(plain).toBe(segments.map((segment) => segment.text).join(""));
  });
});
