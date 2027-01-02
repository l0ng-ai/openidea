import { describe, expect, it, vi } from "vitest";
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import {
  foldable,
  getIndentation,
  indentOnInput,
  indentUnit,
  matchBrackets,
  LanguageSupport,
} from "@codemirror/language";
import { classHighlighter, highlightTree } from "@lezer/highlight";
import { IterMode } from "@lezer/common";
import { completedSyntaxState, completedSyntaxTree } from "@/test/syntax";
import { commentLine } from "../comments";
import { findLanguageDescription, loadSupport } from "../languages";
import { twig } from "./index";

const support = twig();

function state(doc: string, at = 0, mode: LanguageSupport = support): EditorState {
  return completedSyntaxState(
    EditorState.create({ doc, selection: EditorSelection.cursor(at), extensions: [mode, indentUnit.of("    ")] }),
  );
}

/** `text:class` of the styled tokens of `doc`, markup included. */
function tokens(doc: string): string[] {
  const out: string[] = [];
  highlightTree(completedSyntaxTree(state(doc)), classHighlighter, (from, to, cls) =>
    out.push(`${doc.slice(from, to)}:${cls}`),
  );
  return out;
}

/** The text at each place the template parser had to recover, but for blocks open at the end. */
function errors(doc: string): string[] {
  const out: string[] = [];
  completedSyntaxTree(state(doc)).iterate({
    mode: IterMode.IgnoreOverlays,
    enter: (node) => void (node.type.isError && node.from < doc.length && out.push(doc.slice(node.from, node.to + 10))),
  });
  return out;
}

/** Types `ch` at `|` of `doc` through the real input handlers; the result with `|` at the caret. */
function type(doc: string, ch: string): string {
  const at = doc.indexOf("|");
  const v = new EditorView({ state: state(doc.replace("|", ""), at) });
  const insert = () => v.state.update(v.state.replaceSelection(ch), { userEvent: "input.type" });
  // Closing a tag reads the tree of the typed text, and CodeMirror stops that parse after 20 ms.
  const now = vi.spyOn(Date, "now").mockReturnValue(Date.now());
  try {
    if (!v.state.facet(EditorView.inputHandler).some((h) => h(v, at, at, ch, insert))) v.dispatch(insert());
  } finally {
    now.mockRestore();
  }
  const head = v.state.selection.main.head;
  const out = v.state.doc.toString();
  v.destroy();
  return out.slice(0, head) + "|" + out.slice(head);
}

describe("Twig templates", () => {
  it("are the mode of the backend's Twig language, whatever the template renders", async () => {
    for (const path of ["/p/templates/base.html.twig", "/p/templates/mail/order.txt.twig", "/p/page.twig"])
      expect(findLanguageDescription("Twig", path)?.name, path).toBe("Twig");
    expect(findLanguageDescription(null, "/p/templates/base.html.twig")?.name).toBe("Twig");
    expect((await loadSupport(findLanguageDescription("Twig", "/p/a.html.twig")!))?.language.name).toBe("twig");
  });

  it("highlights the template layer and the markup around it", () => {
    const out = tokens(
      "<a href=\"{{ path('order_show', {id: order.id}) }}\">{% if order.paid %}{{ order.total|number_format(2) }}{% endif %}</a>{# note #}",
    );
    expect(out).toEqual(
      expect.arrayContaining([
        "a:tok-typeName",
        "href:tok-propertyName",
        "'order_show':tok-string",
        "if:tok-keyword",
        "order:tok-variableName",
        "paid:tok-propertyName",
        "number_format:tok-variableName2",
        "2:tok-number",
        "{# note #}:tok-comment",
      ]),
    );
  });

  it("keeps highlighting after the syntax Twig has and Jinja lacks", () => {
    const doc =
      '{% set label = user.name ?? "guest" ~ "!" %}\n' +
      '{{ "Hello #{label}" }}\n' +
      "{{ items|map(i => i.price)|join(', ') }}\n" +
      "{% apply upper %}<b>x</b>{% endapply %}\n" +
      "<p>{{ total }}</p>";
    const out = tokens(doc);
    expect(out).toEqual(
      expect.arrayContaining(["set:tok-keyword", "p:tok-typeName", "total:tok-variableName", "b:tok-typeName"]),
    );
  });

  it.each([
    ["{{ a ?? 'b' }}", ["??:tok-operator", "'b':tok-string"]],
    ["{{ a ?: 'b' }}", ["?::tok-operator", "'b':tok-string"]],
    ["{{ a ? 'b' : 1 }}", ["?:tok-operator", "'b':tok-string", "1:tok-number"]],
    ["{{ a?.b.0.c }}", ["?.:tok-operator", "b:tok-propertyName", "c:tok-propertyName"]],
    ["{% for i in 1..n %}", ["in:tok-keyword", "1:tok-number", "..:tok-operator", "n:tok-variableName"]],
    ["{% if a starts  with 'b' %}", ["starts  with:tok-keyword", "'b':tok-string"]],
    ["{% if a matches '/b/' b-and c not in d %}", ["matches:tok-keyword", "b-and:tok-keyword", "not in:tok-keyword"]],
    [
      "{% if a has every(v => v <=> 1_000.5e3) %}",
      ["has every:tok-keyword", "=>:tok-operator", "1_000.5e3:tok-number"],
    ],
    ["{% if a is not same as(NULL) %}", ["is not:tok-keyword", "NULL:tok-keyword"]],
    [
      "{{ a|filter((v, k) => v === k)|join }}",
      ["filter:tok-variableName2", "=>:tok-operator", "join:tok-variableName2"],
    ],
    [
      "{% include 'a' ignore missing with {b: 1} only %}",
      ["ignore missing:tok-keyword", "with:tok-keyword", "only:tok-keyword"],
    ],
    ["{% include 'a' ignore missing with b only %}", ["with:tok-keyword", "b:tok-variableName", "only:tok-keyword"]],
    ["{% trans with {'%n%': n} from 'app' %}", ["with:tok-keyword", "'%n%':tok-string", "from:tok-keyword"]],
    ["{% set a, b = [1, ...c], 2 %}", ["b:tok-variableName", "...:tok-operator", "2:tok-number"]],
    ["{% block title page.title|upper %}", ["title:tok-propertyName", "upper:tok-variableName2"]],
    ["{% cache 'k' ttl(300) %}", ["ttl:tok-variableName", "300:tok-number"]],
    ["{{ f(name: -a ** 2 // 3) }}", ["name:tok-variableName", "**:tok-operator", "//:tok-operator", "3:tok-number"]],
    ["{%~ if a ~%}", ["{%~:tok-punctuation", "if:tok-keyword", "~%}:tok-punctuation"]],
    ["{{- a ~ b -}}", ["{{-:tok-punctuation", "~:tok-operator", "b:tok-variableName", "-}}:tok-punctuation"]],
    ["{{ {a: {b: c}} }}", ["b:tok-variableName", "c:tok-variableName", "}}:tok-punctuation"]],
    ["{{ a # it's }}\n + b }}", ["# it's }}:tok-comment", "+:tok-operator", "b:tok-variableName"]],
  ])("reads %s to its end", (tag, expected) => {
    const doc = `${tag}<p>{{ after }}</p>`;
    expect(errors(doc)).toEqual([]);
    expect(tokens(doc)).toEqual(expect.arrayContaining([...expected, "p:tok-typeName", "after:tok-variableName"]));
  });

  it("reads operator and clause words as names where a name belongs", () => {
    const doc =
      "{% for match in matches if match.is %}{{ {with: only, as: from}|filter(in => in.not) }}{{ matches matches 'x' }}{% endfor %}";
    expect(tokens(doc).filter((token) => /^(?:matches|is|with|only|as|from|not|if):/.test(token))).toEqual([
      "matches:tok-variableName",
      "if:tok-keyword",
      "is:tok-propertyName",
      "with:tok-variableName",
      "only:tok-variableName",
      "as:tok-variableName",
      "from:tok-variableName",
      "not:tok-propertyName",
      "matches:tok-variableName",
      "matches:tok-keyword",
    ]);
  });

  it("highlights the expressions in a double-quoted string", () => {
    const out = tokens(`{{ "Hi #{user["first name"] ?? '}'}, {{ x }} \\"#{'a'}\\"" }}<b>{{ after }}</b>`);
    expect(out).toEqual(
      expect.arrayContaining(["user:tok-variableName", '"first name":tok-string', "'}':tok-string", "b:tok-typeName"]),
    );
    expect(out).toContain("after:tok-variableName");
    expect(tokens("{{ '#{a}' }}")).toContain("'#{a}':tok-string");
  });

  it("leaves the content of verbatim as HTML", () => {
    const out = tokens("{% verbatim %}<b>{{ raw }} {% if %} {# x</b>{%- endverbatim %}{{ after }}");
    expect(out).toEqual(
      expect.arrayContaining(["b:tok-typeName", "endverbatim:tok-keyword", "after:tok-variableName"]),
    );
    expect(out.filter((token) => /^(?:raw|if|\{#.*):/.test(token))).toEqual([]);
  });

  it.each([
    ["an unclosed bracket", "{{ f(a, [b }}"],
    ["an unclosed bracket in a tag", "{% if f({a: 1 %}"],
    ["a missing quote", "{{ 'a }}"],
    ["a missing quote on one of several lines", "{% set a = {\n  b: 'c,\n  d: 'e',\n} %}"],
    ["a missing quote after an expression in a string", '{{ "a #{b} }}'],
    ["an unfinished expression", "{{ a."],
  ])("keeps %s to its tag", (_, tag) => {
    const out = tokens(`${tag}\n{% if x %}<p title='t'>{{ after }}</p>{% endif %}`);
    expect(out).toEqual(
      expect.arrayContaining(["if:tok-keyword", "p:tok-typeName", "'t':tok-string", "after:tok-variableName"]),
    );
  });

  it("does not carry an unclosed mapping over to the expressions and blocks after it", () => {
    const doc = "{% if x %}\n{{ f({a: 1) }}\n{{ b }}\n{{ c }}\n{{ f({a: \n{% endif %}\n<p>\n</p>";
    expect(tokens(doc).filter((token) => token.startsWith("}}"))).toHaveLength(3);
    expect(foldable(state(doc), 0, doc.indexOf("\n"))).toEqual({ from: 10, to: doc.indexOf("{% endif") });
  });

  it("ends a string with an unfinished #{ at its closing quote", () => {
    expect(tokens('{{ "Hello #{name" }}\n<p class="x">{{ c }}</p>')).toEqual(
      expect.arrayContaining([
        '"Hello #{name":tok-string',
        "}}:tok-punctuation",
        "p:tok-typeName",
        "c:tok-variableName",
      ]),
    );
    expect(tokens('{{ "Hello #{name }}\n<p class="x">{{ c }}</p>')).toEqual(
      expect.arrayContaining(["p:tok-typeName", "c:tok-variableName"]),
    );
  });

  it.each(["'<style>@media x{a{b:c}}\n</style>'", '\'{\n {% "a": {"b": 1}}\n%}\'', '"a }}\n b"'])(
    "reads the string %j over its lines",
    (string) => expect(tokens(`{{ ${string}|raw }}<p>`)).toContain(`${string}:tok-string`),
  );

  it("reads templates that end in a string and deep nesting", () => {
    for (const doc of ["{{ 'a\\", '{{ "a\\', "{{ \"a #{'b\\", "{{ '"])
      expect(tokens(doc)[0]).toBe("{{:tok-punctuation");
    expect(tokens(`${"{% if a %}\n".repeat(2000)}{{ b }}`).at(-1)).toBe("}}:tok-punctuation");
  });

  it("reads a slice of a string over several lines", () => {
    expect(tokens("{{ 'a\nb'[0:1] }}<p>")).toEqual(expect.arrayContaining(["'a\nb':tok-string", "p:tok-typeName"]));
  });

  it("reads an expression over several lines in a string", () => {
    const out = tokens('{{ "a #{\n  b ?? "c"\n} d" }}<p>');
    expect(out).toEqual(
      expect.arrayContaining(["b:tok-variableName", '"c":tok-string', ' d":tok-string', "p:tok-typeName"]),
    );
  });

  it.each([
    ["{{ x }}", 0, 7],
    ["{%- include 'x' ~%}", 0, 19],
    ["{% if a %}{% endif %}", 0, 10],
    ["{{ {a: {b: 1}} }}", 3, 14],
    ['{{ "#{a}" }}', 4, 8],
  ])("matches the delimiters of %s", (doc, from, to) => {
    expect(matchBrackets(state(doc), from, 1)).toMatchObject({ matched: true, start: { from }, end: { to } });
    expect(matchBrackets(state(doc), to, -1)).toMatchObject({ matched: true, start: { to }, end: { from } });
  });

  it("makes `{% %}` of `%` between braces and closes HTML tags", () => {
    expect(type("<p>{|}</p>", "%")).toBe("<p>{%|%}</p>");
    expect(type("<div|", ">")).toBe("<div>|</div>");
  });

  it("folds a block's content", () => {
    const doc = "{% block body %}\n    <p>x</p>\n{% endblock %}";
    expect(foldable(state(doc), 0, doc.indexOf("\n"))).toEqual({
      from: doc.indexOf("%}") + 2,
      to: doc.indexOf("{% endblock"),
    });
  });

  it("folds a comment over several lines", () => {
    const doc = "{#\n doc\n#}\n<p>";
    expect(foldable(state(doc), 0, 2)).toEqual({ from: 2, to: doc.indexOf("#}") });
  });

  it.each(["endif", "else", "elseif"])("moves a line back to its block's indent on typing %s", (name) => {
    const doc = `{% if a %}\n    x\n    {% ${name.slice(0, -1)}`;
    const start = state(doc, doc.length, new LanguageSupport(support.language, [support.support, indentOnInput()]));
    const typed = start.update({
      changes: { from: doc.length, insert: name.slice(-1) },
      selection: { anchor: doc.length + 1 },
      userEvent: "input.type",
    });
    expect(typed.state.doc.toString()).toBe(`{% if a %}\n    x\n{% ${name}`);
  });

  it("leaves the end of a custom tag in a block where it is", () => {
    const doc = "{% if a %}\n    {% js %}\n    x\n    {% endjs %}\n{% endif %}";
    const s = state(doc);
    expect(getIndentation(s, s.doc.line(4).from)).toBe(4);
    expect(getIndentation(s, s.doc.line(5).from)).toBe(0);
  });

  it("does not open a block for a tag with its content inside", () => {
    const doc =
      "{% block a %}\n{% block b 'x' %}\n{% set c = 1 %}\n{% set d, e = 1, 2 %}\n{% set f # g\n= 1 %}\n{% trans 'h' %}\n{% endblock %}\n<p>\n</p>";
    expect(foldable(state(doc), 0, doc.indexOf("\n"))).toEqual({
      from: doc.indexOf("%}") + 2,
      to: doc.indexOf("{% endblock"),
    });
    const capture = "{% set a # b = c\n%}\n  x\n{% endset %}";
    expect(foldable(state(capture), capture.indexOf("%}"), capture.indexOf("%}") + 2)).not.toBeNull();
  });

  it("indents a block's content and lines its middle and end tags up with it", () => {
    const doc = "  {% if a ?? b %}\nx\n{%~ elseif c %}\nx\n{% else %}\nx\n{% endif %}";
    const s = state(doc);
    const lines = Array.from({ length: s.doc.lines - 1 }, (_, i) => getIndentation(s, s.doc.line(i + 2).from));
    expect(lines).toEqual([6, 2, 6, 2, 6, 2]);
  });

  it("comments lines out with {# #}", () => {
    const v = new EditorView({ state: state("<p>a</p>") });
    v.dispatch({ selection: EditorSelection.range(0, v.state.doc.length) });
    commentLine(v);
    expect(v.state.doc.toString()).toBe("{# <p>a</p> #}");
    v.destroy();
  });
});
