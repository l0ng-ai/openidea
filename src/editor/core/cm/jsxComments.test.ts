import { afterEach, describe, expect, it } from "vitest";
import { EditorSelection } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { forceParsing } from "@codemirror/language";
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
  forceParsing(v, v.state.doc.length, 5000);
  return v;
}

/** `text` after `command`; the command run again must take the comment back out. */
function toggled(text: string, command: typeof commentLine) {
  const v = editor(text);
  const original = v.state.doc.toString();
  const { anchor, head } = v.state.selection.main;
  expect(command(v)).toBe(true);
  const commented = v.state.doc.toString();
  forceParsing(v, commented.length, 5000);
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

  it.each([
    ["an expression", "const a = <p>«{value}»</p>;", "const a = <p>{/* {value} */}</p>;"],
    ["an expression before an element", "const a = <p>«{x} <b/>»</p>;", "const a = <p>{/* {x} <b/> */}</p>;"],
    ["an expression before text", "const a = <p>«{x} text»</p>;", "const a = <p>{/* {x} text */}</p>;"],
    ["an expression after an element", "const a = <p><b/>«{x}»</p>;", "const a = <p><b/>{/* {x} */}</p>;"],
    ["an element in an expression", "const a = <p>«{c && <b/>}»</p>;", "const a = <p>{/* {c && <b/>} */}</p>;"],
    ["a spread child", "const a = <p>«{...xs}»</p>;", "const a = <p>{/* {...xs} */}</p>;"],
    ["a child of a fragment", "const a = <>«{x}»</>;", "const a = <>{/* {x} */}</>;"],
    [
      "an expression over several lines",
      "const a = <p>\n  «{xs.map((x) => (\n    <b>{x}</b>\n  ))}\n  <i/>»\n</p>;",
      "const a = <p>\n  {/* {xs.map((x) => (\n    <b>{x}</b>\n  ))}\n  <i/> */}\n</p>;",
    ],
  ])("puts {/* … */} around children that start with a brace, with ⌘⇧/: %s", (_, text, expected) => {
    expect(toggled(text, commentBlock)).toBe(expected);
  });

  // The parser reads what follows a child without code as part of that child.
  it.each([
    ["an expression after a comment", "const a = <p>{/* a */}«{y}»</p>;", "const a = <p>{/* a */}{/* {y} */}</p>;"],
    [
      "an expression on the line after a comment",
      "const a = <p>\n  {/* a */}\n  «{y}»\n  <b/>\n</p>;",
      "const a = <p>\n  {/* a */}\n  {/* {y} */}\n  <b/>\n</p>;",
    ],
    ["text after a comment", "const a = <p>{/* a */}«text»</p>;", "const a = <p>{/* a */}{/* text */}</p>;"],
    [
      "an expression in parentheses after a comment",
      "const a = <p>{/* a */}(«{y}» items)</p>;",
      "const a = <p>{/* a */}({/* {y} */} items)</p>;",
    ],
    ["an expression after empty braces", "const a = <p>{}{}«{y}»</p>;", "const a = <p>{}{}{/* {y} */}</p>;"],
  ])("puts {/* … */} around a child and takes it back out, with ⌘⇧/: %s", (_, text, expected) => {
    expect(toggled(text, commentBlock)).toBe(expected);
  });

  it.each([
    ["an object", "{f({«x»})}", "{f({/* x */})}"],
    ["a function body", "{() => {«x»}}", "{() => {/* x */}}"],
    ["a spread attribute", "<Foo a={1} «{...r}» />", "<Foo a={1} /* {...r} */ />"],
  ])("keeps /* … */ in %s after comment children, with ⌘⇧/", (_, code, expected) => {
    const children = (child: string) => `const a = <p>{/* a */}{/* b */}${child}</p>;`;
    expect(toggled(children(code), commentBlock)).toBe(children(expected));
  });

  it("puts {/* … */} around each selected child with ⌘⇧/", () => {
    const v = editor("const a = <p>|{x}{y}<b/></p>;");
    const original = v.state.doc.toString();
    const ranges = ["{x}", "{y}", "<b/>"].map((child) => {
      const from = original.indexOf(child);
      return EditorSelection.range(from, from + child.length);
    });
    v.dispatch({ selection: EditorSelection.create(ranges) });
    commentBlock(v);
    expect(v.state.doc.toString()).toBe("const a = <p>{/* {x} */}{/* {y} */}{/* <b/> */}</p>;");
    forceParsing(v, v.state.doc.length, 5000);
    commentBlock(v);
    expect(v.state.doc.toString()).toBe(original);
  });

  it("starts an empty {/* */} at a caret before an expression child with ⌘⇧/", () => {
    const v = editor("const a = <p>|{x}</p>;");
    commentBlock(v);
    expect(v.state.doc.toString()).toBe("const a = <p>{/*  */}{x}</p>;");
    expect(v.state.selection.main.head).toBe("const a = <p>{/* ".length);
  });

  it.each([
    ["a spread attribute", "const a = <Foo «{...rest}» b />;", "const a = <Foo /* {...rest} */ b />;"],
    ["code in an expression child", "const a = <p>{f(«x»)}</p>;", "const a = <p>{f(/* x */)}</p>;"],
    ["an object", "const a = <p>{f(«{ x }»)}</p>;", "const a = <p>{f(/* { x } */)}</p>;"],
  ])("keeps /* … */ with ⌘⇧/ for %s", (_, text, expected) => {
    expect(toggled(text, commentBlock)).toBe(expected);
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
