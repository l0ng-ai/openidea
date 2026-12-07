import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { foldable, getIndentation, indentUnit, matchBrackets, syntaxTree } from "@codemirror/language";
import { highlightTree, tagHighlighter, tags as t } from "@lezer/highlight";
import { completedSyntaxState, completedSyntaxTree } from "@/test/syntax";
import { razor, razorDocumentType } from "./index";

const highlighter = tagHighlighter([
  { tag: t.special(t.brace), class: "razor" },
  { tag: t.blockComment, class: "comment" },
  { tag: t.keyword, class: "keyword" },
  { tag: t.string, class: "str" },
  { tag: t.number, class: "num" },
  { tag: t.tagName, class: "tag" },
  { tag: t.attributeName, class: "attr" },
  { tag: t.attributeValue, class: "attrval" },
  { tag: t.angleBracket, class: "angle" },
]);

function state(doc: string): EditorState {
  return completedSyntaxState(EditorState.create({ doc, extensions: [razor(), indentUnit.of("    ")] }));
}

/** `text:class` of the styled tokens of `doc`, the markup and the C# included. */
function tokens(doc: string): string[] {
  const out: string[] = [];
  highlightTree(completedSyntaxTree(state(doc)), highlighter, (from, to, cls) =>
    out.push(`${doc.slice(from, to)}:${cls}`),
  );
  return out;
}

/** The names of the HTML nodes enclosing `pos`, innermost first. */
function htmlAt(s: EditorState, pos: number): string[] {
  const names: string[] = [];
  for (let node = syntaxTree(s).resolveInner(pos, 1); node; node = node.parent!) {
    names.push(node.name);
    if (!node.parent) break;
  }
  return names;
}

describe("Razor mode", () => {
  it("highlights Razor, the C# in it and the markup around it", () => {
    const doc =
      '@model HomeModel\n@* note *@\n<div class="@cls">@if (Model.Count > 0) { <b>@Model.Name</b> } else { @:none\n }</div>\n' +
      '@addTagHelper *, Microsoft.AspNetCore.Mvc.TagHelpers\n@{ var s = "x"; }';
    const out = tokens(doc);
    expect(out).toContain("@:razor");
    expect(out).toContain("model:keyword");
    expect(out).toContain("@* note *@:comment");
    expect(out).toContain("div:tag");
    expect(out).toContain("class:attr");
    expect(out).toContain("if:keyword");
    expect(out).toContain("else:keyword");
    expect(out).toContain("0:num");
    expect(out).toContain("b:tag");
    expect(out).toContain("@::razor");
    expect(out).toContain("*, Microsoft.AspNetCore.Mvc.TagHelpers:str");
    expect(out).toContain("var:keyword");
    expect(out).toContain('"x":str');
    expect(out).toContain("{:razor");
    expect(out).toContain("}:razor");
  });

  it("parses the markup as one HTML document across Razor", () => {
    const doc = '<ul class="@cls">\n@foreach (var i in Model) {\n    <li>@i</li>\n}\n</ul>\n';
    const s = state(doc);
    // The <li> in the loop body is inside the <ul> opened before the loop.
    expect(htmlAt(s, doc.indexOf("<li>") + 2)).toEqual(expect.arrayContaining(["Element", "Document"]));
    const li = htmlAt(s, doc.indexOf("<li>") + 2);
    expect(li.filter((n) => n === "Element").length).toBe(2);
    // The attribute value with a Razor hole is still a value.
    expect(htmlAt(s, doc.indexOf('"@cls"'))).toContain("AttributeValue");
    let errors = 0;
    syntaxTree(s).iterate({ enter: (n) => void (n.type.isError && errors++) });
    expect(errors).toBe(0);
  });

  it("parses C# in a code block, not as markup", () => {
    const doc = '@{\n    var items = new List<string> { "a" };\n    <p>@items.Count</p>\n}';
    const s = state(doc);
    expect(syntaxTree(s).type).toBe(razorDocumentType);
    expect(htmlAt(s, doc.indexOf("List") + 1)).not.toContain("Element");
    expect(htmlAt(s, doc.indexOf("<p>") + 1)).toContain("Element");
    // Again, right after resolving in the C#: the markup is still HTML.
    expect(htmlAt(s, doc.indexOf("Count") + 1)).not.toContain("Element");
    expect(htmlAt(s, doc.indexOf("<p>") + 1)).toContain("Element");
  });

  it("folds code blocks, statement bodies, sections and comments", () => {
    const doc = "@{\n    var a = 1;\n}\n@if (a) {\n    <p/>\n}\n@section S {\n    <p/>\n}\n@*\n note\n*@";
    const s = state(doc);
    const line = (n: number) => s.doc.line(n);
    expect(foldable(s, line(1).from, line(1).to)).toEqual({ from: 2, to: doc.indexOf("}") });
    expect(foldable(s, line(4).from, line(4).to)).toEqual({
      from: doc.indexOf("{", line(4).from) + 1,
      to: line(6).from,
    });
    expect(foldable(s, line(7).from, line(7).to)).toEqual({ from: line(7).to, to: line(9).from });
    expect(foldable(s, line(10).from, line(10).to)).toEqual({ from: line(10).from + 2, to: doc.length - 2 });
  });

  it("matches the braces of a code block", () => {
    const doc = "@{ var a = 1; }";
    const match = matchBrackets(state(doc), 1, 1);
    expect(match?.matched).toBe(true);
    expect(match?.end?.from).toBe(doc.length - 1);
  });

  it("indents code by its braces and markup by its elements", () => {
    const doc =
      "<div>\n    @{\n        var a = Foo(1,\n2);\n        <p>\n            x\n        </p>\nvar b;\n    }\n" +
      "    @if (a) {\nb();\n}\n@section Scripts {\n<script></script>\n}\n</div>";
    const s = state(doc);
    const at = (line: number) => getIndentation(s, s.doc.line(line).from);
    expect(at(3)).toBe(8); // in @{ … } on the line of a 4-indented `@{`
    expect(at(4)).toBe(12); // an argument list continued
    expect(at(6)).toBe(12); // in <p>, from HTML
    expect(at(8)).toBe(8); // after the element, code again
    expect(at(9)).toBe(4); // the closing brace
    expect(at(11)).toBe(8); // a statement body
    expect(at(12)).toBe(4);
    expect(at(14)).toBe(4); // markup at the top of a section
    expect(at(15)).toBe(0);
  });

  it("comments markup and Razor with @* *@ and C# with //", () => {
    const doc = "<p>x</p>\n@{ var a = 1; }";
    const s = state(doc);
    const tokens = (pos: number) =>
      s.languageDataAt<{ line?: string; block?: { open: string } }>("commentTokens", pos)[0];
    expect(tokens(1)?.block?.open).toBe("@*");
    expect(tokens(doc.indexOf("var") + 1)?.line).toBe("//");
  });

  it("stays usable while a construct is typed", () => {
    for (const doc of ["@", "@{", "@if (", "<p>@(", "@section S {", "@* open", '@{ var s = "', "<a href='@x"]) {
      expect(completedSyntaxTree(state(doc)).length).toBe(doc.length);
    }
  });
});
