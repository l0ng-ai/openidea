import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { EditorView } from "@codemirror/view";
import { _provideCodePreview, _provideDocumentAttacher } from "@/editor/api";
import { previewExtensions } from "@/editor/core/cm/preview";
import { setContext } from "@/platform/context";
import { useProject } from "@/platform/project";
import { commands } from "@/platform/ipc";
import { deferred } from "@/test/deferred";
import { openTestEditor } from "@/test/editorController";
import { ContextMenuHost, hideContextMenu } from "@/ui";
import { activate as activateVcs } from "@/features/vcs";
import { useVcs } from "@/features/vcs/store";
import { FindInFilesOverlay } from "../find/FindInFiles";
import { FindToolWindow } from "../find/FindToolWindow";
import { takePreview } from "../find/preview";
import { hideFindPopup, showFindPopup } from "../find/store";
import { disposeFindWindow, openInFindWindow, useFindViewOptions } from "../find/windowStore";

const path = "/p/a.txt";
const line = { author: "Ada Lane", timeMs: Date.UTC(2025, 3, 2), commit: "a".repeat(40), summary: "Add order" };
const annotate = "Annotate with Git Blame";
const close = "Close Annotations";
let editor: Awaited<ReturnType<typeof openTestEditor>>;
let dispose: () => void;

vi.mock(import("@/platform/textSearch"), async (original) => ({
  ...(await original()),
  streamSearch: async (_id, _query, onFile) => {
    for (const relPath of ["a.txt", "b.txt"]) {
      onFile({
        path: "/p/" + relPath,
        relPath,
        matches: [{ line: 0, text: "order", ranges: [[0, 5]], textOffset: 0 }],
      });
    }
    return { files: 2, matches: 2, limitHit: false, cancelled: false, elapsedMs: 0 };
  },
}));

beforeEach(async () => {
  vi.spyOn(commands, "searchValidate").mockResolvedValue({ status: "ok", data: null });
  vi.spyOn(commands, "vcsBlame").mockResolvedValue({ status: "ok", data: [line] });
  vi.spyOn(commands, "vcsLog").mockResolvedValue({ status: "ok", data: [] });
  dispose = activateVcs();
  useVcs.setState({ available: true, root: "/p", roots: ["/p"], repo: "/p" });
  setContext("vcsAvailable", true);
  editor = await openTestEditor({ [path]: "order A", "/p/b.txt": "order B" });
  _provideDocumentAttacher((file, options) => editor.controller.attachDocument(file, options));
  _provideCodePreview((file, editable) => previewExtensions(file, undefined, undefined, editable));
});

afterEach(() => {
  cleanup();
  takePreview(path)?.release();
  hideContextMenu();
  hideFindPopup();
  disposeFindWindow();
  editor.controller.stop();
  _provideDocumentAttacher(null);
  _provideCodePreview(null);
  dispose();
  useVcs.setState(useVcs.getInitialState(), true);
  useProject.setState({ settings: null });
  setContext("vcsAvailable", false);
  vi.restoreAllMocks();
});

const preview = () => screen.getByRole("region", { name: "Preview" });
const query = () => screen.getByLabelText("Text to find");
const selected = () => screen.getByRole("option", { selected: true });
const item = (name: string) => screen.queryByRole("menuitem", { name });
const gutter = (root = preview()) => fireEvent.contextMenu(root.querySelector(".cm-lineNumbers .cm-gutterElement")!);
const blame = (root = preview()) => root.querySelector(".cm-vcs-blame");
const previewView = () => EditorView.findFromDOM(preview().querySelector(".cm-content")!)!;

async function openDialog() {
  render(
    <>
      <FindInFilesOverlay />
      <ContextMenuHost />
    </>,
  );
  act(() => showFindPopup(false, { query: "order" }));
  await waitFor(() => expect(preview()).toHaveTextContent("order A"));
}

function gitSwitch(enabled: boolean) {
  act(() => {
    useProject.setState({ settings: { vcs: { git: { enabled } } } as never });
    if (enabled) {
      useVcs.setState({ available: true, root: "/p", roots: ["/p"], repo: "/p" });
      setContext("vcsAvailable", true);
    }
  });
}

async function openToolWindow() {
  useFindViewOptions.setState({ preview: true, groupByDirectory: false });
  openInFindWindow(
    {
      pattern: "order",
      isRegex: false,
      wholeWord: false,
      caseSensitive: true,
      include: [],
      exclude: [],
      scope: { kind: "project" },
      maxMatches: 0,
    },
    "order",
  );
  render(
    <>
      <FindToolWindow />
      <ContextMenuHost />
    </>,
  );
  const rows = await screen.findAllByRole("treeitem", { name: /order/ });
  fireEvent.mouseDown(rows[0]!, { button: 0 });
  await waitFor(() => expect(preview()).toHaveTextContent("order A"));
}

describe("Find preview gutter", () => {
  it("annotates and closes in the dialog independently of the same tab", async () => {
    await openDialog();
    const result = selected();
    const tab = editor.view().dom;
    gutter();
    expect(screen.queryAllByRole("menuitem", { name: annotate })).toHaveLength(1);
    expect(item("Appearance")).toBeInTheDocument();
    fireEvent.click(item(annotate)!);
    await waitFor(() => expect(blame()).toHaveTextContent("Lane"));
    expect(blame()?.querySelector(`[data-commit="${line.commit}"] .cm-vcs-blame-date`)).not.toBeEmptyDOMElement();
    expect(blame(tab)).toBeNull();
    expect(query()).toHaveValue("order");
    expect(selected()).toBe(result);
    gutter(tab);
    expect(screen.queryAllByRole("menuitem", { name: annotate })).toHaveLength(1);
    fireEvent.click(item(annotate)!);
    await waitFor(() => expect(blame(tab)).toHaveTextContent("Lane"));
    gutter();
    fireEvent.click(item(close)!);
    expect(blame()).toBeNull();
    expect(blame(tab)).toHaveTextContent("Lane");
    gutter();
    expect(screen.queryAllByRole("menuitem", { name: annotate })).toHaveLength(1);
    fireEvent.click(item(annotate)!);
    await waitFor(() => expect(blame()).toHaveTextContent("Lane"));
    gutter(tab);
    fireEvent.click(item(close)!);
    expect(blame(tab)).toBeNull();
    expect(blame()).toHaveTextContent("Lane");
    expect(query()).toHaveValue("order");
    expect(selected()).toBe(result);
  });

  it("opens from the keyboard in the tool window and returns focus to the preview", async () => {
    await openToolWindow();
    const content = previewView().contentDOM;
    content.focus();
    fireEvent.keyDown(content, { key: "ContextMenu" });
    expect(screen.queryAllByRole("menuitem", { name: annotate })).toHaveLength(1);
    fireEvent.keyDown(document.activeElement!, { key: "Enter" });
    await waitFor(() => expect(blame()).toHaveTextContent("Lane"));
    expect(content).toHaveFocus();
    gutter();
    expect(item(close)).toBeInTheDocument();
    fireEvent.click(item(close)!);
    expect(blame()).toBeNull();
  });

  it.each(["untracked", "outside Git"])("keeps the usual menu without blame for files %s", async (kind) => {
    if (kind === "untracked") {
      useVcs.setState({
        byPath: new Map([[path, { path, relPath: "a.txt", staged: null, unstaged: "untracked", renamedFrom: null }]]),
      });
    } else {
      useVcs.setState({ available: false, roots: [] });
      setContext("vcsAvailable", false);
    }
    await openDialog();
    const view = previewView();
    const wrapped = view.lineWrapping;
    gutter();
    expect(screen.queryAllByRole("menuitemcheckbox", { name: "Soft-Wrap" })).toHaveLength(1);
    expect(item(annotate)).toBeNull();
    fireEvent.click(screen.getByText("Soft-Wrap"));
    await waitFor(() => expect(view.contentDOM.classList.contains("cm-lineWrapping")).toBe(!wrapped));
    expect(commands.vcsBlame).not.toHaveBeenCalled();
  });

  it("ignores a late blame after switching files", async () => {
    const request = deferred<Awaited<ReturnType<typeof commands.vcsBlame>>>();
    vi.mocked(commands.vcsBlame).mockReturnValueOnce(request.promise);
    await openDialog();
    const view = previewView();
    gutter();
    expect(screen.queryAllByRole("menuitem", { name: annotate })).toHaveLength(1);
    fireEvent.click(item(annotate)!);
    await waitFor(() => expect(commands.vcsBlame).toHaveBeenCalledWith(path, null, null));
    fireEvent.keyDown(query(), { key: "ArrowDown" });
    await waitFor(() => expect(preview()).toHaveTextContent("order B"));
    const dispatch = vi.spyOn(view, "dispatch");
    await act(async () => request.resolve({ status: "ok", data: [line] }));
    expect(dispatch).not.toHaveBeenCalled();
    expect(blame()).toBeNull();
    gutter();
    expect(screen.queryAllByRole("menuitem", { name: annotate })).toHaveLength(1);
  });

  it("applies enabling Git to a preview that was already open", async () => {
    gitSwitch(false);
    await openDialog();
    const view = previewView();
    const result = selected();
    gutter();
    expect(item(annotate)).toBeNull();
    act(hideContextMenu);
    gitSwitch(true);
    gutter();
    expect(screen.queryAllByRole("menuitem", { name: annotate })).toHaveLength(1);
    fireEvent.click(item(annotate)!);
    await waitFor(() => expect(commands.vcsBlame).toHaveBeenCalledWith(path, null, null));
    await waitFor(() => expect(blame()).toHaveTextContent("Lane"));
    expect(previewView()).toBe(view);
    expect(query()).toHaveValue("order");
    expect(selected()).toBe(result);
  });

  it("removes preview blame after Git is disabled", async () => {
    await openDialog();
    gutter();
    expect(screen.queryAllByRole("menuitem", { name: annotate })).toHaveLength(1);
    fireEvent.click(item(annotate)!);
    await waitFor(() => expect(blame()).toHaveTextContent("Lane"));
    gitSwitch(false);
    expect(blame()).toBeNull();
  });

  it.each([false, true])(
    "discards a pending tool window result on Git disable, keeping edits (re-enable: %s)",
    async (reenable) => {
      const request = deferred<Awaited<ReturnType<typeof commands.vcsBlame>>>();
      vi.mocked(commands.vcsBlame).mockReturnValueOnce(request.promise);
      await openToolWindow();
      const view = previewView();
      act(() => view.dispatch({ changes: { from: 0, insert: "pending " } }));
      gutter();
      expect(screen.queryAllByRole("menuitem", { name: annotate })).toHaveLength(1);
      fireEvent.click(item(annotate)!);
      await waitFor(() => expect(commands.vcsBlame).toHaveBeenCalledWith(path, null, null));
      gitSwitch(false);
      if (reenable) gitSwitch(true);
      await act(async () => request.resolve({ status: "ok", data: [line] }));
      expect(previewView()).toBe(view);
      expect(view.state.doc.toString()).toBe("pending order A");
      expect(blame()).toBeNull();
      if (!reenable) gitSwitch(true);
      gutter();
      fireEvent.click(item(annotate)!);
      await waitFor(() => expect(blame()).toHaveTextContent("Lane"));
      gitSwitch(false);
      expect(blame()).toBeNull();
    },
  );
});
