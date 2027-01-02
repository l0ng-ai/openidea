// @vitest-environment node
import { describe, expect, it } from "vitest";
import { regexPath } from "./django";
import { pythonRoutes } from "./routes";

/** `url module.handler line` of each Django route of a project, by file. */
const routes = (files: Record<string, string>) =>
  pythonRoutes(Object.entries(files).map(([rel, text]) => ({ path: `/p/${rel}`, rel, text }))).map((r) => {
    expect([r.framework, r.method]).toEqual(["Django", "*"]);
    return `${r.url} ${r.module}.${r.handler} ${r.rel}:${r.line + 1}`;
  });
const urls = (files: Record<string, string>) => routes(files).map((r) => r.split(" ")[0]);

const SETTINGS = { "config/settings.py": `ROOT_URLCONF = "config.urls"\n` };
/** The URLs of a root URLconf with these entries in `urlpatterns`. */
const entries = (...list: string[]) =>
  urls({ ...SETTINGS, "config/urls.py": `from django.urls import *\nurlpatterns = [${list.join(", ")}]\n` });

describe("djangoRoutes", () => {
  it("follows includes from ROOT_URLCONF and names the views", () => {
    expect(
      routes({
        ...SETTINGS,
        "config/urls.py": `from django.contrib import admin
from django.urls import include, path
from shop import urls as shop_urls
from . import views

urlpatterns = [
    path("admin/", admin.site.urls),
    path("", views.home, name="home"),
    # path("old/", views.home),
    path("shop/", include("shop.urls", namespace="s")),
    path("store/", include(shop_urls)),
    path("api/v1/", include(("shop.api.urls", "api"), namespace="v1")),
    path("health/", include("health_check.urls")),
]
`,
        "shop/urls.py": `from django.urls import path
from .views import ItemView, index as home

app_name = "shop"
urlpatterns = [
    path("", home),
    path("<int:pk>/", ItemView.as_view(), name="item"),
]
`,
        "shop/api/urls.py": `from django.urls import path
from ..views import checkout
urlpatterns = [path("orders/<str:id>", checkout)]
`,
        // Nothing includes it, so no URL leads there.
        "shop/old_urls.py": `from django.urls import path\nurlpatterns = [path("dead/", x)]\n`,
      }),
    ).toEqual([
      "/ config.views.home config/urls.py:8",
      "/shop/ shop.views.index shop/urls.py:6",
      "/shop/{pk}/ shop.views.ItemView shop/urls.py:7",
      "/store/ shop.views.index shop/urls.py:6",
      "/store/{pk}/ shop.views.ItemView shop/urls.py:7",
      "/api/v1/orders/{id} shop.views.checkout shop/api/urls.py:3",
    ]);
  });

  it("starts at the URLconfs nothing includes when no settings name one", () => {
    const app = `from django.urls import path\nurlpatterns = [path("list/", v)]\n`;
    const files = {
      "proj/urls.py": `from django.urls import include, path\nurlpatterns = [path("app/", include("app.urls"))]\n`,
      "app/urls.py": app,
      "lib/urls.py": app.replace("list", "lib"),
    };
    expect(urls(files)).toEqual(["/app/list/", "/lib/"]);
    // A prefix only known at runtime leaves the included routes out, not at the root.
    const runtime = files["proj/urls.py"].replace(`"app/"`, `f"{BASE}/"`);
    expect(urls({ ...files, "proj/urls.py": runtime })).toEqual(["/lib/"]);
    // Settings read from the environment say nothing either.
    expect(urls({ ...files, "proj/settings.py": `ROOT_URLCONF = env("URLS")\n` })).toEqual(["/app/list/", "/lib/"]);
  });

  it("takes the URLconf of the project that includes it, of several with the same module name", () => {
    const site = (name: string) => ({
      [`${name}/config/settings.py`]: `class Base(Configuration):\n    ROOT_URLCONF = "config.urls"\n`,
      [`${name}/config/urls.py`]: `urlpatterns = [path("${name}/", include("api.urls"))]\n`,
      [`${name}/api/urls.py`]: `urlpatterns = [path("of-${name}/", v)]\n`,
    });
    expect(urls({ ...site("a"), ...site("b") })).toEqual(["/a/of-a/", "/b/of-b/"]);
  });

  it("reads every way a list of patterns is put together", () => {
    expect(
      urls({
        ...SETTINGS,
        "config/urls.py": `from django.urls import include, path, path as p
from django.conf.urls.i18n import i18n_patterns
from rest_framework.urlpatterns import format_suffix_patterns
from . import extra
from .extra import more, urlpatterns as extra_patterns

API = "api/"
local: list[URLPattern] = [
    p("local/", v),
]

urlpatterns = [
    path(API, include(local)),
    path("tuple/", include((local, "app"))),
    path("inline", include([path("/a/", v), path("<path:rest>", v)])),
    path("name/", include(more)),
    path("dotted/", include(extra.more)),
    *extra_patterns,
] + format_suffix_patterns([path("suffix/", v)]) + static("/media/", document_root="x")

if settings.DEBUG:
    urlpatterns += [path("debug/", v)]
urlpatterns.append(path("appended/", v))
urlpatterns.extend((path("extended/", v),))
urlpatterns += i18n_patterns(path("about/", v))
urlpatterns += i18n_patterns(path("plain/", v), prefix_default_language=False)
urlpatterns = format_suffix_patterns(urlpatterns)
`,
        "config/extra.py": `from django.urls import path
more = (path("more/", v),)
urlpatterns = [path("extra/", v)]
`,
      }),
    ).toEqual([
      "/api/local/",
      "/tuple/local/",
      "/inline/a/",
      "/inline{rest}",
      "/name/more/",
      "/dotted/more/",
      "/extra/",
      "/suffix/",
      "/debug/",
      "/appended/",
      "/extended/",
      "/{language_code}/about/",
      "/plain/",
    ]);
  });

  it("joins the parts as Django does and leaves out what only runs know", () => {
    expect(entries(`path("a", include([path("b/", v)]))`, `path("/c/", v)`)).toEqual(["/ab/", "//c/"]);
    expect(entries(`path(f"{x}/", v)`, `path("a/" + b, v)`, `path(settings.X, v)`, `path("ok/", v)`)).toEqual(["/ok/"]);
    expect(entries(`path("r/", include(router.urls))`, `path("n/", ([path("x/", v)], "a", "b"))`)).toEqual([]);
    expect(entries(`path(route="kw/<uuid:pk>/", view=v, name="kw")`, `path("no-view/")`)).toEqual(["/kw/{pk}/"]);
  });

  it("knows what urlpatterns holds when it is assigned again or imported", () => {
    const root = (code: string, more: Record<string, string> = {}) =>
      urls({ ...SETTINGS, "config/urls.py": code, "config/base.py": `urlpatterns = [path("base/", v)]\n`, ...more });
    const items = `urlpatterns = [path("items/", v)]\n`;
    expect(root(`${items}urlpatterns = [path("app/", include(urlpatterns))]\n`)).toEqual(["/app/items/"]);
    expect(root(`${items}urlpatterns = [path("new/", v)]\n`)).toEqual(["/new/"]);
    expect(root(`${items}if X:\n    urlpatterns = [path("debug/", v), *urlpatterns]\n`)).toEqual([
      "/items/",
      "/debug/",
    ]);
    expect(root(`${items}urlpatterns.insert(0, path("first/", v))\n`)).toEqual(["/items/", "/first/"]);
    expect(root(`a = [path("a/", v)]\nurlpatterns = a + [path("b/", v)] if A + B else [path("c/", v)]\n`)).toEqual([
      "/a/",
      "/b/",
      "/c/",
    ]);
    const added = `urlpatterns += [path("debug/", v)]\n`;
    expect(root(`from config.base import urlpatterns\n${added}`)).toEqual(["/base/", "/debug/"]);
    expect(root(`from .base import *\n${added}`)).toEqual(["/base/", "/debug/"]);
    expect(root(`from .base import *\n`, { "config/base.py": `from .urls import *\n` })).toEqual([]);
    expect(root(`urlpatterns = \\\n    [path("a/", v)] + \\\n    [path("b/", v)]\n`)).toEqual(["/a/", "/b/"]);
  });

  it("reads long and repeatedly changed lists quickly", () => {
    const more = Array.from({ length: 40 }, (_, i) => `if F:\n    urlpatterns = urlpatterns + [path("${i}/", v)]\n`);
    const old = `    # path("old/", v),\n`.repeat(4000);
    const started = performance.now();
    expect(
      urls({ ...SETTINGS, "config/urls.py": `urlpatterns = [\n    path("a/", v),\n${old}]\n${more.join("")}` }),
    ).toHaveLength(41);
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it("knows the modules of a project folder that is the package itself", () => {
    const list = `from django.urls import path\nurlpatterns = [path("list/", v)]\n`;
    const sources = (root: string) => [
      { path: "/w/mysite/settings.py", rel: "settings.py", text: `ROOT_URLCONF = "mysite.urls"\n` },
      { path: "/w/mysite/urls.py", rel: "urls.py", text: root },
      { path: "/w/mysite/blog/urls.py", rel: "blog/urls.py", text: list },
    ];
    for (const root of [
      `urlpatterns = [path("blog/", include("mysite.blog.urls"))]\n`,
      `from .blog import urls as blog\nurlpatterns = [path("blog/", include(blog))]\n`,
    ])
      expect(pythonRoutes(sources(root)).map((r) => r.url)).toEqual(["/blog/list/"]);
  });

  it("finds an app at the top of the project before one of the same name in a package", () => {
    const list = (url: string) => `urlpatterns = [path("${url}/", v)]\n`;
    expect(
      urls({
        "back/config/settings.py": `ROOT_URLCONF = "config.urls"\n`,
        "back/config/urls.py": `urlpatterns = [path("api/", include("api.urls"))]\n`,
        "back/api/urls.py": `USERS = "users.urls"\nurlpatterns = [path("u/", include(USERS))]\n`,
        "back/api/users/urls.py": list("nested"),
        "back/users/urls.py": list("top"),
      }),
    ).toEqual(["/api/u/top/"]);
  });

  it("starts elsewhere at the URLconfs nothing includes, but never at a guess", () => {
    const list = (url: string) => `urlpatterns = [path("${url}/", v)]\n`;
    // Another project next to one with settings.
    const site = { "a/s.py": `ROOT_URLCONF = "a_urls"\n`, "a/a_urls.py": list("a"), "a/unused.py": list("unused") };
    expect(urls({ ...site, "b/urls.py": list("b") })).toEqual(["/a/", "/b/"]);
    // Taking one list from a URLconf doesn't include the URLconf.
    const lib = `extra = [path("extra/", v)]\n${list("list")}`;
    const user = `from lib.urls import extra\nurlpatterns = [path("x/", include(extra))]\n`;
    expect(urls({ "lib/urls.py": lib, "other/urls.py": user })).toEqual(["/list/", "/x/extra/"]);
    // The admin's own URLs, under a prefix it knows.
    const admin = `class A:\n    def get_urls(self):\n        ${list("export")}        return urlpatterns\n`;
    expect(urls({ "shop/admin.py": admin })).toEqual([]);
    // The app may be any of them.
    const apps = `urlpatterns = [path("home/", v)]\nfor a in APPS:\n    urlpatterns.append(path(f"{a}/", include(f"{a}.urls")))\n`;
    expect(urls({ "config/urls.py": apps, "blog/urls.py": list("list") })).toEqual(["/home/"]);
    const pairs = `urlpatterns = [path(p, include(m)) for p, m in [("blog/", "blog.urls")]]\n`;
    expect(urls({ "config/urls.py": pairs, "blog/urls.py": list("list") })).toEqual([]);
    const built = `def build(\n    x,\n):\n    ${list("fn")}`;
    expect(urls({ "config/urls.py": built })).toEqual([]);
  });

  it("reads regular expressions of re_path and url", () => {
    expect(
      entries(
        String.raw`re_path(r"^blog/", include([re_path(r"^(?P<year>[0-9]{4})/(?P<slug>[\w)(-]+)/$", v)]))`,
        String.raw`url("^feed\\.xml$", v)`,
        String.raw`url('^old/(\d+)/$', v)`,
        String.raw`re_path(r"^(a|b)c|d$", v)`,
        String.raw`url(r"^$", include([path("never/", v)]))`,
        String.raw`re_path(r"^split/" # why
          r"(?P<slug>[\w-]+)/$" # and this
          , v)`,
        `path("two/" "parts/", v)`,
        `path("two/" f"{x}/", v)`,
      ),
    ).toEqual(["/blog/{year}/{slug}/", "/feed.xml", "/old/{var}/", "/split/{slug}/", "/two/parts/"]);
  });

  it("names the view inside decorators", () => {
    const view = (code: string) =>
      routes({
        ...SETTINGS,
        "config/urls.py": `from shop import views\nimport shop.feeds\nurlpatterns = [path("x/", ${code})]\n`,
      })[0]?.split(" ")[1];
    expect(view("login_required(views.CartView.as_view())")).toBe("shop.views.CartView");
    expect(view("cache_page(60 * 15)(views.cart)")).toBe("shop.views.cart");
    expect(view("csrf_exempt(login_required(views.cart))")).toBe("shop.views.cart");
    expect(view("shop.feeds.Latest()")).toBe("shop.feeds.Latest");
    expect(view("lambda request: None")).toBe("config.urls.");
  });

  it("ends on URLconfs that include each other", () => {
    const include = (to: string) => `urlpatterns = [path("${to}/", include("${to}")), path("end/", v)]\n`;
    expect(urls({ "s.py": `ROOT_URLCONF = "a"\n`, "a.py": include("b"), "b.py": include("a") })).toEqual([
      "/b/end/",
      "/end/",
    ]);
  });
});

describe("regexPath", () => {
  it.each([
    [String.raw`^$`, ""],
    [String.raw`^a-b/(?P<id>\d+)/?$`, "a-b/{id}/"],
    [String.raw`^(\d+)/(?:page-(?P<page>\d+)/)?$`, "{var}/page-{page}/"],
    [String.raw`^(?P<a>(x|y)\))\.(?P<fmt>[])]+)\Z`, "{a}.{fmt}"],
    [String.raw`^v1.0/$`, "v1.0/"],
    [String.raw`^articles/(page-(?P<n>\d+)/)?$`, "articles/page-{n}/"],
    [String.raw`^((a|b)-(\d+))(/)?$`, "{var}-{var}/"],
  ])("%s", (regex, path) => expect(regexPath(regex)).toBe(path));

  it.each([
    String.raw`^a|b$`,
    String.raw`^[0-9]+/$`,
    String.raw`^\d+/$`,
    String.raw`^.*$`,
    String.raw`^a{2}$`,
    String.raw`^(?!api)x$`,
    String.raw`^(?:a|b)/$`,
  ])("no single path for %s", (regex) => expect(regexPath(regex)).toBeNull());
});
