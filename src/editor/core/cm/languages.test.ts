import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { insertNewlineAndIndent } from "@codemirror/commands";
import {
  LanguageDescription,
  ensureSyntaxTree,
  foldable,
  highlightingFor,
  indentUnit,
  syntaxHighlighting,
  type Language,
} from "@codemirror/language";
import { describe, expect, it } from "vitest";
import { IndentContext, getIndentation } from "@codemirror/language";
import { highlightTree, tagHighlighter, tags as t } from "@lezer/highlight";
import { TreeFragment } from "@lezer/common";
import { registerLanguageMode } from "@/editor/api";
import { httpLanguage, httpLanguageDescription } from "@/features/http-client/language";
import { completedSyntaxState } from "@/test/syntax";
import { logWarning, openideaHighlightStyle, rustMacro, rustSelf } from "./highlight";
import { commentTokens, fencedCodeMode, findLanguageDescription, loadSupport } from "./languages";

describe("language modes", () => {
  it("highlights Julia declarations, calls, types, macros and literals without semantic tokens", async () => {
    const description = findLanguageDescription("Julia", "/tmp/palette.jl");
    expect(description?.name).toBe("Julia");
    const support = await loadSupport(description!);
    const source = [
      "struct Point end",
      "function distance(p::Point)",
      '  label = "point"',
      "  norm(p)",
      "  return 3, 3.5",
      "end",
      "@show distance(Point())",
      "# comment",
    ].join("\n");
    const found: Array<[string, string]> = [];
    highlightTree(
      support!.language.parser.parse(source),
      tagHighlighter([
        { tag: t.keyword, class: "keyword" },
        { tag: t.function(t.definition(t.variableName)), class: "function-definition" },
        { tag: t.function(t.variableName), class: "function-call" },
        { tag: t.definition(t.typeName), class: "type-definition" },
        { tag: t.typeName, class: "type-reference" },
        { tag: t.macroName, class: "macro" },
        { tag: t.integer, class: "integer" },
        { tag: t.float, class: "float" },
        { tag: t.string, class: "string" },
        { tag: t.lineComment, class: "comment" },
      ]),
      (from, to, style) => found.push([source.slice(from, to), style]),
    );

    expect(found).toEqual([
      ["struct", "keyword"],
      ["Point", "type-definition"],
      ["end", "keyword"],
      ["function", "keyword"],
      ["distance", "function-definition"],
      ["Point", "type-reference"],
      ['"point"', "string"],
      ["norm", "function-call"],
      ["return", "keyword"],
      ["3", "integer"],
      ["3.5", "float"],
      ["end", "keyword"],
      ["@show", "macro"],
      ["distance", "function-call"],
      ["Point", "function-call"],
      ["# comment", "comment"],
    ]);
  });

  it.each([
    ["CSS", "/tmp/a.css", ".used-class { font-style: italic; }"],
    ["HTML", "/tmp/a.html", '<style>.used-class { font-style: italic; }</style><p style="font-style: italic"></p>'],
    ["Vue", "/tmp/a.vue", "<template><p></p></template>\n<style scoped>.used-class { font-style: italic; }</style>"],
    ["Vue", "/tmp/b.vue", '<style lang="scss">.used-class { font-style: italic; }</style>'],
    ["Svelte", "/tmp/a.svelte", "<p></p>\n<style>.used-class { font-style: italic; }</style>"],
  ])("colours CSS in %s (%s) as in a .css file (#11390)", async (name, path, doc) => {
    const support = await loadSupport(findLanguageDescription(name, path)!);
    const found: string[] = [];
    highlightTree(
      support!.language.parser.parse(doc),
      tagHighlighter([
        { tag: t.tagName, class: "tag" },
        { tag: t.attributeName, class: "attribute" },
        { tag: t.attributeValue, class: "value" },
        { tag: [t.propertyName, t.atom, t.className], class: "stock" },
      ]),
      (from, to, cls) => {
        const text = doc.slice(from, to);
        if (["used-class", "font-style", "italic"].includes(text)) found.push(`${cls}:${text}`);
      },
    );
    const css = ["tag:used-class", "attribute:font-style", "value:italic"];
    expect(found).toEqual(name === "HTML" ? [...css, "attribute:font-style", "value:italic"] : css);
  });

  it.each([
    ["HTML", "/tmp/a.html", "<script>this.a?.b</script>"],
    ["Vue", "/tmp/a.vue", '<script setup lang="ts">this.a?.b</script>'],
    ["Svelte", "/tmp/a.svelte", "<script>this.a?.b</script>"],
  ])("colours a script in %s as in a .js file", async (name, path, doc) => {
    const support = await loadSupport(findLanguageDescription(name, path)!);
    const found: string[] = [];
    highlightTree(
      support!.language.parser.parse(doc),
      tagHighlighter([
        { tag: t.keyword, class: "keyword" },
        { tag: t.derefOperator, class: "deref" },
      ]),
      (from, to, cls) => found.push(`${cls}:${doc.slice(from, to)}`),
    );
    expect(found).toEqual(["keyword:this", "deref:.", "deref:?."]);
  });

  it("colours SQL quoted identifiers as names, not strings", async () => {
    const support = await loadSupport(findLanguageDescription("SQL", "/tmp/data.sql")!);
    const doc = `INSERT INTO "public"."t" ("name") VALUES ('a''b', E'x\\\\ny')`;
    const found: string[] = [];
    highlightTree(
      support!.language.parser.parse(doc),
      tagHighlighter([
        { tag: t.name, class: "name" },
        { tag: t.string, class: "string" },
      ]),
      (from, to, cls) => found.push(`${cls}:${doc.slice(from, to)}`),
    );
    expect(found).toEqual([
      'name:"public"',
      'name:"t"',
      'name:"name"',
      "string:'a'",
      "string:'b'",
      "string:E'x\\\\ny'",
    ]);
  });

  it("folds SQL subquery parentheses", async () => {
    const support = await loadSupport(findLanguageDescription("SQL", "/tmp/data.sql")!);
    const doc = [
      "SELECT a",
      "FROM t",
      "WHERE x IN (",
      "  SELECT y FROM s WHERE z > 1",
      ")",
      "AND EXISTS (",
      "  SELECT 1 FROM u WHERE u.a = t.a",
      ")",
      ";",
    ].join("\n");
    const state = EditorState.create({ doc, extensions: [support!.language] });
    ensureSyntaxTree(state, doc.length, 1000);
    // The `IN (...)` subquery folds from the line that opens the parentheses to the matching close.
    const inLine = state.doc.line(3);
    const inFold = foldable(state, inLine.from, inLine.to)!;
    expect(state.doc.lineAt(inFold.from).text.trim()).toBe("WHERE x IN (");
    expect(state.doc.lineAt(inFold.to).text.trim()).toBe(")");
    // The `EXISTS (...)` subquery folds the same way.
    const existsLine = state.doc.line(6);
    const existsFold = foldable(state, existsLine.from, existsLine.to)!;
    expect(state.doc.lineAt(existsFold.from).text.trim()).toBe("AND EXISTS (");
    expect(state.doc.lineAt(existsFold.to).text.trim()).toBe(")");
    // A plain one-line value list (`VALUES (…)`) is not folded.
    const valuesState = EditorState.create({
      doc: "INSERT INTO t VALUES (1, 2, 3);",
      extensions: [support!.language],
    });
    ensureSyntaxTree(valuesState, valuesState.doc.length, 1000);
    const vLine = valuesState.doc.line(1);
    expect(foldable(valuesState, vLine.from, vLine.to)).toBeNull();
  });

  it("folds the SELECT part of a statement", async () => {
    const support = await loadSupport(findLanguageDescription("SQL", "/tmp/data.sql")!);
    // A standalone multi-line SELECT folds as a whole from its first line.
    const selectState = EditorState.create({
      doc: "SELECT x, y\nFROM s\nWHERE z > 1;",
      extensions: [support!.language],
    });
    ensureSyntaxTree(selectState, selectState.doc.length, 1000);
    const selectFold = foldable(selectState, selectState.doc.line(1).from, selectState.doc.line(1).to)!;
    expect(selectState.doc.lineAt(selectFold.from).text.trim()).toBe("SELECT x, y");
    expect(selectState.doc.lineAt(selectFold.to).text.trim()).toBe("WHERE z > 1;");

    // An `INSERT ... SELECT` folds only the SELECT part, keeping the INSERT header visible.
    const insertState = EditorState.create({
      doc: "INSERT INTO t (a, b)\nSELECT x, y\nFROM s\nWHERE z > 1;",
      extensions: [support!.language],
    });
    ensureSyntaxTree(insertState, insertState.doc.length, 1000);
    const insertFold = foldable(insertState, insertState.doc.line(2).from, insertState.doc.line(2).to)!;
    expect(insertState.doc.lineAt(insertFold.from).text.trim()).toBe("SELECT x, y");
    // The INSERT line itself has no fold.
    expect(foldable(insertState, insertState.doc.line(1).from, insertState.doc.line(1).to)).toBeNull();

    // A SELECT inside a subquery is not the statement's own: only its parentheses fold.
    const updateState = EditorState.create({
      doc: "UPDATE t\nSET a = 1\nWHERE id IN (SELECT id\n  FROM s);",
      extensions: [support!.language],
    });
    ensureSyntaxTree(updateState, updateState.doc.length, 1000);
    const subquery = foldable(updateState, updateState.doc.line(3).from, updateState.doc.line(3).to)!;
    expect(updateState.sliceDoc(subquery.from, subquery.to)).toBe("SELECT id\n  FROM s");
  });

  it("colours PHP attribute names as Metadata and leaves their arguments alone", async () => {
    const support = await loadSupport(findLanguageDescription("PHP", "/tmp/palette.php")!);
    const source = "<?php #[ORM\\Column(length: 50), Id] class A {}";
    const found: Array<[string, string]> = [];
    highlightTree(
      support!.language.parser.parse(source),
      tagHighlighter([
        { tag: t.annotation, class: "meta" },
        { tag: t.namespace, class: "namespace" },
        { tag: t.number, class: "number" },
        { tag: [t.punctuation, t.operator], class: "punct" },
      ]),
      // A tag set twice (inherited and own) repeats its class.
      (from, to, style) => found.push([source.slice(from, to), [...new Set(style.split(" "))].join(" ")]),
    );
    expect(found).toEqual([
      ["#[", "meta"],
      ["ORM", "meta"],
      ["\\", "meta"],
      ["Column", "meta"],
      ["(", "punct"],
      [":", "punct"],
      ["50", "number"],
      [")", "punct"],
      [",", "punct"],
      ["Id", "meta"],
      ["]", "meta"],
      ["{", "punct"],
      ["}", "punct"],
    ]);
  });

  it("distinguishes PHP classes, method declarations and fields for imported schemes", async () => {
    const support = await loadSupport(findLanguageDescription("PHP", "/tmp/palette.php")!);
    const source = "<?php class Palette extends BasePalette { var $name; function example() {} }";
    const found: Array<[string, string]> = [];
    highlightTree(
      support!.language.parser.parse(source),
      tagHighlighter([
        { tag: t.className, class: "class" },
        { tag: t.function(t.definition(t.variableName)), class: "function" },
        { tag: t.definition(t.propertyName), class: "field" },
      ]),
      (from, to, style) => found.push([source.slice(from, to), style]),
    );
    expect(found).toEqual([
      ["Palette", "class"],
      ["BasePalette", "class"],
      ["$name", "field"],
      ["example", "function"],
    ]);
  });

  it.each([
    ["a long sequence", 20_000, (length: number) => Array.from({ length }, (_, i) => `- item${i}\n`).join("")],
    // Distinct single-character keys pack four nodes into every two characters.
    [
      "a dense flow mapping",
      5_000,
      (length: number) => `{${Array.from({ length }, (_, i) => String.fromCharCode(0x4e00 + i)).join(",")}}`,
    ],
  ] as const)("traverses every YAML literal in %s", async (_, count, source) => {
    const support = await loadSupport(findLanguageDescription("YAML", "/p/compose.yaml")!);
    const cursor = support!.language.parser.parse(source(count)).cursor();
    let visits = 0;
    let literals = 0;
    while (cursor.next()) {
      // A wrapped TreeBuffer index can make next() revisit the same nodes forever.
      if (++visits > 5 * count) throw new Error("YAML tree traversal did not finish");
      if (cursor.type?.name === "Literal") literals++;
    }
    expect(literals).toBe(count);
  });

  it("highlights YAML mappings after comment lines across the default buffer boundary", async () => {
    const support = await loadSupport(findLanguageDescription("YAML", "/p/application.yml")!);
    // Put the mapping on the default 1024-character buffer boundary (#1489).
    const source = `spring:\n  datasource:\n  # driver: a\n  # url: b\n    driver: c # d\n    url: ${"e".repeat(966)}\n`;
    const found: Array<[string, string]> = [];
    highlightTree(
      support!.language.parser.parse(source),
      tagHighlighter([
        { tag: t.lineComment, class: "comment" },
        { tag: t.keyword, class: "key" },
      ]),
      (from, to, style) => found.push([source.slice(from, to), style]),
    );
    expect(found).toEqual([
      ["spring", "key"],
      ["datasource", "key"],
      ["# driver: a", "comment"],
      ["# url: b", "comment"],
      ["driver", "key"],
      ["# d", "comment"],
      ["url", "key"],
    ]);
  });

  it("recognizes AsciiDoc files and loads their lightweight syntax mode", async () => {
    await Promise.all(
      ["/docs/guide.adoc", "/docs/guide.asciidoc"].map(async (path) => {
        const description = findLanguageDescription("AsciiDoc", path);
        expect(description?.name).toBe("AsciiDoc");
        const support = await loadSupport(description!);
        expect(support?.language).toBeTruthy();
      }),
    );
  });

  it("highlights log levels, timestamps, exception names and stack frames", async () => {
    const description = findLanguageDescription("Log", "/var/log/server.log");
    expect(description?.name).toBe("Log");
    const support = await loadSupport(description!);
    const doc = [
      "2024-05-01 12:00:00,123 ERROR [main] Boom: java.lang.IllegalStateException: bad",
      "\tat com.acme.Main.run(Main.java:42)",
      "\t... 3 more",
      "12:00:01.5 [warn] retry https://acme.test/x",
      "ts=1 level=info msg=started",
      "INFOS and errors stay plain, DEBUG does not",
    ].join("\n");
    const highlighter = tagHighlighter([
      { tag: t.invalid, class: "error" },
      { tag: logWarning, class: "warn" },
      { tag: t.string, class: "info" },
      { tag: t.comment, class: "dim" },
      { tag: t.number, class: "time" },
      { tag: t.typeName, class: "type" },
      { tag: t.link, class: "link" },
    ]);
    const highlighted: [string, string][] = [];
    highlightTree(support!.language.parser.parse(doc), highlighter, (from, to, style) => {
      highlighted.push([doc.slice(from, to), style]);
    });
    expect(highlighted).toEqual([
      ["2024-05-01 12:00:00,123", "time"],
      ["ERROR", "error"],
      ["java.lang.IllegalStateException", "type"],
      ["\tat com.acme.Main.run(Main.java:42)", "dim"],
      ["\t... 3 more", "dim"],
      ["12:00:01.5", "time"],
      ["warn", "warn"],
      ["https://acme.test/x", "link"],
      ["info", "info"],
      ["DEBUG", "dim"],
    ]);
  });

  it("highlights the levels of .NET, Serilog and Monolog lines", async () => {
    const support = await loadSupport(findLanguageDescription("Log", "/storage/logs/laravel.log")!);
    const doc = [
      "fail: Shop.Api[0]",
      "      warn: not a header",
      "00:50:27 dbug: Shop.Api[0] info",
      "[00:50:27 WRN] slow",
      "2026-12-24 00:50:27.789 +03:00 [INF] up",
      "[2026-12-24 00:50:27] local.EMERGENCY: down",
      "see local.ERROR: and [INF]",
    ].join("\n");
    const highlighter = tagHighlighter([
      { tag: t.invalid, class: "error" },
      { tag: logWarning, class: "warn" },
      { tag: t.string, class: "info" },
      { tag: t.comment, class: "dim" },
    ]);
    const highlighted: [string, string][] = [];
    highlightTree(support!.language.parser.parse(doc), highlighter, (from, to, style) => {
      highlighted.push([doc.slice(from, to), style]);
    });
    expect(highlighted).toEqual([
      ["fail", "error"],
      ["dbug", "dim"],
      ["WRN", "warn"],
      ["INF", "info"],
      ["EMERGENCY", "error"],
    ]);
  });

  it("highlights the keys and the level of JSON log lines", async () => {
    const support = await loadSupport(findLanguageDescription("Log", "/var/log/api.log")!);
    const highlighter = tagHighlighter([
      { tag: t.invalid, class: "error" },
      { tag: logWarning, class: "warn" },
      { tag: t.string, class: "info" },
      { tag: t.comment, class: "dim" },
      { tag: t.propertyName, class: "key" },
      { tag: t.attributeValue, class: "text" },
      { tag: t.bool, class: "bool" },
    ]);
    const tokens = (line: string) => {
      const highlighted: [string, string][] = [];
      highlightTree(support!.language.parser.parse(line), highlighter, (from, to, style) => {
        highlighted.push([line.slice(from, to), style]);
      });
      return highlighted;
    };

    expect(tokens('{"level":"error","msg":"no \\"level\\": \\"info\\" here","ok":false}')).toEqual([
      ['"level"', "key"],
      ['"error"', "error"],
      ['"msg"', "key"],
      ['"no \\"level\\": \\"info\\" here"', "text"],
      ['"ok"', "key"],
      ["false", "bool"],
    ]);
    // The level after other fields, spaced, in any case, under the names the console knows.
    expect(tokens('{ "msg": "slow, ERROR", "log.level" : "WARN" }')).toEqual([
      ['"msg"', "key"],
      ['"slow, ERROR"', "text"],
      ['"log.level"', "key"],
      ['"WARN"', "warn"],
    ]);
    expect(tokens('api-1 | {"@level":"Debug"}')).toEqual([
      ['"@level"', "key"],
      ['"Debug"', "dim"],
    ]);
    // One field per line, and a second level in a nested object.
    expect(tokens('  "severity": "info",')).toEqual([
      ['"severity"', "key"],
      ['"info"', "info"],
    ]);
    expect(tokens('{"lvl":"info","cause":{"level":"fatal"}}')).toEqual([
      ['"lvl"', "key"],
      ['"info"', "info"],
      ['"cause"', "key"],
      ['"level"', "key"],
      ['"fatal"', "error"],
    ]);
    // Other keys, values that only start like a level, and quoted text in prose are not levels.
    expect(tokens('{"loglevel":"error","level":"errors","level":30,"tags":["level","error"]}')).toEqual([
      ['"loglevel"', "key"],
      ['"error"', "text"],
      ['"level"', "key"],
      ['"errors"', "text"],
      ['"level"', "key"],
      ['"tags"', "key"],
      ['"level"', "text"],
      ['"error"', "text"],
    ]);
    expect(tokens('cannot open "level": "error"')).toEqual([
      ['"level"', "text"],
      ['"error"', "text"],
    ]);
  });

  it("assigns highlight tags to AsciiDoc syntax", async () => {
    const support = await loadSupport(findLanguageDescription("AsciiDoc", "/docs/guide.adoc")!);
    const doc = [
      "= Guide",
      ":toc: left",
      "----",
      "const example = true;",
      "----",
      "*bold* _italic_ `code` https://example.com",
      "// Comment",
    ].join("\n");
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
    const highlighted: [string, string][] = [];
    highlightTree(support!.language.parser.parse(doc), highlighter, (from, to, style) => {
      highlighted.push([doc.slice(from, to), style]);
    });
    expect(highlighted).toEqual([
      ["= Guide", "heading"],
      [":toc: left", "attribute"],
      ["----", "meta"],
      ["const example = true;", "monospace"],
      ["----", "meta"],
      ["*bold*", "strong"],
      ["_italic_", "emphasis"],
      ["`code`", "monospace"],
      ["https://example.com", "link"],
      ["// Comment", "comment"],
    ]);
  });

  it("recognizes reStructuredText files and highlights their syntax", async () => {
    expect(findLanguageDescription("reStructuredText", "/docs/index.rst")?.name).toBe("reStructuredText");
    const support = await loadSupport(findLanguageDescription("reStructuredText", "/docs/index.rst")!);
    const state = EditorState.create({ extensions: support!.language });
    expect(state.languageDataAt("commentTokens", 0)).toEqual([{ line: ".." }]);
    const doc = [
      "=====",
      "Guide",
      "=====",
      "",
      "Intro",
      "-----",
      "",
      "Some **bold**, *em*, ``code``, :py:func:`len`, `Docs <https://example.com>`_ and target_.",
      "See https://example.com and |sub|.",
      "",
      "Example::",
      "",
      "   Not a title",
      "   -----------",
      "",
      ".. code-block:: python",
      "   :linenos:",
      "",
      "   x = 1",
      "",
      ".. _target:",
      "",
      ".. a comment",
      "   continued",
      "",
      ":field: value",
      "",
      "A paragraph",
      "-----",
      "",
      "Two lines of",
      "a paragraph",
      "------------",
    ].join("\n");
    const highlighter = tagHighlighter([
      { tag: t.heading, class: "heading" },
      { tag: t.strong, class: "strong" },
      { tag: t.emphasis, class: "emphasis" },
      { tag: t.monospace, class: "monospace" },
      { tag: t.keyword, class: "keyword" },
      { tag: t.string, class: "string" },
      { tag: t.link, class: "link" },
      { tag: t.url, class: "url" },
      { tag: t.variableName, class: "variable" },
      { tag: t.attributeName, class: "attribute" },
      { tag: t.labelName, class: "label" },
      { tag: t.comment, class: "comment" },
    ]);
    const highlighted: [string, string][] = [];
    highlightTree(support!.language.parser.parse(doc), highlighter, (from, to, style) => {
      highlighted.push([doc.slice(from, to), style]);
    });
    expect(highlighted).toEqual([
      ["=====\nGuide\n=====", "heading"],
      ["Intro\n-----", "heading"],
      ["**bold**", "strong"],
      ["*em*", "emphasis"],
      ["``code``", "monospace"],
      [":py:func:", "keyword"],
      ["`len`", "string"],
      ["`Docs <https://example.com>`_", "link"],
      ["target_", "link"],
      ["https://example.com", "url"],
      ["|sub|", "variable"],
      ["Not a title", "monospace"],
      ["-----------", "monospace"],
      [".. code-block::", "keyword"],
      [":linenos:", "attribute"],
      ["x = 1", "monospace"],
      [".. _target:", "label"],
      [".. a comment", "comment"],
      ["continued", "comment"],
      [":field:", "attribute"],
      ["A paragraph\n-----", "heading"],
    ]);
  });

  it("preserves Unicode heading offsets with CRLF and skips escaped markup", async () => {
    const support = await loadSupport(findLanguageDescription("reStructuredText", "guide.rst")!);
    const doc =
      "=========\r\n 中文😀\r\n=========\r\n\r\n子章节\r\n------\r\n\r\n\\*plain* and \\`plain` and **strong**";
    const highlighted: [string, string][] = [];
    highlightTree(
      support!.language.parser.parse(doc),
      tagHighlighter([
        { tag: t.heading, class: "heading" },
        { tag: t.strong, class: "strong" },
        { tag: t.emphasis, class: "emphasis" },
        { tag: t.string, class: "string" },
      ]),
      (from, to, style) => highlighted.push([doc.slice(from, to), style]),
    );
    expect(highlighted).toEqual([
      ["=========\r\n 中文😀\r\n=========", "heading"],
      ["子章节\r\n------", "heading"],
      ["**strong**", "strong"],
    ]);
  });

  it("counts the indentation of short overlined titles", async () => {
    const support = await loadSupport(findLanguageDescription("reStructuredText", "guide.rst")!);
    const doc = "===\n  Hi\n===";
    const headings: string[] = [];
    highlightTree(
      support!.language.parser.parse(doc),
      tagHighlighter([{ tag: t.heading, class: "heading" }]),
      (from, to) => headings.push(doc.slice(from, to)),
    );
    expect(headings).toEqual([]);
  });

  it.each(["js", "mjs", "cjs", "jsx", "tsx"])("highlights JSX inside .%s files", async (extension) => {
    const support = await loadSupport(findLanguageDescription(null, `/p/preview.${extension}`)!);
    const source = [
      "const previews = [",
      "  { render: (enabled, card) => {",
      "    return <Indicator active={Boolean(card.ready) && enabled}",
      "      onToggle={async (next) => { await updatePreview(card, next); }} />;",
      "  } },",
      "  { render: (enabled, card) => {",
      "    return <section className={palette.toolbar}>",
      "      <button onClick={() => updatePreview(card, !enabled)}>Preview</button>",
      "    </section>;",
      "  } },",
      "];",
    ].join("\n");
    const tree = support!.language.parser.parse(source);
    const errors: number[] = [];
    tree.iterate({
      enter(node) {
        if (node.type.isError) errors.push(node.from);
      },
    });
    expect(errors).toEqual([]);
    const found: Array<[string, string]> = [];
    highlightTree(
      tree,
      tagHighlighter([
        { tag: t.tagName, class: "tag" },
        { tag: t.attributeName, class: "attribute" },
      ]),
      (from, to, style) => found.push([source.slice(from, to), style]),
    );
    expect(found).toEqual([
      ["Indicator", "tag"],
      ["active", "attribute"],
      ["onToggle", "attribute"],
      ["section", "tag"],
      ["className", "attribute"],
      ["button", "tag"],
      ["onClick", "attribute"],
      ["button", "tag"],
      ["section", "tag"],
    ]);
  });

  it.each(["js", "mjs", "cjs"])("keeps ordinary .%s syntax distinct from JSX", async (extension) => {
    const support = await loadSupport(findLanguageDescription("JavaScript", `/p/compare.${extension}`)!);
    const source = [
      "const less = (left, right) => left < right && right > 0;",
      "const shifted = count << 2;",
      "const value = item?.value ?? 0;",
      "const label = `value: ${value}`;",
      "const literal = '<Indicator active />';",
      "// <section className='example'>",
    ].join("\n");
    const unexpected: string[] = [];
    support!.language.parser.parse(source).iterate({
      enter(node) {
        if (node.type.isError || node.name.startsWith("JSX")) unexpected.push(node.name);
      },
    });
    expect(unexpected).toEqual([]);
  });

  it.each(["js", "mjs", "cjs"])("keeps highlighting a .%s file after a Flow-style generic", async (extension) => {
    const support = await loadSupport(findLanguageDescription("JavaScript", `/p/generic.${extension}`)!);
    const source = [
      "class A {",
      "  create(data: string): Promise<number> {",
      '    const x = "hello";',
      "    return 1;",
      "  }",
      "}",
    ].join("\n");
    const found: string[] = [];
    highlightTree(
      support!.language.parser.parse(source),
      tagHighlighter([
        { tag: t.keyword, class: "keyword" },
        { tag: t.string, class: "string" },
        { tag: t.number, class: "number" },
        { tag: t.typeName, class: "type" },
      ]),
      (from, to) => found.push(source.slice(from, to)),
    );
    // A `<number>` read as a JSX tag used to swallow the rest of the file.
    expect(found).toEqual(["class", "string", "Promise", "const", '"hello"', "return", "1"]);
  });

  it("re-parses .js incrementally across the JSX dialect switch", async () => {
    const support = await loadSupport(findLanguageDescription("JavaScript", "/p/generic.js")!);
    const source = [
      "class A {",
      "  create(data: string): Promise<number> {",
      '    const x = "hello";',
      "    return 1;",
      "  }",
      "}",
    ].join("\n");
    const parser = support!.language.parser;
    const at = source.length;
    const insert = "\nconst el = <div>text</div>;";
    const edited = source + insert;
    // The first tree comes from the plain-JS parser (no close marker); adding one switches dialects.
    const fragments = TreeFragment.applyChanges(TreeFragment.addTree(parser.parse(source)), [
      { fromA: at, toA: at, fromB: at, toB: at + insert.length },
    ]);
    let incremental = null;
    const parse = parser.startParse(edited, fragments);
    for (;;) {
      incremental = parse.advance();
      if (incremental) break;
    }
    expect(incremental!.toString()).toBe(parser.parse(edited).toString());
    // And back: removing the marker switches the other way.
    const back = TreeFragment.applyChanges(TreeFragment.addTree(incremental!), [
      { fromA: at, toA: at + insert.length, fromB: at, toB: at },
    ]);
    let restored = null;
    const restore = parser.startParse(source, back);
    for (;;) {
      restored = restore.advance();
      if (restored) break;
    }
    expect(restored!.toString()).toBe(parser.parse(source).toString());
  });

  it("preserves TypeScript angle assertions and generic arrow functions", async () => {
    const support = await loadSupport(findLanguageDescription("TypeScript", "/p/example.ts")!);
    const source = "const item = <Item>value; const identity = <T>(value: T): T => value;";
    const unexpected: string[] = [];
    support!.language.parser.parse(source).iterate({
      enter(node) {
        if (node.type.isError || node.name.startsWith("JSX")) unexpected.push(node.name);
      },
    });
    expect(unexpected).toEqual([]);
  });

  it("styles `?.` like `.` in JavaScript and TypeScript", async () => {
    const highlighter = tagHighlighter([{ tag: t.derefOperator, class: "deref" }]);
    const cases = [
      ["JavaScript", "/p/a.js"],
      ["TypeScript", "/p/a.ts"],
      ["JSX", "/p/a.jsx"],
      ["TSX", "/p/a.tsx"],
    ] as const;
    await Promise.all(
      cases.map(async ([mode, path]) => {
        const support = await loadSupport(findLanguageDescription(mode, path)!);
        const doc = "a?.b.c?.();";
        const derefs: string[] = [];
        highlightTree(support!.language.parser.parse(doc), highlighter, (from, to) => derefs.push(doc.slice(from, to)));
        expect(derefs, mode).toEqual(["?.", ".", "?."]);
      }),
    );
  });

  it('keeps C++ namespace and extern "C" contents at the level of their braces', async () => {
    const support = await loadSupport(findLanguageDescription("C++", "/p/a.cpp")!);
    const doc = [
      "namespace foo {",
      "class Bar {",
      "  int x;",
      "};",
      "namespace inner {",
      "void f() {",
      "  g();",
      "}",
      "}  // namespace inner",
      "}  // namespace foo",
      'extern "C" {',
      "int h();",
      "}",
    ].join("\n");
    const state = EditorState.create({ doc, extensions: [support!, EditorState.tabSize.of(2)] });
    const indent = (line: number) => getIndentation(state, state.doc.line(line).from);
    expect([2, 3, 4, 5, 6, 7, 9, 10, 12, 13].map(indent)).toEqual([0, 2, 0, 0, 0, 2, 0, 0, 0, 0]);
  });

  it("keeps an annotation above a declaration on its own indentation after Enter", async () => {
    const support = await loadSupport(findLanguageDescription("Java", "/p/A.java")!);
    const enter = (doc: string, at = doc.length) => {
      const view = new EditorView({
        state: EditorState.create({
          doc,
          selection: EditorSelection.cursor(at),
          extensions: [support!],
        }),
        parent: document.body,
      });
      insertNewlineAndIndent(view);
      const out = view.state.doc.toString();
      view.destroy();
      return out;
    };
    // An annotation ends the declaration it annotates: the next line keeps its indentation.
    expect(enter("@RestController")).toBe("@RestController\n");
    expect(enter("@RestController\npublic class A {}", 15)).toBe("@RestController\n\npublic class A {}");
    expect(enter('@RequestMapping("/zhyz/zhyzposition")')).toBe('@RequestMapping("/zhyz/zhyzposition")\n');
    expect(enter('@Api(value = "PositionController", tags = "职位")')).toBe(
      '@Api(value = "PositionController", tags = "职位")\n',
    );
    expect(enter('@Api(\n    value = "x"\n)')).toBe('@Api(\n    value = "x"\n)\n');
    expect(enter("class A {\n    @Override")).toBe("class A {\n    @Override\n    ");
    expect(enter("class A {\n    @Override\n    void f() {}\n}", 23)).toBe(
      "class A {\n    @Override\n    \n    void f() {}\n}",
    );
    expect(enter('class A {\n    void f() {\n        @SuppressWarnings("x")')).toBe(
      'class A {\n    void f() {\n        @SuppressWarnings("x")\n        ',
    );
    // An incomplete annotation still continues onto an indented line, and code indents as usual.
    expect(enter("@Api(")).toBe("@Api(\n  ");
    expect(enter("class A {\n  void f() {\n    if (x) {")).toBe("class A {\n  void f() {\n    if (x) {\n      ");
    expect(enter("@interface Foo {")).toBe("@interface Foo {\n  ");
  });

  it("continues an unfinished field or constant declaration on an indented line after Enter", async () => {
    const support = await loadSupport(findLanguageDescription("Java", "/p/A.java")!);
    const enter = (doc: string) => {
      const state = EditorState.create({ doc, extensions: [support!, indentUnit.of("    ")] });
      return getIndentation(new IndentContext(state, { simulateBreak: doc.length }), doc.length);
    };
    // A member's initializer continues one level deeper, as a local variable's does in a method body.
    expect(enter("class A {\n    void f() {\n        String s =")).toBe(12);
    expect(enter("class A {\n    private final Map<String, Integer> m =")).toBe(8);
    expect(enter('class A {\n    String s = "a" +')).toBe(8);
    expect(enter("class A {\n    Runnable r = () ->")).toBe(8);
    expect(enter("interface I {\n    int X = 1 +")).toBe(8);
    expect(enter("enum E {\n    A;\n    int x = a +")).toBe(8);
    expect(enter("record R(int a) {\n    static int x = a +")).toBe(8);
    // A finished declaration, a block opened in the initializer and an annotation keep their own indentation.
    expect(enter("class A {\n    int x = 1;")).toBe(4);
    expect(enter('class A {\n    static final String S = "a"\n            + "b";')).toBe(4);
    expect(enter("class A {\n    Runnable r = () -> {")).toBe(8);
    expect(enter("class A {\n    int[] a = {")).toBe(8);
    expect(enter("class A {\n    @Override")).toBe(4);
    expect(enter("class A {\n    @Override\n")).toBe(4);
    // Mid-file, with members and the closing brace after the caret.
    const mid = "class A {\n    Map<String, Integer> m =\n    int y;\n}";
    const midState = EditorState.create({ doc: mid, extensions: [support!, indentUnit.of("    ")] });
    const at = mid.indexOf("=") + 1;
    expect(getIndentation(new IndentContext(midState, { simulateBreak: at }), at)).toBe(8);
    // Two block comments do not hide the code between them.
    expect(enter("class A {\n    @A /* note */\n    int x = /* units */")).toBe(8);
    // A long run of slashes after an annotation is one line comment, not a backtracking trap.
    const started = performance.now();
    expect(enter(`class A {\n    @Deprecated\n    ${"/".repeat(40)}\n    int x =`)).toBe(8);
    expect(performance.now() - started).toBeLessThan(500);
    // A text block's content, closed or not, keeps the stock indentation.
    const reindent = (doc: string, line: number) => {
      const state = EditorState.create({ doc, extensions: [support!, indentUnit.of("    ")] });
      return getIndentation(state, state.doc.line(line).from);
    };
    const breakAt = (doc: string, pos: number) => {
      const state = EditorState.create({ doc, extensions: [support!, indentUnit.of("    ")] });
      return getIndentation(new IndentContext(state, { simulateBreak: pos }), pos);
    };
    expect(enter('class A {\n    String s = """\n        abc')).toBe(4);
    expect(reindent('class A {\n    String s = """\n        abc\n', 4)).toBe(4);
    expect(enter('interface I {\n    String S = """\n        ab')).toBe(4);
    expect(enter('class A {\n    Supplier<String> s = () -> """\n        ab')).toBe(4);
    expect(enter('class A {\n    String s = """')).toBe(4);
    const open = 'class A {\n    String s = """;\n    int y;\n}';
    expect(breakAt(open, open.indexOf('""";') + 3)).toBe(4);
    const sql = 'class A {\n    // language=sql\n    String s = """\n        select x\n        """;\n}';
    expect(breakAt(sql, sql.indexOf("select x") + 8)).toBe(4);
    expect(reindent(sql, 4)).toBe(4);
    expect(enter('class A {\n    // language=sql\n    String s = """\n        select x')).toBe(4);
    const closed = 'class A {\n    String s = """\n        abcdef\n        """;\n}';
    for (const pos of [closed.indexOf('"""') + 3, closed.indexOf("def"), closed.lastIndexOf('"""')])
      expect(breakAt(closed, pos), String(pos)).toBe(4);
    expect([3, 4].map((line) => reindent(closed, line))).toEqual([4, 4]);
    // After the closing quotes the declaration continues as usual.
    expect(breakAt(closed, closed.lastIndexOf(";"))).toBe(8);
    expect(enter('class A {\n    String s = """\n        a\n        """ +')).toBe(8);
    const block = 'class A {\n    String s = """\n    abcdef\n    """;\n}';
    const view = new EditorView({
      state: EditorState.create({
        doc: block,
        selection: EditorSelection.cursor(block.indexOf("def")),
        extensions: [support!, indentUnit.of("    ")],
      }),
      parent: document.body,
    });
    insertNewlineAndIndent(view);
    expect(view.state.doc.toString()).toBe('class A {\n    String s = """\n    abc\n    def\n    """;\n}');
    view.destroy();
  });

  it("leaves the next member's line to the body when a declaration misses its semicolon", async () => {
    const support = await loadSupport(findLanguageDescription("Java", "/p/A.java")!);
    const lines = (doc: string, from: number, to: number) => {
      const state = EditorState.create({ doc, extensions: [support!, indentUnit.of("    ")] });
      const out: (number | null)[] = [];
      for (let n = from; n <= to; n++) out.push(getIndentation(state, state.doc.line(n).from));
      return out;
    };
    expect(lines("class A {\n    int x = 1\n    int y;\n}", 3, 4)).toEqual([4, 0]);
    expect(lines("class A {\n    int x = 1\n    int y;\n    @Override\n    void f() {}\n}", 3, 6)).toEqual([
      4, 4, 4, 0,
    ]);
    expect(lines("class A {\n    int x =\n}", 3, 3)).toEqual([0]);
    expect(lines("interface I {\n    int X = 1\n    int Y = 2;\n}", 3, 4)).toEqual([4, 0]);
    expect(lines("interface I {\n    int X =\n}", 3, 3)).toEqual([0]);
    expect(lines("enum E {\n    A;\n    int x = 1\n    int y;\n}", 4, 5)).toEqual([4, 0]);
    expect(lines("record R(int a) {\n    static int x = 1\n    static int y;\n}", 3, 4)).toEqual([4, 0]);
    expect(lines("class A {\n    int x = 1\n    void f() {\n    }\n}", 3, 5)).toEqual([4, 4, 0]);
    expect(lines("class A {\n    int x = (1 + ;\n    int y;\n}", 3, 4)).toEqual([4, 0]);
    expect(lines("class A {\n    int x = foo(;\n    int y;\n    void g() {}\n}", 3, 5)).toEqual([4, 4, 0]);
    expect(lines("class A {\n    int x = 1\n    // next\n    int y;\n}", 3, 5)).toEqual([4, 4, 0]);
    expect(lines("class A {\n    int x = 1\n    /** d */\n    int y;\n}", 3, 5)).toEqual([4, 4, 0]);
    // An initializer's `{` on a line of its own stays at the member's column.
    expect(lines("class A {\n    int[] b =\n    {\n        1\n    };\n}", 3, 3)).toEqual([4]);
    // The declaration's own continuation lines still continue.
    expect(lines("class A {\n    String s = a\n            + b\n    int y;\n}", 3, 4)).toEqual([8, 4]);
    const breakAt = (doc: string, pos: number) => {
      const state = EditorState.create({ doc, extensions: [support!, indentUnit.of("    ")] });
      return getIndentation(new IndentContext(state, { simulateBreak: pos }), pos);
    };
    const one = "class A {\n    int x = 1\n    int y;\n}";
    expect(breakAt(one, one.indexOf("1") + 1)).toBe(8);
    const plus = "class A {\n    String s = a +\n    void f() {}\n}";
    expect(breakAt(plus, plus.indexOf("+") + 1)).toBe(8);
  });

  it("keeps an annotated member's lines at the member's indentation", async () => {
    const support = await loadSupport(findLanguageDescription("Java", "/p/A.java")!);
    const doc = [
      "class A {",
      "    @Autowired",
      "    private Foo foo;",
      "    @Id",
      "    Foo bar;",
      '    @Value("x") // note',
      "    static final int Y = 1;",
      "    @Override",
      "",
      "    private Foo baz;",
      "}",
      "interface I {",
      "    @Deprecated",
      "    int X = 1;",
      "}",
    ].join("\n");
    const state = EditorState.create({ doc, extensions: [support!, indentUnit.of("    ")] });
    const indent = (line: number) => getIndentation(state, state.doc.line(line).from);
    expect([3, 5, 7, 9, 10, 14].map(indent)).toEqual([4, 4, 4, 4, 4, 4]);
  });

  it("colours `this`, `super` and Rust's `self` as keywords", async () => {
    const highlighter = tagHighlighter([
      { tag: t.keyword, class: "keyword" },
      { tag: t.self, class: "self" },
      { tag: t.atom, class: "atom" },
    ]);
    const cases = [
      ["Java", "/p/A.java", "class A extends B { A() { super(); this.a = 1; } }", ["super", "this"]],
      ["JavaScript", "/p/a.js", "class A extends B { m() { super.m(); this.a = 1; } }", ["super", "this"]],
      ["TypeScript", "/p/a.ts", "class A extends B { m() { super.m(); this.a = 1; } }", ["super", "this"]],
      ["C++", "/p/a.cpp", "void A::m() { this->a = 1; }", ["this"]],
      ["Rust", "/p/a.rs", "impl A { fn m(&self) { self.a = 1; } }", ["self", "self"]],
    ] as const;
    await Promise.all(
      cases.map(async ([mode, path, doc, expected]) => {
        const support = await loadSupport(findLanguageDescription(mode, path)!);
        const found: Array<[string, string]> = [];
        highlightTree(support!.language.parser.parse(doc), highlighter, (from, to, style) =>
          found.push([doc.slice(from, to), style]),
        );
        const words = new Set<string>(expected);
        expect(
          found.filter(([text]) => words.has(text)),
          mode,
        ).toEqual(expected.map((word) => [word, "keyword"]));
      }),
    );
  });

  it("tags Rust's macros and `self` for their own RustRover colours", async () => {
    const support = await loadSupport(findLanguageDescription("Rust", "/p/a.rs")!);
    const doc = 'impl A { fn m(&self) { println!("{}", self.a); std::vec![1]; let b = !true; } }';
    const found: string[] = [];
    highlightTree(
      support!.language.parser.parse(doc),
      tagHighlighter([
        { tag: rustMacro, class: "macro" },
        { tag: rustSelf, class: "self" },
      ]),
      (from, to, style) => found.push(`${doc.slice(from, to)}:${style}`),
    );
    // Macro arguments are token trees to the grammar: `self` there takes no colour of its own.
    expect(found).toEqual(["self:self", "println:macro", "!:macro", "vec:macro", "!:macro"]);
  });

  it("leaves Java statement labels uncoloured, unlike JavaScript's", async () => {
    const highlighter = tagHighlighter([
      { tag: t.labelName, class: "label" },
      { tag: t.variableName, class: "variable" },
    ]);
    const labels = async (mode: string, path: string, doc: string) => {
      const support = await loadSupport(findLanguageDescription(mode, path)!);
      const found: string[] = [];
      highlightTree(support!.language.parser.parse(doc), highlighter, (from, to, style) =>
        found.push(`${doc.slice(from, to)}:${style}`),
      );
      return found.filter((s) => s.startsWith("outer"));
    };
    expect(await labels("Java", "/p/A.java", "class A { void f() { outer: for (;;) { break outer; } } }")).toEqual([
      "outer:variable",
      "outer:variable",
    ]);
    expect(await labels("JavaScript", "/p/a.js", "outer: for (;;) { break outer; }")).toEqual([
      "outer:label",
      "outer:label",
    ]);
  });

  it("colours Java primitive types as keywords", async () => {
    const highlighter = tagHighlighter([
      { tag: t.keyword, class: "keyword" },
      { tag: t.standard(t.typeName), class: "builtin-type" },
    ]);
    const primitives = ["int", "long", "double", "float", "boolean", "char", "byte", "short"];
    const doc = `class A { ${primitives.map((p, i) => `${p} f${i};`).join(" ")} void m() { int[] a = new int[1]; } }`;
    const support = await loadSupport(findLanguageDescription("Java", "/p/A.java")!);
    const styles = new Map<string, Set<string>>();
    highlightTree(support!.language.parser.parse(doc), highlighter, (from, to, style) => {
      const text = doc.slice(from, to);
      styles.set(text, (styles.get(text) ?? new Set()).add(style));
    });
    for (const word of [...primitives, "void"]) expect([...(styles.get(word) ?? [])], word).toEqual(["keyword"]);
  });

  it("recognizes go.mod and go.work files by mode and filename", async () => {
    const cases = [
      ["GoMod", "/project/go.mod"],
      [null, "/project/go.mod"],
      ["GoMod", "/project/go.work"],
      [null, "/project/go.work"],
    ] as const;
    await Promise.all(
      cases.map(async ([mode, path]) => {
        const desc = findLanguageDescription(mode, path);
        expect(desc?.name).toBe("GoMod");
        const support = await loadSupport(desc!);
        expect(support?.language).toBeTruthy();
      }),
    );
  });

  const keywordHighlighter = tagHighlighter([{ tag: t.keyword, class: "keyword" }]);

  function keywords(language: Language, source: string) {
    const found: string[] = [];
    highlightTree(language.parser.parse(source), keywordHighlighter, (from, to) => found.push(source.slice(from, to)));
    return found;
  }

  it("colours Go's `default` branch like the other keywords", async () => {
    const support = await loadSupport(findLanguageDescription("Go", "/p/main.go")!);
    expect(keywords(support!.language, "switch x {\ncase 1:\ndefault:\n}")).toEqual(["switch", "case", "default"]);
  });

  it("distinguishes Go packages, methods, fields and builtins without gopls", async () => {
    const support = await loadSupport(findLanguageDescription("Go", "/p/main.go")!);
    const source = [
      "package main",
      'import clock "time"',
      "const Size = 1",
      "func (c Config) Demo(d clock.Duration) {",
      "  clock.Sleep(d)",
      "  c.Show(c.Name)",
      "  _ = make([]int, Size)",
      "  _ = new([]int)",
      "}",
    ].join("\n");
    const highlighter = tagHighlighter([
      { tag: t.namespace, class: "namespace" },
      { tag: t.typeName, class: "type" },
      { tag: t.function(t.propertyName), class: "call" },
      { tag: t.function(t.definition(t.variableName)), class: "declaration" },
      { tag: t.propertyName, class: "field" },
      { tag: t.constant(t.variableName), class: "constant" },
      { tag: t.standard(t.function(t.variableName)), class: "builtin" },
    ]);
    const found: Array<[string, string]> = [];
    highlightTree(support!.language.parser.parse(source), highlighter, (from, to, classes) => {
      found.push([source.slice(from, to), classes]);
    });
    expect(found).toEqual([
      ["main", "namespace"],
      ["clock", "namespace"],
      ["Size", "constant"],
      ["Config", "type"],
      ["Demo", "declaration"],
      ["clock", "namespace"],
      ["Duration", "type"],
      ["Sleep", "call"],
      ["Show", "call"],
      ["Name", "field"],
      ["make", "builtin"],
      ["int", "type"],
      ["new", "builtin"],
      ["int", "type"],
    ]);
  });

  it("colours Go nil, true and false with the keyword colour, not identifiers", async () => {
    const support = await loadSupport(findLanguageDescription("Go", "/p/main.go")!);
    const doc = [
      "package main",
      "var Nothing = nil",
      "func f() {",
      "  x := nil",
      "  y := true",
      "  z := false",
      "  println(x, y, z, Nothing)",
      "}",
      "",
    ].join("\n");
    const view = new EditorView({
      parent: document.body,
      state: completedSyntaxState(
        EditorState.create({ doc, extensions: [support!, syntaxHighlighting(openideaHighlightStyle)] }),
      ),
    });
    try {
      const literal = highlightingFor(view.state, [t.null])!;
      const variable = highlightingFor(view.state, [t.variableName])!;
      expect(literal).toBe(highlightingFor(view.state, [t.bool]));
      expect(literal).not.toBe(variable);
      const texts = (cls: string) =>
        [...view.contentDOM.querySelectorAll(`.${CSS.escape(cls)}`)].map((el) => el.textContent);
      expect(texts(literal)).toEqual(["nil", "nil", "true", "false"]);
      const rules = openideaHighlightStyle.module?.getRules() ?? "";
      const rule = (cls: string) => rules.split("\n").find((line) => line.startsWith(`.${cls} `)) ?? "";
      expect(rule(literal)).toContain("var(--syn-keyword");
      expect(rule(variable)).not.toContain("--syn-keyword");
    } finally {
      view.destroy();
    }
  });

  it("colours TOML keys as keywords in files, lock files and ```toml code blocks", async () => {
    await Promise.all(
      ["/p/Cargo.toml", "/p/uv.lock"].map(async (path) => {
        const support = await loadSupport(findLanguageDescription("TOML", path)!);
        expect(keywords(support!.language, '[package]\nname = "x"'), path).toEqual(["package", "name"]);
      }),
    );
    const fenced = fencedCodeMode("toml")!;
    expect(fenced.name).toBe("TOML");
    const language =
      fenced.language instanceof LanguageDescription ? (await fenced.language.load()).language : fenced.language;
    expect(keywords(language, 'name = "x"')).toEqual(["name"]);
  });

  const propertiesHighlighter = tagHighlighter([
    { tag: t.keyword, class: "keyword" },
    { tag: t.operator, class: "operator" },
    { tag: t.string, class: "string" },
    { tag: t.comment, class: "comment" },
    { tag: t.heading, class: "heading" },
  ]);

  function highlightProperties(language: Language, source: string) {
    const found: Array<[string, string]> = [];
    highlightTree(language.parser.parse(source), propertiesHighlighter, (from, to, style) =>
      found.push([source.slice(from, to), style]),
    );
    return found;
  }

  it("colours properties and .env keys as keywords, the first separator as an operator and the whole value as a string", async () => {
    const support = await loadSupport(findLanguageDescription("Properties files", "/p/.env")!);
    const source = [
      "APP_NAME=core-user",
      "DATABASE_URL=postgres://u:p@h:5432/db",
      "APP_KEY=base64:abc==",
      "key = value",
      "key: value",
      "export A=b",
      "# c",
      "[section]",
      "a=b\\",
      "  c",
      "=x",
      // A blank line ends a continued value.
      "d=e\\",
      "",
      "f=g",
    ].join("\n");
    expect(highlightProperties(support!.language, source)).toEqual([
      ["APP_NAME", "keyword"],
      ["=", "operator"],
      ["core-user", "string"],
      ["DATABASE_URL", "keyword"],
      ["=", "operator"],
      ["postgres://u:p@h:5432/db", "string"],
      ["APP_KEY", "keyword"],
      ["=", "operator"],
      ["base64:abc==", "string"],
      ["key ", "keyword"],
      ["=", "operator"],
      [" value", "string"],
      ["key", "keyword"],
      [":", "operator"],
      [" value", "string"],
      ["export A", "keyword"],
      ["=", "operator"],
      ["b", "string"],
      ["# c", "comment"],
      ["[section]", "heading"],
      ["a", "keyword"],
      ["=", "operator"],
      ["b\\", "string"],
      ["  c", "string"],
      ["=", "operator"],
      ["x", "string"],
      ["d", "keyword"],
      ["=", "operator"],
      ["e\\", "string"],
      ["f", "keyword"],
      ["=", "operator"],
      ["g", "string"],
    ]);
  });

  it("honours backslash escapes in properties keys and at the end of a value", async () => {
    const support = await loadSupport(findLanguageDescription("Properties files", "/p/app.properties")!);
    const source = [
      // `Properties.store` escapes `:` and `=` in keys.
      "http\\://example.com\\=1=home",
      // An escaped backslash before the separator does not escape it.
      "a\\\\=b",
      // An escaped backslash ends the value; an odd one continues it.
      "dir=C:\\\\",
      "next=1",
      "odd=a\\\\\\",
      "  b",
      "last=\\",
      "  \\\\",
      "z=2",
      // An escaped `#` starts a key, not a comment; a comment never continues.
      "\\#k=v",
      "# note\\",
      "y=3",
    ].join("\n");
    expect(highlightProperties(support!.language, source)).toEqual([
      ["http\\://example.com\\=1", "keyword"],
      ["=", "operator"],
      ["home", "string"],
      ["a\\\\", "keyword"],
      ["=", "operator"],
      ["b", "string"],
      ["dir", "keyword"],
      ["=", "operator"],
      ["C:\\\\", "string"],
      ["next", "keyword"],
      ["=", "operator"],
      ["1", "string"],
      ["odd", "keyword"],
      ["=", "operator"],
      ["a\\\\\\", "string"],
      ["  b", "string"],
      ["last", "keyword"],
      ["=", "operator"],
      ["\\", "string"],
      ["  \\\\", "string"],
      ["z", "keyword"],
      ["=", "operator"],
      ["2", "string"],
      ["\\#k", "keyword"],
      ["=", "operator"],
      ["v", "string"],
      ["# note\\", "comment"],
      ["y", "keyword"],
      ["=", "operator"],
      ["3", "string"],
    ]);
  });

  it("colours properties keys in ```ini and ```properties code blocks", async () => {
    await Promise.all(
      ["ini", "properties"].map(async (info) => {
        const fenced = fencedCodeMode(info)!;
        expect(fenced.name, info).toBe("Properties files");
        const language =
          fenced.language instanceof LanguageDescription ? (await fenced.language.load()).language : fenced.language;
        expect(highlightProperties(language, "a=b"), info).toEqual([
          ["a", "keyword"],
          ["=", "operator"],
          ["b", "string"],
        ]);
      }),
    );
  });
  it("colours Typst markup, embedded code and math", async () => {
    const support = await loadSupport(findLanguageDescription("Typst", "/p/notes.typ")!);
    const highlighter = tagHighlighter([
      { tag: t.keyword, class: "keyword" },
      { tag: t.comment, class: "comment" },
      { tag: t.heading, class: "heading" },
      { tag: t.strong, class: "strong" },
      { tag: t.emphasis, class: "emphasis" },
      { tag: t.string, class: "string" },
      { tag: t.number, class: "number" },
      { tag: t.function(t.variableName), class: "function" },
      { tag: t.labelName, class: "label" },
      { tag: t.monospace, class: "raw" },
      { tag: t.atom, class: "atom" },
    ]);
    const source = [
      "#set page(width: 10cm)",
      "// note",
      "= Intro <intro>",
      "Some *bold* and _it_ in snake_case, `raw` and $x^2$ see @intro.",
      "#let total = 1 + 2",
      "#if true [yes]",
      "```rust",
      "let x = 1;",
      "```",
    ].join("\n");
    const found: string[] = [];
    highlightTree(support!.language.parser.parse(source), highlighter, (from, to, cls) =>
      found.push(`${source.slice(from, to)}:${cls}`),
    );
    expect(found).toEqual(
      expect.arrayContaining([
        "#set:keyword",
        "page:function",
        "10cm:number",
        "// note:comment",
        "= Intro :heading",
        "<intro>:label",
        "*bold*:strong",
        "_it_:emphasis",
        "`raw`:raw",
        "$:keyword",
        "@intro:label",
        "#let:keyword",
        "1:number",
        "#if:keyword",
        "true:atom",
        "```rust:raw",
        "let x = 1;:raw",
      ]),
    );
    expect(found.filter((f) => f.endsWith(":emphasis"))).toEqual(["_it_:emphasis"]);
    expect(found).not.toContain("yes:keyword");
  });
});

describe("JSON comment tokens", () => {
  it.each([
    ["package.json", true],
    ["settings.JSON", true],
    ["events.jsonl", false],
    ["events.ndjson", false],
    ["bundle.json.map", false],
    ["composer.lock", false],
  ])("scopes the comment commands for %s", async (basename, allowsComments) => {
    const path = `/p/${basename}`;
    const support = await loadSupport(findLanguageDescription("JSON", path)!);
    const tokens = commentTokens(
      {
        id: "json",
        name: "JSON",
        extensions: ["json"],
        uiMode: "JSON",
        lineComment: "//",
        blockComment: ["/*", "*/"],
        indent: { tabSize: 2, insertSpaces: true },
      },
      "json",
      path,
    );
    const state = EditorState.create({ doc: "{}", extensions: [support!, tokens] });
    expect(state.languageDataAt("commentTokens", 0)).toEqual(
      allowsComments ? [{ line: "//", block: { open: "/*", close: "*/" } }] : [],
    );
  });
});

describe("Slint indentation", () => {
  it("indents element blocks by their braces under the C highlighting mode", async () => {
    const support = await loadSupport(findLanguageDescription("C", "/p/app.slint")!);
    const slint = commentTokens({
      id: "slint",
      name: "Slint",
      extensions: ["slint"],
      uiMode: "C",
      lineComment: "//",
      blockComment: ["/*", "*/"],
      indent: { tabSize: 4, insertSpaces: true },
    });
    const enter = (doc: string, at = doc.length) => {
      const view = new EditorView({
        state: EditorState.create({
          doc,
          selection: EditorSelection.cursor(at),
          extensions: [support!, slint, indentUnit.of("    ")],
        }),
        parent: document.body,
      });
      insertNewlineAndIndent(view);
      const out = view.state.doc.toString();
      view.destroy();
      return out;
    };
    const app = "export component App inherits Window {";
    expect(enter(app)).toBe(`${app}\n    `);
    expect(enter(`${app}}`, app.length)).toBe(`${app}\n    \n}`);
    expect(enter(`${app}\n    width: 100px;`)).toBe(`${app}\n    width: 100px;\n    `);
    // After a child element closes, the next line stays at the child's level.
    expect(enter(`${app}\n    Text {\n        text: "hi";\n    }`)).toBe(
      `${app}\n    Text {\n        text: "hi";\n    }\n    `,
    );
    expect(enter(`${app}\n    Text {\n    }\n    Rectangle {`)).toBe(
      `${app}\n    Text {\n    }\n    Rectangle {\n        `,
    );
  });
});

describe("language mode cache", () => {
  it("keeps the HTTP client mode for .http files after a Markdown http block", async () => {
    const unregister = registerLanguageMode(httpLanguageDescription);
    try {
      const block = fencedCodeMode("http")!.language;
      if (block instanceof LanguageDescription) await block.load();
      const support = await loadSupport(findLanguageDescription("HTTP", "/p/requests.http")!);
      expect(support?.language).toBe(httpLanguage);
    } finally {
      unregister();
    }
  });

  it("gives .http files the HTTP client mode when it registers after one was loaded", async () => {
    await loadSupport(findLanguageDescription("HTTP", "/p/a.http")!);
    const unregister = registerLanguageMode(httpLanguageDescription);
    try {
      const support = await loadSupport(findLanguageDescription("HTTP", "/p/b.http")!);
      expect(support?.language).toBe(httpLanguage);
    } finally {
      unregister();
    }
  });
});
