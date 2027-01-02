import { javaLanguage } from "@codemirror/lang-java";
import { EditorState, type Extension } from "@codemirror/state";
import { Direction, EditorView } from "@codemirror/view";
import { expect, it } from "vitest";
import { columnModeExtension, setColumnMode } from "./columnMode";
import { statementSelect } from "./statementSelect";

/** Simulate a click at the marked offset, with the final glyph ending at x = 100. */
function select(source: string, event: MouseEventInit = {}, language: Extension = javaLanguage, column = false) {
  const pos = source.indexOf("|");
  const doc = source.replace("|", "");
  let state = EditorState.create({ doc, extensions: [language, statementSelect, columnModeExtension] });
  if (column) state = state.update({ effects: setColumnMode.of(true) }).state;
  const view = {
    state,
    posAtCoords: () => pos,
    coordsAtPos: () => ({ right: 100 }),
    textDirectionAt: () => Direction.LTR,
  } as unknown as EditorView;
  const click = new MouseEvent("mousedown", { detail: 2, clientX: 105, ...event });
  const [handler] = state.facet(EditorView.mouseSelectionStyle);
  const range = handler?.(view, click)?.get(click, false, false).main;
  return range && doc.slice(range.from, range.to);
}

it.each([
  ["    int n = 1;|\n", "int n = 1;"],
  ['    throw new Error(\n        "中文");|\n', 'throw new Error(\n        "中文");'],
  ["    first(); second();|", "second();"],
  ["    run();  | \t", "run();"],
  ["    run();|   ", "run();"],
  ["    if (ok) run();|", "run();"],
])("selects only the Java statement ending at %s", (source, expected) => {
  expect(select(source)).toBe(expected);
});

it.each([
  "run();| // comment",
  "run(); // comment|",
  "run(); // comment;|",
  "run();| next();",
  "run|();",
  "return name|",
  "if (ok) {|",
  "for (int i = 0;|\n i < 5; i++) run();",
  "for (int i = 0; i < 5;|\n i++) run();",
  ";|",
])("leaves selection to the editor in %s", (source) => {
  expect(select(source)).toBeUndefined();
});

it("ignores a click on the semicolon itself, missing syntax and column mode", () => {
  expect(select("run();|", { clientX: 99 })).toBeUndefined();
  expect(select("run();|", {}, [])).toBeUndefined();
  expect(select("run();|", {}, javaLanguage, true)).toBeUndefined();
});

it.each([{ shiftKey: true }, { altKey: true }, { ctrlKey: true }, { metaKey: true }, { detail: 3 }, { button: 2 }])(
  "ignores other gestures %o",
  (event) => expect(select("run();|", event)).toBeUndefined(),
);
