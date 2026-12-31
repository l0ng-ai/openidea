import { describe, expect, it } from "vitest";
import { insertNewlineAndIndent } from "@codemirror/commands";
import { foldable, getIndentation, IndentContext, matchBrackets } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { highlightTree, tagHighlighter, tags as t } from "@lezer/highlight";
import { completedSyntaxState, completedSyntaxTree } from "@/test/syntax";
import { commentBlock } from "../comments";
import { findLanguageDescription, loadSupport } from "../languages";

async function stateOf(doc: string) {
  const desc = findLanguageDescription("EJS", "index.ejs");
  expect(desc?.name).toBe("EJS");
  const support = await loadSupport(desc!);
  return completedSyntaxState(EditorState.create({ doc, extensions: support! }));
}

const highlighter = tagHighlighter([
  { tag: t.tagName, class: "tag" },
  { tag: t.attributeName, class: "attr" },
  { tag: t.blockComment, class: "comment" },
  { tag: t.keyword, class: "keyword" },
  { tag: t.propertyName, class: "prop" },
  { tag: t.function(t.variableName), class: "call" },
  { tag: t.processingInstruction, class: "delimiter" },
  { tag: t.escape, class: "escape" },
]);

function tokens(state: EditorState) {
  const out: string[] = [];
  highlightTree(completedSyntaxTree(state), highlighter, (from, to, cls) =>
    out.push(`${state.sliceDoc(from, to)}:${cls}`),
  );
  return out;
}

describe("EJS templates", () => {
  it("keeps HTML and JavaScript blocks together across scriptlets and output tags", async () => {
    const doc = `<ul>
  <%# items %>
  <% items.forEach(function (item) { %>
    <li class="<%= item.done ? 'done' : '' %>">
      <%= item.title %>
      <%- include('footer') %>
    </li>
  <% }); %>
</ul>`;
    const state = await stateOf(doc);
    expect(tokens(state)).toEqual(
      expect.arrayContaining([
        "ul:tag",
        "<%# items %>:comment",
        "function:keyword",
        "li:tag",
        "class:attr",
        "done:prop",
        "title:prop",
        "include:call",
      ]),
    );
    expect(matchBrackets(state, doc.indexOf("{"), 1)?.end?.from).toBe(doc.indexOf("}"));
    expect(foldable(state, 0, 4)).toEqual({ from: 4, to: doc.indexOf("</ul>") });
  });

  it("leaves literal delimiters out of JavaScript and trims at tag boundaries", async () => {
    const state = await stateOf("<%% if %%> <% // note %>\n<%_ if (ok) { _%><b>yes</b><% } -%>");
    expect(tokens(state)).toEqual([
      "<%%:escape",
      "%%>:escape",
      "<%:delimiter",
      "%>:delimiter",
      "<%_:delimiter",
      "if:keyword",
      "_%>:delimiter",
      "b:tag",
      "b:tag",
      "<%:delimiter",
      "-%>:delimiter",
    ]);
  });

  it("indents markup and scriptlets and comments out markup with EJS delimiters", async () => {
    const state = await stateOf("<ul><%= items %></ul>");
    expect(getIndentation(new IndentContext(state, { simulateBreak: 4 }), 4)).toBe(2);
    const view = new EditorView({ state: await stateOf("<ul>") });
    view.dispatch({ selection: { anchor: 4 } });
    insertNewlineAndIndent(view);
    expect(view.state.doc.toString()).toBe("<ul>\n  ");
    view.dispatch(view.state.replaceSelection("<%"));
    insertNewlineAndIndent(view);
    expect(view.state.doc.toString()).toBe("<ul>\n  <%\n    ");
    view.dispatch({ selection: { anchor: 0, head: 4 } });
    commentBlock(view);
    expect(view.state.doc.line(1).text).toBe("<%# <ul> %>");
    view.destroy();
  });
});
