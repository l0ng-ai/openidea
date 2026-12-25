/** Smart Keys › Python › Insert 'self' when defining a method. */
import { closeCompletion, insertBracket } from "@codemirror/autocomplete";
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import { type EditorState, type Extension, Prec, StateEffect, StateField } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";

/** Methods Python passes the class to without a `@classmethod` decorator. */
const IMPLICIT_CLASS_METHODS = new Set(["__new__", "__init_subclass__", "__class_getitem__"]);

/** The first parameter of the method whose name (or type parameter list) ends at `pos` and has no `(` yet, or null. */
function firstParameter(state: EditorState, pos: number): "self" | "cls" | null {
  const line = state.doc.lineAt(pos);
  if (/^\s*\(/.test(state.sliceDoc(pos, line.to))) return null;
  const tree = ensureSyntaxTree(state, pos, 50) ?? syntaxTree(state);
  let head: SyntaxNode | null = tree.resolveInner(pos, -1);
  if (head.name === "]") head = head.parent;
  const def = head?.parent;
  if (!head || head.to !== pos || def?.name !== "FunctionDefinition") return null;
  const name = def.getChild("VariableName");
  if (!name || (head.name !== "TypeParamList" && head.from !== name.from)) return null;

  const decorated = def.parent?.name === "DecoratedStatement" ? def.parent : null;
  let scope = (decorated ?? def).parent;
  // A method may sit in an `if` or `try` of the class body.
  while (scope && scope.name !== "ClassDefinition" && scope.name !== "FunctionDefinition") scope = scope.parent;
  if (scope?.name !== "ClassDefinition") return null;

  const decorators = decorated?.getChildren("Decorator").map((d) => state.sliceDoc(d.from, d.to).trim()) ?? [];
  if (decorators.some((d) => /^@\s*(?:[\w.]+\.)?(?:abstract)?staticmethod\b/.test(d))) return null;
  const takesClass =
    decorators.some((d) => /^@\s*(?:[\w.]+\.)?(?:abstract)?classmethod\b/.test(d)) ||
    IMPLICIT_CLASS_METHODS.has(state.sliceDoc(name.from, name.to));
  return takesClass ? "cls" : "self";
}

const setInserted = StateEffect.define<number>();

/** Length of the parameter just inserted before the caret; 0 after any other edit or caret move. */
const insertedLength = StateField.define<number>({
  create: () => 0,
  update(length, tr) {
    for (const e of tr.effects) if (e.is(setInserted)) return e.value;
    return tr.docChanged || tr.selection ? 0 : length;
  },
});

/** Types `text` at the caret through the input handlers. */
function typeAtCaret(view: EditorView, text: string) {
  const { from, to } = view.state.selection.main;
  const insert = () => view.state.update(view.state.replaceSelection(text), { userEvent: "input.type" });
  if (!view.state.facet(EditorView.inputHandler).some((h) => h(view, from, to, text, insert))) view.dispatch(insert());
}

/**
 * `(` after the name of a method adds its first parameter: `def area|` → `def area(self|)`, `cls` in a
 * class method and nothing in a static one. A parameter typed right after it (`self` out of habit,
 * `mcs`, `*args`) replaces it.
 */
export const pythonSelf: Extension = [
  insertedLength,
  // Before closeBrackets(), which would take the `(`.
  Prec.high(
    EditorView.inputHandler.of((view, from, to, text) => {
      const { state } = view;
      if (state.readOnly || view.composing || from !== to || state.selection.ranges.length !== 1) return false;
      const length = state.field(insertedLength);
      if (length && /^[\p{L}_*]/u.test(text)) {
        view.dispatch({ changes: { from: from - length, to: from }, userEvent: "input.type" });
        typeAtCaret(view, text);
        return true;
      }
      const parameter = text === "(" ? firstParameter(state, from) : null;
      if (!parameter) return false;
      const bracket =
        insertBracket(state, "(") ?? state.update(state.replaceSelection("("), { userEvent: "input.type" });
      const named = bracket.state.update(bracket.state.replaceSelection(parameter), {
        effects: setInserted.of(parameter.length),
        scrollIntoView: true,
        userEvent: "input.type",
      });
      view.dispatch([bracket, named]);
      // The parameter is complete: no suggestions for it, which Enter would accept.
      closeCompletion(view);
      return true;
    }),
  ),
];
