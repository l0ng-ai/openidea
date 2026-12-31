import { afterEach, describe, expect, it } from "vitest";
import { history, undo } from "@codemirror/commands";
import { html } from "@codemirror/lang-html";
import { javascript } from "@codemirror/lang-javascript";
import { languages } from "@codemirror/language-data";
import { EditorSelection, EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { contributedIntentions } from "@/editor/api";
import { validateEditorExtras } from "@/platform/editorSettings";
import { parsedState } from "@/test/parsedState";
import { angular } from "./angular";
import { astro } from "./astro";
import { prefsExtension } from "./prefs";
import { svelte } from "./svelte";
import { vueLanguage } from "./vue";

const xml = await languages.find((l) => l.name === "XML")!.load();
const GRAMMARS: Record<string, () => Extension> = {
  xml: () => xml,
  axaml: () => xml,
  html: () => html(),
  typescriptreact: () => javascript({ jsx: true, typescript: true }),
  vue: () => vueLanguage(),
  svelte: () => svelte(),
  astro: () => astro(),
};

const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((v) => v.destroy()));

/** The editor as the IDE sets it up for `language`, the caret at `|`. */
function editor(
  language: string,
  text: string,
  {
    readOnly = false,
    extra = [],
    grammar = GRAMMARS[language]!(),
  }: { readOnly?: boolean; extra?: Extension; grammar?: Extension } = {},
): EditorView {
  const view = new EditorView({
    state: parsedState({
      doc: text.replace("|", ""),
      selection: { anchor: text.indexOf("|") },
      extensions: [
        grammar,
        history(),
        extra,
        prefsExtension({
          prefs: validateEditorExtras({}),
          path: "",
          showWhitespace: false,
          hardWrapAt: 120,
          readOnly,
          language,
        }),
      ],
    }),
  });
  views.push(view);
  return view;
}

const intention = (view: EditorView) => contributedIntentions(view).find((i) => i.label === "Split current tag");

/** The text after running the intention, the caret marked again. */
function split(view: EditorView): string {
  void intention(view)!.run();
  const { doc, selection } = view.state;
  return `${doc.sliceString(0, selection.main.head)}|${doc.sliceString(selection.main.head)}`;
}

describe("Split current tag", () => {
  it.each([
    ["HTML", "html", "<p>one| two</p>", "<p>one</p><p>| two</p>"],
    ["XML", "xml", "<r><a>x|y</a></r>", "<r><a>x</a><a>|y</a></r>"],
    [
      "a namespaced XML element",
      "xml",
      "<r><n:a n:b='1'>x|y</n:a></r>",
      "<r><n:a n:b='1'>x</n:a><n:a n:b='1'>|y</n:a></r>",
    ],
    ["an XML element named body", "xml", "<r><body>x|y</body></r>", "<r><body>x</body><body>|y</body></r>"],
    ["XML text with a brace", "xml", "<r><a>{x|}</a></r>", "<r><a>{x</a><a>|}</a></r>"],
    [
      "an element with attributes, without the id",
      "html",
      '<li id="a" class="b c" hidden data-id=1>x|y</li>',
      '<li id="a" class="b c" hidden data-id=1>x</li><li class="b c" hidden data-id=1>|y</li>',
    ],
    ["an element with only an id", "html", "<p id = a>x|y</p>", "<p id = a>x</p><p>|y</p>"],
    ["an element with an uppercase id", "html", "<p ID='a'>x|y</p>", "<p ID='a'>x</p><p>|y</p>"],
    [
      "an XML element with xml:id",
      "xml",
      "<r><a xml:id='q' b='1'>x|y</a></r>",
      "<r><a xml:id='q' b='1'>x</a><a b='1'>|y</a></r>",
    ],
    ["an XML element with x:Name", "axaml", "<r><T x:Name='q'>x|y</T></r>", "<r><T x:Name='q'>x</T><T>|y</T></r>"],
    [
      "a Vue element with a bound id",
      "vue",
      "<template><p :id='a'>x|y</p></template>",
      "<template><p :id='a'>x</p><p>|y</p></template>",
    ],
    ["a Svelte element with a shorthand id", "svelte", "<p {id} {a}>x|y</p>", "<p {id} {a}>x</p><p {a}>|y</p>"],
    [
      "an element with an attribute that starts with id",
      "html",
      "<p id-x='a'>x|y</p>",
      "<p id-x='a'>x</p><p id-x='a'>|y</p>",
    ],
    ["the innermost element", "html", "<p>a<b>x|y</b></p>", "<p>a<b>x</b><b>|y</b></p>"],
    ["between child elements", "html", "<p><i>a</i>x|y<br></p>", "<p><i>a</i>x</p><p>|y<br></p>"],
    ["before the text", "html", "<p>|xy</p>", "<p></p><p>|xy</p>"],
    ["before an entity", "html", "<p>a|&amp;b</p>", "<p>a</p><p>|&amp;b</p>"],
    ["in the space after an entity", "xml", "<r><a>&lt;| </a></r>", "<r><a>&lt;</a><a>| </a></r>"],
    [
      "Vue",
      "vue",
      "<template><p :a='b'>{{ x }} o|k</p></template>",
      "<template><p :a='b'>{{ x }} o</p><p :a='b'>|k</p></template>",
    ],
    ["Svelte", "svelte", "{#if x}<p {a}>x|y</p>{/if}", "{#if x}<p {a}>x</p><p {a}>|y</p>{/if}"],
  ])("splits %s", (_name, language, text, expected) => {
    const view = editor(language, text);
    expect(split(view)).toBe(expected);
    undo(view);
    expect(view.state.doc.toString()).toBe(text.replace("|", ""));
  });

  it("splits an Angular element with an interpolation", () => {
    const view = editor("html", "<p>{{ x }} o|k</p>", { grammar: angular() });
    expect(split(view)).toBe("<p>{{ x }} o</p><p>|k</p>");
  });

  it("copies attributes on several lines in a document with CRLF line separators", () => {
    const view = editor("html", "<p\r\n  title='a\r\nb'>x|y</p>", { extra: EditorState.lineSeparator.of("\r\n") });
    // The caret of the fixture counts CRLF as two characters.
    view.dispatch({ selection: { anchor: view.state.doc.toString().indexOf("y") } });
    void intention(view)!.run();
    expect(view.state.sliceDoc()).toBe("<p\r\n  title='a\r\nb'>x</p><p title='a\r\nb'>y</p>");
  });

  it.each([
    ["at the end of the text", "html", "<p>xy|</p>"],
    ["in a tag", "html", "<p cl|ass='a'>xy</p>"],
    ["in whitespace between elements", "html", "<ul>\n|  <li>a</li>\n</ul>"],
    ["in an entity", "html", "<p>a&am|p;b</p>"],
    ["in an XML character reference", "xml", "<r><a>a&#1|2;b</a></r>"],
    ["in a comment", "html", "<p>a<!-- x|y --></p>"],
    ["in CDATA", "xml", "<r><a><![CDATA[x|y]]></a></r>"],
    ["in a script", "html", "<script>a|b</script>"],
    ["outside an element", "html", "a|b<p>c</p>"],
    ["in the XML root", "xml", "<r>x|y</r>"],
    ["in a block of a Vue file", "vue", "<template>x|y</template>"],
    ["in the body", "html", "<body>x|y</body>"],
    ["in the title", "html", "<TITLE>x|y</TITLE>"],
    ["without a closing tag", "html", "<p>x|y"],
    ["with another closing tag", "xml", "<r><a>x|y</b></r>"],
    ["in an interpolation", "vue", "<template><p>a {{ x| }}</p></template>"],
    ["on v-else", "vue", "<template><p v-if='a'>a</p><p v-else>x|y</p></template>"],
    ["on v-else with an empty value", "vue", "<template><p v-if='a'>a</p><p v-else=''>x|y</p></template>"],
    ["on v-else-if", "vue", "<template><p v-if='a'>a</p><p v-else-if='b'>x|y</p></template>"],
    ["on an Angular template reference", "html", "<ng-template #b>x|y</ng-template>"],
    ["on a Svelte element in a named slot", "svelte", "<C><p slot='a'>x|y</p></C>"],
    ["between EJS tags", "html", "<p>x <% if (a) %> x|y <% end %></p>"],
    ["between PHP tags", "html", "<p><?php if (a): ?>x|y<?php endif ?></p>"],
    ["on a slot's template", "vue", "<template><A><template #b>x|y</template></A></template>"],
    ["in a Handlebars block", "html", "<p>{{#if a}}x|y{{/if}}</p>"],
    ["in a Svelte block", "svelte", "<p>{#if a}x|y{/if}</p>"],
    ["in a Svelte block around an element", "svelte", "<p>{#if a}x|y<b>c</b>{/if}</p>"],
    ["in a Svelte expression", "svelte", "<p>a {x|y}</p>"],
    ["in JSX", "typescriptreact", "const a = <p>x|y</p>;"],
    ["in Astro", "astro", "<p>x|y</p>"],
  ])("is not offered %s", (_name, language, text) => {
    expect(intention(editor(language, text))).toBeUndefined();
  });

  it.each(["<p>@if (a) { x|y }</p>", "<p>@if (a) { x|y <b>c</b> }</p>", "<p>@if (a) { <b>c</b> x|y }</p>"])(
    "is not offered in an Angular block: %s",
    (text) => {
      expect(intention(editor("html", text, { grammar: angular() }))).toBeUndefined();
    },
  );

  it("is not offered with a selection or in a read-only editor", () => {
    const view = editor("html", "<p>x|y</p>");
    view.dispatch({ selection: { anchor: 3, head: 4 } });
    expect(intention(view)).toBeUndefined();
    expect(intention(editor("html", "<p>x|y</p>", { readOnly: true }))).toBeUndefined();
  });

  it("is not offered with several carets", () => {
    const view = editor("html", "<p>x|y</p><p>cd</p>", { extra: EditorState.allowMultipleSelections.of(true) });
    view.dispatch({ selection: EditorSelection.create([EditorSelection.cursor(4), EditorSelection.range(12, 14)], 0) });
    expect(view.state.selection.ranges).toHaveLength(2);
    expect(intention(view)).toBeUndefined();
  });

  it("does nothing when the text went away while the popup was open", () => {
    const view = editor("html", "<p>x|y</p>");
    const action = intention(view)!;
    view.dispatch({ changes: { from: 3, to: 5 } });
    void action.run();
    expect(view.state.doc.toString()).toBe("<p></p>");
  });
});
