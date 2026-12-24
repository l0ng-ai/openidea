import { afterEach, describe, expect, it } from "vitest";
import { EditorSelection } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { ensureSyntaxTree } from "@codemirror/language";
import { javascript } from "@codemirror/lang-javascript";
import type { EditorSettings } from "@/platform/ipc";
import { commentBlock, commentLine } from "./comments";
import { baseExtensions, type SetupOptions } from "./setup";

const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((v) => v.destroy()));

/** A TSX editor on `text`, with `|` as a caret or `«…»` as the selection. */
function editor(text: string) {
  const caret = text.indexOf("|");
  const from = caret >= 0 ? caret : text.indexOf("«");
  const to = caret >= 0 ? caret : text.indexOf("»") - 1;
  const v = new EditorView({
    doc: text.replace(/[|«»]/g, ""),
    selection: EditorSelection.range(from, to),
    extensions: baseExtensions({
      ctx: { doc: 1, path: "a.tsx", language: "typescriptreact", uiMode: null, readOnly: false },
      settings: {} as unknown as EditorSettings,
      info: {
        id: "typescriptreact",
        lineComment: "//",
        blockComment: ["/*", "*/"],
      } as unknown as SetupOptions["info"],
      language: javascript({ jsx: true, typescript: true }),
      docLength: text.length,
      contributions: [],
    }),
    parent: document.body,
  });
  views.push(v);
  ensureSyntaxTree(v.state, v.state.doc.length, 5000);
  return v;
}

/** `text` after `command`; the command run again must take the comment back out. */
function toggled(text: string, command: typeof commentLine) {
  const v = editor(text);
  const original = v.state.doc.toString();
  const { anchor, head } = v.state.selection.main;
  expect(command(v)).toBe(true);
  const commented = v.state.doc.toString();
  if (command === commentLine) v.dispatch({ selection: { anchor, head: Math.max(head, anchor) } });
  command(v);
  expect(v.state.doc.toString()).toBe(original);
  return commented;
}

describe("comments inside a JSX tag", () => {
  it.each([
    ["an attribute", "const a = (\n  <Foo\n    |a={1}\n    b\n  />\n);", "//    a={1}"],
    ["a spread attribute", "const a = (\n  <Foo\n    |{...rest}\n    b\n  >\n    x\n  </Foo>\n);", "//    {...rest}"],
    ["a string with */ in it", 'const a = (\n  <Foo\n    |glob="src/**/*.ts"\n  />\n);', '//    glob="src/**/*.ts"'],
    ["a value on its own line", "const a = (\n  <Foo\n    a={\n      |value\n    }\n  />\n);", "//      value"],
    ["a nested tag", "const a = <p>\n  <Foo\n    |a={1}\n  />\n</p>;", "//    a={1}"],
  ])("comments %s with ⌘/", (_, text, line) => {
    expect(toggled(text, commentLine).split("\n")).toContain(line);
  });

  it("comments every selected attribute line", () => {
    expect(toggled("const a = (\n  <Foo\n«    a={1}\n    b={/* x */ 2}\n»    c\n  />\n);", commentLine)).toBe(
      "const a = (\n  <Foo\n//    a={1}\n//    b={/* x */ 2}\n    c\n  />\n);",
    );
  });

  it("takes a /* … */ around an attribute, not braces, with ⌘⇧/", () => {
    expect(toggled("const a = <Foo «a={1}» b />;", commentBlock)).toBe("const a = <Foo /* a={1} */ b />;");
  });

  it("comments a line of an expression child", () => {
    expect(toggled("const a = <p>\n  {\n    |value\n  }\n</p>;", commentLine)).toBe(
      "const a = <p>\n  {\n//    value\n  }\n</p>;",
    );
  });

  it.each([0, 1])("comments an attribute and a child, each its own way, with a caret on both (main: %i)", (main) => {
    const v = editor("const a = <p>\n  <Foo\n    |a={1}\n  />\n  <b/>\n</p>;");
    const original = v.state.doc.toString();
    const carets = [original.indexOf("a={1}"), original.indexOf("<b/>")].map((pos) => EditorSelection.cursor(pos));
    v.dispatch({ selection: EditorSelection.create(carets, main) });
    commentLine(v);
    expect(v.state.doc.toString()).toBe("const a = <p>\n  <Foo\n    /* a={1} */\n  />\n  {/* <b/> */}\n</p>;");
    commentLine(v);
    expect(v.state.doc.toString()).toBe(original);
  });

  it.each([
    ["an element", "const a = <p>\n  |<Foo a={1} />\n</p>;", "  {/* <Foo a={1} /> */}"],
    ["text", "const a = <p>\n  |some text\n</p>;", "  {/* some text */}"],
    ["an expression", "const a = <p>\n  |{value}\n</p>;", "  {/* {value} */}"],
    ["a child of a fragment", "const a = <>\n  |<b/>\n</>;", "  {/* <b/> */}"],
  ])("keeps {/* … */} for a child: %s", (_, text, line) => {
    expect(toggled(text, commentLine).split("\n")).toContain(line);
  });
});
