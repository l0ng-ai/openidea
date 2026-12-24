import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { EditorView } from "@codemirror/view";
import { executeAction, getAction } from "@/platform/actions";
import { useEditorRegistry, type TextEditorHandle } from "@/editor/api";
import englishText from "@/platform/locales/text/en.json";
import chineseText from "@/platform/locales/text/zh.json";
import { registerEditorActions } from "./actions";

let dispose: () => void;
beforeAll(() => {
  dispose = registerEditorActions();
});
afterAll(() => {
  dispose();
});
afterEach(() => {
  useEditorRegistry.setState({ active: null });
  if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
});

describe("Edit › Show Context Menu", () => {
  it("is listed for the Keymap with localized titles", () => {
    const action = getAction("edit.showContextMenu");
    expect(action).toMatchObject({ title: "Show Context Menu", category: "Edit" });
    expect(englishText).toHaveProperty([action!.title], action!.title);
    expect(chineseText).toHaveProperty([action!.title], expect.any(String));
  });

  it("opens the editor menu at the caret of the focused editor", () => {
    const contentDOM = document.createElement("div");
    const dom = document.createElement("div");
    dom.append(contentDOM);
    document.body.append(dom);
    const coords = { left: 10, top: 20, bottom: 40 };
    const view = {
      dom,
      contentDOM,
      state: { selection: { main: { head: 42 } } },
      coordsAtPos: vi.fn(() => coords),
    } as unknown as EditorView;
    const handle = { view, ctx: {} } as unknown as TextEditorHandle;
    useEditorRegistry.setState({ active: handle });
    contentDOM.tabIndex = -1;
    contentDOM.focus();
    const seen: MouseEvent[] = [];
    contentDOM.addEventListener("contextmenu", (e) => seen.push(e));
    executeAction("edit.showContextMenu");
    expect(seen).toHaveLength(1);
    expect(view.coordsAtPos).toHaveBeenCalledWith(42);
    // The menu positions at the caret, so posAtCoords reads the selection head and keeps it.
    expect(seen[0]!.clientX).toBe(10);
    expect(seen[0]!.clientY).toBe(30);
    dom.remove();
  });

  it("opens the focused element's menu outside the editor", () => {
    const row = document.createElement("div");
    row.tabIndex = -1;
    document.body.append(row);
    const seen: MouseEvent[] = [];
    row.addEventListener("contextmenu", (e) => seen.push(e));
    row.focus();
    executeAction("edit.showContextMenu");
    expect(seen).toHaveLength(1);
    row.remove();
  });
});
