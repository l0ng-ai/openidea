import { beforeAll, describe, expect, it } from "vitest";
import { ensureSyntaxTree, syntaxTree, type LanguageSupport } from "@codemirror/language";
import { CompletionContext, type CompletionResult, type CompletionSource } from "@codemirror/autocomplete";
import { EditorState } from "@codemirror/state";
import { NodeProp, type Tree } from "@lezer/common";
import { highlightTree, tags as t, type Tag } from "@lezer/highlight";
import { findLanguageDescription, loadSupport } from "./languages";
import { openideaHighlightStyle } from "./highlight";

const supports: Record<string, LanguageSupport> = {};

beforeAll(async () => {
  // Embedded modes load lazily; load them up front so one parse covers the literals.
  await Promise.all(
    ["Java", "TypeScript", "Python", "Go", "Rust", "C", "C++", "PHP", "YAML", "SQL", "PostgreSQL", "JSON", "HTML"].map(
      async (name) => {
        supports[name] = (await loadSupport(findLanguageDescription(name, "")!))!;
      },
    ),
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

describe("language= comments in Python", () => {
  it("embeds the language after a # comment in an assignment, a return and an argument", () => {
    const doc = `# language=sql
FIND = "SELECT name FROM person"

def delete():
    # language=SQL
    return "DELETE FROM audit"

run(# language=json
    '{"count": 42}')
`;
    expectTokens("Python", doc, [
      ["SELECT", t.keyword],
      ["DELETE", t.keyword],
      ["42", t.number],
    ]);
    expect(tokens("Python", doc).filter((tok) => tok.cls === cls(t.string) && tok.text.includes("SELECT"))).toEqual([]);
  });

  it("covers triple quotes, raw strings, f-string substitutions and implicit concatenation", () => {
    const doc = `# language=sql
Q = """
    SELECT id
    FROM t
"""
# language=sql
R = r"SELECT \\d FROM u"
# language=sql
F = f"SELECT {col} FROM v"
# language=sql
C = (
    "SELECT a "
    "FROM w"
)
`;
    expectTokens("Python", doc, [
      ["SELECT", t.keyword],
      ["FROM", t.keyword],
    ]);
    const keywords = tokens("Python", doc).filter((tok) => tok.cls === cls(t.keyword));
    expect(keywords.map((k) => k.text)).toEqual([
      "SELECT",
      "FROM",
      "SELECT",
      "FROM",
      "SELECT",
      "FROM",
      "SELECT",
      "FROM",
    ]);
  });

  it("leaves a plain # comment and an unknown id alone", () => {
    expectPlainString("Python", '# language=nothing\nQ = "SELECT 1"', "SELECT");
    expectPlainString("Python", '# just a note\nQ = "SELECT 1"', "SELECT");
  });
});

describe("language= comments in Go and Rust", () => {
  it("embeds the language in a Go const, a raw string, a return and an argument", () => {
    const doc = `package main

// language=SQL
const find = "SELECT name FROM person"

func f() string {
	// language=sql
	return \`DELETE FROM audit\`
}

var _ = db.Query(/* language=json */ "{\\"count\\": 42}")
`;
    expectTokens("Go", doc, [
      ["SELECT", t.keyword],
      ["DELETE", t.keyword],
      ["42", t.number],
    ]);
    expect(tokens("Go", doc).filter((tok) => tok.cls === cls(t.string) && tok.text.includes("SELECT"))).toEqual([]);
  });

  it("embeds the language in a Rust const, a raw string and an argument", () => {
    const doc = `// language=sql
const FIND: &str = "SELECT name FROM person";

fn f() -> &'static str {
    // language=sql
    let q = r#"DELETE FROM "audit""#;
    run(/* language=json */ "{\\"count\\": 42}");
    q
}
`;
    expectTokens("Rust", doc, [
      ["SELECT", t.keyword],
      ["DELETE", t.keyword],
      ["42", t.number],
    ]);
  });
});

describe("language= comments in C and C++", () => {
  it("embeds the language in declarations, raw strings, prefixed/concatenated literals, returns and arguments", () => {
    const doc = `struct Dao {
  // language=SQL
  const char* find = u8"SELECT id "
    "FROM users WHERE id = 1";
  // language=JSON
  const char* raw = R"tag({"count": 42})tag";
};
const char* fn() {
  run(/* language=HTML */ "<div>hi</div>");
  // language=SQL
  return "DELETE FROM audit"sv;
}`;
    expectTokens("C++", doc, [
      ["SELECT", t.keyword],
      ["FROM", t.keyword],
      ["WHERE", t.keyword],
      ["42", t.number],
      ["div", t.tagName],
      ["DELETE", t.keyword],
    ]);
    expectTokens("C", '// language=SQL\nconst char* q = "SELECT 1\\nFROM dual";', [
      ["SELECT", t.keyword],
      ["FROM", t.keyword],
    ]);
    // User-defined literals (standalone arguments and `+`-concatenated) work; `==` does not join operands.
    expectTokens(
      "C++",
      'void f() { run(/* language=SQL */ "SELECT 1"sv); run(/* language=JSON */ R"({"k": 9})"sv); }',
      [
        ["SELECT", t.keyword],
        ["9", t.number],
      ],
    );
    expectTokens("C++", '// language=SQL\nauto q = "SELECT 1 "s + "FROM users"s;', [
      ["SELECT", t.keyword],
      ["FROM", t.keyword],
    ]);
    expectTokens("C++", 'void f() { run(/* language=SQL */ "SELECT 1 "s + "FROM users"s); }', [
      ["SELECT", t.keyword],
      ["FROM", t.keyword],
    ]);
    expectPlainString("C++", 'void f() { run(/* language=SQL */ "SELECT 1" == "DELETE other"); }', "DELETE other");
    expectPlainString("C++", '// language=SQL\nbool eq = "SELECT 1" == "DELETE other";', "DELETE other");
    expectPlainString("C++", '// language=NoSuch\nconst char* q = "SELECT 1";', "SELECT");
  });
});

describe("language= comments in PHP", () => {
  it("embeds the language in double/single strings, concatenations, heredocs/nowdocs and preserves HTML and interpolations", () => {
    const doc = `<?php
class Dao {
  // language=SQL
  public const FIND = "SELECT 1";
  // language=SQL
  private string $q = "SELECT $id FROM users WHERE name = {$u->name}";
  function m() {
    # language=JSON
    $j = '{"count": 42}';
    /* language=SQL */
    $m = "SELECT 1 " . "FROM dual";
    // language=SQL
    $now = <<<'SQL'
    DELETE FROM audit
    SQL;
    // language=HTML
    $here = <<<HTML
    <section>hi</section>
    HTML;
    // language=YAML
\t$tab = <<<'YAML'
\ta: 1
\tb:
\t  c: 2
\tYAML;
    run(/* language=SQL */ "UPDATE users SET a = 1");
    $x ?? /* language=SQL */ throw new Exception("INSERT INTO log");
  }
}
?><div class="outer">ok</div>`;
    expectTokens("PHP", doc, [
      ["SELECT", t.keyword],
      ["FROM", t.keyword],
      ["WHERE", t.keyword],
      ["$id", t.variableName],
      ["42", t.number],
      ["DELETE", t.keyword],
      ["section", t.tagName],
      ["c", t.definitionKeyword],
      ["UPDATE", t.keyword],
      ["INSERT", t.keyword],
      // Outer HTML overlay outside `<?php ... ?>` stays intact.
      ["div", t.tagName],
    ]);
    // Tab-indented YAML flexible nowdoc mounts a clean YAML tree with zero error nodes (inspect
    // `NodeProp.mounted` explicitly because `Tree.iterate` skips overlay mounts).
    const tabYaml = `<?php\nfunction f() {\n\t// language=YAML\n\t$y = <<<'YAML'\n\ta: 1\n\tb:\n\t  c: 2\n\tYAML;\n}`;
    let mountedYaml: Tree | null = null;
    supports.PHP!.language.parser.parse(tabYaml).iterate({
      enter(n) {
        const mounted = n.node.tree?.prop(NodeProp.mounted)?.tree;
        if (mounted?.type.name === "Stream") mountedYaml = mounted;
      },
    });
    expect(mountedYaml).not.toBeNull();
    let hasYamlError = false;
    let sawNestedMapping = false;
    mountedYaml!.iterate({
      enter(n) {
        if (n.type.isError) hasYamlError = true;
        if (n.name === "BlockMapping" && n.node.parent?.name === "Pair") sawNestedMapping = true;
      },
    });
    expect(hasYamlError).toBe(false);
    expect(sawNestedMapping).toBe(true);
    // Closures are opaque; `===` and `??` do not merge unrelated operands.
    expectPlainString(
      "PHP",
      '<?php\n// language=SQL\n$f = function($a = "SELECT 1") { return "DELETE 2"; };',
      "SELECT 1",
    );
    expectPlainString("PHP", '<?php\nassert(/* language=SQL */ "SELECT 1" === "DELETE other");', "DELETE other");
    expectPlainString("PHP", '<?php\n// language=SQL\n$q = "SELECT 1" ?? "DELETE other";', "DELETE other");
    expectPlainString("PHP", '<?php\n// plain comment\n$q = "SELECT 1";', "SELECT");
  });
});

describe("language= comments in YAML", () => {
  it("embeds the language in block scalars, quoted and plain values, and sequence items without leaking into nested maps", () => {
    const doc = `# language=SQL
query: SELECT * FROM users
# language=SQL
quoted: 'SELECT ''hi'' FROM dual'
# language=JSON
payload: |2-
  {"count": 42}
# language=Python
script: |
  def greet():
    return 7
inline_comment: # language=SQL
  "SELECT 9"
# language=SQL
nested:
  sub: "SELECT nested"
items:
  # language=SQL
  - "DELETE FROM audit"
  # language=HTML
  - |
    <span>ok</span>
  - # language=JSON
    '{"ok": true}'
`;
    expectTokens("YAML", doc, [
      ["SELECT", t.keyword],
      ["FROM", t.keyword],
      ["42", t.number],
      ["def", t.definitionKeyword],
      ["return", t.controlKeyword],
      ["7", t.number],
      ["9", t.number],
      ["DELETE", t.keyword],
      ["span", t.tagName],
      ["true", t.bool],
    ]);
    // Sequence-rooted YAML document without `---`.
    expectTokens("YAML", "# language=SQL\n- SELECT 1\n", [["SELECT", t.keyword]]);
    // Intra-pair anchored and tagged scalars.
    expectTokens(
      "YAML",
      'q1:\n  # language=SQL\n  &a "SELECT 1"\nq2:\n  # language=SQL\n  !!str |\n    DELETE FROM t\n',
      [
        ["SELECT", t.keyword],
        ["DELETE", t.keyword],
      ],
    );
    // `# language=SQL` on `nested:` or an anchored mapping must not leak into mapping children.
    expectPlainString("YAML", doc, "SELECT nested");
    expectPlainString("YAML", 'm:\n  # language=SQL\n  &m\n  inner: "SELECT leak"\n', "SELECT leak");
  });

  it("updates large YAML sequence items incrementally (>4 KiB doc, >1 KiB Item) when the comment before `-` changes", () => {
    const pad = Array.from({ length: 120 }, (_, i) => `k${i}: "value_${i}_padding_text"`).join("\n") + "\n";
    const bigSql = Array.from({ length: 40 }, (_, i) => `      SELECT col_${i} FROM table_${i} WHERE id = ${i};`).join(
      "\n",
    );
    const hasSelectKeyword = (s: EditorState) => {
      const tree = ensureSyntaxTree(s, s.doc.length, 5000)!;
      let found = false;
      highlightTree(tree, openideaHighlightStyle, (f, e, c) => {
        if (c === cls(t.keyword) && s.sliceDoc(f, e) === "SELECT") found = true;
      });
      return found;
    };

    for (const marker of ["    - |\n", "    -\n      |\n"]) {
      const doc = `${pad}outer:\n  items:\n    - first\n    # language=PostgreSQL -- report query comment\n${marker}${bigSql}\n${pad}`;
      expect(doc.length).toBeGreaterThan(4096);

      let state = EditorState.create({ doc, extensions: supports.YAML! });
      ensureSyntaxTree(state, state.doc.length, 5000);
      expect(hasSelectKeyword(state)).toBe(true);

      // Edit the language id before `-` -> stale SQL injection must disappear.
      const at = doc.indexOf("PostgreSQL");
      state = state.update({ changes: { from: at, to: at + "PostgreSQL".length, insert: "json" } }).state;
      expect(hasSelectKeyword(state)).toBe(false);

      // Restore `sql` -> SQL injection must activate again incrementally.
      state = state.update({ changes: { from: at, to: at + "json".length, insert: "sql" } }).state;
      expect(hasSelectKeyword(state)).toBe(true);

      // Delete the entire `# language=sql ...` comment -> stale SQL injection must disappear.
      const itemComment = "    # language=sql -- report query comment\n";
      const delAt = state.doc.toString().indexOf(itemComment);
      state = state.update({ changes: { from: delAt, to: delAt + itemComment.length, insert: "" } }).state;
      expect(hasSelectKeyword(state)).toBe(false);
    }

    // Intra-`Pair` comment (`query:\n  # language=PostgreSQL\n  |`) on >4 KiB doc.
    const pairDoc = `${pad}query:\n  # language=PostgreSQL -- inline pair comment\n  |\n${bigSql.replace(/^ {6}/gm, "    ")}\n${pad}`;
    let pairState = EditorState.create({ doc: pairDoc, extensions: supports.YAML! });
    ensureSyntaxTree(pairState, pairState.doc.length, 5000);
    expect(hasSelectKeyword(pairState)).toBe(true);
    const pairAt = pairDoc.indexOf("PostgreSQL");
    pairState = pairState.update({ changes: { from: pairAt, to: pairAt + "PostgreSQL".length, insert: "json" } }).state;
    expect(hasSelectKeyword(pairState)).toBe(false);
    pairState = pairState.update({ changes: { from: pairAt, to: pairAt + "json".length, insert: "sql" } }).state;
    expect(hasSelectKeyword(pairState)).toBe(true);
    const pairComment = "  # language=sql -- inline pair comment\n";
    const pairDelAt = pairState.doc.toString().indexOf(pairComment);
    pairState = pairState.update({
      changes: { from: pairDelAt, to: pairDelAt + pairComment.length, insert: "" },
    }).state;
    expect(hasSelectKeyword(pairState)).toBe(false);

    // Re-commenting a >25-byte `language=` line (uncomment -> undo) reactivates injection incrementally.
    const toggleDoc = `${pad}outer:\n  a: 1\n  # language=PostgreSQL -- TODO: optimize\n  query: |\n${bigSql.replace(/^ {6}/gm, "    ")}\n${pad}`;
    let toggleState = EditorState.create({ doc: toggleDoc, extensions: supports.YAML! });
    ensureSyntaxTree(toggleState, toggleState.doc.length, 5000);
    expect(hasSelectKeyword(toggleState)).toBe(true);
    const hashAt = toggleDoc.indexOf("# language=PostgreSQL");
    toggleState = toggleState.update({ changes: { from: hashAt, to: hashAt + 2, insert: "" } }).state;
    expect(hasSelectKeyword(toggleState)).toBe(false);
    toggleState = toggleState.update({ changes: { from: hashAt, to: hashAt, insert: "# " } }).state;
    expect(hasSelectKeyword(toggleState)).toBe(true);
  });
});

describe("removing or changing a language= comment", () => {
  /** Applies `from`..`to` -> `insert` to `doc` and returns the tokens of the incremental parse. */
  function edited(mode: string, doc: string, from: number, to: number, insert: string) {
    let state = EditorState.create({ doc, extensions: supports[mode]! });
    ensureSyntaxTree(state, state.doc.length, 5000);
    state = state.update({ changes: { from, to, insert } }).state;
    const tree = ensureSyntaxTree(state, state.doc.length, 5000)!;
    expect(syntaxTree(state)).toBe(tree);
    const out: { text: string; cls: string }[] = [];
    highlightTree(tree, openideaHighlightStyle, (f, e, c) => out.push({ text: state.sliceDoc(f, e), cls: c }));
    return { out, text: state.doc.toString() };
  }

  const keywords = (out: { text: string; cls: string }[]) => out.filter((tok) => tok.cls === cls(t.keyword));

  for (const [mode, doc, comment] of [
    ["Java", 'class A {\n  // language=SQL\n  String q = "SELECT 1";\n}', "// language=SQL\n  "],
    ["TypeScript", '// language=SQL\nconst q = "SELECT 1";', "// language=SQL\n"],
    ["Python", '# language=sql\nq = "SELECT 1"', "# language=sql\n"],
    ["Go", 'package main\n// language=sql\nconst q = "SELECT 1"', "// language=sql\n"],
    ["Rust", '// language=sql\nconst Q: &str = "SELECT 1";', "// language=sql\n"],
    ["C", '// language=sql\nconst char* q = "SELECT 1";', "// language=sql\n"],
    ["C++", '// language=sql\nconst char* q = R"(SELECT 1)";', "// language=sql\n"],
    ["PHP", '<?php\n// language=sql\n$q = "SELECT 1";', "// language=sql\n"],
    ["YAML", "# language=sql\nq: |\n  SELECT 1\n", "# language=sql\n"],
    ["YAML", 'items:\n  # language=sql\n  - "SELECT 1"\n', "# language=sql\n  "],
  ] as const) {
    it(`stops parsing the string when the comment is deleted (${mode})`, () => {
      const at = doc.indexOf(comment);
      const { out, text } = edited(mode, doc, at, at + comment.length, "");
      expect(text).not.toContain("language=");
      expect(keywords(out).map((k) => k.text)).not.toContain("SELECT");
    });

    it(`starts parsing the string when the comment is typed (${mode})`, () => {
      const plain = doc.replace(comment, "");
      const at = doc.indexOf(comment);
      const { out } = edited(mode, plain, at, at, comment);
      expect(keywords(out).map((k) => k.text)).toContain("SELECT");
    });

    it(`switches the language when the id changes (${mode})`, () => {
      const at = doc.indexOf("SQL") >= 0 && doc.indexOf("language=SQL") >= 0 ? doc.indexOf("SQL") : doc.indexOf("sql");
      const { out } = edited(mode, doc, at, at + 3, "json");
      expect(keywords(out).map((k) => k.text)).not.toContain("SELECT");
    });
  }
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

  it("lists language ids after # in Python/YAML and // in Go, C++, and PHP", () => {
    expect(complete("Python", "# language=P|\nq = ''")?.options.map((o) => o.label)).toContain("PostgreSQL");
    expect(complete("Go", 'package main\n// language=|\nconst q = ""')?.options.map((o) => o.label)).toContain("SQL");
    expect(complete("C++", '// language=|\nconst char* q = "";')?.options.map((o) => o.label)).toContain("JSON");
    expect(complete("PHP", '<?php\n# language=|\n$q = "";')?.options.map((o) => o.label)).toContain("SQL");
    expect(complete("YAML", "# language=|\nq: |\n  x\n")?.options.map((o) => o.label)).toContain("Python");
  });

  it("offers nothing elsewhere in a comment or in code", () => {
    expect(complete("Java", "class A {\n  // some note|\n}")).toBeNull();
    expect(complete("Java", "class A {\n  String language = |\n}")).toBeNull();
  });
});
