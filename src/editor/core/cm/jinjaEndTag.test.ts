import { afterEach, describe, expect, it } from "vitest";
import { undo } from "@codemirror/commands";
import { EditorSelection, EditorState, type Extension } from "@codemirror/state";
import { EditorView, runScopeHandlers } from "@codemirror/view";
import { completedSyntaxState } from "@/test/syntax";
import { findLanguageDescription, loadSupport } from "./languages";
import { baseExtensions, type SetupOptions } from "./setup";

const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((v) => v.destroy()));

/** An editor on `marked`, its caret at `|`, with the extensions of an editor tab. */
async function editor(marked: string, extra: Extension = [], mode = "Jinja HTML"): Promise<EditorView> {
  const at = marked.indexOf("|");
  const doc = marked.replace("|", "");
  const state = completedSyntaxState(
    EditorState.create({
      doc,
      selection: EditorSelection.cursor(at),
      extensions: [
        baseExtensions({
          ctx: { doc: 1, path: "", language: "jinja", uiMode: null, readOnly: false },
          settings: undefined,
          info: { id: "jinja" } as SetupOptions["info"],
          indent: { tabSize: 2, insertSpaces: true },
          language: await loadSupport(findLanguageDescription(mode, "")!),
          docLength: doc.length,
          contributions: [],
        }),
        extra,
      ],
    }),
  );
  const view = new EditorView({ state });
  views.push(view);
  return view;
}

/** The document with `|` at the caret. */
function shown(v: EditorView): string {
  const { head } = v.state.selection.main;
  return `${v.state.sliceDoc(0, head)}|${v.state.sliceDoc(head)}`;
}

/** Types `text` key by key, `\n` as Enter, through the keymap and the input handlers. */
async function typed(marked: string, text: string, extra?: Extension, mode?: string): Promise<string> {
  const v = await editor(marked, extra, mode);
  for (const key of text) {
    if (key == "\n") {
      runScopeHandlers(v, new KeyboardEvent("keydown", { key: "Enter" }), "editor");
      continue;
    }
    const { from, to } = v.state.selection.main;
    const insert = () => v.state.update(v.state.replaceSelection(key), { userEvent: "input.type" });
    if (!v.state.facet(EditorView.inputHandler).some((h) => h(v, from, to, key, insert))) v.dispatch(insert());
  }
  return shown(v);
}

describe("the end tag of a Jinja2 block tag", () => {
  it.each([
    ["{% if a %}", "{% endif %}"],
    ["{% for a in b if a recursive %}", "{% endfor %}"],
    ["{% block title scoped required %}", "{% endblock %}"],
    ["{% macro input(name, type='text') %}", "{% endmacro %}"],
    ["{% call(user) dump(users) %}", "{% endcall %}"],
    ["{% filter upper %}", "{% endfilter %}"],
    ["{% set html %}", "{% endset %}"],
    ["{% set a | replace('b', count=1) %}", "{% endset %}"],
    ["{% trans count=n %}", "{% endtrans %}"],
    ["{% with a = 1 %}", "{% endwith %}"],
    ["{% autoescape false %}", "{% endautoescape %}"],
    ["{% raw %}", "{% endraw %}"],
    ["{%- if a -%}", "{%- endif %}"],
    ["{%- raw -%}", "{% endraw %}"],
    ["{%+ if a %}", "{% endif %}"],
    ["{%if a%}", "{%endif%}"],
    ["{% if a % 2 %}", "{% endif %}"],
    ["{% if a == '%}' %}", "{% endif %}"],
  ])("is added when %s is typed", async (tag, end) => {
    expect(await typed("|", tag, [], "Jinja")).toBe(`${tag}|${end}`);
    expect(await typed("|", tag)).toBe(`${tag}|${end}`);
  });

  it.each([
    "{% set a = 1 %}",
    "{% set a, b = 1, 2 %}",
    "{% set ns.a = b | first %}",
    "{% include 'a.html' %}",
    "{% import 'a.html' as a %}",
    "{% do a.append(1) %}",
    "{% endif %}",
  ])("is not added to %s", async (tag) => {
    await typed("|", tag);
    expect(shown(views.at(-1)!)).toBe(`${tag}|`);
  });

  it("is not added in a comment", async () => {
    expect(await typed("{# {% if a %| #}", "}")).toBe("{# {% if a %}| #}");
  });

  it("is added on a tag that ends on another line", async () => {
    expect(await typed("{% if a\n  and b %|", "}")).toBe("{% if a\n  and b %}|{% endif %}");
  });

  it("is not added when the block has one", async () => {
    expect(await typed("{% if a %|x{% endif %}", "}")).toBe("{% if a %}|x{% endif %}");
    expect(await typed("{% if a %|{% if b %}{% endif %}{% else %}{% endif %}", "}")).toBe(
      "{% if a %}|{% if b %}{% endif %}{% else %}{% endif %}",
    );
    // The loop inside is the one without an end tag.
    expect(await typed("{% if a %|{% for b in c %}{% endif %}", "}")).toBe("{% if a %}|{% for b in c %}{% endif %}");
    // The block goes on with an else.
    expect(await typed("{% if a %|x{% else %}y", "}")).toBe("{% if a %}|x{% else %}y");
  });

  it("is added when the end tags after it belong to other blocks", async () => {
    expect(await typed("{% if a %}|{% else %}{% endif %}", "{% if b %}")).toBe(
      "{% if a %}{% if b %}|{% endif %}{% else %}{% endif %}",
    );
    expect(await typed("{% block a %}|{% endblock %}", "{% if b %}")).toBe(
      "{% block a %}{% if b %}|{% endif %}{% endblock %}",
    );
    expect(await typed("|{# {% endif %} #}{% raw %}{% endif %}{% endraw %}", "{% if b %}")).toBe(
      "{% if b %}|{% endif %}{# {% endif %} #}{% raw %}{% endif %}{% endraw %}",
    );
  });

  it("is added to a raw before another one", async () => {
    const other = "{% raw %}x{% endraw %}";
    expect(await typed(`|\n${other}`, "{% raw %}")).toBe(`{% raw %}|{% endraw %}\n${other}`);
  });

  it("is not added in a comment with no end", async () => {
    expect(await typed("{# {% if a %|", "}")).toBe("{# {% if a %}|");
  });

  it("is not added to a raw that has one", async () => {
    expect(await typed("{% raw %|{% if a %}{% endraw %}", "}")).toBe("{% raw %}|{% if a %}{% endraw %}");
  });

  it("replaces the added one when typed", async () => {
    expect(await typed("|", "{% if a %}{% endif %}")).toBe("{% if a %}{% endif %}|");
    expect(await typed("{% if a %}{% if b %}|{% endif %}", "{% endif %}")).toBe(
      "{% if a %}{% if b %}{% endif %}|{% endif %}",
    );
  });

  it("is added around the attributes of a tag", async () => {
    expect(await typed('<a class="|">', "{% if a %}")).toBe('<a class="{% if a %}|{% endif %}">');
  });

  it("gets a line of its own on Enter, and the content another", async () => {
    expect(await typed("<ul>\n  |\n</ul>", "{% for a in b %}\nx")).toBe(
      "<ul>\n  {% for a in b %}\n    x|\n  {% endfor %}\n</ul>",
    );
  });

  it.each([
    "{% if a not in b %}",
    "{% if a is sameas false %}",
    "{% for (a, b) in c %}",
    "{% call a.b() %}",
    "{% trans trimmed %}",
    "{%+ if a %}",
    "{% raw %}",
  ])("gets a line of its own on Enter after %s", async (tag) => {
    const end = `{% end${/\w+/.exec(tag)![0]} %}`;
    expect(await typed("|", `${tag}\nx`, [], "Jinja")).toBe(`${tag}\n  x|\n${end}`);
    expect(await typed("|", `${tag}\nx`)).toBe(`${tag}\n  x|\n${end}`);
  });

  it("stays on the line of the caret after a tag that starts no block", async () => {
    expect(await typed("{% block a %}{% include 'x' %}|{% endblock %}", "\n")).toBe(
      "{% block a %}{% include 'x' %}\n|{% endblock %}",
    );
  });

  it("gets a line of its own on Enter in a text template", async () => {
    expect(await typed("a:\n  |", "{% if b %}\nx", [], "Jinja")).toBe("a:\n  {% if b %}\n    x|\n  {% endif %}");
  });

  it.each(["Jinja", "Jinja HTML"])("doesn't indent what follows a tag that starts a %s template", async (mode) => {
    expect(await typed("{% extends 'a.html' %}|", "\n{% set a = 1 %}\nx", [], mode)).toBe(
      "{% extends 'a.html' %}\n{% set a = 1 %}\nx|",
    );
  });

  it("is of the tag typed, not of an unfinished one above it", async () => {
    expect(await typed("{% for a in b\n|", "{% if a %}")).toContain("{% if a %}|{% endif %}");
    expect(await typed("{{ a\n|", "{% if a %}")).toContain("{% if a %}|{% endif %}");
  });

  it("goes in with the brace in one edit, which undo takes back", async () => {
    await typed("{% if a %|", "}");
    undo(views.at(-1)!);
    expect(shown(views.at(-1)!)).toBe("{% if a %|");
  });

  it("leaves read-only text and several carets alone", async () => {
    expect(await typed("{% if a %|", "}", EditorState.readOnly.of(true))).not.toContain("endif");
    const v = await editor("{% if a %|\n{% if b %", EditorState.allowMultipleSelections.of(true));
    v.dispatch({ selection: EditorSelection.create([EditorSelection.cursor(9), EditorSelection.cursor(19)]) });
    expect(v.state.facet(EditorView.inputHandler).length).toBeGreaterThan(0);
    const insert = () => v.state.update(v.state.replaceSelection("}"), { userEvent: "input.type" });
    if (!v.state.facet(EditorView.inputHandler).some((h) => h(v, 19, 19, "}", insert))) v.dispatch(insert());
    expect(v.state.doc.toString()).not.toContain("endif");
  });
});

describe("the %} paired with {%", () => {
  it("is replaced by the one typed", async () => {
    expect(await typed("|", "{% include 'a.html' %}")).toBe("{% include 'a.html' %}|");
    expect(await typed("|", "{%- set a = 1 -%}")).toBe("{%- set a = 1 -%}|");
  });

  it("stays when the brace is not the end of a tag", async () => {
    expect(await typed("a %|%}", "}")).toBe("a %}|%}");
  });
});
