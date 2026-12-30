import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { ensureSyntaxTree, type LanguageSupport } from "@codemirror/language";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { contributedIntentions } from "@/editor/api";
import { useLspPopup } from "@/editor/lsp/popupStore";
import { validateEditorExtras } from "@/platform/editorSettings";
import { injectLanguage } from "./injectLanguage";
import { findLanguageDescription, loadSupport } from "./languages";
import { prefsExtension } from "./prefs";

const INJECT = "Inject language…";
const UNINJECT = "Uninject language";
const MODES = [
  "Java",
  "JavaScript",
  "TypeScript",
  "Angular TypeScript",
  "TSX",
  "Python",
  "Go",
  "Rust",
  "C",
  "C++",
  "PHP",
  "YAML",
  "Kotlin",
];

const supports: Record<string, LanguageSupport> = {};
const views: EditorView[] = [];

beforeAll(async () => {
  // Embedded modes load lazily; load them up front so one parse covers the literals.
  await Promise.all(
    [...MODES, "SQL", "GraphQL"].map(async (name) => {
      supports[name] = (await loadSupport(findLanguageDescription(name, "")!))!;
    }),
  );
});
afterEach(() => {
  views.splice(0).forEach((v) => v.destroy());
  useLspPopup.setState({ popup: null });
});

/** An editor on `text`, the caret at `|`. */
function editor(mode: string, text: string, extensions: Extension = injectLanguage): EditorView {
  const at = text.indexOf("|");
  const view = new EditorView({
    state: EditorState.create({
      doc: text.slice(0, at) + text.slice(at + 1),
      selection: { anchor: at },
      extensions: [supports[mode]!, extensions],
    }),
  });
  views.push(view);
  return view;
}

const labels = (view: EditorView) => {
  // The state takes over what was parsed ahead of it on its next update.
  ensureSyntaxTree(view.state, view.state.doc.length, 1e4);
  view.dispatch({});
  return contributedIntentions(view).map((i) => i.label);
};

const run = (view: EditorView, label: string) =>
  void contributedIntentions(view)
    .find((i) => i.label === label)!
    .run();

function pick(id: string) {
  const { popup } = useLspPopup.getState();
  if (popup?.kind !== "list") throw new Error("no list popup");
  void popup.items.find((i) => i.label === id)!.run();
}

/** The text with the caret marked. */
function marked({ state }: EditorView): string {
  const { head } = state.selection.main;
  return `${state.sliceDoc(0, head)}|${state.sliceDoc(head)}`;
}

const LONG_MAPPING = Array.from({ length: 40 }, (_, i) => `  "@b/k${i}": path/to/${i}.patch\n`).join("");

/** Each case: the text before, and after picking SQL. The new comment must then name the string. */
const CASES: [mode: string, what: string, before: string, after: string][] = [
  [
    "Java",
    "a field",
    'class A {\n  @Deprecated\n  static final String Q = "sel|ect 1";\n}',
    'class A {\n  // language=SQL\n  @Deprecated\n  static final String Q = "sel|ect 1";\n}',
  ],
  [
    "Java",
    "a string on the line after its declaration",
    'class A {\n  String q =\n      "sel|ect 1";\n}',
    'class A {\n  String q =\n      // language=SQL\n      "sel|ect 1";\n}',
  ],
  [
    "Java",
    "strings joined with +, from the second",
    'class A {\n  String q = "select 1 " +\n      "fr|om a";\n}',
    'class A {\n  // language=SQL\n  String q = "select 1 " +\n      "fr|om a";\n}',
  ],
  [
    "Java",
    "a text block",
    'class A {\n\tString q() {\n\t\treturn """\n\t\t\tsel|ect 1\n\t\t\t""";\n\t}\n}',
    'class A {\n\tString q() {\n\t\t// language=SQL\n\t\treturn """\n\t\t\tsel|ect 1\n\t\t\t""";\n\t}\n}',
  ],
  [
    "Java",
    "the second string of a call",
    'class A {{\n  run("a", "sel|ect 1");\n}}',
    'class A {{\n  run("a", /* language=SQL */ "sel|ect 1");\n}}',
  ],
  ["Java", "an empty string", 'class A {\n  String q = "|";\n}', 'class A {\n  // language=SQL\n  String q = "|";\n}'],
  [
    "JavaScript",
    "a template with a tag that names no language",
    "const q = tx`sel|ect 1`;",
    "// language=SQL\nconst q = tx`sel|ect 1`;",
  ],
  ["JavaScript", "a constant", "const q = 'sel|ect 1';", "// language=SQL\nconst q = 'sel|ect 1';"],
  [
    "JavaScript",
    "a template literal in a call",
    "  db.run(`\n    sel|ect ${id}\n  `);",
    "  // language=SQL\n  db.run(`\n    sel|ect ${id}\n  `);",
  ],
  [
    "TypeScript",
    "a property below the line of its declaration",
    'const q = {\n  a: "sel|ect 1",\n};',
    'const q = {\n  a: /* language=SQL */ "sel|ect 1",\n};',
  ],
  [
    "TypeScript",
    "a string in a substitution",
    "const q = `a ${f('sel|ect 1')}`;",
    "const q = `a ${f(/* language=SQL */ 'sel|ect 1')}`;",
  ],
  ["TSX", "an exported constant", 'export const q = "sel|ect 1";', '// language=SQL\nexport const q = "sel|ect 1";'],
  [
    "Python",
    "an assignment",
    'def f():\n    q = """\n    sel|ect 1\n    """\n',
    'def f():\n    # language=SQL\n    q = """\n    sel|ect 1\n    """\n',
  ],
  [
    "Angular TypeScript",
    "a constant in an Angular project",
    'const q = "sel|ect 1";',
    '// language=SQL\nconst q = "sel|ect 1";',
  ],
  [
    "Python",
    "a string after a line continued with a backslash",
    'def f():\n    q = \\\n        "sel|ect 1"\n',
    'def f():\n    # language=SQL\n    q = \\\n        "sel|ect 1"\n',
  ],
  ["Python", "an escape", 'q = "a \\|n b"\n', '# language=SQL\nq = "a \\|n b"\n'],
  [
    "Python",
    "an argument on its own line",
    'run(\n    1,\n    "sel|ect 1",\n)\n',
    'run(\n    1,\n    # language=SQL\n    "sel|ect 1",\n)\n',
  ],
  ["Go", "a variable", "package a\n\nvar q = `sel|ect 1`\n", "package a\n\n// language=SQL\nvar q = `sel|ect 1`\n"],
  [
    "Go",
    "an argument",
    'package a\n\nfunc f() {\n\tdb.Query(ctx, "x", "sel|ect 1")\n}\n',
    'package a\n\nfunc f() {\n\tdb.Query(ctx, "x", /* language=SQL */ "sel|ect 1")\n}\n',
  ],
  [
    "Rust",
    "a raw string",
    'fn f() {\n    let q = r#"sel|ect 1"#;\n}\n',
    'fn f() {\n    // language=SQL\n    let q = r#"sel|ect 1"#;\n}\n',
  ],
  ["C", "a declaration", 'const char *q = "sel|ect 1";\n', '// language=SQL\nconst char *q = "sel|ect 1";\n'],
  [
    "C++",
    "an argument",
    'void f() {\n  run("a", R"(sel|ect 1)");\n}\n',
    'void f() {\n  run("a", /* language=SQL */ R"(sel|ect 1)");\n}\n',
  ],
  ["PHP", "an assignment", "<?php\n$q = 'sel|ect 1';\n", "<?php\n// language=SQL\n$q = 'sel|ect 1';\n"],
  ["YAML", "a block scalar", "a: 1\nq: |\n  sel¦ect 1\n", "a: 1\n# language=SQL\nq: |\n  sel¦ect 1\n"],
  ["YAML", "the first key of the file", "q: 'sel|ect 1'\n", "# language=SQL\nq: 'sel|ect 1'\n"],
  ["YAML", "a nested key", "a:\n  b: 1\n  q: 'sel|ect 1'\n", "a:\n  b: 1\n  # language=SQL\n  q: 'sel|ect 1'\n"],
  ["YAML", "an item of a list", "a:\n  - x\n  - 'sel|ect 1'\n", "a:\n  - x\n  # language=SQL\n  - 'sel|ect 1'\n"],
  ["YAML", "the first item of the file", "- 'sel|ect 1'\n", "# language=SQL\n- 'sel|ect 1'\n"],
  ["YAML", "a plain value", "a: 1\nq: sel|ect 1\n", "a: 1\n# language=SQL\nq: sel|ect 1\n"],
  [
    "YAML",
    "the first key of a long mapping",
    `a:\n  k: 1\np:\n  "@b/a": sel|ect 1\n${LONG_MAPPING}`,
    `a:\n  k: 1\np:\n  # language=SQL\n  "@b/a": sel|ect 1\n${LONG_MAPPING}`,
  ],
  ["YAML", "the first nested key", "a:\n  q: 'sel|ect 1'\n", "a:\n  # language=SQL\n  q: 'sel|ect 1'\n"],
  ["Kotlin", "a property", 'private const val Q = "sel|ect 1"', '// language=SQL\nprivate const val Q = "sel|ect 1"'],
  [
    "Kotlin",
    "a return",
    'fun q(): String {\n  return "sel|ect 1"\n}',
    'fun q(): String {\n  // language=SQL\n  return "sel|ect 1"\n}',
  ],
  [
    "Kotlin",
    "a raw string on a line of its own",
    'val s = Step(\n  "https://a.b/",\n  wrap(\n    """\n  sel|ect 1\n    """.trimIndent()\n  ),\n)',
    'val s = Step(\n  "https://a.b/",\n  wrap(\n    // language=SQL\n    """\n  sel|ect 1\n    """.trimIndent()\n  ),\n)',
  ],
  [
    "Kotlin",
    "a raw string after other code",
    'run(a, """\n  x\n""", """\n  sel|ect 1\n""")',
    'run(a, """\n  x\n""", /* language=SQL */ """\n  sel|ect 1\n""")',
  ],
  ["Kotlin", "a later argument", 'run("a", "sel|ect 1")', 'run("a", /* language=SQL */ "sel|ect 1")'],
  [
    "Kotlin",
    "a named argument",
    'run(\n  id = "x",\n  sql = "sel|ect 1",\n)',
    'run(\n  id = "x",\n  // language=SQL\n  sql = "sel|ect 1",\n)',
  ],
  [
    "Kotlin",
    "strings joined with +, from the second",
    'val q = "select 1 " +\n  "fr|om a"',
    '// language=SQL\nval q = "select 1 " +\n  "fr|om a"',
  ],
  [
    "Kotlin",
    "a string in a call between joined strings",
    'val q = "a" + f("sel|ect 1") + "b"',
    'val q = "a" + f(/* language=SQL */ "sel|ect 1") + "b"',
  ],
  ["Kotlin", "a function's body", 'fun q() = "sel|ect 1"', 'fun q() = /* language=SQL */ "sel|ect 1"'],
  ["Kotlin", "a lambda", 'val q by lazy { "sel|ect 1" }', 'val q by lazy { /* language=SQL */ "sel|ect 1" }'],
  [
    "Kotlin",
    "an annotation",
    '@Query("sel|ect 1")\nfun q(): Int',
    '@Query(/* language=SQL */ "sel|ect 1")\nfun q(): Int',
  ],
  ["Kotlin", "an empty string", 'val q = "|"', '// language=SQL\nval q = "|"'],
  [
    "Kotlin",
    "text after a substitution",
    'val q = "a $b ${c("d")} sel|ect 1"',
    '// language=SQL\nval q = "a $b ${c("d")} sel|ect 1"',
  ],
];

/** `¦` is the caret in a text that has a `|` of its own. */
function caretEditor(mode: string, text: string): EditorView {
  if (!text.includes("¦")) return editor(mode, text);
  const at = text.indexOf("¦");
  const view = editor(mode, `|${text.replace("¦", "")}`);
  view.dispatch({ selection: { anchor: at } });
  return view;
}

describe("Inject language", () => {
  it.each(CASES)("%s: %s", (mode, _, before, after) => {
    const view = caretEditor(mode, before);
    const original = marked(view);
    expect(labels(view)).toEqual([INJECT]);
    run(view, INJECT);
    pick("SQL");
    expect(marked(view)).toBe(after.replace("¦", "|"));

    // The parser finds the string from the comment, and Uninject language takes the comment away.
    expect(labels(view)).toEqual([UNINJECT]);
    run(view, UNINJECT);
    expect(marked(view)).toBe(original);
  });

  it.each([
    ["Java", "outside a string", 'class A { String q| = "x"; }'],
    [
      "Java",
      "in an annotation that takes SQL",
      'interface A {\n  @org.apache.ibatis.annotations.Select("sel|ect 1")\n  void f();\n}',
    ],
    ["Java", "in joined strings that are not the first of a call", 'class A {{ run("a", "sel|ect" + " 1"); }}'],
    [
      "Java",
      "in an arrow case, which the parser does not read",
      'class A {{ var a = switch (b) { case B.C -> "x|"; }; }}',
    ],
    ["JavaScript", "in an import", 'import a from "./|a";'],
    ["JavaScript", "in a re-export", 'export * from "./|a";'],
    ["JavaScript", "in a tagged template with a language", "const q = sql`sel|ect 1`;"],
    ["JavaScript", "in an empty tagged template with a language", "const q = sql`|`;"],
    ["JavaScript", "in a tagged template of substitutions only", "const q = sql`${a}|`;"],
    ["TypeScript", "in an empty graphql() call", "const q = graphql(`|`);"],
    ["TypeScript", "in a template after a comment with its language", "const q = /* GraphQL */ `|`;"],
    ["TypeScript", "in the name of an ambient module", 'declare module "|a" {}'],
    ["JavaScript", "in the code of a substitution", "const q = `a ${b|c} d`;"],
    ["JavaScript", "in a function of a substitution", "const q = `a ${b.map((i) => i.i|d)} d`;"],
    ["Python", "in the code of a substitution", 'q = f"a {b|c} d"\n'],
    ["PHP", "in a variable of a string", '<?php\n$q = "a $b|c d";\n'],
    ["PHP", "in the code of a substitution", '<?php\n$q = "a {$b|c} d";\n'],
    [
      "Java",
      "in an empty annotation that takes SQL",
      'interface A {\n  @org.apache.ibatis.annotations.Select("|")\n  void f();\n}',
    ],
    ["Angular TypeScript", "in an empty component template", "@Component({ template: `|` }) class A {}"],
    ["Angular TypeScript", "in component styles", "@Component({ styles: [`a { co|lor: red }`] }) class A {}"],
    ["Go", "in an import", 'package a\n\nimport "f|mt"\n'],
    ["Go", "in a struct tag", 'package a\n\ntype A struct {\n\tB int `json:"|b"`\n}\n'],
    ["C", "in an include", '#include "a|.h"\n'],
    ["C++", "in extern", 'extern "|C" {}\n'],
    ["Python", "in an argument without a line of its own", 'run(a, "x", "sel|ect 1")\n'],
    ["YAML", "in a key", "ke|y: 1\n"],
    ["YAML", "in the first key of a list item", "- q: 'sel|ect 1'\n"],
    ["Kotlin", "outside a string", 'val q| = "x"'],
    ["Kotlin", "in a comment", '// "sel|ect 1"\nval q = "x"'],
    ["Kotlin", "in a name of a string", 'val q = "a $b|c d"'],
    ["Kotlin", "in the code of a substitution", 'val q = "a ${b("c|")} d"'],
  ])("%s: offers nothing %s", (mode, _, text) => {
    expect(labels(editor(mode, text))).toEqual([]);
  });

  it("offers nothing for a selection, several carets or a read-only document", () => {
    const view = editor("Java", 'class A { String q = "sel|ect"; }');
    expect(labels(view)).toEqual([INJECT]);
    view.dispatch({ selection: { anchor: 23, head: 26 } });
    expect(labels(view)).toEqual([]);
    const readOnly = editor("Java", 'class A { String q = "sel|ect"; }', [
      injectLanguage,
      EditorState.readOnly.of(true),
    ]);
    expect(labels(readOnly)).toEqual([]);
  });

  it("lists the languages completed after language=, with Java's own in Java", () => {
    run(editor("Java", 'class A { String q = "|"; }'), INJECT);
    const ids = () => {
      const { popup } = useLspPopup.getState();
      return popup?.kind === "list" ? popup.items.map((i) => i.label) : [];
    };
    expect(ids()).toEqual(expect.arrayContaining(["SQL", "JSON", "JPAQL", "SpEL"]));
    run(editor("Go", 'package a\n\nvar q = "|"\n'), INJECT);
    expect(ids()).toContain("JSON");
    expect(ids()).not.toContain("JPAQL");
  });

  it("writes nothing when the string is gone by the time a language is picked", () => {
    const view = editor("Java", 'class A { String q = "|"; }');
    run(view, INJECT);
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "class A {}" } });
    pick("SQL");
    expect(view.state.doc.toString()).toBe("class A {}");
  });
});

describe("Uninject language", () => {
  it.each([
    [
      "a comment after code",
      'class A {\n  int a; // language=SQL\n  String q = "|x";\n}',
      'class A {\n  int a;\n  String q = "|x";\n}',
    ],
    ["a block comment", 'class A {\n  /* language=SQL */ String q = "|x";\n}', 'class A {\n  String q = "|x";\n}'],
    [
      "an id that is no language",
      'class A {\n  // language=Nope\n  String q = "|x";\n}',
      'class A {\n  String q = "|x";\n}',
    ],
  ])("removes %s", (_, before, after) => {
    const view = editor("Java", before);
    expect(labels(view)).toEqual([UNINJECT]);
    run(view, UNINJECT);
    expect(marked(view)).toBe(after);
  });

  it("removes the comment of an empty string in Kotlin", () => {
    const view = editor("Kotlin", '/* language=SQL */ val q = "|"');
    expect(labels(view)).toEqual([UNINJECT]);
    run(view, UNINJECT);
    expect(marked(view)).toBe('val q = "|"');
  });

  it("leaves the comment of another string alone", () => {
    const view = editor("Java", 'class A {{\n  // language=SQL\n  run("select 1", "|x");\n}}');
    expect(labels(view)).toEqual([INJECT]);
    run(view, INJECT);
    pick("JSON");
    expect(marked(view)).toBe('class A {{\n  // language=SQL\n  run("select 1", /* language=JSON */ "|x");\n}}');
  });
});

it("is part of an editor that can be typed in", () => {
  const prefs = (readOnly: boolean) =>
    prefsExtension({
      prefs: validateEditorExtras({}),
      path: "/p/A.java",
      language: "java",
      showWhitespace: false,
      hardWrapAt: 120,
      readOnly,
    });
  expect(labels(editor("Java", 'class A { String q = "|"; }', prefs(false)))).toContain(INJECT);
  expect(labels(editor("Java", 'class A { String q = "|"; }', prefs(true)))).not.toContain(INJECT);
});
