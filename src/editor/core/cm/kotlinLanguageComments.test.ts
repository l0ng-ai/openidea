import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { CompletionContext, type CompletionResult, type CompletionSource } from "@codemirror/autocomplete";
import { syntaxHighlighting, type LanguageSupport } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { tags as t, type Tag } from "@lezer/highlight";
import { completedSyntaxState } from "@/test/syntax";
import { openideaHighlightStyle } from "./highlight";
import { kotlinCommentFragments } from "./kotlinLanguageComments";
import { findLanguageDescription, loadSupport } from "./languages";
import { setSyntaxHighlights, syntaxHighlightField } from "./syntaxHighlight";

let kotlin: LanguageSupport;
const views: EditorView[] = [];

beforeAll(async () => {
  kotlin = (await loadSupport(findLanguageDescription("Kotlin", "")!))!;
  await Promise.all(["SQL", "JSON"].map((name) => loadSupport(findLanguageDescription(name, "")!)));
});
afterEach(() => views.splice(0).forEach((v) => v.destroy()));

const stateOf = (doc: string) => completedSyntaxState(EditorState.create({ doc, extensions: [kotlin] }));

/** `id:text` of each fragment, its pieces separated by `|`. */
function fragments(doc: string): string[] {
  const state = stateOf(doc);
  return kotlinCommentFragments(state).map(
    ({ id, ranges }) => `${id}:${ranges.map((r) => state.sliceDoc(r.from, r.to)).join("|")}`,
  );
}

function open(doc: string): EditorView {
  const state = completedSyntaxState(
    EditorState.create({ doc, extensions: [kotlin, syntaxHighlighting(openideaHighlightStyle), syntaxHighlightField] }),
  );
  const view = new EditorView({ state, parent: document.body });
  views.push(view);
  return view;
}

const cls = (tag: Tag) => openideaHighlightStyle.style([tag])!;
/** The innermost elements coloured as `tag`. */
const coloured = (view: EditorView, tag: Tag) =>
  [...view.contentDOM.querySelectorAll(`.cm-injected-language .${CSS.escape(cls(tag))}`)].map((el) => el.textContent);

describe("the string a language= comment names in Kotlin", () => {
  it.each([
    ["a property", '// language=SQL\nprivate const val Q: String = "SELECT 1"', "SQL:SELECT 1"],
    ["an assignment", '// language=JSON\nbody.text = "{}"', "JSON:{}"],
    ["a return", 'fun q(): String {\n  // language=SQL\n  return "SELECT 1"\n}', "SQL:SELECT 1"],
    ["an argument", 'run(1, /* language=SQL */ "SELECT 1", "x")', "SQL:SELECT 1"],
    ["a named argument", 'run(\n  // language=SQL\n  sql = "SELECT 1",\n  id = "x",\n)', "SQL:SELECT 1"],
    ["a call", '// language=SQL\ndb.query(id, "SELECT 1") { it }', "SQL:SELECT 1"],
    ["a comment after the =", 'val q = // language=SQL\n  "SELECT 1"', "SQL:SELECT 1"],
    ["a value on the next line", '// language=SQL\nval q =\n  "SELECT 1"', "SQL:SELECT 1"],
    ["an = on the next line", '// language=SQL\nval q: String\n  = "SELECT 1"', "SQL:SELECT 1"],
    ["a chain on the next line", '// language=SQL\ndb\n  .query("SELECT 1")', "SQL:SELECT 1"],
    ["an annotated property", '// language=SQL\n@Suppress("x") @field:[A B("y")]\nval q = "SELECT 1"', "SQL:SELECT 1"],
    ["an index before the value", '// language=SQL\nqueries["find"] = "SELECT 1"', "SQL:SELECT 1"],
    ["an if expression", '// language=SQL\nval q = if (k == "a") "SELECT 1" else "x"', "SQL:SELECT 1"],
    ["an if expression over lines", '// language=SQL\nval q = if (k == "a")\n  "SELECT 1"\nelse "x"', "SQL:SELECT 1"],
    ["an if after the comment", 'val q = /* language=SQL */ if (k == "a") "SELECT 1" else "x"', "SQL:SELECT 1"],
    ["an if argument", 'run(\n  // language=SQL\n  if (all) "SELECT 1" else "x"\n)', "SQL:SELECT 1"],
    ["a generic type", '// language=JSON\nval m: Map<String, (Int) -> List<A?>> = read("{}")', "JSON:{}"],
    ["a generic call", '// language=JSON\nval m = read<Map<String, Any>>("{}")', "JSON:{}"],
    ["unary plus of an HTML DSL", '// language=HTML\n+"<b>1</b>"\n+"plain"', "HTML:<b>1</b>"],
    ["spaces in the comment", '//language = SQL\nval q = "SELECT 1"', "SQL:SELECT 1"],
    ["Windows line breaks", '// language=SQL\r\nval q =\r\n  "SELECT 1"', "SQL:SELECT 1"],
  ])("finds it in %s", (_, doc, expected) => {
    expect(fragments(doc)).toEqual([expected]);
  });

  it.each([
    ["the next statement", '// language=SQL\nval n = 1\nval later = "SELECT later"'],
    ["the statement after an increment", '// language=SQL\nn++\nval later = "SELECT later"'],
    ["the next property after a nullable type", '// language=SQL\nval a: String?\nval later = "SELECT later"'],
    ["the next argument", 'run(/* language=SQL */ id, "SELECT later")'],
    ["after the call", 'run(/* language=SQL */ id)\nval later = "SELECT later"'],
    ["a function body", '// language=SQL\nfun q(): String { return "SELECT later" }'],
    ["a function's default argument", '// language=SQL\nprivate suspend fun q(a: String = "SELECT later") = a'],
    ["a lambda", '// language=SQL\nval q by lazy { "SELECT later" }'],
    ["a condition in a lambda", 'run({\n  // language=SQL\n  if (a == "SELECT later") b()\n})'],
    ["the statement after a call in a lambda", 'run({\n  // language=SQL\n  a()\n  b("SELECT later")\n})'],
    ["a condition", '// language=SQL\nif (a == "SELECT later") b()'],
    ["a plain comment's string", '// the language is SQL\nval q = "SELECT later"'],
    ["a string that looks like a comment", 'val a = "// language=SQL"\nval q = "SELECT later"'],
    ["a comment in a comment", '/* see // language=SQL */ val q = "SELECT later"'],
    ["KDoc", '/** language=SQL */\nval q = "SELECT later"'],
    ["an empty string", '// language=SQL\nval q = ""\nval later = "SELECT later"'],
    ["the end of the file", "// language=SQL"],
  ])("leaves %s alone", (_, doc) => {
    expect(fragments(doc)).toEqual([]);
  });

  it.each([
    ["escapes", String.raw`"a\"b\n\u0041\$c"`, "a|b|c"],
    ["substitutions", '"id = $id AND n = ${names["}"] ?: \'"\'}!"', "id = | AND n = |!"],
    ["a quoted name", '"a $`my name` b"', "a | b"],
    ["dollars that substitute nothing", '"$1 $ $$"', "$1 $ $$"],
    ["a raw string", '"""\n  a \\n "b" ${c} $\n"""', '\n  a \\n "b" | $\n'],
    ["quotes at the end of a raw string", '""""a""""', '"a"'],
    ["multi-dollar strings", '$$"""{"$ref": "$$ref", "n": $${n}, "$$$x"}"""', '{"$ref": "|", "n": |, "$|"}'],
    ["an unclosed string", '"SELECT 1\nval b = "x"', "SELECT 1"],
    ["an unclosed raw string", '"""SELECT 1', "SELECT 1"],
  ])("takes the text without quotes, escapes and substitutions: %s", (_, literal, expected) => {
    expect(fragments(`// language=X\nval q = ${literal}`)).toEqual([`X:${expected}`]);
  });

  it.each([
    ['"a " +\n  "b" + /* c */ "d"', "a |b|d"],
    ['"a" + name(1, "x").y!! + "b"', "a|b"],
    ['prefix + "a" + "b"', "a|b"],
    ['"a"\n+"b"', "a"],
    ['("a"\n  + "b")', "a|b"],
    ['"a".plus("b")', "a"],
    ['"a" + names.joinToString { it.name } + "b"', "a|b"],
    ['"a" + name<List<T>>() + "b"', "a|b"],
    ['"a" + \',\' + `my name` + "b"', "a|b"],
  ])("joins literals with +: %s", (value, expected) => {
    expect(fragments(`// language=X\nval q = ${value}`)).toEqual([`X:${expected}`]);
  });

  it("joins literals with + at the start of a line in an argument", () => {
    const doc = (value: string) => `f("(", ')') // [\nrun(\n  // language=X\n  ${value},\n  "c",\n)`;
    expect(fragments(doc('"a"\n    + "b"'))).toEqual(["X:a|b"]);
    expect(fragments(doc('prefix\n    + "a"'))).toEqual(["X:a"]);
  });
});

describe("highlighting", () => {
  const doc = '// language=SQL\nval q = "SELECT id FROM t WHERE n = $n"\nval plain = "SELECT 2"';

  it("colours the text as the language, over the backend's highlight of the string", () => {
    const view = open(doc);
    const from = doc.indexOf('"SELECT id');
    const to = doc.indexOf("\nval plain");
    view.dispatch({ effects: setSyntaxHighlights.of({ kinds: ["string"], data: [from, to, 0] }) });
    expect(coloured(view, t.keyword)).toEqual(["SELECT", "FROM", "WHERE"]);
    // The innermost element's colour shows: the string's is around the fragment's.
    const string = view.contentDOM.querySelector(`.${CSS.escape(cls(t.string))} .cm-injected-language`);
    expect(string).not.toBeNull();
  });

  it("maps a token of joined literals to both", () => {
    const view = open('// language=SQL\nval q = "SEL" + "ECT 1"');
    expect(coloured(view, t.keyword)).toEqual(["SEL", "ECT"]);
    expect(coloured(view, t.number)).toEqual(["1"]);
  });

  it("follows the comment and the text as they change", () => {
    const view = open(doc);
    const id = doc.indexOf("SQL");
    view.dispatch({ changes: { from: id, to: id + 3, insert: "Nothing" } });
    expect(view.contentDOM.querySelector(".cm-injected-language")).toBeNull();
    view.dispatch({ changes: { from: id, to: id + 7, insert: "SQL" } });
    expect(coloured(view, t.keyword)).toEqual(["SELECT", "FROM", "WHERE"]);
    const where = view.state.doc.toString().indexOf("WHERE");
    view.dispatch({ changes: { from: where, to: where + 5, insert: "ORDER BY" } });
    expect(coloured(view, t.keyword)).toEqual(["SELECT", "FROM", "ORDER", "BY"]);
    view.dispatch({ changes: { from: 0, to: 2, insert: "" } });
    expect(view.contentDOM.querySelector(".cm-injected-language")).toBeNull();
  });

  it("colours the text once a file without such a comment gets one", () => {
    const view = open('// lang\nval q = "SELECT 1"');
    expect(view.contentDOM.querySelector(".cm-injected-language")).toBeNull();
    view.dispatch({ changes: { from: 7, insert: "uage=SQL" } });
    expect(coloured(view, t.keyword)).toEqual(["SELECT"]);
  });

  it("colours the text once a mode that wasn't loaded is", async () => {
    const view = open('// language=TOML\nval q = """\n[a]\nb = 12\n"""');
    expect(coloured(view, t.number)).toEqual([]);
    await vi.waitFor(() => expect(coloured(view, t.number)).toEqual(["12"]));
  });
});

it("completes the language id in the comment only", async () => {
  const complete = (doc: string) => {
    const state = stateOf(doc);
    const [source] = state.languageDataAt<CompletionSource>("openideaCompletion", doc.length);
    return source!(new CompletionContext(state, doc.length, true)) as CompletionResult | null;
  };
  expect(complete("// language=S")?.options.map((o) => o.label)).toContain("SQL");
  expect(complete("/* language=")?.from).toBe(12);
  expect(complete("val language=")).toBeNull();
  expect(complete('"// language=')).toBeNull();
});
