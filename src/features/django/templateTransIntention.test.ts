import { EditorState, type Text } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it } from "vitest";
import { contributedIntentions, type EditorDocContext } from "@/editor/api";
import { loadInsertion } from "./templateLoadInspections";
import { templateTransIntentionExtension, wrapTransEdit, type TransWrapEdit } from "./templateTransIntention";

const PATH = "/p/app/templates/shop/card.html";
const LABEL = "Wrap with 'trans' tag";
const views: EditorView[] = [];

function context(overrides: Partial<EditorDocContext> = {}): EditorDocContext {
  return {
    doc: 1,
    path: PATH,
    language: "django-html",
    uiMode: null,
    readOnly: false,
    virtual: false,
    large: false,
    ...overrides,
  };
}

function rangeOf(text: string, selected: string): { from: number; to: number } {
  const from = text.indexOf(selected);
  if (from < 0) throw new Error(`missing selection ${selected}`);
  return { from, to: from + selected.length };
}

function mount(
  doc: string,
  range: { from: number; to: number } | null = null,
  options: { readOnly?: boolean; language?: string } = {},
): EditorView {
  const readOnly = options.readOnly ?? false;
  const view = new EditorView({
    state: EditorState.create({
      doc,
      selection: range ? { anchor: range.from, head: range.to } : { anchor: 0 },
      extensions: [
        EditorState.readOnly.of(readOnly),
        templateTransIntentionExtension(context({ readOnly, language: options.language ?? "django-html" })),
      ],
    }),
  });
  views.push(view);
  return view;
}

async function wrap(
  doc: string,
  selected: string,
  options: { readOnly?: boolean; language?: string } = {},
): Promise<string> {
  const view = mount(doc, rangeOf(doc, selected), options);
  const [intention, ...rest] = contributedIntentions(view);
  expect(rest).toEqual([]);
  expect(intention).toBeDefined();
  expect(intention).toMatchObject({ label: LABEL });
  await intention!.run();
  return view.state.doc.toString();
}

function expectNoIntention(doc: string, range: { from: number; to: number }, language?: string) {
  const view = mount(doc, range, language ? { language } : {});
  expect(contributedIntentions(view)).toEqual([]);
}

function textDoc(text: string, eol = "\n"): Text {
  return EditorState.create({
    doc: text,
    extensions: eol === "\n" ? [] : [EditorState.lineSeparator.of(eol)],
  }).doc;
}

function editFor(text: string, selected: string, eol = "\n"): TransWrapEdit | null {
  const { from, to } = rangeOf(text, selected);
  return wrapTransEdit(textDoc(text, eol), eol, from, to);
}

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
});

describe("wrapTransEdit", () => {
  it("computes a trans wrap of a single phrase and a top load", () => {
    expect(editFor("Hello world", "Hello world")).toEqual({
      from: 0,
      to: 11,
      insert: '{% trans "Hello world" %}',
      load: { from: 0, insert: "{% load i18n %}\n" },
    });
  });

  it("keeps a quoted string and trims surrounding whitespace", () => {
    const text = `{% load i18n %}\n  "Hello"  `;
    const from = text.indexOf('"Hello"');
    expect(editFor(text, `  "Hello"  `)).toEqual({
      from,
      to: from + '"Hello"'.length,
      insert: '{% trans "Hello" %}',
      load: null,
    });
    expect(editFor(`{% load i18n %}\n'Hello'`, "'Hello'")?.insert).toBe("{% trans 'Hello' %}");
  });

  it("uses blocktrans for several lines or several template nodes", () => {
    expect(editFor(`{% load i18n %}\nline one\nline two`, "line one\nline two")).toEqual({
      from: "{% load i18n %}\n".length,
      to: "{% load i18n %}\nline one\nline two".length,
      insert: "{% blocktrans %}line one\nline two{% endblocktrans %}",
      load: null,
    });
    expect(editFor(`{% load i18n %}\nHi {{ name }}!`, "Hi {{ name }}!")?.insert).toBe(
      "{% blocktrans %}Hi {{ name }}!{% endblocktrans %}",
    );
    expect(editFor("{{ first }} and {{ last }}", "{{ first }} and {{ last }}")?.insert).toBe(
      "{% blocktrans %}{{ first }} and {{ last }}{% endblocktrans %}",
    );
  });

  it.each([
    ["an attribute", "Hi {{ user.name }}!", "with name=user.name %}Hi {{ name }}!"],
    ["a filter", "Hi {{ name|upper }}!", "with name2=name|upper %}Hi {{ name2 }}!", "{{ name }}"],
    ["a filter with a quoted argument", '{{ x|default:"a b" }} left', 'with x=x|default:"a b" %}{{ x }} left'],
    [
      "a filter between spaces",
      "Hi {{ user.name | default:'a | b' }}!",
      "with name=user.name|default:'a | b' %}Hi {{ name }}!",
    ],
    ["an index", "First: {{ items.0 }}", "with items=items.0 %}First: {{ items }}"],
    ["a translated literal", '{{ _("Yes") }} or no', 'with value=_("Yes") %}{{ value }} or no'],
    ["a repeated expression", "{{ a.b }}, {{a.b}}", "with b=a.b %}{{ b }}, {{ b }}"],
    [
      "expressions of the same name",
      "{{ name }} {{ user.name }} {{ shop.name }}",
      "with name2=user.name name3=shop.name %}{{ name }} {{ name2 }} {{ name3 }}",
    ],
  ])("binds %s to a name for blocktrans", (_name, text, expected, plain = "") => {
    const selected = plain ? `${plain} ${text}` : text;
    const [open, body] = expected.split(" %}") as [string, string];
    expect(editFor(selected, selected)?.insert).toBe(
      `{% blocktrans ${open} %}${plain && `${plain} `}${body}{% endblocktrans %}`,
    );
  });

  it("keeps the spacing of plain variables", () => {
    expect(editFor("Hi {{name}}, {{ user.age }}", "Hi {{name}}, {{ user.age }}")?.insert).toBe(
      "{% blocktrans with age=user.age %}Hi {{name}}, {{ age }}{% endblocktrans %}",
    );
  });

  it("is not available for an expression that would end the tag", () => {
    const text = 'Hi {{ name|default:"%}" }}';
    expect(editFor(text, text)).toBeNull();
    expect(editFor("Hi {{ }}", "Hi {{ }}")).toBeNull();
  });

  it("uses blocktrans for text that a string in a tag can't hold", () => {
    for (const text of ["C:\\", "a\\\\b", '"a\\"', "50 %} off"])
      expect(editFor(text, text)?.insert).toBe(`{% blocktrans %}${text}{% endblocktrans %}`);
  });

  it("adds a load when the i18n load is below or loads other tags", () => {
    const load = { from: 0, insert: "{% load i18n %}\n" };
    expect(editFor("Hello\n{% load i18n %}", "Hello")?.load).toEqual(load);
    expect(editFor("{% load get_language from i18n %}\nHello", "Hello")?.load).toEqual(load);
    expect(editFor("{% load trans from i18n %}\nHi {{ name }}", "Hi {{ name }}")?.load).toEqual(load);
    expect(editFor("{% load blocktrans from i18n %}\nHi {{ name }}", "Hi {{ name }}")?.load).toBeNull();
  });

  it("rejects empty, whitespace-only, partial variable and bare variable selections", () => {
    expect(wrapTransEdit(textDoc("Hello"), "\n", 1, 1)).toBeNull();
    expect(wrapTransEdit(textDoc("   "), "\n", 0, 3)).toBeNull();
    expect(editFor("{{ name }}", "{{ name }}")).toBeNull();
    expect(editFor("Hello {{ name }}", "Hello {{ na")).toBeNull();
  });

  it("detects a whole, selective and dotted top-level i18n load", () => {
    expect(editFor(`{% load i18n %}\nHello`, "Hello")?.load).toBeNull();
    expect(editFor(`{% load trans from i18n %}\nHello`, "Hello")?.load).toBeNull();
    expect(editFor(`{% load django.templatetags.i18n %}\nHello`, "Hello")?.load).toBeNull();
    // A load nested in a block is not a top-level load.
    expect(editFor(`{% block content %}{% load i18n %}Hello{% endblock %}`, "Hello")?.load).toEqual({
      from: 0,
      insert: "{% load i18n %}\n",
    });
  });
});

describe("loadInsertion edge", () => {
  it("puts the load on a new line when extends is the last line without a newline", () => {
    const text = `{% extends "base.html" %}`;
    expect(loadInsertion(textDoc(text), "\n", "i18n")).toEqual({
      from: text.length,
      insert: "\n{% load i18n %}",
    });
    expect(loadInsertion(textDoc(text, "\r\n"), "\r\n", "i18n")).toEqual({
      from: text.length,
      insert: "\r\n{% load i18n %}",
    });
  });
});

describe("the wrap trans intention", () => {
  it("wraps a phrase in trans and inserts the load at the top", async () => {
    expect(await wrap("Hello world!", "Hello world")).toBe('{% load i18n %}\n{% trans "Hello world" %}!');
    expect(await wrap('Say "hi" now!', 'Say "hi" now')).toBe("{% load i18n %}\n{% trans 'Say \"hi\" now' %}!");
    expect(await wrap("Don't stop", "Don't stop")).toBe('{% load i18n %}\n{% trans "Don\'t stop" %}');
    expect(await wrap(`Don't say "hi"`, `Don't say "hi"`)).toBe(
      `{% load i18n %}\n{% blocktrans %}Don't say "hi"{% endblocktrans %}`,
    );
    expect(await wrap('"a" or "b"', '"a" or "b"')).toBe(`{% load i18n %}\n{% trans '"a" or "b"' %}`);
  });

  it("keeps an already quoted string", async () => {
    const doc = `{% load i18n %}\n"Hello" and 'Goodbye'`;
    expect(await wrap(doc, '"Hello"')).toBe(`{% load i18n %}\n{% trans "Hello" %} and 'Goodbye'`);
    expect(await wrap(doc, "'Goodbye'")).toBe(`{% load i18n %}\n"Hello" and {% trans 'Goodbye' %}`);
  });

  it("wraps text with variables in blocktrans", async () => {
    const doc = `{% load i18n %}\nHello {{ name }}!`;
    expect(await wrap(doc, "Hello {{ name }}!")).toBe(
      `{% load i18n %}\n{% blocktrans %}Hello {{ name }}!{% endblocktrans %}`,
    );
    expect(await wrap(doc, "Hello {{ name }}")).toBe(
      `{% load i18n %}\n{% blocktrans %}Hello {{ name }}{% endblocktrans %}!`,
    );
    expect(await wrap("{{ first }} and {{ last }}", "{{ first }} and {{ last }}")).toBe(
      "{% load i18n %}\n{% blocktrans %}{{ first }} and {{ last }}{% endblocktrans %}",
    );
  });

  it("wraps multiline text in blocktrans", async () => {
    const doc = `{% load i18n %}\nline one\nline two`;
    expect(await wrap(doc, "line one\nline two")).toBe(
      "{% load i18n %}\n{% blocktrans %}line one\nline two{% endblocktrans %}",
    );
  });

  it("leaves surrounding whitespace outside the wrapped text", async () => {
    const doc = `{% load i18n %}\n  Hello  `;
    expect(await wrap(doc, "  Hello  ")).toBe(`{% load i18n %}\n  {% trans "Hello" %}  `);
    expect(await wrap(doc, "Hello  ")).toBe(`{% load i18n %}\n  {% trans "Hello" %}  `);
  });

  it("inserts the load after extends", async () => {
    expect(await wrap(`{% extends "base.html" %}\nHello`, "Hello")).toBe(
      `{% extends "base.html" %}\n{% load i18n %}\n{% trans "Hello" %}`,
    );
    expect(await wrap(`{% extends "base.html" %}Hello`, "Hello")).toBe(
      `{% extends "base.html" %}{% load i18n %}\n{% trans "Hello" %}`,
    );
  });

  it("puts the load on a new line when extends is the last line without a newline", async () => {
    const doc = `Hello\n{% extends "base.html" %}`;
    expect(await wrap(doc, "Hello")).toBe(`{% trans "Hello" %}\n{% extends "base.html" %}\n{% load i18n %}`);
  });

  it("does not add a load when i18n is already loaded", async () => {
    const whole = `{% load i18n %}\nHello`;
    expect(await wrap(whole, "Hello")).toBe(`{% load i18n %}\n{% trans "Hello" %}`);
    const selective = `{% load trans from i18n %}\nHello`;
    expect(await wrap(selective, "Hello")).toBe(`{% load trans from i18n %}\n{% trans "Hello" %}`);
  });

  it("adds a load when the only i18n load is nested in a block", async () => {
    const doc = "{% block content %}{% load i18n %}Hello{% endblock %}";
    expect(await wrap(doc, "Hello")).toBe(
      '{% load i18n %}\n{% block content %}{% load i18n %}{% trans "Hello" %}{% endblock %}',
    );
  });

  it("offers the intention with a stable id", () => {
    const doc = `{% load i18n %}\nHello`;
    const range = rangeOf(doc, "Hello");
    const view = mount(doc, range);
    expect(contributedIntentions(view)).toMatchObject([
      { id: `django.wrapTrans:${range.from}:${range.to}`, label: LABEL },
    ]);
  });

  it.each([
    ["inside a tag", "{% if count %}Hello{% endif %}", "count"],
    ["a whole tag", "{% if count %}Hello{% endif %}", "{% if count %}"],
    ["inside a variable", "{{ name }}", "name"],
    ["a bare variable", "{{ name }}", "{{ name }}"],
    ["inside a line comment", "{# hidden note #}Hello", "hidden note"],
    ["inside a comment block", "{% comment %}hidden{% endcomment %}", "hidden"],
    ["inside a verbatim block", "{% verbatim %}raw{% endverbatim %}", "raw"],
    ["inside blocktrans", "{% blocktrans %}Hello{% endblocktrans %}", "Hello"],
    ["inside blocktranslate", "{% blocktranslate %}Hello{% endblocktranslate %}", "Hello"],
    ["inside an HTML tag name", '<div class="box">Hello</div>', "div"],
    ["inside HTML attributes", '<div class="box">Hello</div>', 'class="box"'],
    ["the HTML start tag", '<div class="box">Hello</div>', '<div class="box">'],
    ["a selection with a tag", `Hello {% url "home" %} world`, `Hello {% url "home" %} world`],
    ["a selection with a line comment", "Hello {# note #} world", "Hello {# note #} world"],
    ["a selection cut into a variable", "Hello {{ name }}", "Hello {{ na"],
  ])("is not offered %s", (_name, doc, selected) => {
    expectNoIntention(doc, rangeOf(doc, selected));
  });

  it("is not offered for an empty selection, whitespace only, read-only files or other languages", () => {
    expectNoIntention("Hello", { from: 2, to: 2 });
    expectNoIntention("   ", { from: 0, to: 3 });
    expectNoIntention("Hello", rangeOf("Hello", "Hello"), "jinja-html");
    expectNoIntention("Hello", rangeOf("Hello", "Hello"), "html");
    const readOnly = mount("Hello", rangeOf("Hello", "Hello"), { readOnly: true });
    expect(contributedIntentions(readOnly)).toEqual([]);
    const ctx = context();
    expect(templateTransIntentionExtension({ ...ctx, language: "jinja-html" })).toEqual([]);
    expect(templateTransIntentionExtension({ ...ctx, language: "html" })).toEqual([]);
    expect(templateTransIntentionExtension({ ...ctx, virtual: true })).toEqual([]);
    expect(templateTransIntentionExtension({ ...ctx, large: true })).toEqual([]);
    expect(templateTransIntentionExtension({ ...ctx, readOnly: true })).toEqual([]);
    expect(templateTransIntentionExtension({ ...ctx, doc: -1 })).toEqual([]);
  });

  it("still wraps text inside an HTML element", async () => {
    expect(await wrap('<div class="box">Hello</div>', "Hello")).toBe(
      `{% load i18n %}\n<div class="box">{% trans "Hello" %}</div>`,
    );
  });

  it("does nothing when the selection or document changed while the popup was open", async () => {
    const doc = `{% load i18n %}\nHello`;
    const range = rangeOf(doc, "Hello");

    const selectionChanged = mount(doc, range);
    const [first] = contributedIntentions(selectionChanged);
    selectionChanged.dispatch({ selection: { anchor: 0 } });
    await first!.run();
    expect(selectionChanged.state.doc.toString()).toBe(doc);

    const docChanged = mount(doc, range);
    const [second] = contributedIntentions(docChanged);
    docChanged.dispatch({ changes: { from: 0, insert: "{# changed #}" } });
    const afterEdit = docChanged.state.doc.toString();
    await second!.run();
    expect(docChanged.state.doc.toString()).toBe(afterEdit);
  });
});
