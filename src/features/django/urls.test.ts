import { CompletionContext } from "@codemirror/autocomplete";
import { EditorState } from "@codemirror/state";
import { beforeEach, describe, expect, it, vi } from "vitest";

const ok = <T>(data: T) => Promise.resolve({ status: "ok" as const, data });
const ipc = vi.hoisted(() => ({
  files: {} as Record<string, string>,
  unreadable: new Set<string>(),
  invalidate: vi.fn(),
}));
vi.mock("@/editor/navigationProviders", () => ({ invalidateNavigationProviders: ipc.invalidate }));
vi.mock("@/platform/ipc", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  commands: {
    findFilesNamed: (name: string) => ok(Object.keys(ipc.files).filter((p) => p.endsWith(`/${name}`))),
    fsReadText: (path: string) =>
      ipc.unreadable.has(path) ? Promise.reject(new Error("unreadable")) : ok(ipc.files[path] ?? ""),
  },
}));

const {
  forgetUrlNames,
  onUrlNamesForgotten,
  parseUrls,
  projectUrlIndex,
  projectUrlNames,
  resolveUrlIndex,
  resolveUrlNames,
  urlCompletion,
  urlNameAt,
  urlNavigation,
} = await import("./urls");

const SHOP = `from django.urls import include, path

app_name = "shop"

urlpatterns = [
    path("", views.product_list, name="products"),
    path("products/<slug:slug>/", views.product_detail, name='product'),
    # path("old/", views.old, name="old"),
    path("api/", include("shop.api.urls")),
]
special = Product.objects.filter(name="not-a-url")
`;
const API = `app_name = "api"
urlpatterns = [path("items/", views.items, name="item")]
`;
const ROOT = `urlpatterns = [
    path("", include("shop.urls")),
    path("v2/", include("shop.urls", namespace="shop-v2")),
    path("blog/", include(("blog.urls", "blog"))),
    path("", home, name="home"),
]
`;
const BLOG = `urlpatterns = [path("", index, name="index")]\n`;

const names = (files: Record<string, string>, manageDirs?: string[]) =>
  resolveUrlNames(
    Object.entries(files).map(([p, t]) => parseUrls(p, t)),
    manageDirs,
  )
    .map((u) => u.name)
    .sort();

beforeEach(() => {
  forgetUrlNames();
  ipc.unreadable.clear();
  ipc.invalidate.mockClear();
});

const index = (files: Record<string, string>, manageDirs?: string[]) =>
  resolveUrlIndex(
    Object.entries(files).map(([p, t]) => parseUrls(p, t)),
    manageDirs,
  );

describe("URL names", () => {
  it("reads named patterns: not comments, not other calls' name=", () => {
    const shop = parseUrls("/p/shop/urls.py", SHOP);
    expect(shop.app).toBe("shop");
    expect(shop.names).toEqual([
      {
        name: "products",
        range: { start: { line: 5, col: 39 }, end: { line: 5, col: 47 } },
        params: { args: [], defaults: [] },
      },
      {
        name: "product",
        range: { start: { line: 6, col: 62 }, end: { line: 6, col: 69 } },
        params: {
          args: [{ name: "slug", pattern: "[-a-zA-Z0-9_]+", optional: false }],
          defaults: [],
        },
      },
    ]);
    expect(shop.includes).toEqual([{ module: "shop.api.urls", namespace: null, app: null }]);
  });

  it("nests namespaces along includes", () => {
    expect(names({ "/p/shop/urls.py": SHOP, "/p/shop/api/urls.py": API })).toEqual([
      "shop:api:item",
      "shop:product",
      "shop:products",
    ]);
    // From the root URLconf: app namespace, instance namespace, the tuple form, and none.
    expect(
      names({ "/p/site/urls.py": ROOT, "/p/shop/urls.py": SHOP, "/p/shop/api/urls.py": API, "/p/blog/urls.py": BLOG }),
    ).toEqual([
      "blog:index",
      "home",
      "shop-v2:api:item",
      "shop-v2:product",
      "shop-v2:products",
      "shop:api:item",
      "shop:product",
      "shop:products",
    ]);
  });

  it("reads names and namespaces given by position", () => {
    const { names: found } = parseUrls(
      "/p/shop/urls.py",
      `urlpatterns = [
    path("list/", views.items, {}, "list"),
    re_path(r"^r/$", views.r, None, r"r"),
    path("kw/", views.kw, {"name": "not-this"}, name="kw"),
    path("fn/", lambda request, pk, slug: HttpResponse(), name="fn"),
    path("none/", views.none, {"a": "b"}),
    path("var/", views.var, {}, NAME),
    path(*COMMON, {}, "x", "not-this-either"),
]
`,
    );
    expect(found).toEqual([
      {
        name: "list",
        range: { start: { line: 1, col: 36 }, end: { line: 1, col: 40 } },
        params: { args: [], defaults: [] },
      },
      {
        name: "r",
        range: { start: { line: 2, col: 38 }, end: { line: 2, col: 39 } },
        params: { args: [], defaults: [] },
      },
      {
        name: "kw",
        range: { start: { line: 3, col: 54 }, end: { line: 3, col: 56 } },
        params: { args: [], defaults: ["name"] },
      },
      {
        name: "fn",
        range: { start: { line: 4, col: 64 }, end: { line: 4, col: 66 } },
        params: null,
      },
    ]);
    expect(
      names({
        "/p/site/urls.py": `urlpatterns = [
    path("a/", include("shop.urls", "first")),
    path("b/", include(("blog.urls", "blog"), "second")),
]
`,
        "/p/shop/urls.py": `app_name = "shop"\nurlpatterns = [path("", v, {}, "list")]\n`,
        "/p/blog/urls.py": BLOG,
      }),
    ).toEqual(["blog:index", "first:list", "second:index", "shop:list"]);
  });

  it("puts the names of a pattern list under the namespace it is included with", () => {
    const text = `urlpatterns = [
    path("a/", include(([path("c", v, name="d"), path("e", v, name="e")], "ns"))),
    path("b/", include(([path("f", v, name="f")], "app"), namespace="inst")),
    path("p/", include([path("g", v, name="g")])),
    path("h/", v, name="h"),
]
`;
    expect(names({ "/p/urls.py": text })).toEqual(["app:f", "g", "h", "inst:f", "ns:d", "ns:e"]);
    const d = parseUrls("/p/urls.py", text).names.find((n) => n.name === "ns:d")!;
    expect(d.range).toEqual({ start: { line: 1, col: 44 }, end: { line: 1, col: 45 } });
  });

  it("follows pattern lists kept in variables", () => {
    const api = `api_patterns: list = [path("i/", v, name="item"), path("s/", include("shop.urls"))]\n`;
    const shop = `app_name = "shop"\nurlpatterns = [path("", v, name="list")]\n`;
    expect(
      names({
        "/p/site/urls.py": `${api}api_patterns += [path("x/", v, name="extra")]
urlpatterns = [path("api/", include((api_patterns, "api"))), path("", v, name="home")]
`,
        "/p/shop/urls.py": shop,
      }),
    ).toEqual(["api:extra", "api:item", "api:shop:list", "home"]);
    // One list in another, and a list also used without a namespace.
    expect(
      names({
        "/p/urls.py": `inner = [path("i/", v, name="item")]
outer = [path("in/", include((inner, "in"))), path("o/", v, name="o")]
urlpatterns = outer + [path("v1/", include((outer, "v1")))]
`,
      }),
    ).toEqual(["in:item", "o", "v1:in:item", "v1:o"]);
    // Included without a namespace, or with one that is no literal; a list that includes itself.
    expect(
      names({
        "/p/urls.py": `a = [path("", v, name="a")]
b = [path("", v, name="b")]
urlpatterns = [path("a/", include(a)), path("b/", include((b, NAME)))]
`,
      }),
    ).toEqual(["a", "b"]);
    // `+=` extends the list that is already included.
    const grown = `a = [path("", v, name="a")]
urlpatterns = [path("", include((a, "x")))]
a += [path("", v, name="late")]
`;
    expect(names({ "/p/urls.py": grown })).toEqual(["x:a", "x:late"]);
    // Only included by itself.
    const loop = `loop = [path("", v, name="a")]\nloop += [path("", include((loop, "x")))]\n`;
    expect(names({ "/p/urls.py": loop })).toEqual(["a"]);
  });

  it("leaves the names bare when it is not certain which list is included", () => {
    const use = `urlpatterns = [path("", include((a, "x")))]\n`;
    const list = (name: string) => `a = [path("", v, name="${name}")]\n`;
    const bare = (text: string) => names({ "/p/urls.py": text });
    expect(bare(`${list("one")}${use}${list("two")}`)).toEqual(["one", "two"]);
    expect(bare(`${list("one")}a = build()\n${use}`)).toEqual(["one"]);
    expect(bare(`if A:\n    ${list("one")}else:\n    ${list("two")}${use}`)).toEqual(["one", "two"]);
    expect(bare(`${list("one")}def f(a):\n    return include((a, "x"))\n`)).toEqual(["one"]);
    const local = `def f():\n    """Doc.\n"""\n    return include((a, "x"))\n`;
    expect(bare(list("one") + local)).toEqual(["one"]);
    expect(bare(`${list("one")}if A:\n    def f():\n        return include((a, "x"))\n`)).toEqual(["one"]);
    expect(bare(`class A:\n    def f(self):\n        ${list("one")}        return include((a, "x"))\n`)).toEqual([
      "one",
    ]);
    expect(bare(`${list("one")}s = schema(\n    a=[path("", v, name="two")],\n)\n${use}`)).toEqual(["one", "two"]);
  });

  it("stays bounded when lists or modules include each other many times", () => {
    const all = [...Array(12).keys()];
    const lists = all.map((i) => `l${i} = [path("", v, name="n${i}"), ${all.map((j) => `include((l${j}, "s${j}"))`)}]`);
    const start = `urlpatterns = [include((l0, "top"))]\n`;
    const found = names({ "/p/urls.py": start + lists.join("\n") });
    expect(found).toContain("top:n0");
    expect(found.length).toBeLessThanOrEqual(12 * 20);
    const modules = all.map((i) => [
      `/p/m${i}/urls.py`,
      `urlpatterns = [path("", v, name="n${i}"), ${all.map((j) => `include("m${j}.urls", "s${j}")`)}]`,
    ]);
    const site = ["/p/site/urls.py", `urlpatterns = [include("m0.urls", "top")]`];
    const inModules = names(Object.fromEntries([site, ...modules]));
    expect(inModules).toContain("top:n0");
    expect(inModules.length).toBeLessThanOrEqual(12 * 20);
  });

  it("keeps the names under many levels of includes, and those with many equal ways", () => {
    const deep: Record<string, string> = { "/p/m0/urls.py": `urlpatterns = [path("", v, name="leaf")]` };
    for (let i = 1; i <= 12; i++)
      deep[`/p/m${i}/urls.py`] =
        `urlpatterns = [${[1, 2, 3].map((k) => `include(("m${i - 1}.urls", "a${k}"), namespace="n${k}")`)}]`;
    expect(names(deep)).toHaveLength(20);
    const plain = Array.from({ length: 30 }, () => `include("health.urls")`);
    expect(
      names({
        "/p/health/urls.py": `urlpatterns = [path("", v, name="ping")]`,
        "/p/mid/urls.py": `urlpatterns = [include("health.urls", "d")]`,
        "/p/site/urls.py": `urlpatterns = [${plain}, include("mid.urls", "deep")]`,
      }),
    ).toEqual(["deep:d:ping", "ping"]);
  });

  it("includes the module Python would import when several end the same way", () => {
    const leaf = (name: string) => `urlpatterns = [path("", v, name="${name}")]\n`;
    const include = (module: string) => `urlpatterns = [path("", include("${module}", namespace="v1"))]\n`;
    const files = { "/p/shop/api/urls.py": leaf("a"), "/p/api/urls.py": leaf("b") };
    expect(names({ ...files, "/p/site/urls.py": include("api.urls") }, ["/p"])).toEqual(["a", "v1:b"]);
    expect(names({ ...files, "/p/site/urls.py": include("shop.api.urls") })).toEqual(["b", "v1:a"]);
    expect(names({ "/p/shop/api/urls.py": include("api.urls"), "/p/api/urls.py": leaf("b") }, ["/p"])).toEqual([
      "v1:b",
    ]);
    // Two that wrap an installed app of the same name, and two that include each other.
    const wrap = (name: string) => `urlpatterns = [path("", v, name="${name}"), include("allauth.urls")]`;
    expect(names({ "/p/x/allauth/urls.py": wrap("o"), "/p/y/allauth/urls.py": wrap("u") })).toContain("o");
    const other = (app: string, to: string) =>
      `app_name = "${app}"\nurlpatterns = [path("", v, name="n"), include("${to}.urls")]`;
    const pair = { "/p/a/urls.py": other("a", "b"), "/p/b/urls.py": other("b", "a") };
    expect(names(pair)).toEqual(["a:n", "b:n"]);
    expect(names({ ...pair, "/p/site/urls.py": `urlpatterns = [include("a.urls")]` })).toEqual(["a:b:n", "a:n"]);
    // Two projects in one repository.
    const two = { "/p/one/api/urls.py": leaf("a"), "/p/two/api/urls.py": leaf("b") };
    expect(names({ ...two, "/p/two/site/urls.py": include("api.urls") }, ["/p/one", "/p/two"])).toEqual(["a", "v1:b"]);
    // The folder with manage.py, not a package folder in it nor the repository's root.
    const nested = {
      "/p/api/urls.py": leaf("root"),
      "/p/back/apps/api/urls.py": leaf("package"),
      "/p/back/api/urls.py": leaf("project"),
      "/p/back/apps/users/urls.py": include("api.urls"),
    };
    expect(names(nested, ["/p/back"])).toEqual(["package", "root", "v1:project"]);
    expect(names(nested, ["/p", "/p/back"])).toEqual(["package", "root", "v1:project"]);
    // A source root beside the including file.
    expect(names({ "/p/src/api/urls.py": leaf("a"), "/p/site/urls.py": include("api.urls") })).toEqual(["v1:a"]);
  });

  it("reads an annotated app_name", () => {
    expect(parseUrls("/p/urls.py", `app_name: str = "shop"\n`).app).toBe("shop");
    expect(parseUrls("/p/urls.py", `app_name: Final[str] = 'shop'\n`).app).toBe("shop");
    expect(parseUrls("/p/urls.py", `app_name: str\nother = "shop"\n`).app).toBeNull();
    expect(parseUrls("/p/urls.py", `app_name_old: str = "shop"\n`).app).toBeNull();
  });

  it("finds the name in reverse() and the like, also when the call starts a line above", () => {
    const line = `    return redirect("shop:product", slug=p.slug) or reverse_lazy('home')`;
    expect(urlNameAt(line, line.indexOf("shop:") + 3)).toEqual({ name: "shop:product", from: 21, to: 33 });
    expect(urlNameAt(line, line.indexOf("home"))).toMatchObject({ name: "home" });
    const split = `url = reverse(\n    "shop:product",\n)`;
    expect(urlNameAt(split, split.indexOf("product"))).toMatchObject({ name: "shop:product" });
    expect(urlNameAt(`render(request, "shop/list.html")`, 20)).toBeNull();
    expect(urlNameAt(`reverse("a", args=["b"])`, 20)).toBeNull();
  });

  it("finds the name given by keyword", () => {
    const at = (text: string, part = "shop:") => urlNameAt(text, text.indexOf(part) + 1)?.name;
    expect(at(`reverse(viewname="shop:product", args=[1])`)).toBe("shop:product");
    expect(at(`reverse_lazy(viewname = 'shop:product')`)).toBe("shop:product");
    expect(at(`redirect(to="shop:product")`)).toBe("shop:product");
    expect(at(`resolve_url(\n    to="shop:product",\n)`)).toBe("shop:product");
    // Other keywords, also those of the other functions, aren't the name.
    expect(at(`redirect(viewname="shop:product")`)).toBeUndefined();
    expect(at(`reverse(to="shop:product")`)).toBeUndefined();
    expect(at(`reverse(urlconf="shop:urls")`)).toBeUndefined();
    expect(at(`reverse(viewname == "shop:product")`)).toBeUndefined();
    expect(at(`send(to="shop:product")`)).toBeUndefined();
  });

  it("navigates to the pattern and completes the names", async () => {
    ipc.files = { "/p/shop/urls.py": SHOP };
    const text = `x = 1\nurl = reverse(\n    "shop:product")`;
    const match = await urlNavigation(text.slice(4), 4, text.indexOf("product"));
    expect(match).toMatchObject({
      from: text.indexOf("shop:"),
      targets: [{ path: "/p/shop/urls.py", name: "shop:product" }],
    });
    const state = EditorState.create({ doc: `reverse("shop:pr` });
    const result = await urlCompletion(new CompletionContext(state, state.doc.length, true));
    expect(result?.from).toBe(9);
    expect(result?.options.map((o) => o.label)).toEqual(["shop:products", "shop:product"]);
    const keyword = EditorState.create({ doc: `redirect(to="shop:pr` });
    const byKeyword = await urlCompletion(new CompletionContext(keyword, keyword.doc.length, true));
    expect(byKeyword).toMatchObject({ from: 13, options: result!.options });
  });

  it("finds the folders with manage.py", async () => {
    ipc.files = {
      "/p/api/urls.py": `urlpatterns = [path("", v, name="other")]`,
      "/p/back/manage.py": "",
      "/p/back/api/urls.py": `urlpatterns = [path("", v, name="item")]`,
      "/p/back/site/urls.py": `urlpatterns = [path("", include("api.urls", "v1"))]`,
    };
    expect((await projectUrlNames()).map((u) => u.name).sort()).toEqual(["other", "v1:item"]);
  });

  it("asks the index again when it had no urls.py yet, and drops navigation's hits when names change", async () => {
    ipc.files = {};
    expect(await projectUrlNames()).toEqual([]);
    await Promise.resolve();
    ipc.files = { "/p/shop/urls.py": SHOP };
    expect((await projectUrlNames()).map((u) => u.name)).toContain("shop:product");
    forgetUrlNames();
    expect(ipc.invalidate).toHaveBeenCalled();
  });

  it("leaves navigation alone when no URL name was read", () => {
    forgetUrlNames();
    expect(ipc.invalidate).not.toHaveBeenCalled();
  });
});

describe("URL index completeness", () => {
  const site = (urlpatterns: string) => ({
    "/p/site/urls.py": `urlpatterns = [\n${urlpatterns}\n]\n`,
    "/p/shop/urls.py": SHOP,
    "/p/shop/api/urls.py": API,
    "/p/blog/urls.py": BLOG,
  });

  it("is complete for a project whose modules and pattern lists are read statically", () => {
    const full = index({
      "/p/site/urls.py": ROOT,
      "/p/shop/urls.py": SHOP,
      "/p/shop/api/urls.py": API,
      "/p/blog/urls.py": BLOG,
    });
    expect(full).toMatchObject({ openBare: false, openNamespaces: [], readFailed: false, complete: true });
    expect(full.names.map((u) => u.name)).toContain("shop:api:item");
    // Several plain list assignments and `+=` with list literals stay static.
    const grown = index({
      "/p/site/urls.py": `urlpatterns = [path("", home, name="home")]
urlpatterns += [path("about/", about, name="about")]
`,
    });
    expect(grown).toMatchObject({ openBare: false, openNamespaces: [], complete: true });
    expect(grown.names.map((u) => u.name).sort()).toEqual(["about", "home"]);
  });

  it("marks external includes open under their namespace, or bare without one", () => {
    const bare = index(
      site(`    path("accounts/", include("django.contrib.auth.urls")),
    path("login/", include("allauth.urls")),
    path("", home, name="home"),`),
    );
    expect(bare).toMatchObject({ openBare: true, openNamespaces: [], readFailed: false, complete: false });
    expect(bare.names.map((u) => u.name)).toContain("home");
    const named = index(
      site(`    path("accounts/", include("django.contrib.auth.urls", namespace="account")),
    path("", home, name="home"),`),
    );
    expect(named).toMatchObject({ openBare: false, openNamespaces: ["account"], complete: false });
    // The namespace around the pattern list holding the external include applies.
    const within = index({
      "/p/site/urls.py": `extra = [path("", include("allauth.urls"))]
urlpatterns = [path("accounts/", include((extra, "accounts"))), path("", home, name="home")]
`,
    });
    expect(within).toMatchObject({ openBare: false, openNamespaces: ["accounts"], complete: false });
    expect(within.names.map((u) => u.name)).toContain("home");
  });

  it("marks dynamic includes and names open in their enclosing namespace or bare", () => {
    for (const include of ["router.urls", "variable", "get_patterns()"]) {
      const dynamic = index(site(`    path("api/", include(${include})),\n    path("", home, name="home"),`));
      expect(dynamic).toMatchObject({ openBare: true, openNamespaces: [], complete: false });
      expect(dynamic.names.map((u) => u.name)).toContain("home");
    }
    const named = index(site(`    path("x/", v, name=NAME),\n    path("", home, name="home"),`));
    expect(named).toMatchObject({ openBare: true, openNamespaces: [], complete: false });
    expect(named.names.map((u) => u.name)).toContain("home");
    const starred = index(site(`    path("x/", *ARGS),\n    path("", home, name="home"),`));
    expect(starred).toMatchObject({ openBare: true, openNamespaces: [], complete: false });
    expect(starred.names.map((u) => u.name)).toContain("home");
    const nested = index({
      "/p/urls.py": `api_patterns = [path("x/", v, name=NAME), path("y/", v, name="y")]
urlpatterns = [path("api/", include((api_patterns, "api"))), path("", home, name="home")]
`,
    });
    expect(nested).toMatchObject({ openBare: false, openNamespaces: ["api"], complete: false });
    expect(nested.names.map((u) => u.name).sort()).toEqual(["api:y", "home"]);
    const dynamicInList = index({
      "/p/urls.py": `api_patterns = [path("", include(router.urls)), path("", v, name="item")]
urlpatterns = [path("api/", include((api_patterns, "api")))]
`,
    });
    expect(dynamicInList).toMatchObject({ openBare: false, openNamespaces: ["api"], complete: false });
    expect(dynamicInList.names.map((u) => u.name)).toEqual(["api:item"]);
  });

  it("marks pattern lists and urlpatterns built by code open", () => {
    const grown = index({
      "/p/urls.py": `api_patterns = [path("", v, name="item")]
api_patterns += [*extra]
urlpatterns = [path("api/", include((api_patterns, "api")))]
`,
    });
    expect(grown).toMatchObject({ openBare: false, openNamespaces: ["api"], complete: false });
    const built = index({
      "/p/urls.py": `api_patterns = build()
urlpatterns = [path("api/", include((api_patterns, "api")))]
`,
    });
    expect(built).toMatchObject({ openBare: false, openNamespaces: ["api"], complete: false });
    for (const urlpatterns of [
      `urlpatterns = build()`,
      `urlpatterns = patterns + [path("", home, name="home")]`,
      `urlpatterns = [*patterns, path("", home, name="home")]`,
      `urlpatterns = [path("", home, name="home") for x in patterns]`,
      `urlpatterns = []\nurlpatterns += router.urls`,
      `urlpatterns = []\nurlpatterns.append(path("", home, name="home"))`,
      `urlpatterns = []\nurlpatterns[0] = path("", home, name="home")`,
    ]) {
      const dynamic = index({ "/p/urls.py": urlpatterns });
      expect(dynamic).toMatchObject({ openBare: true, complete: false });
    }
  });

  it("marks read failures incomplete and keeps the readable names", async () => {
    ipc.files = {
      "/p/site/wsgi.py": "",
      "/p/site/urls.py": ROOT,
      "/p/shop/urls.py": SHOP,
      "/p/shop/api/urls.py": API,
      "/p/blog/urls.py": BLOG,
    };
    ipc.unreadable.add("/p/shop/api/urls.py");
    const partial = await projectUrlIndex();
    expect(partial).toMatchObject({ readFailed: true, complete: false });
    expect(partial.names.map((u) => u.name)).toContain("shop:product");
    expect(partial.names.map((u) => u.name)).not.toContain("shop:api:item");
    forgetUrlNames();
    ipc.unreadable.clear();
    const full = await projectUrlIndex();
    expect(full).toMatchObject({ readFailed: false, complete: true });
    expect(full.names.map((u) => u.name)).toContain("shop:api:item");

    ipc.files = { "/p/home/wsgi.py": "", "/p/home/urls.py": `urlpatterns = [path("", home, name="home")]\n` };
    ipc.unreadable.add("/p/home/urls.py");
    forgetUrlNames();
    const failed = await projectUrlIndex();
    expect(failed).toMatchObject({ names: [], readFailed: true, complete: false });
    await Promise.resolve();
    ipc.unreadable.clear();
    const retried = await projectUrlIndex();
    expect(retried).toMatchObject({ readFailed: false, complete: true });
    expect(retried.names.map((u) => u.name)).toEqual(["home"]);
  });

  it("notifies when URL names are forgotten", () => {
    const heard = vi.fn();
    const off = onUrlNamesForgotten(heard);
    forgetUrlNames();
    expect(heard).toHaveBeenCalledTimes(1);
    off();
    forgetUrlNames();
    expect(heard).toHaveBeenCalledTimes(1);
  });
});
