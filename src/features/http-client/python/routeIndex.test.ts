import { afterEach, describe, expect, it, vi } from "vitest";
import { commands, emitLocalIdeEvent } from "@/platform/ipc";
import { ipcPath } from "@/platform/paths";
import { useProject } from "@/platform/project";
import { provideEditorService, type EditorService } from "@/workbench/contributions";
import { pythonEndpointsOf, pythonRouteIndex, registerPythonEndpointProvider } from "./routeIndex";

const scanSources = vi.spyOn(commands, "pythonRouteSources");
const readText = vi.spyOn(commands, "fsReadText");
const entryKind = vi.spyOn(commands, "fsEntryKind");

const MAIN = `from fastapi import FastAPI
from app.items import router
app = FastAPI()
app.include_router(router, prefix="/api")
`;
const items = (path: string) => `from fastapi import APIRouter
router = APIRouter()

@router.get("${path}")
def read(): ...
`;

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  dispose = undefined;
  scanSources.mockReset();
  readText.mockReset();
  entryKind.mockReset();
  provideEditorService({} as EditorService);
  useProject.setState({ project: null });
});

const urls = async () => (await pythonRouteIndex("/p")).map((e) => `${e.method} ${e.url}`);
const changed = (kind: "created" | "modified" | "removed", path: string) =>
  emitLocalIdeEvent({ type: "fsChanged", created: [], modified: [], removed: [], [kind]: [ipcPath(path)] });

describe("the Flask / FastAPI / Django endpoint provider", () => {
  it("reads the project for a file only when it may declare a route", async () => {
    dispose = registerPythonEndpointProvider();
    scanSources.mockResolvedValue({
      status: "ok",
      data: [{ path: ipcPath("/p/app/main.py"), text: "from fastapi import FastAPI\napp = FastAPI()\n" }],
    });
    expect(await pythonEndpointsOf("/p", "/p/app/util.py", "import os\nprint(os.getcwd())\n")).toEqual([]);
    expect(scanSources).not.toHaveBeenCalled();
    // On an app of another module, without naming the framework.
    const text = 'from app.main import app\n\n@app.get("/ping")\ndef ping(): ...\n';
    expect(await pythonEndpointsOf("/p", "/p/app/ping.py", text)).toMatchObject([{ method: "GET", url: "/ping" }]);
  });

  it("reads nothing for a draft that names a framework but can't own a route", async () => {
    dispose = registerPythonEndpointProvider();
    scanSources.mockResolvedValue({ status: "ok", data: [] });
    expect(await pythonEndpointsOf("/p", "/p/app/main.py", "import fastapi\n")).toEqual([]);
    expect(await pythonEndpointsOf("/p", "/p/app/settings.py", 'ROOT_URLCONF = "config.urls"\n')).toEqual([]);
    expect(scanSources).not.toHaveBeenCalled();
  });

  it("reads nothing for a draft that imports Django or DRF but declares no route", async () => {
    dispose = registerPythonEndpointProvider();
    scanSources.mockResolvedValue({ status: "ok", data: [] });
    const view = `from django.urls import reverse
from django.views import View

class HomeView(View):
    def get(self, request): ...
    def post(self, request): ...
`;
    expect(await pythonEndpointsOf("/p", "/p/app/views.py", view)).toEqual([]);
    const viewset = `from rest_framework import viewsets

class UserViewSet(viewsets.ModelViewSet):
    def get_queryset(self): ...
    def perform_create(self, serializer): ...
`;
    expect(await pythonEndpointsOf("/p", "/p/app/views.py", viewset)).toEqual([]);
    const serializer = `from rest_framework import serializers

class UserSerializer(serializers.ModelSerializer):
    def validate(self, attrs): ...
`;
    expect(await pythonEndpointsOf("/p", "/p/app/serializers.py", serializer)).toEqual([]);
    // A matrix product is not an @action decorator.
    const product = `from rest_framework import serializers
result = left @action
`;
    expect(await pythonEndpointsOf("/p", "/p/app/calc.py", product)).toEqual([]);
    expect(scanSources).not.toHaveBeenCalled();
  });

  it("reads the project for DRF actions and viewset standard methods", async () => {
    dispose = registerPythonEndpointProvider();
    const urlconf = `from rest_framework.routers import DefaultRouter
from app.views import UserViewSet
router = DefaultRouter()
router.register(r"users", UserViewSet)
urlpatterns = router.urls
`;
    const action = `from rest_framework import viewsets
from rest_framework.decorators import action as act

class UserViewSet(viewsets.GenericViewSet):
    @act(detail=False, methods=["post"], url_path="bulk")
    def bulk(self, request): ...
`;
    scanSources.mockResolvedValue({
      status: "ok",
      data: [
        { path: ipcPath("/p/app/urls.py"), text: urlconf },
        { path: ipcPath("/p/app/views.py"), text: action },
      ],
    });
    expect(await pythonEndpointsOf("/p", ipcPath("/p/app/views.py"), action)).toMatchObject([
      { method: "POST", url: "/users/bulk/" },
    ]);
    expect(scanSources).toHaveBeenCalledTimes(1);
    const standard = `from rest_framework import viewsets

class UserViewSet(viewsets.ModelViewSet):
    def list(self, request): ...
`;
    expect(await pythonEndpointsOf("/p", ipcPath("/p/app/views.py"), standard)).toMatchObject([
      { method: "GET", url: "/users/" },
    ]);
    expect(scanSources).toHaveBeenCalledTimes(1);
  });

  it("still reads the project for drafts with viewset methods, router registrations or urlpatterns", async () => {
    dispose = registerPythonEndpointProvider();
    const urls = `from rest_framework.routers import DefaultRouter
from app.views import UserViewSet
router = DefaultRouter()
router.register(r"users", UserViewSet)
urlpatterns = router.urls
`;
    scanSources.mockResolvedValue({
      status: "ok",
      data: [
        { path: ipcPath("/p/app/urls.py"), text: urls },
        {
          path: ipcPath("/p/app/views.py"),
          text: "from rest_framework import viewsets\nclass UserViewSet(viewsets.ModelViewSet):\n    pass\n",
        },
      ],
    });
    // A class with methods (DRF viewset actions) runs routesOf.
    const views = `from rest_framework import viewsets
class UserViewSet(viewsets.ModelViewSet):
    def list(self, request): ...
`;
    expect(await pythonEndpointsOf("/p", ipcPath("/p/app/views.py"), views)).toMatchObject([
      { method: "GET", url: "/users/" },
    ]);
    expect(scanSources).toHaveBeenCalledTimes(1);
    // A router registration and urlpatterns run routesOf.
    const routes = await pythonEndpointsOf("/p", ipcPath("/p/app/urls.py"), urls);
    expect(routes.map((e) => `${e.method} ${e.url}`)).toContain("GET /users/");
    expect(scanSources).toHaveBeenCalledTimes(1);
    // Django path() entries run routesOf too.
    const path = `from django.urls import path\nurlpatterns = [path("items/<int:pk>/", item)]\n`;
    expect(await pythonEndpointsOf("/p", ipcPath("/p/app/urls.py"), path)).toMatchObject([
      { method: "*", url: "/items/{pk}/" },
    ]);
    expect(scanSources).toHaveBeenCalledTimes(1);
  });

  it("scans once, then reads only the changed files again", async () => {
    dispose = registerPythonEndpointProvider();
    scanSources.mockResolvedValue({
      status: "ok",
      data: [
        { path: ipcPath("/p/app/main.py"), text: MAIN },
        { path: ipcPath("/p/app/items.py"), text: items("/items") },
      ],
    });
    expect(await urls()).toEqual(["GET /api/items"]);

    readText.mockResolvedValue({ status: "ok", data: items("/things") });
    changed("modified", "/p/app/items.py");
    expect(await urls()).toEqual(["GET /api/things"]);
    expect(readText).toHaveBeenCalledTimes(1);

    // A file that no longer imports either framework, or was removed, leaves the index.
    readText.mockResolvedValue({ status: "ok", data: "x = 1\n" });
    changed("modified", "/p/app/items.py");
    expect(await urls()).toEqual([]);
    const reads = readText.mock.calls.length;
    changed("removed", "/p/notes.txt");
    expect(await urls()).toEqual([]);
    expect(readText).toHaveBeenCalledTimes(reads);
    expect(scanSources).toHaveBeenCalledTimes(1);
  });

  it("reads the settings module a prefix names, which the scan doesn't return", async () => {
    dispose = registerPythonEndpointProvider();
    scanSources.mockResolvedValue({
      status: "ok",
      data: [
        {
          path: ipcPath("/p/backend/app/main.py"),
          text: `from fastapi import FastAPI\nfrom app.items import router\nfrom app.core.config import settings\napp = FastAPI()\napp.include_router(router, prefix=settings.API_V1_STR)\n`,
        },
        { path: ipcPath("/p/backend/app/items.py"), text: items("/items") },
      ],
    });
    const config = ipcPath("/p/backend/app/core/config.py");
    readText.mockImplementation(async (path) =>
      path === config
        ? { status: "ok", data: `class Settings:\n    API_V1_STR: str = "/api/v1"\nsettings = Settings()\n` }
        : { status: "error", error: { kind: "notFound", message: "no such file" } as never },
    );
    expect(await urls()).toEqual(["GET /api/v1/items"]);
    expect(readText.mock.calls.map(([path]) => path)).toContain(config);
    // Tried once per index, found or not.
    const reads = readText.mock.calls.length;
    await urls();
    expect(readText).toHaveBeenCalledTimes(reads);
  });

  it("reads the packages a router is imported through, and again when one changes", async () => {
    dispose = registerPythonEndpointProvider();
    const main = MAIN.replace("app.items import router", "app.api import router");
    scanSources.mockResolvedValue({
      status: "ok",
      data: [
        { path: ipcPath("/p/backend/app/main.py"), text: main },
        { path: ipcPath("/p/backend/app/api/v1/routes/items.py"), text: items("/items") },
        { path: ipcPath("/p/backend/app/api/v1/routes/users.py"), text: items("/users") },
        {
          path: ipcPath("/p/backend/tests/test_items.py"),
          text: `import fastapi\nfrom unittest import mock\n\n@mock.patch("app.x")\ndef test_items(m): ...\n`,
        },
      ],
    });
    const disk = new Map([
      ["/p/backend/app/api/__init__.py", "from .v1 import router\n"],
      ["/p/backend/app/api/v1/__init__.py", "from .routes import router\n"],
      ["/p/backend/app/api/v1/routes/__init__.py", "from .items import router\n"],
    ]);
    readText.mockImplementation(async (path) => {
      const data = disk.get(path);
      return data === undefined
        ? { status: "error", error: { kind: "notFound", message: "no such file" } as never }
        : { status: "ok", data };
    });
    expect(await urls()).toEqual(["GET /api/items", "GET /users"]);
    expect(readText.mock.calls.filter(([path]) => path.includes("unittest"))).toEqual([]);

    disk.set("/p/backend/app/api/v1/routes/__init__.py", "from .users import router\n");
    changed("modified", "/p/backend/app/api/v1/routes/__init__.py");
    expect(await urls()).toEqual(["GET /items", "GET /api/users"]);
  });

  it("looks for a package from every file importing it, and for a settings module beside a package it read", async () => {
    dispose = registerPythonEndpointProvider();
    const main = MAIN.replace("app.items import router", "app import router");
    scanSources.mockResolvedValue({
      status: "ok",
      data: [
        { path: ipcPath("/p/scripts/dev.py"), text: main.replace("/api", "/dev") },
        { path: ipcPath("/p/src/app/main.py"), text: main },
        { path: ipcPath("/p/src/app/items.py"), text: items("/items") },
      ],
    });
    const disk = new Map([
      ["/p/src/app/__init__.py", "from .items import router\n"],
      ["/p/src/app/config.py", 'API = "/v2"\n'],
    ]);
    readText.mockImplementation(async (path) => {
      const data = disk.get(path);
      return data === undefined
        ? { status: "error", error: { kind: "notFound", message: "no such file" } as never }
        : { status: "ok", data };
    });
    expect(await urls()).toEqual(["GET /dev/items", "GET /api/items"]);

    disk.set(
      "/p/src/app/main.py",
      main.replace("import router", "import router, config").replace('"/api"', "config.API"),
    );
    changed("modified", "/p/src/app/main.py");
    expect(await urls()).toEqual(["GET /dev/items", "GET /v2/items"]);
  });

  it("reads each service's settings module, also after one of them changes", async () => {
    dispose = registerPythonEndpointProvider();
    const main = (name: string) =>
      `from fastapi import FastAPI\nfrom ${name}.app.items import router\nfrom app.config import PREFIX\napp = FastAPI()\napp.include_router(router, prefix=PREFIX)\n`;
    scanSources.mockResolvedValue({
      status: "ok",
      data: ["one", "two"].flatMap((name) => [
        { path: ipcPath(`/p/${name}/app/main.py`), text: main(name) },
        { path: ipcPath(`/p/${name}/app/items.py`), text: items(`/${name}-items`) },
      ]),
    });
    const disk = new Map(["one", "two"].map((name) => [`/p/${name}/app/config.py`, `PREFIX = "/${name}"\n`]));
    readText.mockImplementation(async (path) => {
      const data = disk.get(path);
      return data === undefined
        ? { status: "error", error: { kind: "notFound", message: "no such file" } as never }
        : { status: "ok", data };
    });
    expect(await urls()).toEqual(["GET /one/one-items", "GET /two/two-items"]);
    disk.set("/p/one/app/config.py", 'PREFIX = "/uno"\n');
    changed("modified", "/p/one/app/config.py");
    expect(await urls()).toEqual(["GET /uno/one-items", "GET /two/two-items"]);
  });

  it("drops a deleted file without reading the text an editor may still hold, also for a file importing it", async () => {
    provideEditorService({ openPaths: () => [path] } as unknown as EditorService);
    entryKind.mockResolvedValue({ status: "error", error: { kind: "notFound", message: "no such file" } as never });
    dispose = registerPythonEndpointProvider();
    const path = "/p/app/routes/items.py";
    // The prefix comes from the deleted file too, so resolving it would look for that file again.
    const main = MAIN.replace("app.items import router", "app.routes.items import router, PREFIX").replace(
      '"/api"',
      "PREFIX",
    );
    const source = (url: string) => `${items(url)}PREFIX = "/api"\n`;
    scanSources.mockResolvedValue({
      status: "ok",
      data: [
        { path: ipcPath("/p/app/main.py"), text: main },
        { path: ipcPath(path), text: source("/items") },
      ],
    });
    expect(await urls()).toEqual(["GET /api/items"]);
    readText.mockImplementation(async (p) =>
      p === ipcPath(path)
        ? { status: "ok", data: source("/draft") }
        : { status: "error", error: { kind: "notFound", message: "no such file" } as never },
    );
    emitLocalIdeEvent({
      type: "fsChanged",
      created: [],
      modified: [],
      removed: ["/p/app/routes", "/p/app/routes/items.py"].map(ipcPath),
    });
    expect(await urls()).toEqual([]);

    // So many changes at once that the project is scanned again.
    scanSources.mockResolvedValue({ status: "ok", data: [{ path: ipcPath("/p/app/main.py"), text: main }] });
    const others = Array.from({ length: 51 }, (_, i) => ipcPath(`/p/other/f${i}.py`));
    emitLocalIdeEvent({ type: "fsChanged", created: [], modified: others, removed: [] });
    expect(await urls()).toEqual([]);
    expect(scanSources).toHaveBeenCalledTimes(2);

    // The file is back and no event said so (its folder was detached meanwhile): the next scan finds it.
    entryKind.mockResolvedValue({ status: "ok", data: "file" });
    emitLocalIdeEvent({ type: "fsChanged", created: [], modified: others, removed: [] });
    expect(await urls()).toEqual(["GET /api/draft"]);
  });

  it("shares a preload that is still resolving the router prefix when the window opens", async () => {
    dispose = registerPythonEndpointProvider();
    scanSources.mockResolvedValue({
      status: "ok",
      data: [
        {
          path: "/p/app/main.py",
          text: `from fastapi import FastAPI
from app.items import router
from app.config import settings
app = FastAPI()
app.include_router(router, prefix=settings.API)`,
        },
        { path: "/p/app/items.py", text: items("/items") },
      ],
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    readText.mockImplementation(async (path) => {
      if (path !== "/p/app/config.py") return { status: "error", error: { kind: "notFound", message: path } };
      await gate;
      return { status: "ok", data: 'class Settings:\n    API: str = "/api"\nsettings = Settings()\n' };
    });
    const preload = urls();
    await vi.waitFor(() => expect(readText).toHaveBeenCalledWith("/p/app/config.py"));
    const opened = urls();
    release();
    expect(await preload).toEqual(["GET /api/items"]);
    expect(await opened).toEqual(["GET /api/items"]);
    expect(scanSources).toHaveBeenCalledTimes(1);
  });

  it.each(["during", "after"])("keeps an edit made while scanning when opening %s preload", async (when) => {
    dispose = registerPythonEndpointProvider();
    scanSources.mockResolvedValue({
      status: "ok",
      data: [
        { path: "/p/app/main.py", text: MAIN },
        { path: "/p/app/items.py", text: items("/old") },
      ],
    });
    const preload = urls();
    readText.mockResolvedValue({ status: "ok", data: items("/new") });
    changed("modified", "/p/app/items.py");
    if (when === "after") await preload;
    const opened = urls();
    await preload;
    expect(await opened).toEqual(["GET /api/new"]);
    expect(await urls()).toEqual(["GET /api/new"]);
    expect(scanSources).toHaveBeenCalledTimes(1);
  });

  it("does not restart an old project's preload after another project takes over", async () => {
    dispose = registerPythonEndpointProvider();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    scanSources
      .mockImplementationOnce(async () => {
        await gate;
        return { status: "ok", data: [] };
      })
      .mockResolvedValue({ status: "ok", data: [] });
    const preload = pythonRouteIndex("/old");
    await pythonRouteIndex("/new");
    release();
    await preload;
    await pythonRouteIndex("/new");
    expect(scanSources).toHaveBeenCalledTimes(2);
  });

  it("gives the gutter the routes of the text being edited", async () => {
    dispose = registerPythonEndpointProvider();
    scanSources.mockResolvedValue({
      status: "ok",
      data: [
        { path: ipcPath("/p/app/main.py"), text: MAIN },
        { path: ipcPath("/p/app/items.py"), text: items("/items") },
      ],
    });
    const edited = `\n\n${items("/edited")}`;
    const routes = await pythonEndpointsOf("/p", ipcPath("/p/app/items.py"), edited);
    expect(routes.map((e) => `${e.url} ${e.line}`)).toEqual(["/api/edited 5"]);
    // What is on disk is unchanged for everyone else.
    expect(await urls()).toEqual(["GET /api/items"]);
  });

  it("follows a Django project's URLconfs and the settings that name the root one", async () => {
    dispose = registerPythonEndpointProvider();
    const shop = `from django.urls import path\nurlpatterns = [path("items/<int:pk>/", item)]\n`;
    const conf = (prefix: string) => `urlpatterns = [path("${prefix}/", include("shop.urls"))]\n`;
    scanSources.mockResolvedValue({
      status: "ok",
      data: [
        { path: ipcPath("/p/config/settings.py"), text: `ROOT_URLCONF = "config.urls"\n` },
        { path: ipcPath("/p/config/urls.py"), text: conf("shop") },
        { path: ipcPath("/p/config/urls_v2.py"), text: conf("v2") },
        { path: ipcPath("/p/shop/urls.py"), text: shop },
      ],
    });
    expect(await urls()).toEqual(["* /shop/items/{pk}/"]);

    readText.mockResolvedValue({ status: "ok", data: `ROOT_URLCONF = "config.urls_v2"\n` });
    changed("modified", "/p/config/settings.py");
    expect(await urls()).toEqual(["* /v2/items/{pk}/"]);

    // A prefix from a module that the scan doesn't return.
    readText.mockImplementation(async (path) => ({
      status: "ok",
      data: path.endsWith("consts.py")
        ? `PREFIX = "api/"\n`
        : `from config.consts import PREFIX\nurlpatterns = [path(PREFIX, include("shop.urls"))]\n`,
    }));
    changed("modified", "/p/config/urls_v2.py");
    expect(await urls()).toEqual(["* /api/items/{pk}/"]);

    const edited = await pythonEndpointsOf("/p", ipcPath("/p/shop/urls.py"), `\n${shop}`.replace("items", "things"));
    expect(edited.map((e) => `${e.url} ${e.line}`)).toEqual(["/api/things/{pk}/ 2"]);
  });

  it("reads a Flask app's settings next to a Django project whose settings have the same module name", async () => {
    dispose = registerPythonEndpointProvider();
    const main = `from flask import Flask, Blueprint
from config.settings import API_PREFIX
app = Flask(__name__)
bp = Blueprint("b", __name__, url_prefix=API_PREFIX)
app.register_blueprint(bp)

@bp.get("/x")
def x(): ...
`;
    scanSources.mockResolvedValue({
      status: "ok",
      data: [
        { path: ipcPath("/p/admin/config/settings.py"), text: `ROOT_URLCONF = "config.urls"\n` },
        { path: ipcPath("/p/api/main.py"), text: main },
      ],
    });
    readText.mockImplementation(async (path) =>
      path === "/p/api/config/settings.py"
        ? { status: "ok", data: `API_PREFIX = "/v1"\n` }
        : { status: "error", error: { kind: "notFound", message: path } as never },
    );
    expect(await urls()).toEqual(["GET /v1/x"]);
  });

  it("keeps a DRF viewset module when it changes without Flask or Django URL imports", async () => {
    dispose = registerPythonEndpointProvider();
    const views = `from rest_framework import viewsets\nclass UserViewSet(viewsets.ModelViewSet): ...\n`;
    const urlconf = `from rest_framework.routers import DefaultRouter
from app.views import UserViewSet
router = DefaultRouter()
router.register(r"users", UserViewSet)
urlpatterns = router.urls
`;
    scanSources.mockResolvedValue({
      status: "ok",
      data: [
        { path: ipcPath("/p/app/urls.py"), text: urlconf },
        { path: ipcPath("/p/app/views.py"), text: views },
      ],
    });
    expect(await urls()).toEqual([
      "GET /users/",
      "POST /users/",
      "GET /users/{pk}/",
      "PUT /users/{pk}/",
      "PATCH /users/{pk}/",
      "DELETE /users/{pk}/",
    ]);

    readText.mockResolvedValue({
      status: "ok",
      data: views.replace("ModelViewSet", "ReadOnlyModelViewSet"),
    });
    changed("modified", "/p/app/views.py");
    expect(await urls()).toEqual(["GET /users/", "GET /users/{pk}/"]);
  });
});
