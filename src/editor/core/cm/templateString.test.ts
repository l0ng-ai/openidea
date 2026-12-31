import { afterEach, describe, expect, it } from "vitest";
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { closeBrackets } from "@codemirror/autocomplete";
import { history, undo } from "@codemirror/commands";
import { javascript } from "@codemirror/lang-javascript";
import { validateEditorExtras } from "@/platform/editorSettings";
import { VIM_EDITOR_ATTR } from "@/features/vim/conflicts";
import { prefsExtension } from "./prefs";

const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((v) => v.destroy()));

interface Options {
  language?: string;
  smartKeys?: Record<string, unknown>;
  readOnly?: boolean;
}

/** An editor on `text` with a caret at each `|`. */
function open(text: string, { language = "typescript", smartKeys = {}, readOnly = false }: Options = {}) {
  const parts = text.split("|");
  const carets = parts.slice(0, -1).map((_, i) => EditorSelection.cursor(parts.slice(0, i + 1).join("").length));
  const view = new EditorView({
    state: EditorState.create({
      doc: parts.join(""),
      selection: EditorSelection.create(carets),
      extensions: [
        EditorState.allowMultipleSelections.of(true),
        EditorState.readOnly.of(readOnly),
        history(),
        javascript({ jsx: language.endsWith("react"), typescript: language.startsWith("typescript") }),
        prefsExtension({
          path: "a.ts",
          language,
          readOnly,
          prefs: validateEditorExtras({ smartKeys }),
          distractionFree: false,
          showWhitespace: false,
          hardWrapAt: 120,
        }),
        closeBrackets(),
      ],
    }),
    parent: document.body,
  });
  views.push(view);
  return view;
}

function type(view: EditorView, text: string) {
  const { from, to } = view.state.selection.main;
  const insert = () => view.state.update(view.state.replaceSelection(text), { userEvent: "input.type" });
  if (!view.state.facet(EditorView.inputHandler).some((h) => h(view, from, to, text, insert))) view.dispatch(insert());
}

function show(view: EditorView) {
  let out = view.state.doc.toString();
  for (const r of [...view.state.selection.ranges].reverse()) out = `${out.slice(0, r.head)}|${out.slice(r.head)}`;
  return out;
}

function typed(text: string, options?: Options) {
  const view = open(text, options);
  type(view, "{");
  return show(view);
}

describe("typing ${ in a JavaScript string", () => {
  it.each(["javascript", "javascriptreact", "typescript", "typescriptreact"])(
    "turns it into a template: %s",
    (language) => {
      expect(typed('const s = "a $| b";', { language })).toBe("const s = `a ${|} b`;");
      expect(typed("log('$|');", { language })).toBe("log(`${|}`);");
    },
  );

  it.each([
    ["a call argument", 'f(1, "$|")', "f(1, `${|}`)"],
    ["a property value", '({ a: "$|" })', "({ a: `${|}` })"],
    ["a computed name", 'x["$|"]', "x[`${|}`]"],
    ["a field", 'class A { x = "$|"; }', "class A { x = `${|}`; }"],
    ["a default value", 'const { a = "$|" } = b', "const { a = `${|}` } = b"],
    ["a required module", 'const x = require("./$|")', "const x = require(`./${|}`)"],
    ["a dynamic import", 'import("./$|")', "import(`./${|}`)"],
    ["a default export", 'export default "$|"', "export default `${|}`"],
    ["a string inside a template", '`${f("$|")}`', "`${f(`${|}`)}`"],
    ["the object of a member", 'x = "$|".length', "x = `${|}`.length"],
    ["an operand", 'x = "a" + "$|" + c', 'x = "a" + `${|}` + c'],
  ])("%s", (_name, before, after) => expect(typed(before)).toBe(after));

  it("keeps the value of the text around the caret", () => {
    expect(typed('x = "`a` ${b} \\"c\\" it\\\'s \\n$| `d` ${e} \\"f\\""')).toBe(
      'x = `\\`a\\` \\${b} "c" it\\\'s \\n${|} \\`d\\` \\${e} "f"`',
    );
    expect(typed('x = "\\\\$|"')).toBe("x = `\\\\${|}`");
    expect(typed('x = "\\`\\0$|"')).toBe("x = `\\`\\0${|}`");
  });

  it.each([
    ["an escaped dollar sign", 'x = "\\$|"'],
    ["no dollar sign", 'x = "a|"'],
    ["an octal escape", 'x = "\\1$|"'],
    ["an octal escape after the caret", 'x = "$|\\07"'],
    ["a module name", 'import a from "$|"'],
    ["a module name of an export", 'export * from "$|"'],
    ["an imported name", 'import { "$|" as b } from "c"'],
    ["a property name", '({ "$|": 1 })'],
    ["a method name", 'class A { "$|"() {} }'],
    ["a destructured name", 'const { "$|": b } = c'],
    ["a type", 'type A = "$|"'],
    ["a type annotation", 'let x: "$|" = y'],
    ["a type argument", 'f<"$|">()'],
    ["a name in an interface", 'interface I { "$|": 1 }'],
    ["a method name in an interface", 'interface I { "$|"(): void }'],
    ["a method name in a type", 'type A = { "$|"?(): void }'],
    ["a module name of a type", 'type T = typeof import("$|")'],
    ["a module name of import =", 'import x = require("$|")'],
    ["a directive", '"$|";'],
    // As a template it would be an argument of `f`.
    ["a statement that starts with a string", 'f\n"$|".trim()'],
    ["a comment", '// "$|"'],
  ])("leaves the quotes of %s", (_name, text) => {
    const quotes = (s: string) => s.replace(/[^"`]/g, "");
    expect(quotes(typed(text))).toBe(quotes(text));
  });

  it("leaves an unclosed string alone", () => {
    expect(typed('x = "a $|')).toMatch(/^x = "a \$\{\|/);
    expect(typed('x = "$|\\"')).not.toContain("`");
  });

  it("leaves JSX attributes alone, also in a tag that isn't closed yet", () => {
    const language = "typescriptreact";
    expect(typed('<a b="$|" />', { language })).toContain('b="$');
    expect(typed('<a b="$|">', { language })).toContain('b="$');
    expect(typed('const x = <Foo<string> b="$|" />', { language })).toContain('b="$');
    expect(typed('return (<h1>a</h1>\n<img src="$|" />)', { language })).toContain('src="$');
    expect(typed('<a b={"$|"} />', { language })).toBe("<a b={`${|}`} />");
    expect(typed('let a="$|"', { language })).toBe("let a=`${|}`");
  });

  it("turns the string of every caret, or none", () => {
    expect(typed("f(\"$|\", '$|')")).toBe("f(`${|}`, `${|}`)");
    expect(typed('f("$|", $|)')).not.toContain("`");
    expect(typed('f("$| $|")')).not.toContain("`");
  });

  it("keeps the quotes in Vim mode, whose repeat would type the new ones", () => {
    const view = open('x = "$|"');
    view.dom.setAttribute(VIM_EDITOR_ATTR, "");
    type(view, "{");
    expect(show(view)).toBe('x = "${|}"');
  });

  it("undoes the template first, then the typing", () => {
    const view = open('x = "a $|"');
    type(view, "{");
    undo(view);
    expect(show(view)).toBe('x = "a ${|}"');
    undo(view);
    expect(show(view)).toBe('x = "a $|"');
  });

  it("adds no second brace, and only one with paired brackets off", () => {
    expect(typed('x = "$|}"')).toBe("x = `${|}`");
    expect(typed('x = "$|"', { smartKeys: { pairBrackets: false } })).toBe("x = `${|`");
  });

  it("follows the setting, on by default", () => {
    expect(typed('x = "$|"', { smartKeys: { templateStringOnBrace: false } })).toBe('x = "${|}"');
    expect(validateEditorExtras({}).smartKeys.templateStringOnBrace).toBe(true);
  });

  it("does nothing in other languages and read-only editors", () => {
    expect(typed('x = "$|"', { language: "java" })).not.toContain("`");
    const view = open('x = "$|"', { readOnly: true });
    const { from } = view.state.selection.main;
    const handled = view.state
      .facet(EditorView.inputHandler)
      .some((h) => h(view, from, from, "{", () => view.state.update({})));
    expect([handled, show(view)]).toEqual([false, 'x = "$|"']);
  });
});
