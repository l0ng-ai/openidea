import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { ensureSyntaxTree } from "@codemirror/language";
import { java } from "@codemirror/lang-java";
import { copiedString, textBlockValue, unescape } from "./copyString";

/** `doc` with the caret at `|`. */
function at(doc: string) {
  const pos = doc.indexOf("|");
  const state = EditorState.create({ doc: doc.slice(0, pos) + doc.slice(pos + 1), extensions: java() });
  ensureSyntaxTree(state, state.doc.length, 5000);
  return copiedString(state, pos);
}

describe("Copy string concatenation text to the clipboard", () => {
  it("puts ? for each operand that isn't a literal", () => {
    expect(at(`class X { void p(String s, String t) { System.out.println("s: " + s + " t|: " + t); } }`)).toEqual({
      concatenation: true,
      text: "s: ? t: ?",
    });
  });

  it("copies null literals as text and keeps placeholders for unknown values", () => {
    expect(at('class X { String s = "id=|" + null; }')?.text).toBe("id=null");
    expect(at('class X { String s = (null) + " o|k"; }')?.text).toBe("null ok");
    expect(at('class X { String f(String v) { return "i|d=" + null + "/" + v; } }')?.text).toBe("id=null/?");
    expect(at("class X { Object o = nu|ll; }")).toBeNull();
  });

  it("is offered with the caret on any part of the expression", () => {
    expect(at(`class X { String f(int n) { return "not " + n| + " yet"; } }`)?.text).toBe("not ? yet");
    expect(at(`class X { String f(int n) { return "a" +| n; } }`)?.text).toBe("a?");
  });

  it("skips comments before the operator and inside parenthesized operands", () => {
    expect(at(`class X { String s = "a|" /* first */ /* second */ + "b" + "c"; }`)).toEqual({
      concatenation: true,
      text: "abc",
    });
    expect(at(`class X { String s = "a" // first line\n + "b|"; }`)?.text).toBe("a\nb");
    expect(at(`class X { String s = "a|" + (/* label */ "b"); }`)?.text).toBe("ab");
    expect(at(`class X { boolean b = "a" /* + */ == s|; }`)).toBeNull();
  });

  it("recognizes a concatenation when only parenthesized operands are strings", () => {
    expect(at('class X { String s = (("i|d=")) + 42; }')).toEqual({ concatenation: true, text: "id=42" });
    expect(at('class X { int id; String s = id| + (/* unit */ " ms"); }')).toEqual({
      concatenation: true,
      text: "? ms",
    });
    expect(at("class X { int n = (1) +| (2); }")).toBeNull();
    expect(at('class X { String s = ("ab|c"); }')).toEqual({ concatenation: false, text: "abc" });
  });

  it("keeps the lines of a concatenation split over lines", () => {
    const code = [
      "class X {",
      "  String html(String body) {",
      '    return "<html>\\n" +',
      '           "  <body>\\n" +',
      "           bo|dy +",
      '           "  </body>\\n" +',
      '           "</html>\\n";',
      "  }",
      "}",
    ].join("\n");
    expect(at(code)?.text).toBe("<html>\n  <body>\n?\n  </body>\n</html>\n");
    const sql = ['class X { String q = "select a" +|', '  " from t" +', '  " where id = " + 1; }'].join("\n");
    expect(at(sql)?.text).toBe("select a\n from t\n where id = 1");
  });

  it("takes the values of character, number and parenthesized literals", () => {
    expect(at(`class X { String s = "a" + 'b' + 12 + ("c") + true + 0x1F|; }`)?.text).toBe("ab12ctrue?");
  });

  it("copies a lone string literal's value", () => {
    expect(at(`class X { String s = "a\\tb|\\u0041\\""; }`)).toEqual({ concatenation: false, text: 'a\tbA"' });
  });

  it("is not offered outside strings or for other operators", () => {
    expect(at(`class X { int n = 1 +| 2; }`)).toBeNull();
    expect(at(`class X { boolean b = "a" == s|; }`)).toBeNull();
    expect(at(`class X { int n| = 1; }`)).toBeNull();
  });
});

describe("Java string values", () => {
  it("strips a text block's incidental indentation", () => {
    expect(textBlockValue('"""\n    <html>\n      <body/>   \n    </html>\n    """')).toBe(
      "<html>\n  <body/>\n</html>\n",
    );
    expect(textBlockValue('"""\n    a\n  b"""')).toBe("  a\nb");
    expect(textBlockValue('"""\n  one \\\n  two\\s\n  """')).toBe("one two \n");
    expect(textBlockValue('"""\n\u3000\u3000a\u3000\n\u3000\u3000b\u00a0"""')).toBe("a\nb\u00a0");
  });

  it("translates Unicode whitespace before stripping text block indentation", () => {
    const block = '"""\n    \\u0020a|\\u0020\n    b\\u000a    c\n    \\s\\\\u0020\n    """';
    expect(at("class X { String s = " + block + "; }")).toEqual({
      concatenation: false,
      text: " a\nb\nc\n \\u0020\n",
    });
  });

  it("translates Unicode escapes before interpreting string escapes", () => {
    expect(at('class X { String s = "a|\\u005cnb"; }')?.text).toBe("a\nb");
    expect(unescape("\\u005c\\u006e")).toBe("\n");
    expect(unescape("\\uuuu005ct\\u005c101")).toBe("\tA");
    expect(unescape("\\\\u005cn")).toBe("\\u005cn");
    expect(unescape("\\\\\\u005cn")).toBe("\\\n");
    expect(unescape("\\u005c\\\\u006e")).toBe("\\n");
    expect(unescape("\\134n")).toBe("\\n");
  });

  it("interprets escapes", () => {
    expect(unescape("\\101\\0\\u00e9\\\\\\'")).toBe("A\0é\\'");
  });
});
