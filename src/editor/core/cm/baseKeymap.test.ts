import { history } from "@codemirror/commands";
import { EditorView, keymap } from "@codemirror/view";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { editorBaseKeymap } from "./baseKeymap";

let view: EditorView;

beforeEach(() => {
  vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (X11; Linux x86_64)");
  view = new EditorView({ doc: "before", extensions: [history(), keymap.of(editorBaseKeymap)], parent: document.body });
  view.focus();
  view.dispatch({ changes: { from: 6, insert: " after" }, userEvent: "input.type" });
});

afterEach(() => {
  view.destroy();
  vi.restoreAllMocks();
});

function press(key: string, code: string, options: KeyboardEventInit = {}) {
  const event = new KeyboardEvent("keydown", { key, code, ctrlKey: true, bubbles: true, cancelable: true, ...options });
  view.contentDOM.dispatchEvent(event);
  return event;
}

it("undoes and redoes on Linux when WebKit reports a Cyrillic letter and keyCode 0", () => {
  expect(press("я", "KeyZ").defaultPrevented).toBe(true);
  expect(view.state.doc.toString()).toBe("before");
  expect(press("Я", "KeyZ", { shiftKey: true }).defaultPrevented).toBe(true);
  expect(view.state.doc.toString()).toBe("before after");
});

it("keeps shortcuts for Latin layouts character-based", () => {
  press("y", "KeyZ"); // QWERTZ's Y is not Undo.
  expect(view.state.doc.toString()).toBe("before after");
  press("z", "KeyW"); // AZERTY's Z is Undo.
  expect(view.state.doc.toString()).toBe("before");
});

it.each([
  ["plain typing", { ctrlKey: false }],
  ["AltGr", { altKey: true, modifierAltGraph: true }],
  ["composition", { isComposing: true }],
])("does not handle %s as Undo", (_, options) => {
  expect(press("я", "KeyZ", options).defaultPrevented).toBe(false);
  expect(view.state.doc.toString()).toBe("before after");
});
