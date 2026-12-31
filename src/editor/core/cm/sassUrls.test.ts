import { describe, expect, it } from "vitest";
import { TreeFragment, type Tree } from "@lezer/common";
import { findLanguageDescription, loadSupport } from "./languages";

async function parserFor(path: string) {
  return (await loadSupport(findLanguageDescription(null, path)!))!.language.parser;
}

/** The comments and the unquoted `url(…)` contents of `tree`, and "error" for each parse error. */
function read(tree: Tree, code: string): string[] {
  const found: string[] = [];
  tree.iterate({
    enter: (node) => {
      if (node.type.isError) found.push("error");
      else if (/^(Line)?Comment$|^ParenthesizedContent$/.test(node.name))
        found.push(`${node.name} ${code.slice(node.from, node.to)}`);
    },
  });
  return found;
}

const parse = async (path: string, code: string) => read((await parserFor(path)).parse(code), code);

describe("unquoted url() in Sass", () => {
  // Each as Dart Sass 2.3 compiles it.
  it.each([
    ["a protocol-relative address", "//cdn.example.com/a.png"],
    ["a font import's address", "//fonts.example.com/css?family=A:400,700|B+C"],
    ["an address starting like a block comment", "/*x*/a.png"],
    ["an escaped quote", "//cdn.example.com/it\\'s.png"],
    ["an interpolated host", "//#{$host}/a.png"],
    ["a call in an interpolation", '//#{map.get($hosts, "a)b")}/a.png'],
    ["an escaped parenthesis", "//cdn.example.com/a\\).png"],
  ])("reads %s as an address", async (_, url) => {
    const code = `.a { background: url(${url}); color: red; }\n.b { top: 0; } // end\n`;
    expect(await parse("/p/a.scss", code)).toEqual([`ParenthesizedContent ${url}`, "LineComment // end"]);
  });

  it("allows spaces around the address", async () => {
    const code = ".a { background: url( //cdn.example.com/a.png ); }\n";
    expect(await parse("/p/a.scss", code)).toEqual(["ParenthesizedContent //cdn.example.com/a.png "]);
  });

  it("reads @import url(//…)", async () => {
    const code = "@import url(//fonts.example.com/css);\n.b { top: 0; }\n";
    expect(await parse("/p/a.scss", code)).toEqual(["ParenthesizedContent //fonts.example.com/css"]);
  });

  it("reads the indented syntax", async () => {
    const code = ".a\n  background: url(//cdn.example.com/a.png)\n  color: red\n// end\n";
    expect(await parse("/p/a.sass", code)).toEqual([
      "ParenthesizedContent //cdn.example.com/a.png",
      "LineComment // end",
    ]);
  });

  it.each([
    ["Vue", "/p/a.vue"],
    ["Svelte", "/p/a.svelte"],
  ])("reads <style lang=scss> in %s", async (_, path) => {
    const code = '<style lang="scss">\n.a { background: url(//cdn.example.com/a.png); }\n</style>\n';
    const parser = await parserFor(path);
    const tree = parser.parse(code);
    const node = tree.resolveInner(code.indexOf("cdn"), 1);
    expect(node.name).toBe("ParenthesizedContent");
  });

  it.each([
    ["before a quoted address", 'url(/* c */ "a.png")', ["Comment /* c */"]],
    ["on the line above a quoted address", 'url(// c\n"a.png")', ["LineComment // c"]],
    ["after another comment", "url(/* a */ /*b*/)", ["Comment /* a */", "Comment /*b*/"]],
    ["before a variable", "url(/*c*/$x)", ["Comment /*c*/", "ParenthesizedContent $x"]],
    ["with parentheses", 'url(// see (c)\n"a.png")', ["LineComment // see (c)"]],
    ["after a quoted address", 'url("a.png" /* c */)', ["Comment /* c */"]],
    ["in another function", "foo(//c\n1)", ["LineComment //c"]],
    ["in a value", "1 /*c*/", ["Comment /*c*/"]],
  ])("keeps a comment %s", async (_, value, expected) => {
    expect(await parse("/p/a.scss", `.a { b: ${value}; color: red; }\n`)).toEqual(expected);
  });

  it("limits an address without its closing parenthesis to its line", async () => {
    const code = ".a {\n  b: url(//cdn.example.com/a.png;\n  color: red;\n}\n";
    expect(await parse("/p/a.scss", code)).toContain("LineComment //cdn.example.com/a.png;");
  });

  it("reads the same after an edit as from scratch", async () => {
    const parser = await parserFor("/p/a.scss");
    const rest = `.c { color: red; } // ${"x".repeat(40)}\n`.repeat(40);
    const steps = ["foo(//cdn.example.com/a.png)", "url(//cdn.example.com/a.png", "url(//cdn.example.com/a.png)"];
    const docs = steps.map((value) => `${rest}.a { b: ${value}; }\n${rest}`);
    let tree = parser.parse(docs[0]!);
    for (let i = 1; i < docs.length; i++) {
      const change = {
        fromA: rest.length,
        toA: docs[i - 1]!.length - rest.length,
        fromB: rest.length,
        toB: docs[i]!.length - rest.length,
      };
      tree = parser.parse(docs[i]!, TreeFragment.applyChanges(TreeFragment.addTree(tree), [change]));
      expect(read(tree, docs[i]!)).toEqual(read(parser.parse(docs[i]!), docs[i]!));
    }
  });
});
