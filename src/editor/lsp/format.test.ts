import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Compartment, EditorSelection, EditorState, Text, Transaction } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { history, undo } from "@codemirror/commands";
import { java } from "@codemirror/lang-java";
import { _saveParticipants, CONTRIBUTED_FORMAT, type BlockFormatContext } from "@/editor/api";
import { joinBraceReformat } from "@/editor/core/cm/reformatOnBrace";
import { useProject } from "@/platform/project";
import type { Settings } from "@/bindings";
import {
  formatExcluded,
  guardFormatChanges,
  guardTextEdits,
  protectedRegions,
  type FormatGuardOptions,
} from "@/platform/formatGuard";
import { indentExtension } from "@/editor/core/cm/setup";
import { commands, IpcError } from "@/platform/ipc";
import type { TextEdit } from "@/bindings";
import {
  dedentsToColumnZero,
  formatAsFile,
  formatBlockRange,
  formatDocument,
  formatOptionsOf,
  formattedLines,
  reformatCode,
} from "./format";
import { setReformatChangedTextOnly } from "./reformatScope";
import { formatsOnSave, registerFormatOnSave, ruffFixesOnSave } from "./actions";
import * as lsp from "./lsp";
import { setInvokeRoute } from "@/platform/tauriCore";
import { useLspPopup } from "./popupStore";
import * as popupStore from "./popupStore";

const ruffFix = vi.hoisted(() => vi.fn());
const lineHunks = vi.hoisted(() => vi.fn());
vi.mock("@/platform/ipc", async (original) => {
  const real = await original<typeof import("@/platform/ipc")>();
  return {
    ...real,
    commands: {
      ...real.commands,
      ruffFix: (...args: unknown[]) => ruffFix(...args),
      vcsLineHunks: (...args: unknown[]) => lineHunks(...args),
    },
  };
});

describe("formatOptionsOf", () => {
  const stateWith = (...args: Parameters<typeof indentExtension>) =>
    EditorState.create({ extensions: indentExtension(...args) });

  it("asks for the Code Style override, not the indent detected in the file", () => {
    // Code Style › Java: tab character, tab size 1; the file was indented with 4 spaces.
    const state = stateWith({ tabSize: 4, insertSpaces: true }, { tabSize: 1, insertSpaces: false, indentSize: 1 });
    expect(formatOptionsOf(state)).toEqual({ tabSize: 1, insertSpaces: false });
  });

  it("sends the tab size with tabs and the indent size with spaces", () => {
    const editor = { tabSize: 8, insertSpaces: true };
    expect(formatOptionsOf(stateWith(editor, { tabSize: 4, insertSpaces: false, indentSize: 2 }))).toEqual({
      tabSize: 4,
      insertSpaces: false,
    });
    expect(formatOptionsOf(stateWith(editor, { tabSize: 4, insertSpaces: true, indentSize: 2 }))).toEqual({
      tabSize: 2,
      insertSpaces: true,
    });
  });

  it("keeps the editor's indent without an override", () => {
    expect(formatOptionsOf(stateWith({ tabSize: 4, insertSpaces: true, indentSize: 2 }))).toEqual({
      tabSize: 2,
      insertSpaces: true,
    });
    expect(formatOptionsOf(stateWith({ tabSize: 3, insertSpaces: false }))).toEqual({
      tabSize: 3,
      insertSpaces: false,
    });
  });
});

describe("formattedLines", () => {
  const doc = Text.of(["fn  main(){", "let x=1;", "}", "", "fn other() {}"]);
  const lineStart = (n: number) => doc.line(n).from;

  it("counts the lines of the result the changes touched", () => {
    expect(
      formattedLines(doc, [
        { from: lineStart(1) + 2, to: lineStart(1) + 4, insert: " " },
        { from: lineStart(1) + 10, to: lineStart(1) + 10, insert: " " },
        { from: lineStart(2), to: lineStart(2), insert: "    " },
      ]),
    ).toBe(2);
  });

  it("numbers lines as in the new text when a change adds lines", () => {
    // `{}` split over two lines, then a change on (old) line 5 = new line 6.
    expect(
      formattedLines(doc, [
        { from: lineStart(5) + 11, to: lineStart(5) + 12, insert: "{\n" },
        { from: lineStart(1), to: lineStart(1) + 1, insert: "f" },
      ]),
    ).toBe(3);
  });
});

describe("Reformat File with Rearrange entries", () => {
  afterEach(() => {
    useLspPopup.setState({ popup: null });
  });

  it("optimizes imports, rearranges a Java whole file and then formats it", async () => {
    const view = new EditorView({
      state: EditorState.create({
        doc: "class A {}\n",
        extensions: [lsp.lspDoc.of({ doc: 1, path: "/p/A.java", language: "java", uiMode: null, readOnly: false })],
      }),
    });
    const calls: string[] = [];
    const optimizeImports = vi.fn(async () => {
      calls.push("imports");
    });
    const rearrange = vi.fn(async () => {
      calls.push("rearrange");
    });
    const formatting = vi.spyOn(commands, "lspFormat").mockImplementation(async () => {
      calls.push("format");
      return { status: "ok", data: [] };
    });
    try {
      setInvokeRoute(async (cmd) => {
        if (cmd === "vcs_line_hunks") return { status: "error", error: { kind: "unavailable", message: "no VCS" } };
        throw new Error(`Unexpected invoke ${cmd}`);
      });
      const reformatDialog = vi.spyOn(await import("./format"), "reformatDialog");
      await reformatDialog(view, { optimizeImports, rearrange });
      expect(reformatDialog).toHaveBeenCalled();
      const requested = popupStore.useLspPopup.getState().popup;
      if (requested?.kind !== "reformat") throw new Error("Reformat File did not open");
      expect(requested.canRearrange).toBe(true);
      requested.onRun({ selectionOnly: false, changedTextOnly: false, optimizeImports: true, rearrange: true });
      await vi.waitFor(() => expect(formatting).toHaveBeenCalled());
      expect(calls).toEqual(["imports", "rearrange", "format"]);
    } finally {
      setInvokeRoute(null);
      view.destroy();
      formatting.mockRestore();
    }
  });
});

describe("formatter markers and Do not format", () => {
  const on: FormatGuardOptions = {
    doNotFormat: [],
    formatterTagsEnabled: true,
    formatterOffTag: "@formatter:off",
    formatterOnTag: "@formatter:on",
    formatterTagsRegexp: false,
  };
  const lines = ["a  =  1", "// @formatter:off", "b  =  2", "// @formatter:on", "c  =  3"];
  const text = lines.join("\n");
  const at = (line: number, col = 0) => lines.slice(0, line).join("\n").length + (line ? 1 : 0) + col;
  const apply = (t: string, cs: readonly { from: number; to: number; insert: string }[]) =>
    [...cs].sort((x, y) => y.from - x.from).reduce((s, c) => s.slice(0, c.from) + c.insert + s.slice(c.to), t);
  const formatted = ["a = 1", "// @formatter:off", "b = 2", "// @formatter:on", "c = 3"].join("\n");
  const expected = ["a = 1", "// @formatter:off", "b  =  2", "// @formatter:on", "c = 3"].join("\n");

  it("finds the regions between markers in comments", () => {
    expect(protectedRegions(text, on)).toEqual([{ from: at(1), to: at(3, "// @formatter:on".length) }]);
    expect(protectedRegions(text, { ...on, formatterTagsEnabled: false })).toEqual([]);
    expect(protectedRegions('s = "@formatter:off"\nx', on)).toEqual([]);
    // Without an on marker the region runs to the end.
    expect(protectedRegions("x\n# @formatter:off\ny", on)).toEqual([{ from: 2, to: 20 }]);
    const regexp = { ...on, formatterOffTag: "fmt:\\s*off", formatterOnTag: "fmt:\\s*on", formatterTagsRegexp: true };
    expect(protectedRegions("// fmt: off\nx\n// fmt:on", regexp)).toEqual([{ from: 0, to: 23 }]);
  });

  it("drops edits inside a region and keeps the others", () => {
    const changes = [
      { from: at(0, 1), to: at(0, 3), insert: " " },
      { from: at(2, 1), to: at(2, 3), insert: " " },
      { from: at(4, 1), to: at(4, 3), insert: " " },
    ];
    expect(apply(text, guardFormatChanges(text, changes, on))).toBe(
      ["a =  1", "// @formatter:off", "b  =  2", "// @formatter:on", "c =  3"].join("\n"),
    );
    expect(guardFormatChanges(text, changes, { ...on, formatterTagsEnabled: false })).toEqual(changes);
  });

  it("splits a whole-file replacement around the regions", () => {
    expect(apply(text, guardFormatChanges(text, [{ from: 0, to: text.length, insert: formatted }], on))).toBe(expected);
    const edits = guardTextEdits(
      text,
      [{ range: { start: { line: 0, col: 0 }, end: { line: 4, col: 7 } }, new_text: formatted }],
      on,
    );
    const asChanges = edits.map((e) => ({
      from: at(e.range.start.line, e.range.start.col),
      to: at(e.range.end.line, e.range.end.col),
      insert: e.new_text,
    }));
    expect(apply(text, asChanges)).toBe(expected);
  });

  it("matches Do not format globs against names and project paths", () => {
    const globs = ["*.min.js", "generated", "src/vendor/**", "docs/"];
    expect(formatExcluded("/p/web/app.min.js", "/p", globs)).toBe(true);
    expect(formatExcluded("/p/a/generated/x.ts", "/p", globs)).toBe(true);
    expect(formatExcluded("/p/src/vendor/lib/x.ts", "/p", globs)).toBe(true);
    expect(formatExcluded("/p/docs/a.md", "/p", globs)).toBe(true);
    expect(formatExcluded("/p/src/app.js", "/p", globs)).toBe(false);
    expect(formatExcluded("/p/other/docs.md", "/p", globs)).toBe(false);
  });
});

describe("dedentsToColumnZero", () => {
  it("spots range formatting done without the surrounding code", () => {
    expect(dedentsToColumnZero("\n    override fun f() { }\n", "\noverride fun f() {}\n")).toBe(true);
    expect(dedentsToColumnZero("\n\tfun f() {\n\t}\n", "\n    fun f() {\n    }\n")).toBe(false);
    expect(dedentsToColumnZero("fun f() {}\n", "fun f() { }\n")).toBe(false);
  });
});

describe("format on save provider isolation", () => {
  it("does not enable contributed formatters when only Prettier save is enabled", async () => {
    const previous = useProject.getState();
    const formatter = vi.fn(() => [{ from: 0, to: 6, insert: "SELECT" }]);
    const view = new EditorView({
      state: EditorState.create({
        doc: "select",
        extensions: [EditorState.languageData.of(() => [{ [CONTRIBUTED_FORMAT]: formatter }])],
      }),
    });
    try {
      const settings = { editor: { formatOnSave: false }, languages: { prettier: { runOnSave: true } } } as Settings;
      useProject.setState({ settings });
      expect((await formatDocument(view, { explicit: false, onSave: true })).applied).toBe(false);
      expect(formatter).not.toHaveBeenCalled();
      useProject.setState({ settings: { ...settings, editor: { ...settings.editor, formatOnSave: true } } });
      expect((await formatDocument(view, { explicit: false, onSave: true })).applied).toBe(true);
      expect(view.state.doc.toString()).toBe("SELECT");
    } finally {
      view.destroy();
      useProject.setState(previous);
    }
  });

  it("formats on save for the languages whose Prettier, oxfmt or Biome Run on save is on", () => {
    const settings = (languages: Settings["languages"], formatOnSave = false) =>
      ({ editor: { formatOnSave }, languages }) as Settings;
    const oxfmt = settings({ oxfmt: { runOnSave: true, languages: ["typescript"] } });
    expect(formatsOnSave(oxfmt, "typescript")).toBe(true);
    expect(formatsOnSave(oxfmt, "markdown")).toBe(false);
    expect(formatsOnSave(settings({ prettier: { runOnSave: true } }), "markdown")).toBe(true);
    // A list saved before MDX had its own language: MDX follows its Markdown entry.
    const saved = settings({ prettier: { runOnSave: true, languages: ["markdown", "css"] } });
    expect(formatsOnSave(saved, "mdx")).toBe(true);
    expect(formatsOnSave(settings({ prettier: { runOnSave: true, languages: ["css"] } }), "mdx")).toBe(false);
    expect(formatsOnSave(settings({ biome: { runOnSave: true } }), "json")).toBe(true);
    expect(formatsOnSave(settings({ biome: { runOnSave: true } }), "markdown")).toBe(false);
    expect(formatsOnSave(settings({ ruff: { runOnSave: true } }), "python")).toBe(true);
    expect(formatsOnSave(settings({ ruff: { runOnSave: true } }), "typescript")).toBe(false);
    const safeFixes = settings({ ruff: { runOnSave: false, fixOnSave: true } });
    expect(ruffFixesOnSave(safeFixes, "python")).toBe(true);
    expect(ruffFixesOnSave(safeFixes, "typescript")).toBe(false);
    expect(formatsOnSave(safeFixes, "python")).toBe(false);
    expect(ruffFixesOnSave(settings({ ruff: { runOnSave: true } }), "python")).toBe(false);
    expect(formatsOnSave(settings({}), "typescript")).toBe(false);
    // dprint's configuration decides which files it formats.
    expect(formatsOnSave(settings({ dprint: { runOnSave: true } }), "toml")).toBe(true);
    expect(formatsOnSave(settings({}, true), "rust")).toBe(true);
    expect(formatsOnSave(null, "typescript")).toBe(false);
  });
});

const lines = ["a  =  1", "b  =  2", "c  =  3"];
const viewOf = () =>
  new EditorView({
    state: EditorState.create({
      doc: lines.join("\n"),
      extensions: [lsp.lspDoc.of({ doc: 1, path: "/p/a.py", language: "python", uiMode: null, readOnly: false })],
    }),
  });
/** A server answering every request, range or not, with edits for the whole file. */
const wholeFile = (): TextEdit[] =>
  lines.map((_, line) => ({ range: { start: { line, col: 1 }, end: { line, col: 3 } }, new_text: " " }));

describe("Ruff safe fixes on save", () => {
  beforeEach(() => ruffFix.mockReset());
  afterEach(() => vi.restoreAllMocks());

  it("saving applies the safe-fix command without invoking a formatter", async () => {
    const previous = useProject.getState();
    const dispose = registerFormatOnSave();
    const participant = _saveParticipants().find(({ id }) => id === "lsp.formatOnSave")!;
    useProject.setState({
      settings: {
        editor: { codeStyle: { doNotFormat: ["*.py"] } },
        languages: { ruff: { fixOnSave: true } },
      } as Settings,
    });
    const view = viewOf();
    const formatting = vi.spyOn(commands, "lspFormat");
    vi.spyOn(lsp, "lspRequest").mockImplementation(async (run) => {
      await run();
      return wholeFile();
    });
    ruffFix.mockResolvedValue({ status: "ok", data: wholeFile() });
    try {
      await participant.beforeSave(lsp.docOf(view)!, { view } as never, "explicit");
      expect(ruffFix).toHaveBeenCalledExactlyOnceWith(1);
      expect(formatting).not.toHaveBeenCalled();
      expect(view.state.doc.toString()).toBe(["a =  1", "b =  2", "c =  3"].join("\n"));
    } finally {
      dispose();
      view.destroy();
      useProject.setState(previous);
    }
  });
});

describe("formatting given ranges (Only VCS changed text)", () => {
  const lineRange = (view: EditorView, n: number) => ({
    from: view.state.doc.line(n).from,
    to: view.state.doc.line(n).to,
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("changes only the lines inside the ranges, one request per range", async () => {
    const request = vi.spyOn(lsp, "lspRequest").mockImplementation(async () => wholeFile());
    const view = viewOf();
    try {
      const ranges = [lineRange(view, 1), lineRange(view, 3)];
      expect((await formatDocument(view, { explicit: false, ranges })).applied).toBe(true);
      expect(request).toHaveBeenCalledTimes(2);
      expect(view.state.doc.toString()).toBe(["a =  1", "b  =  2", "c =  3"].join("\n"));
    } finally {
      view.destroy();
    }
  });

  // #11923: Reformat Code reuses "Only VCS changed text" as last chosen, as IDEA does.
  it.each([
    ["remembered, in version control", true, true, ["a  =  1", "b =  2", "c  =  3"]],
    ["remembered, outside version control", true, false, ["a =  1", "b =  2", "c =  3"]],
    ["not remembered", false, true, ["a =  1", "b =  2", "c =  3"]],
  ])("Reformat Code with Only VCS changed text %s", async (_, remembered, tracked, expected) => {
    vi.spyOn(lsp, "lspRequest").mockImplementation(async () => wholeFile());
    setReformatChangedTextOnly(remembered);
    lineHunks.mockImplementation(async () =>
      tracked ? { status: "ok", data: [{ start: 1, lines: 1 }] } : { status: "error", error: { kind: "unavailable" } },
    );
    const view = viewOf();
    try {
      await reformatCode(view);
      expect(view.state.doc.toString()).toBe(expected.join("\n"));
    } finally {
      view.destroy();
      setReformatChangedTextOnly(false);
    }
  });

  it("formats nothing for no ranges, as in a file without changes", async () => {
    const request = vi.spyOn(lsp, "lspRequest").mockImplementation(async () => wholeFile());
    const view = viewOf();
    try {
      expect((await formatDocument(view, { explicit: false, ranges: [] })).applied).toBe(false);
      expect(request).not.toHaveBeenCalled();
      expect(view.state.doc.toString()).toBe(lines.join("\n"));
    } finally {
      view.destroy();
    }
  });

  it("tells a file without a formatter apart from one already formatted", async () => {
    const view = viewOf();
    try {
      vi.spyOn(lsp, "lspRequest").mockRejectedValue(
        new IpcError({ kind: "unavailable", message: "No language server available" }),
      );
      expect(await formatDocument(view, { explicit: false })).toMatchObject({ applied: false, noFormatter: true });
      // The file's formatter (Prettier here) is not installed.
      vi.spyOn(lsp, "lspRequest").mockRejectedValue(
        new IpcError({
          kind: "notFound",
          message: "prettier is not installed",
          data: { type: "tool", tool: "prettier", missing: true },
        } as ConstructorParameters<typeof IpcError>[0]),
      );
      expect(await formatDocument(view, { explicit: false })).toMatchObject({ applied: false, noFormatter: true });
      vi.spyOn(lsp, "lspRequest").mockResolvedValue([]);
      expect((await formatDocument(view, { explicit: false })).noFormatter).toBeUndefined();
    } finally {
      view.destroy();
    }
  });
});

describe("reformatting keeps the caret's place on screen", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** jsdom has no layout: a line's top in document coordinates, less the scroll offset, stands in for its screen row. */
  const screenRow = (view: EditorView, scroll: () => number) =>
    view.lineBlockAt(view.state.selection.main.head).top - scroll();

  function trackScroll(view: EditorView, start: number) {
    let top = start;
    Object.defineProperty(view.scrollDOM, "scrollTop", {
      configurable: true,
      get: () => top,
      set: (x: number) => (top = x),
    });
    vi.spyOn(view, "coordsAtPos").mockImplementation((pos) => {
      const row = view.lineBlockAt(pos).top - top;
      return { left: 0, right: 0, top: row, bottom: row + view.defaultLineHeight } as DOMRect;
    });
    return () => top;
  }

  it("scrolls by the lines formatting added above the caret", async () => {
    vi.spyOn(lsp, "lspRequest").mockResolvedValue([
      { range: { start: { line: 0, col: 0 }, end: { line: 0, col: 6 } }, new_text: "a\nb\nc" },
    ]);
    const view = viewOf();
    try {
      view.dispatch({ selection: { anchor: view.state.doc.line(3).from } });
      const top = trackScroll(view, 100);
      const before = screenRow(view, top);
      expect((await formatDocument(view, { explicit: false })).applied).toBe(true);
      // Two lines were added above the caret: the view scrolls down by as much, so the caret keeps its row.
      expect(view.state.doc.lineAt(view.state.selection.main.head).number).toBe(5);
      expect(screenRow(view, top)).toBe(before);
      expect(top()).toBe(100 + 2 * view.defaultLineHeight);
    } finally {
      view.destroy();
    }
  });

  it("leaves the view where it is when the caret is above the changed lines", async () => {
    vi.spyOn(lsp, "lspRequest").mockResolvedValue([
      { range: { start: { line: 2, col: 1 }, end: { line: 2, col: 3 } }, new_text: " " },
    ]);
    const view = viewOf();
    try {
      view.dispatch({ selection: { anchor: 0 } });
      const top = trackScroll(view, 100);
      expect((await formatDocument(view, { explicit: false })).applied).toBe(true);
      expect(top()).toBe(100);
    } finally {
      view.destroy();
    }
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe("a document edited while the formatter runs", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    { mode: "format on save", opts: { explicit: false, onSave: true }, hint: null },
    { mode: "explicit formatting", opts: { explicit: true }, hint: "The file changed while formatting; try again" },
  ])("$mode discards stale edits and shows only the expected hint", async ({ opts, hint }) => {
    const reply = deferred<TextEdit[]>();
    const request = vi.spyOn(lsp, "lspRequest").mockImplementation(() => reply.promise);
    const view = viewOf();
    const pending = formatDocument(view, opts);
    try {
      await vi.waitFor(() => expect(request).toHaveBeenCalled());
      view.dispatch({ changes: { from: 0, insert: "x" } });
      reply.resolve(wholeFile());
      const result = await pending;

      expect({
        applied: result.applied,
        text: view.state.doc.toString(),
        hint: view.dom.querySelector(".cm-lsp-hint")?.textContent ?? null,
      }).toEqual({ applied: false, text: `x${lines.join("\n")}`, hint });
    } finally {
      reply.resolve([]);
      await Promise.allSettled([pending]);
      view.destroy();
    }
  });

  it("applies formatting when the document has not changed", async () => {
    const reply = deferred<TextEdit[]>();
    const request = vi.spyOn(lsp, "lspRequest").mockImplementation(() => reply.promise);
    const view = viewOf();
    const pending = formatDocument(view, { explicit: false });
    try {
      await vi.waitFor(() => expect(request).toHaveBeenCalled());
      reply.resolve(wholeFile());

      expect((await pending).applied).toBe(true);
      expect(view.state.doc.toString()).toBe(["a =  1", "b =  2", "c =  3"].join("\n"));
    } finally {
      reply.resolve([]);
      await Promise.allSettled([pending]);
      view.destroy();
    }
  });

  it("discards stale edits after a same-length replacement", async () => {
    const reply = deferred<TextEdit[]>();
    const request = vi.spyOn(lsp, "lspRequest").mockImplementation(() => reply.promise);
    const view = viewOf();
    const originalLength = view.state.doc.length;
    const pending = formatDocument(view, { explicit: false });
    try {
      await vi.waitFor(() => expect(request).toHaveBeenCalled());
      view.dispatch({ changes: { from: 0, to: 1, insert: "x" } });
      expect(view.state.doc.length).toBe(originalLength);
      reply.resolve(wholeFile());
      const result = await pending;

      expect(view.state.doc.toString()).toBe(["x  =  1", "b  =  2", "c  =  3"].join("\n"));
      expect(result.applied).toBe(false);
    } finally {
      reply.resolve([]);
      await Promise.allSettled([pending]);
      view.destroy();
    }
  });
});

describe("Reformat Code in a view shown as a file (a merge result)", () => {
  const text = "class A {\nint x;\n}\n";
  const edit: TextEdit = {
    range: { start: { line: 1, col: 0 }, end: { line: 1, col: 0 } },
    new_text: "    ",
  };
  const viewOf = (extensions: Parameters<typeof EditorState.create>[0] = {}) =>
    new EditorView({ state: EditorState.create({ doc: text, ...extensions }) });

  // Requests are sent as in the app (the commands themselves are mocked).
  beforeEach(() => setInvokeRoute(() => null));
  afterEach(() => {
    setInvokeRoute(null);
    vi.restoreAllMocks();
  });

  it("formats the text as a snapshot of that file", async () => {
    const formatText = vi.spyOn(commands, "lspFormatText").mockResolvedValue({ status: "ok", data: [edit] });
    const view = viewOf({ extensions: formatAsFile.of("/p/A.java") });
    const result = await formatDocument(view, { explicit: true });
    expect(formatText).toHaveBeenCalledWith("/p/A.java", text, expect.objectContaining({ insertSpaces: true }));
    expect(result.applied).toBe(true);
    expect(view.state.doc.toString()).toBe("class A {\n    int x;\n}\n");
    view.destroy();
  });

  it("keeps only the edits in the selection", async () => {
    vi.spyOn(commands, "lspFormatText").mockResolvedValue({ status: "ok", data: [edit] });
    const view = viewOf({ extensions: formatAsFile.of("/p/A.java"), selection: { anchor: 0, head: 5 } });
    expect((await formatDocument(view, { explicit: true })).applied).toBe(false);
    expect(view.state.doc.toString()).toBe(text);
    view.destroy();
  });

  it("leaves a read-only view and a view of no file alone", async () => {
    const formatText = vi.spyOn(commands, "lspFormatText");
    const views = [viewOf({ extensions: [formatAsFile.of("/p/A.java"), EditorState.readOnly.of(true)] }), viewOf()];
    const results = await Promise.all(views.map((view) => formatDocument(view, { explicit: true })));
    expect(results.map((r) => r.applied)).toEqual([false, false]);
    views.forEach((view) => view.destroy());
    expect(formatText).not.toHaveBeenCalled();
  });

  it("coalesces many single-line edits on a long minified JSON line before dispatching", async () => {
    // Reproduces #15722: applying thousands of fine-grained token edits to a single long line
    // causes O(E * L) memory blowup inside CodeMirror's `ChangeSet.apply`.
    const items = Array.from({ length: 400 }, (_, i) => ({
      id: i,
      name: `item_${i}`,
      tags: ["alpha", "beta"],
      meta: { score: i, ok: i % 2 === 0 },
    }));
    const raw = JSON.stringify({ data: items });
    const formatted = JSON.stringify({ data: items }, null, 2);
    const edits: TextEdit[] = [];
    for (let ri = 0, fi = 0; ri < raw.length && fi < formatted.length;) {
      if (raw[ri] === formatted[fi]) {
        ri++;
        fi++;
        continue;
      }
      const start = fi;
      while (fi < formatted.length && (formatted[fi] === "\n" || formatted[fi] === " ")) fi++;
      edits.push({
        range: { start: { line: 0, col: ri }, end: { line: 0, col: ri } },
        new_text: formatted.slice(start, fi),
      });
    }
    expect(edits.length).toBeGreaterThan(5_000);

    vi.spyOn(commands, "lspFormatText").mockResolvedValue({ status: "ok", data: edits });
    const view = new EditorView({
      state: EditorState.create({ doc: raw, extensions: formatAsFile.of("/p/big.json") }),
    });
    try {
      const result = await formatDocument(view, { explicit: false });
      expect(result).toEqual({ applied: true, changes: 1, lines: formatted.split("\n").length });
      expect(view.state.doc.toString()).toBe(formatted);
    } finally {
      view.destroy();
    }
  });
});

describe("formatBlockRange (Smart Keys: Reformat block on typing '}')", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    useProject.setState({ project: null, settings: null });
  });

  const blockDoc = "if (ok) {\ndoIt();\n}";
  const ctxOf = (from: number, to: number, extra: Partial<BlockFormatContext> = {}): BlockFormatContext => ({
    from,
    to,
    isCurrent: () => true,
    ...extra,
  });

  it("calls lspFormat with lspOnly: true, applies edits, and merges into one undo step even after >500ms", async () => {
    const lspFormat = vi.spyOn(commands, "lspFormat").mockResolvedValue({
      status: "ok",
      data: [{ range: { start: { line: 1, col: 0 }, end: { line: 1, col: 0 } }, new_text: "    " }],
    });
    vi.spyOn(lsp, "lspRequest").mockImplementation((fn) =>
      fn().then((r) => {
        if (r.status === "ok") return r.data;
        throw new IpcError(r.error);
      }),
    );
    const view = new EditorView({
      state: EditorState.create({
        doc: "if (ok) {\ndoIt();\n",
        selection: { anchor: "if (ok) {\ndoIt();\n".length },
        extensions: [
          history({ joinToEvent: joinBraceReformat }),
          lsp.lspDoc.of({ doc: 7, path: "/p/Main.java", language: "java", uiMode: "Java", readOnly: false }),
          indentExtension({ tabSize: 4, insertSpaces: true }),
        ],
      }),
      parent: document.body,
    });
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(2500);
    try {
      view.dispatch(
        view.state.update(view.state.replaceSelection("}"), {
          userEvent: "input.type",
          annotations: Transaction.time.of(1000),
        }),
      );
      expect(await formatBlockRange(view, ctxOf(0, blockDoc.length, { typedTime: 1000 }))).toBe(true);
      expect(lspFormat).toHaveBeenCalledWith(
        7,
        { start: { line: 0, col: 0 }, end: { line: 2, col: 1 } },
        { tabSize: 4, insertSpaces: true, lspOnly: true },
      );
      expect(view.state.doc.toString()).toBe("if (ok) {\n    doIt();\n}");
      expect(view.state.selection.main.head).toBe("if (ok) {\n    doIt();\n}".length);
      expect(undo(view)).toBe(true);
      expect(view.state.doc.toString()).toBe("if (ok) {\ndoIt();\n");
    } finally {
      nowSpy.mockRestore();
      view.destroy();
    }
  });

  it("keeps full-line edits on closeLine and leaves caret right after '}' when formatting inserts text at head", async () => {
    const doc =
      "class A {\n    void m() {\n        if (ok) {\n        doIt();\n                }else {\n        }\n    }\n}";
    const bracePos = doc.indexOf("}else");
    const head = bracePos + 1;
    const openFrom = doc.indexOf("        if (ok) {");
    vi.spyOn(lsp, "lspRequest").mockResolvedValue([
      {
        range: { start: { line: 4, col: 0 }, end: { line: 4, col: "                }else {".length } },
        new_text: "        } else {",
      },
    ]);
    const view = new EditorView({
      state: EditorState.create({
        doc,
        selection: EditorSelection.cursor(head),
        extensions: [
          java(),
          lsp.lspDoc.of({ doc: 7, path: "/p/A.java", language: "java", uiMode: "Java", readOnly: false }),
          indentExtension({ tabSize: 4, insertSpaces: true }),
        ],
      }),
      parent: document.body,
    });
    try {
      expect(await formatBlockRange(view, ctxOf(openFrom, head))).toBe(true);
      const updated = view.state.doc.toString();
      expect(updated).toContain("\n        } else {\n");
      const newHead = view.state.selection.main.head;
      expect(updated.slice(newHead - 1, newHead + 5)).toBe("} else");
    } finally {
      view.destroy();
    }
  });

  it("keeps block indentation hunks when an LSP edit ends at (closeLine + 1, 0) and allows col-0 directives / top-level dedents", async () => {
    const doc = "class A {\n    void m() {\n        if (ok) {\ndoIt();\n                }\n\n        next();\n    }\n}";
    const openFrom = doc.indexOf("        if (ok) {");
    const head = doc.indexOf("                }") + "                }".length;
    // Simulates Rust minimal_edits + within_lines coalescing lines 3..4 plus trailing newline at (5, 0).
    vi.spyOn(lsp, "lspRequest").mockResolvedValue([
      {
        range: { start: { line: 3, col: 0 }, end: { line: 5, col: 0 } },
        new_text: "            doIt();\n        }",
      },
    ]);
    const view = new EditorView({
      state: EditorState.create({
        doc,
        selection: EditorSelection.cursor(head),
        extensions: [
          java(),
          lsp.lspDoc.of({ doc: 7, path: "/p/A.java", language: "java", uiMode: "Java", readOnly: false }),
          indentExtension({ tabSize: 4, insertSpaces: true }),
        ],
      }),
      parent: document.body,
    });
    try {
      expect(await formatBlockRange(view, ctxOf(openFrom, head))).toBe(true);
      expect(view.state.doc.toString()).toBe(
        "class A {\n    void m() {\n        if (ok) {\n            doIt();\n        }\n\n        next();\n    }\n}",
      );
    } finally {
      view.destroy();
    }

    // Legitimate col-0 preprocessor directive inside an indented block and top-level block dedent are both accepted.
    const topDoc = "    void main() {\n        int x=1+2;\n    }";
    vi.spyOn(lsp, "lspRequest").mockResolvedValue([
      {
        range: { start: { line: 0, col: 0 }, end: { line: 2, col: 5 } },
        new_text: "void main() {\n    int x = 1 + 2;\n}",
      },
    ]);
    const topView = new EditorView({
      state: EditorState.create({
        doc: topDoc,
        selection: EditorSelection.cursor(topDoc.length),
        extensions: [
          java(),
          lsp.lspDoc.of({ doc: 8, path: "/p/Top.java", language: "java", uiMode: "Java", readOnly: false }),
          indentExtension({ tabSize: 4, insertSpaces: true }),
        ],
      }),
      parent: document.body,
    });
    try {
      expect(await formatBlockRange(topView, ctxOf(0, topDoc.length))).toBe(true);
      expect(topView.state.doc.toString()).toBe("void main() {\n    int x = 1 + 2;\n}");
    } finally {
      topView.destroy();
    }

    // Indented block whose interior has a column-0 preprocessor directive (`#ifdef DEBUG`).
    const ppDoc = "void f() {\n    if (ok) {\n        #ifdef DEBUG\n        x=1+2;\n        #endif\n    }\n}";
    const ppFrom = ppDoc.indexOf("    if (ok) {");
    const ppTo = ppDoc.indexOf("    }\n}") + 5;
    vi.spyOn(lsp, "lspRequest").mockResolvedValue([
      {
        range: { start: { line: 2, col: 0 }, end: { line: 4, col: 14 } },
        new_text: "#ifdef DEBUG\n        x = 1 + 2;\n#endif",
      },
    ]);
    const ppView = new EditorView({
      state: EditorState.create({
        doc: ppDoc,
        selection: EditorSelection.cursor(ppTo),
        extensions: [
          java(),
          lsp.lspDoc.of({ doc: 9, path: "/p/a.cpp", language: "cpp", uiMode: "C++", readOnly: false }),
          indentExtension({ tabSize: 4, insertSpaces: true }),
        ],
      }),
      parent: document.body,
    });
    try {
      expect(await formatBlockRange(ppView, ctxOf(ppFrom, ppTo))).toBe(true);
      expect(ppView.state.doc.toString()).toContain("\n#ifdef DEBUG\n        x = 1 + 2;\n#endif\n");
    } finally {
      ppView.destroy();
    }
  });

  it("returns false to fall back when server is unavailable or dedents an indented block with a col-0 body to column 0", async () => {
    const doc = "class A {\n    void m() {\n        if (ok) {\ndoIt();\n        }\n    }\n}";
    const view = new EditorView({
      state: EditorState.create({
        doc,
        extensions: [
          java(),
          lsp.lspDoc.of({ doc: 7, path: "/p/A.java", language: "java", uiMode: "Java", readOnly: false }),
          indentExtension({ tabSize: 4, insertSpaces: true }),
        ],
      }),
      parent: document.body,
    });
    try {
      const from = view.state.doc.line(3).from;
      const to = view.state.doc.line(5).to;
      vi.spyOn(lsp, "lspRequest").mockRejectedValue(
        new IpcError({ kind: "unavailable", message: "No range formatting" }),
      );
      expect(await formatBlockRange(view, ctxOf(from, to))).toBe(false);

      // Server formats the block out of context back to column 0 even though body was already at col 0.
      vi.spyOn(lsp, "lspRequest").mockResolvedValue([
        { range: { start: { line: 2, col: 0 }, end: { line: 2, col: 8 } }, new_text: "" },
        { range: { start: { line: 3, col: 0 }, end: { line: 3, col: 0 } }, new_text: "    " },
        { range: { start: { line: 4, col: 0 }, end: { line: 4, col: 8 } }, new_text: "" },
      ]);
      expect(await formatBlockRange(view, ctxOf(from, to))).toBe(false);
      expect(view.state.doc.toString()).toBe(doc);
    } finally {
      view.destroy();
    }
  });

  it("does not dispatch when the view becomes read-only or ctx.isCurrent turns false while formatting", async () => {
    const reply = deferred<TextEdit[]>();
    vi.spyOn(lsp, "lspRequest").mockImplementation(() => reply.promise);
    const ro = new Compartment();
    const view = new EditorView({
      state: EditorState.create({
        doc: blockDoc,
        selection: { anchor: blockDoc.length },
        extensions: [
          ro.of([]),
          lsp.lspDoc.of({ doc: 7, path: "/p/Main.java", language: "java", uiMode: "Java", readOnly: false }),
          indentExtension({ tabSize: 4, insertSpaces: true }),
        ],
      }),
      parent: document.body,
    });
    try {
      const pending = formatBlockRange(view, ctxOf(0, blockDoc.length));
      await Promise.resolve();
      view.dispatch({ effects: ro.reconfigure(EditorState.readOnly.of(true)) });
      reply.resolve([{ range: { start: { line: 1, col: 0 }, end: { line: 1, col: 0 } }, new_text: "    " }]);
      expect(await pending).toBe(true);
      expect(view.state.doc.toString()).toBe(blockDoc);
    } finally {
      view.destroy();
    }
  });
});
