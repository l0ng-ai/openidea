import { CompletionContext } from "@codemirror/autocomplete";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EditorDocContext } from "@/editor/api";
import { diagnosticsFor } from "@/editor/lsp/diagnostics";
import { commands, emitLocalIdeEvent } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import {
  djangoTemplateUrlArgumentCompletion,
  djangoTemplateUrlArgumentCompletionExtension,
  parseDjangoTemplate,
} from "./templates";
import { urlArgumentInspectionExtension, urlArgumentProblems } from "./urlArgumentInspections";
import { forgetUrlNames, parseUrls, resolveUrlIndex } from "./urls";

const URLS = String.raw`urlpatterns = [
    path("articles/<int:year>/<slug:slug>/", views.article, name="article"),
    path("item/<pk>/", views.item, name="item"),
    path("custom/<color:value>/", views.custom, name="custom"),
    re_path(r"^blog/(?P<year>\d{4})/(?P<slug>[\w-]+)/$", views.blog, name="blog"),
    re_path(r"^opt/(?:page/(?P<page>\d+)/)?$", views.opt, name="opt"),
    re_path(r"^unnamed/(\d+)/(\w+)/$", views.unnamed, name="unnamed"),
    re_path(r"^default/(?P<page>\d+)/$", views.default, {"page": 1, "extra": "x"}, name="default"),
    url(r"^legacy/(?P<id>\d+)/$", views.legacy, name="legacy"),
    path("kw/", views.kw, {"flag": 1}, name="kwonly"),
    path("products/", views.products, name="products"),
]
`;
const SHOP = String.raw`app_name = "shop"
urlpatterns = [
    path("articles/<int:year>/<slug:slug>/", views.article, name="article"),
    re_path(r"^x/(?P<pk>\d+)/$", views.x, name="x"),
]
`;
const SITE = `urlpatterns = [
    path("", include("shop.urls")),
    path("", home, name="home"),
]
`;
const URL_INDEX = resolveUrlIndex([parseUrls("/p/urls.py", URLS)]);
const messages = (text: string, index = URL_INDEX) => urlArgumentProblems(text, index).map((p) => p.message);
const slices = (text: string, index = URL_INDEX) =>
  urlArgumentProblems(text, index).map((p) => text.slice(p.from, p.to));

describe("parseDjangoTemplate url tags", () => {
  it("reads positional and keyword arguments, strings, variables and the as clause", () => {
    const text = `{% url 'article' 2024 slug='hello world' as link %}\n{% url "shop:article" pk=item.pk n=3 %}`;
    const [first, second] = parseDjangoTemplate(text).urlTags;
    expect(first).toMatchObject({
      name: { name: "article" },
      args: [{ key: null, value: "2024", string: null, kind: "number" }],
      kwargs: [{ key: "slug", value: "'hello world'", string: "hello world", kind: "string" }],
      as: { name: "link" },
      malformed: false,
    });
    expect(text.slice(first!.as!.from, first!.as!.to)).toBe("link");
    expect(second).toMatchObject({
      name: { name: "shop:article" },
      args: [],
      kwargs: [
        { key: "pk", value: "item.pk", string: null, kind: "variable" },
        { key: "n", value: "3", string: null, kind: "number" },
      ],
      as: null,
      malformed: false,
    });
    expect(text.slice(second!.kwargs[0]!.from, second!.kwargs[0]!.to)).toBe("pk=item.pk");
    expect(parseDjangoTemplate("{% url 'article' year= %}").urlTags[0]).toMatchObject({ malformed: true });
    const trimmed = "{%- url 'article' 2024 slug='hi' -%}";
    const [trimmedTag] = parseDjangoTemplate(trimmed).urlTags;
    expect(trimmedTag).toMatchObject({
      name: { name: "article" },
      args: [{ value: "2024", kind: "number" }],
      kwargs: [{ key: "slug", string: "hi", kind: "string" }],
      as: null,
      malformed: false,
      from: 0,
      to: trimmed.length,
    });
  });
});

describe("urlArgumentProblems", () => {
  it("reports missing required arguments in tag order", () => {
    const text = "{% url 'article' %}";
    expect(urlArgumentProblems(text, URL_INDEX)).toEqual([
      { from: 0, to: text.length, message: "The following arguments are missing: 'year', 'slug'" },
    ]);
    expect(messages("{% url 'article' 2024 %}")).toEqual(["The following arguments are missing: 'slug'"]);
    expect(messages("{% url 'article' year=2024 %}")).toEqual(["The following arguments are missing: 'slug'"]);
    expect(messages("{% url 'article' 2024 slug='hello' %}")).toEqual([]);
    expect(messages("{% url 'article' year=2024 slug='hello' %}")).toEqual([]);
    expect(messages("{% url 'article' 2024 'hello' as link %}")).toEqual([]);
    expect(messages("{% url 'article' 2024 as link %}")).toEqual(["The following arguments are missing: 'slug'"]);
  });

  it("reports extra positional and unknown keyword arguments at their ranges", () => {
    const extra = "{% url 'article' 2024 'hello' 'extra' %}";
    expect(slices(extra)).toEqual(["'extra'"]);
    expect(messages(extra)).toEqual(["Unexpected argument 'extra'"]);
    const unknown = "{% url 'article' 2024 'hello' bogus=1 %}";
    expect(slices(unknown)).toEqual(["bogus=1"]);
    expect(messages(unknown)).toEqual(["Unknown argument 'bogus'"]);
    expect(messages("{% url 'products' %}")).toEqual([]);
    expect(messages("{% url 'kwonly' %}")).toEqual([]);
    expect(messages("{% url 'kwonly' flag=2 %}")).toEqual([]);
    expect(messages("{% url 'kwonly' other=2 %}")).toEqual(["Unknown argument 'other'"]);
  });

  it("checks literal values against converters and regex groups", () => {
    const year = "{% url 'article' 'abc' 'hello' %}";
    expect(slices(year)).toEqual(["'abc'"]);
    expect(messages(year)).toEqual(["Argument 'year' does not match the URL pattern"]);
    expect(messages("{% url 'article' 2024 'bad slug' %}")).toEqual(["Argument 'slug' does not match the URL pattern"]);
    expect(messages("{% url 'article' 2024 slug='bad slug' %}")).toEqual([
      "Argument 'slug' does not match the URL pattern",
    ]);
    expect(messages("{% url 'item' 1 %}")).toEqual([]);
    expect(messages("{% url 'item' 'a/b' %}")).toEqual(["Argument 'pk' does not match the URL pattern"]);
    expect(messages("{% url 'custom' 1 %}")).toEqual([]);
    expect(messages("{% url 'custom' %}")).toEqual(["The following arguments are missing: 'value'"]);
    expect(messages("{% url 'blog' 2024 'my-post' %}")).toEqual([]);
    expect(messages("{% url 'blog' 'x' 'my-post' %}")).toEqual(["Argument 'year' does not match the URL pattern"]);
    expect(messages("{% url 'legacy' '42' %}")).toEqual([]);
    expect(messages("{% url 'legacy' 'x' %}")).toEqual(["Argument 'id' does not match the URL pattern"]);
  });

  it("handles unnamed, optional and default regex groups", () => {
    expect(messages("{% url 'unnamed' %}")).toEqual(["The following arguments are missing: '#1', '#2'"]);
    expect(messages("{% url 'unnamed' '123' 'abc' %}")).toEqual([]);
    expect(messages("{% url 'unnamed' 'x' 'abc' %}")).toEqual(["Argument '#1' does not match the URL pattern"]);
    expect(messages("{% url 'opt' %}")).toEqual([]);
    expect(messages("{% url 'opt' 2 %}")).toEqual([]);
    expect(messages("{% url 'opt' 'x' %}")).toEqual(["Argument 'page' does not match the URL pattern"]);
    expect(messages("{% url 'default' %}")).toEqual([]);
    expect(messages("{% url 'default' page=2024 %}")).toEqual([]);
    expect(messages("{% url 'default' extra=2 %}")).toEqual([]);
    expect(messages("{% url 'default' page='x' %}")).toEqual(["Argument 'page' does not match the URL pattern"]);
  });

  it("ignores dynamic arguments, malformed tags, filters and raw blocks", () => {
    for (const text of [
      `{% url 'article' year slug %}`,
      `{% url 'article' 2024 'hello' as link extra %}`,
      `{% url 'article' year= %}`,
      `{% url view_name 2024 %}`,
      `{% url 'missing' 2024 %}`,
      `{% url 'article'|lower 2024 %}`,
      `{% url '' 2024 %}`,
      `{% comment %}{% url 'article' %}{% endcomment %}`,
      `{% verbatim %}{% url "article" %}{% endverbatim %}`,
      `{# {% url 'article' %} #}`,
    ])
      expect(urlArgumentProblems(text, URL_INDEX)).toEqual([]);
    expect(messages("{% url 'article' 2024 'hello' as link %}")).toEqual([]);
    expect(messages("{%- url 'article' 2024 -%}")).toEqual(["The following arguments are missing: 'slug'"]);
  });

  it("leaves names alone when the index is empty, unreadable or open", () => {
    expect(messages("{% url 'article' %}", resolveUrlIndex([]))).toEqual([]);
    expect(messages("{% url 'article' %}", resolveUrlIndex([parseUrls("/p/urls.py", URLS)], [], true))).toEqual([]);
    const namespaced = resolveUrlIndex([parseUrls("/p/site/urls.py", SITE), parseUrls("/p/shop/urls.py", SHOP)]);
    expect(messages("{% url 'shop:article' %}", namespaced)).toEqual([
      "The following arguments are missing: 'year', 'slug'",
    ]);
    expect(messages("{% url 'home' 1 %}", namespaced)).toEqual(["Unexpected argument '1'"]);
    const openNamespace = resolveUrlIndex([
      parseUrls(
        "/p/site/urls.py",
        `urlpatterns = [
    path("", include("shop.urls")),
    path("ext/", include("external.urls", namespace="shop")),
    path("", home, name="home"),
]
`,
      ),
      parseUrls("/p/shop/urls.py", SHOP),
    ]);
    expect(openNamespace).toMatchObject({ openBare: false, openNamespaces: ["shop"] });
    expect(messages("{% url 'shop:article' %}", openNamespace)).toEqual([]);
    expect(messages("{% url 'home' 1 %}", openNamespace)).toEqual(["Unexpected argument '1'"]);
    const openBare = resolveUrlIndex([
      parseUrls(
        "/p/urls.py",
        `urlpatterns = [
    path("articles/<int:year>/<slug:slug>/", views.article, name="article"),
    path("api/", include(router.urls)),
]
`,
      ),
    ]);
    expect(openBare).toMatchObject({ openBare: true });
    expect(messages("{% url 'article' %}", openBare)).toEqual([]);
    expect(messages("{% url 'article' 2024 'hello' 1 %}", openBare)).toEqual([]);
  });

  it("checks duplicate names only when every pattern agrees on the arguments", () => {
    const same = resolveUrlIndex([
      parseUrls(
        "/p/urls.py",
        `urlpatterns = [
    path("a/<int:pk>/", v, name="dup"),
    path("b/<int:pk>/", v, name="dup"),
]
`,
      ),
    ]);
    expect(messages("{% url 'dup' %}", same)).toEqual(["The following arguments are missing: 'pk'"]);
    expect(messages("{% url 'dup' 42 %}", same)).toEqual([]);
    expect(messages("{% url 'dup' 'x' %}", same)).toEqual(["Argument 'pk' does not match the URL pattern"]);
    const differing = resolveUrlIndex([
      parseUrls(
        "/p/urls.py",
        `urlpatterns = [
    path("a/<int:pk>/", v, name="dup"),
    path("b/<slug:slug>/", v, name="dup"),
]
`,
      ),
    ]);
    expect(messages("{% url 'dup' %}", differing)).toEqual([]);
    expect(messages("{% url 'dup' 1 2 %}", differing)).toEqual([]);
    const unknown = resolveUrlIndex([
      parseUrls(
        "/p/urls.py",
        `urlpatterns = [
    path("a/<int:pk>/", v, name="dup"),
    re_path(route, v, name="dup"),
]
`,
      ),
    ]);
    expect(messages("{% url 'dup' %}", unknown)).toEqual([]);
  });
});

const findFilesNamed = vi.spyOn(commands, "findFilesNamed");
const fsReadText = vi.spyOn(commands, "fsReadText");
const ok = <T>(data: T) => Promise.resolve({ status: "ok" as const, data });
let files: Record<string, string> = {};
const views: EditorView[] = [];

const PATH = "/p/app/templates/shop/list.html";
const ROOT_URLS = `urlpatterns = [
    path("", include("shop.urls")),
    path("", home, name="home"),
]
`;
const SHOP_URLS = String.raw`app_name = "shop"
urlpatterns = [
    path("articles/<int:year>/<slug:slug>/", views.article, name="article"),
    path("", views.products, name="products"),
]
`;
const PROJECT_FILES = { "/p/wsgi.py": "", "/p/urls.py": ROOT_URLS, "/p/shop/urls.py": SHOP_URLS };

beforeEach(() => {
  forgetUrlNames();
  files = {};
  findFilesNamed.mockImplementation((name) => ok(Object.keys(files).filter((path) => path.endsWith(`/${name}`))));
  fsReadText.mockImplementation((path) => ok(files[path] ?? ""));
  useProject.setState({ project: { root: "/p" } as never, settings: null });
});

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  forgetUrlNames();
  useProject.setState({ project: null, settings: null });
});

function mount(doc: string) {
  const ctx = {
    path: PATH,
    language: "django-html",
    doc: 1,
    readOnly: false,
    virtual: false,
    large: false,
  } as EditorDocContext;
  const view = new EditorView({
    state: EditorState.create({ doc, extensions: [urlArgumentInspectionExtension(ctx)] }),
  });
  views.push(view);
  return view;
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("the URL argument inspection in the editor", () => {
  const reported = () => vi.waitFor(() => expect(diagnosticsFor(PATH)).toHaveLength(1));

  it("warns about missing arguments with the tag range and message", async () => {
    files = { ...PROJECT_FILES };
    const tag = "{% url 'shop:article' %}";
    mount(`${tag}\n{% url 'shop:products' %}`);
    await reported();
    expect(diagnosticsFor(PATH)).toMatchObject([
      {
        severity: "warning",
        source: "Django",
        message: "The following arguments are missing: 'year', 'slug'",
        range: { start: { line: 0, col: 0 }, end: { line: 0, col: tag.length } },
      },
    ]);
  });

  it("reports nothing while the index is empty, then checks again when it is ready", async () => {
    mount("{% url 'shop:article' %}");
    await wait(450);
    expect(diagnosticsFor(PATH)).toEqual([]);
    files = { ...PROJECT_FILES };
    emitLocalIdeEvent({ type: "indexState", indexing: false, files: 1, symbols: 0 });
    await reported();
  });

  it("rechecks after an edit and when a urlconf changes", async () => {
    files = { ...PROJECT_FILES };
    const view = mount("{% url 'shop:article' %}");
    await reported();
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: "{% url 'shop:article' 2024 'hello' %}" },
    });
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]));
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: "{% url 'shop:article' %}" },
    });
    await reported();
    files = { ...PROJECT_FILES, "/p/shop/urls.py": SHOP_URLS.replace("articles/<int:year>/<slug:slug>/", "articles/") };
    emitLocalIdeEvent({ type: "fsChanged", created: [], modified: ["/p/shop/urls.py"], removed: [] });
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]));
  });

  it("reports nothing when the inspection is off, and checks again when it is turned on", async () => {
    files = { ...PROJECT_FILES };
    const off = { "builtin:django-url-arguments": { enabled: false } };
    const inspections = { profile: "default", default: off, project: {}, ideProfiles: {}, projectProfiles: {} };
    useProject.setState({ settings: { inspections } as never });
    mount("{% url 'shop:article' %}");
    await wait(450);
    expect(diagnosticsFor(PATH)).toEqual([]);
    useProject.setState({ settings: null });
    await reported();
  });

  it("only applies to Django templates", () => {
    const ctx = {
      path: PATH,
      language: "django-html",
      doc: 1,
      readOnly: false,
      virtual: false,
      large: false,
    } as EditorDocContext;
    expect(urlArgumentInspectionExtension({ ...ctx, language: "python" } as EditorDocContext)).toEqual([]);
    expect(urlArgumentInspectionExtension({ ...ctx, virtual: true } as EditorDocContext)).toEqual([]);
    expect(urlArgumentInspectionExtension({ ...ctx, doc: -1 } as EditorDocContext)).toEqual([]);
  });
});

const complete = async (marked: string) => {
  const pos = marked.indexOf("|");
  const doc = marked.slice(0, pos) + marked.slice(pos + 1);
  const editor = EditorState.create({ doc });
  return djangoTemplateUrlArgumentCompletion(new CompletionContext(editor, pos, true));
};

describe("Django template URL argument completion", () => {
  beforeEach(() => {
    files = { ...PROJECT_FILES };
  });

  it("offers the route parameter names as keyword arguments after the quoted URL name", async () => {
    const result = await complete("{% url 'shop:article' | %}");
    const doc = "{% url 'shop:article'  %}";
    const pos = doc.indexOf("  %}") + 1;
    expect(result?.from).toBe(pos);
    expect(result?.to).toBe(pos);
    expect(result?.validFor).toEqual(/^\w*$/);
    expect(result?.options).toEqual([
      { label: "slug=", type: "property", boost: 10 },
      { label: "year=", type: "property", boost: 10 },
    ]);
    const partial = await complete("{% url 'shop:article' y| %}");
    expect(partial?.from).toBe("{% url 'shop:article' y %}".indexOf(" y ") + 1);
    expect(partial?.to).toBe(partial!.from + 1);
    expect(partial?.options.map((o) => o.label)).toEqual(["year="]);
    const afterKeyword = await complete("{% url 'shop:article' year=2024 | %}");
    expect(afterKeyword?.options.map((o) => o.label)).toEqual(["slug="]);
    const afterPositional = await complete("{% url 'shop:article' 2024 | %}");
    expect(afterPositional?.options.map((o) => o.label)).toEqual(["slug="]);
    expect(await complete("{% url 'shop:article' year=2024 slug='hello' | %}")).toBeNull();
    expect(await complete("{% url 'shop:article' 2024 'hello' | %}")).toBeNull();
    const trimmed = await complete("{%- url 'shop:article' y| -%}");
    expect(trimmed?.options.map((o) => o.label)).toEqual(["year="]);
  });

  it.each([
    "{% url 'shop:ar|' %}",
    "{% url 'shop:article' year=| %}",
    "{% url 'shop:article' year=20| %}",
    "{% url 'shop:article' '202| %}",
    "{% url 'shop:article' year='20|' %}",
    "{% url 'shop:article' 2024 as | %}",
    "{% url 'shop:article' 2024 as link| %}",
    "{% url 'shop:article' as| %}",
    "{% url 'shop:products' | %}",
    "{% url 'shop:missing' | %}",
    "{% url 'shop:article' %} |",
    "{% if 'shop:article' | %}",
    "{% comment %}{% url 'shop:article' | %}{% endcomment %}",
    "{% verbatim %}{% url 'shop:article' | %}{% endverbatim %}",
    "{# {% url 'shop:article' | %} #}",
  ])("does not complete %s", async (marked) => {
    expect(await complete(marked)).toBeNull();
  });

  it("does not complete once URL names are forgotten", async () => {
    files = {};
    forgetUrlNames();
    expect(await complete("{% url 'shop:article' | %}")).toBeNull();
  });

  it("attaches only to editable Django Template documents", () => {
    const doc = "{% url 'shop:article' year=2024 %}";
    const pos = doc.indexOf("year");
    const ctx = {
      doc: 1,
      path: PATH,
      language: "django-html",
      uiMode: null,
      readOnly: false,
      virtual: false,
    } as EditorDocContext;
    const sources = (overrides: Partial<EditorDocContext>) => {
      const editor = EditorState.create({
        doc,
        extensions: [djangoTemplateUrlArgumentCompletionExtension({ ...ctx, ...overrides })],
      });
      return editor.languageDataAt("openideaCompletion", pos);
    };
    expect(sources({})).toHaveLength(1);
    expect(typeof sources({})[0]).toBe("function");
    expect(sources({ language: "python" })).toEqual([]);
    expect(sources({ language: "html" })).toEqual([]);
    expect(sources({ readOnly: true })).toEqual([]);
    expect(sources({ virtual: true })).toEqual([]);
  });
});
