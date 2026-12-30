import { afterEach, describe, expect, it } from "vitest";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { joinLines } from "./editing";
import { findLanguageDescription, loadSupport } from "./languages";
import { documentLanguage } from "./renderedDocs";

const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((v) => v.destroy()));

/** `text` with all its lines joined. */
function join(language: string, text: string, support: Extension = []): string {
  const view = new EditorView({
    state: EditorState.create({
      doc: text,
      selection: { anchor: 0, head: text.length },
      extensions: [documentLanguage.of(language), support],
    }),
  });
  views.push(view);
  joinLines(view);
  return view.state.doc.toString();
}

describe("Join Lines between two words", () => {
  it.each([
    // Shell: `{`, `}`, `[[` and `]]` are words, and so is a path.
    ["shellscript", "f() {\n  echo hi;\n}", "f() { echo hi; }"],
    ["shellscript", "f(){\n  echo hi;\n}", "f(){ echo hi; }"],
    ["shellscript", "{\n  echo hi;\n}", "{ echo hi; }"],
    ["shellscript", "if [[\n  -f a &&\n  -f b\n]]; then", "if [[ -f a && -f b ]]; then"],
    ["shellscript", "files=(\n  a\n  ./b\n  .env\n)", "files=(a ./b .env)"],
    ["shellscript", "true &&{\n  echo hi; }", "true &&{ echo hi; }"],
    ["shellscript", "x=$(\n  pwd\n)", "x=$(pwd)"],
    // A leading dot starts a selector, a word of text or an operator.
    ["css", ".nav\n.item {", ".nav .item {"],
    ["scss", ".a,\n.b {\n  .c {", ".a, .b {.c {"],
    ["markdown", "Copy the\n.env file", "Copy the .env file"],
    ["plaintext", "Copy the\n.env file", "Copy the .env file"],
    ["nix", "[\n  ./a.nix\n  ./b.nix\n]", "[./a.nix ./b.nix]"],
    ["vue", ".nav\n.item {}", ".nav .item {}"],
    ["php", "$a = 1\n  . $b;", "$a = 1 . $b;"],
    // Swift rejects `=.red`.
    ["swift", "let color: Color =\n  .red", "let color: Color = .red"],
    ["swift", "color ??\n  .red", "color ?? .red"],
    ["swift", "paint(.red,\n  .blue)", "paint(.red, .blue)"],
    ["javascript", "[\n  a,\n  ...b\n]", "[a, ...b]"],
  ])("%s: %j becomes %j", (language, text, expected) => {
    expect(join(language, text)).toBe(expected);
  });

  it.each([
    ["java", "list.stream()\n    .map(f)\n    .toList();", "list.stream().map(f).toList();"],
    ["swift", "view!\n  .frame()", "view!.frame()"],
    ["kotlin", "a?\n  .b", "a?.b"],
    ["typescript", "items\n  .length", "items.length"],
    ["javascript", '"a b"\n  .split(" ")', '"a b".split(" ")'],
    ["javascript", "f(\n  a\n  , {\n    b: 1\n  }\n)", "f(a, {b: 1})"],
    ["c", "p = {\n  .x = 1\n};", "p = {.x = 1};"],
    ["javascript", "/a/\n  .test(s)", "/a/.test(s)"],
  ])("%s keeps %j tight", (language, text, expected) => {
    expect(join(language, text)).toBe(expected);
  });

  it.each([
    ["java", "int\n\n  a;", "int a;"],
    ["swift", "let color: Color =\n\n\n  .red", "let color: Color = .red"],
    ["java", "list\n\n  .size()", "list.size()"],
    ["java", "f(\n\n  a\n\n)", "f(a)"],
    ["java", "\n\nint a;\n\nint b;", "int a; int b;"],
    ["shellscript", "{\n\n  echo hi;\n\n}", "{ echo hi; }"],
  ])("%s: %j with blank lines becomes %j", (language, text, expected) => {
    expect(join(language, text)).toBe(expected);
  });

  it("puts one space where a comment line leaves the code", async () => {
    const python = (await loadSupport(findLanguageDescription(null, "a.py")!))!;
    expect(join("python", "x = 1\n# note\n\ny = 2", python)).toBe("x = 1 y = 2 # note");
  });
});
