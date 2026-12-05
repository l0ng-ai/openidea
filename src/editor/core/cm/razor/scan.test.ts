import { describe, expect, it } from "vitest";
import { razorContextAt, scanRazor, type RazorNode } from "./scan";

/** `doc`'s Razor layer: containers as `Name(…)`, leaves as `Name"text"`; markup text as `"text"`. */
function outline(doc: string): string {
  const show = (node: RazorNode): string => {
    const text = JSON.stringify(doc.slice(node.from, node.to));
    if (node.name === "Text") return text;
    if (!node.children.length) return node.name === "CSharp" ? `cs${text}` : `${node.name}${text}`;
    return `${node.name}(${node.children.map(show).join(" ")})`;
  };
  return scanRazor(doc).children.map(show).join(" ");
}

/** Every leaf covers its text once: the leaves are in order and don't overlap. */
function leavesInOrder(doc: string): boolean {
  let at = 0;
  const walk = (node: RazorNode): boolean =>
    node.children.every((c) => {
      if (c.from < at || c.to < c.from || c.to > doc.length) return false;
      if (!c.children.length) at = c.to;
      return walk(c);
    });
  return walk(scanRazor(doc));
}

describe("Razor scanner", () => {
  it("splits implicit expressions from the markup around them", () => {
    expect(outline("<p>@Model.Name</p>")).toBe(`"<p>" Expression(Transition"@" cs"Model.Name") "</p>"`);
    expect(outline("Hi @user.Name.")).toBe(`"Hi " Expression(Transition"@" cs"user.Name") "."`);
    expect(outline('@Html.DisplayFor(m => m.Title)<br>@ViewData["Title"]!')).toBe(
      `Expression(Transition"@" cs"Html.DisplayFor(m => m.Title)") "<br>" Expression(Transition"@" cs"ViewData[\\"Title\\"]") "!"`,
    );
    expect(outline("@item?.Owner!.Name @list?[0]")).toBe(
      `Expression(Transition"@" cs"item?.Owner!.Name") " " Expression(Transition"@" cs"list?[0]")`,
    );
  });

  it("takes `await` and the call after it as one expression", () => {
    expect(outline('@await Html.PartialAsync("_Nav")\n')).toBe(
      `Expression(Transition"@" cs"await Html.PartialAsync(\\"_Nav\\")") "\\n"`,
    );
  });

  it("balances parentheses across strings and lines", () => {
    const doc = '@Html.ActionLink("a)b", "Index",\n    new { id = 1 })</a>';
    expect(outline(doc)).toBe(
      `Expression(Transition"@" cs"Html.ActionLink(\\"a)b\\", \\"Index\\",\\n    new { id = 1 })") "</a>"`,
    );
  });

  it("reads explicit expressions, e-mail addresses, escapes and comments", () => {
    expect(outline("@(a + b) x@y.com @@ @* c @x *@")).toBe(
      `Expression(Transition"@" ("(" cs"a + b" )")") " x@y.com @@ " RazorComment"@* c @x *@"`,
    );
    expect(outline("@ x @1")).toBe(`"@ x @1"`);
  });

  it("parses code blocks with markup at statement starts", () => {
    const doc = '@{\n    ViewData["Title"] = "Home";\n    <p>@x</p>\n    @:Line @y\n    var a = b < c;\n}';
    expect(outline(doc)).toBe(
      `CodeBlock(Transition"@" {"{" cs"\\n    ViewData[\\"Title\\"] = \\"Home\\";\\n    " ` +
        `Markup("<p>" Expression(Transition"@" cs"x") "</p>") cs"\\n    " ` +
        `Markup(MarkupTransition"@:" "Line " Expression(Transition"@" cs"y") "\\n") ` +
        `cs"    var a = b < c;\\n" }"}")`,
    );
  });

  it("keeps generic types and comparisons C#", () => {
    const doc = "@{ List<int> xs = new List<int>(); if (a<b) { } var t = (int)x; }";
    const tree = outline(doc);
    expect(tree).not.toContain("Markup");
  });

  it("ends markup in code with the element it opened", () => {
    const doc = "@{ <div><div>a</div>b</div> var x = 1; <br> <img src='@p' /> <text>t @x</text> }";
    expect(outline(doc)).toBe(
      `CodeBlock(Transition"@" {"{" cs" " Markup("<div><div>a</div>b</div>") cs" var x = 1; " ` +
        `Markup("<br>") cs" " Markup("<img src='" Expression(Transition"@" cs"p") "' />") cs" " ` +
        `Markup("<text>t " Expression(Transition"@" cs"x") "</text>") cs" " }"}")`,
    );
  });

  it("does not read `<` in a script as a tag", () => {
    const doc = "@{ <script>if (a < b) { x = '</div>'; }</script> var y = 2; }";
    expect(outline(doc)).toContain(`Markup("<script>if (a < b) { x = '</div>'; }</script>") cs" var y = 2; "`);
  });

  it("parses statements with their else / catch / while parts", () => {
    const doc = "@if (a) {\n  <b>@a</b>\n} else if (b) { <i/> }\nelse\n{\n}\n<p>after</p>";
    expect(outline(doc)).toBe(
      `Statement(Transition"@" cs"if (a) " Block(cs"{\\n  " Markup("<b>" Expression(Transition"@" cs"a") "</b>") cs"\\n}") ` +
        `cs" else if (b) " Block(cs"{ " Markup("<i/>") cs" }") cs"\\nelse\\n" Block(cs"{\\n}")) "\\n<p>after</p>"`,
    );
    expect(outline("@try { } catch (Exception e) when (e is X) { } finally { }!")).toBe(
      `Statement(Transition"@" cs"try " Block(cs"{ }") cs" catch (Exception e) when (e is X) " Block(cs"{ }") cs" finally " Block(cs"{ }")) "!"`,
    );
    expect(outline("@do { i++; } while (i < 3);<p>")).toBe(
      `Statement(Transition"@" cs"do " Block(cs"{ i++; }") cs" while (i < 3);") "<p>"`,
    );
    expect(outline("@foreach (var x in xs) { <li>@x</li> }")).toBe(
      `Statement(Transition"@" cs"foreach (var x in xs) " Block(cs"{ " Markup("<li>" Expression(Transition"@" cs"x") "</li>") cs" }"))`,
    );
  });

  it("tells `@using` statements from directives", () => {
    expect(outline("@using (Html.BeginForm()) { <input> }")).toContain("Statement(");
    expect(outline("@using System.Linq\n")).toBe(`Directive(Transition"@" DirectiveName"using" cs"System.Linq") "\\n"`);
  });

  it("reads directives to the end of their line", () => {
    const doc =
      '@page "/x/{id:int}"\r\n@model IndexModel\n@inject IStringLocalizer<Home> L\n' +
      "@addTagHelper *, Microsoft.AspNetCore.Mvc.TagHelpers\n@page\n";
    expect(outline(doc)).toBe(
      `Directive(Transition"@" DirectiveName"page" cs"\\"/x/{id:int}\\"") "\\r\\n" ` +
        `Directive(Transition"@" DirectiveName"model" cs"IndexModel") "\\n" ` +
        `Directive(Transition"@" DirectiveName"inject" cs"IStringLocalizer<Home> L") "\\n" ` +
        `Directive(Transition"@" DirectiveName"addTagHelper" DirectiveValue"*, Microsoft.AspNetCore.Mvc.TagHelpers") "\\n" ` +
        `Directive(Transition"@" DirectiveName"page") "\\n"`,
    );
    // Not directives: no space after the name.
    expect(outline("<p>@model.Name @page</p>")).toBe(
      `"<p>" Expression(Transition"@" cs"model.Name") " " Expression(Transition"@" cs"page") "</p>"`,
    );
  });

  it("parses sections as markup, braces in it balanced", () => {
    const doc = '@section Scripts {\n<style>.a { color: red }</style>\n<script src="@src"></script>\n}\n<footer/>';
    expect(outline(doc)).toBe(
      `Directive(Transition"@" DirectiveName"section" cs"Scripts" {"{" "\\n<style>.a { color: red }</style>\\n<script src=\\"" ` +
        `Expression(Transition"@" cs"src") "\\"></script>\\n" }"}") "\\n<footer/>"`,
    );
  });

  it("parses @code and @functions blocks as members", () => {
    const doc = "@code {\n  int count;\n  void Inc() { count++; }\n}";
    expect(outline(doc)).toBe(
      `Directive(Transition"@" DirectiveName"code" {"{" cs"\\n  int count;\\n  void Inc() { count++; }\\n" }"}")`,
    );
  });

  it("keeps directive attributes in the tag and runs expressions in attributes", () => {
    expect(outline('<button @onclick="Inc" @bind-Value:event="oninput" class="@cls x">')).toBe(
      `"<button @onclick=\\"Inc\\" @bind-Value:event=\\"oninput\\" class=\\"" Expression(Transition"@" cs"cls") " x\\">"`,
    );
    expect(outline('<input @(on ? "checked" : "") value=@v>')).toBe(
      `"<input " Expression(Transition"@" ("(" cs"on ? \\"checked\\" : \\"\\"" )")") " value=" Expression(Transition"@" cs"v") ">"`,
    );
  });

  it("skips every kind of C# string", () => {
    const doc = '@{ var a = @"x""}"; var b = $"{(c ? "}" : d)}"; var e = """ } """; char f = \'}\'; // }\n }<p>';
    expect(outline(doc)).toBe(
      `CodeBlock(Transition"@" {"{" cs${JSON.stringify(doc.slice(2, doc.length - 4))} }"}") "<p>"`,
    );
  });

  it("parses templated delegates and Razor comments in code", () => {
    const doc = "@Html.Grid(items, @<td>@item.Name</td>) @{ @* a *@ }";
    expect(outline(doc)).toBe(
      `Expression(Transition"@" cs"Html.Grid(items, " Markup(Transition"@" "<td>" Expression(Transition"@" cs"item.Name") "</td>") cs")") ` +
        `" " CodeBlock(Transition"@" {"{" cs" " RazorComment"@* a *@" cs" " }"}")`,
    );
  });

  it("recovers from an element being typed in a code block", () => {
    const doc = "@if (x) {\n    <p>typing\n}\n<footer>";
    expect(outline(doc)).toBe(
      `Statement(Transition"@" cs"if (x) " Block(cs"{\\n    " Markup("<p>typing") cs"\\n}")) "\\n<footer>"`,
    );
  });

  it("stays bounded when every line opens a construct it never closes", () => {
    const doc = "@if (x) {\n <p>\n".repeat(3000);
    expect(scanRazor(doc).to).toBe(doc.length);
    expect(leavesInOrder(doc)).toBe(true);
  });

  it("covers the text with leaves in order, unfinished input included", () => {
    for (const doc of [
      "@",
      "@(",
      "@{",
      "@{ <p",
      "@if (",
      "@section S {",
      '@{ var s = "',
      "@* x",
      "<a href='@",
      "@x(",
      "@:",
    ]) {
      expect(leavesInOrder(doc)).toBe(true);
      expect(scanRazor(doc).to).toBe(doc.length);
    }
  });
});

describe("razorContextAt", () => {
  const at = (marked: string) => {
    const pos = marked.indexOf("|");
    return razorContextAt(marked.slice(0, pos) + marked.slice(pos + 1), pos);
  };

  it("tells markup, code and comments apart", () => {
    expect(at("<div>|</div>")).toBe("markup");
    expect(at("<p>@Model.Na|</p>")).toBe("code");
    expect(at("@{ var x = 1; | }")).toBe("code");
    expect(at("@{ <p>|</p> }")).toBe("markup");
    expect(at("@{ <p></p>| }")).toBe("code");
    expect(at("@{ }|")).toBe("markup");
    expect(at("@if (a) { <li>| }")).toBe("markup");
    expect(at("@* note | *@")).toBe("comment");
    expect(at("@* note *@|")).toBe("markup");
    expect(at("@section S { <b>| }")).toBe("markup");
    expect(at("@model Foo|")).toBe("code");
  });

  it("tells an element closed at the caret from one still open, with only the text before it", () => {
    expect(at("@{ <p></p>|")).toBe("code");
    expect(at("@{ <p>|")).toBe("markup");
    expect(at("@foreach (var x in xs) {\n    <li>\n      span|")).toBe("markup");
    expect(at("@{\n    @:Hello\n|")).toBe("code");
    expect(at("@{\n    @:Hello|")).toBe("markup");
  });
});
