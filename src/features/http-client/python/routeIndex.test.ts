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
    changed("removed", "/p/notes.txt");
    expect(readText).toHaveBeenCalledTimes(2);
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
});
