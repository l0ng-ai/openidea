import { describe, expect, it, vi } from "vitest";
import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { foldable, indentUnit, type LanguageSupport } from "@codemirror/language";
import { classHighlighter, highlightTree } from "@lezer/highlight";
import { completedSyntaxState, completedSyntaxTree } from "@/test/syntax";
import { commentLine } from "./comments";
import { findLanguageDescription, loadSupport } from "./languages";
import { twig } from "./twig";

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
    expect((await loadSupport(findLanguageDescription("Twig", "/p/a.html.twig")!))?.language.name).toBe("jinja");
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
        " note :tok-comment",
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

  it("comments lines out with {# #}", () => {
    const v = new EditorView({ state: state("<p>a</p>") });
    v.dispatch({ selection: EditorSelection.range(0, v.state.doc.length) });
    commentLine(v);
    expect(v.state.doc.toString()).toBe("{# <p>a</p> #}");
    v.destroy();
  });
});
