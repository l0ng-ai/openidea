import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { CompletionContext, type CompletionResult, type CompletionSource } from "@codemirror/autocomplete";
import { foldable, getIndentation, indentUnit, matchBrackets } from "@codemirror/language";
import { buildParserFile } from "@lezer/generator";
import { highlightTree, tagHighlighter, tags as t } from "@lezer/highlight";
import { completedSyntaxState, completedSyntaxTree } from "@/test/syntax";
import { commentBlock } from "../comments";
import { freemarker, freemarkerLanguage } from "./index";

const highlighter = tagHighlighter([
  { tag: t.special(t.brace), class: "delim" },
  { tag: t.blockComment, class: "comment" },
  { tag: t.keyword, class: "keyword" },
  { tag: t.variableName, class: "var" },
  { tag: t.propertyName, class: "prop" },
  { tag: t.attributeName, class: "attr" },
  { tag: t.string, class: "str" },
  { tag: t.tagName, class: "tag" },
]);

function state(doc: string, selection?: number): EditorState {
  return completedSyntaxState(
    EditorState.create({
      doc,
      selection: selection == undefined ? undefined : EditorSelection.cursor(selection),
      extensions: [freemarker(), indentUnit.of("  ")],
    }),
  );
}

/** `text:class` of the styled tokens of `doc`, HTML and embedded languages included. */
function tokens(doc: string): string[] {
  const out: string[] = [];
  highlightTree(completedSyntaxTree(state(doc)), highlighter, (from, to, cls) =>
    out.push(`${doc.slice(from, to)}:${cls}`),
  );
  return out;
}

/** The error nodes of `doc`'s template layer, with the text they start. */
function errors(doc: string): string[] {
  const out: string[] = [];
  freemarkerLanguage.parser.parse(doc).iterate({
    enter: (node) => void (node.type.isError && out.push(doc.slice(node.from, node.from + 12))),
  });
  return out;
}

const outline = (doc: string) => freemarkerLanguage.parser.parse(doc).toString();

/** A view on `doc` with `|` marking the caret. */
function view(marked: string): EditorView {
  const at = marked.indexOf("|");
  return new EditorView({ state: state(marked.slice(0, at) + marked.slice(at + 1), at) });
}

/** Types `text` at the caret through the input handlers, like a keystroke. */
function type(v: EditorView, text: string): string {
  const { from, to } = v.state.selection.main;
  const handled = v.state.facet(EditorView.inputHandler).some((h) => h(v, from, to, text, () => v.state.update({})));
  if (!handled)
    v.dispatch({ changes: { from, to, insert: text }, selection: EditorSelection.cursor(from + text.length) });
  const head = v.state.selection.main.head;
  return v.state.sliceDoc(0, head) + "|" + v.state.sliceDoc(head);
}

/** The labels completion offers at the end of `doc`. */
function complete(doc: string): string[] | undefined {
  const s = state(doc);
  const sources = s.languageDataAt<CompletionSource>("autocomplete", doc.length);
  const result = sources.map((src) => src(new CompletionContext(s, doc.length, true))).find(Boolean) as
    | CompletionResult
    | undefined;
  return result?.options.map((o) => o.label);
}

describe("FreeMarker template layer", () => {
  it("nests block directives with their middle tags and leaves other directives alone", () => {
    expect(outline("<#if a>x<#elseif b>y<#else>z</#if><#assign n = 1>")).toBe(
      "Template(Element(OpenTag(OpenTagStart,DirectiveName,VariableName,TagEnd),Text," +
        "MidTag(MidTagStart,DirectiveName,VariableName,TagEnd),Text,MidTag(MidTagStart,DirectiveName,TagEnd),Text," +
        "EndTag(EndTagStart,DirectiveName,TagEnd)),Tag(TagStart,DirectiveName,VariableName,Operator,Number,TagEnd))",
    );
    // `assign` without `=` captures its content; a call with content is a block, one without isn't.
    expect(outline("<#assign x>v</#assign><@m/><@m>c</@m>")).toMatch(
      /^Template\(Element\(.*\),Tag\(.*SelfCloseEnd\),Element\(.*\)\)$/,
    );
  });

  it("doesn't parse the content of noparse and comment", () => {
    expect(outline("<#noparse><#if>${x}</#noparse>")).toBe(
      "Template(RawElement(RawTag(RawTagStart,DirectiveName,TagEnd),RawBody,EndTag(EndTagStart,DirectiveName,TagEnd)))",
    );
  });

  it("parses common templates without errors", () => {
    const doc = [
      '<#ftl output_format="HTML">',
      '<#import "/lib/ui.ftl" as ui>',
      "<#macro row item><tr><td>${item.name}</td></tr></#macro>",
      "<#function total xs><#local s = 0><#list xs as x><#local s += x.price></#list><#return s></#function>",
      "<#list orders?filter(o -> o.paid) as order><@row item=order/><#sep>, </#sep><#else>none</#list>",
      '<#switch kind><#case "a">A<#break><#default>B</#switch>',
      "<#attempt>${risky}<#recover>failed</#attempt>",
      "<#if (a > 1) && b?? && c?has_content>${a..<5}</#if>",
      '<@ui.card title="x" items=[1, 2] opts={"k": true}>c</@ui.card>',
      "<#list map as k, v>${k}=${v}</#list>",
    ].join("\n");
    expect(errors(doc)).toEqual([]);
  });

  it("highlights script and style content as JavaScript and CSS", () => {
    const out = tokens('<script>let a = "${x}";</script><style>p { color: red }</style>');
    expect(out).toContain("let:keyword");
    expect(out).toContain("x:var");
    expect(out).toContain("color:prop");
  });

  it("nests markup across directives", () => {
    const out = tokens('<#if a><div class="x"></#if><#if a></div></#if>');
    expect(out.filter((t) => t == "div:tag")).toHaveLength(2);
    expect(out).toContain("class:attr");
  });

  it("is generated from freemarker.grammar", () => {
    const dir = import.meta.dirname;
    const { parser, terms } = buildParserFile(readFileSync(resolve(dir, "freemarker.grammar"), "utf8"), {
      fileName: "src/editor/core/cm/freemarker/freemarker.grammar",
      moduleStyle: "es",
      typeScript: true,
    });
    const lf = (s: string) => s.replace(/\r\n/g, "\n");
    expect(lf(parser)).toBe(lf(readFileSync(resolve(dir, "parser.ts"), "utf8")));
    expect(lf(terms)).toBe(lf(readFileSync(resolve(dir, "parser.terms.ts"), "utf8")));
  });
});

describe("FreeMarker template editing", () => {
  it("folds blocks", () => {
    const doc = "<#list xs as x>\n  <p>${x}</p>\n</#list>\n";
    expect(foldable(state(doc), 0, doc.indexOf("\n"))).toEqual({ from: doc.indexOf(">") + 1, to: doc.indexOf("</#") });
  });

  it("indents a block's content and puts its middle and end tags back", () => {
    const s = state("<#if a>\nx\n<#else>\ny\n</#if>");
    const lineStart = (n: number) => s.doc.line(n).from;
    expect(getIndentation(s, lineStart(2))).toBe(2);
    expect(getIndentation(s, lineStart(3))).toBe(0);
    expect(getIndentation(s, lineStart(4))).toBe(2);
    expect(getIndentation(s, lineStart(5))).toBe(0);
  });

  it("matches a block directive with its end tag", () => {
    const doc = "<#list xs as x>${x}</#list>";
    const match = matchBrackets(state(doc), 3, 1);
    expect(match?.matched).toBe(true);
    expect(doc.slice(match!.end!.from, match!.end!.to)).toBe("list");
  });

  it("adds the end tag of a block directive when its > is typed", () => {
    expect(type(view("<#if a|"), ">")).toBe("<#if a>|</#if>");
    expect(type(view("<@card title=t|"), ">")).toBe("<@card title=t>|</@card>");
    expect(type(view("[#ftl][#list xs as x|"), "]")).toBe("[#ftl][#list xs as x]|[/#list]");
    // It has one already.
    expect(type(view("<#if a|\n</#if>"), ">")).toBe("<#if a>|\n</#if>");
    // Not a block, or closed by `/>`.
    expect(type(view("<#include 'a.ftl'|"), ">")).toBe("<#include 'a.ftl'>|");
    expect(type(view("<@card /|"), ">")).toBe("<@card />|");
    // A capturing assign only without `=`.
    expect(type(view("<#assign x|"), ">")).toBe("<#assign x>|</#assign>");
    // Not in a script.
    expect(type(view("<script>if (a <#b|</script>"), ">")).toBe("<script>if (a <#b>|</script>");
  });

  it("completes directives, the open blocks' end tags and built-ins", () => {
    expect(complete("<p><#")).toContain("list");
    expect(complete("<#list xs as x><@card><#if a></")).toEqual(["#if", "@card", "#list"]);
    expect(complete("<#list xs as x><@card><#if a></#")).toEqual(["#if", "@card", "#list"]);
    expect(complete("${name?")).toContain("upper_case");
    expect(complete("<p>Why?")).not.toContain("upper_case");
  });

  it("comments with <#-- -->", () => {
    const v = view("|<p>a</p>");
    v.dispatch({ selection: EditorSelection.range(0, v.state.doc.length) });
    commentBlock(v);
    expect(v.state.doc.toString()).toBe("<#-- <p>a</p> -->");
    const square = view("[#ftl]\n|<p>a</p>");
    square.dispatch({ selection: EditorSelection.range(7, square.state.doc.length) });
    commentBlock(square);
    expect(square.state.doc.toString()).toBe("[#ftl]\n[#-- <p>a</p> --]");
    // JavaScript keeps its own.
    const script = view("<script>|a()</script>");
    script.dispatch({ selection: EditorSelection.range(8, 11) });
    commentBlock(script);
    expect(script.state.doc.toString()).toBe("<script>/* a() */</script>");
  });
});
