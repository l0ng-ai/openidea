import { afterEach, describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { languages } from "@codemirror/language-data";
import type { EditorDocContext } from "@/editor/api";
import { completedSyntaxState } from "@/test/syntax";
import { lspDoc } from "../../lsp";
import { languageSemantics } from "../languages";
import { pythonTripleQuotedIntentions, tripleQuotedConversion } from "./tripleQuoted";
import "./index";

const python = (await languages.find((mode) => mode.name === "Python")!.load()).language;
const views: EditorView[] = [];

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
});

interface MountOptions {
  readOnly?: boolean;
  uiMode?: string;
  stateReadOnly?: boolean;
}

/** A view of `marked` with the caret at `¦`; a second `¦` ends a selection. */
function mount(marked: string, options: MountOptions = {}) {
  const parts = marked.split("¦");
  const anchor = parts[0]!.length;
  const ctx: EditorDocContext = {
    doc: 3,
    path: "/p/m.py",
    language: "python",
    uiMode: options.uiMode ?? "Python",
    readOnly: options.readOnly ?? false,
  };
  const state = EditorState.create({
    doc: parts.join(""),
    selection: { anchor, head: parts.length > 2 ? anchor + parts[1]!.length : anchor },
    extensions: [python, lspDoc.of(ctx), ...(options.stateReadOnly ? [EditorState.readOnly.of(true)] : [])],
  });
  const view = new EditorView({ state: completedSyntaxState(state) });
  views.push(view);
  return view;
}

const actionOf = (view: EditorView) =>
  (languageSemantics("python")?.intentions?.(view) ?? []).find((i) => i.id === "python.tripleQuotedString");

/** The code after the action at `¦`, or null when it isn't offered. */
function converted(marked: string, options?: MountOptions): string | null {
  const view = mount(marked, options);
  const action = actionOf(view);
  if (!action) return null;
  void action.run();
  return view.state.doc.toString();
}

/** The conversion the pure helper finds at `¦`, without an editor view. */
function helperConversion(marked: string) {
  const anchor = marked.indexOf("¦");
  const doc = marked.slice(0, anchor) + marked.slice(anchor + 1);
  const state = completedSyntaxState(EditorState.create({ doc, extensions: [python] }));
  return tripleQuotedConversion(state, anchor);
}

describe("Python Convert triple-quoted string to single-quoted string", () => {
  it("converts single-line strings keeping their quote character and prefix", () => {
    expect(converted("x = '''abc¦'''\n")).toBe("x = 'abc'\n");
    expect(converted('x = """abc¦"""\n')).toBe('x = "abc"\n');
    expect(converted('x = r"""abc¦"""\n')).toBe('x = r"abc"\n');
    expect(converted("x = b'''abc¦'''\n")).toBe("x = b'abc'\n");
    expect(converted('x = F"""abc¦"""\n')).toBe('x = F"abc"\n');
  });

  it("escapes the target quote and leaves one already escaped", () => {
    expect(converted("x = '''it's¦'''\n")).toBe("x = 'it\\'s'\n");
    expect(converted("x = '''it\\'s¦'''\n")).toBe("x = 'it\\'s'\n");
    expect(converted('x = """say "hi" ok¦"""\n')).toBe('x = "say \\"hi\\" ok"\n');
    expect(converted('x = """say \\"hi\\" ok¦"""\n')).toBe('x = "say \\"hi\\" ok"\n');
    expect(converted('x = """it\'s¦"""\n')).toBe('x = "it\'s"\n');
  });

  it("splits multi-line strings into adjacent literals inside parentheses", () => {
    expect(converted('x = """a\nb¦"""\n')).toBe('x = ("a\\n"\n"b")\n');
    expect(converted('x = """a\nb\n¦"""\n')).toBe('x = ("a\\n"\n"b\\n")\n');
    expect(converted('x = """a\n¦"""\n')).toBe('x = "a\\n"\n');
    expect(converted("x = '''a\nb¦'''\n")).toBe("x = ('a\\n'\n'b')\n");
    expect(converted('x = """"""¦\n')).toBe('x = ""\n');
  });

  it("respects escaped quotes and backslashes when splitting raw strings", () => {
    expect(converted(`x = r"""a'b\\"c¦"""\n`)).toBe(`x = r"a'b\\"c"\n`);
    expect(converted(`x = r"""a\\"b'c¦"""\n`)).toBe(`x = r"a\\"b'c"\n`);
    expect(converted(`x = r"""a\\\\¦"""\n`)).toBe(`x = r"a\\\\"\n`);
    expect(converted(`x = r"""a\\"\nb¦"""\n`)).toBe(`x = (r"a\\"" "\\n"\nr"b")\n`);
    expect(converted(`x = r"""a\\\nb¦"""\n`)).toBeNull();
  });

  it("turns backslash-newline continuations into adjacent literals without a newline escape", () => {
    expect(converted(`x = """a\\\nb¦"""\n`)).toBe(`x = ("a"\n"b")\n`);
    expect(converted("x = '''a\\\nb¦'''\n")).toBe("x = ('a'\n'b')\n");
    expect(converted('x = """a\\\\\nb¦"""\n')).toBe('x = ("a\\\\\\n"\n"b")\n');
    expect(converted(`x = f"""a\\\n{x}b¦"""\n`)).toBe(`x = (f"a"\nf"{x}b")\n`);
  });

  it("splits raw strings into chunks that alternate quotes", () => {
    expect(converted('x = r"""a\'b"c\\d¦"""\n')).toBe(`x = r"a'b" r'"c\\d'\n`);
    expect(converted("x = r'''a'b\"c\\d¦'''\n")).toBe(`x = r"a'b" r'"c\\d'\n`);
    expect(converted('x = r"""a"b\'c¦"""\n')).toBe(`x = r'a"b' r"'c"\n`);
    expect(converted('x = r"""a\\b¦"""\n')).toBe('x = r"a\\b"\n');
  });

  it("joins raw lines with non-raw newline separators", () => {
    expect(converted('x = r"""a\nb¦"""\n')).toBe('x = (r"a" "\\n"\nr"b")\n');
    expect(converted('x = r"""a\n¦"""\n')).toBe('x = r"a" "\\n"\n');
    expect(converted('x = r"""a\'b\nc"d¦"""\n')).toBe('x = (r"a\'b" "\\n"\nr\'c"d\')\n');
  });

  it("keeps the bytes or f prefix on the raw newline separator", () => {
    expect(converted('x = br"""a\nb¦"""\n')).toBe('x = (br"a" b"\\n"\nbr"b")\n');
    expect(converted('x = rb"""a\nb¦"""\n')).toBe('x = (rb"a" b"\\n"\nrb"b")\n');
    expect(converted('x = rf"""a\nb¦"""\n')).toBe('x = (rf"a" f"\\n"\nrf"b")\n');
  });

  it("converts multi-line bytes without the raw separator", () => {
    expect(converted('x = b"""a\nb¦"""\n')).toBe('x = (b"a\\n"\nb"b")\n');
  });

  it("converts every part of an implicit concatenation when the caret is in a triple part", () => {
    expect(converted("x = '''a¦''' 'b'\n")).toBe("x = ('a'\n'b')\n");
    expect(converted(`x = '''a¦''' "b"\n`)).toBe(`x = ('a'\n"b")\n`);
    expect(converted("x = '''a''' '''b¦'''\n")).toBe("x = ('a'\n'b')\n");
    expect(converted("x = '''a\nb¦''' 'c'\n")).toBe("x = ('a\\n'\n'b'\n'c')\n");
  });

  it("is not offered when an implicit concatenation contains a comment", () => {
    expect(converted("x = ('''a¦''' # keep\n '''b''')\n")).toBeNull();
    expect(converted("x = ('''a''' # keep\n '''b¦''')\n")).toBeNull();
  });

  it("is not offered when the caret is outside the triple-quoted part of a concatenation", () => {
    expect(converted("x = '''a''' 'b¦'\n")).toBeNull();
    expect(converted("x = '''a''' ¦'b'\n")).toBeNull();
    expect(converted("x = '''a\nb''' 'c¦'\n")).toBeNull();
  });

  it.each([
    '"""mod¦ule"""\nx = 1\n',
    "'''mod¦ule'''\nx = 1\n",
    'class C:\n    """cl¦ass"""\n',
    'def f():\n    """fu¦nc"""\n',
    'async def f():\n    """fu¦nc"""\n',
    'def f():\n    ("""fu¦nc""")\n',
  ])("is not offered on a docstring: %s", (code) => {
    expect(converted(code)).toBeNull();
  });

  it("converts strings in a function body that are not docstrings", () => {
    expect(converted('def f():\n    x = """a¦b"""\n')).toBe('def f():\n    x = "ab"\n');
    expect(converted('def f():\n    x = 1\n    """a¦b"""\n')).toBe('def f():\n    x = 1\n    "ab"\n');
    expect(converted('def f():\n    b"""by¦tes"""\n')).toBe('def f():\n    b"bytes"\n');
    expect(converted('def f():\n    f"""{x}¦"""\n')).toBe('def f():\n    f"{x}"\n');
  });

  it("reuses existing parentheses, tuple parentheses and the first argument's parentheses", () => {
    expect(converted('x = ("""a\nb¦""")\n')).toBe('x = ("a\\n"\n"b")\n');
    expect(converted('x = (  # c\n """a\nb¦""")\n')).toBe('x = (  # c\n "a\\n"\n"b")\n');
    expect(converted('x = ("""a\nb¦""",)\n')).toBe('x = ("a\\n"\n"b",)\n');
    expect(converted('x = (1, """a\nb¦""")\n')).toBe('x = (1, "a\\n"\n"b")\n');
    expect(converted('f("""a\nb¦""")\n')).toBe('f("a\\n"\n"b")\n');
    expect(converted('f(  # c\n """a\nb¦""")\n')).toBe('f(  # c\n "a\\n"\n"b")\n');
  });

  it("keeps generated parentheses on a second argument or inside a larger expression", () => {
    expect(converted('f(2, """a\nb¦""")\n')).toBe('f(2, ("a\\n"\n"b"))\n');
    expect(converted('x = ("""a\nb¦""" + "c")\n')).toBe('x = (("a\\n"\n"b") + "c")\n');
    expect(converted('x = ("""a¦b""")\n')).toBe('x = ("ab")\n');
  });

  it("converts simple non-raw f-strings, preserving fields and escaping literal text", () => {
    expect(converted('x = f"""a{x}b¦"""\n')).toBe('x = f"a{x}b"\n');
    expect(converted('x = f"""say "hi" {x}¦"""\n')).toBe('x = f"say \\"hi\\" {x}"\n');
    expect(converted('x = f"""a{x}\nb¦"""\n')).toBe('x = (f"a{x}\\n"\nf"b")\n');
    expect(converted('x = f"""a\n{x}b¦"""\n')).toBe('x = (f"a\\n"\nf"{x}b")\n');
    expect(converted('x = f"""a{{b}}\n{x}¦"""\n')).toBe('x = (f"a{{b}}\\n"\nf"{x}")\n');
    expect(converted('x = f"""{x:{w}}¦"""\n')).toBe('x = f"{x:{w}}"\n');
    expect(converted('x = f"""{d[\'k\']}¦"""\n')).toBe(`x = f"{d['k']}"\n`);
  });

  it("is not offered when an f-string field has the target quote or a newline", () => {
    expect(converted('x = f"""{d["k"]}¦"""\n')).toBeNull();
    expect(converted('x = f"""{d["¦k"]}"""\n')).toBeNull();
    expect(converted("x = f'''{d['k']}¦'''\n")).toBeNull();
    expect(converted('x = f"""{a\nb}¦"""\n')).toBeNull();
  });

  it("converts raw f-strings without replacement fields and skips those with fields", () => {
    expect(converted('x = rf"""a¦"""\n')).toBe('x = rf"a"\n');
    expect(converted('x = rf"""a{x}¦"""\n')).toBeNull();
    expect(converted('x = rf"""{d[\'k\']}¦"""\n')).toBeNull();
  });

  it("skips template strings", () => {
    expect(converted('x = t"""abc¦"""\n')).toBeNull();
    expect(converted("x = t'''abc¦'''\n")).toBeNull();
    expect(converted('x = rt"""abc¦"""\n')).toBeNull();
    expect(converted('x = tr"""abc¦"""\n')).toBeNull();
    expect(converted("x = t'''a¦''' 'b'\n")).toBeNull();
    expect(converted('x = (t"""abc¦""")\n')).toBeNull();
  });

  it("skips unterminated strings", () => {
    expect(converted('x = """abc¦\n')).toBeNull();
    expect(converted('x = """abc¦""\n')).toBeNull();
    expect(converted("x = '''abc¦\n")).toBeNull();
    expect(converted('x = r"""abc¦\n')).toBeNull();
  });

  it("is not offered outside strings, with a selection, in read-only files or outside Python", () => {
    expect(converted("x = ¦1\n")).toBeNull();
    expect(actionOf(mount("x = '''a¦b'''\n", { readOnly: true }))).toBeUndefined();
    expect(actionOf(mount("x = '''a¦b'''\n", { stateReadOnly: true }))).toBeUndefined();
    expect(actionOf(mount("x = '''a¦b'''\n", { uiMode: "Java" }))).toBeUndefined();
    expect(actionOf(mount("x = '''a¦b¦'''\n"))).toBeUndefined();
  });

  it("registers the action with its id, label and icon and updates the document", () => {
    const view = mount("x = '''a¦b'''\n");
    expect(languageSemantics("python")!.intentions!(view).map((intention) => intention.id)).toContain(
      "python.tripleQuotedString",
    );
    const action = actionOf(view)!;
    expect(action.id).toBe("python.tripleQuotedString");
    expect(action.label).toBe("Convert triple-quoted string to single-quoted string");
    expect(action.icon).toBe("bulb");
    void action.run();
    expect(view.state.doc.toString()).toBe("x = 'ab'\n");
  });

  it("does nothing when the caret left the literal before the action ran", () => {
    const view = mount("x = '''a¦'''\ny = '''b'''\n");
    const [action] = pythonTripleQuotedIntentions(view);
    const at = view.state.doc.toString().indexOf("'''b'''") + 4;
    view.dispatch({ selection: { anchor: at } });
    action!.run();
    expect(view.state.doc.toString()).toBe("x = '''a'''\ny = '''b'''\n");
  });

  it("exposes the conversion as a pure state helper", () => {
    const doc = 'x = """a\nb"""\n';
    const state = completedSyntaxState(EditorState.create({ doc, extensions: [python] }));
    expect(tripleQuotedConversion(state, doc.indexOf("b"))).toEqual({ from: 4, to: 13, insert: '("a\\n"\n"b")' });
    expect(tripleQuotedConversion(state, 0)).toBeNull();
    expect(helperConversion('x = """a\nb¦"""\n')).toEqual({ from: 4, to: 13, insert: '("a\\n"\n"b")' });
  });
});
