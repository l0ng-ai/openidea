import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EditorDocContext } from "@/editor/api";
import { diagnosticsFor } from "@/editor/lsp/diagnostics";
import { commands, emitLocalIdeEvent } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { unresolvedUrlNames, urlInspectionExtension } from "./urlInspections";
import { forgetUrlNames, parseUrls, resolveUrlIndex } from "./urls";

const PATH = "/p/app/templates/shop/list.html";
const SHOP = `app_name = "shop"
urlpatterns = [
    path("", views.product_list, name="products"),
    path("api/", include("shop.api.urls")),
]
`;
const API = `app_name = "api"
urlpatterns = [path("items/", views.items, name="item")]
`;
const SITE = `urlpatterns = [
    path("", include("shop.urls")),
    path("", home, name="home"),
]
`;

const shopIndex = () =>
  resolveUrlIndex([
    parseUrls("/p/site/urls.py", SITE),
    parseUrls("/p/shop/urls.py", SHOP),
    parseUrls("/p/shop/api/urls.py", API),
  ]);

describe("unresolvedUrlNames", () => {
  it("reports bare missing names only when the index is complete", () => {
    const index = shopIndex();
    expect(index.complete).toBe(true);
    const text = `{% url 'missing' %}\n{% url "home" %}\n{% url 'missing' as target %}`;
    const found = unresolvedUrlNames(PATH, text, index);
    expect(found.map((problem) => problem.name)).toEqual(["missing", "missing"]);
    const at = text.indexOf("missing");
    expect(found[0]).toEqual({ name: "missing", from: at, to: at + "missing".length });
    expect(found[1]!.from).toBe(text.lastIndexOf("missing"));
  });

  it("resolves exact names and reports names in known closed namespaces", () => {
    const index = shopIndex();
    expect(
      unresolvedUrlNames(PATH, `{% url 'home' %}{% url "shop:products" %}{% url 'shop:api:item' %}`, index),
    ).toEqual([]);
    expect(
      unresolvedUrlNames(PATH, `{% url 'shop:missing' %}\n{% url "shop:api:other" %}`, index).map((p) => p.name),
    ).toEqual(["shop:missing", "shop:api:other"]);
    // Unknown, empty and malformed namespaces are skipped.
    expect(
      unresolvedUrlNames(PATH, `{% url 'admin:index' %}{% url 'shp:products' %}{% url ':x' %}{% url 'shop:' %}`, index),
    ).toEqual([]);
  });

  it("leaves names alone under an open namespace, including nested ones", () => {
    const open = resolveUrlIndex([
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
      parseUrls("/p/shop/api/urls.py", API),
    ]);
    expect(open).toMatchObject({ openNamespaces: ["shop"], openBare: false });
    expect(
      unresolvedUrlNames(
        PATH,
        `{% url 'shop:missing' %}{% url 'shop:api:missing' %}{% url 'missing' %}{% url 'home:missing' %}`,
        open,
      ),
    ).toEqual([]);

    const nested = resolveUrlIndex([
      parseUrls(
        "/p/urls.py",
        `app_name = "shop"
api_patterns = [path("x/", include(router.urls)), path("y/", v, name="y")]
urlpatterns = [path("api/", include((api_patterns, "api"))), path("", v, name="products")]
`,
      ),
    ]);
    expect(nested).toMatchObject({ openNamespaces: ["shop:api"], openBare: false });
    expect(unresolvedUrlNames(PATH, `{% url 'shop:api:missing' %}`, nested)).toEqual([]);
    expect(unresolvedUrlNames(PATH, `{% url 'shop:missing' %}`, nested).map((p) => p.name)).toEqual(["shop:missing"]);
  });

  it("leaves bare names alone when bare names are open or a read failed", () => {
    const dynamic = resolveUrlIndex([
      parseUrls("/p/urls.py", `urlpatterns = [path("", home, name="home"), path("api/", include(router.urls))]`),
    ]);
    expect(dynamic).toMatchObject({ openBare: true, complete: false });
    expect(unresolvedUrlNames(PATH, `{% url 'missing' %}`, dynamic)).toEqual([]);
    const external = resolveUrlIndex([
      parseUrls(
        "/p/urls.py",
        `urlpatterns = [path("", home, name="home"), path("accounts/", include("django.contrib.auth.urls"))]`,
      ),
    ]);
    expect(external.openBare).toBe(true);
    expect(unresolvedUrlNames(PATH, `{% url 'missing' %}`, external)).toEqual([]);
    const failed = resolveUrlIndex(
      [parseUrls("/p/urls.py", `app_name = "shop"\nurlpatterns = [path("", v, name="products")]`)],
      [],
      true,
    );
    expect(failed).toMatchObject({ readFailed: true, complete: false });
    expect(failed.names.length).toBeGreaterThan(0);
    expect(unresolvedUrlNames(PATH, `{% url 'shop:missing' %}{% url 'missing' %}`, failed)).toEqual([]);
    expect(unresolvedUrlNames(PATH, `{% url 'missing' %}`, resolveUrlIndex([]))).toEqual([]);
  });

  it("leaves bare names alone when a pattern list calls another helper", () => {
    for (const urls of [
      `urlpatterns = [path("", home, name="home"), htmx_path("x/", v, name="missing")]`,
      `urlpatterns = [path("", home, name="home"), *crud_urls("item")]`,
      `urlpatterns = [path("", home, name="home")] + crud_urls("item")`,
      `urlpatterns = [path("", home, name="home")]\nurlpatterns += static("/m/") + crud_urls("item")`,
    ])
      expect(unresolvedUrlNames(PATH, `{% url 'missing' %}`, resolveUrlIndex([parseUrls("/p/urls.py", urls)]))).toEqual(
        [],
      );
  });

  it("reads past static files, whose patterns have no names", () => {
    for (const urls of [
      `urlpatterns = [path("", home, name="home")] + static(settings.MEDIA_URL, document_root=settings.MEDIA_ROOT)`,
      `urlpatterns = [\n    path("", home, name="home"),\n]\nif settings.DEBUG:\n    urlpatterns += static("/m/", document_root=ROOT)\n    urlpatterns += staticfiles_urlpatterns()\n`,
    ]) {
      const index = resolveUrlIndex([parseUrls("/p/urls.py", urls)]);
      expect(index.complete).toBe(true);
      expect(unresolvedUrlNames(PATH, `{% url 'missing' %}{% url 'home' %}`, index).map((p) => p.name)).toEqual([
        "missing",
      ]);
    }
  });

  it("skips empty, unclosed, filtered, dynamic and unusual names", () => {
    const index = shopIndex();
    for (const text of [
      `{% url '' %}`,
      `{% url "" %}`,
      `{% url 'missing %}`,
      `{% url 'missing`,
      `{% url 'bad name' %}`,
      `{% url 'bad|name' %}`,
      `{% url 'bad%}name' %}`,
      `{% url 'bad@name' %}`,
      `{% url view_name %}`,
      `{% url view_name|default:'filtered' %}`,
      `{% url 'missing'|lower %}`,
      `{% comment %}{% url 'missing' %}{% endcomment %}`,
      `{% verbatim %}{% url "missing" %}{% endverbatim %}`,
      `{# {% url 'missing' %} #}`,
    ])
      expect(unresolvedUrlNames(PATH, text, index)).toEqual([]);
  });
});

const findFilesNamed = vi.spyOn(commands, "findFilesNamed");
const fsReadText = vi.spyOn(commands, "fsReadText");
const ok = <T>(data: T) => Promise.resolve({ status: "ok" as const, data });
let files: Record<string, string> = {};
const views: EditorView[] = [];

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
    state: EditorState.create({ doc, extensions: [urlInspectionExtension(ctx)] }),
  });
  views.push(view);
  return view;
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("the URL inspection in the editor", () => {
  const reported = () => vi.waitFor(() => expect(diagnosticsFor(PATH)).toHaveLength(1));

  it("warns about an unresolved quoted URL name with its range and message", async () => {
    files = { "/p/wsgi.py": "", "/p/urls.py": `urlpatterns = [path("", home, name="home")]\n` };
    mount(`{% url 'missing' %}\n{% url 'home' %}`);
    await reported();
    expect(diagnosticsFor(PATH)).toMatchObject([
      {
        severity: "warning",
        source: "Django",
        message: "URL name 'missing' not found",
        range: { start: { line: 0, col: 8 }, end: { line: 0, col: 15 } },
      },
    ]);
  });

  it("reports nothing while the index is empty, then checks again when it is ready", async () => {
    mount(`{% url 'missing' %}`);
    await wait(450);
    expect(diagnosticsFor(PATH)).toEqual([]);
    files = { "/p/wsgi.py": "", "/p/urls.py": `urlpatterns = [path("", home, name="home")]\n` };
    emitLocalIdeEvent({ type: "indexState", indexing: false, files: 1, symbols: 0 });
    await reported();
  });

  it("rechecks when a urlconf changes or the URL index is forgotten", async () => {
    files = { "/p/wsgi.py": "", "/p/urls.py": `urlpatterns = [path("", home, name="home")]\n` };
    mount(`{% url 'missing' %}`);
    await reported();
    files = {
      "/p/wsgi.py": "",
      "/p/urls.py": `urlpatterns = [path("", home, name="home"), path("x/", v, name="missing")]\n`,
    };
    emitLocalIdeEvent({ type: "fsChanged", created: [], modified: ["/p/urls.py"], removed: [] });
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]));

    files = { "/p/wsgi.py": "", "/p/urls.py": `urlpatterns = [path("", home, name="home")]\n` };
    forgetUrlNames();
    await reported();
    files = {
      "/p/wsgi.py": "",
      "/p/urls.py": `urlpatterns = [path("", home, name="home"), path("x/", v, name="missing")]\n`,
    };
    forgetUrlNames();
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]));
  });

  it("rechecks when manage.py changes the module an include resolves to", async () => {
    files = {
      "/p/api/urls.py": `urlpatterns = [path("", v, name="other")]\n`,
      "/p/back/manage.py": "",
      "/p/back/api/urls.py": `urlpatterns = [path("", v, name="item")]\n`,
      "/p/back/site/settings.py": "",
      "/p/back/site/urls.py": `urlpatterns = [path("", include("api.urls", "v1"))]\n`,
    };
    mount(`{% url 'v1:other' %}`);
    await reported();
    delete files["/p/back/manage.py"];
    emitLocalIdeEvent({ type: "fsChanged", created: [], modified: [], removed: ["/p/back/manage.py"] });
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]));
  });

  it("reports nothing when the root URLconf is not a urls.py file", async () => {
    files = {
      "/p/config/wsgi.py": "",
      "/p/config/urls/__init__.py": `urlpatterns = [path("", home, name="missing")]\n`,
      "/p/shop/urls.py": `urlpatterns = [path("", v, name="products")]\n`,
    };
    mount(`{% url 'missing' %}`);
    await wait(450);
    expect(diagnosticsFor(PATH)).toEqual([]);
  });

  it("rechecks after an edit", async () => {
    files = { "/p/wsgi.py": "", "/p/urls.py": `urlpatterns = [path("", home, name="home")]\n` };
    const view = mount(`{% url 'missing' %}`);
    await reported();
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: `{% url 'home' %}` } });
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]));
  });

  it("reports nothing when the inspection is off, and checks again when it is turned on", async () => {
    files = { "/p/wsgi.py": "", "/p/urls.py": `urlpatterns = [path("", home, name="home")]\n` };
    const off = { "builtin:django-unresolved-url": { enabled: false } };
    const inspections = { profile: "default", default: off, project: {}, ideProfiles: {}, projectProfiles: {} };
    useProject.setState({ settings: { inspections } as never });
    mount(`{% url 'missing' %}`);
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
    expect(urlInspectionExtension({ ...ctx, language: "python" } as EditorDocContext)).toEqual([]);
    expect(urlInspectionExtension({ ...ctx, virtual: true } as EditorDocContext)).toEqual([]);
    expect(urlInspectionExtension({ ...ctx, doc: -1 } as EditorDocContext)).toEqual([]);
  });
});
