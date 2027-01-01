import { afterEach, describe, expect, it } from "vitest";
import { undo } from "@codemirror/commands";
import { EditorSelection, EditorState, type Extension } from "@codemirror/state";
import { EditorView, runScopeHandlers } from "@codemirror/view";
import { completedSyntaxState } from "@/test/syntax";
import { findLanguageDescription, loadSupport } from "../languages";
import { baseExtensions, type SetupOptions } from "../setup";

const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((v) => v.destroy()));

/** An editor on `marked`, its caret at `|`, with the extensions of an editor tab. */
async function editor(marked: string, extra: Extension = []): Promise<EditorView> {
  const at = marked.indexOf("|");
  const doc = marked.replace("|", "");
  const state = completedSyntaxState(
    EditorState.create({
      doc,
      selection: EditorSelection.cursor(at),
      extensions: [
        baseExtensions({
          ctx: { doc: 1, path: "", language: "twig", uiMode: null, readOnly: false },
          settings: undefined,
          info: { id: "twig" } as SetupOptions["info"],
          indent: { tabSize: 2, insertSpaces: true },
          language: await loadSupport(findLanguageDescription("Twig", "")!),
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
function type(v: EditorView, text: string): string {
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

const typed = async (marked: string, text: string, extra?: Extension) => type(await editor(marked, extra), text);

describe("the end tag of a Twig block tag", () => {
  it.each([
    ["{% if a %}", "{% endif %}"],
    ["{% for a in b %}", "{% endfor %}"],
    ["{% block title %}", "{% endblock %}"],
    ["{% embed 'a.twig' with {a: 1} %}", "{% endembed %}"],
    ["{% set html %}", "{% endset %}"],
    ["{% trans %}", "{% endtrans %}"],
    ["{% verbatim %}", "{% endverbatim %}"],
    ["{%- if a -%}", "{%- endif %}"],
    ["{%~ if a %}", "{%~ endif %}"],
    ["{%- verbatim %}", "{% endverbatim %}"],
    ["{%if a%}", "{%endif%}"],
    ["{% if a % 2 %}", "{% endif %}"],
  ])("is added when %s is typed", async (tag, end) => {
    expect(await typed("|", tag)).toBe(`${tag}|${end}`);
  });

  it.each([
    "{% set a = 1 %}",
    "{% block title 'Home' %}",
    "{% trans 'Hello' %}",
    "{% include 'a.twig' %}",
    "{% nav item in items %}",
    "{% endif %}",
  ])("is not added to %s", async (tag) => {
    const v = await editor("|");
    expect(type(v, tag).split("|")[0]).toBe(tag);
    expect(v.state.doc.toString().slice(tag.length)).toBe("");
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
    expect(await typed("|{# {% endif %} #}{% verbatim %}{% endif %}{% endverbatim %}", "{% if b %}")).toBe(
      "{% if b %}|{% endif %}{# {% endif %} #}{% verbatim %}{% endif %}{% endverbatim %}",
    );
  });

  it("is added to a verbatim before another one", async () => {
    const other = "{% verbatim %}x{% endverbatim %}";
    expect(await typed(`|\n${other}`, "{% verbatim %}")).toBe(`{% verbatim %}|{% endverbatim %}\n${other}`);
    expect(await typed("{% verbatim %|x{% endverbatim %}", "}")).toBe("{% verbatim %}|x{% endverbatim %}");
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

  it("goes in with the brace in one edit, which undo takes back", async () => {
    const v = await editor("{% if a %|");
    type(v, "}");
    undo(v);
    expect(shown(v)).toBe("{% if a %|");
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
    expect(await typed("|", "{% include 'a.twig' %}")).toBe("{% include 'a.twig' %}|");
    expect(await typed("|", "{%- set a = 1 -%}")).toBe("{%- set a = 1 -%}|");
  });

  it("stays when the brace is not the end of a tag", async () => {
    expect(await typed("a %|%}", "}")).toBe("a %}|%}");
  });
});
