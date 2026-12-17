import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { LOG_MAX_CHARS, LOG_MAX_LINES, boundedAppend } from "./logAppend";

/** The bound applied to the whole text: the result the incremental changes must match. */
function bounded(text: string): string {
  let result = text.slice(-LOG_MAX_CHARS);
  if (/^[\uDC00-\uDFFF]/.test(result)) result = result.slice(1);
  const lines = result.split("\n");
  if (lines.length > LOG_MAX_LINES) result = lines.slice(-LOG_MAX_LINES).join("\n");
  return result;
}

function append(state: EditorState, text: string, keep = true): EditorState {
  return state.update({ changes: boundedAppend(state, text, keep) }).state;
}

describe("boundedAppend", () => {
  it("appends without touching the retained output", () => {
    const state = EditorState.create({ doc: "a\nb" });
    const tr = state.update({ changes: boundedAppend(state, "\nc") });
    expect(tr.state.doc.toString()).toBe("a\nb\nc");
    tr.changes.iterChangedRanges((fromA, toA) => expect([fromA, toA]).toEqual([3, 3]));
  });

  it("replaces a placeholder when nothing is kept", () => {
    expect(append(EditorState.create({ doc: "Waiting for output…" }), "INFO up", false).doc.toString()).toBe("INFO up");
  });

  it("bounds newline-free output and retained lines", () => {
    expect(append(EditorState.create({ doc: "x".repeat(LOG_MAX_CHARS) }), "yy").doc.length).toBe(LOG_MAX_CHARS);
    expect(append(EditorState.create(), "x".repeat(2 << 20)).doc.length).toBe(LOG_MAX_CHARS);
    expect(append(EditorState.create(), "😀" + "x".repeat(LOG_MAX_CHARS - 1)).doc.toString()).toBe(
      "x".repeat(LOG_MAX_CHARS - 1),
    );
    const lines = Array.from({ length: 6000 }, (_, i) => `${i}`);
    const doc = append(EditorState.create(), lines.join("\n")).doc;
    expect(doc.lines).toBe(LOG_MAX_LINES);
    expect(doc.line(1).text).toBe("1000");
  });

  it("matches bounding the whole text after every chunk", () => {
    let seed = 7;
    const random = (n: number) => ((seed = (seed * 1103515245 + 12345) % 2 ** 31), seed % n);
    let state = EditorState.create();
    let expected = "";
    for (let i = 0; i < 300; i++) {
      const line = random(4) === 0 ? "😀".repeat(random(2000)) : "x".repeat(random(9000));
      const chunk = Array.from({ length: 1 + random(60) }, () => line.slice(0, random(line.length + 1))).join("\n");
      state = append(state, chunk);
      expected = bounded(expected + chunk);
      expect(state.doc.length).toBe(expected.length);
    }
    expect(state.doc.toString()).toBe(expected);
  });
});
