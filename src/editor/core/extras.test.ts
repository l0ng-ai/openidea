import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { EditorState, Transaction } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { indentService, indentUnit } from "@codemirror/language";
import { openPopup } from "@/editor/lsp/popupStore";
import { executeAction } from "@/platform/actions";
import { clearClipboardHistory, clipboardHistory, recordClipboard } from "./clipboardHistory";
import { pasteAsPlainText, pasteFromHistory } from "./extras";
import { pasteReindentFilter } from "./cm/prefs";
import { openPasteHistory } from "./view/PasteHistoryDialog";

vi.mock("./view/PasteHistoryDialog", () => ({ openPasteHistory: vi.fn() }));
vi.mock("@/platform/actions", () => ({ executeAction: vi.fn() }));

vi.mock("@/editor/lsp/popupStore", () => ({
  caretAnchor: vi.fn(() => ({ x: 0, y: 0 })),
  openPopup: vi.fn(),
}));

let view: EditorView;
const extra: EditorView[] = [];
beforeEach(() => {
  clearClipboardHistory();
  vi.clearAllMocks();
  view = new EditorView({ state: EditorState.create({ doc: "target" }), parent: document.body });
});
afterEach(() => {
  view.destroy();
  view.dom.remove();
  extra.splice(0).forEach((v) => v.destroy());
});

it("opens the chooser and pastes its result through the existing paste path", () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
  recordClipboard("older");
  recordClipboard("newer\nsecond line");
  view.dispatch({ selection: { anchor: 0, head: 6 } });
  pasteFromHistory(view);
  expect(openPopup).not.toHaveBeenCalled();
  const [target, paste] = vi.mocked(openPasteHistory).mock.calls[0]!;
  expect(target).toBe(view);
  const joined = "newer\nsecond line\nolder";
  paste(joined, false, "normal");
  expect(view.state.doc.toString()).toBe(joined);
  expect(clipboardHistory()[0]).toEqual({ text: joined, linewise: false });
  expect(writeText).toHaveBeenCalledWith(joined);
  expect(view.hasFocus).toBe(true);
});

it("pastes a chosen line-wise entry above the caret line and keeps its flag", () => {
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: vi.fn(async () => {}) } });
  recordClipboard("one", true);
  recordClipboard("selected text");
  view.dispatch({ selection: { anchor: 3 } });
  pasteFromHistory(view);
  const [, paste] = vi.mocked(openPasteHistory).mock.calls[0]!;
  paste("one", true, "normal");
  expect(view.state.doc.toString()).toBe("one\ntarget");
  expect(view.state.selection.main.head).toBe(7);
  expect(clipboardHistory()[0]).toEqual({ text: "one", linewise: true });
});

it.each(["normal", "plain"] as const)("dispatches %s history paste with the matching user event", (mode) => {
  const text = "      a();\n          b();";
  const readText = vi.fn().mockResolvedValue("unrelated clipboard text");
  const writeText = vi.fn().mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { readText, writeText } });
  const events: Array<string | undefined> = [];
  const v = new EditorView({
    doc: "if {\n  target\n}",
    selection: { anchor: 10 },
    extensions: [
      indentUnit.of("  "),
      indentService.of((_cx, pos) => (pos === 0 ? 0 : 2)),
      pasteReindentFilter("indentEachLine"),
      EditorView.updateListener.of((update) => {
        events.push(...update.transactions.map((tr) => tr.annotation(Transaction.userEvent)));
      }),
    ],
    parent: document.body,
  });
  extra.push(v);
  recordClipboard(text, true);
  pasteFromHistory(v);
  const [, paste] = vi.mocked(openPasteHistory).mock.calls[0]!;
  paste(text, true, mode);
  expect(events).toEqual([mode === "plain" ? "input.pastePlain" : "input.paste"]);
  expect(v.state.doc.toString()).toBe(
    mode === "plain" ? `if {\n${text}\n  target\n}` : "if {\n  a();\n  b();\n  target\n}",
  );
  expect(clipboardHistory()[0]).toEqual({ text, linewise: true });
  expect(writeText).toHaveBeenCalledWith(text);
  expect(readText).not.toHaveBeenCalled();
  expect(v.hasFocus).toBe(true);
});

it("keeps the existing empty-history hint", () => {
  pasteFromHistory(view);
  expect(openPasteHistory).not.toHaveBeenCalled();
  expect(executeAction).toHaveBeenCalledWith("editor.showHint", {
    text: "Nothing to paste: the clipboard history is empty",
  });
});

it.each(["indentBlock", "indentEachLine"] as const)(
  "pastes line-wise as plain text without %s reformatting",
  async (mode) => {
    const text = "      a();\n          b();";
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { readText: async () => text } });
    const v = new EditorView({
      doc: "if {\n  target\n}",
      selection: { anchor: 10 },
      extensions: [indentUnit.of("  "), indentService.of((_cx, pos) => (pos === 0 ? 0 : 2)), pasteReindentFilter(mode)],
      parent: document.body,
    });
    extra.push(v);
    recordClipboard(text, true);
    await pasteAsPlainText(v);
    expect(v.state.doc.toString()).toBe(`if {\n${text}\n  target\n}`);
    expect(v.state.selection.main.head).toBe(10 + text.length + 1);
  },
);

it.each([true, false])("handles an empty plain-text clipboard with line-wise flag %s", async (linewise) => {
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { readText: async () => "" } });
  if (linewise) recordClipboard("", true);
  view.dispatch({ selection: { anchor: 3 } });
  await pasteAsPlainText(view);
  expect(view.state.doc.toString()).toBe(linewise ? "\ntarget" : "target");
  expect(view.state.selection.main.head).toBe(linewise ? 4 : 3);
});
