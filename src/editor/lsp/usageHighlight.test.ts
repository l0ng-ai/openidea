import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState, StateEffect } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { codeFolding, foldEffect, unfoldEffect } from "@codemirror/language";
import type { Highlight, IdeError, Range } from "@/bindings";

type R<T> = Promise<{ status: "ok"; data: T } | { status: "error"; error: IdeError }>;
const ok = <T>(data: T) => Promise.resolve({ status: "ok" as const, data });

const cmd = {
  lspHover: vi.fn((): R<unknown> => ok(null)),
  lspDocumentLinks: vi.fn(() => ok([])),
  cancelRequest: vi.fn(() => ok(null)),
  lspDocumentHighlights: vi.fn((): R<Highlight[]> => ok([])),
};

vi.mock("@/platform/ipc", async (orig) => {
  const actual = await orig<typeof import("@/platform/ipc")>();
  return { ...actual, isTauri: () => true, commands: { ...actual.commands, ...cmd } };
});

const { navigationExtension, highlightUsages } = await import("./navigation");
const { lspDoc } = await import("./lsp");
const { scrollbarMarks } = await import("@/editor/api");

const range = (line: number, col: number, endLine: number, endCol: number): Range => ({
  start: { line, col },
  end: { line: endLine, col: endCol },
});

// 0: int f() {          4: }
// 1:     return a      5: int g(String a) {
// 2:         .b()      6:     return a;
// 3:         .c();     7: }
const DOC = "int f() {\n    return a\n        .b()\n        .c();\n}\nint g(String a) {\n    return a;\n}";

const views: EditorView[] = [];
function editor(anchor = 0) {
  const view = new EditorView({
    state: EditorState.create({
      doc: DOC,
      selection: { anchor },
      extensions: [
        lspDoc.of({ doc: 7, path: "/p/A.java", language: "java", uiMode: null, readOnly: false }),
        navigationExtension(),
      ],
    }),
    parent: document.body,
  });
  views.push(view);
  return view;
}
const lines = (v: EditorView) => [...v.contentDOM.querySelectorAll<HTMLElement>(".cm-line")];
const at = (line: number, col: number) => DOC.split("\n").slice(0, line).join("\n").length + (line ? 1 : 0) + col;
const click = (v: EditorView, pos: number) => v.dispatch({ selection: { anchor: pos }, userEvent: "select.pointer" });

beforeEach(() => {
  cmd.lspDocumentHighlights.mockReset().mockImplementation(() => ok([]));
});
afterEach(() => views.splice(0).forEach((v) => v.destroy()));

describe("highlights of the element at the caret", () => {
  it("marks every usage in the scrollbar's overview lane, writes in their own colour (#9090)", async () => {
    cmd.lspDocumentHighlights.mockImplementation(() =>
      ok([
        { range: range(5, 13, 5, 14), kind: "write" },
        { range: range(6, 11, 6, 12), kind: "read" },
      ]),
    );
    const v = editor(at(6, 11));
    highlightUsages(v);
    await vi.waitFor(() => expect(v.state.facet(scrollbarMarks)).toHaveLength(2));
    expect(v.state.facet(scrollbarMarks)).toEqual([
      { from: at(5, 13), to: at(5, 14), color: "var(--identifier-under-caret-write-stripe)" },
      { from: at(6, 11), to: at(6, 12), color: "var(--identifier-under-caret-stripe)" },
    ]);
  });

  it("paints a highlight over several lines as one block, as IDEA paints a text range", async () => {
    cmd.lspDocumentHighlights.mockImplementation(() => ok([{ range: range(1, 4, 3, 13), kind: "text" }]));
    const v = editor(at(1, 4));
    highlightUsages(v);
    await vi.waitFor(() => expect(lines(v)[1]!.classList.contains("cm-lsp-occurrence-tail")).toBe(true));
    // From `return` (column 4) to the right edge, the whole middle line, the last line up to `;`.
    expect(lines(v)[1]!.style.getPropertyValue("--lsp-occurrence-from")).toBe(
      "calc(2.5px + calc(4 * 1ch + 4 * var(--openidea-editor-letter-spacing, 0px)))",
    );
    expect(lines(v)[2]!.classList.contains("cm-lsp-occurrence")).toBe(true);
    const last = lines(v)[3]!.querySelector(".cm-lsp-occurrence")!;
    expect(last.textContent).toBe("        .c();");
    expect(lines(v)[0]!.className).not.toContain("cm-lsp-occurrence");
    expect(lines(v)[4]!.className).not.toContain("cm-lsp-occurrence");
  });

  it.each([
    ["text", ""],
    ["write", "-write"],
  ] as const)(
    "marks exactly the text of a %s highlight over several lines for its foreground",
    async (kind, suffix) => {
      cmd.lspDocumentHighlights.mockImplementation(() => ok([{ range: range(1, 4, 3, 13), kind }]));
      const v = editor(at(1, 4));
      highlightUsages(v);
      await vi.waitFor(() => expect(v.contentDOM.querySelector(".cm-lsp-occurrence-text")).not.toBeNull());
      const text = (line: number) =>
        [...lines(v)[line]!.querySelectorAll(`.cm-lsp-occurrence-text${suffix}`)].map((e) => e.textContent).join("");
      // Not the indent before the start column; the last line is the highlight's own mark.
      expect(text(1)).toBe("return a");
      expect(text(2)).toBe("        .b()");
      expect(text(3)).toBe("");
      expect(lines(v)[3]!.querySelector(`span.cm-lsp-occurrence${suffix}`)?.textContent).toBe("        .c();");
    },
  );

  it("colours a fold's placeholder when a usage is inside it, the write colour for a write", async () => {
    cmd.lspDocumentHighlights.mockImplementation(() =>
      ok([
        { range: range(5, 13, 5, 14), kind: "write" },
        { range: range(6, 11, 6, 12), kind: "read" },
      ]),
    );
    const v = editor(at(5, 13));
    v.dispatch({ effects: StateEffect.appendConfig.of(codeFolding()) });
    const body = { from: at(5, 17), to: at(7, 0) - 1 };
    v.dispatch({ effects: foldEffect.of(body) });
    highlightUsages(v);
    const placeholder = () => v.contentDOM.querySelector(".cm-foldPlaceholder");
    await vi.waitFor(() => expect(placeholder()?.classList.contains("cm-lsp-fold-occurrence")).toBe(true));
    // Only the read is inside the fold (the write is the parameter before it).
    expect(placeholder()?.classList.contains("cm-lsp-fold-occurrence-write")).toBe(false);
    v.dispatch({ effects: unfoldEffect.of(body) });
    expect(placeholder()).toBeNull();
    // A fold over the write too takes the write colour.
    v.dispatch({ effects: foldEffect.of({ from: at(5, 6), to: at(7, 0) - 1 }) });
    await vi.waitFor(() => expect(placeholder()?.classList.contains("cm-lsp-fold-occurrence-write")).toBe(true));
  });

  it("keeps a single-line highlight on its text", async () => {
    cmd.lspDocumentHighlights.mockImplementation(() => ok([{ range: range(6, 11, 6, 12), kind: "read" }]));
    const v = editor(at(6, 11));
    highlightUsages(v);
    await vi.waitFor(() => expect(v.contentDOM.querySelectorAll(".cm-lsp-occurrence-read")).toHaveLength(1));
    expect(lines(v)[6]!.classList.contains("cm-lsp-occurrence")).toBe(false);
  });

  it("asks at once after a click, and after a pause for keyboard moves", async () => {
    const v = editor(0);
    click(v, at(6, 11));
    await vi.waitFor(() => expect(cmd.lspDocumentHighlights).toHaveBeenCalledTimes(1));
    v.dispatch({ selection: { anchor: at(6, 4) }, userEvent: "select" });
    await new Promise((r) => setTimeout(r, 20));
    expect(cmd.lspDocumentHighlights).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(cmd.lspDocumentHighlights).toHaveBeenCalledTimes(2));
  });

  it("shows the usages found before at once when the caret comes back to one", async () => {
    const a = [
      { range: range(5, 13, 5, 14), kind: "write" as const },
      { range: range(6, 11, 6, 12), kind: "read" as const },
    ];
    cmd.lspDocumentHighlights.mockImplementationOnce(() => ok(a));
    const v = editor(0);
    click(v, at(6, 11));
    await vi.waitFor(() => expect(v.contentDOM.querySelectorAll(".cm-lsp-occurrence")).toHaveLength(2));
    click(v, at(1, 4));
    await vi.waitFor(() => expect(v.contentDOM.querySelectorAll(".cm-lsp-occurrence")).toHaveLength(0));
    // The server is slow now: the remembered usages of `a` show without waiting for it.
    cmd.lspDocumentHighlights.mockImplementation(() => new Promise(() => {}));
    click(v, at(5, 13));
    await vi.waitFor(() => expect(v.contentDOM.querySelectorAll(".cm-lsp-occurrence")).toHaveLength(2));
  });

  it("keeps the usages shown when a later empty answer arrives for the same caret position (#13466)", async () => {
    cmd.lspDocumentHighlights
      .mockImplementationOnce(() =>
        ok([
          { range: range(5, 13, 5, 14), kind: "write" },
          { range: range(6, 11, 6, 12), kind: "read" },
        ]),
      )
      .mockImplementation(() => ok([]));
    const v = editor(0);
    click(v, at(6, 11));
    await vi.waitFor(() => expect(v.contentDOM.querySelectorAll(".cm-lsp-occurrence")).toHaveLength(2));
    // The caret stays on the usage and the language server answers empty a moment later: the marks remain.
    click(v, at(6, 11));
    await vi.waitFor(() => expect(cmd.lspDocumentHighlights).toHaveBeenCalledTimes(2));
    await new Promise((r) => setTimeout(r, 150));
    expect(v.contentDOM.querySelectorAll(".cm-lsp-occurrence")).toHaveLength(2);
    // Moving to a position without usages still clears them.
    click(v, at(1, 4));
    await vi.waitFor(() => expect(v.contentDOM.querySelectorAll(".cm-lsp-occurrence")).toHaveLength(0));
  });

  it("applies the LSP answer only after the pointer is released, so the line DOM is not repainted mid-press (#13716)", async () => {
    cmd.lspDocumentHighlights.mockImplementation(() =>
      ok([
        { range: range(5, 13, 5, 14), kind: "write" },
        { range: range(6, 11, 6, 12), kind: "read" },
      ]),
    );
    const v = editor(0);
    // A native click: the pointer goes down first, then CodeMirror moves the caret.
    v.contentDOM.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0 }));
    click(v, at(6, 11));
    await vi.waitFor(() => expect(cmd.lspDocumentHighlights).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 30));
    // The answer has arrived, but the DOM under the pressed pointer is left alone.
    expect(v.contentDOM.querySelectorAll(".cm-lsp-occurrence")).toHaveLength(0);
    expect(v.state.selection.main.head).toBe(at(6, 11));
    document.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, button: 0 }));
    await vi.waitFor(() => expect(v.contentDOM.querySelectorAll(".cm-lsp-occurrence")).toHaveLength(2));
    expect(v.state.selection.main.head).toBe(at(6, 11));
  });

  it("holds the remembered usages preview until the pointer is released", async () => {
    const a = [
      { range: range(5, 13, 5, 14), kind: "write" as const },
      { range: range(6, 11, 6, 12), kind: "read" as const },
    ];
    cmd.lspDocumentHighlights.mockImplementationOnce(() => ok(a));
    const v = editor(0);
    click(v, at(6, 11));
    await vi.waitFor(() => expect(v.contentDOM.querySelectorAll(".cm-lsp-occurrence")).toHaveLength(2));
    click(v, at(1, 4));
    await vi.waitFor(() => expect(v.contentDOM.querySelectorAll(".cm-lsp-occurrence")).toHaveLength(0));
    // The server is slow now: only the cached preview could repaint the line DOM mid-press.
    cmd.lspDocumentHighlights.mockImplementation(() => new Promise(() => {}));
    v.contentDOM.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0 }));
    click(v, at(5, 13));
    await new Promise((r) => setTimeout(r, 30));
    expect(v.contentDOM.querySelectorAll(".cm-lsp-occurrence")).toHaveLength(0);
    document.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, button: 0 }));
    await vi.waitFor(() => expect(v.contentDOM.querySelectorAll(".cm-lsp-occurrence")).toHaveLength(2));
  });

  it("drops the answer when the caret moved again before the pointer was released", async () => {
    cmd.lspDocumentHighlights
      .mockImplementationOnce(() => ok([{ range: range(6, 11, 6, 12), kind: "read" }]))
      .mockImplementation(() => ok([]));
    const v = editor(0);
    v.contentDOM.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0 }));
    click(v, at(6, 11));
    await vi.waitFor(() => expect(cmd.lspDocumentHighlights).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 30));
    // The caret is somewhere else by the time the click finishes (a drag, a selection sync).
    v.dispatch({ selection: { anchor: at(1, 4) }, userEvent: "select" });
    document.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, button: 0 }));
    await new Promise((r) => setTimeout(r, 60));
    expect(v.contentDOM.querySelectorAll(".cm-lsp-occurrence")).toHaveLength(0);
  });

  it("drops a pending answer when the editor goes away while the pointer is down", async () => {
    cmd.lspDocumentHighlights.mockImplementation(() => ok([{ range: range(6, 11, 6, 12), kind: "read" }]));
    const v = editor(0);
    v.contentDOM.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0 }));
    click(v, at(6, 11));
    await vi.waitFor(() => expect(cmd.lspDocumentHighlights).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 30));
    const dispatch = vi.spyOn(v, "dispatch");
    v.destroy();
    document.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, button: 0 }));
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("flushes a pending answer when the window loses focus", async () => {
    cmd.lspDocumentHighlights.mockImplementation(() => ok([{ range: range(6, 11, 6, 12), kind: "read" }]));
    const v = editor(0);
    v.contentDOM.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0 }));
    click(v, at(6, 11));
    await vi.waitFor(() => expect(cmd.lspDocumentHighlights).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 30));
    expect(v.contentDOM.querySelectorAll(".cm-lsp-occurrence")).toHaveLength(0);
    window.dispatchEvent(new Event("blur"));
    await vi.waitFor(() => expect(v.contentDOM.querySelectorAll(".cm-lsp-occurrence")).toHaveLength(1));
  });

  it("forgets them after an edit", async () => {
    cmd.lspDocumentHighlights.mockImplementationOnce(() => ok([{ range: range(6, 11, 6, 12), kind: "read" }]));
    const v = editor(0);
    click(v, at(6, 11));
    await vi.waitFor(() => expect(v.contentDOM.querySelectorAll(".cm-lsp-occurrence")).toHaveLength(1));
    v.dispatch({ changes: { from: 0, insert: "\n" } });
    click(v, 0);
    await vi.waitFor(() => expect(v.contentDOM.querySelectorAll(".cm-lsp-occurrence")).toHaveLength(0));
    // Back on `a` with a slow server: the results of the document before the edit are not reused.
    cmd.lspDocumentHighlights.mockImplementation(() => new Promise(() => {}));
    click(v, at(6, 11) + 1);
    await vi.waitFor(() => expect(cmd.lspDocumentHighlights).toHaveBeenCalledTimes(2));
    await new Promise((r) => setTimeout(r, 20));
    expect(v.contentDOM.querySelectorAll(".cm-lsp-occurrence")).toHaveLength(0);
  });

  it("makes no request and clears the marks when the caret moves into whitespace", async () => {
    cmd.lspDocumentHighlights.mockImplementationOnce(() => ok([{ range: range(6, 11, 6, 12), kind: "read" }]));
    const v = editor(0);
    click(v, at(6, 11));
    await vi.waitFor(() => expect(v.contentDOM.querySelectorAll(".cm-lsp-occurrence")).toHaveLength(1));
    // Indentation at the start of a line: no word before or after the caret.
    v.dispatch({ selection: { anchor: at(1, 0) }, userEvent: "select" });
    await vi.waitFor(() => expect(v.contentDOM.querySelectorAll(".cm-lsp-occurrence")).toHaveLength(0));
    await new Promise((r) => setTimeout(r, 150));
    expect(cmd.lspDocumentHighlights).toHaveBeenCalledTimes(1);
    // Directly after `{`: a server may have highlights for punctuation.
    v.dispatch({ selection: { anchor: at(0, 9) }, userEvent: "select" });
    await vi.waitFor(() => expect(cmd.lspDocumentHighlights).toHaveBeenCalledTimes(2));
  });

  it("still requests highlights on and directly after an identifier", async () => {
    const v = editor(0);
    click(v, at(6, 11));
    await vi.waitFor(() => expect(cmd.lspDocumentHighlights).toHaveBeenCalledTimes(1));
    // Directly after `a`, before the `;`.
    click(v, at(6, 12));
    await vi.waitFor(() => expect(cmd.lspDocumentHighlights).toHaveBeenCalledTimes(2));
    // A keyboard move onto `return` goes through the debounce.
    v.dispatch({ selection: { anchor: at(6, 4) }, userEvent: "select" });
    await vi.waitFor(() => expect(cmd.lspDocumentHighlights).toHaveBeenCalledTimes(3));
  });

  it("makes no request when clicking in whitespace", async () => {
    const v = editor(0);
    click(v, at(1, 0));
    click(v, at(2, 4));
    await new Promise((r) => setTimeout(r, 150));
    expect(cmd.lspDocumentHighlights).not.toHaveBeenCalled();
  });
});
