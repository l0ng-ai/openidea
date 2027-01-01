import { afterEach, describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { languages } from "@codemirror/language-data";
import type { EditorDocContext } from "@/editor/api";
import { completedSyntaxState } from "@/test/syntax";
import { lspDoc } from "../../lsp";
import { languageSemantics } from "../languages";
import { pythonRawStringIntentions } from "./rawString";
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

function convert(marked: string): { id: string; label: string; text: string } {
  const view = mount(marked);
  const found = pythonRawStringIntentions(view);
  expect(found).toHaveLength(1);
  found[0]!.run();
  return { id: found[0]!.id, label: found[0]!.label, text: view.state.doc.toString() };
}

const ids = (marked: string) => pythonRawStringIntentions(mount(marked)).map((intention) => intention.id);

describe("Python raw string intentions", () => {
  it("converts a plain string with escaped backslashes to a raw string", () => {
    expect(convert(String.raw`x = "C:\\Users\\me|"` + "\n")).toEqual({
      id: "python.toRawString",
      label: "Convert to raw string literal",
      text: String.raw`x = r"C:\Users\me"` + "\n",
    });
    expect(convert(String.raw`x = 'a\\b|'` + "\n").text).toBe(String.raw`x = r'a\b'` + "\n");
    expect(convert(String.raw`x = "a\\\\|b"` + "\n").text).toBe(String.raw`x = r"a\\b"` + "\n");
    // Four backslashes before the closing quote become two, which is valid in a raw string.
    expect(convert(String.raw`x = "a\\\\|"` + "\n").text).toBe(String.raw`x = r"a\\"` + "\n");
  });

  it("keeps the quote style and prefix letters when adding the raw prefix", () => {
    expect(convert(String.raw`x = b"a\\|b"` + "\n").text).toBe(String.raw`x = rb"a\b"` + "\n");
    expect(convert(String.raw`x = B'a\\b|'` + "\n").text).toBe(String.raw`x = rB'a\b'` + "\n");
    expect(convert(String.raw`x = F"a\\|b"` + "\n").text).toBe(String.raw`x = rF"a\b"` + "\n");
    expect(convert(String.raw`x = f"a\\|{name}"` + "\n").text).toBe(String.raw`x = rf"a\{name}"` + "\n");
    expect(convert(String.raw`x = f"a\\|{name:#x}"` + "\n").text).toBe(String.raw`x = rf"a\{name:#x}"` + "\n");
    expect(convert(String.raw`x = f"a\\|{{x}} {n}"` + "\n").text).toBe(String.raw`x = rf"a\{{x}} {n}"` + "\n");
    expect(convert(String.raw`x = """a\\|b"""` + "\n").text).toBe(String.raw`x = r"""a\b"""` + "\n");
    expect(convert(String.raw`x = '''a\\b|'''` + "\n").text).toBe(String.raw`x = r'''a\b'''` + "\n");
  });

  it("converts a raw string to a regular string by doubling every backslash", () => {
    expect(convert(String.raw`x = r"\d+|"` + "\n")).toEqual({
      id: "python.toRegularString",
      label: "Convert to regular string literal",
      text: String.raw`x = "\\d+"` + "\n",
    });
    expect(convert(String.raw`x = r'C:\Users|'` + "\n").text).toBe(String.raw`x = 'C:\\Users'` + "\n");
    expect(convert(String.raw`x = R'C:\Users|'` + "\n").text).toBe(String.raw`x = 'C:\\Users'` + "\n");
    expect(convert(String.raw`x = R'a\\b|'` + "\n").text).toBe(String.raw`x = 'a\\\\b'` + "\n");
    expect(convert(String.raw`x = r"a\\|"` + "\n").text).toBe(String.raw`x = "a\\\\"` + "\n");
    expect(convert(String.raw`x = r"a|bc"` + "\n").text).toBe(String.raw`x = "abc"` + "\n");
  });

  it("keeps the other prefix letters and the quote style when removing the raw prefix", () => {
    expect(convert(String.raw`x = rb"\d+|"` + "\n").text).toBe(String.raw`x = b"\\d+"` + "\n");
    expect(convert(String.raw`x = br"\d+|"` + "\n").text).toBe(String.raw`x = b"\\d+"` + "\n");
    expect(convert(String.raw`x = Rf"\d|{x}"` + "\n").text).toBe(String.raw`x = f"\\d{x}"` + "\n");
    expect(convert(String.raw`x = fr'\d|'` + "\n").text).toBe(String.raw`x = f'\\d'` + "\n");
    expect(convert(String.raw`x = rf"\d|{{x}} {n}"` + "\n").text).toBe(String.raw`x = f"\\d{{x}} {n}"` + "\n");
  });

  it("handles raw f-strings with a backslash before a replacement field", () => {
    expect(convert(String.raw`x = rf"C:\Users\{name}|"` + "\n").text).toBe(String.raw`x = f"C:\\Users\\{name}"` + "\n");
    expect(convert(String.raw`x = rf"C:\{d['a']}|"` + "\n").text).toBe(String.raw`x = f"C:\\{d['a']}"` + "\n");
    expect(convert(String.raw`x = rf"a\{x:#x}|"` + "\n").text).toBe(String.raw`x = f"a\\{x:#x}"` + "\n");
  });

  it("keeps quoted delimiters escaped when converting a raw string to regular", () => {
    expect(convert(String.raw`x = r"a\"|b"` + "\n").text).toBe(String.raw`x = "a\\\"b"` + "\n");
    expect(convert(String.raw`x = r"""a"|b"""` + "\n").text).toBe(String.raw`x = """a"b"""` + "\n");
    expect(convert(String.raw`x = r"""a\"|b"""` + "\n").text).toBe(String.raw`x = """a\\\"b"""` + "\n");
    expect(convert(String.raw`x = r"""a\"\"\"|b"""` + "\n").text).toBe(String.raw`x = """a\\\"\\\"\\\"b"""` + "\n");
  });

  it("is not offered when converting to raw would change the value or produce an invalid literal", () => {
    const rejected = [
      String.raw`x = "a\n|b"` + "\n",
      String.raw`x = "a\t|b"` + "\n",
      String.raw`x = "a\r|b"` + "\n",
      String.raw`x = "a\"|b"` + "\n",
      String.raw`x = 'a\'|b'` + "\n",
      String.raw`x = "a\x41|b"` + "\n",
      String.raw`x = "a\0|b"` + "\n",
      String.raw`x = "a\u0041|b"` + "\n",
      String.raw`x = "a\N{LATIN SMALL LETTER A}|b"` + "\n",
      String.raw`x = "a\\|"` + "\n",
      String.raw`x = "a|b"` + "\n",
      String.raw`x = u"a\\|b"` + "\n",
    ];
    for (const marked of rejected) expect(ids(marked)).not.toContain("python.toRawString");
    expect(ids(String.raw`x = u"a\\|b"` + "\n")).toEqual([]);
  });

  it("offers only the opposite direction for non-raw and raw literals", () => {
    expect(ids(String.raw`x = "a\\b|"` + "\n")).toEqual(["python.toRawString"]);
    expect(ids(String.raw`x = r"a\\b|"` + "\n")).toEqual(["python.toRegularString"]);
  });

  it("is not offered on f-strings whose replacement fields contain a backslash", () => {
    expect(ids(String.raw`x = f"a\\{'b\\c'}|"` + "\n")).toEqual([]);
    expect(ids(String.raw`x = rf"a\\{'b\\c'}|"` + "\n")).toEqual([]);
    expect(ids(String.raw`x = rf"a\{'b\\c'}|"` + "\n")).toEqual([]);
  });

  it("is not offered in implicit concatenations", () => {
    expect(ids(String.raw`x = "a\\|b" "c"` + "\n")).toEqual([]);
    expect(ids(String.raw`x = "a" "b\\|c"` + "\n")).toEqual([]);
    expect(ids(String.raw`x = r"a\b|" r"c"` + "\n")).toEqual([]);
    expect(
      ids(String.raw`x = ("a\\b|"
     "c")
`),
    ).toEqual([]);
  });

  it("is not offered outside a single literal, with a selection or in read-only files", () => {
    expect(ids("x = |1\n")).toEqual([]);
    expect(ids(String.raw`x = "a\\b" |` + "\n")).toEqual([]);
    expect(ids(String.raw`# "a\\b|"` + "\n")).toEqual([]);
    expect(ids(String.raw`x = t"a\\|b"` + "\n")).toEqual([]);
    const selected = mount(String.raw`x = "a\\b|"` + "\n");
    selected.dispatch({ selection: { anchor: 5, head: 6 } });
    expect(pythonRawStringIntentions(selected)).toEqual([]);
    expect(pythonRawStringIntentions(mount(String.raw`x = "a\\b|"` + "\n", { ...ctx, readOnly: true }))).toEqual([]);
  });

  it("keeps the caret inside the converted literal", () => {
    const view = mount(String.raw`x = "a\\|b"` + "\n");
    pythonRawStringIntentions(view)[0]!.run();
    expect(view.state.doc.toString()).toBe(String.raw`x = r"a\b"` + "\n");
    expect(view.state.selection.main.empty).toBe(true);
    expect(view.state.selection.main.head).toBeGreaterThanOrEqual(4);
    expect(view.state.selection.main.head).toBeLessThanOrEqual(4 + String.raw`r"a\b"`.length);
  });

  it("does nothing when the caret left the string before the intention ran", () => {
    const view = mount(String.raw`x = "a\\b|"` + "\ny = 'c'\n");
    const [intention] = pythonRawStringIntentions(view);
    view.dispatch({ selection: { anchor: view.state.doc.length } });
    intention!.run();
    expect(view.state.doc.toString()).toBe(String.raw`x = "a\\b"` + "\ny = 'c'\n");
  });

  it("is registered among Python semantic intentions", () => {
    const plain = mount(String.raw`x = "a\\|b"` + "\n");
    expect(languageSemantics("python")!.intentions!(plain).map((intention) => intention.id)).toContain(
      "python.toRawString",
    );
    const raw = mount(String.raw`x = r"a\b|"` + "\n");
    expect(languageSemantics("python")!.intentions!(raw).map((intention) => intention.id)).toContain(
      "python.toRegularString",
    );
  });
});
