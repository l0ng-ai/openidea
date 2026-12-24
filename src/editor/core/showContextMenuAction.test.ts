import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";
import { executeAction } from "@/platform/actions";
import { registerEditorActions } from "./actions";

let dispose: () => void;
beforeAll(() => {
  dispose = registerEditorActions();
});
afterAll(() => dispose());
afterEach(() => document.body.replaceChildren());

/** The targets and points of the `contextmenu` events the action sends. */
function run() {
  const seen: { target: EventTarget | null; x: number; y: number }[] = [];
  const listen = (e: MouseEvent) => seen.push({ target: e.target, x: e.clientX, y: e.clientY });
  document.addEventListener("contextmenu", listen);
  executeAction("edit.showContextMenu");
  document.removeEventListener("contextmenu", listen);
  return seen;
}

const boxed = (el: HTMLElement, left: number, top: number, width: number, height: number) => {
  el.getBoundingClientRect = () => new DOMRect(left, top, width, height);
  return el;
};

it("opens the focused editor's menu at the caret and keeps the caret", () => {
  const view = new EditorView({ parent: document.body, doc: "one two", selection: { anchor: 4 } });
  const coords = vi.spyOn(view, "coordsAtPos").mockReturnValue({ left: 10, right: 10, top: 20, bottom: 40 });
  view.focus();
  expect(run()).toEqual([{ target: view.contentDOM, x: 10, y: 30 }]);
  expect(coords).toHaveBeenCalledWith(4);
  expect(view.state.selection.main.head).toBe(4);
  view.destroy();
});

it("opens the menu of the current row of a list or tree", () => {
  const tree = document.createElement("div");
  tree.tabIndex = 0;
  tree.setAttribute("aria-activedescendant", "row-1");
  const row = boxed(document.createElement("div"), 0, 100, 200, 20);
  row.id = "row-1";
  tree.append(row);
  document.body.append(tree);
  tree.focus();
  expect(run()).toEqual([{ target: row, x: 100, y: 110 }]);
});

it("opens the focused element's menu elsewhere", () => {
  const button = boxed(document.createElement("button"), 10, 10, 20, 20);
  document.body.append(button);
  button.focus();
  expect(run()).toEqual([{ target: button, x: 20, y: 20 }]);
});
