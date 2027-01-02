import { CompletionContext, type CompletionSource } from "@codemirror/autocomplete";
import { EditorState } from "@codemirror/state";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { EditorDocContext } from "@/editor/api";
import { parser as djangoTemplateParser } from "@/editor/core/cm/django/parser";
import { commands } from "@/platform/ipc";
import { DJANGO_BUNDLED_LIBRARIES, forgetTemplateLibraries } from "./templatetags";
import { djangoTemplateTagFilterCompletionExtension, templateTagFilterCompletion } from "./templateTagFilterCompletion";
import { DJANGO_BUILTIN_FILTERS, DJANGO_BUILTIN_TAGS } from "./templateUsage";

const MARKER = "<caret>";
const PATH = "/p/app/templates/shop/item.html";
const SHOP = "/p/app/templatetags/shop_tags.py";
const OTHER = "/p/app/templatetags/other_tags.py";

const SHOP_SOURCE = `from django import template
register = template.Library()

@register.simple_tag
def my_tag():
    return ""

@register.simple_tag(name="if")
def shadow_if():
    return ""

@register.filter
def my_filter(value):
    return value

@register.filter
def lower(value):
    return value
`;

const OTHER_SOURCE = `from django import template
register = template.Library()

@register.simple_tag
def other_tag():
    return ""

@register.filter
def other_filter(value):
    return value
`;

const context: EditorDocContext = {
  doc: 1,
  path: PATH,
  language: "django-html",
  uiMode: null,
  readOnly: false,
  virtual: false,
};

const findFiles = vi.spyOn(commands, "findFiles");
const fsReadTexts = vi.spyOn(commands, "fsReadTexts");
const fsReadText = vi.spyOn(commands, "fsReadText");
const findFilesNamed = vi.spyOn(commands, "findFilesNamed");
const fsReadDir = vi.spyOn(commands, "fsReadDir");
const sources = new Map<string, string>();

const ok = <T>(data: T) => Promise.resolve({ status: "ok" as const, data });

function serveLibraries(files: Record<string, string>) {
  sources.clear();
  for (const [path, text] of Object.entries(files)) sources.set(path, text);
  const paths = [...sources.keys()];
  findFiles.mockImplementation(() => ok(paths.map((path) => ({ path, relPath: path, score: 0, indices: [] }))));
  fsReadTexts.mockImplementation((requested: string[]) => ok(requested.map((path) => sources.get(path) ?? null)));
  fsReadText.mockImplementation((path: string) => {
    const text = sources.get(path);
    return text === undefined
      ? Promise.resolve({ status: "error" as const, error: { kind: "unknown", message: "missing" } as never })
      : ok(text);
  });
}

beforeEach(() => {
  forgetTemplateLibraries();
  findFiles.mockReset();
  fsReadTexts.mockReset();
  fsReadText.mockReset();
  findFilesNamed.mockReset().mockImplementation(() => ok([]));
  fsReadDir.mockReset().mockImplementation(() => ok([]));
  serveLibraries({});
});

function splitMarked(marked: string) {
  const pos = marked.indexOf(MARKER);
  if (pos < 0) throw new Error("missing <caret> marker");
  return { text: marked.slice(0, pos) + marked.slice(pos + MARKER.length), pos };
}

async function complete(marked: string) {
  const { text, pos } = splitMarked(marked);
  const editor = EditorState.create({
    doc: text,
    extensions: [djangoTemplateTagFilterCompletionExtension(context)],
  });
  return templateTagFilterCompletion(new CompletionContext(editor, pos, true));
}

/** The labels CodeMirror keeps for the prefix typed at the caret. */
async function matching(marked: string, prefix: string): Promise<string[]> {
  const result = await complete(marked);
  return result ? result.options.filter((option) => option.label.startsWith(prefix)).map((option) => option.label) : [];
}

describe("templateTagFilterCompletion: tag names", () => {
  it("completes tag names after {% and {%- with an empty or partial prefix", async () => {
    const empty = await complete("{% <caret> %}");
    expect(empty?.from).toBe("{% ".length);
    expect(empty?.to).toBeUndefined();
    expect(empty?.validFor instanceof RegExp ? empty.validFor.source : null).toBe("^\\w*$");
    expect(empty?.options).toHaveLength(DJANGO_BUILTIN_TAGS.size);
    expect(empty?.options.find((option) => option.label === "if")).toMatchObject({
      label: "if",
      type: "keyword",
      boost: 50,
    });

    expect(await matching("{% i<caret> %}", "i")).toEqual(["if", "ifchanged", "include"]);
    const partial = await complete("{% i<caret> %}");
    expect(partial?.from).toBe("{% i<caret> %}".indexOf("i<caret>"));
    expect(partial?.options.map((option) => option.label)).toEqual(
      [...DJANGO_BUILTIN_TAGS].sort((a, b) => a.localeCompare(b)),
    );

    const dash = await complete("{%- <caret> %}");
    expect(dash?.from).toBe("{%- ".length);
    expect(await matching("{%- i<caret>", "i")).toEqual(["if", "ifchanged", "include"]);
    expect(await matching("{% load<caret>", "load")).toEqual(["load"]);
  });

  it("does not complete tag names after the tag name or in raw regions", async () => {
    expect(await complete("{% if <caret> %}")).toBeNull();
    expect(await complete("{% if x<caret> %}")).toBeNull();
    expect(await complete("{% block na<caret> %}")).toBeNull();
    expect(await complete("{# {% i<caret> %} #}")).toBeNull();
    expect(await complete("{% comment %}{% i<caret> %}{% endcomment %}")).toBeNull();
    expect(await complete("{% verbatim %}{% i<caret> %}{% endverbatim %}")).toBeNull();
    expect(await complete("{{ i<caret> }}")).toBeNull();
    expect(await complete("i<caret>")).toBeNull();
  });
});

describe("templateTagFilterCompletion: project libraries", () => {
  it("offers library tags and filters only after a preceding load", async () => {
    serveLibraries({ [SHOP]: SHOP_SOURCE });

    expect(await matching("{% my<caret> %}", "my")).toEqual([]);
    expect(await matching("{{ value|my<caret> }}", "my")).toEqual([]);

    const tag = await complete("{% load shop_tags %}{% my<caret> %}");
    expect(tag?.from).toBe("{% load shop_tags %}{% ".length);
    expect(tag?.options.find((option) => option.label === "my_tag")).toMatchObject({
      type: "function",
      typeText: "shop_tags",
    });

    const filter = await complete("{% load shop_tags %}{{ value|my<caret> }}");
    expect(filter?.from).toBe("{% load shop_tags %}{{ value|".length);
    expect(filter?.options.find((option) => option.label === "my_filter")).toMatchObject({
      type: "function",
      typeText: "shop_tags",
    });
  });

  it("matches dotted whole loads and selective loads, and ignores loads after the caret", async () => {
    serveLibraries({ [SHOP]: SHOP_SOURCE, [OTHER]: OTHER_SOURCE });

    expect(await matching("{% load app.templatetags.shop_tags %}{% my<caret> %}", "my")).toEqual(["my_tag"]);
    expect(await matching("{% load app.templatetags.shop_tags %}{{ value|my<caret> }}", "my")).toEqual(["my_filter"]);

    expect(await matching("{% load my_tag from shop_tags %}{% my<caret> %}", "my")).toEqual(["my_tag"]);
    const selectiveTag = await complete("{% load my_tag from shop_tags %}{% my<caret> %}");
    expect(selectiveTag?.options.find((option) => option.label === "my_tag")).toMatchObject({
      type: "function",
      typeText: "shop_tags",
    });
    expect(await matching("{% load my_tag from shop_tags %}{{ value|my<caret> }}", "my")).toEqual(["my_tag"]);
    const selectiveFilter = await complete("{% load my_tag from shop_tags %}{{ value|my<caret> }}");
    expect(selectiveFilter?.options.some((option) => option.label === "my_filter")).toBe(false);

    const dottedSelective = await complete("{% load my_tag from app.templatetags.shop_tags %}{% my<caret> %}");
    expect(dottedSelective?.options.find((option) => option.label === "my_tag")).toMatchObject({
      type: "function",
      typeText: "shop_tags",
    });

    expect(await matching("{% my<caret> %}{% load shop_tags %}", "my")).toEqual([]);
    expect(await matching("{{ value|my<caret> }}{% load shop_tags %}", "my")).toEqual([]);
  });

  it("keeps built-ins over loaded names with the same label", async () => {
    serveLibraries({ [SHOP]: SHOP_SOURCE });

    const tag = await complete("{% load shop_tags %}{% i<caret> %}");
    const ifOptions = tag?.options.filter((option) => option.label === "if") ?? [];
    expect(ifOptions).toHaveLength(1);
    expect(ifOptions[0]).toMatchObject({ type: "keyword", boost: 50 });
    expect(ifOptions[0]).not.toHaveProperty("typeText");
    expect(tag?.options.some((option) => option.label === "my_tag")).toBe(true);

    const filter = await complete("{% load shop_tags %}{{ value|lo<caret> }}");
    const lowerOptions = filter?.options.filter((option) => option.label === "lower") ?? [];
    expect(lowerOptions).toHaveLength(1);
    expect(lowerOptions[0]).toMatchObject({ type: "function", boost: 50 });
    expect(lowerOptions[0]).not.toHaveProperty("typeText");
    expect(filter?.options.find((option) => option.label === "my_filter")).toMatchObject({
      type: "function",
      typeText: "shop_tags",
    });
  });
});

describe("templateTagFilterCompletion: bundled libraries", () => {
  it("offers bundled library tags and filters only once loaded", async () => {
    expect(await matching("{% tr<caret> %}", "tr")).toEqual([]);
    expect(await matching("{{ value|int<caret> }}", "int")).toEqual([]);

    const tag = await complete("{% load i18n %}{% tr<caret> %}");
    expect(tag?.options.find((option) => option.label === "trans")).toMatchObject({
      type: "function",
      typeText: "i18n",
    });
    expect(await matching("{% load i18n %}{% tr<caret> %}", "tr")).toEqual(["trans", "translate"]);
    expect(await matching("{% load i18n %}{% block<caret> %}", "block")).toEqual([
      "block",
      "blocktrans",
      "blocktranslate",
    ]);

    const filter = await complete("{% load i18n %}{{ value|language_<caret> }}");
    expect(filter?.options.find((option) => option.label === "language_name")).toMatchObject({
      type: "function",
      typeText: "i18n",
    });
    expect(await matching("{% load i18n %}{{ value|language_<caret> }}", "language_")).toEqual([
      "language_bidi",
      "language_name",
      "language_name_local",
      "language_name_translated",
    ]);

    expect(await matching("{% load humanize %}{{ value|int<caret> }}", "int")).toEqual(["intcomma", "intword"]);
    expect(await matching("{% load django.templatetags.i18n %}{% tr<caret> %}", "tr")).toEqual(["trans", "translate"]);
    expect(await matching("{% load intcomma from humanize %}{{ value|int<caret> }}", "int")).toEqual(["intcomma"]);
    const selective = await complete("{% load intcomma from humanize %}{{ value|int<caret> }}");
    expect(selective?.options.find((option) => option.label === "intcomma")).toMatchObject({
      type: "function",
      typeText: "humanize",
    });
  });

  it("offers every bundled library from the shared table and matches dotted loads", async () => {
    const libraries = await complete("{% load <caret> %}");
    expect(libraries?.options.map((option) => option.label)).toEqual(
      DJANGO_BUNDLED_LIBRARIES.map((library) => library.name),
    );
    const dotted = await complete("{% load django.contrib.humanize.templatetags.humanize %}{{ value|int<caret> }}");
    expect(dotted?.options.find((option) => option.label === "intcomma")).toMatchObject({
      type: "function",
      typeText: "humanize",
    });
    expect(
      await matching("{% load django.contrib.humanize.templatetags.humanize %}{{ value|int<caret> }}", "int"),
    ).toEqual(["intcomma", "intword"]);
  });
});

describe("templateTagFilterCompletion: filters", () => {
  it("completes filters after | in interpolations and tag expressions", async () => {
    const interp = await complete("{{ value|up<caret> }}");
    expect(interp?.from).toBe("{{ value|".length);
    expect(interp?.validFor instanceof RegExp ? interp.validFor.source : null).toBe("^\\w*$");
    expect(interp?.options).toHaveLength(DJANGO_BUILTIN_FILTERS.size);
    expect(interp?.options.find((option) => option.label === "upper")).toMatchObject({
      type: "function",
      boost: 50,
    });
    expect(await matching("{{ value|up<caret> }}", "up")).toEqual(["upper"]);

    expect(await matching("{% if value|low<caret> %}", "low")).toEqual(["lower"]);
    const ifTag = await complete("{% if value|low<caret> %}");
    expect(ifTag?.from).toBe("{% if value|".length);

    const empty = await complete("{{ value|<caret> }}");
    expect(empty?.from).toBe("{{ value|".length);
    expect(empty?.options).toHaveLength(DJANGO_BUILTIN_FILTERS.size);
    const spaced = await complete("{{ value| <caret> }}");
    expect(spaced?.from).toBe("{{ value| ".length);
    expect(spaced?.options).toHaveLength(DJANGO_BUILTIN_FILTERS.size);
    const tagEmpty = await complete("{% if value|<caret> %}");
    expect(tagEmpty?.from).toBe("{% if value|".length);

    const chained = await complete("{{ value|lower|up<caret> }}");
    expect(chained?.from).toBe("{{ value|lower|".length);
    expect(await matching("{{ value|lower|up<caret> }}", "up")).toEqual(["upper"]);
  });

  it("completes filters in {% filter %} and chained filters there", async () => {
    const filterTag = await complete("{% filter up<caret> %}");
    expect(filterTag?.from).toBe("{% filter ".length);
    expect(await matching("{% filter up<caret> %}", "up")).toEqual(["upper"]);

    const empty = await complete("{% filter <caret> %}");
    expect(empty?.from).toBe("{% filter ".length);
    expect(empty?.options).toHaveLength(DJANGO_BUILTIN_FILTERS.size);

    const chained = await complete("{% filter lower|up<caret> %}");
    expect(chained?.from).toBe("{% filter lower|".length);
    expect(await matching("{% filter lower|up<caret> %}", "up")).toEqual(["upper"]);

    const tagName = await complete("{% filter<caret> %}");
    expect(tagName?.from).toBe("{% ".length);
    expect(await matching("{% filter<caret> %}", "filter")).toEqual(["filter"]);
  });

  it("does not complete filters inside strings, comments, tag arguments or plain text", async () => {
    expect(await complete('{{ value|default:"a|b<caret>" }}')).toBeNull();
    expect(await complete('{% if value == "a|b<caret>" %}')).toBeNull();
    expect(await complete('{{ "a<caret>|b" }}')).toBeNull();
    expect(await complete("{# {{ value|up<caret> }} #}")).toBeNull();
    expect(await complete("{% comment %}{{ value|up<caret> }}{% endcomment %}")).toBeNull();
    expect(await complete("{% verbatim %}{{ value|up<caret> }}{% endverbatim %}")).toBeNull();
    expect(await complete("a|b<caret>")).toBeNull();
    expect(await complete("{{ value|default:up<caret> }}")).toBeNull();
    expect(await complete("{{ value }}up<caret>")).toBeNull();
  });
});

describe("templateTagFilterCompletion: library names in {% load %}", () => {
  it("completes project and bundled library names", async () => {
    serveLibraries({ [SHOP]: SHOP_SOURCE, [OTHER]: OTHER_SOURCE });
    const allNames = ["cache", "humanize", "i18n", "l10n", "other_tags", "shop_tags", "static", "tz"];

    const empty = await complete("{% load <caret> %}");
    expect(empty?.from).toBe("{% load ".length);
    expect(empty?.validFor instanceof RegExp ? empty.validFor.source : null).toBe("^\\w*$");
    expect(empty?.options).toEqual(allNames.map((label) => ({ label, type: "module" })));

    const partial = await complete("{% load sh<caret> %}");
    expect(partial?.from).toBe("{% load ".length);
    expect(await matching("{% load sh<caret> %}", "sh")).toEqual(["shop_tags"]);
    expect(await matching("{% load shop_<caret> %}", "shop_")).toEqual(["shop_tags"]);

    const afterFrom = await complete("{% load my_tag from sh<caret> %}");
    expect(afterFrom?.from).toBe("{% load my_tag from ".length);
    expect(await matching("{% load my_tag from sh<caret> %}", "sh")).toEqual(["shop_tags"]);
    const afterFromEmpty = await complete("{% load my_tag from <caret> %}");
    expect(afterFromEmpty?.from).toBe("{% load my_tag from ".length);
    expect(afterFromEmpty?.options.map((option) => option.label)).toEqual(allNames);

    // Names already typed are left out.
    const typed = await complete("{% load shop_tags <caret> %}");
    expect(typed?.from).toBe("{% load shop_tags ".length);
    expect(typed?.options.map((option) => option.label)).toEqual(allNames.filter((name) => name !== "shop_tags"));
    const afterLibrary = await complete("{% load my_tag from shop_tags <caret> %}");
    expect(afterLibrary?.from).toBe("{% load my_tag from shop_tags ".length);
    expect(afterLibrary?.options.map((option) => option.label)).not.toContain("shop_tags");

    // The tag name itself is tag completion, not library completion.
    const tagName = await complete("{% lo<caret>");
    expect(tagName?.from).toBe("{% ".length);
    expect(await matching("{% lo<caret>", "lo")).toEqual(["load", "lorem"]);
  });
});

describe("djangoTemplateTagFilterCompletionExtension", () => {
  it("contributes the source only in editable Django Template documents", async () => {
    const doc = "{%  %}";
    const pos = doc.indexOf("{% ") + "{% ".length;
    const languageData = (overrides: Partial<EditorDocContext>) => {
      const editor = EditorState.create({
        doc,
        extensions: [djangoTemplateTagFilterCompletionExtension({ ...context, ...overrides })],
      });
      return editor.languageDataAt<CompletionSource>("openideaCompletion", pos);
    };
    expect(languageData({})).toEqual([templateTagFilterCompletion]);
    expect(languageData({ language: "python" })).toEqual([]);
    expect(languageData({ language: "html" })).toEqual([]);
    expect(languageData({ readOnly: true })).toEqual([]);
    expect(languageData({ virtual: true })).toEqual([]);

    const editor = EditorState.create({ doc, extensions: [djangoTemplateTagFilterCompletionExtension(context)] });
    const [source] = editor.languageDataAt<CompletionSource>("openideaCompletion", pos);
    const result = await source!(new CompletionContext(editor, pos, true));
    expect(result?.from).toBe(pos);
    expect(result?.options.some((option) => option.label === "if")).toBe(true);
  });
});

describe("templateTagFilterCompletion: robustness", () => {
  it("falls back to built-ins and bundled libraries when library scanning fails", async () => {
    findFiles.mockRejectedValue(new Error("boom"));
    forgetTemplateLibraries();

    const tag = await complete("{% load shop_tags %}{% my<caret> %}");
    expect(tag?.options.some((option) => option.label === "if")).toBe(true);
    expect(tag?.options.some((option) => option.label === "my_tag")).toBe(false);
    const libraries = await complete("{% load <caret> %}");
    expect(libraries?.options.map((option) => option.label)).toEqual([
      "cache",
      "humanize",
      "i18n",
      "l10n",
      "static",
      "tz",
    ]);
  });

  it("returns nothing for an aborted query", async () => {
    serveLibraries({ [SHOP]: SHOP_SOURCE });
    const { text, pos } = splitMarked("{% load <caret> %}");
    const editor = EditorState.create({
      doc: text,
      extensions: [djangoTemplateTagFilterCompletionExtension(context)],
    });
    const ctx = new CompletionContext(editor, pos, true);
    (ctx as unknown as { abortListeners: null }).abortListeners = null;
    expect(await templateTagFilterCompletion(ctx)).toBeNull();
  });
});

describe("templateTagFilterCompletion: snapshot caching", () => {
  it("parses the template tree once per snapshot and skips it without a load", async () => {
    const parse = vi.spyOn(djangoTemplateParser, "parse");
    try {
      const loadedText = "{% load i18n %}{% tr %}";
      const loaded = EditorState.create({
        doc: loadedText,
        extensions: [djangoTemplateTagFilterCompletionExtension(context)],
      });
      const loadedPos = loadedText.indexOf("tr");
      const first = await templateTagFilterCompletion(new CompletionContext(loaded, loadedPos, true));
      const second = await templateTagFilterCompletion(new CompletionContext(loaded, loadedPos, true));
      expect(first?.options.some((option) => option.label === "translate")).toBe(true);
      expect(second).toEqual(first);
      expect(parse).toHaveBeenCalledTimes(1);

      parse.mockClear();
      const plainText = "{% tr %}";
      const plain = EditorState.create({
        doc: plainText,
        extensions: [djangoTemplateTagFilterCompletionExtension(context)],
      });
      const plainPos = plainText.indexOf("tr");
      await templateTagFilterCompletion(new CompletionContext(plain, plainPos, true));
      await templateTagFilterCompletion(new CompletionContext(plain, plainPos, true));
      expect(parse).not.toHaveBeenCalled();
    } finally {
      parse.mockRestore();
    }
  });
});
