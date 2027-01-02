import { describe, expect, it } from "vitest";
import type { LiveTemplate } from "../live/model";
import { surroundEntries, surroundersFor } from "../live/surrounders";

const template = (id: string, abbrev: string): LiveTemplate => ({
  id,
  abbrev,
  group: "User",
  description: "",
  body: "$SELECTION$",
  contexts: ["java"],
});

describe("surround with entries", () => {
  it("numbers surrounders 1-9, 0, then letters", () => {
    const java = surroundersFor("java", { lines: true, inline: false });
    expect(java.length).toBeGreaterThan(10);
    const entries = surroundEntries(java, []);
    expect(entries.slice(0, 12).map((e) => e.mnemonic)).toEqual([
      "1",
      "2",
      "3",
      "4",
      "5",
      "6",
      "7",
      "8",
      "9",
      "0",
      "A",
      "B",
    ]);
  });

  it("gives templates the first abbreviation character not taken yet", () => {
    const surrounders = surroundersFor("java", { lines: true, inline: false }).slice(0, 11); // 1-9, 0, A
    const entries = surroundEntries(surrounders, [template("t1", "T"), template("t2", "at"), template("t3", "ta")]);
    expect(entries.slice(11).map((e) => [e.mnemonic, e.mnemonicIndex])).toEqual([
      ["T", 0],
      [null, null],
      [null, null],
    ]);
  });

  it("wraps Zig in its parenthesised brace syntax", () => {
    const descriptions = (lines: boolean, inline: boolean) =>
      surroundersFor("zig", { lines, inline }).map((s) => s.description);
    expect(descriptions(true, false)).toEqual(
      expect.arrayContaining(["if", "if / else", "while", "for", "defer", "test"]),
    );
    expect(surroundersFor("zig", { lines: true, inline: false })[0]!.body).toContain("if ($COND$)");
    expect(descriptions(false, true)).toEqual(["(expr)", "!(expr)"]);
  });

  it("wraps Swift in statements that compile", () => {
    const swift = surroundersFor("swift", { lines: true, inline: false });
    expect(swift.map((s) => [s.description, s.body])).toEqual([
      ["if", "if $COND$ {\n\t$SELECTION$\n}$END$"],
      ["if / else", "if $COND$ {\n\t$SELECTION$\n} else {\n\t$END$\n}"],
      ["while", "while $COND$ {\n\t$SELECTION$\n}$END$"],
      ["repeat / while", "repeat {\n\t$SELECTION$\n} while ($COND$)$END$"],
      ["do { }", "do {\n\t$SELECTION$\n}$END$"],
    ]);
    expect(surroundersFor("swift", { lines: false, inline: true }).map((s) => s.description)).toEqual([
      "(expr)",
      "!(expr)",
    ]);
  });

  it.each([
    [
      "shellscript",
      ["if", "if / else", "while", "until", "for", "function", "{ }", "( )", "# region...# endregion Comments"],
      ["$(command)"],
    ],
    [
      "lua",
      [
        "if",
        "if / else",
        "while",
        "repeat / until",
        "for",
        "for...in",
        "function",
        "do / end",
        "-- region...-- endregion Comments",
      ],
      ["(expr)", "not (expr)"],
    ],
    [
      "powershell",
      [
        "if",
        "if / else",
        "while",
        "do / while",
        "do / until",
        "for",
        "foreach",
        "try / catch",
        "try / finally",
        "try / catch / finally",
        "function",
        "#region...#endregion Comments",
      ],
      ["(expr)", "-not (expr)"],
    ],
  ])("offers the statements and expressions of %s", (language, statements, expressions) => {
    const labels = (lines: boolean) => surroundersFor(language, { lines, inline: !lines }).map((s) => s.description);
    expect(labels(true)).toEqual(statements);
    expect(labels(false)).toEqual(expressions);
  });

  it.each(["c", "cpp", "csharp", "scala", "dart", "objective-c"])("keeps do / while for %s", (language) => {
    const labels = surroundersFor(language, { lines: true, inline: false }).map((s) => s.description);
    expect(labels).toEqual(["if", "if / else", "while", "do / while", "{ }"]);
  });

  it("offers the PHP statements PhpStorm does", () => {
    const labels = surroundersFor("php", { lines: true, inline: false }).map((s) => s.description);
    expect(labels.slice(0, 8)).toEqual([
      "if",
      "if / else",
      "while",
      "do / while",
      "for",
      "foreach",
      "try / catch",
      "function",
    ]);
    expect(surroundersFor("php", { lines: false, inline: true }).map((s) => s.description)).toEqual([
      "(expr)",
      "!(expr)",
    ]);
  });

  it.each(["django-html", "jinja-html", "jinja"])("offers template tag surrounders for %s", (language) => {
    const statements = surroundersFor(language, { lines: true, inline: false });
    expect(statements.map((s) => [s.description, s.body])).toEqual([
      ["if", "{% if $COND$ %}\n\t$SELECTION$\n{% endif %}$END$"],
      ["for", "{% for $ITEM$ in $ITEMS$ %}\n\t$SELECTION$\n{% endfor %}$END$"],
      ["with", "{% with $NAME$=$VALUE$ %}\n\t$SELECTION$\n{% endwith %}$END$"],
      ["block", "{% block $NAME$ %}\n\t$SELECTION$\n{% endblock %}$END$"],
    ]);
    expect(statements.map((s) => s.variables)).toEqual([
      [{ name: "COND", defaultValue: '"condition"' }],
      [
        { name: "ITEM", defaultValue: '"item"' },
        { name: "ITEMS", defaultValue: '"items"' },
      ],
      [
        { name: "NAME", defaultValue: '"name"' },
        { name: "VALUE", defaultValue: '"value"' },
      ],
      [{ name: "NAME", defaultValue: '"block"' }],
    ]);
    expect(surroundersFor(language, { lines: false, inline: true }).map((s) => [s.description, s.body])).toEqual([
      ["{{ }}", "{{ $SELECTION$ }}$END$"],
    ]);
    expect(surroundersFor(language, { lines: true, inline: true }).map((s) => s.kind)).toEqual([
      "statement",
      "statement",
      "statement",
      "statement",
      "expression",
    ]);
  });

  it("leaves plain HTML and text without template tag surrounders", () => {
    for (const language of ["html", "plaintext", "text"]) {
      expect(surroundersFor(language, { lines: true, inline: false })).toEqual([]);
      expect(surroundersFor(language, { lines: false, inline: true })).toEqual([]);
    }
  });

  it("filters statement and expression surrounders by the selection", () => {
    const kinds = (lines: boolean, inline: boolean) =>
      new Set(surroundersFor("typescript", { lines, inline }).map((s) => s.kind));
    expect(kinds(true, false)).toEqual(new Set(["statement"]));
    expect(kinds(false, true)).toEqual(new Set(["expression"]));
    expect(kinds(true, true)).toEqual(new Set(["statement", "expression"]));
    expect(surroundersFor("plaintext", { lines: true, inline: false })).toEqual([]);
  });
});
