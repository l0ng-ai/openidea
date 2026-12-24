import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { syntaxHighlighting, syntaxTree } from "@codemirror/language";
import { javascript } from "@codemirror/lang-javascript";
import { EditorSelection, EditorState, StateEffect, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { _setActiveEditor, _setFocusedCellEditor, type TextEditorHandle } from "@/editor/api";
import { eachColoredText, prefsExtension, richTextHtml } from "@/editor/core/cm/prefs";
import { openideaHighlightStyle } from "@/editor/core/cm/highlight";
import { setSyntaxHighlights, syntaxHighlightField } from "@/editor/core/cm/syntaxHighlight";
import { executeAction } from "@/platform/actions";
import { setContext } from "@/platform/context";
import { validateEditorExtras } from "@/platform/editorSettings";
import { commands } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { ExportHtmlDialogHost } from "./ExportHtmlDialog";
import { htmlPage, parseUpTo } from "./html";
import { activate } from "./index";
import { useExportHtml } from "./request";

const notify = vi.hoisted(() => vi.fn());
vi.mock("@/workbench/contributions", async (orig) => ({
  ...(await orig<typeof import("@/workbench/contributions")>()),
  notifications: () => ({ notify }),
}));
const messages = vi.hoisted(() => ({ confirm: vi.fn(async () => true) }));
vi.mock("@/workbench/messages", async (orig) => ({ ...(await orig<object>()), confirm: messages.confirm }));

const views: EditorView[] = [];

function make(
  doc: string,
  selection = EditorSelection.single(0),
  lineSeparator?: string,
  language: Extension = javascript(),
) {
  const view = new EditorView({
    parent: document.body,
    state: EditorState.create({
      doc,
      selection,
      extensions: [
        EditorState.allowMultipleSelections.of(true),
        ...(lineSeparator ? [EditorState.lineSeparator.of(lineSeparator)] : []),
        language,
        prefsExtension({
          prefs: validateEditorExtras({}),
          path: "/p/a.ts",
          showWhitespace: false,
          hardWrapAt: 120,
          readOnly: false,
        }),
      ],
    }),
  });
  views.push(view);
  return view;
}

const parse = (html: string) => new DOMParser().parseFromString(html, "text/html");
const page = (view: EditorView, from = 0, to = view.state.doc.length, lineNumbers = true) =>
  htmlPage(view, from, to, { title: "a.ts", lineNumbers });

afterEach(() => {
  views.splice(0).forEach((v) => v.destroy());
  vi.restoreAllMocks();
});

describe("htmlPage", () => {
  it.each([
    ["markup", 'if (a < b && c > d) x = "</pre><script>alert(1)</script>&amp;";'],
    ["blank first and last lines", "\n\nlet a = 1;\n\n"],
    ["a token over several lines", "/* one\n  two\n\n three */ let a = `x\ny`;"],
    ["tabs and non-ASCII text", "\tconst s = 'Привет 🙂';"],
    ["an empty file", ""],
  ])("keeps the text exactly: %s", async (_name, doc) => {
    const view = make(doc);
    await parseUpTo(view, doc.length);
    const html = parse(page(view));
    expect(html.querySelector("pre")!.textContent).toBe(doc);
    expect(html.querySelectorAll(".line")).toHaveLength(doc.split("\n").length);
    expect(html.querySelector("script")).toBeNull();
  });

  it("splits lines of a CRLF document", () => {
    const html = parse(page(make("/* a\r\nb */\r\nc", undefined, "\r\n")));
    expect([...html.querySelectorAll(".line")].map((l) => l.textContent)).toEqual(["/* a\n", "b */\n", "c"]);
  });

  it("uses the styles of Copy as Rich Text", async () => {
    const view = make("const a = 'x'; // note");
    await parseUpTo(view, view.state.doc.length);
    const end = view.state.doc.length;
    const rich = parse(richTextHtml(view, 0, end)).querySelector("pre")!;
    const pre = parse(page(view)).querySelector("pre")!;
    expect(pre.getAttribute("style")).toBe(rich.getAttribute("style"));
    expect(pre.querySelector(".line")!.innerHTML).toBe(rich.innerHTML);
    expect(pre.querySelectorAll("span[style]").length).toBeGreaterThan(2);
  });

  it("colours languages without a mode from the backend's highlights", () => {
    const view = make("defmodule A do # x", undefined, undefined, []);
    view.dispatch({
      effects: StateEffect.appendConfig.of([syntaxHighlighting(openideaHighlightStyle), syntaxHighlightField]),
    });
    view.dispatch({
      effects: setSyntaxHighlights.of({
        kinds: ["keyword", "comment"],
        data: [0, 9, 0, 12, 14, 0, 15, 18, 1],
      } as never),
    });
    const colored: string[] = [];
    const all: string[] = [];
    eachColoredText(view, 3, 18, (text, style) => {
      all.push(text);
      if (style) colored.push(text);
    });
    expect(all.join("")).toBe("module A do # x");
    expect(colored).toEqual(["module", "do", "# x"]);
  });

  it("prefers the backend's highlights to the tree's", () => {
    const view = make("let name = 1;");
    view.dispatch({
      effects: StateEffect.appendConfig.of([syntaxHighlighting(openideaHighlightStyle), syntaxHighlightField]),
    });
    const pieces = () => {
      const out: string[] = [];
      eachColoredText(view, 0, view.state.doc.length, (text) => out.push(text));
      return out;
    };
    const before = pieces();
    view.dispatch({ effects: setSyntaxHighlights.of({ kinds: ["function"], data: [4, 6, 0] } as never) });
    expect(pieces()).toEqual(before.flatMap((p) => (p.startsWith("name") ? ["na", p.slice(2)] : [p])));
  });

  it("numbers a selection from its line in the file, outside the text", () => {
    const view = make("a\nb\nc\nd");
    const html = page(view, 2, 5);
    expect(parse(html).querySelector("pre")!.textContent).toBe("b\nc");
    expect(html).toContain("counter-reset: line 1;");
    expect(page(view, 2, 5, false)).not.toContain("counter");
  });

  it("escapes the title and loads nothing", () => {
    const html = htmlPage(make("a"), 0, 1, { title: "</title><img src=x>", lineNumbers: true });
    const doc = parse(html);
    expect(doc.title).toBe("</title><img src=x>");
    expect(doc.querySelector("[src], [href], link, script")).toBeNull();
    expect(html).not.toMatch(/url\(|@import/);
  });

  it("colours a long file to its end", async () => {
    const view = make("const a = 'x';\n".repeat(20_000));
    const end = view.state.doc.length;
    expect(syntaxTree(view.state).length).toBeLessThan(end);
    await parseUpTo(view, end);
    const styles: string[] = [];
    eachColoredText(view, end - 15, end, (_text, style) => styles.push(style));
    expect(styles.filter(Boolean).length).toBeGreaterThan(1);
  });
});

describe("Export to HTML…", () => {
  const ok = { status: "ok", data: null } as const;
  let onDisk: Record<string, "file" | "dir"> = {};
  let written: { path: string; text: string }[] = [];
  let dispose = () => {};

  beforeEach(() => {
    localStorage.clear();
    notify.mockClear();
    messages.confirm.mockReset().mockResolvedValue(true);
    onDisk = {};
    written = [];
    useProject.setState({ project: { root: "/p" } as never });
    vi.spyOn(commands, "fsEntryKind").mockImplementation(async (path) =>
      onDisk[path]
        ? { status: "ok", data: onDisk[path] }
        : { status: "error", error: { kind: "NotFound", message: path } as never },
    );
    vi.spyOn(commands, "fsDelete").mockImplementation(async (path) => {
      delete onDisk[path];
      return ok;
    });
    vi.spyOn(commands, "fsOpenWithSystem").mockResolvedValue(ok);
    vi.spyOn(commands, "fsCreateFileBytes").mockImplementation(async (path, data) => {
      written.push({ path, text: new TextDecoder().decode(Uint8Array.from(atob(data), (c) => c.charCodeAt(0))) });
      return ok;
    });
    dispose = activate();
  });
  afterEach(() => {
    dispose();
    useExportHtml.setState({ editor: null });
    _setActiveEditor(null);
    setContext("textEditorActive", false);
    useProject.setState({ project: null });
  });

  function open(view: EditorView, path = "/p/src/a.ts") {
    cleanup();
    useExportHtml.setState({ editor: { view, ctx: { path } } as TextEditorHandle });
    render(<ExportHtmlDialogHost />);
  }
  const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
  const text = () => parse(written[0]!.text).querySelector("pre")!.textContent;

  it("opens for the active text editor only", async () => {
    const view = make("let a;");
    _setActiveEditor({ view, ctx: { path: "/p/a.ts" } } as TextEditorHandle);
    await executeAction("file.exportToHtml");
    expect(useExportHtml.getState().editor).toBeNull();
    setContext("textEditorActive", true);
    await executeAction("file.exportToHtml");
    expect(useExportHtml.getState().editor?.view === view).toBe(true);
  });

  it("writes the unsaved text of the file to exportToHTML and opens it", async () => {
    open(make("let a = 1;\nlet b;"));
    expect(screen.getByRole<HTMLInputElement>("radio", { name: "Selected text" }).disabled).toBe(true);
    press("Export");
    await waitFor(() => expect(commands.fsOpenWithSystem).toHaveBeenCalledWith("/p/exportToHTML/a.ts.html"));
    expect(written.map((w) => w.path)).toEqual(["/p/exportToHTML/a.ts.html"]);
    expect(text()).toBe("let a = 1;\nlet b;");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("needs an absolute directory for an untitled buffer without a project", () => {
    useProject.setState({ project: null });
    open(make("let a;"), "untitled:Untitled-1");
    const disabled = () => screen.getByRole<HTMLButtonElement>("button", { name: "Export" }).disabled;
    expect(disabled()).toBe(true);
    fireEvent.change(screen.getByLabelText("Output directory"), { target: { value: "out" } });
    expect(disabled()).toBe(true);
    fireEvent.change(screen.getByLabelText("Output directory"), { target: { value: "/out" } });
    expect(disabled()).toBe(false);
  });

  it("exports the selection by default when there is one, or the file", async () => {
    open(make("let a = 1;\nlet b;", EditorSelection.single(4, 9)));
    press("Export");
    await waitFor(() => expect(written).toHaveLength(1));
    expect(text()).toBe("a = 1");
    written = [];
    open(views[0]!);
    fireEvent.click(screen.getByRole("radio", { name: "File 'a.ts'" }));
    press("Export");
    await waitFor(() => expect(written).toHaveLength(1));
    expect(text()).toBe("let a = 1;\nlet b;");
  });

  it("offers only the file with several selections", () => {
    open(make("one two", EditorSelection.create([EditorSelection.range(0, 3), EditorSelection.range(4, 7)])));
    expect(screen.getByRole<HTMLInputElement>("radio", { name: "Selected text" }).disabled).toBe(true);
  });

  it("keeps an existing file unless the user agrees to replace it", async () => {
    onDisk["/p/exportToHTML/a.ts.html"] = "file";
    messages.confirm.mockResolvedValueOnce(false);
    open(make("let a;"));
    press("Export");
    await waitFor(() => expect(messages.confirm).toHaveBeenCalledOnce());
    await waitFor(() => expect(screen.getByRole<HTMLButtonElement>("button", { name: "Export" }).disabled).toBe(false));
    expect(commands.fsDelete).not.toHaveBeenCalled();
    expect(written).toEqual([]);
    press("Export");
    await waitFor(() => expect(written).toHaveLength(1));
    // The replaced file goes to the Trash.
    expect(commands.fsDelete).toHaveBeenCalledWith("/p/exportToHTML/a.ts.html", false);
  });

  it("takes a directory relative to the project and remembers the checkboxes", async () => {
    open(make("let a;"));
    fireEvent.change(screen.getByLabelText("Output directory"), { target: { value: "out/" } });
    fireEvent.click(screen.getByRole("checkbox", { name: "Show line numbers" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Open exported file in browser" }));
    press("Export");
    await waitFor(() => expect(written).toHaveLength(1));
    expect(written[0]!.path).toBe("/p/out/a.ts.html");
    expect(written[0]!.text).not.toContain("counter");
    expect(commands.fsOpenWithSystem).not.toHaveBeenCalled();
    open(make("let b;"));
    expect(screen.getByRole<HTMLInputElement>("checkbox", { name: "Show line numbers" }).checked).toBe(false);
  });

  it("needs an output directory, and reports a failed write with the dialog open", async () => {
    vi.mocked(commands.fsCreateFileBytes).mockResolvedValue({
      status: "error",
      error: { kind: "Io", message: "Permission denied" } as never,
    });
    open(make("let a;"));
    const directory = screen.getByLabelText("Output directory");
    fireEvent.change(directory, { target: { value: " " } });
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Export" }).disabled).toBe(true);
    fireEvent.change(directory, { target: { value: "/out" } });
    press("Export");
    await waitFor(() =>
      expect(notify).toHaveBeenCalledWith(expect.objectContaining({ level: "error", title: "Cannot export to HTML" })),
    );
    expect(screen.getByRole("dialog")).toBeTruthy();
  });

  it("writes nothing when cancelled while the file is parsed", async () => {
    open(make("const a = 'x';\n".repeat(60_000)));
    press("Export");
    press("Cancel");
    // Opened again for the same editor: the first export stays cancelled.
    useExportHtml.setState({
      editor: { ...useExportHtml.getState().editor!, view: views[0]!, ctx: { path: "/p/a.ts" } as never },
    });
    await new Promise((r) => setTimeout(r, 1500));
    expect(written).toEqual([]);
    expect(screen.getByRole("dialog")).toBeTruthy();
  });

  it("does not export the whole file when the selection is gone, or an editor that is not shown", async () => {
    const view = make("let secret;\nlet a;", EditorSelection.single(12, 17));
    open(view);
    act(() => view.dispatch({ selection: { anchor: 0 } }));
    press("Export");
    await waitFor(() => expect(notify).toHaveBeenCalledTimes(1));
    view.dom.remove();
    fireEvent.click(screen.getByRole("radio", { name: "File 'a.ts'" }));
    press("Export");
    await waitFor(() => expect(notify).toHaveBeenCalledTimes(2));
    expect(notify).toHaveBeenLastCalledWith(expect.objectContaining({ level: "error" }));
    expect(written).toEqual([]);
  });

  it("is off in a notebook cell", async () => {
    const view = make("let a;");
    _setActiveEditor({ view, ctx: { path: "/p/a.ts" } } as TextEditorHandle);
    setContext("textEditorActive", true);
    _setFocusedCellEditor(make("cell"));
    await executeAction("file.exportToHtml");
    _setFocusedCellEditor(null);
    expect(useExportHtml.getState().editor).toBeNull();
  });
});
