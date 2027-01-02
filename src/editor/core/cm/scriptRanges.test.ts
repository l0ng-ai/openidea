import { afterEach, describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { LanguageInfo } from "../backend";
import { commentBlock, commentLine } from "./comments";
import { commentTokens } from "./languages";
import { inScriptRange, setScriptRanges } from "./scriptRanges";

const cfml = {
  id: "cfml",
  name: "CFML",
  extensions: ["cfc", "cfm"],
  uiMode: null,
  indent: null,
  lineComment: "//",
  blockComment: ["<!---", "--->"],
} as unknown as LanguageInfo;

const PAGE = "<cfset a = 1>\n<cfscript>\n  b = 2;\n</cfscript>\n";
const SCRIPT_FROM = PAGE.indexOf("b = 2;");
const SCRIPT_TO = SCRIPT_FROM + "b = 2;".length;

const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((v) => v.destroy()));

function make(doc: string, anchor: number, ranges: number[], info = cfml) {
  const view = new EditorView({
    state: EditorState.create({ doc, selection: { anchor }, extensions: commentTokens(info) }),
    parent: document.body,
  });
  view.dispatch({ effects: setScriptRanges.of(ranges) });
  views.push(view);
  return view;
}

const tokensAt = (view: EditorView, pos: number) =>
  view.state.languageDataAt<{ line?: string; block?: { open: string; close: string } }>("commentTokens", pos)[0];

describe("comment tokens in a CFML page", () => {
  it("uses // inside a script range and the tag comment around it", () => {
    const view = make(PAGE, 0, [SCRIPT_FROM, SCRIPT_TO]);
    expect(tokensAt(view, PAGE.indexOf("b = 2"))).toEqual({ line: "//", block: { open: "/*", close: "*/" } });
    expect(tokensAt(view, 2)).toEqual({ block: { open: "<!---", close: "--->" } });
    expect(tokensAt(view, PAGE.indexOf("</cfscript>"))).toEqual({ block: { open: "<!---", close: "--->" } });
  });

  it("comments a script line with // and a tag line with <!--- --->", () => {
    const view = make(PAGE, PAGE.indexOf("b = 2"), [SCRIPT_FROM, SCRIPT_TO]);
    commentLine(view);
    expect(view.state.doc.line(3).text).toBe("//  b = 2;");

    const tagView = make(PAGE, 2, [SCRIPT_FROM, SCRIPT_TO]);
    commentLine(tagView);
    expect(tagView.state.doc.line(1).text).toBe("<!--- <cfset a = 1> --->");
    expect(tagView.state.doc.toString()).not.toContain("//");
  });

  it("block comments a selection that starts and ends on the script's first and last token with /* */", () => {
    const doc = "<cfscript>\n  a = 1;\n  b = 2;\n</cfscript>\n";
    const from = doc.indexOf("a = 1;");
    const to = doc.indexOf("b = 2;") + "b = 2;".length;
    const view = make(doc, from, [from, to]);
    view.dispatch({ selection: { anchor: from, head: to } });
    commentBlock(view);
    expect(view.state.doc.toString()).toBe("<cfscript>\n  /* a = 1;\n  b = 2; */\n</cfscript>\n");
  });

  it("block comments a selection that starts in the indentation of the first script line with /* */", () => {
    const doc = "<cfscript>\n  a = 1;\n  b = 2;\n</cfscript>\n";
    const from = doc.indexOf("a = 1;");
    const to = doc.indexOf("b = 2;") + "b = 2;".length;
    const view = make(doc, from - 2, [from, to]);
    view.dispatch({ selection: { anchor: from - 2, head: to } });
    commentBlock(view);
    expect(view.state.doc.toString()).toBe("<cfscript>\n/*   a = 1;\n  b = 2; */\n</cfscript>\n");
  });

  it("treats the whole page as markup until the backend has answered", () => {
    const view = make(PAGE, PAGE.indexOf("b = 2"), []);
    expect(tokensAt(view, PAGE.indexOf("b = 2"))).toEqual({ block: { open: "<!---", close: "--->" } });
  });

  it("moves the ranges with edits", () => {
    const view = make(PAGE, 0, [SCRIPT_FROM, SCRIPT_TO]);
    view.dispatch({ changes: { from: 0, insert: "<cfset z = 0>\n" } });
    const shifted = PAGE.indexOf("b = 2") + "<cfset z = 0>\n".length;
    expect(inScriptRange(view.state, shifted)).toBe(true);
    expect(inScriptRange(view.state, 3)).toBe(false);

    const end = shifted + "b = 2;".length;
    view.dispatch({ changes: { from: end, insert: " c = 3;" } });
    expect(inScriptRange(view.state, end + " c = 3;".length)).toBe(true);
  });

  it("leaves other languages with their single set of tokens", () => {
    const java = { ...cfml, id: "java", lineComment: "//", blockComment: ["/*", "*/"] } as unknown as LanguageInfo;
    const view = make("int a;\n", 0, [], java);
    expect(tokensAt(view, 2)).toEqual({ line: "//", block: { open: "/*", close: "*/" } });
  });
});
