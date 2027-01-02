import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { undo, undoDepth } from "@codemirror/commands";
import { EditorView } from "@codemirror/view";
import { _provideDocumentAttacher, type DocumentAttachment } from "@/editor/api";
import { createMemoryBackend } from "@/editor/core/backend";
import { attachDocument } from "@/editor/core/model/attachment";
import { DocumentManager, useDocMeta } from "@/editor/core/model/document";
import { executeAction } from "@/platform/actions";
import { clipboardDiffData, registerCompareActions } from "../compare";
import { DiffEditor } from "../DiffEditor";
import { diffInput } from "../diffInput";

const path = "/p/file.txt";
const original = "before\nold\nsame\nlast\nafter\n";
const selection = () => ({ from: original.indexOf("old"), to: original.indexOf("\nafter"), document: original });
let manager: DocumentManager;
let file: DocumentAttachment;

beforeEach(async () => {
  const backend = createMemoryBackend({ [path]: original });
  manager = new DocumentManager(backend, { settings: () => ({ files: { autoSave: false } }), notify: vi.fn() });
  manager.start();
  _provideDocumentAttacher((p, options) => attachDocument(manager, p, options));
  file = await attachDocument(manager, path);
});

afterEach(() => {
  cleanup();
  file.release();
  manager.stop();
  _provideDocumentAttacher(null);
  useDocMeta.setState({}, true);
});

const pane = (index: number) => EditorView.findFromDOM(document.querySelectorAll<HTMLElement>(".cm-editor")[index]!)!;
const apply = () => screen.getByRole("button", { name: "Apply All" });

it("leaves the file untouched when a clipboard preview is closed", async () => {
  const preview = render(<DiffEditor input={diffInput(clipboardDiffData(path, "replacement", null))} />);
  await waitFor(() => expect(apply()).toBeEnabled());
  expect(pane(0).state.doc.toString()).toBe("replacement");
  expect(pane(1).state.doc.toString()).toBe(original);
  preview.unmount();
  expect(file.text()).toBe(original);
  expect(file.dirty()).toBe(false);
});

it("applies the edited clipboard by keyboard in one undo step and keeps the file's line endings", async () => {
  const user = userEvent.setup();
  manager.byPath.get(path)!.setMeta({ lineEnding: "crLf" });
  const data = clipboardDiffData(path, "new\nsame\nend\n", null);
  render(<DiffEditor input={diffInput(data)} />);
  await waitFor(() => expect(apply()).toBeEnabled());
  act(() => pane(0).dispatch({ changes: { from: 0, insert: "edited " } }));
  expect(file.text()).toBe(original);
  screen.getByRole("button", { name: "Swap Sides" }).focus();
  await user.tab();
  expect(apply()).toHaveFocus();
  await user.keyboard("{Enter}");
  expect(pane(1).contentDOM).toHaveFocus();
  expect(file.text()).toBe("edited new\nsame\nend\n");
  expect(file.lineEnding()).toBe("crLf");
  expect(apply()).toBeDisabled();
  expect(undoDepth(pane(1).state)).toBe(1);
  act(() => {
    undo(pane(1));
  });
  expect(file.text()).toBe(original);
  expect(apply()).toBeEnabled();
});

it.each([
  ["old", "new\ntext\n\n"],
  ["old\n", "new\ntext"],
  ["", "new\n"],
])("leaves no difference in the last lines (%j to %j)", async (from, clipboard) => {
  file.edit({ from: 0, to: original.length, insert: from });
  render(<DiffEditor input={diffInput(clipboardDiffData(path, clipboard, null))} />);
  await waitFor(() => expect(apply()).toBeEnabled());
  fireEvent.click(apply());
  expect(file.text()).toBe(clipboard);
  expect(apply()).toBeDisabled();
});

it("keeps the positions on lines that don't change", async () => {
  const clipboard = original.replace("old", "much newer").replace("last", "end");
  render(<DiffEditor input={diffInput(clipboardDiffData(path, clipboard, null))} />);
  await waitFor(() => expect(apply()).toBeEnabled());
  act(() => pane(1).dispatch({ selection: { anchor: original.indexOf("same") } }));
  fireEvent.click(apply());
  expect(pane(1).state.selection.main.head).toBe(clipboard.indexOf("same"));
  expect(undoDepth(pane(1).state)).toBe(1);
});

it.each(["split", "unified"] as const)("applies to the tracked selection after swapping in %s mode", async (mode) => {
  const data = clipboardDiffData(path, "new\r\nsame\r\nchanged", selection());
  render(<DiffEditor input={diffInput({ ...data, mode })} />);
  await waitFor(() => expect(apply()).toBeEnabled());
  act(() => file.edit({ from: 0, insert: "prefix " }));
  const previous = pane(0);
  fireEvent.click(screen.getByRole("button", { name: "Swap Sides" }));
  await waitFor(() => expect(previous.dom.isConnected).toBe(false));
  await waitFor(() => expect(apply()).toBeEnabled());
  expect(pane(0).state.doc.toString()).toBe("old\nsame\nlast");
  fireEvent.click(apply());
  expect(file.text()).toBe("prefix before\nnew\nsame\nchanged\nafter\n");
  await waitFor(() => expect(apply()).toBeDisabled());
  expect(undoDepth(pane(0).state)).toBe(1);
  act(() => {
    undo(pane(0));
  });
  expect(file.text()).toBe("prefix " + original);
});

it("disables Apply All when identical and enables the focused action after a clipboard edit", async () => {
  const unregister = registerCompareActions();
  try {
    render(<DiffEditor input={diffInput(clipboardDiffData(path, original, null))} />);
    await waitFor(() => expect(document.querySelectorAll(".cm-editor")).toHaveLength(2));
    expect(apply()).toBeDisabled();
    expect(apply()).toHaveAttribute("data-tooltip", "Nothing to apply");
    act(() => {
      pane(0).focus();
      pane(0).dispatch({ changes: { from: 0, insert: "new " } });
    });
    await waitFor(() => expect(apply()).toBeEnabled());
    await act(() => executeAction("diff.applyAllClipboard"));
    expect(file.text()).toBe("new " + original);
  } finally {
    unregister();
  }
});

it.each([false, true])("disables Apply All when the file becomes read-only (selection %s)", async (part) => {
  render(<DiffEditor input={diffInput(clipboardDiffData(path, "new", part ? selection() : null))} />);
  await waitFor(() => expect(apply()).toBeEnabled());
  act(() => manager.byPath.get(path)!.setReadOnly(true));
  expect(apply()).toBeDisabled();
  expect(apply()).toHaveAttribute("data-tooltip", "File is read-only");
  fireEvent.click(apply());
  expect(file.text()).toBe(original);
});

it("explains a lost selection and leaves the external edit intact", async () => {
  const range = selection();
  render(<DiffEditor input={diffInput(clipboardDiffData(path, "new", range))} />);
  await waitFor(() => expect(apply()).toBeEnabled());
  act(() => file.edit({ from: 0, to: range.from + 1, insert: "outside" }));
  expect(apply()).toBeDisabled();
  expect(apply().getAttribute("data-tooltip")).toContain("selection no longer exists");
  fireEvent.click(apply());
  expect(file.text()).toBe("outside" + original.slice(range.from + 1));
});
