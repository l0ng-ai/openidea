import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { insertNewlineAndIndent } from "@codemirror/commands";
import { EditorState } from "@codemirror/state";
import { IndentContext, foldable, getIndentation, indentRange, matchBrackets } from "@codemirror/language";
import type { Tree } from "@lezer/common";
import { buildParserFile } from "@lezer/generator";
import { highlightTree, tagHighlighter, tags as t } from "@lezer/highlight";
import { completedSyntaxState, completedSyntaxTree } from "@/test/syntax";
import { findLanguageDescription, loadSupport } from "../languages";
import { findClosingBlock } from "../reformatOnBrace";
import { gsp, gspLanguage } from "./index";

const highlighter = tagHighlighter([
  { tag: t.processingInstruction, class: "pi" },
  { tag: t.special(t.brace), class: "el" },
  { tag: t.comment, class: "comment" },
  { tag: t.keyword, class: "keyword" },
  { tag: t.variableName, class: "var" },
  { tag: t.propertyName, class: "prop" },
  { tag: t.attributeName, class: "attr" },
  { tag: t.attributeValue, class: "value" },
  { tag: t.string, class: "str" },
  { tag: t.number, class: "num" },
  { tag: t.tagName, class: "tag" },
]);

/** `text:class` of the styled tokens of `doc`, from `tree` or a fresh parse. */
function tokens(doc: string, tree: Tree = gspLanguage.parser.parse(doc)): string[] {
  const out: string[] = [];
  highlightTree(tree, highlighter, (from, to, cls) => out.push(`${doc.slice(from, to)}:${cls}`));
  return out;
}

/** The error nodes of `doc`'s tree, with the text they start. */
function errors(doc: string): string[] {
  const out: string[] = [];
  gspLanguage.parser.parse(doc).iterate({
    enter: (node) => void (node.type.isError && out.push(doc.slice(node.from, node.from + 8))),
  });
  return out;
}

const stateOf = (doc: string) => completedSyntaxState(EditorState.create({ doc, extensions: gsp() }));

/** A page with directives, comments, scriptlets around markup, tags and expressions. */
function page(): string {
  let doc = `<%@ page import="demo.Book" contentType="text/html;charset=UTF-8" %>\n<meta name="layout" content="main"/>\n`;
  for (let i = 0; i < 40; i++) {
    doc +=
      `%{-- row ${i} --}%\n<% if (rows${i}) { %>\n` +
      `  <tr class="r${i}"><td><%= rows${i}.size() %></td><td>\${names${i}.collect { it.name }}</td></tr>\n` +
      `<% } %>\n<g:if test="\${user${i} != null}"><g:link action="show">x</g:link></g:if>\n`;
  }
  return doc;
}

describe("GSP pages", () => {
  it("highlights both directive forms", () => {
    expect(tokens(`<%@ page import="java.util.*" %>@{page contentType='text/html'}<p>`)).toEqual([
      "<%@:pi",
      "page:keyword",
      "import:attr",
      '"java.util.*":value',
      "%>:pi",
      "@{:pi",
      "page:keyword",
      "contentType:attr",
      "'text/html':value",
      "}:pi",
      "p:tag",
    ]);
  });

  it("highlights a model declaration, which has no directive name", () => {
    const doc = `@{ model="Book book" }<%@ model='Book book' %><p>`;
    expect(errors(doc)).toEqual([]);
    expect(tokens(doc)).toEqual([
      "@{:pi",
      "model:attr",
      '"Book book":value',
      "}:pi",
      "<%@:pi",
      "model:attr",
      "'Book book':value",
      "%>:pi",
      "p:tag",
    ]);
  });

  it("highlights both comment forms, whatever they hold", () => {
    expect(tokens("%{-- <b>${a}</b> --%> --}%<%-- %{ b }% --}% --%><i>")).toEqual([
      "%{-- <b>${a}</b> --%> --}%:comment",
      "<%-- %{ b }% --}% --%>:comment",
      "i:tag",
    ]);
    expect(tokens("<i>%{-- open <b>")).toEqual(["i:tag", "%{-- open <b>:comment"]);
  });

  it("highlights both scriptlet forms as Groovy, around the markup", () => {
    const doc = `<% if (a) { %><li><%= a + 1 %></li><% } %>%{ def b = "<td>" }%<p>`;
    expect(errors(doc)).toEqual([]);
    expect(tokens(doc)).toEqual([
      "<%:pi",
      "if:keyword",
      "a:var",
      "%>:pi",
      "li:tag",
      "<%=:pi",
      "a:var",
      "1:num",
      "%>:pi",
      "li:tag",
      "<%:pi",
      "%>:pi",
      "%{:pi",
      "def:keyword",
      "b:var",
      '"<td>":str',
      "}%:pi",
      "p:tag",
    ]);
    const state = stateOf(doc);
    expect(matchBrackets(state, doc.indexOf("{"), 1)?.end?.from).toBe(doc.indexOf("}"));
  });

  it("ends a line comment with its scriptlet", () => {
    expect(tokens("<% // note %><% def a %><p>").slice(-5)).toEqual([
      "<%:pi",
      "def:keyword",
      "a:var",
      "%>:pi",
      "p:tag",
    ]);
  });

  it("ends a declaration at }! and at }%", () => {
    for (const [open, close] of [
      ["<%!", "%>"],
      ["!{", "}!"],
      ["!{", "}%"],
    ]) {
      const doc = `${open} def f() { 1 } ${close}<p>`;
      expect(errors(doc)).toEqual([]);
      expect(tokens(doc)).toEqual([`${open}:pi`, "def:keyword", "f:var", "1:num", `${close}:pi`, "p:tag"]);
    }
  });

  it("highlights Groovy tags with expressions in their attributes", () => {
    const doc = `<g:each in="\${books}" var="book"><g:link id="\${book.id}">x</g:link></g:each><g:textField name="q"/><p></p>`;
    expect(errors(doc)).toEqual([]);
    expect(tokens(doc).slice(0, 9)).toEqual([
      "g:each:tag",
      "in:attr",
      '":value',
      "${:el",
      "books:var",
      "}:el",
      '":value',
      "var:attr",
      '"book":value',
    ]);
  });

  it("ends an expression at its own brace, past closures and strings", () => {
    for (const code of [
      "books.collect { it.name }",
      `[a: '}', b: "\\"}"]`,
      `'''}'"'''`,
      `"""}" """`,
      `"" + ''`,
      `"\${a.b { 1 }}"`,
    ]) {
      const doc = `\${${code}}<b>`;
      expect(errors(doc), code).toEqual([]);
      expect(tokens(doc).slice(-2), code).toEqual(["}:el", "b:tag"]);
    }
  });

  it("leaves escaped expressions and what is not GSP to the page", () => {
    expect(tokens("<p>\\${a} #{b} $c {d} 50% } %> }%</p>")).toEqual(["p:tag", "p:tag"]);
  });

  it("highlights scripts and styles, with expressions inside", () => {
    const doc = `<script>let n = "\${user.name}"; if (n) {}</script><style>p { color: \${c} }</style>`;
    expect(tokens(doc)).toEqual(
      expect.arrayContaining(["let:keyword", "user:var", "if:keyword", "color:attr", "c:var"]),
    );
  });

  it("keeps the page after an empty or unfinished element", () => {
    for (const doc of ["<%%><p>", "<%=%><p>", "%{}%<p>", "!{}!<p>", "${}<p>"]) {
      expect(errors(doc), doc).toEqual([]);
      expect(tokens(doc).at(-1), doc).toBe("p:tag");
    }
    for (const doc of ["<p><%", "<p>%{ a", "<p>${", "<p>${'a", "<p>${'''a", "<p><%@", "<p>@{page a='"])
      expect(tokens(doc)[0], doc).toBe("p:tag");
  });

  it("comments with GSP comments in the markup and Groovy ones in scriptlets", () => {
    const doc = `<p>x</p><% int a %>`;
    const state = stateOf(doc);
    const at = (pos: number) =>
      state.languageDataAt<{ line?: string; block?: { open: string } }>("commentTokens", pos)[0];
    expect(at(4)?.block?.open).toBe("%{--");
    expect(at(doc.indexOf("int") + 1)?.line).toBe("//");
  });

  it("matches the delimiters of each element", () => {
    for (const [open, close] of [
      ["<%", "%>"],
      ["<%=", "%>"],
      ["<%!", "%>"],
      ["%{", "}%"],
      ["!{", "}!"],
      ["!{", "}%"],
      ["${", "}"],
      ["<%@", "%>"],
      ["@{", "}"],
    ] as const) {
      const code = /@/.test(open) ? ' page a="{"' : " a ";
      const doc = `<p>${open}${code}${close}</p>`;
      const state = stateOf(doc);
      const from = 3 + open.length + code.length;
      const label = open + close;
      expect(matchBrackets(state, 3 + open.length - 1, 1), label).toMatchObject({ matched: true, end: { from } });
      expect(matchBrackets(state, from + close.length, -1), label).toMatchObject({ matched: true, end: { from: 3 } });
    }
    expect(matchBrackets(stateOf("<p>${a"), 4, 1)?.matched).toBe(false);
  });

  it.each([
    ["the statements of a scriptlet", "<div>\n  <%\n    a = 1\n    b = 2|\n  %>\n</div>", 4],
    ["the first line of a scriptlet", "<div>\n  <%|\n  %>\n</div>", 4],
    ["a closure after markup", "  <li>x</li><% books.each {|} %>", 2],
    ["the body of a closure", "<% books.each {\n  a = it|\n} %>", 2],
    ["a block", "<%\n  if (a) {|\n%>", 4],
    ["the branch after a closing brace", "<%\n  if (a) {\n    b\n  } else {|\n%>", 4],
    ["the line after a block", "<%\n  if (a) {\n    b\n  }|\n%>", 2],
    ["the line after wrapped arguments", "<%\n  f(a,\n    b)|\n%>", 2],
    ["brackets in strings and comments", "<%\n  a = '{' // {|\n%>", 2],
    ["a blank line", "<%\n  a = 1\n\n|\n%>", 2],
    ["the end of a scriptlet", "  <%\n    a = 1|%>", 2],
    ["a wrapped expression", "  ${f(|)}", 2],
    ["markup after an expression", "<div>\n  ${a}|\n</div>", 2],
    ["markup after a scriptlet", "<div>\n  <% } %>|\n</div>", 2],
    ["markup before an expression", "<div>|${a}</div>", 2],
    ["the end tag after an expression", "  <div>${a}|</div>", 2],
    ["markup after a closed tag", "<ul>\n  <li>a</li>${a}|\n</ul>", 2],
    ["the end of a page", "  ${a}|", 2],
    ["script code after an expression", "<script>\n  if (a) {\n    let b = ${b}|\n  }\n</script>", 4],
    ["a comment", "  %{-- a|\n  --}%", 2],
    ["markup with no element near", "<div>\n  <p>x</p>|\n</div>", 2],
  ])("indents %s", (_name, text, indent) => {
    const pos = text.indexOf("|");
    const state = stateOf(text.replace("|", ""));
    expect(getIndentation(new IndentContext(state, { simulateBreak: pos }), pos)).toBe(indent);
  });

  it.each([
    ["  <% books.each {|} %>", "  <% books.each {\n    |\n  } %>"],
    ["  <%|%>", "  <%\n    |\n  %>"],
    ["  %{|}%", "  %{\n    |\n  }%"],
    ["  ${books.collect {|}}", "  ${books.collect {\n    |\n  }}"],
  ])("opens a line between the delimiters of %s", (before, after) => {
    const at = before.indexOf("|");
    let state = EditorState.create({ doc: before.replace("|", ""), selection: { anchor: at }, extensions: gsp() });
    insertNewlineAndIndent({ state, dispatch: (tr) => (state = tr.state) });
    const head = state.selection.main.head;
    expect(`${state.sliceDoc(0, head)}|${state.sliceDoc(head)}`).toBe(after);
  });

  it("keeps the text of multi-line strings and comments when reindenting", () => {
    const doc = `<%\n  def q = """\nselect *\n      from t\n"""\n  /*\n      note\n  */\n      run(q)\n%>`;
    const state = stateOf(doc);
    const result = indentRange(state, 0, doc.length).apply(state.doc).toString();
    expect(result).toBe(doc.replace("      run(q)", "  run(q)"));
  });

  it("reformats a block on } in a scriptlet, not the markup between two", () => {
    const block = (doc: string) => findClosingBlock(stateOf(doc), doc.lastIndexOf("}") + 1, "gsp");
    expect(block("<%\nif (a) {\nb\n}\n%>")).toMatchObject({ openLine: 2, closeLine: 4 });
    expect(block("<% if (a) { %>\n    <pre>\n  a\n</pre>\n<% } %>")).toBeNull();
  });

  it("indents anywhere in unfinished pages", () => {
    for (const text of [
      "",
      "<%",
      "<p>%{ a {",
      "${",
      "<p>${'a\n",
      "<%@ page\n a",
      "@{page a='\n",
      "%{--\n",
      "!{ }\n }",
    ]) {
      const state = stateOf(text);
      for (let pos = 0; pos <= text.length; pos++)
        expect(getIndentation(new IndentContext(state, { simulateBreak: pos }), pos) ?? 0, text).toBeGreaterThanOrEqual(
          0,
        );
    }
  });

  it("folds comments and scriptlets", () => {
    const doc = `%{--\n a\n--}%\n<%\n int a\n%>\n<%--\n b`;
    const state = stateOf(doc);
    expect(foldable(state, 0, 4)).toEqual({ from: 4, to: doc.indexOf("--}%") });
    const fold = (n: number) => foldable(state, state.doc.line(n).from, state.doc.line(n).to);
    expect(fold(4)).toEqual({ from: state.doc.line(4).to, to: doc.lastIndexOf("%>") });
    expect(fold(7)).toEqual({ from: state.doc.line(7).to, to: doc.length });
  });

  it("highlights like a fresh parse after resuming and editing", () => {
    const doc = page();
    let state = EditorState.create({ doc, extensions: gsp() });
    const tree = () => completedSyntaxTree(state, 5000);
    expect(tokens(doc, tree())).toEqual(tokens(doc));
    const at = (text: string) => state.doc.toString().indexOf(text);
    const edits = [
      () => ({ from: at("rows12.size()") + 4, insert: "x" }),
      () => ({ from: at("names15.") + 8, insert: '"}".' }),
      () => ({ from: at("%{-- row 20"), insert: "<% int k = 0 %>\n" }),
      () => ({ from: at("%{-- row 7"), to: at("%{-- row 7") + 4 }),
      () => ({ from: at("it.name"), to: at("it.name") + 7, insert: "[a: 1]" }),
      () => ({ from: 0, insert: "${top}\n" }),
      () => ({ from: at('<tr class="r10"'), insert: "<%= " }),
      () => ({ from: at("%{-- row 30"), insert: "!{ " }),
    ];
    for (const edit of edits) {
      state = state.update({ changes: edit() }).state;
      const text = state.doc.toString();
      expect(tokens(text, tree())).toEqual(tokens(text));
    }
  });

  it("is generated from gsp.grammar", () => {
    const dir = import.meta.dirname;
    const { parser, terms } = buildParserFile(readFileSync(resolve(dir, "gsp.grammar"), "utf8"), {
      fileName: "src/editor/core/cm/gsp/gsp.grammar",
      moduleStyle: "es",
      typeScript: true,
    });
    // Generated files are checked in with LF; a Windows checkout may hold CRLF.
    const lf = (s: string) => s.replace(/\r\n/g, "\n");
    expect(lf(parser)).toBe(lf(readFileSync(resolve(dir, "parser.ts"), "utf8")));
    expect(lf(terms)).toBe(lf(readFileSync(resolve(dir, "parser.terms.ts"), "utf8")));
  });

  it("is the GSP mode", async () => {
    const desc = findLanguageDescription("GSP", "/p/show.gsp");
    expect((await loadSupport(desc!))?.language).toBe(gspLanguage);
  });
});
