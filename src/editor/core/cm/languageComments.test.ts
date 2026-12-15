import { beforeAll, describe, expect, it } from "vitest";
import { ensureSyntaxTree, type LanguageSupport } from "@codemirror/language";
import { CompletionContext, type CompletionResult, type CompletionSource } from "@codemirror/autocomplete";
import { EditorState } from "@codemirror/state";
import { highlightTree, tags as t, type Tag } from "@lezer/highlight";
import { findLanguageDescription, loadSupport } from "./languages";
import { openideaHighlightStyle } from "./highlight";

const supports: Record<string, LanguageSupport> = {};

beforeAll(async () => {
  // Embedded modes load lazily; load them up front so one parse covers the literals.
  await Promise.all(
    ["Java", "TypeScript", "SQL", "PostgreSQL", "JSON", "HTML"].map(async (name) => {
      supports[name] = (await loadSupport(findLanguageDescription(name, "")!))!;
    }),
  );
});

function tokens(mode: string, doc: string): { text: string; cls: string }[] {
  const out: { text: string; cls: string }[] = [];
  highlightTree(supports[mode]!.language.parser.parse(doc), openideaHighlightStyle, (from, to, cls) => {
    out.push({ text: doc.slice(from, to), cls });
  });
  return out;
}

const cls = (tag: Tag) => openideaHighlightStyle.style([tag])!;

function expectTokens(mode: string, doc: string, expected: readonly (readonly [string, Tag])[]) {
  const got = tokens(mode, doc);
  for (const [text, tag] of expected) expect(got, text).toContainEqual({ text, cls: cls(tag) });
}

/** The literal holding `text` is one string token: nothing is embedded. */
function expectPlainString(mode: string, doc: string, text: string) {
  expect(
    tokens(mode, doc).some((tok) => tok.cls === cls(t.string) && tok.text.includes(text)),
    text,
  ).toBe(true);
}

describe("language= comments in Java", () => {
  it("embeds the language in a field, a local text block, a return and an argument", () => {
    const doc = `class Dao {
  // language=SQL
  static final String FIND = "SELECT name FROM person WHERE id = ?";
  String json() {
    // language=JSON
    String body = """
        {"count": 42}
        """;
    run(/* language=SQL */ "DELETE FROM audit");
    // language=SQL
    return "UPDATE person SET name = ?";
  }
}`;
    expectTokens("Java", doc, [
      ["SELECT", t.keyword],
      ["WHERE", t.keyword],
      ["42", t.number],
      ["DELETE", t.keyword],
      ["UPDATE", t.keyword],
      // The quotes stay the Java string's.
      ['"', t.string],
    ]);
    expect(tokens("Java", doc).filter((tok) => tok.cls === cls(t.string) && tok.text.includes("SELECT"))).toEqual([]);
  });

  it("treats literals joined with + as one fragment and keeps escapes out", () => {
    const doc = `class Dao {
  // language=SQL
  String q = "SELECT id " +
      "FROM person \\n" + " WHERE id = 1";
}`;
    expectTokens("Java", doc, [
      ["SELECT", t.keyword],
      ["FROM", t.keyword],
      ["WHERE", t.keyword],
      // The escape keeps the Java string's colour, with the closing quote.
      ['\\n"', t.string],
    ]);
  });

  it("accepts IDEA's ids: GenericSQL, a dialect and JPAQL", () => {
    const doc = `class Dao {
  // language=GenericSQL
  String a = "SELECT 1";
  // language=PostgreSQL
  String b = "SELECT now()";
  // language=JPAQL
  String c = "select u from User u";
}`;
    expectTokens("Java", doc, [
      ["SELECT", t.keyword],
      ["select", t.keyword],
    ]);
    // JPQL names entities: `User` is not SQL's `USER` keyword.
    expect(tokens("Java", doc).filter((tok) => tok.text === "User" && tok.cls === cls(t.keyword))).toEqual([]);
  });

  it("names the language of the next statement only, and only a known one", () => {
    const doc = `class Dao {
  void m() {
    // language=SQL
    int n = 1;
    String later = "SELECT later";
    // language=NoSuchLanguage
    String unknown = "SELECT unknown";
    // not a language comment
    String plain = "SELECT plain";
  }
}`;
    expectPlainString("Java", doc, "SELECT later");
    expectPlainString("Java", doc, "SELECT unknown");
    expectPlainString("Java", doc, "SELECT plain");
  });

  it("wins over nothing in an annotation it does not know, and leaves @Query to its own rule", () => {
    const doc = `import org.springframework.data.jpa.repository.Query;
interface Repo {
  @Query("select u from User u")
  User find();
  @Other(/* language=SQL */ "SELECT 2")
  void other();
}`;
    expectTokens("Java", doc, [
      ["select", t.keyword],
      ["SELECT", t.keyword],
    ]);
  });
});

describe("language= comments in JavaScript and TypeScript", () => {
  it("embeds the language in a declaration, an argument and a template literal", () => {
    const doc = `// language=SQL
const find = "SELECT name FROM person";
send(/* language=JSON */ '{"count": 42}');
// language=HTML
const row = \`<td>\${name}</td>\`;`;
    expectTokens("TypeScript", doc, [
      ["SELECT", t.keyword],
      ["FROM", t.keyword],
      ["42", t.number],
      ["name", t.variableName],
    ]);
    expect(tokens("TypeScript", doc).filter((tok) => tok.cls === cls(t.string) && tok.text.includes("<td>"))).toEqual(
      [],
    );
  });

  it("keeps the comment-named template literals working", () => {
    const doc = "const q = /* SQL */ `SELECT 1`;";
    expectTokens("TypeScript", doc, [["SELECT", t.keyword]]);
  });
});

describe("language id completion", () => {
  function complete(mode: string, doc: string): CompletionResult | null {
    const pos = doc.indexOf("|");
    const text = doc.replace("|", "");
    const state = EditorState.create({ doc: text, selection: { anchor: pos }, extensions: supports[mode]! });
    ensureSyntaxTree(state, state.doc.length, 5000);
    for (const source of state.languageDataAt<CompletionSource>("openideaCompletion", pos)) {
      const result = source(new CompletionContext(state, pos, true)) as CompletionResult | null;
      if (result) return result;
    }
    return null;
  }

  it("lists language ids after language= in a Java comment, with Java's own", () => {
    const result = complete("Java", 'class A {\n  // language=JS|\n  String s = "";\n}');
    expect(result?.from).toBe("class A {\n  // language=".length);
    const labels = result!.options.map((o) => o.label);
    expect(labels).toEqual(expect.arrayContaining(["SQL", "JSON", "JavaScript", "JPAQL", "SpEL"]));
  });

  it("lists language ids in a block comment in TypeScript", () => {
    const result = complete("TypeScript", "f(/* language=| */ 'x');");
    expect(result?.from).toBe("f(/* language=".length);
    expect(result!.options.map((o) => o.label)).toContain("HTML");
  });

  it("offers nothing elsewhere in a comment or in code", () => {
    expect(complete("Java", "class A {\n  // some note|\n}")).toBeNull();
    expect(complete("Java", "class A {\n  String language = |\n}")).toBeNull();
  });
});
