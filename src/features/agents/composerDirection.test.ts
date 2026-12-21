import { afterEach, expect, it } from "vitest";
import { EditorView } from "@codemirror/view";
import { lineDirectionExtensions } from "./composerEditor";

let view: EditorView | null = null;
afterEach(() => {
  view?.destroy();
  view = null;
});

it("lets each composer line follow its own direction, also after typing a new line", () => {
  view = new EditorView({ doc: "سلام\nhello", extensions: lineDirectionExtensions(), parent: document.body });
  view.dispatch({ changes: { from: view.state.doc.length, insert: "\nخط سوم" } });
  const lines = [...view.contentDOM.querySelectorAll(".cm-line")];
  expect(lines).toHaveLength(3);
  for (const line of lines) expect(line.getAttribute("dir")).toBe("auto");
});
