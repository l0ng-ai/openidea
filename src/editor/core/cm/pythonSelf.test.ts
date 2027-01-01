import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { autocompletion, closeBrackets, completionStatus } from "@codemirror/autocomplete";
import { deleteCharBackward, history, undo } from "@codemirror/commands";
import type { LanguageSupport } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { EditorSelection, EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { validateEditorExtras } from "@/platform/editorSettings";
import { prefsExtension } from "./prefs";
import { insertTab } from "./smartKeys";

let python: LanguageSupport;
beforeAll(async () => {
  python = await languages.find((l) => l.name === "Python")!.load();
});

const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((v) => v.destroy()));

/** An editor on `text`, its caret(s) at `|`. */
function make(
  text: string,
  smartKeys: Record<string, unknown> = {},
  language = "python",
  readOnly = false,
  extra: Extension = [],
) {
  const parts = text.split("|");
  let at = 0;
  const carets = parts.slice(0, -1).map((p) => (at += p.length));
  const view = new EditorView({
    state: EditorState.create({
      doc: parts.join(""),
      extensions: [
        EditorState.allowMultipleSelections.of(true),
        history(),
        python,
        extra,
        closeBrackets(),
        prefsExtension({
          prefs: validateEditorExtras({ smartKeys }),
          path: "",
          showWhitespace: false,
          hardWrapAt: 120,
          readOnly,
          language,
        }),
      ],
    }),
    parent: document.body,
  });
  views.push(view);
  view.dispatch({ selection: EditorSelection.create(carets.map((c) => EditorSelection.cursor(c))) });
  return view;
}

/** Inserts `text` at once through the input handlers, as the editor does. */
function typeText(view: EditorView, text: string) {
  const { from, to } = view.state.selection.main;
  const insert = () => view.state.update(view.state.replaceSelection(text), { userEvent: "input.type" });
  if (!view.state.facet(EditorView.inputHandler).some((h) => h(view, from, to, text, insert))) view.dispatch(insert());
}

function type(view: EditorView, chars: string) {
  for (const ch of chars) typeText(view, ch);
}

function show(view: EditorView): string {
  let out = view.state.doc.toString();
  for (const r of [...view.state.selection.ranges].sort((a, b) => b.head - a.head))
    out = out.slice(0, r.head) + "|" + out.slice(r.head);
  return out;
}

function typed(text: string, chars: string, ...options: [Record<string, unknown>?, string?, boolean?]): string {
  const view = make(text, ...options);
  type(view, chars);
  return show(view);
}

describe("Insert 'self' when defining a method", () => {
  it("adds self after the name of a method", () => {
    expect(typed("class A:\n    def area|", "(")).toBe("class A:\n    def area(self|)");
    expect(typed("class A:\n    async def area|\n\n    x = 1\n", "(")).toBe(
      "class A:\n    async def area(self|)\n\n    x = 1\n",
    );
    expect(typed("class A:\n    def |", "größe(")).toBe("class A:\n    def größe(self|)");
    expect(typed("class A:\n    def area|: pass\n", "(")).toBe("class A:\n    def area(self|): pass\n");
    expect(typed("class A:\n    def first[T]|\n", "(")).toBe("class A:\n    def first[T](self|)\n");
  });

  it("finds the class above a multi-line header, a docstring and an if", () => {
    expect(typed('class A(\n    B,\n):\n    """Text\nat the margin.\n"""\n\n    def f|\n', "(")).toContain(
      "def f(self|)",
    );
    expect(typed("class A:\n    if DEBUG:\n        def f|\n", "(")).toContain("def f(self|)");
    expect(typed("def make():\n    class A:\n        def f|\n", "(")).toContain("def f(self|)");
  });

  it("adds cls in class methods and nothing in static ones", () => {
    expect(typed("class A:\n    @classmethod\n    def f|", "(")).toContain("def f(cls|)");
    expect(typed("class A:\n    @classmethod  # note\n    @cache\n    def f|", "(")).toContain("def f(cls|)");
    for (const name of ["__new__", "__init_subclass__", "__class_getitem__"])
      expect(typed(`class A:\n    def ${name}|`, "(")).toContain(`${name}(cls|)`);
    expect(typed("class A:\n    @staticmethod\n    def f|", "(")).toContain("def f(|)");
    expect(typed("class A:\n    @cache\n    @staticmethod\n    def f|", "(")).toContain("def f(|)");
    expect(typed("class A:\n    @staticmethod\n    def f(): pass\n\n    def g|", "(")).toContain("def g(self|)");
    expect(typed("class A:\n    @builtins.staticmethod\n    def f|", "(")).toContain("def f(|)");
    expect(typed("class A:\n    @abc.abstractclassmethod\n    def f|", "(")).toContain("def f(cls|)");
    expect(typed("class A:\n    @property\n    def f|", "(")).toContain("def f(self|)");
    expect(typed("class A:\n    @classmethods.register\n    def f|", "(")).toContain("def f(self|)");
  });

  it("leaves everything but a method's name alone", () => {
    expect(typed("def f|", "(")).toBe("def f(|)");
    expect(typed("class A:\n    pass\n\ndef f|\n", "(")).toContain("def f(|)");
    expect(typed("class A:\n    def g(self):\n        def f|\n", "(")).toContain("def f(|)");
    expect(typed("class A:\n    x = f|\n", "(")).toContain("x = f(|)");
    expect(typed("class A:\n    def g(self):\n        f|\n", "(")).toContain("        f(|)");
    expect(typed("class A:\n    def g(self, x=f|): pass\n", "(")).toContain("x=f(|))");
    expect(typed("class A:\n    def g(self) -> f|: pass\n", "(")).toContain("-> f(|):");
    expect(typed("class A:\n    class B|\n", "(")).toContain("class B(|)");
    expect(typed("class A:\n    @f|\n    def g(self): pass\n", "(")).toContain("@f(|)");
    expect(typed("class A:\n    # def f|\n", "(")).not.toContain("self");
    expect(typed('class A:\n    s = "def f|"\n', "(")).not.toContain("self");
  });

  it("leaves a name that has its parameters, a middle of a name and a selection alone", () => {
    expect(typed("class A:\n    def f|(self): pass\n", "(")).not.toContain("selfself");
    expect(typed("class A:\n    def f|(self): pass\n", "(").match(/self/g)).toHaveLength(1);
    expect(typed("class A:\n    def f|oo\n", "(")).not.toContain("self");
    const view = make("class A:\n    def f|");
    view.dispatch({ selection: { anchor: 17, head: 18 } });
    type(view, "(");
    expect(view.state.doc.toString()).toBe("class A:\n    def (f)");
  });

  it("gives way to a parameter typed right after it", () => {
    expect(typed("class A:\n    def f|", "(self, x):")).toBe("class A:\n    def f(self, x):|");
    expect(typed("class A:\n    @classmethod\n    def f|", "(cls):")).toContain("def f(cls):|");
    for (const parameters of ["s", "s, x", "sender", "cls, x", "mcs", "*args", "_", "größe"])
      expect(typed("class A:\n    def f|", `(${parameters})`)).toBe(`class A:\n    def f(${parameters})|`);
    const view = make("class A:\n    def f|");
    type(view, "(");
    type(view, "se");
    deleteCharBackward(view);
    expect(show(view)).toBe("class A:\n    def f(s|)");
  });

  it("gives way to several characters inserted at once", () => {
    for (const text of ["self", "self, x", "sender"]) {
      const view = make("class A:\n    def f|");
      type(view, "(");
      typeText(view, text);
      expect(show(view)).toBe(`class A:\n    def f(${text}|)`);
    }
  });

  it("stays when anything else follows or the caret has moved", () => {
    expect(typed("class A:\n    def f|", "(, size)")).toBe("class A:\n    def f(self, size)|");
    expect(typed("class A:\n    def f|", "(, self")).toBe("class A:\n    def f(self, self|)");
    expect(typed("class A:\n    def f|", "(: Self")).toBe("class A:\n    def f(self: Self|)");
    const view = make("class A:\n    def f|");
    type(view, "(");
    const { head } = view.state.selection.main;
    view.dispatch({ selection: { anchor: 0 } });
    view.dispatch({ selection: { anchor: head } });
    type(view, "s");
    expect(show(view)).toContain("def f(selfs|)");
  });

  it("opens no suggestions for the inserted parameter", () => {
    const view = make("class A:\n    def f|", {}, "python", false, autocompletion());
    type(view, "(");
    expect(completionStatus(view.state)).toBeNull();
    type(view, "s");
    expect(completionStatus(view.state)).toBe("pending");
  });

  it("closes, tabs out and undoes like a typed bracket", () => {
    expect(typed("class A:\n    def f|", "()")).toBe("class A:\n    def f(self)|");
    const view = make("class A:\n    def f|");
    type(view, "(");
    insertTab(view);
    expect(show(view)).toBe("class A:\n    def f(self)|");
    undo(view);
    expect(show(view)).toBe("class A:\n    def f|");
  });

  it("follows the settings", () => {
    expect(typed("class A:\n    def f|", "(", { insertPythonSelf: false })).toBe("class A:\n    def f(|)");
    expect(typed("class A:\n    def f|", "(self)", { insertPythonSelf: false })).toBe("class A:\n    def f(self)|");
    expect(typed("class A:\n    def f|", "(", { pairBrackets: false })).toBe("class A:\n    def f(self|");
    expect(typed("class A:\n    def f|", "(self)", { pairBrackets: false })).toBe("class A:\n    def f(self)|");
    expect(typed("class A:\n    def f|", "(", {}, "starlark")).toBe("class A:\n    def f(|)");
    expect(typed("class A:\n    def f|", "(", {}, "python", true)).not.toContain("self");
  });

  it("types plain brackets at several carets", () => {
    expect(typed("class A:\n    def f|\n    def g|\n", "(")).toBe("class A:\n    def f(|)\n    def g(|)\n");
  });
});
