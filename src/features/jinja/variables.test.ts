import { CompletionContext, type CompletionResult, type CompletionSource } from "@codemirror/autocomplete";
import { EditorState } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import type { EditorDocContext } from "@/editor/api";
import { jinja, jinjaHtml } from "@/editor/core/cm/jinja";
import { docScan, scanJinja } from "./scan";
import { variableCompletion, variableCompletionExtension } from "./variables";

const PAGE = "/p/app/templates/page.html.j2";
const LOOP_PROPERTIES = [
  "index",
  "index0",
  "revindex",
  "revindex0",
  "first",
  "last",
  "length",
  "depth",
  "depth0",
  "previtem",
  "nextitem",
  "cycle",
  "changed",
];

/** The document before `|` and the caret at the marker. */
const marker = (text: string) => {
  const offset = text.indexOf("|");
  return { text: text.replace("|", ""), offset };
};

const completeAt = (text: string, pos: number) =>
  variableCompletion(new CompletionContext(EditorState.create({ doc: text, extensions: [jinjaHtml()] }), pos, true));

const complete = (marked: string) => {
  const { text, offset } = marker(marked);
  return completeAt(text, offset);
};

const labels = (result: CompletionResult | null | undefined) => result?.options.map((o) => o.label);

describe("Jinja template variable completion", () => {
  it("completes for targets and loop in the loop body", () => {
    const marked = "{% for item in items %}{{ it| }}{% endfor %}";
    const result = complete(marked);
    expect(result?.from).toBe(marker(marked).offset - 2);
    expect(labels(result)).toEqual(["item", "loop"]);
    expect(result?.options.every((o) => o.type === "variable")).toBe(true);
    expect(result?.validFor).toBeInstanceOf(RegExp);
    expect(result?.validFor instanceof RegExp ? result.validFor.source : null).toBe("^\\w*$");
  });

  it("completes tuple targets", () => {
    expect(labels(complete("{% for k, v in d.items() %}{{ | }}{% endfor %}"))).toEqual(["k", "loop", "v"]);
    const marked = "{% for k, v in d.items() %}{{ v| }}{% endfor %}";
    expect(complete(marked)?.from).toBe(marker(marked).offset - 1);
    expect(labels(complete(marked))).toEqual(["k", "loop", "v"]);
  });

  it("completes loop's properties after loop.", () => {
    const marked = "{% for item in items %}{{ loop.| }}{% endfor %}";
    const result = complete(marked);
    expect(result?.from).toBe(marker(marked).offset);
    expect(labels(result)).toEqual(LOOP_PROPERTIES);
    expect(result?.options.every((o) => o.type === "property")).toBe(true);
    const partial = "{% for item in items %}{{ loop.in| }}{% endfor %}";
    expect(complete(partial)?.from).toBe(marker(partial).offset - 2);
    expect(labels(complete(partial))).toEqual(LOOP_PROPERTIES);
  });

  it("offers loop's properties only where loop is in scope", () => {
    expect(complete("{{ loop.| }}")).toBeNull();
    expect(complete("{% for item in items %}{{ item }}{% else %}{{ loop.| }}{% endfor %}")).toBeNull();
    expect(complete("{% set loop = 1 %}{{ loop.| }}")).toBeNull();
    expect(labels(complete("{% for item in items %}{{ loop.fi| }}{% endfor %}"))).toEqual(LOOP_PROPERTIES);
  });

  it("hides loop targets and loop in the loop's else branch", () => {
    expect(complete("{% for item in items %}{{ item }}{% else %}{{ | }}{% endfor %}")).toBeNull();
    expect(complete("{% for item in items %}{{ item }}{% else %}{{ item| }}{% endfor %}")).toBeNull();
    const set = "{% for item in items %}{{ item }}{% else %}{% set z = 1 %}{{ z| }}{% endfor %}";
    expect(labels(complete(set))).toEqual(["z"]);
    const inner = "{% for item in items %}{% for other in items %}{% else %}{{ | }}{% endfor %}{% endfor %}";
    expect(labels(complete(inner))).toEqual(["item", "loop"]);
  });

  it("completes inline and tuple set variables from their tag on", () => {
    const marked = "{% set name = 1 %}{{ name| }}";
    const result = complete(marked);
    expect(result?.from).toBe(marker(marked).offset - 4);
    expect(labels(result)).toEqual(["name"]);
    expect(labels(complete("{% set a, b = 1, 2 %}{{ | }}"))).toEqual(["a", "b"]);
    expect(labels(complete("{% set x = 1 %}{% set y = x| %}"))).toEqual(["x"]);
    expect(labels(complete("{% set x = 1 %}{% set y = | %}"))).toEqual(["x"]);
    expect(complete("{% set y = | %}")).toBeNull();
    expect(complete("{% set x = 1 %}{% set |y = 2 %}")).toBeNull();
    expect(complete("{% set ns.attr = 1 %}{{ | }}")).toBeNull();
  });

  it("completes block set variables and keeps inner sets inside the block", () => {
    const marked = "{% set title %}Home{% endset %}{{ title| }}";
    const result = complete(marked);
    expect(result?.from).toBe(marker(marked).offset - 5);
    expect(labels(result)).toEqual(["title"]);
    expect(labels(complete("{% set title %}{{ title| }}{% endset %}"))).toEqual(["title"]);
    expect(labels(complete("{% set title %}{% set inner = 1 %}{% endset %}{{ | }}"))).toEqual(["title"]);
    const inLoop = "{% for x in xs %}{% set y %}a{% endset %}{{ y| }}{% endfor %}";
    expect(labels(complete(inLoop))).toEqual(["loop", "x", "y"]);
    expect(complete("{% for x in xs %}{% set y %}a{% endset %}{% endfor %}{{ | }}")).toBeNull();
  });

  it("completes with variables in the block and earlier items in later values", () => {
    expect(labels(complete("{% with a=1, b=2 %}{{ | }}{% endwith %}"))).toEqual(["a", "b"]);
    expect(labels(complete("{% with a=1 %}{{ a| }}{% endwith %}"))).toEqual(["a"]);
    expect(labels(complete("{% set x = 1 %}{% with a=x| %}{% endwith %}"))).toEqual(["x"]);
    expect(labels(complete("{% with a=1, b=a| %}{% endwith %}"))).toEqual(["a"]);
    expect(complete("{% set x = 1 %}{% with a|=x %}{% endwith %}")).toBeNull();
    expect(complete("{% with a=1 %}{{ a }}{% endwith %}{{ a| }}")).toBeNull();
    expect(complete("{% with a=1 %}{% set b = 2 %}{% endwith %}{{ b| }}")).toBeNull();
  });

  it("completes macro parameters and the macro's own name in its body", () => {
    const marked = '{% macro card(title, body="") %}{{ ca| }}{% endmacro %}';
    const result = complete(marked);
    expect(result?.from).toBe(marker(marked).offset - 2);
    expect(labels(result)).toEqual(["body", "card", "title"]);
    expect(labels(complete("{% macro box(a, b=1) %}{{ | }}{% endmacro %}"))).toEqual(["a", "b", "box"]);
    expect(labels(complete("{% macro greet() %}{{ | }}{% endmacro %}"))).toEqual(["greet"]);
    expect(labels(complete("{% set outer = 1 %}{% macro m(a) %}{{ | }}{% endmacro %}"))).toEqual(["a", "m", "outer"]);
    expect(labels(complete("{% macro m() %}{% set local = 1 %}{{ | }}{% endmacro %}"))).toEqual(["local", "m"]);
    expect(labels(complete("{% macro m(a) %}{% with b=1 %}{{ | }}{% endwith %}{% endmacro %}"))).toEqual([
      "a",
      "b",
      "m",
    ]);
    expect(complete("{% macro card(x) %}{{ x }}{% endmacro %}{{ x| }}")).toBeNull();
    expect(labels(complete("{% set outer = 1 %}{% macro m() %}{% set local = 1 %}{% endmacro %}{{ | }}"))).toEqual([
      "outer",
    ]);
    expect(complete("{% set outer = 1 %}{% macro m(|a) %}{% endmacro %}")).toBeNull();
  });

  it("nests scopes and ends each at its closing tag", () => {
    expect(labels(complete("{% for a in xs %}{% for b in a %}{{ | }}{% endfor %}{% endfor %}"))).toEqual([
      "a",
      "b",
      "loop",
    ]);
    expect(labels(complete("{% for a in xs %}{% for b in a %}{% endfor %}{{ | }}{% endfor %}"))).toEqual(["a", "loop"]);
    expect(labels(complete("{% for a in xs %}{% with b=a %}{{ | }}{% endwith %}{% endfor %}"))).toEqual([
      "a",
      "b",
      "loop",
    ]);
    expect(labels(complete("{% with a=1 %}{% for b in a %}{{ | }}{% endfor %}{% endwith %}"))).toEqual([
      "a",
      "b",
      "loop",
    ]);
    expect(complete("{% for item in items %}{{ item }}{% endfor %}{{ item| }}")).toBeNull();
    expect(labels(complete("{% for a in xs %}{% if a %}{% else %}{% endif %}{{ | }}{% endfor %}"))).toEqual([
      "a",
      "loop",
    ]);
    expect(labels(complete("{% for a in xs %}{% if a %}{% else %}{{ | }}{% endif %}{% endfor %}"))).toEqual([
      "a",
      "loop",
    ]);
    expect(labels(complete("{% if ok %}{% set y = 1 %}{% endif %}{{ y| }}"))).toEqual(["y"]);
  });

  it("completes in tag expressions", () => {
    expect(labels(complete("{% set xs = 1 %}{% for item in xs| %}{{ item }}{% endfor %}"))).toEqual(["xs"]);
    expect(labels(complete("{% for item in items %}{% if item| %}{% endif %}{% endfor %}"))).toEqual(["item", "loop"]);
    expect(labels(complete("{% for a in xs %}{% if a %}{% elif a| %}{% endif %}{% endfor %}"))).toEqual(["a", "loop"]);
    expect(labels(complete("{% set x = 1 %}{% if x| %}{% endif %}"))).toEqual(["x"]);
    expect(labels(complete("{% set x = 1 %}{% with a = x| %}{% endwith %}"))).toEqual(["x"]);
    expect(labels(complete('{% set layout = "base.html" %}{% extends layout| %}'))).toEqual(["layout"]);
    expect(labels(complete("{% set layout = 1 %}{% include layout| %}"))).toEqual(["layout"]);
    expect(labels(complete("{% set x = 1 %}{% call m(x)| %}{% endcall %}"))).toEqual(["x"]);
    expect(labels(complete("{% set x = 1 %}{% call(item) m(x)| %}{% endcall %}"))).toEqual(["x"]);
    expect(complete("{% set x = 1 %}{% call(|item) m() %}{% endcall %}")).toBeNull();
    expect(complete('{% set x = 1 %}{% include "x|" %}')).toBeNull();
  });

  it("does not complete in comments, raw blocks or comment tags", () => {
    expect(complete("{# {% for x in xs %}{{ | }}{% endfor %} #}")).toBeNull();
    expect(complete("{% for x in xs %}{% raw %}{{ | }}{% endraw %}{% endfor %}")).toBeNull();
    expect(complete("{% for x in xs %}{% comment %}{{ | }}{% endcomment %}{% endfor %}")).toBeNull();
    expect(labels(complete("{% for x in xs %}{% raw %}{{ x }}{% endraw %}{{ | }}{% endfor %}"))).toEqual(["loop", "x"]);
  });

  it("does not complete in end tags, tag names or unknown tags", () => {
    expect(complete("{% for x in xs %}{{ x }}{% endfor| %}")).toBeNull();
    expect(complete("{% for x in xs %}{{ x }}{% endfor | %}")).toBeNull();
    expect(complete("{% set x = 1 %}{% if| %}{% endif %}")).toBeNull();
    expect(complete("{% set x = 1 %}{% | %}{% endif %}")).toBeNull();
    expect(complete("{% set x = 1 %}{% fo|")).toBeNull();
    expect(complete("{% set x = 1 %}{% elsewhere| %}{% endif %}")).toBeNull();
    expect(complete('{% set x = 1 %}{% from "a.html" import | %}')).toBeNull();
    expect(complete("{% set x = 1 %}{% filter | %}")).toBeNull();
    expect(complete("{% set x = 1 %}{% block | %}")).toBeNull();
  });

  it("does not complete filter names after | but completes filter arguments", () => {
    const doc = "{% set name = 1 %}{{ name| }}";
    expect(completeAt(doc, doc.indexOf("|") + 1)).toBeNull();
    expect(completeAt(doc, doc.indexOf("|") + 2)).toBeNull();
    const named = "{% set name = 1 %}{{ name|up| }}";
    expect(completeAt(named, named.indexOf("up") + 1)).toBeNull();
    expect(completeAt(named, named.indexOf("up") + 2)).toBeNull();
    const chained = "{% set name = 1 %}{{ name|trim| }}";
    expect(completeAt(chained, chained.indexOf("trim|") + 5)).toBeNull();
    const arg = "{% set name = 1 %}{{ other|default(name) }}";
    expect(labels(completeAt(arg, arg.lastIndexOf("name") + 4))).toEqual(["name"]);
    const inner = "{% set name = 1 %}{{ other|default(name| ) }}";
    expect(completeAt(inner, inner.indexOf("|", inner.indexOf("(")) + 1)).toBeNull();
    const spaced = "{% set name = 1 %}{{ name | up| }}";
    expect(completeAt(spaced, spaced.lastIndexOf("up") + 2)).toBeNull();
    expect(labels(complete("{% for item in items %}{% if item|length %}{{ | }}{% endif %}{% endfor %}"))).toEqual([
      "item",
      "loop",
    ]);
  });

  it("does not complete member names except loop's own", () => {
    expect(complete("{% set user = 1 %}{{ user.| }}")).toBeNull();
    expect(complete("{% for item in items %}{{ item.na| }}{% endfor %}")).toBeNull();
    expect(complete("{% for item in items %}{{ other.loop.| }}{% endfor %}")).toBeNull();
    expect(complete("{% for item in items %}{{ myloop.| }}{% endfor %}")).toBeNull();
    expect(complete("{% for item in items %}{{ 3.| }}{% endfor %}")).toBeNull();
  });

  it("does not complete outside template delimiters, in HTML or in strings", () => {
    expect(complete("{% set x = 1 %}<p>x|</p>")).toBeNull();
    expect(complete('{% set x = 1 %}<div class="x|"></div>')).toBeNull();
    expect(complete('{% set x = 1 %}{{ "x|" }}')).toBeNull();
    expect(complete("{% set x = 1 %}{{ x + 'x|' }}")).toBeNull();
    expect(complete('{% set x = 1 %}{% set y = "x|" %}')).toBeNull();
    expect(complete('{% set x = 1 %}{{ "a\\"b|" }}')).toBeNull();
    expect(labels(complete('{% for x in xs %}<div class="{{ | }}">{{ x }}</div>{% endfor %}'))).toEqual(["loop", "x"]);
  });

  it("handles whitespace control and unclosed or malformed constructs", () => {
    expect(labels(complete("{%- set x = 1 -%}{{ x| }}"))).toEqual(["x"]);
    expect(labels(complete("{%- set x = 1 -%}{{ -x| }}"))).toEqual(["x"]);
    expect(labels(complete("{%- for x in xs -%}{{ x| }}{%- endfor -%}"))).toEqual(["loop", "x"]);
    expect(labels(complete("{% set a, b = 1, 2 %}{{ b| }}"))).toEqual(["a", "b"]);
    expect(labels(complete("{% for (k, v) in d %}{{ | }}{% endfor %}"))).toEqual(["k", "loop", "v"]);
    expect(labels(complete("{% for x in xs recursive %}{{ | }}{% endfor %}"))).toEqual(["loop", "x"]);
    expect(labels(complete("{% for item in items %}{{ | }}"))).toEqual(["item", "loop"]);
    expect(labels(complete("{% set x = 1 %}{{ x|"))).toEqual(["x"]);
    expect(labels(complete("{% set x = 1 %}{% if |"))).toEqual(["x"]);
    expect(complete("{% for x in xs %}{% if ok %}{% endfor %}{{ | }}")).toBeNull();
  });

  it("offers the source only for editable Jinja templates", async () => {
    const ctx = (language: string, extra: Partial<EditorDocContext> = {}): EditorDocContext => ({
      doc: 1,
      path: PAGE,
      language,
      uiMode: null,
      readOnly: false,
      ...extra,
    });
    const sources = (language: string, extra: Partial<EditorDocContext> = {}) => {
      const doc = "{% for item in items %}{{ item }}";
      const state = EditorState.create({
        doc,
        extensions: [language === "jinja" ? jinja() : jinjaHtml(), variableCompletionExtension(ctx(language, extra))],
      });
      return state.languageDataAt<CompletionSource>("openideaCompletion", doc.length);
    };
    expect(sources("jinja-html")).toHaveLength(1);
    expect(sources("jinja")).toHaveLength(1);
    for (const language of ["python", "javascript", "django-html"]) expect(sources(language)).toEqual([]);
    expect(sources("jinja", { virtual: true })).toEqual([]);
    expect(sources("jinja", { readOnly: true })).toEqual([]);

    const doc = "{% for item in items %}{{  }}";
    const state = EditorState.create({
      doc,
      extensions: [jinjaHtml(), variableCompletionExtension(ctx("jinja-html"))],
    });
    const [source] = state.languageDataAt<CompletionSource>("openideaCompletion", doc.length);
    const result = await source?.(new CompletionContext(state, doc.indexOf("{{  }}") + 3, true));
    expect(result?.options.map((o) => o.label)).toEqual(["item", "loop"]);
  });

  it("leaves the built-in tag, filter and global completion alone", async () => {
    const builtinLabels = async (doc: string) => {
      const state = EditorState.create({ doc, extensions: [jinjaHtml()] });
      const pos = doc.length;
      expect(variableCompletion(new CompletionContext(state, pos, true))).toBeNull();
      const sources = state.languageDataAt<CompletionSource>("autocomplete", pos);
      const results = await Promise.all(sources.map((source) => source(new CompletionContext(state, pos, true))));
      return results.flatMap((result) => result?.options.map((o) => o.label) ?? []);
    };
    expect(await builtinLabels("{% for x in xs %}{% en")).toContain("endfor");
    expect(await builtinLabels("{% set x = 1 %}{{ x|up")).toContain("upper");
    expect(await builtinLabels("{{ ra")).toContain("range");
  });

  it("scans each document version once and follows edits", () => {
    const state = EditorState.create({ doc: "{% set x = 1 %}{{  }}", extensions: [jinjaHtml()] });
    const first = docScan(state.doc);
    expect(docScan(state.doc)).toBe(first);
    expect(first.text).toBe("{% set x = 1 %}{{  }}");
    const pos = first.text.indexOf("{{") + 3;
    expect(labels(variableCompletion(new CompletionContext(state, pos, true)))).toEqual(["x"]);

    const prefix = "{% set y = 2 %}";
    const edited = state.update({ changes: { from: 0, insert: prefix } }).state;
    expect(edited.doc).not.toBe(state.doc);
    expect(docScan(state.doc)).toBe(first);
    const next = docScan(edited.doc);
    expect(next).not.toBe(first);
    expect(next.text).toBe(`${prefix}${first.text}`);
    expect(labels(variableCompletion(new CompletionContext(edited, pos + prefix.length, true)))).toEqual(["x", "y"]);
  });
});

describe("Jinja scanner", () => {
  const contents = (text: string, tokens: readonly { contentStart: number; contentEnd: number }[]) =>
    tokens.map((token) => text.slice(token.contentStart, token.contentEnd));

  it("skips comments, raw blocks and comment blocks whole", () => {
    const text = [
      "{# {% set hidden = 1 %} #}",
      "{% raw %}{{ raw }} {% if x %}{% endraw %}",
      "{% comment %}{{ commented }}{% endcomment %}",
      "{% macro shown() %}{{ shown }}{% endmacro %}",
    ].join("\n");
    const scan = scanJinja(text);
    expect(contents(text, scan.expressions)).toEqual([" shown "]);
    expect(contents(text, scan.tags)).toEqual([" macro shown() ", " endmacro "]);
  });

  it("records unclosed delimiters and raw or comment blocks without an end tag", () => {
    const open = scanJinja("{{ value");
    expect(open.expressions).toEqual([{ start: 0, contentStart: 2, contentEnd: 8, end: 8, closed: false }]);
    expect(open.tags).toEqual([]);
    expect(scanJinja("{% raw %}{{ ignored }}").expressions).toEqual([]);
    expect(scanJinja("{% comment %}{{ ignored }}").expressions).toEqual([]);
    expect(scanJinja("{% if x").tags).toEqual([{ start: 0, contentStart: 2, contentEnd: 7, end: 7, closed: false }]);
  });

  it("closes delimiters only outside quoted strings and skips unclosed comments", () => {
    const quoted = "{{ \"}}\" + '}}' }}";
    const expression = scanJinja(quoted).expressions[0]!;
    expect(expression.closed).toBe(true);
    expect(expression.contentEnd).toBe(quoted.length - 2);
    expect(quoted.slice(expression.contentStart, expression.contentEnd)).toBe(" \"}}\" + '}}' ");

    const escaped = '{{ "a\\"}}" }}';
    const escape = scanJinja(escaped).expressions[0]!;
    expect(escaped.slice(escape.contentStart, escape.contentEnd)).toBe(' "a\\"}}" ');
    expect(escape.end).toBe(escaped.length);

    expect(scanJinja('{% set s = "%}" %}{{ s }}').expressions).toHaveLength(1);
    expect(scanJinja("{# unclosed {{ x }}")).toEqual({ tags: [], expressions: [] });
  });
});
