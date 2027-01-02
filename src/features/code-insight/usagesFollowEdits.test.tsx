import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { EditorView } from "@codemirror/view";
import { _provideCodePreview, _provideDocumentAttacher } from "@/editor/api";
import { previewExtensions } from "@/editor/core/cm/preview";
import { installKeyboardDispatcher, useKeymap } from "@/platform/keymap";
import { openTestEditor } from "@/test/editorController";
import { provideToolWindowService } from "@/workbench/contributions";
import { UsagesView } from "./UsagesView";
import { usagesReportText } from "./usagesExport";
import { useUsageAccessOptions } from "./UsageAccessFilter";
import { activeUsageSearch, pinUsageTab, showUsageResults, useUsages, useUsagesOptions } from "./usages";

const PATH = "/p/a.ts";
const LIB = "/p/node_modules/lib/index.ts";
const OTHER = "/p/b.ts";
const TEXT = "class A {}\nnew A(1);\nnew A(2);\n";
const at = (line: number, path = PATH) => ({ path, range: { start: { line, col: 4 }, end: { line, col: 5 } } });
let editor: Awaited<ReturnType<typeof openTestEditor>>;

beforeEach(async () => {
  editor = await openTestEditor({ [PATH]: TEXT, [LIB]: TEXT, [OTHER]: TEXT.replaceAll("(", "(0") });
  _provideDocumentAttacher((path, options) => editor.controller.attachDocument(path, options));
  _provideCodePreview((path, editable) => previewExtensions(path, undefined, undefined, editable));
  provideToolWindowService({ show: () => {}, hide: () => {} } as never);
  useUsagesOptions.setState({ preview: true });
  await showUsageResults({ symbol: "A", locations: [at(1), at(2), at(1, OTHER)] });
});

afterEach(async () => {
  await editor.controller.manager.saveAll("explicit");
  cleanup();
  _provideDocumentAttacher(null);
  _provideCodePreview(null);
  editor.controller.stop();
  useUsages.setState({ tabs: [], active: null });
});

const row = (n: number) => screen.getByRole("treeitem", { name: new RegExp(`new A\\(${n}`) });

async function previewEditor() {
  const pane = await screen.findByRole("region", { name: "Preview" });
  const content = await waitFor(() => {
    const el = pane.querySelector<HTMLElement>("[contenteditable]");
    expect(el?.getAttribute("contenteditable")).toBe("true");
    expect(pane.querySelector(".cm-activeLine")).toBeInTheDocument();
    return el!;
  });
  return EditorView.findFromDOM(content)!;
}

it("jumps with F4 from the preview caret in another file without excluding results while editing", async () => {
  const uninstall = installKeyboardDispatcher(window);
  try {
    await editor.controller.openFile(OTHER);
    render(<UsagesView />);
    const selected = row(1);
    fireEvent.mouseDown(selected);
    const view = await previewEditor();
    view.focus();
    view.dispatch({ selection: { anchor: view.state.doc.line(3).from + 6 } });
    fireEvent.keyDown(view.contentDOM, { key: "Backspace", code: "Backspace" });
    fireEvent.keyDown(view.contentDOM, { key: "Delete", code: "Delete" });
    expect(selected).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(view.contentDOM, { key: "F4", code: "F4" });
    await waitFor(() => expect(editor.controller.activeSlot?.model.path).toBe(PATH));
    expect(editor.atCaret()).toBe(");");
  } finally {
    uninstall();
  }
});

it("edits the open file from the usage preview with shared undo, redo and save", async () => {
  render(<UsagesView />);
  fireEvent.mouseDown(row(1));
  const view = await previewEditor();
  const content = view.contentDOM;
  view.dispatch({ changes: { from: 0, insert: "// preview\n" }, userEvent: "input.type" });
  expect(editor.view().state.doc.line(1).text).toBe("// preview");
  const mod = /Mac/.test(navigator.platform) ? { metaKey: true } : { ctrlKey: true };
  fireEvent.keyDown(content, { key: "z", ...mod });
  expect(editor.view().state.doc.toString()).toBe(TEXT);
  fireEvent.keyDown(content, { key: "z", shiftKey: true, ...mod });
  expect(editor.view().state.doc.line(1).text).toBe("// preview");
  editor.prepend("// tab\n");
  expect(view.state.doc.line(1).text).toBe("// tab");
  fireEvent.keyDown(content, { key: "s", ...mod });
  await waitFor(() => expect(editor.controller.manager.get(PATH)?.getMeta().dirty).toBe(false));
});

it("updates Find counts after reopening a usage preview with unsaved edits", async () => {
  const uninstall = installKeyboardDispatcher(window);
  useKeymap.setState({ overrides: { "find.inFile": ["Ctrl+F"] } });
  try {
    const { container } = render(<UsagesView />);
    fireEvent.mouseDown(row(1));
    const first = await previewEditor();
    first.dispatch({ changes: { from: 0, insert: "// unsaved\n" } });
    act(() => useUsagesOptions.setState({ preview: false }));
    act(() => useUsagesOptions.setState({ preview: true }));
    const view = await previewEditor();
    expect(view.state.doc.line(1).text).toBe("// unsaved");
    fireEvent.keyDown(view.contentDOM, { key: "f", code: "KeyF", ctrlKey: true });
    fireEvent.change(container.querySelector("textarea")!, { target: { value: "new" } });
    await waitFor(() => expect(container).toHaveTextContent("/2"));
    editor.prepend("new A(3);\n");
    await waitFor(() => expect(container).toHaveTextContent("/3"));
  } finally {
    uninstall();
    useKeymap.setState({ overrides: {} });
  }
});

it("lets a library usage be selected and copied but refuses edits even before opening a tab", async () => {
  await showUsageResults({ symbol: "A", locations: [at(1, LIB)] });
  render(<UsagesView />);
  fireEvent.mouseDown(screen.getByRole("treeitem", { name: /^index\.ts/ }));
  const content = await screen.findByLabelText(`Preview of ${LIB}`);
  expect(content).toHaveTextContent("new A(1);");
  expect(content).toHaveAttribute("contenteditable", "false");
  const view = EditorView.findFromDOM(content)!;
  view.dispatch({ changes: { from: 0, insert: "bad" } });
  expect(view.state.doc.toString()).toBe(TEXT);
  expect(editor.controller.manager.get(LIB)?.getMeta().dirty).toBe(false);
});

it("keeps the editing caret when pinning results and follows the next selected usage", async () => {
  render(<UsagesView />);
  fireEvent.mouseDown(row(2));
  const view = await previewEditor();
  await waitFor(() => expect(view.state.selection.main.head).toBe(view.state.doc.line(3).from + 4));
  view.focus();
  view.dispatch({ changes: { from: 0, insert: "// hi\n" }, selection: { anchor: 5 } });
  act(() => pinUsageTab(useUsages.getState().active!, true));
  expect(view.state.selection.main.head).toBe(5);
  fireEvent.mouseDown(row(1));
  expect(view.state.selection.main.head).toBe(view.state.doc.line(3).from + 4);
});

it("opens a usage at its code after lines were added above it", async () => {
  render(<UsagesView />);
  editor.prepend("// 1\n// 2\n");
  fireEvent.doubleClick(row(2));
  await waitFor(() => expect(editor.atCaret()).toBe("A(2);"));
  // The rows and the exported report show the line the usage is on now.
  await waitFor(() => expect(row(2)).toHaveTextContent(/^5/));
  const search = activeUsageSearch(useUsages.getState())!;
  expect(usagesReportText(search, "/p", { read: true, write: true, imports: true }, new Set())).toContain(
    "        5  new A(2);",
  );
});

it("previews usages at their code after edits, and keeps the preview through edits of other files", async () => {
  const { container } = render(<UsagesView />);
  const marked = (line: number) =>
    container.querySelectorAll(".cm-line")[line]?.querySelector(".cm-activeLine .cm-openidea-searchResult");
  fireEvent.mouseDown(row(1));
  await waitFor(() => expect(marked(1)?.textContent).toBe("A"));
  const view = await previewEditor();
  editor.prepend("// 1\n");
  expect(marked(2)?.closest(".cm-line")).toHaveTextContent("new A(1);");
  fireEvent.mouseDown(row(2));
  await waitFor(() => expect(marked(3)?.closest(".cm-line")).toHaveTextContent("new A(2);"));
  expect(container.querySelectorAll(".cm-openidea-searchResult")).toHaveLength(2);
  await editor.controller.openFile(OTHER);
  editor.prepend("// 1\n");
  fireEvent.mouseDown(row(1));
  await waitFor(() => expect(marked(2)?.closest(".cm-line")).toHaveTextContent("new A(1);"));
  expect(await previewEditor()).toBe(view);
});

it.each(["added", "removed again"])(
  "previews a usage at its code when a line is %s before the preview loads",
  async (edit) => {
    const { container } = render(<UsagesView />);
    const current = () => container.querySelector(".cm-activeLine");
    if (edit === "removed again") editor.prepend("// 1\n");
    fireEvent.mouseDown(row(2));
    if (edit === "added") editor.prepend("// 1\n");
    else editor.view().dispatch({ changes: { from: 0, to: 5 } });
    await waitFor(() => expect(current()).toHaveTextContent("new A(2);"));
    expect(current()?.querySelector(".cm-openidea-searchResult")).toHaveTextContent("A");
  },
);

it("previews the selected usage at its code when the rest of the search listed it again", async () => {
  const { container } = render(<UsagesView />);
  const current = () => container.querySelector(".cm-activeLine");
  fireEvent.mouseDown(row(2));
  await waitFor(() => expect(current()).toHaveTextContent("new A(2);"));
  act(() => useUsages.setState((s) => ({ tabs: s.tabs.map((t) => ({ ...t, groups: structuredClone(t.groups) })) })));
  editor.prepend("// 1\n");
  act(() => useUsagesOptions.setState({ preview: false }));
  act(() => useUsagesOptions.setState({ preview: true }));
  await waitFor(() => expect(current()).toHaveTextContent("new A(2);"));
});

it("keeps the preview's marks when the file selected before loads late", async () => {
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => (finish = resolve));
  const { backend } = editor.controller.manager;
  const close = vi.spyOn(backend, "close");
  const original = backend.open.bind(backend);
  const open = vi.spyOn(backend, "open");
  open.mockImplementationOnce(async (path) => {
    await pending;
    return original(path);
  });
  const { container } = render(<UsagesView />);
  const current = () => container.querySelector(".cm-activeLine");
  fireEvent.mouseDown(screen.getByRole("treeitem", { name: /^b\.ts/ }));
  await waitFor(() => expect(open).toHaveBeenCalledWith(OTHER));
  fireEvent.mouseDown(row(1));
  await waitFor(() => expect(current()).toHaveTextContent("new A(1);"));
  editor.prepend("// 1\n");
  finish();
  await waitFor(() => expect(close).toHaveBeenCalledOnce());
  expect(editor.controller.manager.get(OTHER)).toBeUndefined();
  expect(current()).toHaveTextContent("new A(1);");
});

it("marks only the usages of a line the access filter leaves, after an edit above it", async () => {
  const usage = (col: number, access: "read" | "write") => ({
    path: PATH,
    line: 2,
    col,
    endCol: col + 1,
    text: "new A(2);",
    access,
  });
  useUsages.setState((s) => ({
    tabs: s.tabs.map((t) => ({ ...t, groups: [{ path: PATH, usages: [usage(4, "read"), usage(6, "write")] }] })),
  }));
  const { container } = render(<UsagesView />);
  const marked = () =>
    [...container.querySelectorAll(".cm-line")].flatMap((line, i) =>
      [...line.querySelectorAll(".cm-openidea-searchResult")].map((m) => `${i}:${m.textContent}`),
    );
  fireEvent.mouseDown(screen.getByRole("treeitem", { name: /^a\.ts/ }));
  await waitFor(() => expect(marked()).toEqual(["2:A", "2:2"]));
  editor.prepend("// 1\n");
  act(() => useUsageAccessOptions.setState({ read: true, write: false, imports: true }));
  await waitFor(() => expect(marked()).toEqual(["3:A"]));
  act(() => useUsageAccessOptions.setState({ read: true, write: true, imports: true }));
  expect(marked()).toEqual(["3:A", "3:2"]);
});

it("marks every usage of a line in the preview, but not those the access filter hides", async () => {
  const text = "  const x = foo();";
  editor.prepend("\n\n\n" + text + "\n");
  const usage = (col: number, endCol: number, access: "read" | "write") => ({
    path: "/p/a.ts",
    line: 3,
    col,
    endCol,
    text,
    access,
  });
  useUsages.setState({
    tabs: [
      {
        id: 124,
        symbol: "x",
        groups: [{ path: "/p/a.ts", usages: [usage(8, 9, "write"), usage(12, 15, "read")] }],
        loading: false,
        error: null,
        rerun: null,
        note: null,
        pinned: false,
      },
    ],
    active: 124,
  });
  render(<UsagesView />);
  fireEvent.mouseDown(screen.getByRole("treeitem", { name: /^a\.ts/ }));
  const marked = () =>
    [...screen.getByRole("region", { name: "Preview" }).querySelectorAll(".cm-openidea-searchResult")].map(
      (m) => m.textContent,
    );
  await waitFor(() => expect(marked()).toEqual(["x", "foo"]));
  act(() => useUsageAccessOptions.setState({ read: true, write: false, imports: true }));
  expect(marked()).toEqual(["foo"]);
  act(() => useUsageAccessOptions.setState({ read: true, write: true, imports: true }));
});
