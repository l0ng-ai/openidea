import { describe, expect, it } from "vitest";
import { StreamLanguage } from "@codemirror/language";
import { highlightTree, tags } from "@lezer/highlight";
import { openideaHighlightStyle } from "./highlight";
import { typstParser } from "./typst";

const language = StreamLanguage.define(typstParser);
/** The texts of `doc` shown as `tag`. */
function shown(doc: string, tag: typeof tags.string): string[] {
  const cls = openideaHighlightStyle.style([tag])!;
  const result: string[] = [];
  highlightTree(language.parser.parse(doc), openideaHighlightStyle, (from, to, c) => {
    if (c.split(" ").includes(cls)) result.push(doc.slice(from, to));
  });
  return result;
}
const strong = (doc: string) => shown(doc, tags.strong).join("");

describe("typst", () => {
  it.each([
    "#let x = 1; text *b*",
    '#import "a.typ": b, c; *b*',
    '#import "a.typ": *; *b*',
    "#set text(red) if x == 1; *b*",
    "#if a [b] *b*",
    "#if a == 1 and not b.c(2) [b] else [c] text *b*",
    "#if a { 1 } else if b { 2 } else { 3 } *b*",
    "#for (k, v) in x.pairs() [a] *b*",
    "#while x < 3 { x += 1 } *b*",
    "#context [a] *b*",
    "#context x.get().y *b*",
    "#break *b*",
    '#for x in y { (x,) }.map(str).join(", ") *b*',
    "#if a [b][c] *b*",
    "#if a [b] .c *b*",
    "#if a /* c */[b] else [c] *b*",
    "#for x in y /* c\nd */[a] *b*",
    "#context set text(red) if x; *b*",
    "#5.signum() *b*",
    "[#let x = 1] *b*",
    "#box[#show: it => [a]] *b*",
    "#{ 1 }.a *b*",
    "#[a].b(1) *b*",
    '#"abc".len() *b*',
    "$ #if a [b] else [c] $ *b*",
  ])("reads what follows the embedded code as markup: %s", (doc) => {
    expect(strong(doc)).toBe("*b*");
  });

  it.each([
    "#let x = a *b*c",
    "#let x = [a] *b*c",
    "#let x = if a [b] else [c] *b*c",
    "#show heading: it => it.body *b*c",
    "#set text(red) if x *b*c",
    "#return a *b*c",
    "#show: set text(red) if x *b*c",
    "#context let x = a *b*c",
    "#let x = 5.signum() *b*c",
    '#let x = a . b("s") *b*c',
    "#let x = if a { b }.len() *b*c",
    "#let x = (\n  a *b*c\n)",
  ])("keeps reading operators as code: %s", (doc) => {
    expect(strong(doc)).toBe("");
  });

  it("does not take a word after a body for a keyword", () => {
    expect(shown("#if a [b] else [c] else, if not", tags.keyword)).not.toContain("not");
    expect(shown("#for x in y [a] else", tags.keyword)).not.toContain("else");
  });

  it("colors embedded numbers", () => {
    expect(shown("#3pt and #1.5em, #50% 7", tags.number)).toEqual(["#3pt", "#1.5em", "#50%"]);
  });

  it("colors the condition of a show-set rule", () => {
    const doc = '#show heading: set text(red) if x == "a"';
    expect(shown(doc, tags.keyword)).toContain("if");
    expect(shown(doc, tags.string)).toEqual(['"a"']);
  });

  it("reads raw text of one backtick over several lines", () => {
    const doc = "#box(`a\nb`)\n\nIt *b* is 3";
    expect(shown(doc, tags.monospace)).toEqual(["`a", "b`"]);
    expect(strong(doc)).toBe("*b*");
    expect(shown(doc, tags.number)).toEqual([]);
  });

  it("reads raw text in code up to its closing fence", () => {
    const doc = '#let x = ```py\nprint("a)\n```.text; *b*\n*c*';
    expect(strong(doc)).toBe("*b**c*");
    expect(shown(doc, tags.string)).not.toContain('"a)');
  });

  it("ends a statement with the line its comment is closed on", () => {
    expect(strong("#let x = 1 /* a\nb */\n*b*")).toBe("*b*");
  });
});
