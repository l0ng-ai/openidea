import { afterEach, describe, expect, it } from "vitest";
import { history, undo } from "@codemirror/commands";
import { html } from "@codemirror/lang-html";
import { javascript } from "@codemirror/lang-javascript";
import { languages } from "@codemirror/language-data";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { contributedIntentions } from "@/editor/api";
import { validateEditorExtras } from "@/platform/editorSettings";
import { astro } from "./astro";
import { prefsExtension } from "./prefs";
import { svelte } from "./svelte";
import { vueLanguage } from "./vue";

const COLLAPSE = "Collapse empty tag";
const xml = await languages.find((l) => l.name === "XML")!.load();
const GRAMMARS: Record<string, () => Extension> = {
  xml: () => xml,
  html: () => html(),
  typescriptreact: () => javascript({ jsx: true, typescript: true }),
  vue: () => vueLanguage(),
  svelte: () => svelte(),
  astro: () => astro(),
};

const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((v) => v.destroy()));

/** The editor as the IDE sets it up for `language`, the caret at `|`. */
function editor(language: string, text: string, readOnly = false, extra: Extension = []): EditorView {
  const view = new EditorView({
    state: EditorState.create({
      doc: text.replace("|", ""),
      selection: { anchor: text.indexOf("|") },
      extensions: [
        GRAMMARS[language]!(),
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

const intention = (view: EditorView) => contributedIntentions(view).find((i) => i.label === COLLAPSE);

/** The text after running the intention, the caret marked again. */
function collapse(view: EditorView): string {
  void intention(view)!.run();
  const { doc, selection } = view.state;
  return `${doc.sliceString(0, selection.main.head)}|${doc.sliceString(selection.main.head)}`;
}

describe("Collapse empty tag", () => {
  it.each([
    ["XML", "xml", "<r><a|></a></r>", "<r><a|/></r>"],
    ["XML with attributes", "xml", '<a x|="1" n:y="2"></a>', '<a x|="1" n:y="2"/>'],
    ["the innermost element", "xml", "<a><b>|</b></a>", "<a><b|/></a>"],
    ["with the caret in the closing tag", "xml", "<a><b></b|></a>", "<a><b|/></a>"],
    ["with the caret after the element", "xml", "<a><b></b>|</a>", "<a><b/>|</a>"],
    ["XML with a space in the closing tag", "xml", "<|a></a >", "<|a/>"],
    ["JSX", "typescriptreact", "const a = <F|oo b={1}></Foo>;", "const a = <F|oo b={1} />;"],
    ["a JSX element of HTML", "typescriptreact", "const a = <d|iv></div>;", "const a = <d|iv />;"],
    ["a JSX member name", "typescriptreact", "const a = <A.|B></A.B>;", "const a = <A.|B />;"],
    [
      "JSX laid out by Prettier",
      "typescriptreact",
      "const a = (\n  <Foo\n    b|={1}\n  >\n  </Foo>\n);",
      "const a = (\n  <Foo\n    b|={1}\n  />\n);",
    ],
    ["a Vue component", "vue", "<template><Fo|o :a='b'></Foo></template>", "<template><Fo|o :a='b' /></template>"],
    ["a kebab-case Vue component", "vue", "<template><my-|x></my-x></template>", "<template><my-|x /></template>"],
    ["an unquoted value", "vue", "<template><Fo|o a=b></Foo></template>", "<template><Fo|o a=b /></template>"],
    ["a Svelte component", "svelte", "{#if x}<Fo|o {a}></Foo>{/if}", "{#if x}<Fo|o {a} />{/if}"],
    ["an Astro component", "astro", "---\n---\n<Fo|o a={1}></Foo>", "---\n---\n<Fo|o a={1} />"],
  ])("collapses %s", (_name, language, text, expected) => {
    const view = editor(language, text);
    expect(collapse(view)).toBe(expected);
    expect(intention(view)).toBeUndefined();
    undo(view);
    expect(view.state.doc.toString()).toBe(text.replace("|", ""));
  });

  it("works in a document with CRLF line separators", () => {
    const view = editor("xml", "<a>\r\n<b|></b>\r\n</a>", false, EditorState.lineSeparator.of("\r\n"));
    void intention(view)!.run();
    expect(view.state.sliceDoc()).toBe("<a>\r\n<b/>\r\n</a>");
  });

  it.each([
    ["with text", "xml", "<a|>x</a>"],
    ["with a space", "xml", "<a|> </a>"],
    ["with a line break in XML", "xml", "<xsl:text|>\n</xsl:text>"],
    ["with a no-break space on its own line", "typescriptreact", "const a = <b|>\n\u00a0\n</b>;"],
    ["with a comment in the closing tag", "typescriptreact", "const a = <b|></b /* why */>;"],
    ["with a comment before the closing name", "typescriptreact", "const a = <b|></ /* why */ b>;"],
    ["with a comment", "xml", "<a|><!-- x --></a>"],
    ["that is collapsed", "xml", "<a|/>"],
    ["without its closing tag", "xml", "<r><a|></r>"],
    ["with another closing tag", "xml", "<r><a|></b></r>"],
    ["with an unfinished closing tag", "xml", "<a|></a"],
    ["with an element", "xml", "<a|><b/></a>"],
    ["with a JSX space", "typescriptreact", "const a = <b|> </b>;"],
    ["with an empty JSX expression", "typescriptreact", "const a = <b|>{}</b>;"],
    ["with another JSX closing tag", "typescriptreact", "const a = <A|></B>;"],
    ["that is a JSX fragment", "typescriptreact", "const a = <|></>;"],
    ["from a handler's statements", "typescriptreact", "const a = <B on={() => { g|o(); }}></B>;"],
    ["of HTML", "html", "<di|v></div>"],
    ["of HTML in Vue", "vue", "<template><di|v></div></template>"],
    ["of HTML in Svelte", "svelte", "<di|v></div>"],
    ["that is a custom element in Svelte", "svelte", "<my-|x></my-x>"],
    ["of HTML in Astro", "astro", "<di|v></div>"],
  ])("is not offered for an element %s", (_name, language, text) => {
    expect(intention(editor(language, text))).toBeUndefined();
  });

  it("is not offered with a selection or in a read-only editor", () => {
    const view = editor("xml", "<a|></a>");
    view.dispatch({ selection: { anchor: 1, head: 2 } });
    expect(intention(view)).toBeUndefined();
    expect(intention(editor("xml", "<a|></a>", true))).toBeUndefined();
  });

  it("does nothing when the element got content while the popup was open", () => {
    const view = editor("xml", "<a|></a>");
    const action = intention(view)!;
    view.dispatch({ changes: { from: 3, insert: "x" } });
    void action.run();
    expect(view.state.doc.toString()).toBe("<a>x</a>");
  });
});
