// @vitest-environment node
import { describe, expect, it } from "vitest";
import { highlightTree, tagHighlighter, tags as t } from "@lezer/highlight";
import { asciidocLanguage } from "./asciidoc";

const highlighter = tagHighlighter([
  { tag: t.heading, class: "heading" },
  { tag: t.attributeName, class: "attribute" },
  { tag: t.meta, class: "meta" },
  { tag: t.monospace, class: "monospace" },
  { tag: t.strong, class: "strong" },
  { tag: t.emphasis, class: "emphasis" },
  { tag: t.link, class: "link" },
  { tag: t.comment, class: "comment" },
]);

/** The highlighted parts of `lines`, as `style: text`. */
function styles(...lines: string[]): string[] {
  const doc = lines.join("\n");
  const out: string[] = [];
  highlightTree(asciidocLanguage.parser.parse(doc), highlighter, (from, to, style) => {
    out.push(`${style}: ${doc.slice(from, to)}`);
  });
  return out;
}

describe("AsciiDoc inline formatting", () => {
  it("does not take a list marker for the start of bold text", () => {
    expect(styles("* Press *Run* to start")).toEqual(["strong: *Run*"]);
    expect(styles("** Press *Run* to start")).toEqual(["strong: *Run*"]);
    expect(styles("  * Press *Run* or *Stop*")).toEqual(["strong: *Run*", "strong: *Stop*"]);
    expect(styles("* one", "* two")).toEqual([]);
    expect(styles("*bold* starts the line")).toEqual(["strong: *bold*"]);
  });

  it("does not take a checklist box for the start of bold text", () => {
    expect(styles("* [*] ship *now*", "* [ ] test *later*")).toEqual(["strong: *now*", "strong: *later*"]);
  });

  it("leaves marks inside words plain", () => {
    expect(styles("set max_pool_size and 2*3*4")).toEqual([]);
    expect(styles("include::parts/first_run_guide.adoc[]", "image::main_window_dark.png[]")).toEqual([]);
    expect(styles("имя_поля_таблицы")).toEqual([]);
    expect(styles("_snake_case_ and (_this_), *that*.")).toEqual([
      "emphasis: _snake_case_",
      "emphasis: _this_",
      "strong: *that*",
    ]);
  });

  it("formats part of a word between double marks", () => {
    expect(styles("**un**real __re__run ``get``ter")).toEqual([
      "strong: **un**",
      "emphasis: __re__",
      "monospace: ``get``",
    ]);
  });

  it("leaves escaped marks and curved quotes plain", () => {
    expect(styles("\\*not bold* \\_nor this_ \"`quoted`\" '`too`'")).toEqual([]);
    expect(styles("Call \\\\__init__ and then __del__ now")).toEqual(["emphasis: __del__"]);
    expect(styles("\"`He said '`hi.`' ok.`\" and `code`")).toEqual(["monospace: `code`"]);
    expect(styles('He said "`Hello *you*!`" and ran `code`')).toEqual(["strong: *you*", "monospace: `code`"]);
  });

  it("needs text next to the marks", () => {
    expect(styles("a * b * c", "a _ b _ c")).toEqual([]);
  });
});

describe("AsciiDoc blocks", () => {
  it.each(["----", "------", "....", "......", "++++", "+++++"])("keeps the content of a %s block verbatim", (line) => {
    expect(styles(line, "== not a *title*", "", "// kept", line, "*bold*")).toEqual([
      `meta: ${line}`,
      "monospace: == not a *title*",
      "monospace: // kept",
      `meta: ${line}`,
      "strong: *bold*",
    ]);
  });

  it("ends a block only at a delimiter of the same length", () => {
    expect(styles("-----", "----", "-----", "*bold*")).toEqual([
      "meta: -----",
      "monospace: ----",
      "meta: -----",
      "strong: *bold*",
    ]);
  });

  it.each(["```ruby", "``` ruby", "```ruby, linenums"])("reads a code block fenced by %s", (fence) => {
    expect(styles(fence, "a_b_c = 1 # *x*", "```", "*bold*")).toEqual([
      `meta: ${fence}`,
      "monospace: a_b_c = 1 # *x*",
      "meta: ```",
      "strong: *bold*",
    ]);
  });

  it("reads a comment block", () => {
    expect(styles("////", "== Draft", "*bold*", "////", "*bold*")).toEqual([
      "comment: ////",
      "comment: == Draft",
      "comment: *bold*",
      "comment: ////",
      "strong: *bold*",
    ]);
  });

  it.each(["____", "====", "****", "--", "|==="])("formats the content of a %s block", (line) => {
    expect(styles(line, "Some *bold* text", line)).toEqual([`meta: ${line}`, "strong: *bold*", `meta: ${line}`]);
  });

  it("reads the attributes of a document header after the author", () => {
    expect(styles("= Guide", "Ann Lee <ann@example.com>", ":toc: left", ":!sectnums:")).toEqual([
      "heading: = Guide",
      "attribute: :toc: left",
      "attribute: :!sectnums:",
    ]);
  });

  it("does not take the underline of a title for a block", () => {
    expect(styles("Usage", "-----", "Some *bold* text")).toEqual(["heading: -----", "strong: *bold*"]);
    expect(styles("[[usage]]", "Usage", "-----", "*bold*")).toEqual(["heading: -----", "strong: *bold*"]);
    expect(styles("ifdef::man[]", "Usage", "-----", "*bold*")).toEqual(["heading: -----", "strong: *bold*"]);
  });

  it.each(["image::logo.png[]", "toc::[]", "'''", "<<<", ":!toc:", "Intro text.\n[[usage]]"])(
    "finds a title right after %j",
    (before) => {
      expect(styles(before, "Usage", "-----", "*bold*").slice(-2)).toEqual(["heading: -----", "strong: *bold*"]);
    },
  );

  it("takes a list item for a title only outside a list", () => {
    expect(styles("1. Intro", "--------", "*bold*")).toEqual(["heading: --------", "strong: *bold*"]);
    expect(styles("* one", "", "* ab", "----", "*x*", "----")).toEqual(["meta: ----", "monospace: *x*", "meta: ----"]);
  });

  it.each([
    ["-a:: all", "", "-v::"],
    ["a. one", "", "b. x"],
    ["<1> one", "", "* ab"],
    ["* one", "+", "====", "text", "====", "* ab"],
    ["* one", "+", "----", "q", "----", "+", "text", "", "* ab"],
    ["* Item", "+", "[.lead]", "Run:"],
    ["* one", "", "  ab"],
    ["## ab"],
    ["Some text", ":foo: bar", "Run:"],
    ["/// c", "Run:"],
  ])("opens a block after %j %j %j", (...before) => {
    expect(styles(...before, "----", "*x*", "----").slice(-3)).toEqual(["meta: ----", "monospace: *x*", "meta: ----"]);
  });

  it.each([
    ["* one", "", "== Section", "", "1. Intro"],
    ["* one", "", "[[intro]]", "1. Intro"],
    ["Text", "- dash", "", "1. Intro"],
    ["___", "1. Intro"],
    ["* * *", "", "1. Intro"],
    [":d: foo \\", "bar", "1. Intro"],
  ])("finds a title after %j %j %j", (...before) => {
    expect(styles(...before, "--------", "*b*").slice(-2)).toEqual(["heading: --------", "strong: *b*"]);
  });

  it("opens a block after text it doesn't underline", () => {
    const block = ["meta: ----", "monospace: *x*", "meta: ----"];
    expect(styles("Run this command:", "----", "*x*", "----")).toEqual(block);
    expect(styles("Two lines", "Run:", "----", "*x*", "----")).toEqual(block);
    expect(styles(".Run", "----", "*x*", "----")).toEqual(block);
    expect(styles("* Item", "+", "Run:", "----", "*x*", "----")).toEqual(block);
    expect(styles("Run:", "", "----", "*x*", "----")).toEqual(block);
  });

  it("has no titles inside another block", () => {
    expect(styles("====", "Run:", "----", "*x*", "----", "====")).toEqual([
      "meta: ====",
      "meta: ----",
      "monospace: *x*",
      "meta: ----",
      "meta: ====",
    ]);
  });
});
