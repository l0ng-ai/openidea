import "./index";
import { describe, expect, it } from "vitest";
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { completedSyntaxTree } from "@/test/syntax";
import { findLanguageDescription, loadSupport } from "../../../core/cm/languages";
import { languageSemantics } from "../index";
import { phpReplaceQuotesIntentions, replaceQuotesChanges } from "./replaceQuotes";

const support = await loadSupport(findLanguageDescription("PHP", "demo.php")!);
const PREFIX = "<?php $x = ";

function stateOf(literal: string) {
  const state = EditorState.create({ doc: `${PREFIX}${literal};\n`, extensions: [support!] });
  completedSyntaxTree(state);
  return state;
}

/** `literal` with its quotes replaced (caret on its first character), or null when not offered. */
function replaced(literal: string, caret = PREFIX.length): string | null {
  const state = stateOf(literal);
  const changes = replaceQuotesChanges(state, caret);
  if (!changes) return null;
  const doc = state.update({ changes }).state.doc.toString();
  return doc.slice(PREFIX.length, doc.length - 2);
}

describe("PHP Replace quotes", () => {
  it("turns a single-quoted string into a double-quoted one with the same value", () => {
    expect(replaced(`'plain'`)).toBe(`"plain"`);
    expect(replaced(`'it\\'s'`)).toBe(`"it's"`);
    expect(replaced(`'say "hi" to $name {$x}'`)).toBe(`"say \\"hi\\" to \\$name {\\$x}"`);
    expect(replaced(`''`)).toBe(`""`);
    expect(replaced(`b'bytes'`)).toBe(`b"bytes"`);
  });

  it("doubles only the backslashes a double-quoted string would read as an escape", () => {
    expect(replaced(`'C:\\Users\\new'`)).toBe(`"C:\\Users\\\\new"`);
    expect(replaced(`'\\d+\\.\\w'`)).toBe(`"\\d+\\.\\w"`);
    expect(replaced(`'a\\\\b'`)).toBe(`"a\\b"`);
    expect(replaced(`'dir\\\\'`)).toBe(`"dir\\\\"`);
    expect(replaced(`'\\x41 \\xZ \\u{41} \\u0041 \\0 \\e'`)).toBe(`"\\\\x41 \\xZ \\\\u{41} \\u0041 \\\\0 \\\\e"`);
    expect(replaced(`'\\"'`)).toBe(`"\\\\\\""`);
    expect(replaced(`'\\$'`)).toBe(`"\\\\\\$"`);
  });

  it("turns a double-quoted string without interpolation into a single-quoted one", () => {
    expect(replaced(`"plain"`)).toBe(`'plain'`);
    expect(replaced(`"it's"`)).toBe(`'it\\'s'`);
    expect(replaced(`"say \\"hi\\" for \\$5"`)).toBe(`'say "hi" for $5'`);
    expect(replaced(`"costs $ 5, $1, {not} $"`)).toBe(`'costs $ 5, $1, {not} $'`);
    expect(replaced(`"C:\\\\Users\\\\"`)).toBe(`'C:\\Users\\\\'`);
    expect(replaced(`"\\d+ \\q \\xZ \\u0041"`)).toBe(`'\\d+ \\q \\xZ \\u0041'`);
    expect(replaced(`"\\\\'"`)).toBe(`'\\\\\\''`);
  });

  it("round-trips back to the original literal", () => {
    for (const literal of [`'it\\'s'`, `'C:\\Users\\new'`, `'say "hi" $x'`, `'dir\\\\'`]) {
      expect(replaced(replaced(literal)!)).toBe(literal);
    }
  });

  it("is not offered where a single-quoted string can't keep the value", () => {
    for (const literal of [
      `"hi $name"`,
      `"hi {$user->name}"`,
      `"hi \${name}"`,
      `"привет $имя"`,
      `"line\\n"`,
      `"\\t\\r\\v\\e\\f"`,
      `"\\101"`,
      `"\\x41"`,
      `"\\u{41}"`,
    ]) {
      expect(replaced(literal), literal).toBeNull();
    }
  });

  it("is offered only on a quoted string literal", () => {
    expect(replaced(`<<<EOT\nhi\nEOT`)).toBeNull();
    expect(replaced(`<<<'EOT'\nhi\nEOT`)).toBeNull();
    expect(replaced(`strlen('a')`)).toBeNull();
    expect(replaced(`'abc'`, 0)).toBeNull();
    expect(replaced(`'abc'`, PREFIX.length + 5)).toBe(`"abc"`);
    expect(replaced(`'abc'`, PREFIX.length + 2)).toBe(`"abc"`);
  });

  it("picks the string next to the caret inside an interpolation", () => {
    const literal = `"{$a['k']}"`;
    expect(replaced(literal, PREFIX.length + literal.indexOf("]"))).toBe(`"{$a["k"]}"`);
  });

  it("leaves strings of embedded HTML and JavaScript alone", () => {
    const doc = `<script>var a = 'x\\ny';</script>\n<?php $b = 'x\\ny';\n`;
    const state = EditorState.create({ doc, extensions: [support!] });
    completedSyntaxTree(state);
    expect(replaceQuotesChanges(state, doc.indexOf("'x"))).toBeNull();
    const changes = replaceQuotesChanges(state, doc.lastIndexOf("'x"));
    expect(state.update({ changes: changes! }).state.doc.toString()).toBe(
      `<script>var a = 'x\\ny';</script>\n<?php $b = "x\\\\ny";\n`,
    );
  });

  it("is a PHP intention that keeps the caret on the same character", () => {
    expect(languageSemantics("php")?.intentions).toBe(phpReplaceQuotesIntentions);
    const state = stateOf(`'say "hi"'`);
    const caret = PREFIX.length + `'say "h`.length;
    const view = new EditorView({ state: state.update({ selection: { anchor: caret } }).state });
    const [intention] = phpReplaceQuotesIntentions(view);
    expect(intention?.label).toBe("Replace quotes");
    // Typing before the string between listing the intention and running it.
    view.dispatch({ changes: { from: 0, insert: "<?php /* note */ ?>" } });
    const shift = "<?php /* note */ ?>".length;
    void intention!.run();
    expect(view.state.sliceDoc(shift + PREFIX.length, view.state.doc.length - 2)).toBe(`"say \\"hi\\""`);
    expect(view.state.sliceDoc(view.state.selection.main.head, view.state.selection.main.head + 1)).toBe("i");
    view.dispatch({ selection: EditorSelection.range(shift + PREFIX.length, shift + PREFIX.length + 3) });
    expect(phpReplaceQuotesIntentions(view)).toEqual([]);
    view.destroy();
  });
});
