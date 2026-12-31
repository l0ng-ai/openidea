// @vitest-environment node
import { describe, expect, it } from "vitest";
import { pythonRoutes } from "./routes";

const sources = (files: Record<string, string>) =>
  Object.entries(files).map(([rel, text]) => ({ path: `/p/${rel}`, rel, text }));

/** `METHOD URL module.handler rel:line` of each Django route, DRF actions included. */
const routes = (files: Record<string, string>) =>
  pythonRoutes(sources(files))
    .filter((route) => route.framework === "Django")
    .map((route) => `${route.method} ${route.url} ${route.module}.${route.handler} ${route.rel}:${route.line + 1}`);

/** `rel:line` of the line containing `needle`, moved by `delta` lines, for route locations. */
const at = (files: Record<string, string>, rel: string, needle: string, delta = 0) =>
  `${rel}:${files[rel]!.split("\n").findIndex((line) => line.includes(needle)) + 1 + delta}`;

const VIEWS = `from rest_framework import viewsets

class UserViewSet(viewsets.ModelViewSet):
    def list(self, request): ...
    def retrieve(self, request, pk=None): ...
`;

const SETTINGS = { "config/settings.py": `ROOT_URLCONF = "config.urls"\n` };

describe("Django REST Framework routes", () => {
  it("lists a DefaultRouter's CRUD actions under its include prefix", () => {
    const files = {
      ...SETTINGS,
      "config/urls.py": `from django.urls import include, path
from rest_framework.routers import DefaultRouter
from shop.views import UserViewSet

router = DefaultRouter()
router.register(r"users", UserViewSet, basename="user")
urlpatterns = [
    path("api/", include(router.urls)),
]
`,
      "shop/views.py": VIEWS,
    };
    const register = at(files, "config/urls.py", 'router.register(r"users"');
    expect(routes(files)).toEqual([
      `GET /api/users/ shop.views.UserViewSet.list ${at(files, "shop/views.py", "def list")}`,
      `POST /api/users/ shop.views.UserViewSet.create ${register}`,
      `GET /api/users/{pk}/ shop.views.UserViewSet.retrieve ${at(files, "shop/views.py", "def retrieve")}`,
      `PUT /api/users/{pk}/ shop.views.UserViewSet.update ${register}`,
      `PATCH /api/users/{pk}/ shop.views.UserViewSet.partial_update ${register}`,
      `DELETE /api/users/{pk}/ shop.views.UserViewSet.destroy ${register}`,
    ]);
  });

  it.each([
    ["assignment", `urlpatterns = router.urls`],
    ["addition", `urlpatterns = []\nurlpatterns += router.urls`],
    ["starred list", `urlpatterns = [*router.urls]`],
  ])("wires router.urls through %s", (_, urlpatterns) => {
    const files = {
      "config/urls.py": `from rest_framework.routers import SimpleRouter
from shop.views import UserViewSet
router = SimpleRouter()
router.register(r"users", UserViewSet)
${urlpatterns}
`,
      "shop/views.py": VIEWS,
    };
    expect(routes(files).map((route) => route.split(" ").slice(0, 2).join(" "))).toEqual([
      "GET /users/",
      "POST /users/",
      "GET /users/{pk}/",
      "PUT /users/{pk}/",
      "PATCH /users/{pk}/",
      "DELETE /users/{pk}/",
    ]);
  });

  it("does not repeat routes when router.urls is added twice", () => {
    const files = {
      "config/urls.py": `from rest_framework.routers import DefaultRouter
from shop.views import UserViewSet
router = DefaultRouter()
router.register(r"users", UserViewSet)
urlpatterns = router.urls
urlpatterns += router.urls
`,
      "shop/views.py": VIEWS,
    };
    expect(routes(files)).toHaveLength(6);
  });

  it("reads custom @action methods, their methods, detail and url_path", () => {
    const files = {
      "config/urls.py": `from rest_framework.routers import DefaultRouter
from shop.views import SearchViewSet
router = DefaultRouter()
router.register(r"users", SearchViewSet)
urlpatterns = router.urls
`,
      "shop/views.py": `from rest_framework import viewsets
from rest_framework.decorators import action

class SearchViewSet(viewsets.GenericViewSet):
    @action(detail=True, methods=["post"], url_path="set-password")
    def set_password(self, request, pk=None): ...

    @action(detail=False, methods=["get", "post"])
    def search(self, request): ...

    @action()
    def ping(self, request): ...

    @action(methods=None)
    def status(self, request): ...
`,
    };
    const setPassword = at(files, "shop/views.py", "def set_password");
    const search = at(files, "shop/views.py", "def search");
    const ping = at(files, "shop/views.py", "def ping");
    const status = at(files, "shop/views.py", "def status");
    expect(routes(files)).toEqual([
      `POST /users/{pk}/set-password/ shop.views.SearchViewSet.set_password ${setPassword}`,
      `GET /users/search/ shop.views.SearchViewSet.search ${search}`,
      `POST /users/search/ shop.views.SearchViewSet.search ${search}`,
      `GET /users/ping/ shop.views.SearchViewSet.ping ${ping}`,
      `GET /users/status/ shop.views.SearchViewSet.status ${status}`,
    ]);
  });

  it("recognizes @action imported under an alias", () => {
    const files = {
      "config/urls.py": `from rest_framework.routers import DefaultRouter
from shop.views import UserViewSet
router = DefaultRouter()
router.register(r"users", UserViewSet)
urlpatterns = router.urls
`,
      "shop/views.py": `from rest_framework import viewsets
from rest_framework.decorators import action as drf_action

class UserViewSet(viewsets.GenericViewSet):
    @drf_action(detail=False, methods=["put"], url_path="rename")
    def rename(self, request): ...
`,
    };
    expect(routes(files)).toEqual([
      `PUT /users/rename/ shop.views.UserViewSet.rename ${at(files, "shop/views.py", "def rename")}`,
    ]);
  });

  it("knows read-only viewsets, mixins, ViewSet methods and project base classes", () => {
    const files = {
      "config/urls.py": `from rest_framework.routers import DefaultRouter
from shop.views import ChildViewSet, ManualViewSet, MixedViewSet, ReadOnlyItemViewSet
router = DefaultRouter()
router.register(r"readonly", ReadOnlyItemViewSet)
router.register(r"mixed", MixedViewSet)
router.register(r"manual", ManualViewSet)
router.register(r"children", ChildViewSet)
urlpatterns = router.urls
`,
      "shop/views.py": `from rest_framework import mixins, viewsets

class ReadOnlyItemViewSet(viewsets.ReadOnlyModelViewSet):
    pass

class MixedViewSet(mixins.ListModelMixin, mixins.CreateModelMixin, viewsets.GenericViewSet):
    pass

class ManualViewSet(viewsets.ViewSet):
    def list(self, request): ...
    def retrieve(self, request, pk=None): ...

class BaseViewSet(viewsets.ReadOnlyModelViewSet):
    lookup_field = "slug"

class ChildViewSet(BaseViewSet):
    def list(self, request): ...
`,
    };
    const readonly = at(files, "config/urls.py", 'router.register(r"readonly"');
    const mixed = at(files, "config/urls.py", 'router.register(r"mixed"');
    const children = at(files, "config/urls.py", 'router.register(r"children"');
    expect(routes(files)).toEqual([
      `GET /readonly/ shop.views.ReadOnlyItemViewSet.list ${readonly}`,
      `GET /readonly/{pk}/ shop.views.ReadOnlyItemViewSet.retrieve ${readonly}`,
      `GET /mixed/ shop.views.MixedViewSet.list ${mixed}`,
      `POST /mixed/ shop.views.MixedViewSet.create ${mixed}`,
      `GET /manual/ shop.views.ManualViewSet.list ${at(files, "shop/views.py", "def list")}`,
      `GET /manual/{pk}/ shop.views.ManualViewSet.retrieve ${at(files, "shop/views.py", "def retrieve")}`,
      `GET /children/ shop.views.ChildViewSet.list ${at(files, "shop/views.py", "class ChildViewSet", 1)}`,
      `GET /children/{slug}/ shop.views.ChildViewSet.retrieve ${children}`,
    ]);
  });

  it.each([
    ["keyword", "DefaultRouter(trailing_slash=False)"],
    ["positional", "SimpleRouter(False)"],
  ])("honours %s trailing slash and lookup_field", (_, constructor) => {
    const files = {
      "config/urls.py": `from rest_framework.routers import DefaultRouter, SimpleRouter
from shop.views import ArticleViewSet
router = ${constructor}
router.register(r"articles", ArticleViewSet)
urlpatterns = router.urls
`,
      "shop/views.py": `from rest_framework import viewsets

class ArticleViewSet(viewsets.ModelViewSet):
    lookup_field = "slug"
`,
    };
    expect(routes(files).map((route) => route.split(" ").slice(0, 2).join(" "))).toEqual([
      "GET /articles",
      "POST /articles",
      "GET /articles/{slug}",
      "PUT /articles/{slug}",
      "PATCH /articles/{slug}",
      "DELETE /articles/{slug}",
    ]);
  });

  it("uses lookup_url_kwarg for the detail parameter", () => {
    const files = {
      "config/urls.py": `from rest_framework.routers import DefaultRouter
from shop.views import ArticleViewSet
router = DefaultRouter()
router.register(r"articles", ArticleViewSet)
urlpatterns = router.urls
`,
      "shop/views.py": `from rest_framework import viewsets

class ArticleViewSet(viewsets.ReadOnlyModelViewSet):
    lookup_field = "slug"
    lookup_url_kwarg = "article_slug"
`,
    };
    expect(routes(files).map((route) => route.split(" ").slice(0, 2).join(" "))).toEqual([
      "GET /articles/",
      "GET /articles/{article_slug}/",
    ]);
  });

  it.each([
    [
      "an imported router",
      `from django.urls import include, path
from .routers import api_router
urlpatterns = [path("v1/", include(api_router.urls))]
`,
    ],
    [
      "a router on an imported module",
      `from django.urls import include, path
from . import routers
urlpatterns = [path("v1/", include(routers.api_router.urls))]
`,
    ],
  ])("follows %s and an aliased imported viewset", (_, urls) => {
    const files = {
      "config/urls.py": urls,
      "config/routers.py": `from rest_framework.routers import DefaultRouter
from shop.views import UserViewSet as UVS
api_router = DefaultRouter()
api_router.register(r"users", UVS, basename="user")
`,
      "shop/views.py": VIEWS,
    };
    const register = at(files, "config/routers.py", 'api_router.register(r"users"');
    expect(routes(files)).toEqual([
      `GET /v1/users/ shop.views.UserViewSet.list ${at(files, "shop/views.py", "def list")}`,
      `POST /v1/users/ shop.views.UserViewSet.create ${register}`,
      `GET /v1/users/{pk}/ shop.views.UserViewSet.retrieve ${at(files, "shop/views.py", "def retrieve")}`,
      `PUT /v1/users/{pk}/ shop.views.UserViewSet.update ${register}`,
      `PATCH /v1/users/{pk}/ shop.views.UserViewSet.partial_update ${register}`,
      `DELETE /v1/users/{pk}/ shop.views.UserViewSet.destroy ${register}`,
    ]);
  });

  it("leaves routers not wired into urlpatterns and unrelated register calls alone", () => {
    const files = {
      "config/urls.py": `from django.urls import path
from rest_framework.routers import DefaultRouter
from shop.views import UserViewSet

router = DefaultRouter()
router.register(r"hidden", UserViewSet)

registry.register(r"other", UserViewSet)
urlpatterns = [path("health/", health)]
`,
      "config/other_urls.py": `from rest_framework.routers import DefaultRouter
from shop.views import UserViewSet
router = DefaultRouter()
router.register(r"unused", UserViewSet)
urlpatterns = []
`,
      "shop/views.py": VIEWS,
    };
    expect(routes(files)).toEqual(["* /health/ config.urls.health config/urls.py:9"]);
  });

  it("keeps plain Django path() entries next to router routes", () => {
    const files = {
      ...SETTINGS,
      "config/urls.py": `from django.urls import include, path
from rest_framework.routers import DefaultRouter
from shop.views import UserViewSet

router = DefaultRouter()
router.register(r"users", UserViewSet)
urlpatterns = [
    path("health/", health),
    path("api/", include(router.urls)),
]
`,
      "shop/views.py": VIEWS,
    };
    expect(routes(files).map((route) => route.split(" ").slice(0, 2).join(" "))).toEqual([
      "* /health/",
      "GET /api/users/",
      "POST /api/users/",
      "GET /api/users/{pk}/",
      "PUT /api/users/{pk}/",
      "PATCH /api/users/{pk}/",
      "DELETE /api/users/{pk}/",
    ]);
  });
});
