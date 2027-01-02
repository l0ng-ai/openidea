import { afterEach, describe, expect, it } from "vitest";
import { getIndentation, indentUnit } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { useProject } from "@/platform/project";
import { completedSyntaxState } from "@/test/syntax";
import { findLanguageDescription, loadSupport } from "./languages";
import { newlineAndIndent } from "./newline";

const shell = (await loadSupport(findLanguageDescription("Shell", "a.sh")!))!;

/** `source` with its caret at `|`. */
function open(source: string, unit = "  "): EditorState {
  const at = source.indexOf("¦");
  return completedSyntaxState(
    EditorState.create({
      doc: source.replace("¦", ""),
      selection: { anchor: at },
      extensions: [shell, indentUnit.of(unit), EditorState.tabSize.of(4)],
    }),
  );
}

function show(state: EditorState): string {
  const { head } = state.selection.main;
  return `${state.sliceDoc(0, head)}¦${state.sliceDoc(head)}`;
}

function enter(source: string, unit?: string): string {
  let state = open(source, unit);
  newlineAndIndent({ state, dispatch: (tr) => (state = tr.state) });
  return show(state);
}

function type(source: string, text: string): string {
  let state = open(source);
  for (const char of text) {
    const { head } = state.selection.main;
    state = completedSyntaxState(
      state.update({ changes: { from: head, insert: char }, selection: { anchor: head + 1 }, userEvent: "input.type" })
        .state,
    );
  }
  return show(state);
}

describe("Enter in a shell script", () => {
  it.each([
    ["then", "if a; then¦", "if a; then\n  ¦"],
    ["then on its own line", "  if a\n  then¦", "  if a\n  then\n    ¦"],
    ["then before a comment", "if a; then # why¦", "if a; then # why\n  ¦"],
    ["then after an elif", "if a; then\n  b\nelif c; then¦", "if a; then\n  b\nelif c; then\n  ¦"],
    ["else", "if a; then\n  b\nelse¦\nfi", "if a; then\n  b\nelse\n  ¦\nfi"],
    ["do of a for", "for x in a b; do¦", "for x in a b; do\n  ¦"],
    ["do of a while in a pipe", "cat f | while read -r l; do¦", "cat f | while read -r l; do\n  ¦"],
    ["a function", "foo() {¦", "foo() {\n  ¦"],
    ["a function without a space", "foo(){¦", "foo(){\n  ¦"],
    ["a function with the keyword", "function foo {¦", "function foo {\n  ¦"],
    ["a group after ||", "a || {¦", "a || {\n  ¦"],
    ["a subshell or an array", "files=(¦", "files=(\n  ¦"],
    ["a condition over two lines", "  if a &&\n      b; then¦", "  if a &&\n      b; then\n    ¦"],
    ["a loop condition over two lines", "while a ||\n    b; do¦", "while a ||\n    b; do\n  ¦"],
    ["then after a subshell", "if (a) then¦", "if (a) then\n  ¦"],
    ["do after an arithmetic for", "for ((i = 0; i < 3; i++)) do¦", "for ((i = 0; i < 3; i++)) do\n  ¦"],
    ["then after [[ ]]", "if [[ $a ]] then¦", "if [[ $a ]] then\n  ¦"],
    ["do of a for without a list", "for arg do¦", "for arg do\n  ¦"],
    ["a coprocess", "coproc {¦", "coproc {\n  ¦"],
    ["a Bats test", '@test "adds" {¦', '@test "adds" {\n  ¦'],
    [
      "a loop after a pattern",
      "while z; do\n    case $a in a) while b; do¦",
      "while z; do\n    case $a in a) while b; do\n      ¦",
    ],
    [
      "an if after a comment with a backslash",
      "if z; then\n  # foo \\\n  if a; then¦",
      "if z; then\n  # foo \\\n  if a; then\n    ¦",
    ],
    ["a string from the line above", 'if [ "$a" = "x\n    y" ]; then¦', 'if [ "$a" = "x\n    y" ]; then\n  ¦'],
  ])("indents the line after %s", (_, before, after) => expect(enter(before)).toBe(after));

  it("puts the caret between a pair of braces", () => expect(enter("foo() {¦}")).toBe("foo() {\n  ¦\n}"));

  it("uses tabs when the file does", () => expect(enter("\tif a; then¦", "\t")).toBe("\tif a; then\n\t\t¦"));

  it.each([
    ["an argument", "  echo then¦", "  echo then\n  ¦"],
    ["an argument after a command substitution", "  echo $(x) do¦", "  echo $(x) do\n  ¦"],
    ["a comment", "  # if a; then¦", "  # if a; then\n  ¦"],
    ["a string", "  echo 'if a; then¦", "  echo 'if a; then\n  ¦"],
    ["a here-document", "cat <<EOF\n  if a; then¦\nEOF", "cat <<EOF\n  if a; then\n  ¦\nEOF"],
    ["a part of a word", "  ./redo¦", "  ./redo\n  ¦"],
    ["a closed block", "  if a; then b; fi¦", "  if a; then b; fi\n  ¦"],
    ["a case, whose patterns stay beside it", "  case $a in¦", "  case $a in\n  ¦"],
  ])("keeps the indent after %s", (_, before, after) => expect(enter(before)).toBe(after));

  it.each([
    ["a pattern", "case $a in\n  a)¦", "case $a in\n  a)\n    ¦"],
    ["several patterns", "case $a in\n(a | *.b)¦", "case $a in\n(a | *.b)\n  ¦"],
    ["patterns over two lines", "case $a in\na |\nb)¦", "case $a in\na |\nb)\n  ¦"],
    ["a quoted pattern", 'case $a in\n"a (b")¦', 'case $a in\n"a (b")\n  ¦'],
    ["a second pattern", "case $a in\na)\n  x\n  ;;\n# b\n\nb)¦", "case $a in\na)\n  x\n  ;;\n# b\n\nb)\n  ¦"],
    ["a pattern and a command", "case $a in\na) x¦", "case $a in\na) x\n  ¦"],
    ["the end of a branch", "case $a in\n  a)\n    x\n    ;;¦", "case $a in\n  a)\n    x\n    ;;\n  ¦"],
    ["a command that ends a branch", "case $a in\na)\n  x ;;¦", "case $a in\na)\n  x ;;\n¦"],
    ["a branch on one line", "case $a in\n  a) x ;;¦", "case $a in\n  a) x ;;\n  ¦"],
    [
      "a branch with another case in it",
      "case $a in\na)\n  case $b in\n  b)\n    x\n    ;;\n  esac\n  ;;¦",
      "case $a in\na)\n  case $b in\n  b)\n    x\n    ;;\n  esac\n  ;;\n¦",
    ],
  ])("indents the line after %s", (_, before, after) => expect(enter(before)).toBe(after));

  it.each([
    ["the esac of a case in $( )", "x=$(case $a in\na) b ;;\nesac)¦", "x=$(case $a in\na) b ;;\nesac)\n¦"],
    [
      "the end of a pipeline in a branch",
      "case $a in\n  a) y=$(foo |\n    bar)¦",
      "case $a in\n  a) y=$(foo |\n    bar)\n    ¦",
    ],
    ["an argument on a line of its own", "echo a \\\n  then¦", "echo a \\\n  then\n  ¦"],
  ])("does not indent after %s", (_, before, after) => expect(enter(before)).toBe(after));

  it("does not take the end of an array for a pattern", () =>
    expect(enter("a=(\n  b\n  c)¦")).toBe("a=(\n  b\n  c)\n  ¦"));

  it("moves fi to its if", () => {
    expect(enter("  if a; then\n    b\n    fi¦")).toBe("  if a; then\n    b\n  fi\n  ¦");
    expect(enter("if a; then\n  if b; then\n    c\n  fi\n  fi¦")).toBe("if a; then\n  if b; then\n    c\n  fi\nfi\n¦");
    expect(enter("cat <<EOF\nif a; then\n  fi¦\nEOF")).toBe("cat <<EOF\nif a; then\n  fi\n  ¦\nEOF");
  });

  it.each([
    ["else", "if a; then\n  b\n  else¦", "if a; then\n  b\nelse\n  ¦"],
    ["done", "while a; do\n  b\n  done¦", "while a; do\n  b\ndone\n¦"],
    ["esac", "case $a in\n  a) b ;;\n  esac¦", "case $a in\n  a) b ;;\nesac\n¦"],
    [
      "done past a branch named like it",
      "for z in y; do\n  while a; do\n    case $s in\n    done) x ;;\n    esac\n    done¦",
      "for z in y; do\n  while a; do\n    case $s in\n    done) x ;;\n    esac\n  done\n  ¦",
    ],
    [
      "else past blocks closed on one line",
      "if a; then\n  if b; then { c; } fi\n  else¦",
      "if a; then\n  if b; then { c; } fi\nelse\n  ¦",
    ],
    [
      "done past a pattern in the middle of a line",
      "while z; do\n  case $a in\n    x) b ;; done) c ;;\n  esac\n  done¦",
      "while z; do\n  case $a in\n    x) b ;; done) c ;;\n  esac\ndone\n¦",
    ],
    [
      "fi past a case on one line",
      "if z; then\n  case $a in x) b ;; if) c ;; esac\n  fi¦",
      "if z; then\n  case $a in x) b ;; if) c ;; esac\nfi\n¦",
    ],
    [
      "done past one with a here-document",
      "for a in b; do\n  while c; do\n    d\n  done<<EOF\nx\nEOF\n  done¦",
      "for a in b; do\n  while c; do\n    d\n  done<<EOF\nx\nEOF\ndone\n¦",
    ],
    [
      "done past a loop in backticks",
      "for d in a; do\n  x=`cd $d; for f in *; do echo $f; done`\n  done¦",
      "for d in a; do\n  x=`cd $d; for f in *; do echo $f; done`\ndone\n¦",
    ],
    ["fi to an if after a brace", "foo(){ if a; then\n    b\n    fi¦", "foo(){ if a; then\n    b\nfi\n¦"],
    [
      "fi in a chain of continued lines",
      "if z; then\n  if a; then \\\n    if b; then \\\n      c; \\\n    fi; \\\n    fi¦",
      "if z; then\n  if a; then \\\n    if b; then \\\n      c; \\\n    fi; \\\n  fi\n  ¦",
    ],
  ])("moves %s to the start of its block", (_, before, after) => expect(enter(before)).toBe(after));

  it("moves the end of the block down to its start", () =>
    expect(enter("if a; then\n  b¦ fi")).toBe("if a; then\n  b\n¦fi"));
});

describe("with Smart indent off", () => {
  afterEach(() => useProject.setState({ settings: null }));

  it("leaves fi where it is", () => {
    useProject.setState({ settings: { editor: { smartKeys: { smartIndent: false } } } as never });
    const state = open("if a; then\n  fi¦");
    const at = state.selection.main.head;
    const tr = state.update({ changes: { from: at, insert: "\n  " }, userEvent: "input" });
    expect(tr.newDoc.toString()).toBe("if a; then\n  fi\n  ");
  });
});

describe("typing the end of a shell block", () => {
  it.each([
    ["}", "foo() {\n  b\n  ¦", "}", "foo() {\n  b\n}¦"],
    ["elif and a space", "if a; then\n  b\n  ¦", "elif ", "if a; then\n  b\nelif ¦"],
    ["fi and a separator", "if a; then\n  b\n  ¦", "fi;", "if a; then\n  b\nfi;¦"],
    [
      "done of the outer loop",
      "while a; do\n  for x in b; do c; done\n  ¦",
      "done | sort",
      "while a; do\n  for x in b; do c; done\ndone | sort¦",
    ],
  ])("moves %s to its start", (_, before, text, after) => expect(type(before, text)).toBe(after));

  it.each([
    ["find", "if a; then\n  ¦", "find . "],
    ["a variable named done", "while a; do\n  ¦", "done=1"],
    ["a pattern", "while a; do\n  case $s in\n    ¦", "done | else) "],
    ["an end without a start", "  ¦", "done;"],
    ["a line of a here-document", "for a in b; do\n  cat <<EOF\n    ¦\nEOF", "done;"],
    ["a line of a string", "for a in b; do\n  x='\n    ¦'", "done;"],
    ["an expansion", "foo() {\n  ¦", "${a}"],
    ["the end of an expansion over two lines", "foo() {\n  x=${a:-\n    ¦", "}"],
    ["an argument", "for x in a; do\n  echo $x \\\n    ¦", "done "],
  ])("does not move %s", (_, before, text) => expect(type(before, text)).toBe(before.replace("¦", `${text}¦`)));
});

it.each(["input.save", "input.paste", "input.duplicate"])("leaves fi where it is on %s", (userEvent) => {
  const state = open("if a; then\n  fi¦");
  const tr = state.update({ changes: { from: state.doc.length, insert: "\n" }, userEvent });
  expect(tr.newDoc.toString()).toBe("if a; then\n  fi\n");
});

it("moves nothing in pasted or reformatted code", () => {
  const state = open("case $a in\n*)  if b; then\n      c\n    fi¦\n    ;;\nesac");
  expect([1, 2, 3, 4, 5, 6].map((n) => getIndentation(state, state.doc.line(n).from))).toEqual(Array(6).fill(null));
});
