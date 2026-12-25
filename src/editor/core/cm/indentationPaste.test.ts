import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { indentUnit, type LanguageSupport } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { EditorSelection, EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { validateEditorExtras } from "@/platform/editorSettings";
import { completedSyntaxState } from "@/test/syntax";
import { fallbackIndent } from "./languages";
import { prefsExtension } from "./prefs";

const MODES = ["indentBlock", "indentEachLine"] as const;

let python: LanguageSupport;
beforeAll(async () => {
  python = await languages.find((l) => l.name === "Python")!.load();
});

const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((v) => v.destroy()));

/** Pastes `text` at `|` in `doc` with Reformat on paste set to `mode`. */
function paste(language: string, extensions: Extension, mode: (typeof MODES)[number], doc: string, text: string) {
  const at = doc.indexOf("|");
  const state = EditorState.create({
    doc: doc.replace("|", ""),
    selection: EditorSelection.cursor(at),
    extensions: [
      extensions,
      prefsExtension({
        prefs: validateEditorExtras({ smartKeys: { reformatOnPaste: mode } }),
        path: "",
        showWhitespace: false,
        hardWrapAt: 120,
        readOnly: false,
        language,
      }),
    ],
  });
  const view = new EditorView({ state: completedSyntaxState(state), parent: document.body });
  views.push(view);
  view.dispatch({ changes: { from: at, insert: text }, userEvent: "input.paste" });
  return view.state.doc.toString();
}

describe("paste in GDScript", () => {
  const gdscript = [indentUnit.of("\t"), EditorState.tabSize.of(4), fallbackIndent("gdscript")];
  const BLOCK = [
    "var active: bool:",
    "    get():",
    "        return target.active",
    "    set(value):",
    "        target.active = value",
    "",
    "",
    "func _on_active_changed(is_active: bool) -> void:",
    "    highlight.visible = is_active",
  ].join("\n");
  const TABBED = BLOCK.replace(/ {4}/g, "\t");
  const BODY = "func _ready() -> void:\n\tvar x := 1\n\tprint(x)\n";

  it.each(MODES)("keeps a block pasted at column 0 there, in tabs (%s)", (mode) => {
    expect(paste("gdscript", gdscript, mode, BODY + "|", BLOCK)).toBe(BODY + TABBED);
  });

  it.each(MODES)("keeps the structure of a block pasted at the body's indentation (%s)", (mode) => {
    const nested = TABBED.replace(/^(?=.)/gm, "\t");
    expect(paste("gdscript", gdscript, mode, BODY + "\t|", BLOCK)).toBe(BODY + nested);
  });
});

describe("paste into an empty block", () => {
  it.each(MODES)("indents the pasted lines as its body (%s)", (mode) => {
    const text = "if ready:\n    start()";
    expect(paste("python", [python, indentUnit.of("    ")], mode, "def run():\n|", text)).toBe(
      "def run():\n    if ready:\n        start()",
    );
    expect(paste("gdscript", [indentUnit.of("\t"), fallbackIndent("gdscript")], mode, "func run():\n|", text)).toBe(
      "func run():\n\tif ready:\n\t\tstart()",
    );
  });
});

describe("paste in Python", () => {
  const BLOCK = [
    "class Active:",
    "    def get(self):",
    "        return self.target.active",
    "",
    "",
    "def on_active_changed(is_active):",
    "    highlight.visible = is_active",
  ].join("\n");
  const BODY = "def ready():\n    x = 1\n    print(x)\n";

  it.each(MODES)("keeps a block pasted at column 0 there (%s)", (mode) => {
    expect(paste("python", [python, indentUnit.of("    ")], mode, BODY + "|", BLOCK)).toBe(BODY + BLOCK);
  });

  it.each(MODES)("shifts a block pasted at the body's indentation as a whole (%s)", (mode) => {
    const nested = BLOCK.replace(/^(?=.)/gm, "    ");
    expect(paste("python", [python, indentUnit.of("    ")], mode, BODY + "    |", BLOCK)).toBe(BODY + nested);
  });
});
