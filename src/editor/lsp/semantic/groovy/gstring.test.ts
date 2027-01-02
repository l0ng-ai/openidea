import "./index";
import { describe, expect, it } from "vitest";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { completedSyntaxState } from "@/test/syntax";
import { findLanguageDescription, loadSupport } from "../../../core/cm/languages";
import { languageSemantics } from "../index";
import { convertStringChange, groovyStringIntentions } from "./gstring";

const support = await loadSupport(findLanguageDescription("Groovy", "build.gradle")!);

/** `doc` with the caret at `|`, or at `¦` in a document that uses `|`. */
function stateOf(doc: string, caret = doc.indexOf(doc.includes("¦") ? "¦" : "|"), extra: Extension = []) {
  const text = doc.slice(0, caret) + doc.slice(caret + 1);
  return completedSyntaxState(
    EditorState.create({ doc: text, selection: { anchor: caret }, extensions: [support!, extra] }),
  );
}

/** `doc` after the conversion at `|`, or null when none is offered. */
function converted(doc: string): string | null {
  const state = stateOf(doc);
  const found = convertStringChange(state, state.selection.main.head);
  return found && state.update({ changes: found.change }).state.doc.toString();
}

describe("Groovy Convert to GString", () => {
  it.each([
    ["a plain string", "id |'java'", 'id "java"'],
    ["the caret inside", "implementation 'org.a:b:|1.0'", 'implementation "org.a:b:1.0"'],
    ["the caret after it", "x = 'a'|", 'x = "a"'],
    ["an empty string", "x = |''", 'x = ""'],
    ["dollars", "x = |'^a$ ${b} $c'", 'x = "^a\\$ \\${b} \\$c"'],
    ["escaped dollars", "x = |'\\$c'", 'x = "\\$c"'],
    ["both kinds of quotes", `x = |'it\\'s "b"'`, `x = "it's \\"b\\""`],
    ["other escapes", "x = |'a\\n\\\\\\u0041\\t'", 'x = "a\\n\\\\\\u0041\\t"'],
    ["a method name", "def |'adds $1'() {}", 'def "adds \\$1"() {}'],
    ["a triple-quoted string", `sh |'''\n  echo "$HOME"\n'''`, `sh """\n  echo "\\$HOME"\n"""`],
    ["quotes that would end it", `x = |'''"a""b"'''`, `x = """\\"a\\""b\\""""`],
    ["a string after a regular expression", "x = s =~ /(a|b)$/\ny = ¦'c'", 'x = s =~ /(a|b)$/\ny = "c"'],
    ["a string after a division", "x = f(a / b, |'c')", 'x = f(a / b, "c")'],
    ["a string in a GString", `x = "\${m[|'a']}"`, `x = "\${m["a"]}"`],
    ["a string after others", `x = "\${f('}')}" + /'/ + |'b'`, `x = "\${f('}')}" + /'/ + "b"`],
    ["a string after comments", "// don't\n/* it's */\nx = |'a'", "// don't\n/* it's */\nx = \"a\""],
  ])("converts %s", (_name, doc, expected) => {
    expect(converted(doc)).toBe(expected);
  });
});

describe("Groovy Convert to String", () => {
  it.each([
    ["a plain string", 'id |"java"', "id 'java'"],
    ["quotes and dollars", `x = |"it's \\"b\\" \\$5"`, `x = 'it\\'s "b" $5'`],
    ["a triple-quoted string", 'x = |"""\n\'a\' \\$b\n"""', "x = '''\n'a' $b\n'''"],
  ])("converts %s", (_name, doc, expected) => {
    expect(converted(doc)).toBe(expected);
  });

  it.each([
    ["a name", 'x = |"a:$v"', "x = 'a:' + v"],
    ["a property path", 'x = |"$a.b.c."', "x = '' + a.b.c + '.'"],
    ["only a name", 'x = |"$v"', "x = '' + v"],
    ["a call", 'x = |"a${f.g(1)}b"', "x = 'a' + f.g(1) + 'b'"],
    ["an expression", 'x = |"a${b + 1}"', "x = 'a' + (b + 1)"],
    ["braces and quotes in an expression", `x = |"a\${m.find { it == '}' }}"`, "x = 'a' + (m.find { it == '}' })"],
    ["a quote in the text", `x = |"it's $v"`, "x = 'it\\'s ' + v"],
    ["several lines", 'x = |"""a\n$v b"""', "x = '''a\n''' + v + ' b'"],
    ["an argument without parentheses", 'implementation |"a:$v"\n', "implementation 'a:' + v\n"],
    ["an argument in parentheses", 'f(|"$v", 1)', "f('' + v, 1)"],
    ["a returned string", 'return |"a$v"', "return 'a' + v"],
    ["a string before a call", 'x = |"a$v".trim()', "x = ('a' + v).trim()"],
    ["a string before a call on the next line", 'x = |"a$v"\n  .trim()', "x = ('a' + v)\n  .trim()"],
    ["an operand", 'x = y ?: |"a$v"', "x = y ?: 'a' + v"],
    ["an operand of another operator", 'x << |"a$v"', "x << ('a' + v)"],
    ["a compared string", 'if (x == |"a$v") {}', "if (x == ('a' + v)) {}"],
    ["a map key", 'm = [|"a$v": 1]', "m = [('a' + v): 1]"],
    ["a string with a comment after it", 'x = |"a$v" // note\ny = 1', "x = 'a' + v // note\ny = 1"],
    ["a string whose call follows a comment", 'x = |"a$v" // note\n  .trim()', "x = ('a' + v) // note\n  .trim()"],
    ["a string after an operator and a comment", 'x == // note\n  |"a$v"', "x == // note\n  ('a' + v)"],
    ["a string on a line of its own", 'def f() {\n  // note\n  |"a$v"\n}', "def f() {\n  // note\n  'a' + v\n}"],
    ["a cast and a membership test", 'x = |"${a as B} ${b in c}"', "x = '' + (a as B) + ' ' + (b in c)"],
    ["an argument on a continued line", 'println \\\n  |"a$v"', "println \\\n  'a' + v"],
    ["a new object", 'x = |"a${new B(1)}"', "x = 'a' + (new B(1))"],
    ["an interpolated string in another", 'x = "a${f("|b$c")}"', "x = \"a${f('b' + c)}\""],
  ])("concatenates %s", (_name, doc, expected) => {
    expect(converted(doc)).toBe(expected);
  });

  it.each([
    ["a closure", 'x = |"a${-> v}"'],
    ["a closure with a parameter", 'x = |"a${w -> w << v}"'],
    ["several statements", 'x = |"a${f(); v}"'],
    ["an empty expression", 'x = |"a${}"'],
    ["a regular expression in it", 'x = |"a${b =~ /}/}"'],
    ["a comment in it", 'x = |"a${b /* } */}"'],
    ["a method name", 'def |"adds $a"() {}'],
    ["a method name before an argument", "dependencies {\n  |\"${v}Implementation\" 'a:b'\n}"],
    ["a method name before a closure", '|"$a" { f() }'],
    ["a method name before a list", '|"$a" [1]'],
    ["a call without parentheses in it", "x = |\"a${sh 'pwd'}\""],
    ["a longer call without parentheses in it", "x = |\"a${b.c('d').e 'f'}\""],
    ["a lambda", 'x = |"a${(w) -> w}"'],
    ["the name in a method reference", 'f(String::|"to$a")'],
    ["an argument on a continued line", 'println \\\n  |"a$v".trim()'],
    ["a task name", 'task |"copy$v"'],
    ["a task name in parentheses", 'task(|"copy$v") { }'],
    ["a plugin version in a one-line block", "plugins { id 'a' version |\"$v\" }"],
    ["a plugin version on a line of its own", "plugins {\n  id('a')\n    .version(|\"$v\")\n}"],
    ["a plugin version", "plugins {\n  id 'a' version |\"$v\"\n}"],
    ["a member name", 'x.|"$a"'],
    ["a call on an argument without parentheses", 'println |"a$v".trim()'],
    ["an argument before a closure", 'task |"a$v" { }'],
  ])("is not offered for %s", (_name, doc) => {
    expect(converted(doc)).toBeNull();
  });
});

describe("Groovy string conversions", () => {
  it.each([
    ["code", "x| = 'a'"],
    ["a comment", "// 'a|'"],
    ["a slashy string", "x = /'a|'/"],
    ["a dollar slashy string", "x = $/ 'a|' /$"],
    ["a dollar slashy pattern", "x = ~$/a='|b'/$"],
    ["a slashy string without parentheses", `s.eachMatch /['"|](.+)['"]/, { }`],
    ["a slashy string over several lines", "x = /a\n'|b'/"],
    ["escapes that Groovy 2 reads as a dollar", "x = '|\\u0024c'"],
    ["an unclosed string", "x = 'a|"],
    ["an unclosed triple-quoted string", "x = '''a\nb 'c|'"],
    ["quotes whose end is unclear", `x = """a|""""`],
  ])("are not offered in %s", (_name, doc) => {
    expect(converted(doc)).toBeNull();
  });

  it("are not offered in a read-only document", () => {
    const view = new EditorView({ state: stateOf("x = '|a'", undefined, EditorState.readOnly.of(true)) });
    expect(groovyStringIntentions(view)).toEqual([]);
    view.destroy();
  });

  it("go back to the same text", () => {
    const doc = `x = |'a "b" $c \\n'`;
    expect(converted(converted(doc)!.replace("x = ", "x = |"))).toBe(doc.replace("|", ""));
  });

  it("are listed for Groovy documents and use the text at the time of the choice", () => {
    const view = new EditorView({ state: stateOf("x = '|a'") });
    const [intention, ...rest] = languageSemantics("groovy")!.intentions!(view);
    expect(rest).toEqual([]);
    expect(intention).toMatchObject({ id: "groovy.convertToGString", label: "Convert to GString" });
    view.dispatch({ changes: { from: 5, insert: "$" } });
    void intention!.run();
    expect(view.state.doc.toString()).toBe('x = "\\$a"');
    expect(groovyStringIntentions(view)[0]).toMatchObject({ label: "Convert to String" });
    // Another string: the choice was made for the first one.
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "x = 'b'" }, selection: { anchor: 5 } });
    const stale = groovyStringIntentions(view)[0]!;
    view.dispatch({ changes: { from: 4, to: 7, insert: '"b"' }, selection: { anchor: 5 } });
    void stale.run();
    expect(view.state.doc.toString()).toBe('x = "b"');
    view.dispatch({ selection: { anchor: 4, head: 6 } });
    expect(groovyStringIntentions(view)).toEqual([]);
    view.destroy();
  });
});
