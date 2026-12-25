import { afterEach, describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { languages } from "@codemirror/language-data";
import type { EditorDocContext } from "@/editor/api";
import { completedSyntaxState } from "@/test/syntax";
import { lspDoc } from "../../lsp";
import { languageSemantics } from "../languages";
import { pythonQuoteIntentions } from "./quotes";
import "./index";

const python = (await languages.find((mode) => mode.name === "Python")!.load()).language;
const ctx: EditorDocContext = { doc: 3, path: "/p/m.py", language: "python", uiMode: "Python", readOnly: false };
const views: EditorView[] = [];

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
});

/** `doc` with the caret at `|`. */
function mount(marked: string, context: EditorDocContext = ctx) {
  const anchor = marked.indexOf("|");
  const state = completedSyntaxState(
    EditorState.create({
      doc: marked.slice(0, anchor) + marked.slice(anchor + 1),
      selection: { anchor },
      extensions: [python, lspDoc.of(context)],
    }),
  );
  const view = new EditorView({ state });
  views.push(view);
  return view;
}

function convert(marked: string): { label: string; text: string } {
  const view = mount(marked);
  const found = pythonQuoteIntentions(view);
  expect(found).toHaveLength(1);
  found[0]!.run();
  return { label: found[0]!.label, text: view.state.doc.toString() };
}

const offered = (marked: string) => pythonQuoteIntentions(mount(marked)).length > 0;

describe("Python Convert quotes intention", () => {
  it("converts a single-quoted string to double quotes and back", () => {
    expect(convert("x = 'a|b'\n")).toEqual({
      label: "Convert single-quoted string to double-quoted string",
      text: 'x = "ab"\n',
    });
    expect(convert('x = "a|b"\n')).toEqual({
      label: "Convert double-quoted string to single-quoted string",
      text: "x = 'ab'\n",
    });
  });

  it("escapes the new quote and drops the backslash of the old one", () => {
    expect(convert(`x = 'say "hi"|, it\\'s'\n`).text).toBe(`x = "say \\"hi\\", it's"\n`);
    expect(convert(`x = "it'|s \\"ok\\""\n`).text).toBe(`x = 'it\\'s "ok"'\n`);
    expect(convert(`x = 'a\\\\|b\\n'\n`).text).toBe(`x = "a\\\\b\\n"\n`);
  });

  it("keeps string prefixes", () => {
    expect(convert("x = b'by|tes'\n").text).toBe('x = b"bytes"\n');
    expect(convert("x = R'C:\\d|ir'\n").text).toBe('x = R"C:\\dir"\n');
  });

  it("is offered with the caret on either quote", () => {
    expect(convert("x = |'a'\n").text).toBe('x = "a"\n');
    expect(convert("x = 'a'|\n").text).toBe('x = "a"\n');
    expect(offered("x = 'a' |\n")).toBe(false);
  });

  it("converts every part of an implicit concatenation that uses the same quote", () => {
    expect(convert("x = ('a|'\n     'b')\n").text).toBe('x = ("a"\n     "b")\n');
    expect(convert(`x = 'a|' "b"\n`).text).toBe(`x = "a" "b"\n`);
    expect(convert("x = ('a|'  # c\n     'b')\n").text).toBe('x = ("a"  # c\n     "b")\n');
    expect(convert("x = 'a|' '''b'''\n").text).toBe(`x = "a" '''b'''\n`);
  });

  it("flips the strings nested in an f-string's replacement fields", () => {
    expect(convert(`x = f'{d["k"]!r:>{w}} |{{z}}'\n`).text).toBe(`x = f"{d['k']!r:>{w}} {{z}}"\n`);
    expect(convert(`x = f"{d['k']} |it's"\n`).text).toBe(`x = f'{d["k"]} it\\'s'\n`);
  });

  it("keeps self-documenting fields, whose source Python prints", () => {
    expect(offered(`x = f'{d["k"]=}|'\n`)).toBe(false);
    expect(convert("x = f'{y=}|'\n").text).toBe('x = f"{y=}"\n');
  });

  it("converts an f-string whose field the parser rejects", () => {
    expect(convert("x = f'{y:=10}|'\n").text).toBe('x = f"{y:=10}"\n');
    expect(convert(`x = f'{y:=5}{d["k"]}|'\n`).text).toBe(`x = f"{y:=5}{d['k']}"\n`);
  });

  it("flips a raw f-string whose own text has no quote", () => {
    expect(convert(`x = rf'\\d{d["k"]}|'\n`).text).toBe(`x = rf"\\d{d['k']}"\n`);
  });

  it("converts a template string whose fields hold no quotes", () => {
    expect(convert(`x = t'<a href="{url}">{n:>{w}}|</a>'\n`).text).toBe(`x = t"<a href=\\"{url}\\">{n:>{w}}</a>"\n`);
    expect(convert(`x = t"it|'s {{'{y}'}}"\n`).text).toBe(`x = t'it\\'s {{\\'{y}\\'}}'\n`);
    expect(convert("x = Rt'\\d{y}|'\n").text).toBe('x = Rt"\\d{y}"\n');
    expect(convert("x = t'{a}|' t'b'\n").text).toBe('x = t"{a}" t"b"\n');
  });

  it("is not offered on a template string with a quote inside a field", () => {
    expect(offered(`x = t'{d["k"]}|'\n`)).toBe(false);
    expect(offered(`x = t'{{{d["k"]}|'\n`)).toBe(false);
    expect(offered(`x = TR"{d['k']} |b"\n`)).toBe(false);
    expect(offered(`x = f'{t"{d[1]}{e["k"]}"}|'\n`)).toBe(false);
    // The parser ends these strings at the nested quote.
    expect(offered("x = t'{d['k']}| b'\n")).toBe(false);
    expect(offered("x = t'{|d['k']} b'\n")).toBe(false);
    expect(offered(`x = t'{d['k']}|' "b"\n`)).toBe(false);
    expect(offered("x = t'{', '.join(a)}| b'\n")).toBe(false);
    expect(offered("x = t'{d['a']} \\\n {d['b']} c|'\n")).toBe(false);
    expect(offered(`x = t'{"}".join(d['k'])}|'\n`)).toBe(false);
    expect(convert(`f(t'{d["k"]}', 'b|')\n`).text).toBe(`f(t'{d["k"]}', "b")\n`);
    expect(convert("x = t'{d['k']}'\ny = 'b|'\n").text).toBe(`x = t'{d['k']}'\ny = "b"\n`);
  });

  it("is not offered where the parser lost track of the quotes after other template strings", () => {
    const fields = [
      "x }",
      " x}",
      " x }",
      "  x  }",
      " x !r}",
      " x :.2f}",
      " x = }",
      " x = !r}",
      " x = :.2f}",
      "x == 42 = }",
    ];
    const before = `        t"""V: {value =\\\n}""",\n        for a, b in (\n${fields.map((f) => `            (t"{${f}", " x "),\n`).join("")}`;
    const line = '    def test(self):\n        t = t"Hello, |" t"world"\n';
    expect(offered(before + line)).toBe(false);
    expect(convert(line).text).toBe(`    def test(self):\n        t = t'Hello, ' t'world'\n`);
  });

  it("is not offered on a raw template string whose own text has the other quote", () => {
    expect(offered(`x = rt'a"|b'\n`)).toBe(false);
    expect(offered(`x = tr'a\\'|b'\n`)).toBe(false);
  });

  it("is not offered inside a replacement field", () => {
    expect(offered(`x = f'{d["|k"]}'\n`)).toBe(false);
    expect(offered(`x = f'{|d["k"]}'\n`)).toBe(false);
  });

  it("is not offered where the conversion would change the value or the string isn't closed", () => {
    expect(offered("x = '''tr|iple'''\n")).toBe(false);
    expect(offered('x = """tr|iple"""\n')).toBe(false);
    expect(offered("x = 'unter|minated\n")).toBe(false);
    expect(offered("x = 'ends in|\\'\n")).toBe(false);
    expect(offered(`x = r'a"|b'\n`)).toBe(false);
    expect(offered(`x = r'a\\'|b'\n`)).toBe(false);
    expect(offered(`x = f'{"""t"""}|'\n`)).toBe(false);
  });

  it("is not offered on docstrings", () => {
    expect(offered("'module |doc'\nx = 1\n")).toBe(false);
    expect(offered("def f():\n    # c\n    'func |doc'\n")).toBe(false);
    expect(offered("class C:\n    'class |doc'\n")).toBe(false);
    expect(offered("def f():\n    ('paren|thesized')\n")).toBe(false);
    expect(convert("def f():\n    b'by|tes'\n").text).toBe('def f():\n    b"bytes"\n');
    expect(convert("def f():\n    f'{x}|'\n").text).toBe('def f():\n    f"{x}"\n');
    expect(convert("def f():\n    x = 1\n    'not |a docstring'\n").text).toBe(
      'def f():\n    x = 1\n    "not a docstring"\n',
    );
  });

  it("is not offered outside strings, with a selection or in read-only files", () => {
    expect(offered("x = |1\n")).toBe(false);
    expect(offered("# 'co|mment'\n")).toBe(false);
    const selected = mount("x = 'a|b'\n");
    selected.dispatch({ selection: { anchor: 5, head: 6 } });
    expect(pythonQuoteIntentions(selected)).toEqual([]);
    expect(pythonQuoteIntentions(mount("x = 'a|b'\n", { ...ctx, readOnly: true }))).toEqual([]);
  });

  it("does nothing when the caret left the string before the intention ran", () => {
    const view = mount("x = 'a|'\ny = 'b'\n");
    const [intention] = pythonQuoteIntentions(view);
    view.dispatch({ selection: { anchor: view.state.doc.length - 2 } });
    intention!.run();
    expect(view.state.doc.toString()).toBe("x = 'a'\ny = 'b'\n");
  });

  it("is registered among Python semantic intentions", () => {
    const view = mount("x = 'a|b'\n");
    expect(languageSemantics("python")!.intentions!(view).map((intention) => intention.id)).toContain(
      "python.convertQuotes",
    );
  });
});
