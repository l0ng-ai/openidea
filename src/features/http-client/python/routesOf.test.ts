// @vitest-environment node
import { describe, expect, it } from "vitest";
import { parsePython, routesOf, type PythonFile, type PythonRoute, type PythonSource } from "./routes";

const src = (rel: string, text: string): PythonSource => ({ path: `/p/${rel}`, rel, text });
const parsed = (entries: Record<string, string>): PythonFile[] =>
  Object.entries(entries).map(([rel, text]) => parsePython(src(rel, text)));
const pathsOf = (entries: Record<string, string>) => Object.keys(entries).map((rel) => `/p/${rel}`);
const brief = (routes: PythonRoute[]) => routes.map((r) => `${r.framework} ${r.method} ${r.url}`);

/** Every file's filtered routes match the full result filtered to that path. */
function expectEquivalent(files: PythonFile[], paths: string[]) {
  const all = routesOf(files);
  for (const path of paths) expect(routesOf(files, path)).toEqual(all.filter((r) => r.path === path));
}

describe("routesOf for one file", () => {
  it("keeps FastAPI router prefixes from other files", () => {
    const entries = {
      "app/main.py": `from fastapi import FastAPI
from .routers import items
app = FastAPI()
app.include_router(items.router, prefix="/api")

@app.get("/health")
async def health(): ...
`,
      "app/routers/items.py": `from fastapi import APIRouter
router = APIRouter(prefix="/items")

@router.get("/{item_id}")
async def read_item(item_id: int): ...
`,
      "app/routers/users.py": `from fastapi import APIRouter
router = APIRouter()

@router.get("/users")
async def users(): ...
`,
    };
    const files = parsed(entries);
    expectEquivalent(files, pathsOf(entries));
    expect(brief(routesOf(files, "/p/app/main.py"))).toEqual(["FastAPI GET /health"]);
    expect(brief(routesOf(files, "/p/app/routers/items.py"))).toEqual(["FastAPI GET /api/items/{item_id}"]);
    expect(brief(routesOf(files, "/p/app/routers/users.py"))).toEqual(["FastAPI GET /users"]);
  });

  it("keeps Flask blueprint prefixes and endpoint namespaces from other files", () => {
    const entries = {
      "app.py": `from flask import Flask
from views import api
app = Flask(__name__)
app.register_blueprint(api.bp, url_prefix="/api")
`,
      "views/__init__.py": `from . import admin, api
`,
      "views/api.py": `from flask import Blueprint
from . import users
bp = Blueprint("api", __name__)
bp.register_blueprint(users.bp, url_prefix="/users")

@bp.get("/ping")
def ping(): ...
`,
      "views/users.py": `from flask import Blueprint
bp = Blueprint("users", __name__)

@bp.route("/<int:id>")
def show(id): ...
`,
      "views/admin.py": `from flask import Blueprint
bp = Blueprint("admin", __name__)

@bp.post("/flush")
def flush(): ...
`,
    };
    const files = parsed(entries);
    expectEquivalent(files, pathsOf(entries));
    expect(routesOf(files, "/p/views/api.py")).toMatchObject([
      { framework: "Flask", method: "GET", url: "/api/ping", endpoint: "api.ping" },
    ]);
    expect(routesOf(files, "/p/views/users.py")).toMatchObject([
      { framework: "Flask", method: "GET", url: "/api/users/{id}", endpoint: "api.users.show" },
    ]);
    expect(routesOf(files, "/p/views/admin.py")).toMatchObject([
      { framework: "Flask", method: "POST", url: "/flush", endpoint: "admin.flush" },
    ]);
  });

  it("matches routesOf filtered by path for Django urlpatterns", () => {
    const entries = {
      "config/settings.py": `ROOT_URLCONF = "config.urls"\n`,
      "config/urls.py": `from django.urls import include, path
from shop import views
urlpatterns = [
    path("home/", views.home),
    path("shop/", include("shop.urls")),
]
`,
      "shop/urls.py": `from django.urls import path
from .views import item
urlpatterns = [path("items/<int:pk>/", item)]
`,
      "shop/views.py": `from django.shortcuts import render

def home(request): ...
def item(request, pk): ...
`,
    };
    const files = parsed(entries);
    expectEquivalent(files, pathsOf(entries));
    expect(brief(routesOf(files, "/p/config/urls.py"))).toEqual(["Django * /home/"]);
    expect(brief(routesOf(files, "/p/shop/urls.py"))).toEqual(["Django * /shop/items/{pk}/"]);
    expect(routesOf(files, "/p/config/settings.py")).toEqual([]);
    expect(routesOf(files, "/p/shop/views.py")).toEqual([]);
  });

  it("matches routesOf filtered by path for DRF routers, actions and standards", () => {
    const entries = {
      "config/settings.py": `ROOT_URLCONF = "config.urls"\n`,
      "config/urls.py": `from django.urls import include, path
from .routers import api_router

urlpatterns = [
    path("health/", health),
    path("api/", include(api_router.urls)),
]
`,
      "config/routers.py": `from rest_framework.routers import DefaultRouter
from shop.views import UserViewSet
api_router = DefaultRouter()
api_router.register(r"users", UserViewSet)
`,
      "shop/views.py": `from rest_framework import viewsets
from rest_framework.decorators import action

class UserViewSet(viewsets.ModelViewSet):
    def list(self, request): ...

    @action(detail=False, methods=["post"], url_path="bulk")
    def bulk(self, request): ...
`,
      "other/views.py": `from rest_framework import viewsets
class OtherViewSet(viewsets.ModelViewSet): ...
`,
    };
    const files = parsed(entries);
    expectEquivalent(files, pathsOf(entries));
    expect(brief(routesOf(files, "/p/config/urls.py"))).toEqual(["Django * /health/"]);
    expect(brief(routesOf(files, "/p/shop/views.py"))).toEqual([
      "Django GET /api/users/",
      "Django POST /api/users/bulk/",
    ]);
    expect(brief(routesOf(files, "/p/config/routers.py"))).toEqual([
      "Django POST /api/users/",
      "Django GET /api/users/{pk}/",
      "Django PUT /api/users/{pk}/",
      "Django PATCH /api/users/{pk}/",
      "Django DELETE /api/users/{pk}/",
    ]);
    expect(routesOf(files, "/p/other/views.py")).toEqual([]);
  });

  it("matches routesOf filtered by path for deleted and renamed files", () => {
    const before = parsed({
      "app/main.py": `from fastapi import FastAPI
from .items import router
app = FastAPI()
app.include_router(router, prefix="/api")
`,
      "app/items.py": `from fastapi import APIRouter
router = APIRouter()

@router.get("/items")
def items(): ...
`,
    });
    expectEquivalent(before, ["/p/app/main.py", "/p/app/items.py", "/p/app/gone.py"]);

    const entries = {
      "app/main.py": `from fastapi import FastAPI
from .catalog import router
app = FastAPI()
app.include_router(router, prefix="/api")
`,
      "app/catalog.py": `from fastapi import APIRouter
router = APIRouter()

@router.get("/catalog")
def catalog(): ...
`,
    };
    const files = parsed(entries);
    expectEquivalent(files, [...pathsOf(entries), "/p/app/items.py"]);
    expect(brief(routesOf(files, "/p/app/catalog.py"))).toEqual(["FastAPI GET /api/catalog"]);
    expect(routesOf(files, "/p/app/items.py")).toEqual([]);

    const without = files.filter((f) => f.source.path !== "/p/app/catalog.py");
    expectEquivalent(without, ["/p/app/main.py", "/p/app/catalog.py"]);
    expect(routesOf(without, "/p/app/catalog.py")).toEqual([]);
  });
});

describe("routesOf for one file: other files", () => {
  it("does not read the decorators of other files", () => {
    const entries = {
      "app/items.py": `from fastapi import APIRouter
router = APIRouter()

@router.get("/items")
def items(): ...
`,
      "app/other.py": `from fastapi import APIRouter
router = APIRouter()

@router.get("/other")
def other(): ...
`,
    };
    const expected = routesOf(parsed(entries)).filter((r) => r.path === "/p/app/items.py");
    expect(brief(expected)).toEqual(["FastAPI GET /items"]);
    const files = parsed(entries);
    const other = files.find((f) => f.source.path === "/p/app/other.py")!;
    let reads = 0;
    Object.defineProperty(other, "decorators", {
      configurable: true,
      get() {
        reads += 1;
        throw new Error("decorators of another file read");
      },
    });
    expect(routesOf(files, "/p/app/items.py")).toEqual(expected);
    expect(reads).toBe(0);
    expect(() => routesOf(files)).toThrow("decorators of another file read");
  });

  it("does not process another file's DRF routers and viewsets", () => {
    const entries = {
      "config/settings.py": `ROOT_URLCONF = "config.urls"\n`,
      "config/urls.py": `from django.urls import include, path
from rest_framework.routers import DefaultRouter
from shop.views import UserViewSet

router = DefaultRouter()
router.register(r"users", UserViewSet)
urlpatterns = [
    path("health/", health),
    path("api/", include(router.urls)),
    path("other/", include("other.urls")),
]
`,
      "shop/views.py": `from rest_framework import viewsets
class UserViewSet(viewsets.ModelViewSet):
    pass
`,
      "other/urls.py": `from rest_framework.routers import DefaultRouter
from other.views import OtherViewSet

other_router = DefaultRouter()
other_router.register(r"things", OtherViewSet)
urlpatterns = other_router.urls
`,
      "other/views.py": `from rest_framework import viewsets
class OtherViewSet(viewsets.ModelViewSet):
    def list(self, request): ...
`,
    };
    const expected = routesOf(parsed(entries)).filter((r) => r.path === "/p/config/urls.py");
    expect(expected.length).toBeGreaterThan(0);
    const files = parsed(entries);
    const otherViews = files.find((f) => f.source.path === "/p/other/views.py")!;
    let reads = 0;
    Object.defineProperty(otherViews, "imports", {
      configurable: true,
      get() {
        reads += 1;
        throw new Error("imports of another file read");
      },
    });
    const routes = routesOf(files, "/p/config/urls.py");
    expect(reads).toBe(0);
    expect(routes).toEqual(expected);
    expect(() => routesOf(files)).toThrow("imports of another file read");
  });
});
