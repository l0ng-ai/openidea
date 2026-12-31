import { describe, expect, it } from "vitest";
import { Compartment, EditorState, RangeSet, type Extension } from "@codemirror/state";
import { EditorView, GutterMarker, lineNumberMarkers } from "@codemirror/view";
import type { EditorSettings } from "@/platform/ipc";
import { relativeLineNumberMode, relativeLineNumbers } from "./relativeLineNumbers";
import { lineNumbersExtension } from "./setup";

function numbers(mode: string, caretLine: number): string[] {
  const settings = { appearance: { lineNumbers: true, lineNumberMode: mode } } as unknown as EditorSettings;
  const doc = "a\nb\nc\nd\ne";
  const parent = document.createElement("div");
  document.body.appendChild(parent);
  const view = new EditorView({
    parent,
    state: EditorState.create({ doc, extensions: [lineNumbersExtension(settings)] }),
  });
  view.dispatch({ selection: { anchor: view.state.doc.line(caretLine).from } });
  const out = [...view.dom.querySelectorAll<HTMLElement>(".cm-lineNumbers .cm-gutterElement")]
    .filter((e) => e.style.visibility !== "hidden")
    .map((e) => e.textContent ?? "")
    .filter((t) => t !== "");
  view.destroy();
  parent.remove();
  return out;
}

describe("relative line number mode", () => {
  const mode = (extensions: Extension[]) => relativeLineNumberMode(EditorState.create({ doc: "a\nb", extensions }));

  it("reports relative and hybrid modes, and null for absolute numbers", () => {
    expect(mode([])).toBeNull();
    expect(mode([relativeLineNumbers(false)])).toBe("relative");
    expect(mode([relativeLineNumbers(true)])).toBe("hybrid");
  });
});

describe("line number modes", () => {
  it("absolute numbers lines from 1", () => {
    expect(numbers("absolute", 3)).toEqual(["1", "2", "3", "4", "5"]);
  });
  it("relative shows distance and 0 on the caret line", () => {
    expect(numbers("relative", 3)).toEqual(["2", "1", "0", "1", "2"]);
  });
  it("hybrid keeps the absolute number on the caret line", () => {
    expect(numbers("hybrid", 3)).toEqual(["2", "1", "3", "1", "2"]);
  });

  // Breakpoint dots and other line-number markers are classes on the number's element.
  it.each(["absolute", "relative", "hybrid"])("%s numbers carry lineNumberMarkers", (mode) => {
    const marker = new (class extends GutterMarker {
      override elementClass = "marked";
    })();
    const settings = { appearance: { lineNumbers: true, lineNumberMode: mode } } as unknown as EditorSettings;
    const parent = document.createElement("div");
    document.body.appendChild(parent);
    const view = new EditorView({
      parent,
      state: EditorState.create({
        doc: "a\nb\nc",
        extensions: [lineNumbersExtension(settings), lineNumberMarkers.of(RangeSet.of([marker.range(2)]))],
      }),
    });
    const marked = [...view.dom.querySelectorAll<HTMLElement>(".cm-lineNumbers .cm-gutterElement.marked")];
    expect(marked.map((e) => e.textContent)).toEqual([mode === "absolute" ? "2" : "1"]);
    view.destroy();
    parent.remove();
  });

  // IDEA keeps breakpoints in the gutter with line numbers off.
  it("hidden line numbers keep their markers and show no numbers", () => {
    const marker = new (class extends GutterMarker {
      override elementClass = "marked";
    })();
    const settings = { appearance: { lineNumbers: false, lineNumberMode: "absolute" } } as unknown as EditorSettings;
    const parent = document.createElement("div");
    document.body.appendChild(parent);
    const view = new EditorView({
      parent,
      state: EditorState.create({
        doc: "a\nb\nc",
        extensions: [lineNumbersExtension(settings), lineNumberMarkers.of(RangeSet.of([marker.range(2)]))],
      }),
    });
    const elements = [...view.dom.querySelectorAll<HTMLElement>(".cm-lineNumbers .cm-gutterElement")].filter(
      (e) => e.style.visibility !== "hidden",
    );
    expect(elements.map((e) => [e.classList.contains("marked"), e.textContent])).toEqual([[true, ""]]);
    view.destroy();
    parent.remove();
  });

  it.each(["absolute", "relative", "hybrid"])("%s numbers give way to a marker that draws its own content", (mode) => {
    const marker = new (class extends GutterMarker {
      override toDOM() {
        return document.createTextNode("*");
      }
    })();
    const settings = { appearance: { lineNumbers: true, lineNumberMode: mode } } as unknown as EditorSettings;
    const parent = document.createElement("div");
    document.body.appendChild(parent);
    const view = new EditorView({
      parent,
      state: EditorState.create({
        doc: "a\nb\nc",
        extensions: [lineNumbersExtension(settings), lineNumberMarkers.of(RangeSet.of([marker.range(2)]))],
      }),
    });
    const texts = [...view.dom.querySelectorAll<HTMLElement>(".cm-lineNumbers .cm-gutterElement")]
      .filter((e) => e.style.visibility !== "hidden")
      .map((e) => e.textContent);
    expect(texts[1]).toBe("*");
    view.destroy();
    parent.remove();
  });

  it.each(["absolute", "relative", "hybrid"])("%s numbers drop a marker's class when it is removed", (mode) => {
    const marker = new (class extends GutterMarker {
      override elementClass = "marked";
    })();
    const markers = new Compartment();
    const settings = { appearance: { lineNumbers: true, lineNumberMode: mode } } as unknown as EditorSettings;
    const parent = document.createElement("div");
    document.body.appendChild(parent);
    const view = new EditorView({
      parent,
      state: EditorState.create({
        doc: "a\nb\nc",
        extensions: [lineNumbersExtension(settings), markers.of(lineNumberMarkers.of(RangeSet.of([marker.range(2)])))],
      }),
    });
    const marked = () => view.dom.querySelectorAll(".cm-lineNumbers .cm-gutterElement.marked").length;
    expect(marked()).toBe(1);
    view.dispatch({ effects: markers.reconfigure([]) });
    expect(marked()).toBe(0);
    view.destroy();
    parent.remove();
  });
});
