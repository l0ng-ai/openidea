import { syntaxTree, syntaxTreeAvailable } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, expect, it, vi } from "vitest";

const python = await languages.find((mode) => mode.name === "Python")!.load();
const doc = "def total(a, b):\n    return a + b\n\n".repeat(6000);

afterEach(() => {
  vi.useRealTimers();
});

it("keeps the normal initial parse size for other languages", async () => {
  const javascript = await languages.find((mode) => mode.name === "JavaScript")!.load();
  vi.useFakeTimers();
  const state = EditorState.create({ doc: "const n = 1;\n".repeat(1000), extensions: javascript });
  expect(syntaxTreeAvailable(state, 3000)).toBe(true);
  expect(syntaxTreeAvailable(state, 8000)).toBe(false);
});

it("parses the first 8k of Python without waiting for idle work", () => {
  vi.useFakeTimers();
  const state = EditorState.create({ doc, extensions: python });
  expect(syntaxTreeAvailable(state, 8000)).toBe(true);
  expect(syntaxTree(state).length).toBeLessThan(8100);
});

it("publishes the next 16k of Python before finishing the long background parse", () => {
  vi.useFakeTimers();
  const view = new EditorView({ doc, extensions: python, parent: document.body });
  try {
    vi.advanceTimersByTime(500);
    expect(syntaxTreeAvailable(view.state, view.viewport.to + 16000)).toBe(true);
    expect(syntaxTree(view.state).length).toBeLessThan(view.viewport.to + 16100);
    vi.advanceTimersByTime(500);
    expect(syntaxTreeAvailable(view.state, view.viewport.to + 100000)).toBe(true);
  } finally {
    view.destroy();
  }
});
