import { afterEach, describe, expect, it } from "vitest";
import { closeBrackets } from "@codemirror/autocomplete";
import { history, undo } from "@codemirror/commands";
import { html } from "@codemirror/lang-html";
import { languages } from "@codemirror/language-data";
import { EditorSelection, EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { getCM, Vim } from "@replit/codemirror-vim";
import { vimExtension } from "@/features/vim/engine";
import { validateEditorExtras } from "@/platform/editorSettings";
import { angular } from "./angular";
import { django } from "./django";
import { freemarker } from "./freemarker";
import { goHtml } from "./gohtml";
import { gsp } from "./gsp";
import { jinjaHtml } from "./jinja";
import { jsp } from "./jsp";
import { prefsExtension } from "./prefs";
import { razor } from "./razor";
import { deletePairBackward, insertTab } from "./smartKeys";
import { svelte } from "./svelte";
import { thymeleafSupport } from "./thymeleaf";
import { twig } from "./twig";
import { vueLanguage } from "./vue";

const xml = await languages.find((l) => l.name === "XML")!.load();
const php = await languages.find((l) => l.name === "PHP")!.load();
const GRAMMARS: Record<string, Extension> = {
  html: html(),
  xml,
  axaml: xml,
  uxml: xml,
  php,
  vue: vueLanguage(),
  svelte: svelte(),
  "django-html": django(),
  "jinja-html": jinjaHtml(),
  gohtml: goHtml(),
  twig: twig(),
  freemarker: freemarker(),
  jsp: jsp(),
  gsp: gsp(),
  razor: razor(),
};

const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((v) => v.destroy()));

interface Options {
  grammar?: Extension;
  smartKeys?: Record<string, unknown>;
  readOnly?: boolean;
}

/** The editor as the IDE sets it up, with a caret at each `|`. */
function editor(text: string, language = "html", { grammar, smartKeys = {}, readOnly = false }: Options = {}) {
  const parts = text.split("|");
  const carets = parts.slice(1).map((_, i) => EditorSelection.cursor(parts.slice(0, i + 1).join("").length));
  const view = new EditorView({
    state: EditorState.create({
      doc: parts.join(""),
      selection: EditorSelection.create(carets),
      extensions: [
        EditorState.allowMultipleSelections.of(true),
        EditorState.readOnly.of(readOnly),
        grammar ?? GRAMMARS[language]!,
        history(),
        closeBrackets(),
        prefsExtension({
          prefs: validateEditorExtras({ smartKeys }),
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

function type(view: EditorView, text: string) {
  for (const ch of text) {
    const { from, to } = view.state.selection.main;
    const insert = () => view.state.update(view.state.replaceSelection(ch), { userEvent: "input.type" });
    if (!view.state.facet(EditorView.inputHandler).some((h) => h(view, from, to, ch, insert))) view.dispatch(insert());
  }
}

/** The text with the carets marked again. */
function show(view: EditorView): string {
  const heads = view.state.selection.ranges.map((r) => r.head);
  let text = view.state.doc.toString();
  for (const head of heads.toReversed()) text = `${text.slice(0, head)}|${text.slice(head)}`;
  return text;
}

function typed(text: string, keys: string, language?: string, options?: Options): string {
  const view = editor(text, language, options);
  type(view, keys);
  return show(view);
}

describe("= after an attribute name", () => {
  it.each(Object.keys(GRAMMARS).filter((l) => l !== "svelte"))("adds quotes in %s", (language) => {
    expect(typed("<div class|></div>", "=", language)).toBe('<div class="|"></div>');
    expect(typed('<div class| id="a"></div>', "=", language)).toBe('<div class="|" id="a"></div>');
    expect(typed("<div class|></div>", '="card"', language)).toBe('<div class="card"|></div>');
    expect(typed("<div class|></div>", "=card'\"", language)).toBe('<div class="card\'"|></div>');
  });

  it("adds quotes before the tag is closed, on another line and in a self-closing tag", () => {
    expect(typed("<div class|", "=")).toBe('<div class="|"');
    expect(typed("<div\n  class|\n  hidden>", "=")).toBe('<div\n  class="|"\n  hidden>');
    expect(typed("<item id|/>", "=", "xml")).toBe('<item id="|"/>');
    expect(typed("<x:item xmlns:x|>", "=", "xml")).toBe('<x:item xmlns:x="|">');
  });

  it("adds quotes to directives", () => {
    for (const name of [":class", "@click.prevent", "v-if", "#item", "v-model"])
      expect(typed(`<Card ${name}|></Card>`, "=", "vue"), name).toBe(`<Card ${name}="|"></Card>`);
    for (const name of ["[class.on]", "(click)", "[(ngModel)]", "*ngIf"])
      expect(typed(`<app ${name}|></app>`, "=", "html", { grammar: angular() }), name).toBe(`<app ${name}="|"></app>`);
    expect(typed("<p th:text|></p>", "=", "html", { grammar: thymeleafSupport() })).toBe('<p th:text="|"></p>');
    expect(typed("<g:link action| />", "=", "gsp")).toBe('<g:link action="|" />');
  });

  it("types a plain = elsewhere", () => {
    for (const text of [
      "<div>a|</div>",
      "<!-- <div a| -->",
      '<a href="?q|">',
      "<a href=?q|>",
      '<div class|="a">',
      '<div class| ="a">',
      "<div class=|>",
      "<div |>",
      "<div|>",
      "<script>a|</script>",
      "<div cla|ss>",
      '<div class|"a">',
      "<div {{ if a| }}>",
      "<div {% if a| %}>",
      "<div <?php $a| ?>>",
    ])
      expect(typed(text, "="), text).toBe(text.replace("|", "=|"));
    expect(typed("<div <?php $a| ?>>", "=", "php")).toBe("<div <?php $a=| ?>>");
    expect(typed("<p><% def a| %></p>", "=", "gsp")).toBe("<p><% def a=| %></p>");
    expect(typed("<#assign x|>", "=", "freemarker")).toBe("<#assign x=|>");
    expect(typed("<@card title| />", "=", "freemarker")).toBe("<@card title=| />");
    expect(typed('<div class="{% if a| %}">', "=", "django-html")).toBe('<div class="{% if a=| %}">');
  });

  it("types a plain = in an expression that has a < before a name", () => {
    expect(typed("<p>{{ i<n && b| }}</p>", "===c")).toBe("<p>{{ i<n && b===c| }}</p>");
    expect(typed("<p>{{ i<n b| }}</p>", "=", "vue")).toBe("<p>{{ i<n b=| }}</p>");
    expect(typed("{% if a<b c| %}", "=", "twig")).toBe("{% if a<b c=| %}");
    for (const text of ["@if (a<b && c| ) { }", "@let ok = a<b && c| ;", "@let ok = a<b ? c| : d;"])
      expect(typed(text, "==", "html", { grammar: angular() }), text).toBe(text.replace("|", "==|"));
    expect(typed("@let ok = a<b|", " || c==d", "html", { grammar: angular() })).toBe("@let ok = a<b || c==d|");
    expect(typed('<app a="x && y; z" b|>', "=", "html", { grammar: angular() })).toBe('<app a="x && y; z" b="|">');
    expect(typed("<div <?php x() ?> class|>", "=", "php")).toBe('<div <?php x() ?> class="|">');
  });

  it("adds quotes after a finished template tag", () => {
    expect(typed("<div {{ attrs }} class|>", "=")).toBe('<div {{ attrs }} class="|">');
  });

  it("leaves Svelte, a selection and a read-only editor alone", () => {
    expect(typed("<div class|></div>", "=", "svelte")).toBe("<div class=|></div>");
    const view = editor("<div class|></div>");
    view.dispatch({ selection: { anchor: 5, head: 10 } });
    type(view, "=");
    expect(show(view)).toBe("<div =|></div>");
    const readOnly = editor("<div class|></div>", "html", { readOnly: true });
    const { inputHandler } = EditorView;
    const insert = () => readOnly.state.update({});
    expect(readOnly.state.facet(inputHandler).some((h) => h(readOnly, 10, 10, "=", insert))).toBe(false);
  });

  it("follows the pair quotes setting", () => {
    const smartKeys = { pairQuotes: false };
    expect(typed("<div class|>", '="a"', "html", { smartKeys })).toBe('<div class="a"|>');
  });

  it("handles several carets, and only when all of them are after a name", () => {
    expect(typed("<i a|></i><i b|></i>", "=x")).toBe('<i a="x|"></i><i b="x|"></i>');
    expect(typed("<i a|>b|</i>", "=")).toBe("<i a=|>b=|</i>");
  });
});

describe("the quotes added on =", () => {
  it("take in the opening quote typed after them", () => {
    expect(typed("<div class|>", '="')).toBe('<div class="|">');
    expect(typed("<div class|>", '="card"')).toBe('<div class="card"|>');
    expect(typed("<div class|>", '=""')).toBe('<div class=""|>');
    expect(typed("<i a|></i><i b|></i>", '="x"')).toBe('<i a="x"|></i><i b="x"|></i>');
  });

  it("become single quotes when one is typed", () => {
    expect(typed("<div class|>", "='")).toBe("<div class='|'>");
    expect(typed("<div class|>", "='card'")).toBe("<div class='card'|>");
  });

  it("are stepped over once the caret has moved", () => {
    const view = editor("<div class|>");
    type(view, "=");
    view.dispatch({ selection: { anchor: 0 } });
    view.dispatch({ selection: { anchor: 12 } });
    type(view, '"');
    expect(show(view)).toBe('<div class=""|>');
  });

  it("are left with Tab", () => {
    for (const quote of ["", "'"]) {
      const view = editor("<div class|>");
      type(view, `=${quote}card`);
      insertTab(view);
      expect(show(view)).toBe(`<div class=${quote || '"'}card${quote || '"'}|>`);
    }
  });

  it("are deleted together with Backspace, and undone", () => {
    const view = editor("<div class|>");
    type(view, "=");
    deletePairBackward(view);
    expect(show(view)).toBe("<div class=|>");
    const undone = editor("<div class|>");
    type(undone, "=");
    undo(undone);
    expect(show(undone)).toBe("<div class|>");
  });

  it("are repeated by Vim's . with the value inside", () => {
    const view = editor("|<i a\n<i b", "html", { grammar: [vimExtension(), html()] });
    const press = (key: string) => Vim.handleKey(getCM(view)! as never, key, "user");
    press("A");
    type(view, '="card" id');
    press("<Esc>");
    press("j");
    press(".");
    expect(view.state.doc.line(2).text).toContain('<i b="card" id');
  });

  it("close a value that is code", () => {
    const options = { grammar: angular() };
    expect(typed("<app [a]|></app>", `="b === 'c'"`, "html", options)).toBe(`<app [a]="b === 'c'"|></app>`);
    expect(typed("<Card :a|></Card>", `="b === 'c'"`, "vue")).toBe(`<Card :a="b === 'c'"|></Card>`);
    expect(typed("<Card @a|></Card>", `="b = 'c'"`, "vue")).toBe(`<Card @a="b = 'c'"|></Card>`);
  });

  it("close a value written earlier", () => {
    expect(typed('<div class="card|">', '"')).toBe('<div class="card"|>');
    expect(typed('<div title="it|\'s">', "'")).toBe("<div title=\"it'|'s\">");
  });
});
