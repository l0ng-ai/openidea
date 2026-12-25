import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { EditorView } from "@codemirror/view";
import { useContextKeys } from "@/platform/context";
import { applyKeymapSettings, installKeyboardDispatcher, useKeymap } from "@/platform/keymap";
import { useProject } from "@/platform/project";
import { executeAction } from "@/platform/actions";
import { registerEditorActions } from "./actions";
import { editorController, useTabs } from "./controller";
import { initialTabsState } from "./model/tabs";

const ctrl = editorController();
const initialKeymap = useKeymap.getState();
const cleanup: (() => void)[] = [];
let disposeActions: () => void;
beforeAll(() => {
  disposeActions = registerEditorActions();
  ctrl.start();
});
afterAll(() => {
  ctrl.stop();
  disposeActions();
});
afterEach(() => {
  for (const undo of cleanup.splice(0).reverse()) undo();
  useTabs.setState(initialTabsState(), true);
  useContextKeys.setState({}, true);
  useKeymap.setState(initialKeymap, true);
});

function host(): HTMLElement {
  const el = document.createElement("div");
  document.body.appendChild(el);
  cleanup.push(() => el.remove());
  return el;
}

async function openEditor(): Promise<EditorView> {
  await ctrl.openFile("/p/a.ts", { focus: false });
  const slot = ctrl.activeSlot!;
  const view = slot.mount(host());
  ctrl.onMounted(slot);
  view.dispatch({
    changes: { from: 0, to: view.state.doc.length, insert: "selected code" },
    selection: { anchor: 0, head: 8 },
  });
  return view;
}

function ctrlEnter(target: HTMLElement): { event: KeyboardEvent; reached: () => boolean } {
  let reached = false;
  const listener = () => (reached = true);
  target.addEventListener("keydown", listener);
  const event = new KeyboardEvent("keydown", {
    key: "Enter",
    code: "Enter",
    ctrlKey: true,
    bubbles: true,
    cancelable: true,
  });
  target.dispatchEvent(event);
  target.removeEventListener("keydown", listener);
  return { event, reached: () => reached };
}

it("leaves Ctrl+Enter to a focused composer while a stale editorTextFocus is set (Windows keymap)", async () => {
  applyKeymapSettings("intellij-windows", {});
  cleanup.push(installKeyboardDispatcher(window));
  const editor = await openEditor();
  const composer = new EditorView({ doc: "explain this", parent: host() });
  cleanup.push(() => composer.destroy());
  composer.focus();
  expect(composer.hasFocus).toBe(true);
  // The stale context the editor leaves when focus returns from a menu and leaves at once.
  useContextKeys.setState({ editorTextFocus: true, textEditorActive: true, editorFocus: true });

  const { event, reached } = ctrlEnter(composer.contentDOM);
  expect(event.defaultPrevented).toBe(false);
  expect(reached()).toBe(true);
  expect(editor.state.doc.toString()).toBe("selected code");
});

it("still splits the line with Ctrl+Enter in the focused editor (Windows keymap)", async () => {
  applyKeymapSettings("intellij-windows", {});
  cleanup.push(installKeyboardDispatcher(window));
  const editor = await openEditor();
  editor.focus();
  useContextKeys.setState({ editorTextFocus: true, textEditorActive: true, editorFocus: true });

  const { event } = ctrlEnter(editor.contentDOM);
  expect(event.defaultPrevented).toBe(true);
  await expect.poll(() => editor.state.doc.toString()).not.toBe("selected code");
});

it("leaves the blank line of the editor behind a focused composer alone on Move Caret to Line End", async () => {
  const { settings } = useProject.getState();
  useProject.setState({ settings: { ...settings, editor: { smartKeys: { endOnBlankLine: true } } } });
  cleanup.push(() => useProject.setState({ settings }));
  const editor = await openEditor();
  const doc = "function f() {\n\n}";
  editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: doc }, selection: { anchor: 15 } });
  const composer = new EditorView({ doc: "explain this", parent: host() });
  cleanup.push(() => composer.destroy());
  composer.focus();
  useContextKeys.setState({ editorTextFocus: true, textEditorActive: true, editorFocus: true });

  await executeAction("editor.lineEnd");
  expect(editor.state.doc.toString()).toBe(doc);
});
