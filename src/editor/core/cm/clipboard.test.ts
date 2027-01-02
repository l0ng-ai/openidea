import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorSelection, EditorState, Transaction, type Extension } from "@codemirror/state";
import { indentService, indentUnit } from "@codemirror/language";
import { EditorView } from "@codemirror/view";
import { commands } from "@/platform/ipc";
import { usePlatform } from "@/platform/platformInfo";
import { EDITOR_EXTRA_DEFAULTS, type LineClipboardOptions } from "@/platform/editorSettings";
import { isRemoteWindow } from "@/platform/remote";
import { useWebConnection } from "@/platform/webBridge";
import {
  clearClipboardHistory,
  clipboardHistory,
  clipboardHistoryExtension,
  recordClipboard,
} from "../clipboardHistory";
import {
  clipboardDocumentPath,
  clipboardFilesExtension,
  dispatchPaste,
  pasteEditorClipboard,
  pasteEditorText,
} from "./clipboard";
import { markdownImages } from "./markdownImages";
import { pasteReindentFilter } from "./prefs";

vi.mock("@/platform/remote", () => ({ isRemoteWindow: vi.fn(() => false) }));

const views: EditorView[] = [];
beforeEach(() => {
  clearClipboardHistory();
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  usePlatform.setState({ os: "windows" }); // the WebView menu path; macOS reads natively
  Object.defineProperty(document, "execCommand", { configurable: true, value: vi.fn(() => false) });
  Object.defineProperty(document, "queryCommandSupported", { configurable: true, value: vi.fn(() => false) });
});
afterEach(() => {
  views.splice(0).forEach((view) => view.destroy());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

for (const route of ["event", "menu", "menu unsupported", "menu rejected"]) {
  it.each([
    { name: "file", paths: ["/p/docs/file.txt"], expected: "[](file.txt)" },
    { name: "folder", paths: ["/p/docs/folder"], expected: "[](folder)" },
    { name: "several", paths: ["/p/docs/a.txt", "/p/folder"], expected: "[](a.txt)\n[](../folder)" },
    {
      name: "spaces, Chinese, and delimiters",
      paths: ["/p/docs/中文/a (1)#!'*.txt"],
      expected: "[](%E4%B8%AD%E6%96%87/a%20%281%29%23%21%27%2A.txt)",
    },
    { name: "parent relative", paths: ["/p/file.txt"], expected: "[](../file.txt)" },
    {
      name: "Windows separators",
      path: "C:\\p\\docs\\a.md",
      paths: ["C:\\p\\folder\\a b.txt"],
      expected: "[](../folder/a%20b.txt)",
    },
    { name: "no document path", path: "", paths: ["/p/file.txt"], expected: "/p/file.txt" },
    // #9027: a copied file is pasted as its name, not its absolute path.
    { name: "non-Markdown", path: "/p/a.ts", paths: ["/p/file.txt"], expected: "file.txt" },
    {
      name: "non-Markdown with several files",
      path: "/p/a.ts",
      paths: ["/p/a.txt", "C:\\p\\folder", "C:\\p\\中文 文件.txt"],
      expected: "a.txt\nfolder\n中文 文件.txt",
    },
    {
      name: "remote window with client file paths",
      remote: true,
      path: "/home/dev/a.md",
      paths: ["/Users/me/file.txt", "/Users/me/中文 文件夹"],
      expected: "/Users/me/file.txt\n/Users/me/中文 文件夹",
    },
    {
      name: "remote window with matching text flavor",
      remote: true,
      path: "/home/dev/a.md",
      text: "C:\\Users\\me\\file.txt",
      paths: ["C:/Users/me/file.txt"],
      expected: "C:\\Users\\me\\file.txt",
    },
    { name: "alternate extension", path: "/p/docs/a.MDX", paths: ["/p/docs/file"], expected: "[](file)" },
    { name: "empty list", paths: [], expected: "" },
    { name: "text path", text: "/p/file.txt", paths: ["/stale"], expected: "/p/file.txt" },
    { name: "plain text", text: "plain text 你好", paths: [], expected: "plain text 你好" },
    {
      name: "file list with matching text flavor",
      text: "C:\\p\\a.txt\r\nC:\\p\\folder",
      path: "C:/p/docs/a.md",
      paths: ["C:/p/a.txt", "C:/p/folder"],
      expected: "[](../a.txt)\n[](../folder)",
    },
  ])(`${route}: Markdown $name`, async ({ path = "/p/docs/a.md", paths, text = "", expected, remote = false }) => {
    vi.mocked(isRemoteWindow).mockReturnValue(remote);
    const list = vi.spyOn(commands, "clipboardFileList").mockResolvedValue({ status: "ok", data: paths });
    const view = new EditorView({
      extensions: [clipboardDocumentPath.of(path), clipboardFilesExtension],
      parent: document.body,
    });
    views.push(view);
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", {
      value: { getData: () => text, files: [], types: ["Files"] },
    });
    if (route === "event") {
      view.contentDOM.dispatchEvent(event);
    } else {
      if (route === "menu") {
        vi.mocked(document.queryCommandSupported).mockReturnValue(true);
        vi.mocked(document.execCommand).mockImplementation(() => {
          view.contentDOM.dispatchEvent(event);
          return true;
        });
      }
      if (route === "menu rejected") vi.mocked(document.queryCommandSupported).mockReturnValue(true);
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: { readText: async () => text } });
      await pasteEditorClipboard(view);
    }
    await vi.waitFor(() => expect(view.state.doc.toString()).toBe(expected));
    expect(list).toHaveBeenCalledTimes(remote && text ? 0 : 1);
    if (route === "menu rejected" && /\.(md|mdx)$/i.test(path)) {
      expect(document.execCommand).toHaveBeenCalledExactlyOnceWith("paste");
    }
  });

  it.each([
    { name: "text present", text: "plain", paths: ["/stale"], expected: "plain", calls: 0 },
    { name: "files plus list", text: "", paths: ["/a b", "/中文"], expected: "/a b\n/中文", calls: 1 },
    { name: "files without list", text: "", paths: [], expected: "", calls: 1 },
    { name: "backend error", text: "", paths: null, expected: "", calls: 1 },
  ])(`${route}: $name`, async ({ text, paths, expected, calls }) => {
    const list = vi.spyOn(commands, "clipboardFileList");
    if (paths) list.mockResolvedValue({ status: "ok", data: paths });
    else list.mockRejectedValue(new Error("busy"));
    const view = new EditorView({ extensions: [clipboardFilesExtension], parent: document.body });
    views.push(view);
    if (route === "event") {
      const event = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(event, "clipboardData", {
        value: { getData: () => text, files: [], types: ["Files"] },
      });
      view.contentDOM.dispatchEvent(event);
    } else {
      if (route === "menu rejected") vi.mocked(document.queryCommandSupported).mockReturnValue(true);
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: { readText: async () => text } });
      await pasteEditorClipboard(view);
    }
    await vi.waitFor(() => expect(view.state.doc.toString()).toBe(expected));
    expect(list).toHaveBeenCalledTimes(calls);
  });
}

it("does not fall back while a successful native paste is still pending", async () => {
  const readText = vi.fn(async () => "fallback");
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { readText } });
  vi.mocked(document.queryCommandSupported).mockReturnValue(true);
  vi.mocked(document.execCommand).mockReturnValue(true);
  const view = new EditorView({
    extensions: [clipboardDocumentPath.of("/p/a.md"), clipboardFilesExtension],
    parent: document.body,
  });
  views.push(view);

  await pasteEditorClipboard(view);
  expect(view.state.doc.toString()).toBe("");
  expect(readText).not.toHaveBeenCalled();

  const event = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", {
    value: { getData: () => "native text", files: [], types: ["text/plain"] },
  });
  view.contentDOM.dispatchEvent(event);
  expect(view.state.doc.toString()).toBe("native text");
});

it.each([
  ["event", true],
  ["event", false],
  ["menu", true],
  ["menu", false],
])("%s: keeps copied PNG and screenshot Markdown image handling (file: %s)", async (route, hasFile) => {
  vi.stubGlobal(
    "Worker",
    class {
      onmessage?: (e: { data: { data: string } }) => void;
      terminate() {}
      postMessage() {
        queueMicrotask(() => this.onmessage?.({ data: { data: "iVBORw==" } }));
      }
    },
  );
  vi.spyOn(commands, "clipboardFileList").mockResolvedValue({
    status: "ok",
    data: hasFile ? ["/source/image.png"] : [],
  });
  const create = vi.spyOn(commands, "fsCreateFileBytes").mockResolvedValue({ status: "ok", data: null });
  const view = new EditorView({
    extensions: [
      clipboardDocumentPath.of("/p/a.md"),
      clipboardFilesExtension,
      markdownImages({ path: "/p/a.md", folder: "assets", pattern: "image-{timestamp}" }),
    ],
    parent: document.body,
  });
  views.push(view);
  const event = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(event, "clipboardData", {
    value: { getData: () => "", files: [new File(["png"], "image.png", { type: "image/png" })], types: ["Files"] },
  });
  if (route === "menu") {
    vi.mocked(document.queryCommandSupported).mockReturnValue(true);
    vi.mocked(document.execCommand).mockImplementation(() => {
      view.contentDOM.dispatchEvent(event);
      return true;
    });
    await pasteEditorClipboard(view);
    expect(document.execCommand).toHaveBeenCalledWith("paste");
  } else view.contentDOM.dispatchEvent(event);
  await vi.waitFor(() => expect(view.state.doc.toString()).toMatch(/^!\[\]\(assets\/image.*\.png\)$/));
  expect(create.mock.calls[0]![0]).toMatch(hasFile ? /assets\/image\.png$/ : /assets\/image-\d{8}-\d{6}\.png$/);
});

describe("macOS menu paste into Markdown reads the clipboard natively", () => {
  // WebKit's execCommand("paste") from a menu makes macOS show a "Paste" callout.
  function markdownView() {
    usePlatform.setState({ os: "macos" });
    const view = new EditorView({
      extensions: [
        clipboardDocumentPath.of("/p/a.md"),
        clipboardFilesExtension,
        markdownImages({ path: "/p/a.md", folder: "assets", pattern: "image-{timestamp}" }),
      ],
      parent: document.body,
    });
    views.push(view);
    vi.mocked(document.queryCommandSupported).mockReturnValue(true);
    return view;
  }

  it("saves a copied image without the webview's paste", async () => {
    vi.spyOn(commands, "clipboardFileList").mockResolvedValue({ status: "ok", data: [] });
    vi.spyOn(commands, "clipboardImage").mockResolvedValue({ status: "ok", data: "data:image/png;base64,iVBORw==" });
    const create = vi.spyOn(commands, "fsCreateFileBytes").mockResolvedValue({ status: "ok", data: null });
    const view = markdownView();
    await pasteEditorClipboard(view);
    await vi.waitFor(() => expect(view.state.doc.toString()).toMatch(/^!\[\]\(assets\/image-\d{8}-\d{6}\.png\)$/));
    expect(create.mock.calls[0]![1]).toBe("iVBORw==");
    expect(document.execCommand).not.toHaveBeenCalled();
  });

  it("keeps the execCommand paste in web mode, where the backend has no clipboard", async () => {
    useWebConnection.setState({ active: true });
    try {
      const list = vi.spyOn(commands, "clipboardFileList");
      vi.mocked(document.execCommand).mockReturnValue(true);
      await pasteEditorClipboard(markdownView());
      expect(document.execCommand).toHaveBeenCalledWith("paste");
      expect(list).not.toHaveBeenCalled();
    } finally {
      useWebConnection.setState({ active: false });
    }
  });

  it("pastes the text when the clipboard holds no image", async () => {
    vi.spyOn(commands, "clipboardFileList").mockResolvedValue({ status: "ok", data: [] });
    vi.spyOn(commands, "clipboardImage").mockResolvedValue({ status: "ok", data: null });
    vi.spyOn(commands, "clipboardText").mockResolvedValue({ status: "ok", data: "plain" });
    const view = markdownView();
    await pasteEditorClipboard(view);
    expect(view.state.doc.toString()).toBe("plain");
    expect(document.execCommand).not.toHaveBeenCalled();
  });

  // Finder and the project view's Copy put the files' names in the clipboard text beside the list.
  it.each([
    { name: "one file", paths: ["/p/one.txt"], text: "one.txt", expected: "[](one.txt)" },
    {
      name: "several files",
      paths: ["/p/one.txt", "/q/two.md"],
      text: "one.txt\rtwo.md",
      expected: "[](one.txt)\n[](../q/two.md)",
    },
  ])("links copied files like the paste event: $name", async ({ paths, text, expected }) => {
    vi.spyOn(commands, "clipboardFileList").mockResolvedValue({ status: "ok", data: paths });
    const image = vi.spyOn(commands, "clipboardImage");
    vi.spyOn(commands, "clipboardText").mockResolvedValue({ status: "ok", data: text });
    const view = markdownView();
    await pasteEditorClipboard(view);
    expect(view.state.doc.toString()).toBe(expected);
    expect(image).not.toHaveBeenCalled();
    expect(document.execCommand).not.toHaveBeenCalled();
  });

  it("keeps the clipboard text in a remote window, for images among other files, or when the list is unreadable", async () => {
    vi.spyOn(commands, "clipboardText").mockResolvedValue({ status: "ok", data: "one.txt" });
    vi.spyOn(commands, "clipboardImage").mockResolvedValue({ status: "ok", data: null });
    const list = vi.spyOn(commands, "clipboardFileList").mockResolvedValue({ status: "ok", data: ["/p/one.txt"] });
    vi.mocked(isRemoteWindow).mockReturnValue(true);
    try {
      const view = markdownView();
      await pasteEditorClipboard(view);
      expect(view.state.doc.toString()).toBe("one.txt");
    } finally {
      vi.mocked(isRemoteWindow).mockReturnValue(false);
    }
    list.mockResolvedValue({ status: "ok", data: ["/p/pic.png", "/p/one.txt"] });
    const mixed = markdownView();
    await pasteEditorClipboard(mixed);
    expect(mixed.state.doc.toString()).toBe("one.txt");
    list.mockRejectedValue(new Error("busy"));
    const view = markdownView();
    await pasteEditorClipboard(view);
    expect(view.state.doc.toString()).toBe("one.txt");
  });

  it("embeds a copied image file like the paste event, not as a path", async () => {
    vi.spyOn(commands, "clipboardFileList").mockResolvedValue({ status: "ok", data: ["/src/pic.png"] });
    const image = vi.spyOn(commands, "clipboardImage");
    vi.stubGlobal("__TAURI_INTERNALS__", {
      invoke: vi.fn(async () => "data:image/png;base64,iVBORw=="),
    });
    const create = vi.spyOn(commands, "fsCreateFileBytes").mockResolvedValue({ status: "ok", data: null });
    const view = markdownView();
    await pasteEditorClipboard(view);
    await vi.waitFor(() => expect(view.state.doc.toString()).toBe("![](assets/pic.png)"));
    expect(create.mock.calls[0]![0]).toMatch(/assets\/pic\.png$/);
    expect(image).not.toHaveBeenCalled();
    expect(document.execCommand).not.toHaveBeenCalled();
  });
});

it("does not insert into a read-only editor", async () => {
  const list = vi.spyOn(commands, "clipboardFileList");
  const view = new EditorView({ extensions: [clipboardFilesExtension, EditorState.readOnly.of(true)] });
  views.push(view);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { readText: async () => "text" } });
  await pasteEditorClipboard(view);
  expect(view.state.doc.toString()).toBe("");
  expect(list).not.toHaveBeenCalled();
});

describe("line-wise paste", () => {
  const lineClipboard = (options: Partial<LineClipboardOptions> = {}) =>
    clipboardHistoryExtension({ ...EDITOR_EXTRA_DEFAULTS.smartKeys, ...options });
  const make = (
    doc: string,
    positions: number[] = [1],
    extensions: Extension = [],
    options: Partial<LineClipboardOptions> = {},
  ) => {
    const view = new EditorView({
      doc,
      selection: EditorSelection.create(positions.map((pos) => EditorSelection.cursor(pos))),
      extensions: [lineClipboard(options), EditorState.allowMultipleSelections.of(true), extensions],
      parent: document.body,
    });
    views.push(view);
    return view;
  };

  const copy = (view: EditorView, type = "copy") => {
    view.focus();
    let text = "";
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", {
      value: { clearData() {}, setData: (_type: string, value: string) => (text = value) },
    });
    view.contentDOM.dispatchEvent(event);
    return text;
  };

  const paste = (view: EditorView, text: string) => {
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", {
      value: { getData: () => text, files: [], types: ["text/plain"] },
    });
    view.contentDOM.dispatchEvent(event);
    return event.defaultPrevented;
  };

  it("copies a caret line and selects it by default", () => {
    const view = make("one\ntwo", [1]);
    expect(copy(view)).toBe("one");
    expect(view.state.selection.main).toMatchObject({ anchor: 0, head: 4 });
    expect(clipboardHistory()[0]).toEqual({ text: "one", linewise: true });
  });

  it("leaves a bubbled copy with a DOM selection outside the editor to the host", () => {
    const view = make("one\ntwo", [1]);
    const input = document.createElement("input");
    input.value = "host selection";
    document.body.appendChild(input);
    input.focus();
    input.select();
    let text = "";
    const event = new Event("copy", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", {
      value: { clearData() {}, setData: (_type: string, value: string) => (text = value) },
    });
    view.contentDOM.dispatchEvent(event);
    expect(text).toBe("");
    expect(event.defaultPrevented).toBe(false);
    expect(clipboardHistory()).toEqual([]);
    input.remove();
  });

  it("cuts the whole last caret line without leaving its line break", () => {
    const view = make("one\ntwo", [5]);
    expect(copy(view, "cut")).toBe("two");
    expect(view.state.doc.toString()).toBe("one");
    expect(view.state.selection.main.head).toBe(0);
    expect(clipboardHistory()[0]).toEqual({ text: "two", linewise: true });
  });

  it.each(["copy", "cut"])("%s does nothing without a selection when line copy is disabled", (type) => {
    const view = make("one\ntwo", [1], [], { copyLineWhenNoSelection: false });
    expect(copy(view, type)).toBe("");
    expect(view.state.doc.toString()).toBe("one\ntwo");
    expect(view.state.selection.main.head).toBe(1);
    expect(clipboardHistory()).toEqual([]);
  });

  it("copies the caret line without selecting it when copied-line selection is disabled", () => {
    const view = make("one\ntwo", [1], [], { selectCopiedLine: false });
    expect(copy(view)).toBe("one");
    expect(view.state.selection.main.head).toBe(1);
    expect(clipboardHistory()[0]).toEqual({ text: "one", linewise: true });
  });

  it.each(["copy", "cut"])("%s preserves ordinary selection behavior when line copy is disabled", (type) => {
    const view = make("one\ntwo", [1], [], { copyLineWhenNoSelection: false });
    view.dispatch({ selection: { anchor: 1, head: 3 } });
    expect(copy(view, type)).toBe("ne");
    expect(view.state.doc.toString()).toBe(type === "cut" ? "o\ntwo" : "one\ntwo");
    expect(clipboardHistory()[0]).toEqual({ text: "ne", linewise: false });
  });

  it("copies distinct multicaret lines once and selects each copied line", () => {
    const view = make("one\ntwo\nthree", [1, 2, 5, 9]);
    expect(copy(view)).toBe("one\ntwo\nthree");
    expect(view.state.selection.ranges.map((range) => [range.from, range.to])).toEqual([
      [0, 4],
      [4, 8],
      [8, 13],
    ]);
  });

  it("cuts distinct non-adjacent multicaret lines and keeps a caret on each surviving target", () => {
    const view = make("one\ntwo\nthree\nfour\nfive", [1, 2, 15]);
    expect(copy(view, "cut")).toBe("one\nfour");
    expect(view.state.doc.toString()).toBe("two\nthree\nfive");
    expect(view.state.selection.ranges.map((range) => range.head)).toEqual([0, 10]);
    expect(clipboardHistory()[0]).toEqual({ text: "one\nfour", linewise: true });
  });

  it("cuts adjacent multicaret lines once and collapses carets mapped to the same position", () => {
    const view = make("one\ntwo\nthree\nfour", [1, 2, 5, 9]);
    expect(copy(view, "cut")).toBe("one\ntwo\nthree");
    expect(view.state.doc.toString()).toBe("four");
    expect(view.state.selection.ranges.map((range) => range.head)).toEqual([0]);
  });

  it("keeps the caret on the cut line's number, at the start of the line moved up, so repeated cuts go down", () => {
    const view = make("one\n  two\nthree", [6]);
    expect(copy(view, "cut")).toBe("  two");
    expect(view.state.doc.toString()).toBe("one\nthree");
    expect(view.state.selection.main.head).toBe(4);
    expect(copy(view, "cut")).toBe("three");
    expect(view.state.doc.toString()).toBe("one");
  });

  it("allows line copy but not deletion in a read-only editor", () => {
    const view = make("one\ntwo", [1], [EditorState.readOnly.of(true)]);
    expect(copy(view, "cut")).toBe("one");
    expect(view.state.doc.toString()).toBe("one\ntwo");
    expect(view.state.selection.main.head).toBe(1);
  });

  it.each([
    { name: "one line", doc: "one\ntwo\nthree", carets: [1], heads: [4], twice: "one\none\ntwo\nthree" },
    { name: "two lines", doc: "one\ntwo\nthree", carets: [1, 5], heads: [4, 8], twice: null },
    { name: "a blank second line", doc: "one\n\nthree", carets: [1, 4], heads: [4, 5], twice: null },
    { name: "an unterminated last line", doc: "one\ntwo\nthree", carets: [1, 9], heads: [4, 13], twice: null },
    { name: "an empty last line", doc: "one\ntwo\n", carets: [1, 8], heads: [4, 8], twice: null },
    { name: "an adjacent empty last line", doc: "one\n", carets: [1, 4], heads: [4], twice: null },
  ])("keeps the line breaks when $name is pasted over the lines Copy selected", ({ doc, carets, heads, twice }) => {
    for (const run of [paste, (view: EditorView, text: string) => dispatchPaste(view, text)]) {
      const view = make(doc, carets, [EditorState.allowMultipleSelections.of(true)]);
      const text = copy(view);
      expect(view.state.selection.main.empty).toBe(false);
      run(view, text);
      expect(view.state.doc.toString()).toBe(doc);
      expect(view.state.selection.ranges.map((range) => range.head)).toEqual(heads);
      if (twice === null) continue;
      run(view, text);
      expect(view.state.doc.toString()).toBe(twice);
    }
  });

  it("preserves the selected empty last line when pasting the copy from history", () => {
    const view = make("one\n", [1, 4]);
    const text = copy(view);
    recordClipboard("other");
    const entry = clipboardHistory()[1]!;
    recordClipboard(entry.text, entry.linewise);
    dispatchPaste(view, text);
    expect(view.state.doc.toString()).toBe("one\n");
  });

  it.each(["target\nnext", "target\n", "one\n"])("keeps the copied blank line when replacing one line in %j", (doc) => {
    const text = copy(make("one\n\nthree", [1, 4]));
    const view = make(doc);
    const end = doc.indexOf("\n") + 1;
    view.dispatch({ selection: { anchor: 0, head: end } });
    dispatchPaste(view, text);
    expect(view.state.doc.toString()).toBe("one\n\n" + doc.slice(end));
  });

  it("adds no line break when a copied line replaces part of a line", () => {
    const view = make("one\ntwo", [1]);
    const text = copy(view);
    view.dispatch({ selection: { anchor: 5, head: 7 } });
    dispatchPaste(view, text);
    expect(view.state.doc.toString()).toBe("one\ntone");
  });

  it("pastes a linewise copy at the caret with its line break", () => {
    const view = make("one\ntarget", [1], [], { linePasteMode: "caret" });
    const text = copy(view);
    view.dispatch({ selection: { anchor: 7 } });
    dispatchPaste(view, text);
    expect(view.state.doc.toString()).toBe("one\ntarone\nget");
    expect(view.state.selection.main.head).toBe(11);
  });

  it("routes native at-caret paste through the configured mode instead of CodeMirror's paste-above", () => {
    const view = make("one\ntarget", [1], [], { linePasteMode: "caret" });
    const text = copy(view);
    view.dispatch({ selection: { anchor: 7 } });
    expect(paste(view, text)).toBe(true);
    expect(view.state.doc.toString()).toBe("one\ntarone\nget");
    expect(view.state.selection.main.head).toBe(11);
  });

  it("trims copied boundary whitespace when pasting in the middle of a line", () => {
    const view = make("  one  \ntar  get", [2], [], { linePasteMode: "trim" });
    const text = copy(view);
    view.dispatch({ selection: { anchor: 12 } });
    dispatchPaste(view, text);
    expect(view.state.doc.toString()).toBe("  one  \ntar one get");
    expect(view.state.selection.main.head).toBe(15);
  });

  it.each([4, 10])("trim mode still pastes above at line boundary column %s", (pos) => {
    const view = make("one\ntarget", [1], [], { linePasteMode: "trim" });
    const text = copy(view);
    view.dispatch({ selection: { anchor: pos } });
    dispatchPaste(view, text);
    expect(view.state.doc.toString()).toBe("one\none\ntarget");
    expect(view.state.selection.main.head).toBe(pos + 4);
  });

  it.each(["above", "caret", "trim"] as const)(
    "%s mode still replaces an existing selection with linewise text",
    (linePasteMode) => {
      const view = make("one\ntarget", [1], [], { linePasteMode });
      const text = copy(view);
      view.dispatch({ selection: { anchor: 5, head: 8 } });
      dispatchPaste(view, text);
      expect(view.state.doc.toString()).toBe("one\ntoneet");
      expect(view.state.selection.main.head).toBe(8);
    },
  );

  it("keeps the per-caret clipboard splitter for at-caret multicaret paste", () => {
    const view = make("a b\nc d", [1, 5], [], { linePasteMode: "caret" });
    recordClipboard("one\ntwo", true);
    dispatchPaste(view, "one\ntwo");
    expect(view.state.doc.toString()).toBe("aone b\nctwo d");
    expect(view.state.selection.ranges.map((range) => range.head)).toEqual([4, 11]);
  });

  it("trims each clipboard line for mid-line multicaret paste", () => {
    const view = make("a b\nc d", [1, 5], [], { linePasteMode: "trim" });
    recordClipboard("  one  \n  two  ", true);
    dispatchPaste(view, "  one  \n  two  ");
    expect(view.state.doc.toString()).toBe("aone b\nctwo d");
    expect(view.state.selection.ranges.map((range) => range.head)).toEqual([4, 11]);
  });

  it("pastes a copied caret line above the line through the context menu", async () => {
    const view = make("one\ntarget");
    const text = copy(view);
    expect(text).toBe("one");
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { readText: async () => text } });
    view.dispatch({ selection: { anchor: 7 } });

    await pasteEditorClipboard(view);

    expect(view.state.doc.toString()).toBe("one\none\ntarget");
    expect(view.state.selection.main.head).toBe(11);
  });

  it("tracks a line-wise cut before the line is removed", () => {
    const view = make("one\ntarget");
    const text = copy(view, "cut");
    expect(view.state.doc.toString()).toBe("target");
    expect(clipboardHistory()[0]).toEqual({ text: "one", linewise: true });
    view.dispatch({ selection: { anchor: 3 } });
    dispatchPaste(view, text);
    expect(view.state.doc.toString()).toBe("one\ntarget");
    expect(view.state.selection.main.head).toBe(7);
  });

  it("replaces a non-empty selection even when the copy was line-wise", () => {
    const view = make("one\ntarget");
    const text = copy(view);
    view.dispatch({ selection: { anchor: 5, head: 8 } });
    dispatchPaste(view, text);
    expect(view.state.doc.toString()).toBe("one\ntoneet");
    expect(view.state.selection.main.head).toBe(8);
  });

  it("pastes unmatched text at the caret", () => {
    const view = make("one\ntarget");
    copy(view);
    view.dispatch({ selection: { anchor: 7 } });
    dispatchPaste(view, "other\n");
    expect(view.state.doc.toString()).toBe("one\ntarother\nget");
  });

  it("does not treat a later selection copy as line-wise", () => {
    const view = make("one\ntarget");
    copy(view);
    view.dispatch({ selection: { anchor: 5, head: 8 } });
    const text = copy(view);
    expect(clipboardHistory()[0]).toEqual({ text: "arg", linewise: false });
    view.dispatch({ selection: { anchor: 7 } });
    dispatchPaste(view, text);
    expect(view.state.doc.toString()).toBe("one\ntarargget");
  });

  it("copies distinct caret lines and pastes the block once per distinct target line", () => {
    const view = make("one\ntwo", [1, 2, 5]);
    const text = copy(view);
    expect(text).toBe("one\ntwo");
    expect(clipboardHistory()[0]).toEqual({ text, linewise: true });
    view.dispatch({
      selection: EditorSelection.create(
        [1, 2, 4, 7].map((pos) => EditorSelection.cursor(pos)),
        2,
      ),
    });
    dispatchPaste(view, text);
    expect(view.state.doc.toString()).toBe("one\ntwo\none\none\ntwo\ntwo");
    expect(view.state.selection.ranges.map((r) => r.head)).toEqual([9, 10, 20, 23]);
    expect(view.state.selection.mainIndex).toBe(2);
  });

  it("keeps mixed empty and non-empty selections on the usual per-caret split path", () => {
    const view = make("one\ntwo");
    copy(view);
    view.dispatch({ selection: EditorSelection.create([EditorSelection.range(0, 2), EditorSelection.cursor(5)]) });
    dispatchPaste(view, "one");
    expect(view.state.doc.toString()).toBe("onee\ntonewo");
  });

  it.each([0, 3])("moves a caret at column %s down with its original line", (pos) => {
    const view = make("one", [pos]);
    const text = copy(view);
    view.dispatch({ selection: { anchor: pos } });
    dispatchPaste(view, text);
    expect(view.state.doc.toString()).toBe("one\none");
    expect(view.state.selection.main.head).toBe(pos + 4);
  });

  it("copies and pastes an empty caret line", () => {
    const view = make("", [0]);
    pasteEditorText(view, copy(view));
    expect(view.state.doc.toString()).toBe("\n");
    expect(view.state.selection.main.head).toBe(1);
  });

  it("uses document line breaks without counting CRLF as two document positions", () => {
    const view = make("one\r\ntwo", [1, 5], EditorState.lineSeparator.of("\r\n"));
    const text = copy(view);
    expect(text).toBe("one\r\ntwo");
    view.dispatch({ selection: { anchor: 2 } });
    dispatchPaste(view, text);
    expect(view.state.sliceDoc()).toBe("one\r\ntwo\r\none\r\ntwo");
    expect(view.state.selection.main.head).toBe(10);
  });

  it("leaves native paste to CodeMirror without inserting the line twice", () => {
    const view = make("one\ntarget", [1], clipboardFilesExtension);
    const text = copy(view);
    view.dispatch({ selection: { anchor: 7 } });
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", {
      value: { getData: () => text, files: [], types: ["text/plain"] },
    });
    view.contentDOM.dispatchEvent(event);
    expect(view.state.doc.toString()).toBe("one\none\ntarget");
    expect(view.state.selection.main.head).toBe(11);
  });

  it.each(["indentBlock", "indentEachLine"] as const)("keeps the original caret when reformatting with %s", (mode) => {
    const view = make(
      "if {\n  target\n}",
      [10],
      [indentUnit.of("  "), indentService.of((_cx, pos) => (pos === 0 ? 0 : 2)), pasteReindentFilter(mode)],
    );
    recordClipboard("      a();\n          b();", true);
    dispatchPaste(view, "      a();\n          b();");
    const inserted = mode === "indentBlock" ? "  a();\n      b();\n" : "  a();\n  b();\n";
    expect(view.state.doc.toString()).toBe(`if {\n${inserted}  target\n}`);
    expect(view.state.selection.main.head).toBe(10 + inserted.length);
    expect(view.state.doc.lineAt(view.state.selection.main.head).text).toBe("  target");
  });

  it.each(["indentBlock", "indentEachLine"] as const)(
    "keeps a pasted block's paste column in a language without a mode (#13897)",
    (mode) => {
      const view = make(
        "func a():\n\treturn 1\n\n",
        [20],
        [
          indentUnit.of("\t"),
          EditorState.tabSize.of(4),
          EditorState.languageData.of(() => [{ indentFromFallback: true }]),
          pasteReindentFilter(mode),
        ],
      );
      dispatchPaste(view, "var active: bool:\n    get():\n        return 1");
      expect(view.state.doc.toString()).toBe("func a():\n\treturn 1\nvar active: bool:\n\tget():\n\t\treturn 1\n");
    },
  );

  it("preserves paste event annotations for plain-text and normal paste", () => {
    const events: Array<string | undefined> = [];
    const view = make(
      "one\ntarget",
      [7],
      EditorView.updateListener.of((update) => {
        events.push(...update.transactions.map((tr) => tr.annotation(Transaction.userEvent)));
      }),
    );
    recordClipboard("one", true);
    dispatchPaste(view, "one");
    dispatchPaste(view, "one", "input.pastePlain");
    expect(events).toEqual(["input.paste", "input.pastePlain"]);
  });
});

describe("multi-caret paste", () => {
  const view = (doc: string, ranges: Array<[number, number]>) => {
    const v = new EditorView({
      state: EditorState.create({
        doc,
        selection: EditorSelection.create(
          ranges.length > 1
            ? ranges.map(([from, to]) => EditorSelection.range(from, to))
            : [EditorSelection.cursor(ranges[0]![0])],
        ),
        extensions: EditorState.allowMultipleSelections.of(true),
      }),
      parent: document.body,
    });
    views.push(v);
    return v;
  };

  it("pastes one line per caret when the counts match", () => {
    const line = 'icjsdiocjosid "" cdscsd';
    // A caret inside each pair of quotes (index 15), as in the issue.
    const v = view(
      Array(7).fill(line).join("\n"),
      Array.from({ length: 7 }, (_, i) => {
        const from = i * (line.length + 1) + 15;
        return [from, from] as [number, number];
      }),
    );
    pasteEditorText(v, "s\nd\nd\ns\nd\nd\ne");
    expect(v.state.doc.toString()).toBe(
      Array.from({ length: 7 }, (_, i) => `icjsdiocjosid "${"sddsdde"[i]}" cdscsd`).join("\n"),
    );
  });

  it("keeps a trailing newline as the last caret's empty line (issue #1828)", () => {
    const line = 'icjsdiocjosid "" cdscsd';
    // Seven carets, six copied lines with a trailing newline: split keeps the
    // empty seventh segment, so the last caret gets "" as the issue expects.
    const v = view(
      Array(7).fill(line).join("\n"),
      Array.from({ length: 7 }, (_, i) => {
        const from = i * (line.length + 1) + 15;
        return [from, from] as [number, number];
      }),
    );
    pasteEditorText(v, "s\nd\nd\ns\nd\nd\n");
    expect(v.state.doc.toString()).toBe(
      Array.from({ length: 7 }, (_, i) => `icjsdiocjosid "${"sddsdd"[i] ?? ""}" cdscsd`).join("\n"),
    );
  });

  it("drops the extra lines when there are more lines than carets (IDEA parity)", () => {
    // IntelliJ's ClipboardTextPerCaretSplitter gives caret i line i and simply
    // ignores the lines beyond the caret count: 2 carets + "x\ny\nz" → "x", "y".
    const v = view("a b", [
      [1, 1],
      [3, 3],
    ]);
    pasteEditorText(v, "x\ny\nz");
    expect(v.state.doc.toString()).toBe("ax by");
  });

  it("pastes empty lines into the extra carets when there are more carets than lines", () => {
    const v = view("a b c", [
      [1, 1],
      [3, 3],
      [5, 5],
    ]);
    pasteEditorText(v, "x\ny");
    expect(v.state.doc.toString()).toBe("ax by c");
  });

  it("repeats a single line at every caret", () => {
    const v = view("a b", [
      [1, 1],
      [3, 3],
    ]);
    pasteEditorText(v, "xyz");
    expect(v.state.doc.toString()).toBe("axyz bxyz");
  });

  it("treats a single copied line with a trailing newline as one line (IDEA parity)", () => {
    // IntelliJ's splitter ignores the trailing newline of a one-line clipboard,
    // so "x\n" at two carets repeats "x" instead of spreading "x" and "".
    const v = view("a b", [
      [1, 1],
      [3, 3],
    ]);
    pasteEditorText(v, "x\n");
    expect(v.state.doc.toString()).toBe("ax bx");
  });

  it("pastes the whole text at a single caret", () => {
    const v = view("a", [[1, 1]]);
    pasteEditorText(v, "x\ny");
    expect(v.state.doc.toString()).toBe("ax\ny");
  });
});
