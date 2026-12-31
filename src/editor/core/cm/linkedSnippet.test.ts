import { afterEach, describe, expect, it } from "vitest";
import { hasNextSnippetField } from "@codemirror/autocomplete";
import { history, isolateHistory, undo } from "@codemirror/commands";
import { EditorState } from "@codemirror/state";
import { EditorView, runScopeHandlers } from "@codemirror/view";
import { applySnippet, hasLinkedSnippetField } from "./linkedSnippet";
import { escapeFieldBraces } from "./snippetBraces";

let view: EditorView;
afterEach(() => view.destroy());

function expand(snippet: string) {
  view = new EditorView({
    state: EditorState.create({ extensions: [EditorState.allowMultipleSelections.of(true), history()] }),
    parent: document.body,
  });
  applySnippet(view, [{ from: 0, to: 0, snippet }]);
}

const selected = () => view.state.selection.ranges.map(({ from, to }) => view.state.sliceDoc(from, to));
const doc = () => view.state.doc.toString();
const type = (text: string) => view.dispatch(view.state.replaceSelection(text));
const press = (key: string, shiftKey = false) =>
  runScopeHandlers(view, new KeyboardEvent("keydown", { key, shiftKey }), "editor");

describe("linked snippets", () => {
  it("selects the first occurrence of each variable and mirrors edits within its group", () => {
    expand("${1:x}/${1:x} ${2:y}/${2:y}${0}");
    expect(selected()).toEqual(["x"]);
    expect(view.state.selection.main.from).toBe(0);
    type("name");
    expect(doc()).toBe("name/name y/y");
    expect(press("Tab")).toBe(true);
    expect(selected()).toEqual(["y"]);
    expect(view.state.selection.main.from).toBe("name/name ".length);
    type("label");
    expect(doc()).toBe("name/name label/label");
  });

  it.each([1, 2, 3, 4, 8])("puts the caret after %i pairs of braces", (n) => {
    expand(`f(${"\\{".repeat(n)}${"\\}".repeat(n)});${"${0}"}`);
    expect(doc()).toBe(`f(${"{".repeat(n)}${"}".repeat(n)});`);
    expect(view.state.selection.main.head).toBe(doc().length);
  });

  it("selects the fields between and after braces", () => {
    expand("\\{\\{\\}\\} ${1:a\\}} \\{\\{\\}\\} ${2:b}${2:b} \\{\\}\n\\{\\{\\{${0}\\}\\}\\}");
    expect(doc()).toBe("{{}} a} {{}} bb {}\n{{{}}}");
    expect(selected()).toEqual(["a}"]);
    press("Tab");
    expect(view.state.selection.main.from).toBe("{{}} a} {{}} ".length);
    expect(selected()).toEqual(["b"]);
    press("Tab");
    expect(view.state.selection.main.head).toBe(doc().length - 3);
  });

  it("keeps attributes out of the closing tag", () => {
    expand("<${1:div}>text</${1:div}>${0}");
    type("a");
    for (const c of ' href="x y"') type(c);
    expect(doc()).toBe('<a href="x y">text</a>');
    view.dispatch({ changes: { from: 1, to: 2, insert: "link" } });
    expect(doc()).toBe('<link href="x y">text</link>');
    expect(press("Tab")).toBe(true);
    expect(view.state.selection.main.head).toBe(doc().length);
  });

  it.each(["{{ level }}", "{% if big %}1{% else %}2{% endif %}", "<%= level %>", "<?= $level ?>"])(
    "repeats %s in a tag name whole",
    (level) => {
      expand("<${1:div}>text</${1:div}>${0}");
      for (const c of `h${level} class="a"`) type(c);
      expect(doc()).toBe(`<h${level} class="a">text</h${level}>`);
    },
  );

  it("keeps JSX type arguments out of the closing tag", () => {
    expand("<${1:div}>text</${1:div}>${0}");
    for (const c of "Map<string, number> value={v}") type(c);
    expect(doc()).toBe("<Map<string, number> value={v}>text</Map>");
  });

  it("mirrors spaces outside closing tags", () => {
    expand("<${1:x}> / ${1:x}${0}");
    type("a b");
    expect(doc()).toBe("<a b> / a b");
  });

  it("tracks adjacent empty occurrences and the next variable independently", () => {
    expand("${1}${1}${2:end}${0}");
    expect(selected()).toEqual([""]);
    type("x");
    type("y");
    expect(doc()).toBe("xyxyend");
    expect(press("Tab")).toBe(true);
    expect(selected()).toEqual(["end"]);
    type("!");
    expect(doc()).toBe("xyxy!");
  });

  it.each(["Escape", "Tab"])("ends mirroring on %s", (key) => {
    expand("${1:x}/${1:x}${0}");
    if (key === "Escape") {
      expect(press(key)).toBe(true);
      expect(hasLinkedSnippetField(view.state, 1)).toBe(true);
    }
    expect(press(key)).toBe(true);
    expect(hasLinkedSnippetField(view.state, 1)).toBe(false);
    const { head } = view.state.selection.main;
    expect(head).toBe(key === "Escape" ? 1 : doc().length);
    view.dispatch({ changes: { from: 0, to: 1, insert: "changed" } });
    expect(doc()).toBe("changed/x");
  });

  it("keeps a repeated last placeholder active until the end of the snippet", () => {
    expand("${1:one} ${2:two}/${2:two}");
    expect(press("Tab")).toBe(true);
    expect(selected()).toEqual(["two"]);
    type("new");
    expect(doc()).toBe("one new/new");
    expect(press("Tab")).toBe(true);
    expect(view.state.selection.main.head).toBe(doc().length);
  });

  it("keeps fields linked after a separate edit before the snippet", () => {
    expand("call(${1:arg}, ${1:arg})${0}");
    const prefix = "import call;\n";
    view.dispatch({ changes: { from: 0, insert: prefix }, userEvent: "input.complete" });
    expect(selected()).toEqual(["arg"]);
    type("value");
    expect(doc()).toBe(prefix + "call(value, value)");
    expect(press("Tab")).toBe(true);
    expect(view.state.selection.main.head).toBe(doc().length);
  });

  it("keeps typed text out of the stop that touches the field", () => {
    expand("select *\nfrom ${1}${0};");
    type("us");
    type("ers");
    expect(press("Tab")).toBe(true);
    expect(selected()).toEqual([""]);
    type(" u");
    expect(doc()).toBe("select *\nfrom users u;");
  });

  it.each([
    ["${1:a}${2:b}${0}", ["b", ""]],
    ["${1:a}${2}${0}", ["", ""]],
    ["${1}${2}${3:c}${0}", ["", "c", ""]],
    ["${1:a}${2:b}${3}-${0}", ["b", "", ""]],
  ])("keeps the default of every touching stop in %s", (snippet, defaults) => {
    expand(snippet);
    type("x");
    type("y");
    for (const text of defaults) {
      expect(press("Tab")).toBe(true);
      expect(selected()).toEqual([text]);
    }
    expect(doc()).toMatch(/^xy/);
  });

  it("keeps touching stops apart when their order differs from the text", () => {
    expand("${2:b}${1:a}${0}");
    expect(selected()).toEqual(["a"]);
    type("x");
    type("y");
    expect(press("Tab")).toBe(true);
    expect(selected()).toEqual(["b"]);
    type("z");
    type("w");
    expect(press("Tab")).toBe(true);
    expect(doc()).toBe("zwxy");
    expect(view.state.selection.main.head).toBe(4);
  });

  it("goes back to exactly what was typed in the previous stop", () => {
    expand("${1:a}${2:b}${0}");
    type("x");
    type("y");
    press("Tab");
    type("z");
    type("w");
    expect(press("Tab", true)).toBe(true);
    expect(selected()).toEqual(["xy"]);
    type("");
    type("q");
    press("Tab");
    expect(selected()).toEqual(["zw"]);
  });

  it.each([
    ["part", 2],
    ["all", 0],
  ])("gives %s of a stop's text back to it on undo", (_, from) => {
    expand("${1:abc}${2:d}${0}");
    view.dispatch({ selection: { anchor: 3 } });
    view.dispatch({ changes: { from, to: 3 }, annotations: isolateHistory.of("full") });
    press("Tab");
    expect(undo(view)).toBe(true);
    expect(press("Tab", true)).toBe(true);
    expect(selected()).toEqual(["abc"]);
  });

  it.each(["{ a: 1 }", "{}", "}{", "\\{x\\}", "${2}"])("selects a default of %s and types over it", (value) => {
    expand(`\\{ \${1:${escapeFieldBraces(value)}}, \${2:next} \\}\${0}`);
    expect(doc()).toBe(`{ ${value}, next }`);
    expect(selected()).toEqual([value]);
    expect(hasNextSnippetField(view.state)).toBe(true);
    type("x");
    expect(press("Tab")).toBe(true);
    expect(selected()).toEqual(["next"]);
    expect(press("Tab")).toBe(true);
    expect(doc()).toBe("{ x, next }");
    expect(view.state.selection.main.head).toBe(doc().length);
  });

  it("mirrors a default with braces", () => {
    expand(`\${1:${escapeFieldBraces("{a}")}}\n\t\${1:${escapeFieldBraces("{a}")}}\${0}`);
    expect(doc()).toBe("{a}\n  {a}");
    expect(selected()).toEqual(["{a}"]);
    type("b");
    expect(doc()).toBe("b\n  b");
  });
});
