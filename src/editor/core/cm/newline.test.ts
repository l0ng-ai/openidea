// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { EditorSelection, EditorState, type Extension } from "@codemirror/state";
import { EditorView, keymap, runScopeHandlers, type Command } from "@codemirror/view";
import { indentUnit, type LanguageSupport } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { history, undo } from "@codemirror/commands";
import { EDITOR_KEY_COMMANDS } from "@/features/macros/editorKeys";
import { ModifiedRanges, saveCleanupChanges } from "../model/document";
import { editorBaseKeymap } from "./baseKeymap";
import { splitLine } from "./caretCommands";
import { startNewLine } from "./editing";
import { visibleGoalColumns } from "./verticalMotion";

const support = new Map<string, LanguageSupport>();
beforeAll(async () => {
  for (const name of ["Rust", "Python", "JavaScript"])
    // oxlint-disable-next-line no-await-in-loop -- three small grammars
    support.set(name, await languages.find((l) => l.name === name)!.load());
});

const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((v) => v.destroy()));

/** `|` marks carets, `[`/`]` a selection. */
function make(text: string, language = "Rust", extension: Extension = []) {
  const ranges: ReturnType<typeof EditorSelection.cursor>[] = [];
  let doc = "";
  let anchor = 0;
  for (const ch of text) {
    if (ch === "|") ranges.push(EditorSelection.cursor(doc.length));
    else if (ch === "[") anchor = doc.length;
    else if (ch === "]") ranges.push(EditorSelection.range(anchor, doc.length));
    else doc += ch;
  }
  const view = new EditorView({
    state: EditorState.create({
      doc,
      selection: EditorSelection.create(ranges),
      extensions: [
        EditorState.allowMultipleSelections.of(true),
        EditorState.tabSize.of(4),
        indentUnit.of("    "),
        history(),
        visibleGoalColumns,
        support.get(language)!,
        keymap.of(editorBaseKeymap),
        extension,
      ],
    }),
    parent: document.body,
  });
  views.push(view);
  return view;
}

const KEY_CODES = { Enter: 13, ArrowUp: 38, ArrowDown: 40 };
function press(view: EditorView, ...keys: (keyof typeof KEY_CODES)[]) {
  for (const key of keys)
    runScopeHandlers(view, new KeyboardEvent("keydown", { key, keyCode: KEY_CODES[key] }), "editor");
  return show(view);
}

function show(view: EditorView): string {
  let out = view.state.doc.toString();
  for (const r of [...view.state.selection.ranges].reverse()) out = out.slice(0, r.head) + "|" + out.slice(r.head);
  return out;
}

const run = (view: EditorView, command: Command) => {
  command(view);
  return show(view);
};

describe("Enter on a line with only an indent", () => {
  it("keeps the indent, so ↑ and ↓ stay in its column", () => {
    const v = make("fn a() {\n    b();|\n}");
    expect(press(v, "Enter", "Enter")).toBe("fn a() {\n    b();\n    \n    |\n}");
    expect(press(v, "ArrowUp")).toBe("fn a() {\n    b();\n    |\n    \n}");
    expect(press(v, "ArrowDown")).toBe("fn a() {\n    b();\n    \n    |\n}");
  });

  it("keeps it on every line of a run of Enters, in Python and JavaScript too", () => {
    expect(press(make("def a():\n    b()|", "Python"), "Enter", "Enter", "Enter")).toBe(
      "def a():\n    b()\n    \n    \n    |",
    );
    expect(press(make("if (a) {\n    b();|\n}", "JavaScript"), "Enter", "Enter", "Enter")).toBe(
      "if (a) {\n    b();\n    \n    \n    |\n}",
    );
  });

  it("keeps only what is before the caret", () => {
    expect(press(make("fn a() {\n    b();\n  |  \n}"), "Enter")).toBe("fn a() {\n    b();\n  \n    |\n}");
  });

  it("keeps it above code the caret is in front of", () => {
    expect(press(make("fn a() {\n    |b();\n}"), "Enter")).toBe("fn a() {\n    \n    |b();\n}");
  });

  it("keeps tabs as they are", () => {
    expect(press(make("fn a() {\n\tb();\n\t|\n}"), "Enter")).toMatch(/^fn a\(\) \{\n\tb\(\);\n\t\n[ \t]+\|\n\}$/);
  });

  it("does so at every caret", () => {
    expect(press(make("fn a() {\n    |\n    b();|\n    |\n}"), "Enter")).toBe(
      "fn a() {\n    \n    |\n    b();\n    |\n    \n    |\n}",
    );
  });

  it("removes a selected indent", () => {
    expect(press(make("fn a() {\n[    ]\n}"), "Enter")).toBe("fn a() {\n\n    |\n}");
    expect(press(make("fn a() {\n  [  b();]\n}"), "Enter")).toBe("fn a() {\n  \n    |\n}");
  });

  it("opens a block between braces as before", () => {
    expect(press(make("fn a() {|}"), "Enter")).toBe("fn a() {\n    |\n}");
    expect(press(make("fn a() {\n    if b {|}\n}"), "Enter")).toBe("fn a() {\n    if b {\n        |\n    }\n}");
  });

  it("is undone in one step", () => {
    const v = make("fn a() {\n    b();\n    |\n}");
    press(v, "Enter");
    expect(run(v, undo)).toBe("fn a() {\n    b();\n    |\n}");
  });

  it("leaves nothing on the blank lines once the file is saved", () => {
    const modified = new ModifiedRanges();
    const track = EditorView.updateListener.of((u) => modified.add(u.changes));
    const v = make("fn a() {\n    b();|\n}", "Rust", track);
    press(v, "Enter", "Enter");
    const changes = saveCleanupChanges(v.state, modified, {
      trim: true,
      finalNewline: false,
      protectLines: new Set([4]),
    });
    v.dispatch({ changes });
    expect(show(v)).toBe("fn a() {\n    b();\n\n    |\n}");
  });
});

describe("the other commands that break a line", () => {
  it("Start New Line keeps the indent of a blank line", () => {
    expect(run(make("fn a() {\n    b();\n  |  \n}"), startNewLine)).toBe("fn a() {\n    b();\n    \n    |\n}");
  });

  it("Split Line keeps the caret at its indent", () => {
    expect(run(make("fn a() {\n    |b();\n}"), splitLine)).toBe("fn a() {\n    |\n    b();\n}");
    expect(run(make("fn a() {\n    |\n}"), splitLine)).toBe("fn a() {\n    |\n    \n}");
  });

  it("a replayed macro types the same Enter", () => {
    expect(run(make("fn a() {\n    b();\n    |\n}"), EDITOR_KEY_COMMANDS.Enter!)).toBe(
      "fn a() {\n    b();\n    \n    |\n}",
    );
  });
});
