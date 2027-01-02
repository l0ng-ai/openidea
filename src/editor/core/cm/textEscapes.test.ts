import { afterEach, describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { ensureSyntaxTree } from "@codemirror/language";
import { EditorView } from "@codemirror/view";
import { cycleCase, toggleCase } from "./editing";
import { languageDescriptionFor, loadSupport } from "./languages";
import { documentLanguage } from "./renderedDocs";
import { sqlBackslashEscapes } from "./stringClipboard";

let view: EditorView | null = null;
afterEach(() => {
  view?.destroy();
  view = null;
});

async function open(file: string, language: string, code: string, from: number, to: number, dialect = false) {
  const support = await loadSupport((await languageDescriptionFor(file))!);
  const state = EditorState.create({
    doc: code,
    selection: { anchor: from, head: to },
    extensions: [support!, documentLanguage.of(language), sqlBackslashEscapes.of(() => dialect)],
  });
  ensureSyntaxTree(state, code.length, 5000);
  view?.destroy();
  view = new EditorView({ state });
  return view;
}

/** Toggle Case of `selected` (all of `code` by default) in a file of the language. */
async function toggled(file: string, language: string, code: string, selected = code, dialect = false) {
  const from = code.indexOf(selected);
  const v = await open(file, language, code, from, from + selected.length, dialect);
  toggleCase(v);
  return v.state.doc.toString();
}

/** Cycle Identifier Case at the caret `|` or of the selection `‹…›` in `marked`, marked the same way. */
async function cycled(file: string, language: string, marked: string) {
  const from = marked.search(/[|‹]/);
  const to = marked.includes("›") ? marked.indexOf("›") - 1 : from;
  const v = await open(file, language, marked.replace(/[|‹›]/g, ""), from, to);
  const changed = cycleCase(v);
  const { main } = v.state.selection;
  const text = v.state.doc.toString();
  const selected = main.empty ? "|" : `‹${text.slice(main.from, main.to)}›`;
  return { changed, text: text.slice(0, main.from) + selected + text.slice(main.to) };
}

const raw = String.raw;

describe("Toggle Case and escape sequences", () => {
  it.each([
    ["A.java", "java", raw`s = "a\nb\u00e9\\n";`, raw`S = "A\nB\u00e9\\N";`],
    ["A.java", "java", 'x = """\n  a\\tb\n  """;', 'X = """\n  A\\tB\n  """;'],
    ["a.kt", "kotlin", raw`s = "a\nb$x\tc"; c = '\n'`, raw`S = "A\nB$X\tC"; C = '\n'`],
    ["a.cs", "csharp", raw`s = "a\nb"; i = $"{x}\tb";`, raw`S = "A\nB"; I = $"{X}\tB";`],
    ["a.go", "go", raw`s = "a\nb\x1bc" + '\n'`, raw`S = "A\nB\x1bC" + '\n'`],
    ["a.rs", "rust", raw`s = "a\nb"; c = '\n';`, raw`S = "A\nB"; C = '\n';`],
    ["a.swift", "swift", raw`s = "a\nb\u{e9}c"`, raw`S = "A\nB\u{e9}C"`],
    ["a.scala", "scala", raw`v = "a\nb"; w = s"$x\tb"`, raw`V = "A\nB"; W = S"$X\tB"`],
    ["a.dart", "dart", raw`s = "a\nb"; t = 'a\tb';`, raw`S = "A\nB"; T = 'A\tB';`],
    ["a.groovy", "groovy", raw`s = "a\nb"; t = 'a\tb'`, raw`S = "A\nB"; T = 'A\tB'`],
    ["a.rb", "ruby", raw`s = "a\nb#{x}\tc"`, raw`S = "A\nB#{X}\tC"`],
    ["a.sh", "shellscript", raw`printf 'a\nb' "c\td"`, raw`PRINTF 'A\nB' "C\tD"`],
    ["a.json", "json", raw`{"a\nb": "c\u00e9d"}`, raw`{"A\nB": "C\u00e9D"}`],
    ["a.yaml", "yaml", raw`a: "x\ny\x41"`, raw`A: "X\nY\x41"`],
    ["a.toml", "toml", raw`a = "x\ny\u00e9"`, raw`A = "X\nY\u00e9"`],
    ["a.properties", "properties", raw`a\u00e9b=x\ny`, raw`A\u00e9B=X\nY`],
    ["a.lua", "lua", raw`s = "a\nb" t = 'c\td'`, raw`S = "A\nB" T = 'C\tD'`],
    ["a.pl", "perl", raw`$s = "a\nb\x{e9}c";`, raw`$S = "A\nB\x{e9}C";`],
    ["a.r", "r", raw`s <- "a\nb"`, raw`S <- "A\nB"`],
    ["a.ps1", "powershell", '$s = "a`nb`u{e9}c"', '$S = "A`nB`u{e9}C"'],
    ["a.erl", "erlang", raw`s() -> ["a\nb", $\n, 'c\td'].`, raw`S() -> ["A\nB", $\n, 'C\tD'].`],
    ["a.yaml", "yaml", raw`"a\tb": "c\td"`, raw`"A\tB": "C\tD"`],
    ["a.ml", "ocaml", raw`s = "a\nb"`, raw`S = "A\nB"`],
    ["a.fs", "fsharp", raw`s = "a\nb"`, raw`S = "A\nB"`],
    ["a.d", "d", raw`s = "a\nb";`, raw`S = "A\nB";`],
    ["a.proto", "proto", raw`a = "x\ny";`, raw`A = "X\nY";`],
    ["a.textproto", "textproto", raw`a: "x\ny"`, raw`A: "X\nY"`],
    ["CMakeLists.txt", "cmake", raw`set(a "x\ny")`, raw`SET(A "X\nY")`],
  ])("keeps them in %s (%s)", async (file, language, code, expected) => {
    expect(await toggled(file, language, code)).toBe(expected);
  });

  it.each([
    ["a.kt", "kotlin", raw`r = """c:\new"""`],
    ["a.kt", "kotlin", 'r = """\n  c:\\new\n"""'],
    ["a.cs", "csharp", raw`v = @"c:\new"; w = $@"c:\new"; r = """c:\new""";`],
    ["a.cs", "csharp", 'v = @"\nc:\\new\n";'],
    ["a.go", "go", "r = `c:\\new`"],
    ["a.go", "go", "package a\n\n// language=sql\nvar q = `select 'c:\\new'`"],
    ["a.rs", "rust", raw`x = r"c:\new"; y = r#"c:\new"#;`],
    ["a.swift", "swift", raw`r = #"c:\new"#`],
    ["a.scala", "scala", raw`r = """c:\new"""; q = raw"c:\new"`],
    ["a.dart", "dart", raw`x = r'c:\new';`],
    ["a.rb", "ruby", raw`t = 'c:\new'; u = %q(c:\new)`],
    ["a.yaml", "yaml", raw`b: 'c:\new'`],
    ["a.toml", "toml", raw`b = 'c:\new'`],
    ["a.lua", "lua", raw`r = [[c:\new]]; cmd[[c:\new]]`],
    ["a.pl", "perl", raw`$t = 'c:\new';`],
    ["a.r", "r", raw`x <- r"(c:\new)"`],
    ["a.ps1", "powershell", "$t = 'a`nb'"],
    ["a.ml", "ocaml", raw`q = {|c:\new|}`],
    ["a.fs", "fsharp", raw`v = @"c:\new"; t = """c:\new"""`],
    ["a.d", "d", raw`x = r"c:\new";`],
    ["a.dart", "dart", "x = f(\n  r'c:\\new',\n  r'c:\\new',\n);"],
    ["a.swift", "swift", 'x = f(\n  #"c:\\new"#)'],
  ])("converts raw strings whole in %s (%s): %s", async (file, language, code) => {
    expect(await toggled(file, language, code)).toBe(code.toUpperCase());
  });

  it.each([
    ["a.ps1", "powershell", "\"user '$($u.name)'`n\"", "\"USER '$($U.NAME)'`n\""],
    ["a.ps1", "powershell", "$a = 1\n\"x\n'a`nb'\"", "$A = 1\n\"X\n'A`nB'\""],
    ["a.ps1", "powershell", "$a = 1\n\"x,\n'a`nb'\"", "$A = 1\n\"X,\n'A`nB'\""],
    ["a.cs", "csharp", raw`$"{name}@example.com\n"`, raw`$"{NAME}@EXAMPLE.COM\n"`],
    ["a.dart", "dart", "x = r'a'\n'b\\tc';", "X = R'A'\n'B\\tC';"],
    ["a.fs", "fsharp", '[@"a"\n $"b\\tc"]', '[@"A"\n $"B\\tC"]'],
    ["a.rb", "ruby", raw`"#{x}'a\tb'"`, raw`"#{X}'A\tB'"`],
  ])("keeps them where a part of a string looks raw in %s (%s): %s", async (file, language, code, expected) => {
    expect(await toggled(file, language, code)).toBe(expected);
  });

  it("keeps the escapes of a string that holds another language", async () => {
    const string = raw`"select 'a\tb' \n from c"`;
    const code = `class A {\n  // language=sql\n  String q = ${string};\n}`;
    expect(await toggled("A.java", "java", code, string)).toBe(code.replace(string, raw`"SELECT 'A\tB' \n FROM C"`));
  });

  it("converts a backslash outside strings, and plain text, as before", async () => {
    expect(await toggled("a.java", "java", raw`// c:\new`)).toBe(raw`// C:\NEW`);
    expect(await toggled("a.txt.java", "plaintext", raw`"a\nb"`)).toBe(raw`"A\NB"`);
  });

  it("reads backslashes in SQL strings only where the dialect or the E prefix does", async () => {
    const code = raw`select 'a\nb'`;
    expect(await toggled("a.sql", "sql", code)).toBe(raw`SELECT 'A\NB'`);
    expect(await toggled("a.sql", "sql", code, code, true)).toBe(raw`SELECT 'A\nB'`);
    expect(await toggled("a.sql", "sql", raw`select $$c:\new$$`, undefined, true)).toBe(raw`SELECT $$C:\NEW$$`);
    expect(await toggled("a.sql", "sql", raw`select e'a\nb'`)).toBe(raw`SELECT E'A\nB'`);
  });

  it("keeps an escape that the selection starts or ends in", async () => {
    const code = raw`s = "a\nbc\u00e9";`;
    expect(await toggled("A.java", "java", code, "nbc")).toBe(raw`s = "a\nBC\u00e9";`);
    expect(await toggled("A.java", "java", code, raw`bc\u00`)).toBe(raw`s = "a\nBC\u00e9";`);
    // The backslash before the `n` belongs to the escape in front of it.
    expect(await toggled("A.java", "java", raw`s = "\\nb";`, "nb")).toBe(raw`s = "\\NB";`);
  });

  it("reads a long run of backslashes from its start", async () => {
    const run = "\\\\".repeat(100);
    expect(await toggled("a.json", "json", `"${run}nb"`, "nb")).toBe(`"${run}NB"`);
    expect(await toggled("a.json", "json", `"${run}\\nb"`, "nb")).toBe(`"${run}\\nB"`);
  });

  it("picks the direction without the letters of escapes", async () => {
    expect(await toggled("A.java", "java", raw`"abc\u00AF"`)).toBe(raw`"ABC\u00AF"`);
  });
});

describe("Cycle Identifier Case and escape sequences", () => {
  it.each([
    ["a.ts", "typescript", raw`s = "a\nfoo_b|ar";`, raw`s = "a\n‹FOO_BAR›";`],
    ["a.ts", "typescript", "s = `a\\tfooB|ar`;", "s = `a\\t‹FooBar›`;"],
    ["a.py", "python", raw`s = "a\nfoo_b|ar"`, raw`s = "a\n‹FOO_BAR›"`],
    ["a.cpp", "cpp", raw`s = "a\nfoo_b|ar";`, raw`s = "a\n‹FOO_BAR›";`],
    ["A.java", "java", raw`s = "a\nfoo_b|ar";`, raw`s = "a\n‹FOO_BAR›";`],
    ["A.java", "java", raw`s = "\u00e9foo_b|ar";`, raw`s = "\u00e9‹FOO_BAR›";`],
    ["a.kt", "kotlin", raw`s = "a\nfoo_b|ar"`, raw`s = "a\n‹FOO_BAR›"`],
    ["a.go", "go", raw`s = "a\x1bfoo_b|ar"`, raw`s = "a\x1b‹FOO_BAR›"`],
    ["a.rs", "rust", raw`s = "a\nfoo_b|ar";`, raw`s = "a\n‹FOO_BAR›";`],
    ["a.json", "json", raw`{"a": "\tfoo_b|ar"}`, raw`{"a": "\t‹FOO_BAR›"}`],
    ["a.ps1", "powershell", '$s = "a`nfoo_b|ar"', '$s = "a`n‹FOO_BAR›"'],
  ])("leaves the escape in front of the name in %s (%s): %s", async (file, language, code, expected) => {
    expect((await cycled(file, language, code)).text).toBe(expected);
  });

  it("takes the name on the side of the escape where the caret is", async () => {
    expect((await cycled("A.java", "java", raw`"a\n|foo_bar"`)).text).toBe(raw`"a\n‹FOO_BAR›"`);
    expect((await cycled("A.java", "java", raw`"foo_bar|\nb"`)).text).toBe(raw`"‹FOO_BAR›\nb"`);
  });

  it.each([raw`"foo_bar\n|"`, raw`"a\|nfoo_bar"`, raw`"\u00|e9foo_bar"`])(
    "does nothing at a caret in or after an escape: %s",
    async (code) => {
      expect(await cycled("A.java", "java", code)).toEqual({ changed: false, text: code });
    },
  );

  it("takes the letter after a backslash that is no escape", async () => {
    expect((await cycled("a.go", "go", "s = `c:\\new_f|ile`")).text).toBe("s = `c:\\‹NEW_FILE›`");
    expect((await cycled("A.java", "java", raw`s = "\\new_f|ile";`)).text).toBe(raw`s = "\\‹NEW_FILE›";`);
  });

  it("converts the names of a selection around its escapes", async () => {
    expect((await cycled("A.java", "java", raw`"‹foo_bar\nbaz_qux\t›"`)).text).toBe(raw`"‹FOO_BAR\nBAZ_QUX\t›"`);
    expect((await cycled("A.java", "java", raw`"\‹nfoo_bar›"`)).text).toBe(raw`"\‹nFOO_BAR›"`);
    expect((await cycled("a.ts", "typescript", raw`"‹foo_bar\nbaz_qux›"`)).text).toBe(raw`"‹FOO_BAR\nBAZ_QUX›"`);
    expect(await cycled("A.java", "java", raw`"a‹\n›b"`)).toEqual({ changed: false, text: raw`"a‹\n›b"` });
  });

  it("keeps the names of a selection in one style", async () => {
    expect((await cycled("A.java", "java", raw`"‹foo_bar\nid›"`)).text).toBe(raw`"‹FOO_BAR\nID›"`);
    expect((await cycled("A.java", "java", raw`"‹FOO_BAR\nID›"`)).text).toBe(raw`"‹foo-bar\nid›"`);
    expect((await cycled("A.java", "java", raw`"‹1\nid\nfooBar›"`)).text).toBe(raw`"‹1\nId\nFooBar›"`);
  });

  it("takes a name with an escape without letters whole", async () => {
    expect((await cycled("a.md", "markdown", raw`the ‹user\_name›`)).text).toBe("the ‹USER_NAME›");
  });

  it.each([
    ["a.html.j2", "jinja", "{% autoescape true %}{{ ", " }}{% endautoescape %}"],
    ["a.tsx", "typescriptreact", "x = <b title={a}>{", "}</b>;"],
    ["a.less", "less", '.a { width: ~"', '"; }'],
  ])("converts names inside nodes named after escaping in %s (%s)", async (file, language, before, after) => {
    const code = (name: string) => before + name + after;
    expect((await cycled(file, language, code("user_n|ame"))).text).toBe(code("‹USER_NAME›"));
    expect(await toggled(file, language, code("user"), "user")).toBe(code("USER"));
  });
});

describe("regular expressions", () => {
  it.each([
    ["a.ts", "typescript", raw`/\sfoo_b|ar\d/`, raw`/\s‹FOO_BAR›\d/`],
    ["a.vue", "vue", raw`<script>x = /\sfoo_b|ar/</script>`, raw`<script>x = /\s‹FOO_BAR›/</script>`],
    ["a.js", "javascript", raw`new RegExp("\\sfoo_b|ar")`, raw`new RegExp("\\s‹FOO_BAR›")`],
    ["a.py", "python", raw`re.compile(r"\sfoo_b|ar")`, raw`re.compile(r"\s‹FOO_BAR›")`],
    ["a.py", "python", raw`re.sub(rf"{x}\sfoo_b|ar", "")`, raw`re.sub(rf"{x}\s‹FOO_BAR›", "")`],
    ["a.py", "python", raw`re.sub("\\sfoo_b|ar", "")`, raw`re.sub("\\s‹FOO_BAR›", "")`],
    ["a.py", "python", 're.compile(\n  r"a"\n  r"\\sfoo_b|ar")', 're.compile(\n  r"a"\n  r"\\s‹FOO_BAR›")'],
    ["a.go", "go", "x = regexp.MustCompile(`\\sfoo_b|ar`)", "x = regexp.MustCompile(`\\s‹FOO_BAR›`)"],
    ["a.go", "go", raw`x = regexp.MustCompile("\\sfoo_b|ar")`, raw`x = regexp.MustCompile("\\s‹FOO_BAR›")`],
    ["a.go", "go", "x = regexp.MustCompile(`a` + `\\sfoo_b|ar`)", "x = regexp.MustCompile(`a` + `\\s‹FOO_BAR›`)"],
    ["a.py", "python", raw`re.compile(rf"{x}\\server_n|ame")`, raw`re.compile(rf"{x}\\‹SERVER_NAME›")`],
    ["a.ts", "typescript", "x = /foo_b|ar", "x = /‹FOO_BAR›"],
    ["a.ts", "typescript", raw`x = /[/a\/foo_b|ar`, raw`x = /[/a\/‹FOO_BAR›`],
    ["A.java", "java", raw`p = Pattern.compile("a" + "\\sfoo_b|ar");`, raw`p = Pattern.compile("a" + "\\s‹FOO_BAR›");`],
    ["A.java", "java", raw`p = s.split("\\sfoo_b|ar");`, raw`p = s.split("\\s‹FOO_BAR›");`],
  ])(
    "Cycle Identifier Case keeps the escape before the name in %s (%s): %s",
    async (file, language, code, expected) => {
      expect((await cycled(file, language, code)).text).toBe(expected);
    },
  );

  it.each([
    ["a.ts", "typescript", raw`/a\sb\bc/gi`, raw`/A\sB\bC/gi`],
    ["a.ts", "typescript", raw`/a\p{Lu}b\cJc\x1bd\u00e9e\u{1f600}f/u`, raw`/A\p{Lu}B\cJC\x1bD\u00e9E\u{1f600}F/u`],
    ["a.ts", "typescript", raw`/(?<year>\d)\k<year>/`, raw`/(?<YEAR>\d)\k<YEAR>/`],
    ["a.ts", "typescript", raw`/a[/\s]b/g`, raw`/A[/\s]B/g`],
    ["a.ts", "typescript", raw`/\\sa/`, raw`/\\SA/`],
    ["a.py", "python", raw`(?P<year>\d+)(?P=year)(?i:x)`, raw`(?P<YEAR>\d+)(?P=YEAR)(?i:X)`],
    ["a.py", "python", raw`\(?abc`, raw`\(?ABC`],
  ])("Toggle Case keeps what is not a letter to match in %s (%s): %s", async (file, language, code, expected) => {
    const inFile = (text: string) => (language === "python" ? `re.compile(r"${text}")` : text);
    expect(await toggled(file, language, inFile(code), code)).toBe(inFile(expected));
  });

  it.each([
    [raw`\\sa`, raw`\\sA`],
    [raw`\\\\sa`, raw`\\\\SA`],
    [raw`\\\"sa`, raw`\\\"SA`],
    [raw`a\tb\\p{Lu}`, raw`A\tB\\p{Lu}`],
  ])("reads a string's own escapes first: %s", async (text, expected) => {
    const code = (pattern: string) => `x = Pattern.compile("${pattern}");`;
    expect(await toggled("A.java", "java", code(text), text)).toBe(code(expected));
  });

  it("keeps an escape the selection starts inside", async () => {
    expect(await toggled("a.ts", "typescript", raw`/\sfoo/`, "sfoo")).toBe(raw`/\sFOO/`);
    expect(await toggled("a.ts", "typescript", raw`/\\sfoo/`, "sfoo")).toBe(raw`/\\SFOO/`);
  });

  it.each([
    ["a.py", "python", raw`x = open(r"c:\new")`, raw`c:\new`],
    ["a.py", "python", raw`x = re.escape(r"c:\new")`, raw`c:\new`],
    ["a.py", "python", raw`x = re.sub(p, r"c:\new", s)`, raw`c:\new`],
    ["a.py", "python", raw`x = regex.search(r"c:\new")`, raw`c:\new`],
    ["a.rs", "rust", raw`x = re.split(r"c:\new");`, raw`c:\new`],
    ["a.go", "go", "x = regexp.QuoteMeta(`c:\\new`)", raw`c:\new`],
    ["A.java", "java", raw`x = f("c:\\new");`, raw`c:\\new`],
  ])("converts other strings whole in %s (%s): %s", async (file, language, code, text) => {
    expect(await toggled(file, language, code, text)).toBe(code.replace(text, () => text.toUpperCase()));
  });
});
