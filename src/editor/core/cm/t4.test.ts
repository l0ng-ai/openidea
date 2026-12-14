import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { completedSyntaxTree } from "@/test/syntax";
import { classHighlighter, highlightTree } from "@lezer/highlight";
import { findLanguageDescription, loadSupport } from "./languages";

async function tokens(source: string, file = "Model.tt") {
  const desc = findLanguageDescription("T4", file)!;
  const support = await loadSupport(desc);
  const state = EditorState.create({ doc: source, extensions: [support!] });
  const result: { text: string; style: string }[] = [];
  highlightTree(completedSyntaxTree(state), classHighlighter, (from, to, style) =>
    result.push({ text: source.slice(from, to), style }),
  );
  return result;
}

describe("T4 mode", () => {
  it("is picked for .tt and .ttinclude", () => {
    expect(findLanguageDescription("T4", "Model.tt")?.name).toBe("T4");
    expect(findLanguageDescription("T4", "Shared.ttinclude")?.name).toBe("T4");
  });

  it("leaves the text outside the blocks plain and highlights C# inside", async () => {
    const out = await tokens("public class if 42\n<# foreach (var x in items) { #>\nint <#= x.Name #>;\n<# } #>\n");
    expect(out.find((t) => t.text === "public")).toBeUndefined();
    expect(out).toContainEqual(expect.objectContaining({ text: "foreach", style: "tok-keyword" }));
    expect(out.filter((t) => t.text === "<#" || t.text === "#>")).toHaveLength(5);
    expect(out.filter((t) => t.text === "<#=")).toHaveLength(1);
  });

  it("highlights directive names, attribute names and values", async () => {
    const out = await tokens('<#@ template language="C#" hostspecific="true" #>\n<#@ output extension=".cs" #>');
    expect(out).toContainEqual(expect.objectContaining({ text: "template", style: "tok-keyword" }));
    expect(out).toContainEqual(expect.objectContaining({ text: "language", style: "tok-propertyName" }));
    expect(out).toContainEqual(expect.objectContaining({ text: '".cs"', style: "tok-string" }));
  });

  it("highlights class feature blocks and keeps C# state across lines", async () => {
    const out = await tokens('<#+\nstring Name() { return "a\nb"; }\n#>if');
    expect(out).toContainEqual(expect.objectContaining({ text: "return", style: "tok-keyword" }));
    expect(out.filter((t) => t.text === "if")).toHaveLength(0);
  });
});
