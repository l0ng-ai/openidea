import { afterEach, describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { EditorDocContext } from "@/editor/api";
import { markdownSupport } from "@/editor/core/cm/markdown";
import { lspDoc } from "../../lsp";
import { ensureLanguageSemantics, languageSemantics } from "../languages";

const views: EditorView[] = [];

await ensureLanguageSemantics("markdown");

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
});

/** `marked` with the caret at `|`, or the text between two of them selected. */
function mount(marked: string, readOnly = false) {
  const [before, selected, after] = marked.split("|") as [string, string, string?];
  const ctx: EditorDocContext = { doc: 3, path: "/p/a.md", language: "markdown", uiMode: "Markdown", readOnly };
  const state = EditorState.create({
    doc: before + selected + (after ?? ""),
    selection: { anchor: before.length, head: before.length + (after === undefined ? 0 : selected.length) },
    extensions: [lspDoc.of(ctx), markdownSupport(() => null)],
  });
  const view = new EditorView({ state });
  views.push(view);
  return view;
}

const intentions = (view: EditorView) =>
  (languageSemantics("markdown")?.intentions?.(view) ?? []).filter((i) => i.id === "markdown.fixListNumbering");

/** The text after the fix, or null when it is not offered. */
function fix(marked: string): string | null {
  const view = mount(marked);
  const [intention, ...others] = intentions(view);
  expect(others).toEqual([]);
  if (!intention) return null;
  expect(intention.label).toBe("Fix list item numbering");
  void intention.run();
  return view.state.doc.toString();
}

describe("Markdown Fix list item numbering", () => {
  it("numbers the items one after another", () => {
    expect(fix("1. a\n2. b\n2. |c\n4. d\n")).toBe("1. a\n2. b\n3. c\n4. d\n");
    expect(fix("2) a\n1) b\n\n   more|\n\n3) c")).toBe("1) a\n2) b\n\n   more\n\n3) c");
    expect(fix("|5. a\n6. b")).toBe("1. a\n2. b");
    expect(fix("0. a\n0. b\n2. c|")).toBe("0. a\n1. b\n2. c");
  });

  it("leaves lists that count up or repeat one number", () => {
    for (const text of ["|1. a\n2. b", "|0. a\n1. b", "|1. a\n1. b\n1. c", "|01. a\n02. b", "|- a\n- b", "|text", "|"])
      expect(fix(text), text).toBeNull();
  });

  it("continues the list before it", () => {
    expect(fix("1. a\n2. b\n\n```\ncode\n```\n\n3. c\n4. d|")).toBeNull();
    expect(fix("1. a\n2. b\n\ntext\n\n3. c\n5. d|")).toBe("1. a\n2. b\n\ntext\n\n3. c\n4. d");
    expect(fix("1. a\n2. b\n\ntext\n\n4. c\n5. d|")).toBe("1. a\n2. b\n\ntext\n\n1. c\n2. d");
  });

  it("changes only the list at the caret, or the nearest wrong one around it", () => {
    const text = (caret: string) =>
      `1. a\n   1. x\n   3. y${caret === "inner" ? "|" : ""}\n3. b${caret === "outer" ? "|" : ""}`;
    expect(fix(text("inner"))).toBe("1. a\n   1. x\n   2. y\n3. b");
    expect(fix(text("outer"))).toBe("1. a\n   1. x\n   3. y\n2. b");
    expect(fix("1. a\n |  1. x\n   3. y")).toBe("1. a\n   1. x\n   2. y");
    expect(fix("1. a\n3. b\n   - |x")).toBe("1. a\n2. b\n   - x");
  });

  it("moves the lines below an item with its text", () => {
    const nine = Array.from({ length: 9 }, (_, i) => `${i + 1}. i\n`).join("");
    expect(fix(`${nine}9. |a\nlazy\n   b\n\n   - c\n     d\n\n   \`\`\`\n     e\n   \`\`\``)).toBe(
      `${nine}10. a\nlazy\n    b\n\n    - c\n      d\n\n    \`\`\`\n      e\n    \`\`\``,
    );
    expect(fix("1. a\n10. |b\n    c\n    - d")).toBe("1. a\n2. b\n   c\n   - d");
    expect(fix("1. a\n10. |b\n\t- c\n\n\t\t  d")).toBe("1. a\n2. b\n   - c\n\n\t\t d");
    expect(fix("1.\ta\n10.\t|b\n\tc")).toBe("1.\ta\n2.\tb\n\tc");
    expect(fix("> 1. a\n> 10. |b\n>     c")).toBe("> 1. a\n> 2. b\n>    c");
  });

  it("continues a list that repeats one number", () => {
    expect(fix("1. a\n1. b\n1. c\n\ntext\n\n4. d|\n5. e")).toBeNull();
  });

  it("keeps leading zeros", () => {
    expect(fix("01. a\n02. b\n02. c|\n    d")).toBe("01. a\n02. b\n03. c\n    d");
  });

  it("never deletes text", () => {
    expect(fix("1. a\n100. |b\n    > quoted")).toBe("1. a\n2. b\n    > quoted");
    expect(fix("1. a\n100. |b\n    >c\nd")).toBe("1. a\n2. b\n    >c\nd");
  });

  it("keeps the tabs of code", () => {
    expect(fix("1. a\n10. |b\n\n    ```\n    \techo\n    ```")).toBe("1. a\n2. b\n\n   ```\n   \techo\n   ```");
    expect(fix("1. a\n10. |b\n\t```\n\t\techo\n\t```")).toBe("1. a\n2. b\n   ```\n   \techo\n   ```");
  });

  it("keeps an indented code block", () => {
    expect(fix("1. a\n10. |b\n\n\t\tcode\n\t\t\tmore")).toBe("1. a\n2. b\n\n\t   code\n\t   \tmore");
  });

  it("moves the text of a nested item that has a tab after its marker", () => {
    expect(fix("1. a\n10. |b\n    -\tc\n\n        d")).toBe("1. a\n2. b\n   -   c\n\n       d");
  });

  it("measures the indentation from the quote mark of each line", () => {
    const eight = Array.from({ length: 8 }, (_, i) => `> ${i + 1}. i\n`).join("");
    expect(fix(`${eight}> 9. a\n  > 9. |b\n>    - c`)).toBe(`${eight}> 9. a\n  > 10. b\n>     - c`);
  });

  it("is not offered when a narrower number would take in the line after the item", () => {
    expect(fix("1. a\n10. |b\n   11. c")).toBeNull();
    expect(fix("1. a\n10. |b\n\n   c")).toBeNull();
  });

  it("is not offered on a number in an item's text, in code, on a selection or in a read-only file", () => {
    for (const text of ["- 2. |a", "1. 3. |a", "```\n1. a\n3. |b\n```", "1. a\n|3. b|"])
      expect(fix(text), text).toBeNull();
    expect(intentions(mount("1. a\n3. |b", true))).toEqual([]);
  });

  it("keeps the caret on its text", () => {
    const view = mount("1. a\n10. b\n    c|d");
    void intentions(view)[0]!.run();
    expect(view.state.sliceDoc(0, view.state.selection.main.head)).toBe("1. a\n2. b\n   c");
  });
});
