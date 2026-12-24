import { readFileSync } from "node:fs";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { highlightingFor, syntaxHighlighting } from "@codemirror/language";
import { tags as t } from "@lezer/highlight";
import { completedSyntaxState } from "@/test/syntax";
import { openideaHighlightStyle } from "./highlight";
import { findLanguageDescription, loadSupport } from "./languages";
import { jsConstantRanges } from "./jsConstants";
import { renderLineContent } from "./renderLineContent";
import { _setSchemeSource, resolvedSchemeTokens, schemeCss } from "@/platform/colorScheme";
import { parseIcls } from "@/platform/icls";

const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((view) => view.destroy()));
beforeAll(() => _setSchemeSource(readFileSync("src/styles/tokens.css", "utf8")));

const stateFor = async (mode: string, path: string, doc: string) => {
  const support = await loadSupport(findLanguageDescription(mode, path)!);
  return completedSyntaxState(
    EditorState.create({ doc, extensions: [support!, syntaxHighlighting(openideaHighlightStyle)] }),
  );
};

describe("JavaScript and TypeScript constants", () => {
  it("finds the bindings of const declarations and for-of heads, not let, var or parameters", async () => {
    const doc = [
      "export const PRIVATE_CLUB_BENEFIT_GRANT_CONFIG_X = 1;",
      "const { a = (x) => x, b: { c, d: [e, ...f] }, ...rest } = obj;",
      "const [g = [1], ...tail] = arr;",
      "let L = 1, M = 2; var V = 3;",
      "function fn(param) { const local = 1; }",
      "const init = (() => { const inner = 2; return inner; })();",
      "const arrow = (p, q = 1) => p + q;",
      "const named = function innerFn(a) {};",
      "for (const item of items) {}",
      "for (const key in obj) {}",
      "for (const [k, v] of entries) {}",
      "for (const i = 0; i < 1; i++) {}",
      "declare const DC: number;",
      "const enum CE { A }",
      "using resource = acquire();",
    ].join("\n");
    const state = EditorState.create({
      doc,
      extensions: [(await loadSupport(findLanguageDescription("TypeScript", "/p/a.ts")!))!],
    });
    const completed = completedSyntaxState(state);
    expect(jsConstantRanges(completed, 0, doc.length).map((r) => doc.slice(r.from, r.to))).toEqual([
      "PRIVATE_CLUB_BENEFIT_GRANT_CONFIG_X",
      "a",
      "c",
      "e",
      "f",
      "rest",
      "g",
      "tail",
      "local",
      "init",
      "inner",
      "arrow",
      "named",
      "item",
      "key",
      "k",
      "v",
      "i",
      "DC",
    ]);
  });

  it("styles const bindings with the constant class and leaves let/var names variable", async () => {
    const doc = [
      "export const FOO_BAR = 1;",
      "const { a: alias, ...rest } = obj;",
      "let mutable = 2;",
      "var legacy = 3;",
      "function fn(param) { const local = param; }",
    ].join("\n");
    await Promise.all(
      (
        [
          ["TypeScript", "/p/a.ts"],
          ["JavaScript", "/p/a.js"],
          ["TSX", "/p/a.tsx"],
          ["JSX", "/p/a.jsx"],
        ] as const
      ).map(async ([mode, path]) => {
        const state = await stateFor(mode, path, doc);
        const view = new EditorView({ parent: document.body, state });
        views.push(view);
        const constant = highlightingFor(view.state, [t.constant(t.variableName)])!;
        const variable = highlightingFor(view.state, [t.variableName])!;
        const texts = (cls: string) =>
          [...view.contentDOM.querySelectorAll(`.${CSS.escape(cls)}`)].map((el) => el.textContent);
        expect(texts(constant), mode).toEqual(["FOO_BAR", "alias", "rest", "local"]);
        // The syntax highlighter still wraps the variable class; the inner constant mark is shown.
        const visibleVariable = [...view.contentDOM.querySelectorAll(`.${CSS.escape(variable)}`)]
          .filter((el) => !el.querySelector(`.${CSS.escape(constant)}`))
          .map((el) => el.textContent);
        expect(visibleVariable, mode).toEqual(expect.arrayContaining(["mutable", "legacy", "param"]));
        expect(visibleVariable, mode).not.toContain("FOO_BAR");
      }),
    );
  });

  it("uses the constant class in line previews too", async () => {
    const state = await stateFor("TypeScript", "/p/a.ts", "const FOO_BAR = 1;\nlet other = 2;\n");
    const line = document.createElement("span");
    renderLineContent(state, 1, line);
    const constant = highlightingFor(state, [t.constant(t.variableName)])!;
    expect(line.querySelector(`.${CSS.escape(constant)}`)?.textContent).toBe("FOO_BAR");
  });

  it("resolves the constant foreground from the active scheme and leaves other token types alone", async () => {
    const { scheme } = parseIcls(`<scheme name="Constants" parent_scheme="Darcula"><attributes>
      <option name="DEFAULT_CONSTANT"><value>
        <option name="FOREGROUND" value="9876aa"/><option name="FONT_TYPE" value="2"/>
      </value></option>
      <option name="DEFAULT_KEYWORD"><value><option name="FOREGROUND" value="cc7832"/></value></option>
      </attributes></scheme>`);
    const customs = { "custom-constants": scheme };
    const tokens = resolvedSchemeTokens("custom-constants", customs);
    expect(tokens.get("--syn-constant")).toBe("#9876aa");
    expect(tokens.get("--syn-keyword")).toBe("#cc7832");
    expect(tokens.get("--syn-variable")).not.toBe(tokens.get("--syn-constant"));
    const css = schemeCss("custom-constants", undefined, null, customs);
    expect(css).toContain("--syn-constant: #9876aa !important");

    const edited = schemeCss(
      "custom-constants",
      { "custom-constants": { constant: { foreground: "#123456" } } },
      null,
      customs,
    );
    expect(edited).toContain("--syn-constant: #123456 !important");
    expect(edited).not.toContain("--syn-keyword: #123456");
    expect(edited).not.toContain("--syn-variable: #123456");
    expect(edited).not.toContain("--syn-number: #123456");

    // The JavaScript and TypeScript page's own Constant attribute scopes the same token there.
    const scoped = schemeCss("dark", { dark: { "javascript.constant": { foreground: "#abcdef" } } }, null);
    expect(scoped).toContain('data-language="TypeScript"');
    expect(scoped).toContain("--syn-constant: #abcdef !important");
    expect(scoped).not.toMatch(/:root \{[^}]*--syn-constant: #abcdef/);
  });

  it("keeps Go nil, true and false on the keyword colour, not the identifier colour", async () => {
    const state = await stateFor("Go", "/p/main.go", "package main\nfunc f() { x := nil; y := true; z := false }\n");
    const view = new EditorView({ parent: document.body, state });
    views.push(view);
    const literal = highlightingFor(view.state, [t.null])!;
    const variable = highlightingFor(view.state, [t.variableName])!;
    expect(literal).toBe(highlightingFor(view.state, [t.bool]));
    expect(literal).not.toBe(variable);
    const texts = (cls: string) =>
      [...view.contentDOM.querySelectorAll(`.${CSS.escape(cls)}`)].map((el) => el.textContent);
    expect(texts(literal)).toEqual(["nil", "true", "false"]);
    expect(texts(variable)).toEqual(["x", "y", "z"]);
    const rules = openideaHighlightStyle.module?.getRules() ?? "";
    const rule = (cls: string) => rules.split("\n").find((line) => line.startsWith(`.${cls} `)) ?? "";
    expect(rule(literal)).toContain("var(--syn-keyword");
    expect(rule(variable)).not.toContain("--syn-keyword");
  });
});
