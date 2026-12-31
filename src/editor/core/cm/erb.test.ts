import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { completedSyntaxTree } from "@/test/syntax";
import { classHighlighter, highlightTree } from "@lezer/highlight";
import { findLanguageDescription, loadSupport } from "./languages";

async function tokens(source: string) {
  const desc = findLanguageDescription("ERB", "show.html.erb")!;
  const support = await loadSupport(desc);
  const state = EditorState.create({ doc: source, extensions: [support!] });
  const result: { text: string; style: string }[] = [];
  highlightTree(completedSyntaxTree(state), classHighlighter, (from, to, style) =>
    result.push({ text: source.slice(from, to), style }),
  );
  return result;
}

describe("ERB mode", () => {
  it("highlights HTML outside and Ruby inside the tags", async () => {
    const out = await tokens('<div class="x"><%= user.name if user %></div>\n<%# note %>\n<% 42 %>');
    expect(out).toContainEqual(expect.objectContaining({ text: "div", style: "tok-typeName" }));
    expect(out).toContainEqual(expect.objectContaining({ text: "if", style: "tok-keyword" }));
    expect(out).toContainEqual(expect.objectContaining({ text: "42", style: "tok-number" }));
    expect(out).toContainEqual(expect.objectContaining({ text: "<%# note %>", style: "tok-comment" }));
    expect(out.filter((t) => t.text === "<%=" || t.text === "%>")).toHaveLength(3);
  });

  it("keeps Ruby state across lines", async () => {
    const out = await tokens('<% s = "a\n<p>" %><p>');
    expect(out.filter((t) => t.text === "p")).toHaveLength(1);
  });

  it("reads a comment to its delimiter across lines", async () => {
    const out = await tokens("<%# locals:\n\n  don't <b>show</b> if 1\n-%><i>x</i>\n<% 42 %>");
    expect(out.filter((t) => t.style === "tok-comment").map((t) => t.text)).toEqual([
      "<%# locals:",
      "  don't <b>show</b> if 1",
      "-%>",
    ]);
    expect(out.filter((t) => t.style === "tok-typeName").map((t) => t.text)).toEqual(["i", "i"]);
    expect(out).toContainEqual({ text: "42", style: "tok-number" });
  });

  it("closes a comment at the first delimiter", async () => {
    const out = await tokens("<%#%><b>\n<%# a <% if %><i>");
    expect(out.filter((t) => t.style === "tok-comment").map((t) => t.text)).toEqual(["<%#%>", "<%# a <% if %>"]);
    expect(out.filter((t) => t.style === "tok-typeName").map((t) => t.text)).toEqual(["b", "i"]);
  });

  it("reads <%% as a literal delimiter, not as Ruby", async () => {
    // From a Rails scaffold template: only the inner tag runs.
    const out = await tokens("<%%= form_with(model: <%= if 42 %>) do |form| %>\n<b>if</b>");
    expect(out.filter((t) => t.style === "tok-string2").map((t) => t.text)).toEqual(["<%%", "%>"]);
    expect(out.filter((t) => t.style === "tok-keyword").map((t) => t.text)).toEqual(["if"]);
    expect(out.filter((t) => t.text === "<%=" || t.text === "%>")).toHaveLength(3);
    expect(out.filter((t) => t.style === "tok-typeName").map((t) => t.text)).toEqual(["b", "b"]);
  });

  it("keeps an attribute value open around <%%", async () => {
    const out = await tokens('<a title="<%%= if %>" id="x">if</a>');
    expect(out.filter((t) => t.style === "tok-keyword")).toEqual([]);
    expect(out).toContainEqual({ text: '"x"', style: "tok-string" });
    expect(out.filter((t) => t.style === "tok-typeName").map((t) => t.text)).toEqual(["a", "a"]);
  });

  it.each([
    ["in a tag", '<div <%%= attrs %> id="x">if</div>'],
    ["with quotes and a bracket in a value", '<div title="<%%= t("a>b") %>" id="x">if</div>'],
    ["with operators", '<%% if a && b <c %><div id="x">if</div>'],
    ["across lines", '<%% x <<\n\n  y -%><div id="x">if</div>'],
  ])("leaves the markup after a literal tag alone: %s", async (_, source) => {
    const out = await tokens(source);
    expect(out.filter((t) => t.style === "tok-typeName").map((t) => t.text)).toEqual(["div", "div"]);
    expect(out).toContainEqual({ text: '"x"', style: "tok-string" });
    expect(out.filter((t) => t.style === "tok-invalid" || t.style === "tok-keyword")).toEqual([]);
  });

  it("does not take an empty tag for a literal one", async () => {
    const out = await tokens("<%%><b>x</b>\n<% 42 %>");
    expect(out.filter((t) => t.style === "tok-typeName").map((t) => t.text)).toEqual(["b", "b"]);
    expect(out.filter((t) => t.style === "tok-string2")).toEqual([]);
    expect(out).toContainEqual({ text: "42", style: "tok-number" });
  });
});
