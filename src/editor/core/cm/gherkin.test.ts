import { ensureSyntaxTree, foldable } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import { gherkinSupport } from "./gherkin";

const DOC = `@smoke
Feature: Checkout
  As a shopper

  Background:
    Given a cart

  Scenario Outline: pay with <method>
    When I pay with "<method>":
      | amount |
      | 10     |
    Then I see:
      """
      Thanks
      """

    Examples:
      | method |
      | card   |
`;

describe("Gherkin", () => {
  const state = EditorState.create({ doc: DOC, extensions: gherkinSupport() });
  const foldAt = (lineText: string) => {
    const line = state.doc.line(DOC.split("\n").findIndex((l) => l.trim() === lineText) + 1);
    const r = foldable(state, line.from, line.to);
    return r ? state.doc.lineAt(r.to).text.trim() : null;
  };

  it("folds sections, step arguments and doc strings by indentation", () => {
    expect(foldAt("Feature: Checkout")).toBe("| card   |");
    expect(foldAt("Background:")).toBe("Given a cart");
    expect(foldAt("Scenario Outline: pay with <method>")).toBe("| card   |");
    expect(foldAt('When I pay with "<method>":')).toBe("| 10     |");
    expect(foldAt('"""')).toBe('"""');
    expect(foldAt("Given a cart")).toBeNull();
    expect(foldAt("@smoke")).toBeNull();
  });
});

describe("Gherkin highlighting", () => {
  /** `style:text` of every token of `doc`, trimmed. */
  const tokens = (doc: string) => {
    const state = EditorState.create({ doc, extensions: gherkinSupport() });
    const out: string[] = [];
    ensureSyntaxTree(state, doc.length, 5000)!.iterate({
      enter: (n) => {
        if (n.name !== "Document") out.push(`${n.name}:${doc.slice(n.from, n.to).trim()}`);
      },
    });
    return out;
  };

  it("colors a Rule, its Background and its Examples", () => {
    const doc = `Feature: Checkout
  Background:
    Given a cart
  Rule: Members get a discount
    Background:
      Given a member
    Example: gold
      When I pay "10"
      Then I see <total>
    @slow
    Scenario: silver
      * I pay
  Rule: Guests pay in full
    Example: guest
      Given a guest`;
    expect(tokens(doc)).toEqual([
      "keyword:Feature:",
      "keyword:Background:",
      "keyword:Given",
      "keyword:Rule:",
      "keyword:Background:",
      "keyword:Given",
      "keyword:Example:",
      "keyword:When",
      'string:"10"',
      "keyword:Then",
      "variableName:<total>",
      "tagName:@slow",
      "keyword:Scenario:",
      "keyword:*",
      "keyword:Rule:",
      "keyword:Example:",
      "keyword:Given",
    ]);
  });

  it.each([
    ["Example", "Given a cart"],
    ["Beispiel", "Wenn ich zahle"],
    ["Przykład", "Gdy place"],
    ["Příklad", "Pokud platim"],
  ])("colors %s: and its steps without a Rule", (keyword, step) => {
    expect(tokens(`Feature: a\n  ${keyword}: b\n    ${step}`)).toEqual([
      "keyword:Feature:",
      `keyword:${keyword}:`,
      `keyword:${step.split(" ")[0]}`,
    ]);
  });

  it.each(["Regel", "Règle", "Regla de negocio", "Правило", "ルール", "规则"])(
    "colors the rule keyword %s",
    (keyword) => {
      expect(tokens(`Feature: a\n  ${keyword}: b\n    Scenario: c\n      Given d`)).toEqual([
        "keyword:Feature:",
        `keyword:${keyword}:`,
        "keyword:Scenario:",
        "keyword:Given",
      ]);
    },
  );

  it("colors only a keyword that opens its line and ends with a colon", () => {
    const doc = `Feature: a
  Rule of thumb
  The Rule: none
  Scenario: Example: b
    Given a Rule: c
    Rules: d`;
    expect(tokens(doc)).toEqual(["keyword:Feature:", "keyword:Scenario:", "keyword:Given"]);
  });

  it("starts a Rule or an Example after a table", () => {
    const doc = "Feature: a\n  Example: b\n    Given c\n      | d |\n  Rule: e\n    Example: f\n      Given g";
    expect(tokens(doc).filter((t) => t.startsWith("keyword"))).toEqual([
      "keyword:Feature:",
      "keyword:Example:",
      "keyword:Given",
      "keyword:Rule:",
      "keyword:Example:",
      "keyword:Given",
    ]);
  });

  it("reads a doc string in backticks as one string", () => {
    const doc = `Feature: a
  Scenario: b
    Given c
      \`\`\`json
      Rule: "d"

      # e
      """
      Given f
      \`\`\`
    When g`;
    expect(tokens(doc)).toEqual([
      "keyword:Feature:",
      "keyword:Scenario:",
      "keyword:Given",
      "string:```json",
      'string:Rule: "d"',
      "string:# e",
      'string:"""',
      "string:Given f",
      "string:```",
      "keyword:When",
    ]);
  });

  it("keeps keywords and backticks inside a quoted doc string as text", () => {
    const doc = `Feature: a
  Scenario: b
    Given c
      """
      Rule: d
      \`\`\`
      Example: e
      """
    When f`;
    expect(tokens(doc)).toEqual([
      "keyword:Feature:",
      "keyword:Scenario:",
      "keyword:Given",
      'string:"""',
      "string:Rule: d",
      "string:```",
      "string:Example: e",
      'string:"""',
      "keyword:When",
    ]);
  });

  it("keeps coloring steps below a Background keyword the legacy mode lacks", () => {
    const doc = `Funktionalität: a
  Regel: b
    Szenario: c
      Wenn d
  Regel: e
    Hintergrund:
      Angenommen f`;
    expect(tokens(doc).slice(-2)).toEqual(["keyword:Regel:", "keyword:Angenommen"]);
  });

  it("keeps the table of Examples whose description has a backtick fence", () => {
    const doc = `Feature: a
  Scenario Outline: b
    Given <x>
    Examples: c
      \`\`\`
      note
      \`\`\`
      | x |`;
    const found = tokens(doc);
    expect(found).not.toContain("string:```");
    expect(found.slice(found.indexOf("keyword:Examples:") + 1)).toEqual(["bracket:|", "heading:x", "bracket:|"]);
  });

  it("reads a line of many spaces in linear time", () => {
    // Each keyword pattern once retried from every space: seconds for this line.
    const started = performance.now();
    tokens(`Feature: a\n${" ".repeat(40_000)}b`);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it("does not open a doc string in a description", () => {
    expect(tokens("Feature: a\n  ```\n  Scenario: b\n    Given c")).toEqual([
      "keyword:Feature:",
      "keyword:Scenario:",
      "keyword:Given",
    ]);
  });
});
