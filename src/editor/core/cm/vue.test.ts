import { describe, expect, it } from "vitest";
import { getIndentation } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { completedSyntaxState } from "@/test/syntax";
import { findLanguageDescription, loadSupport } from "./languages";
import { scriptScopes } from "./languageScope";
import { renderLineContent } from "./renderLineContent";

describe("vue language mode", () => {
  it('highlights SCSS inside <style lang="scss">', async () => {
    const desc = findLanguageDescription("Vue", "/p/a.vue")!;
    expect(desc?.name).toBe("Vue");
    const support = await loadSupport(desc);
    const src = `<template><div/></template>\n` + `<style lang="scss">\n.a { .b { color: red; } $c: 1; }\n</style>`;
    const tree = support!.language.parser.parse(src).toString();
    // SCSS-only syntax that plain CSS can't parse: a nested rule and a $-variable.
    expect(tree).toContain("SassVariableName");
    // The nested .b ruleset only parses under the Sass grammar.
    expect(tree).toMatch(/RuleSet\(ClassSelector.*RuleSet\(ClassSelector/s);
  });

  it('highlights Less inside <style lang="less">', async () => {
    const support = await loadSupport(findLanguageDescription("Vue", "/p/a.vue")!);
    const src = `<template><div/></template>\n<style lang="less">\n@c: red;\n.a { .b { color: @c; } .m(); }\n</style>`;
    const tree = support!.language.parser.parse(src).toString();
    // Less-only syntax: a top-level @-variable declaration, a mixin call and a nested rule.
    expect(tree).toContain("StyleSheet(Declaration(AtKeyword");
    expect(tree).toContain("Inclusion(ClassSelector");
    expect(tree).toMatch(/RuleSet\(ClassSelector.*RuleSet\(ClassSelector/s);
  });

  it("still parses a plain <style> block as CSS", async () => {
    const support = await loadSupport(findLanguageDescription("Vue", "/p/a.vue")!);
    const tree = support!.language.parser
      .parse(`<template><div/></template><style>.a { color: red; }</style>`)
      .toString();
    expect(tree).toContain("StyleSheet");
    expect(tree).toContain("Declaration");
    expect(tree).not.toContain("SassVariableName");
  });

  it("indents the top-level <template>'s children only, not <script setup> or <style> code", async () => {
    const support = await loadSupport(findLanguageDescription("Vue", "/p/a.vue")!);
    const doc = [
      "<template>",
      "<div>",
      "</div>",
      "</template>",
      '<script setup lang="ts">',
      "const a = 1",
      "function f() {",
      "return a",
      "}",
      "</script>",
      "<style>",
      ".a { color: red; }",
      "</style>",
    ].join("\n");
    const state = EditorState.create({ doc, extensions: [support!, EditorState.tabSize.of(2)] });
    const indent = (line: number) => getIndentation(state, state.doc.line(line).from);
    expect(indent(2)).toBe(2);
    expect(indent(6)).toBe(0);
    expect(indent(7)).toBe(0);
    expect(indent(8)).toBe(2);
    expect(indent(10)).toBe(0);
    expect(indent(12)).toBe(0);
  });

  it("scopes the <script> bodies to JavaScript's Color Scheme page, not the template or the styles (#14757)", async () => {
    const support = await loadSupport(findLanguageDescription("Vue", "/p/a.vue")!);
    const doc = [
      '<template><p @click="run()">{{ run() }}</p></template>',
      "<script>",
      "export default {};",
      "</script>",
      '<script setup lang="ts">',
      "const a = 1;",
      "</script>",
      "<style>",
      ".a { color: red; }",
      "</style>",
    ].join("\n");
    const state = completedSyntaxState(EditorState.create({ doc, extensions: [support!] }));
    const scoped = (from: number, to: number) => {
      const out: Array<[string, string]> = [];
      scriptScopes(state, [{ from, to }]).between(0, doc.length, (f, t, deco) => {
        out.push([doc.slice(f, t).trim(), deco.spec.attributes["data-language"]]);
      });
      return out;
    };
    expect(scoped(0, doc.length)).toEqual([
      ["export default {};", "JavaScript"],
      ["const a = 1;", "JavaScript"],
    ]);
    // Only what is on screen.
    expect(scoped(doc.indexOf("default"), doc.indexOf(" {};"))).toEqual([["default", "JavaScript"]]);

    // A sticky line or a fold preview of the script too.
    const preview = (line: number) => {
      const target = document.createElement("span");
      renderLineContent(state, line, target);
      return target.dataset.language;
    };
    expect([1, 3, 6, 9].map(preview)).toEqual([undefined, "JavaScript", "JavaScript", undefined]);
  });
});
