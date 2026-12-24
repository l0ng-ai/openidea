import { ensureSyntaxTree, foldable } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import { GHERKIN_DIALECTS } from "@/platform/gherkinDialects";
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

  it.each([
    ["Russian", "# language: ru\nФункциональность: a\n  Предыстория:\n    Дано b\n  Сценарий: c\n    Затем d"],
    ["Dutch", "# language: nl\nFunctionaliteit: a\n  Achtergrond:\n    Gegeven b\n  Scenario: c\n    Wanneer d"],
    ["German, named by its first keyword only", "Funktionalität: a\n  Hintergrund:\n    Angenommen b\n  Regel: c"],
  ])("colors the keywords of %s", (_, doc) => {
    const lines = doc.split("\n").filter((l) => !l.startsWith("#"));
    expect(tokens(doc).filter((t) => t.startsWith("keyword"))).toEqual(
      lines.map((l) => `keyword:${/^\s*(.*?:|\S+)/.exec(l)![1]}`),
    );
  });

  it("colors every keyword of every language", () => {
    for (const [code, d] of Object.entries(GHERKIN_DIALECTS)) {
      const steps = [d.given, d.when, d.then, d.and, d.but].flat();
      const lines = [
        ...d.features.map((k) => `${k}:`),
        ...d.backgrounds.flatMap((k) => [`${d.rules[0]}:`, `${k}:`]),
        ...[...d.rules, ...d.scenarios, ...d.outlines].map((k) => `${k}:`),
        ...steps,
        ...d.examples.map((k) => `${k}:`),
        steps[0]!,
      ];
      const found = tokens(`# language: ${code}\n${lines.map((l) => `${l}1`).join("\n")}`);
      expect([code, found.slice(1)]).toEqual([code, lines.map((l) => `keyword:${l.trim()}`)]);
    }
  });

  it("tells a French Exemple, a scenario, from its Exemples", () => {
    const doc = `# language: fr
Fonctionnalité: a
  Exemple: b
    Sachant que c
  Plan du scénario: d <x>
    Étant donné qu'<x>
    Exemples:
      | x |`;
    expect(tokens(doc).slice(1)).toEqual([
      "keyword:Fonctionnalité:",
      "keyword:Exemple:",
      "keyword:Sachant que",
      "keyword:Plan du scénario:",
      "variableName:<x>",
      "keyword:Étant donné qu'",
      "variableName:<x>",
      "keyword:Exemples:",
      "bracket:|",
      "heading:x",
      "bracket:|",
    ]);
  });

  it("does not take a description or another language's step for a step", () => {
    const ru = "# language: ru\nФункция: a\n  Затем b\n  Сценарий: c\n    Затем d";
    expect(tokens(ru).slice(1)).toEqual(["keyword:Функция:", "keyword:Сценарий:", "keyword:Затем"]);
    expect(tokens("Feature: a\n  Scenario: b\n    In order to c\n    Wanneer d\n    Given e")).toEqual([
      "keyword:Feature:",
      "keyword:Scenario:",
      "keyword:Given",
    ]);
  });

  it("leaves a Rule's description and a Scenario's Background: line as text", () => {
    const doc = `Feature: a
  Rule: b
    When a user pays, we ship
    Scenario: c
      Context: d
      Background: e
      Given f`;
    expect(tokens(doc)).toEqual(["keyword:Feature:", "keyword:Rule:", "keyword:Scenario:", "keyword:Given"]);
  });

  it.each(["Example", "Scenario"])("colors the steps of a text that starts at %s:", (keyword) => {
    // The editor parses from the viewport after a jump far down a large file.
    expect(tokens(`  ${keyword}: a\n    Given b`)).toEqual([`keyword:${keyword}:`, "keyword:Given"]);
  });

  it("falls back to the keywords of any language when # language names none", () => {
    for (const code of ["xx", "constructor"])
      expect(tokens(`# language: ${code}\nFeature: a\n  Scenario: b\n    Given c`).slice(1)).toEqual([
        "keyword:Feature:",
        "keyword:Scenario:",
        "keyword:Given",
      ]);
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
