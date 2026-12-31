import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { completedSyntaxTree } from "@/test/syntax";
import { findLanguageDescription, loadSupport } from "../../../core/cm/languages";
import { stringConversions } from "./stringFormat";

/** `expr`'s conversions with the caret `at` characters into it, by kind. */
async function convert(expr: string, at = 0): Promise<Record<string, string>> {
  const support = await loadSupport(findLanguageDescription("Python", "demo.py")!);
  const source = `x = ${expr}\n`;
  const state = EditorState.create({ doc: source, extensions: [support!] });
  const found = stringConversions(state, completedSyntaxTree(state), 4 + at);
  return Object.fromEntries(found.map((c) => [c.kind, c.text]));
}

describe("Python string formatting conversions", () => {
  it("converts %-formatting to an f-string and to str.format()", async () => {
    expect(await convert(`"Hello %s, you are %d" % (name, age)`)).toEqual({
      fString: `f"Hello {name}, you are {int(age)}"`,
      format: `"Hello {}, you are {}".format(name, int(age))`,
    });
    expect(await convert(`'%s' % user.name`)).toEqual({ fString: `f'{user.name}'`, format: `'{}'.format(user.name)` });
  });

  it("maps flags, widths, precisions and conversions", async () => {
    expect((await convert(`"%5s|%-5s|%r|%.2f|%05d|%+x|%-8.3e|%%" % (a, b, c, d, e, f, g)`)).fString).toBe(
      `f"{a!s:>5}|{b!s:<5}|{c!r}|{d:.2f}|{int(e):05d}|{f:+x}|{g:<8.3e}|%"`,
    );
  });

  it("supports a mapping with a dict literal and escapes braces", async () => {
    expect(await convert(`"{%(n)s} %(m)r" % {"n": 1, 'm': x}`)).toEqual({
      fString: `f"{{{1}}} {x!r}"`,
      format: `"{{{n}}} {m!r}".format(n=1, m=x)`,
    });
  });

  it("converts str.format() calls to f-strings", async () => {
    expect((await convert(`"{} in {}".format(count, path)`)).fString).toBe(`f"{count} in {path}"`);
    expect((await convert(`"{1}-{0}-{1}".format(a, b)`)).fString).toBe(`f"{b}-{a}-{b}"`);
    expect((await convert(`"{name!r:>10} {{x}}".format(name=user.name)`)).fString).toBe(`f"{user.name!r:>10} {{x}}"`);
    expect((await convert(`"{0.real} {1[0]}".format(a + b, items)`)).fString).toBe(`f"{(a + b).real} {items[0]}"`);
    expect((await convert(`r'\\d{}'.format(n)`)).fString).toBe(`rf'\\d{n}'`);
    expect((await convert(`u"{}".format({1: 2})`)).fString).toBe(`f"{ {1: 2}}"`);
  });

  it("offers nothing when the result could behave differently or be invalid", async () => {
    const exprs = [
      `b"%s" % x`,
      `"%s %s" % (a,)`,
      `"%s" % (*a,)`,
      `"%c" % 65`,
      `"%*d" % (3, 4)`,
      `"%(a)s" % mapping`,
      `"{}".format(*args)`,
      `"{}".format(**kw)`,
      `"{}".format(a, b)`,
      `"{0}{0}".format(next(it))`,
      `"{:{w}}".format(a, w=3)`,
      `"{x[key]}".format(x=d)`,
      `"{}".format(d["key"])`,
      `"{}".format("\\n".join(lines))`,
    ];
    const results = await Promise.all(exprs.map(convert));
    for (const [i, expr] of exprs.entries()) expect(results[i], expr).toEqual({});
    expect((await convert(`'{}'.format(d["key"])`)).fString).toBe(`f'{d["key"]}'`);
  });

  it("keeps %d's truncation with int() unless the value is an int already", async () => {
    expect(await convert(`"%d%%" % (ratio * 100)`)).toEqual({
      fString: `f"{int(ratio * 100)}%"`,
      format: `"{}%".format(int(ratio * 100))`,
    });
    expect((await convert(`"%s of %d tasks, %i/%d" % (len(done), len(tasks), 3, int(x))`)).fString).toBe(
      `f"{len(done)} of {len(tasks)} tasks, {3}/{int(x)}"`,
    );
    expect(await convert(`"%(n)d is %(n)s" % {"n": x}`)).toEqual({ fString: `f"{int(x)} is {x}"` });
  });

  it("leaves \\N{...} escapes alone, except in raw strings", async () => {
    expect(await convert(`"\\N{BULLET} %s" % x`)).toEqual({
      fString: `f"\\N{BULLET} {x}"`,
      format: `"\\N{BULLET} {}".format(x)`,
    });
    expect((await convert(`"\\N{BULLET} {}".format(x)`)).fString).toBe(`f"\\N{BULLET} {x}"`);
    expect((await convert(`"\\\\N{x} %s" % y`)).fString).toBe(`f"\\\\N{{x}} {y}"`);
    expect((await convert(`r"\\N{x} %s" % y`)).fString).toBe(`rf"\\N{{x}} {y}"`);
  });

  it("declines integer precisions and keyword names in .format()", async () => {
    expect(await convert(`"%.2d" % h`)).toEqual({});
    expect(await convert(`"%(class)s" % {"class": c}`)).toEqual({ fString: `f"{c}"` });
  });

  it("does not rewrite format expressions with missing or inconsistent field references", async () => {
    const exprs = [
      `"%(name)s" % {"other": value}`,
      `"%(name)s" % {}`,
      `"{}{0}".format(a)`,
      `"{0}{}".format(a, b)`,
      `"{name}".format(name=)`,
    ];
    const results = await Promise.all(exprs.map(convert));
    for (const [i, expr] of exprs.entries()) expect(results[i], expr).toEqual({});
  });

  it("uses valid Python syntax for field accessors", async () => {
    expect(await convert(`"{0[001]}".format(items)`)).toEqual({ fString: `f"{items[1]}"` });
    expect(await convert(`"{0.class}".format(obj)`)).toEqual({});
  });

  it("keeps the order and evaluation count of arguments with side effects", async () => {
    expect(await convert(`"{1}-{0}".format(first(), second())`)).toEqual({});
    expect(await convert(`"{b}-{a}".format(a=first(), b=second())`)).toEqual({});
    expect(await convert(`"%(name)s" % {"name": first(), "name": second()}`)).toEqual({});
    expect(await convert(`"%(b)s-%(a)s" % {"a": first(), "b": second()}`)).toEqual({
      format: `"{b}-{a}".format(a=first(), b=second())`,
    });
  });

  it("converts + concatenation rooted at a plain string literal to an f-string", async () => {
    expect(await convert(`"a" + "b"`)).toEqual({ fString: `f"ab"` });
    expect((await convert(`"a " + str(x) + "!"`)).fString).toBe(`f"a {x}!"`);
    expect(await convert(`u'a' + 'b'`)).toEqual({ fString: `f'ab'` });
    expect(await convert(`"a{b}" + "c"`)).toEqual({ fString: `f"a{{b}}c"` });
    expect((await convert(`"a" + str(a + b)`)).fString).toBe(`f"a{a + b}"`);
    expect((await convert(`"a" + str({1: 2})`)).fString).toBe(`f"a{ {1: 2}}"`);
  });

  it("converts nested + chains and inlines f-string operands", async () => {
    const nested = `"a" + "b" + str(x) + "!"`;
    expect((await convert(nested)).fString).toBe(`f"ab{x}!"`);
    expect((await convert(nested, nested.indexOf(`"b"`))).fString).toBe(`f"ab{x}!"`);
    expect((await convert(nested, nested.indexOf("str"))).fString).toBe(`f"ab{x}!"`);
    expect(await convert(`"a" + f"{x}"`)).toEqual({ fString: `f"a{x}"` });
    expect(await convert(`"a" + f"{x!r:>4}" + "b"`)).toEqual({ fString: `f"a{x!r:>4}b"` });
    expect(await convert(`"a" + f"{d['k']}"`)).toEqual({ fString: `f"a{d['k']}"` });
    expect(await convert(`"a" + f'{x}'`)).toEqual({ fString: `f"a{x}"` });
  });

  it("leaves + chains with unsafe operands alone", async () => {
    const exprs = [
      `"a" + name`,
      `"a" + user.name`,
      `"a" + str`,
      `"a" + 1`,
      `"a" + None`,
      `"a" + b"b"`,
      `b"a" + b"b"`,
      `"a" + f(x)`,
      `"a" + ("b")`,
      `"a" + (1 + 2)`,
      `name + "a"`,
      `f"{x}" + "a"`,
      `"a" - "b"`,
    ];
    const results = await Promise.all(exprs.map((expr) => convert(expr)));
    for (const [i, expr] of exprs.entries()) expect(results[i], expr).toEqual({});
  });

  it("escapes quotes and handles raw prefixes when merging literals", async () => {
    expect(await convert(`"a" + 'b"c'`)).toEqual({ fString: `f"ab\\"c"` });
    expect(await convert(`'a' + "b'c"`)).toEqual({ fString: `f'ab\\'c'` });
    expect((await convert(`"a\\"b" + str(c)`)).fString).toBe(`f"a\\"b{c}"`);
    expect(await convert(`"a" + f'"b" {x}'`)).toEqual({ fString: `f"a\\"b\\" {x}"` });
    expect(await convert(`r'a' + r'b'`)).toEqual({ fString: `fr'ab'` });
    expect(await convert(`r"a" + r'b"c'`)).toEqual({});
    expect(await convert(`r"a" + "b"`)).toEqual({});
    expect(await convert(`"a" + r"b"`)).toEqual({});
  });

  it("skips + chains whose operands contain comments", async () => {
    expect(await convert(`("a" +  # note\n "b")`, 1)).toEqual({});
    expect(await convert(`("a"  # note\n + "b")`, 1)).toEqual({});
    expect(await convert(`"a" + str(  # note\n x)`)).toEqual({});
    expect(await convert(`("a" + "b"  # note\n)`, 1)).toEqual({ fString: `f"ab"` });
  });

  it("skips inlined fields that older Pythons reject, as requires-python before 3.12 would", async () => {
    const exprs = [
      `"a" + str(d["k"])`,
      `'a' + str(d['k'])`,
      `'a' + str(r"\\n")`,
      `'a' + str(f"#{x}")`,
      `'a' + str((\n x\n))`,
      `'a' + f"{d['k']}"`,
      `"a" + f'{d["k"]}'`,
    ];
    const results = await Promise.all(exprs.map((expr) => convert(expr)));
    for (const [i, expr] of exprs.entries()) expect(results[i]!.fString, expr).toBeUndefined();
    expect((await convert(`'a' + str(d["k"])`)).fString).toBe(`f'a{d["k"]}'`);
  });
});

describe("Python + concatenation to str.format()", () => {
  const format = async (expr: string, at = 0) => (await convert(expr, at)).format;

  it("makes a field of each operand that is not a literal", async () => {
    expect(await format(`"Hello, " + str(user.name) + "!"`)).toBe(`"Hello, {}!".format(str(user.name))`);
    expect(await format(`str(a) + ": " + repr(b)`)).toBe(`"{}: {}".format(str(a), repr(b))`);
    expect(await format(`"[" + ", ".join(items) + "]"`)).toBe(`"[{}]".format(", ".join(items))`);
    expect(await format(`"a" + str(x).upper()[1:]`)).toBe(`"a{}".format(str(x).upper()[1:])`);
    expect(await format(`"a" + "%d" % n + "-" * 10`)).toBe(`"a{}{}".format("%d" % n, "-" * 10)`);
    expect(await format(`"item" + ("" if n == 1 else "s")`)).toBe(`"item{}".format("" if n == 1 else "s")`);
    expect(await format(`"a" + str(x) + ("b")`)).toBe(`"a{}b".format(str(x))`);
    expect(await format(`"a" + str(f(x)) + str(g(y))`)).toBe(`"a{}{}".format(str(f(x)), str(g(y)))`);
  });

  it("keeps braces, escapes, quotes and the raw prefix of the literals", async () => {
    expect(await format(`"{" + str(x) + "}"`)).toBe(`"{{{}}}".format(str(x))`);
    expect(await format(`"{}" + str(x)`)).toBe(`"{{}}{}".format(str(x))`);
    expect(await format(`'a' + str(x) + "it's"`)).toBe(`'a{}it\\'s'.format(str(x))`);
    expect(await format(String.raw`str(x) + r"\d"`)).toBe(String.raw`r"{}\d".format(str(x))`);
    expect(await format(String.raw`"a" + str(x) + r"\d"`)).toBeUndefined();
    expect(await format(`u"a" + str(x)`)).toBe(`"a{}".format(str(x))`);
    expect(await format(`"\\1" + str(x) + "2"`)).toBe(`"\\1{}2".format(str(x))`);
    expect(await format(`"\\x7b" + str(x)`)).toBeUndefined();
    expect(await format(`str(x) + "\\\\\\175"`)).toBeUndefined();
    expect(await format(`"\\\\x7b" + str(x)`)).toBe(`"\\\\x7b{}".format(str(x))`);
    expect(await format(`"\\N{BULLET}" + str(x)`)).toBe(`"\\N{BULLET}{}".format(str(x))`);
  });

  it("is not offered when an operand may not be a str, or there is nothing to format", async () => {
    const exprs = [
      `"a" + "b"`,
      `"a" + name`,
      `"a" + str(x) + name`,
      `"a" + user.name`,
      `"a" + f(x)`,
      `"a" + 1`,
      `"a" + sep.join(y)`,
      `"a" + ("b" if c else d)`,
      `"a" + f"{x}"`,
      `b"a" + str(x)`,
      `"a" + b"b".upper()`,
      `"a" + len("b") * 2`,
      `str(a) + str(b)`,
      `"a" - str(b)`,
      `"a" + str(x) +`,
    ];
    const results = await Promise.all(exprs.map((expr) => format(expr)));
    for (const [i, expr] of exprs.entries()) expect(results[i], expr).toBeUndefined();
  });

  it("keeps offering the f-string of the expression around the chain", async () => {
    expect(await convert(`'{}'.format(repr(b) + "a")`, 12)).toEqual({
      fString: `f'{repr(b) + "a"}'`,
      format: `"{}a".format(repr(b))`,
    });
    expect(await convert(`'%s' % (repr(b) + "a")`, 9)).toEqual({
      fString: `f'{(repr(b) + "a")}'`,
      format: `"{}a".format(repr(b))`,
    });
  });

  it("keeps an f-string's field valid and its printed source", async () => {
    expect(await convert(`f"""{'a' + str(b) + "it's"}"""`, 6)).toEqual({});
    // `{…=}` prints its own source.
    expect(await convert(`f"""{'a' + repr(b)=}"""`, 6)).toEqual({});
    expect(await format(`f"""{'a' + str(b)}"""`, 6)).toBe(`'a{}'.format(str(b))`);
  });

  it("takes a variable whose every binding is a str", async () => {
    const lines = async (source: string) => {
      const out = await applied(source, "format");
      return out && out.slice(out.lastIndexOf("\n") + 1).trim();
    };
    const known = `"a{}".format(s)`;
    expect(await lines(`def f(s: str):\n    |"a" + s`)).toBe(known);
    expect(await lines(`def f(s: "str" = "", *, t=1):\n    |"a" + s`)).toBe(known);
    expect(await lines(`s = "x"\ns += str(1)\n|"a" + s`)).toBe(known);
    expect(await lines(`s = str(x)\ns = s.strip()\n|"a" + s`)).toBe(known);
    expect(await lines(`s = "x"\nt = s + s\n|"a" + t`)).toBe(`"a{}".format(t)`);
    expect(await lines(`s: str\n|"a" + s`)).toBe(known);
    expect(await lines(`S = "x"\ndef f():\n    |"a" + S`)).toBe(`"a{}".format(S)`);
    expect(await lines(`class A:\n  s = 1\n  def f(self, s: str):\n    |"a" + s`)).toBe(known);

    const unknown = [
      `def f(s):\n    |"a" + s`,
      `def f(*s: str):\n    |"a" + s`,
      `def f(s: str = None):\n    |"a" + s`,
      `def f(s: str | None):\n    |"a" + s`,
      `def f(s: list[str]):\n    |"a" + s`,
      `s = "x"\nif c:\n    s = load()\n|"a" + s`,
      `s = "x"\n|"a" + s\ns = 1`,
      `s = "x"\nfor s in y:\n    |"a" + s`,
      `s = "x"\nwith y as s:\n    |"a" + s`,
      `s = t = "x"\n|"a" + s`,
      `s, t = "x"\n|"a" + s`,
      `s = s.strip()\ns = s.lower()\n|"a" + s`,
      `s = t\nt = s\n|"a" + s`,
      `s = "x"\ns *= y\n|"a" + s`,
      `s = "x"\nimport s\n|"a" + s`,
      `s = "x"\ndef g():\n    global s\n    s = 1\n|"a" + s`,
      `class A:\n  s = "x"\n  def f(self):\n    |"a" + s`,
      `def f(s: str):\n    pass\n|"a" + s`,
      `s = "x"\ndef f(s):\n    |"a" + s`,
      `def str(x):\n    return x\n|"a" + str(b)`,
      `s = "x"\ny = len(s := f())\n|"a" + s`,
      `s = "x"\nl = {s := 1}\n|"a" + s`,
      `s = "x"\nl = {s := y for y in z}\n|"a" + s`,
      `s = "x"\nmatch z:\n    case 1 if s := f():\n        pass\n|"a" + s`,
      `s = "x"\nwith (a() as\n        s):\n    |"a" + s`,
      `class str: pass\ndef f(s: str):\n    |"a" + s`,
      `def f[s: str](a):\n    |"a" + s`,
      `s = "x"\nfrom conf import *\n|"a" + s`,
      `def f(s: str):\n    return |"a" + (s + t)\nt = s\ns = 1`,
      `s = "x"\nwith (a() as (u, s), b() as t):\n    |"a" + s`,
      `s = "x"\nwith y as (t, (u, s)):\n    |"a" + s`,
      `s = 1\nclass A:\n    if c:\n        s = "x"\n    y = |"a" + s`,
    ];
    const results = await Promise.all(unknown.map((source) => applied(source, "format")));
    for (const [i, source] of unknown.entries()) expect(results[i], source).toBeNull();
  });
});

/** The line `source` becomes once the conversion of `kind` at the `|` is applied. */
async function applied(source: string, kind: "fString" | "format" = "fString"): Promise<string | null> {
  const support = await loadSupport(findLanguageDescription("Python", "demo.py")!);
  const pos = source.indexOf("|");
  const text = source.slice(0, pos) + source.slice(pos + 1);
  const state = EditorState.create({ doc: text, extensions: [support!] });
  const c = stringConversions(state, completedSyntaxTree(state), pos).find((found) => found.kind === kind);
  return c ? text.slice(0, c.from) + c.text + text.slice(c.to) : null;
}

describe("Python string conversions keep the code valid", () => {
  it("separates a new prefix from the keyword before the string", async () => {
    expect(await applied(`return|"a" + str(b)`)).toBe(`return f"a{b}"`);
    expect(await applied(`return|"%s" % x`)).toBe(`return f"{x}"`);
    expect(await applied(`return|"{}".format(x)`)).toBe(`return f"{x}"`);
    expect(await applied(`y = 1 if x else|'%s' % x`)).toBe(`y = 1 if x else f'{x}'`);
  });

  it("adds no space where nothing would run together", async () => {
    expect(await applied(`return|"%s" % x`, "format")).toBe(`return"{}".format(x)`);
    expect(await applied(`return |"%s" % x`)).toBe(`return f"{x}"`);
    expect(await applied(`f(|"%s" % x)`)).toBe(`f(f"{x}")`);
    expect(await applied(`|"%s" % x`)).toBe(`f"{x}"`);
  });

  it("skips arguments with comments between them", async () => {
    expect(await convert(`"%s %s" % (a, b  # note\n)`)).toEqual({});
    expect(await convert(`"%s %s" % (a,  # note\n b)`)).toEqual({});
    expect(await convert(`"%(a)s" % {"a": b  # note\n}`)).toEqual({});
    expect(await convert(`("%s" %  # note\n a)`, 1)).toEqual({});
    expect(await convert(`("{}"  # note\n .format(a))`, 1)).toEqual({});
    // Inside an argument's own brackets a comment moves with it.
    expect(await convert(`"%s" % f(a,  # note\n b)`)).toEqual({ format: `"{}".format(f(a,  # note\n b))` });
    expect(await convert(`"%s" % (a  # note\n)`)).toEqual({ format: `"{}".format((a  # note\n))` });
  });

  it("parenthesizes a conditional expression ending in a lambda", async () => {
    expect((await convert(`"%s" % (a if b else lambda: 1,)`)).fString).toBe(`f"{(a if b else lambda: 1)}"`);
    expect((await convert(`"{}".format(a if b else lambda: 1)`)).fString).toBe(`f"{(a if b else lambda: 1)}"`);
    expect((await convert(`"a" + str(a if b else lambda: 1)`)).fString).toBe(`f"a{(a if b else lambda: 1)}"`);
    expect((await convert(`"a" + str(a or (lambda: 1))`)).fString).toBe(`f"a{a or (lambda: 1)}"`);
  });

  it("does not turn a brace or a percent sign written as an escape into a field", async () => {
    const braces = ["\\x7b", "\\x7D", "\\173", "\\u007b", "\\U0000007d", "\\N{LEFT CURLY BRACKET}", "\\\\\\x7b"];
    const fromPercent = await Promise.all(braces.map((b) => convert(`"${b}%s" % x`)));
    const fromFormat = await Promise.all(braces.map((b) => convert(`"${b}${b}{}".format(x)`)));
    for (const [i, b] of braces.entries()) {
      // An f-string reads its fields before the escapes.
      expect(fromPercent[i], b).toEqual({ fString: `f"${b}{x}"` });
      expect(fromFormat[i], b).toEqual({});
    }
    const percents = ["\\x25", "\\45", "\\045", "\\u0025", "\\U00000025", "\\N{PERCENT SIGN}"];
    const results = await Promise.all(percents.map((p) => convert(`"${p}${p} %s" % x`)));
    for (const [i, p] of percents.entries()) expect(results[i], p).toEqual({});
  });

  it("converts strings where the backslash is not such an escape", async () => {
    expect(await convert(String.raw`r"\x7b%s" % x`)).toEqual({
      fString: String.raw`rf"\x7b{x}"`,
      format: String.raw`r"\x7b{}".format(x)`,
    });
    expect(await convert(String.raw`"\\x7b\\x25%s" % x`)).toEqual({
      fString: String.raw`f"\\x7b\\x25{x}"`,
      format: String.raw`"\\x7b\\x25{}".format(x)`,
    });
    expect((await convert(String.raw`"\\x7b{}".format(x)`)).fString).toBe(String.raw`f"\\x7b{x}"`);
    expect((await convert(String.raw`r"\x7b{}".format(x)`)).fString).toBe(String.raw`rf"\x7b{x}"`);
  });

  it("leaves a field that prints its own source alone", async () => {
    expect(await convert(`f"{'%s' % x=}"`, 4)).toEqual({});
    expect(await convert(`f"{'{}'.format(x)=}"`, 4)).toEqual({});
    expect((await convert(`f"{'%s' % x}"`, 4)).fString).toBe(`f'{x}'`);
    expect((await convert(`f"{'{}'.format(x)}"`, 4)).fString).toBe(`f'{x}'`);
  });

  it("skips a parenthesized tuple, which % unpacks", async () => {
    const exprs = [
      `"%s" % ((a,))`,
      `"%s" % ((a,) if b else c)`,
      `"%s" % (a or (b,))`,
      `"%d" % ((a,) + b)`,
      `"%s" % (a if b else ((c,)))`,
      `"%s" % (2 * (a,))`,
    ];
    const results = await Promise.all(exprs.map((expr) => convert(expr)));
    for (const [i, expr] of exprs.entries()) expect(results[i], expr).toEqual({});
    expect((await convert(`"%s" % ((a,),)`)).fString).toBe(`f"{(a,)}"`);
    expect((await convert(`"%s" % (x in (1, 2))`)).fString).toBe(`f"{(x in (1, 2))}"`);
    expect((await convert(`"%s" % (a if x not in (1, 2) else b)`)).fString).toBe(`f"{(a if x not in (1, 2) else b)}"`);
    expect((await convert(`"%s" % ('%s-%s' % (a, b))`)).fString).toBe(`f"{('%s-%s' % (a, b))}"`);
    expect((await convert(`"%s" % (a or f((b,)))`)).fString).toBe(`f"{(a or f((b,)))}"`);
  });

  it("keeps the parentheses of a yield in int()", async () => {
    expect(await convert(`"%d" % (yield)`)).toEqual({
      fString: `f"{int((yield))}"`,
      format: `"{}".format(int((yield)))`,
    });
  });

  it("does not let an octal escape take in the next literal's digits", async () => {
    expect(await convert(String.raw`"\1" + "2"`)).toEqual({});
    expect(await convert(String.raw`"\\\01" + f"7{x}"`)).toEqual({});
    expect(await convert(String.raw`"\1" + "" + "2"`)).toEqual({});
    expect(await convert(String.raw`"\1" + "8"`)).toEqual({ fString: String.raw`f"\18"` });
    expect(await convert(String.raw`"\001" + "2"`)).toEqual({ fString: String.raw`f"\0012"` });
    expect(await convert(String.raw`"\\1" + "2"`)).toEqual({ fString: String.raw`f"\\12"` });
    expect((await convert(String.raw`"\1" + str(x)`)).fString).toBe(String.raw`f"\1{x}"`);
    expect(await convert(String.raw`r"\1" + r"2"`)).toEqual({ fString: String.raw`fr"\12"` });
  });
});
