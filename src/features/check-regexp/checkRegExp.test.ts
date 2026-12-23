import { history, undo } from "@codemirror/commands";
import { javascript } from "@codemirror/lang-javascript";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it } from "vitest";
import { checkRegExpIntentions } from "./index";
import { checkedSource, regExpLiteralAt, regExpLiteralText } from "./literal";
import { closeCheckRegExp, literalTracker, openCheckRegExp, useCheckRegExp } from "./session";

let view: EditorView | undefined;

/** An editor on `text`, the caret at `|`. */
function editor(text: string, readOnly = false): EditorView {
  const caret = text.indexOf("|");
  view = new EditorView({
    parent: document.body,
    state: EditorState.create({
      doc: text.replace("|", ""),
      selection: { anchor: caret },
      extensions: [
        javascript({ jsx: true, typescript: true }),
        history(),
        literalTracker,
        EditorState.readOnly.of(readOnly),
      ],
    }),
  });
  view.coordsAtPos = () => ({ left: 0, right: 0, top: 0, bottom: 10 });
  return view;
}

const edit = (source: string) => useCheckRegExp.setState({ source });
const session = () => useCheckRegExp.getState().session;

afterEach(() => {
  useCheckRegExp.setState({ session: null });
  view?.destroy();
  view = undefined;
});

describe("the literal at the caret", () => {
  it.each([
    ["inside", "const r = /a|b+/gi;", { source: "ab+", flags: "gi" }],
    ["before", "const r = |/ab/;", { source: "ab", flags: "" }],
    ["after its flags", "const r = /ab/u|;", { source: "ab", flags: "u" }],
    ["with a slash in a class", "x.split(/[/]|\\//)", { source: "[/]\\/", flags: "" }],
    ["in JSX", "const a = <p>{/a|b/.test(s)}</p>;", { source: "ab", flags: "" }],
  ])("is found %s", (_name, text, expected) => {
    const v = editor(text);
    expect(regExpLiteralAt(v.state, v.state.selection.main.head)).toMatchObject(expected);
    expect(checkRegExpIntentions(v).map((i) => i.label)).toEqual(["Check RegExp"]);
  });

  it.each([
    ["a division", "const r = a / b| / c;"],
    ["a string", 'const r = "/a|b/";'],
    ["a comment", "// /a|b/"],
    ["code next to a literal", "con|st r = /ab/;"],
  ])("is not found in %s", (_name, text) => {
    expect(checkRegExpIntentions(editor(text))).toEqual([]);
  });
});

describe("regExpLiteralText", () => {
  it.each([
    ["a/b", "", "/a\\/b/"],
    ["a\\/b", "", "/a\\/b/"],
    ["a\\\\/b", "g", "/a\\\\\\/b/g"],
    ["[/]", "", "/[/]/"],
    ["[/]", "v", "/[\\/]/v"],
    ["[\\]/]/", "", "/[\\]/]\\//"],
    ["", "g", "/(?:)/g"],
    ["(a", "", "/(a/"],
  ])("writes %s with flags '%s' as %s", (source, flags, text) => {
    expect(regExpLiteralText(source, flags)).toBe(text);
  });

  it.each(["a\\", "[a", "*a", "a\nb", "a\u2028b"])("refuses %j, which would not be one literal", (source) => {
    expect(regExpLiteralText(source, "")).toBeNull();
  });
});

it("checks the expression as it is written, or as typed while it can't be", () => {
  expect(checkedSource("[/.]", "v")).toBe("[\\/.]");
  expect(checkedSource("", "g")).toBe("(?:)");
  expect(checkedSource("[a", "")).toBe("[a");
});

describe("closing the popup", () => {
  it("writes the edited expression as one undo step of its own", () => {
    const v = editor("const r = /a|b/g;");
    v.dispatch({ changes: { from: 0, insert: "x" }, userEvent: "input.type" });
    openCheckRegExp(v);
    edit("a/c");
    closeCheckRegExp();
    expect(v.state.doc.toString()).toBe("xconst r = /a\\/c/g;");
    expect(session()).toBeNull();
    undo(v);
    expect(v.state.doc.toString()).toBe("xconst r = /ab/g;");
  });

  it.each([
    ["unchanged", "ab", false],
    ["not a complete literal", "ab[", false],
    ["edited in a read-only file", "abc", true],
  ])("leaves the file alone when the expression is %s", (_name, source, readOnly) => {
    const v = editor("const r = /a|b/g;", readOnly);
    const before = v.state;
    openCheckRegExp(v);
    edit(source);
    closeCheckRegExp();
    expect(v.state).toBe(before);
  });

  it("writes to the literal's new place after an edit before it", async () => {
    const v = editor("/a|b/;");
    openCheckRegExp(v);
    v.dispatch({ changes: { from: 0, insert: "// note\n" } });
    await Promise.resolve();
    edit("abc");
    closeCheckRegExp();
    expect(v.state.doc.toString()).toBe("// note\n/abc/;");
  });
});

it("closes when the literal is changed elsewhere, without overwriting it", async () => {
  const v = editor("const r = /a|b/;");
  openCheckRegExp(v);
  edit("abc");
  v.dispatch({ changes: { from: 12, insert: "x" } });
  await Promise.resolve();
  expect(session()).toBeNull();
  expect(v.state.doc.toString()).toBe("const r = /axb/;");
});

it("closes when its editor is destroyed", async () => {
  openCheckRegExp(editor("const r = /a|b/;"));
  edit("abc");
  view!.destroy();
  await Promise.resolve();
  expect(session()).toBeNull();
});
