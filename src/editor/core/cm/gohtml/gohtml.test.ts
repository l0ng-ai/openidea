import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { foldable, getIndentation, indentUnit, matchBrackets } from "@codemirror/language";
import { buildParserFile } from "@lezer/generator";
import { TreeFragment, type SyntaxNode } from "@lezer/common";
import { highlightTree, tagHighlighter, tags as t } from "@lezer/highlight";
import { completedSyntaxState, completedSyntaxTree } from "@/test/syntax";
import { commentLine } from "../comments";
import { findLanguageDescription, loadSupport } from "../languages";
import { goHtml, goHtmlLanguage } from "./index";

const highlighter = tagHighlighter([
  { tag: t.special(t.brace), class: "delim" },
  { tag: t.blockComment, class: "comment" },
  { tag: t.keyword, class: "keyword" },
  { tag: t.bool, class: "bool" },
  { tag: t.null, class: "null" },
  { tag: t.function(t.variableName), class: "func" },
  { tag: t.variableName, class: "var" },
  { tag: t.propertyName, class: "prop" },
  { tag: t.attributeName, class: "attr" },
  { tag: t.string, class: "str" },
  { tag: t.number, class: "num" },
  { tag: t.tagName, class: "tag" },
]);

function state(doc: string): EditorState {
  return completedSyntaxState(EditorState.create({ doc, extensions: [goHtml(), indentUnit.of("  ")] }));
}

/** `text:class` of the styled tokens of `doc`, HTML included. */
function tokens(doc: string): string[] {
  const out: string[] = [];
  highlightTree(completedSyntaxTree(state(doc)), highlighter, (from, to, cls) =>
    out.push(`${doc.slice(from, to)}:${cls}`),
  );
  return out;
}

/** The error nodes of `doc`'s template layer, with the text they start. */
function errors(doc: string): string[] {
  const out: string[] = [];
  goHtmlLanguage.parser.parse(doc).iterate({
    enter: (node) => void (node.type.isError && out.push(doc.slice(node.from, node.from + 12))),
  });
  return out;
}

/** The nodes of `doc`'s template layer, without the tokens in its actions. */
function outline(doc: string): string {
  const visit = (node: SyntaxNode): string => {
    if (!["Template", "Block"].includes(node.name)) return node.name;
    const children = [];
    for (let child = node.firstChild; child; child = child.nextSibling) children.push(visit(child));
    return `${node.name}(${children.join()})`;
  };
  return visit(goHtmlLanguage.parser.parse(doc).topNode);
}

describe("Go HTML template grammar", () => {
  it("is the mode of the backend's language", async () => {
    expect(findLanguageDescription("Go HTML Template", "/p/a.gohtml")?.name).toBe("Go HTML Template");
    for (const path of ["base.gohtml", "page.html.gotmpl"])
      expect(findLanguageDescription(null, path)?.name).toBe("Go HTML Template");
    expect(findLanguageDescription(null, "message.gotmpl")?.name).toBe("Go Template");
    expect((await loadSupport(findLanguageDescription("Go HTML Template", "")!))?.language.name).toBe("gohtml");
  });

  it("parses the syntax of text/template without errors", () => {
    const doc = [
      `{{define "page"}}{{template "head" .}}{{- block "main" . -}}{{end}}`,
      `{{range $i, $e := .Items}}{{$i}}: {{$e.Name}}{{if eq $i 3}}{{break}}{{end}}{{continue}}{{else}}none{{end}}`,
      `{{with $x := index .M "a b" 'c' '\\'' \`raw "x" \\\`}}{{$x}}{{else with .Other}}{{.}}{{else}}-{{end}}`,
      `{{if and .A (not .B) (gt (len .C) 0)}}a{{else if or .D true}}b{{else}}c{{end}}`,
      `{{printf "%d \\"%s\\"" -1 .Name | html | print nil}}{{$x = 1.5e3}}{{0x1F}}{{.5}}{{1_000}}{{2i}}{{-3}}`,
      `{{(.Method 1).Field.Other}}{{ $.Root }}{{ .Größe }}{{/* note */}}{{- /* {{ nested }} */ -}}`,
      `{{ if\n  .Multi\n}}x{{ end }}{{ template "row" (dict "a" 1) }}{{end}}`,
    ].join("\n");
    expect(errors(doc)).toEqual([]);
  });

  it("nests blocks up to their end", () => {
    expect(outline("{{if .A}}{{range .B}}x{{end}}{{else}}-{{end}}")).toBe(
      "Template(Block(BlockStart,Block(BlockStart,Text,BlockEnd),BlockElse,Text,BlockEnd))",
    );
    expect(outline("{{end}}{{else}}")).toBe("Template(Statement,Statement)");
    // Names that only start like a keyword.
    expect(outline("{{iffy}}{{end_of}}{{ranged .A}}{{define2}}")).toBe(
      "Template(Interpolation,Interpolation,Interpolation,Interpolation)",
    );
  });

  it("reads an end again when a block is opened before it", () => {
    const text = `${"<p>x</p>\n".repeat(200)}{{end}}`;
    const old = goHtmlLanguage.parser.parse(text);
    const start = "{{if .A}}";
    const fragments = TreeFragment.applyChanges(TreeFragment.addTree(old), [
      { fromA: 0, toA: 0, fromB: 0, toB: start.length },
    ]);
    const doc = start + text;
    expect(goHtmlLanguage.parser.parse(doc, fragments).toString()).toBe(goHtmlLanguage.parser.parse(doc).toString());
  });

  it("ends a comment only where an action can end", () => {
    expect(outline("{{/* a */ b */}}x")).toBe("Template(Comment,Text)");
    expect(outline("{{- /* a\nb */ -}}x")).toBe("Template(Comment,Text)");
    expect(outline("{{/* open")).toBe("Template(Comment)");
  });

  it("highlights the actions and the markup around them", () => {
    expect(tokens(`<a href="{{ .URL }}" class="x">{{- if eq $i 1 -}}{{ "s" | html }}{{ end }}</a>{{/* n */}}`)).toEqual(
      [
        "a:tag",
        "href:attr",
        `":str`,
        "{{:delim",
        ".URL:prop",
        "}}:delim",
        `":str`,
        "class:attr",
        `"x":str`,
        "{{-:delim",
        "if:keyword",
        "eq:func",
        "$i:var",
        "1:num",
        "-}}:delim",
        "{{:delim",
        `"s":str`,
        "html:func",
        "}}:delim",
        "{{:delim",
        "end:keyword",
        "}}:delim",
        "a:tag",
        "{{/* n */}}:comment",
      ],
    );
  });

  it("highlights scripts and styles with actions in them", () => {
    const out = tokens(`<script>const a = {{ .A }}; return "x"</script><style>p { width: {{ .W }}px }</style>`);
    expect(out).toEqual(expect.arrayContaining(["const:keyword", ".A:prop", "return:keyword", ".W:prop", "p:tag"]));
  });

  it("is generated from gohtml.grammar", () => {
    const dir = import.meta.dirname;
    const { parser, terms } = buildParserFile(readFileSync(resolve(dir, "gohtml.grammar"), "utf8"), {
      fileName: "src/editor/core/cm/gohtml/gohtml.grammar",
      moduleStyle: "es",
      typeScript: true,
    });
    // Generated files are checked in with LF; a Windows checkout may hold CRLF.
    const lf = (s: string) => s.replace(/\r\n/g, "\n");
    expect(lf(parser)).toBe(lf(readFileSync(resolve(dir, "parser.ts"), "utf8")));
    expect(lf(terms)).toBe(lf(readFileSync(resolve(dir, "parser.terms.ts"), "utf8")));
  });
});

describe("Go HTML template editing", () => {
  it("folds a block's content", () => {
    const doc = "{{ range .Items }}\n  <p>x</p>\n{{ end }}\n";
    expect(foldable(state(doc), 0, doc.indexOf("\n"))).toEqual({
      from: doc.indexOf("}}") + 2,
      to: doc.indexOf("{{ end"),
    });
  });

  it("indents a block's content and puts its else and end back", () => {
    const doc = "<ul>\n  {{ if .A }}\nx\n{{- else }}\n<b>y</b>\n{{ end }}\n</ul>";
    const s = state(doc);
    expect([3, 4, 5, 6, 7].map((n) => getIndentation(s, s.doc.line(n).from))).toEqual([4, 2, 4, 2, 0]);
  });

  it("matches a block's keyword with its end", () => {
    const doc = "{{ with .A }}{{ .B }}{{ end }}";
    expect(matchBrackets(state(doc), doc.indexOf("with"), 1)).toMatchObject({
      matched: true,
      start: { from: 3, to: 7 },
      end: { from: doc.indexOf("end"), to: doc.indexOf("end") + 3 },
    });
  });

  it("matches the braces of an action", () => {
    const doc = "<p>{{- .A }}</p>{{ if (eq .B 1) }}x{{ else }}y{{ end }}{{ template `a` }}";
    const s = state(doc);
    for (const m of doc.matchAll(/\{\{-?/g)) {
      const close = doc.indexOf("}}", m.index);
      const [open, end] = [
        { from: m.index, to: m.index + m[0].length },
        { from: close, to: close + 2 },
      ];
      expect(matchBrackets(s, open.from, 1)).toMatchObject({ matched: true, start: open, end });
      expect(matchBrackets(s, end.to, -1)).toMatchObject({ matched: true, start: end, end: open });
    }
  });

  it("keeps a comment among the lines commented out", () => {
    const doc = "<p>a</p>\n{{/* n */}}\n<b>x</b>";
    const v = new EditorView({ state: state(doc) });
    v.dispatch({ selection: EditorSelection.range(0, doc.length) });
    commentLine(v);
    expect(v.state.doc.toString()).toBe("{{/* <p>a</p> */}}\n{{/* n */}}\n{{/* <b>x</b> */}}");
  });

  it("comments markup and actions out with {{/* */}}", () => {
    const v = new EditorView({ state: state("<p>a</p>") });
    commentLine(v);
    expect(v.state.doc.toString()).toBe("{{/* <p>a</p> */}}");
    v.dispatch({ selection: EditorSelection.range(0, v.state.doc.length) });
    commentLine(v);
    expect(v.state.doc.toString()).toBe("<p>a</p>");
  });
});
