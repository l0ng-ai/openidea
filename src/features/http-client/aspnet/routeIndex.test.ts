import { afterEach, describe, expect, it, vi } from "vitest";
import { commands, emitLocalIdeEvent } from "@/platform/ipc";
import { ipcPath } from "@/platform/paths";
import { useProject } from "@/platform/project";
import {
  applicationUrl,
  aspnetEndpointsOf,
  aspnetHost,
  aspnetRouteIndex,
  registerAspnetEndpointProvider,
} from "./routeIndex";

const scanSources = vi.spyOn(commands, "aspnetRouteSources");
const readText = vi.spyOn(commands, "fsReadText");

const controller = (route: string) =>
  `[ApiController, Route("${route}")]\npublic class TodoController : ControllerBase\n{\n    [HttpGet] public IActionResult List() => Ok();\n}\n`;
const PROGRAM = `var app = builder.Build();\napp.MapGroup("/api").MapTodos();\napp.MapControllerRoute("default", "{controller=Home}/{action=Index}/{id?}");\n`;
const TODOS = `static class T { public static void MapTodos(this IEndpointRouteBuilder g) { g.MapGet("/todos", () => 1); } }`;

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  dispose = undefined;
  scanSources.mockReset();
  readText.mockReset();
  useProject.setState({ project: null });
});

const urls = async () => (await aspnetRouteIndex("/p")).map((e) => `${e.method} ${e.url}`);
const changed = (kind: "created" | "modified" | "removed", path: string) =>
  emitLocalIdeEvent({ type: "fsChanged", created: [], modified: [], removed: [], [kind]: [ipcPath(path)] });
const text = (data: string) => ({ status: "ok" as const, data });
const missing = { status: "error" as const, error: { kind: "notFound", message: "no such file" } as never };

describe("the ASP.NET Core endpoint provider", () => {
  it("scans once, then reads only the changed files again, with routes across files", async () => {
    dispose = registerAspnetEndpointProvider();
    scanSources.mockResolvedValue({
      status: "ok",
      data: [
        { path: ipcPath("/p/Program.cs"), text: PROGRAM },
        { path: ipcPath("/p/Endpoints/T.cs"), text: TODOS },
        { path: ipcPath("/p/Controllers/TodoController.cs"), text: controller("api/[controller]") },
        { path: ipcPath("/p/obj/Debug/Gen.cs"), text: controller("generated") },
      ],
    });
    expect(await urls()).toEqual(["GET /api/Todo", "GET /api/todos"]);
    expect((await aspnetRouteIndex("/p"))[0]).toMatchObject({
      framework: "ASP.NET Core",
      controller: "TodoController",
      methodName: "List",
      rel: "Controllers/TodoController.cs",
      line: 3,
    });
    expect(scanSources).toHaveBeenCalledTimes(1);

    readText.mockResolvedValue(text(controller("v2/[controller]")));
    changed("modified", "/p/Controllers/TodoController.cs");
    expect(await urls()).toEqual(["GET /v2/Todo", "GET /api/todos"]);
    expect(scanSources).toHaveBeenCalledTimes(1);

    // A conventionally routed controller joins; the file holding the group prefix leaves.
    readText.mockResolvedValue(
      text(`public class HomeController : Controller { public IActionResult Index() => View(); }`),
    );
    changed("created", "/p/Controllers/HomeController.cs");
    expect(await urls()).toContain("* /Home/Index");
    readText.mockResolvedValue(missing);
    changed("removed", "/p/Program.cs");
    expect(await urls()).toEqual(["GET /v2/Todo", "GET /todos"]);
  });

  it("drops a deleted file without reading the text an editor may still hold", async () => {
    dispose = registerAspnetEndpointProvider();
    scanSources.mockResolvedValue({ status: "ok", data: [{ path: ipcPath("/p/Endpoints/T.cs"), text: TODOS }] });
    expect(await urls()).toEqual(["GET /todos"]);
    readText.mockResolvedValue(text(TODOS.replace("/todos", "/draft")));
    emitLocalIdeEvent({
      type: "fsChanged",
      created: [],
      modified: [],
      removed: ["/p/Endpoints", "/p/Endpoints/T.cs"].map(ipcPath),
    });
    expect(await urls()).toEqual([]);
    expect(readText).not.toHaveBeenCalled();

    // Saving the draft puts the file back.
    changed("created", "/p/Endpoints/T.cs");
    expect(await urls()).toEqual(["GET /draft"]);
  });

  it("ignores changes to other files and the build output", async () => {
    dispose = registerAspnetEndpointProvider();
    scanSources.mockResolvedValue({ status: "ok", data: [{ path: ipcPath("/p/Program.cs"), text: PROGRAM }] });
    await urls();
    for (const path of ["/p/appsettings.json", "/p/bin/Debug/X.cs", "/p/obj/Y.cs", "/p/wwwroot/site.js"])
      changed("modified", path);
    await urls();
    expect(readText).not.toHaveBeenCalled();
  });

  it("gives the gutter the routes of the text being edited, with the rest of the project", async () => {
    dispose = registerAspnetEndpointProvider();
    scanSources.mockResolvedValue({ status: "ok", data: [{ path: ipcPath("/p/Program.cs"), text: PROGRAM }] });
    const routes = await aspnetEndpointsOf("/p", ipcPath("/p/Endpoints/T.cs"), `\n${TODOS}`);
    expect(routes.map((e) => `${e.method} ${e.url} ${e.line}`)).toEqual(["GET /api/todos 1"]);
    expect(await aspnetEndpointsOf("/p", ipcPath("/p/obj/X.cs"), TODOS)).toEqual([]);
    // The same text again: the memo answers until a file changes.
    const again = await aspnetEndpointsOf("/p", ipcPath("/p/Endpoints/T.cs"), `\n${TODOS}`);
    expect(again).toBe(await aspnetEndpointsOf("/p", ipcPath("/p/Endpoints/T.cs"), `\n${TODOS}`));
    readText.mockResolvedValue(text(PROGRAM.replace("/api", "/v2")));
    changed("modified", "/p/Program.cs");
    expect((await aspnetEndpointsOf("/p", ipcPath("/p/Endpoints/T.cs"), `\n${TODOS}`)).map((e) => e.url)).toEqual([
      "/v2/todos",
    ]);
  });
});

describe("the request address", () => {
  it.each([
    [
      "the http address of the first Project profile",
      {
        a: { commandName: "IISExpress", applicationUrl: "http://localhost:1" },
        b: { commandName: "Project", applicationUrl: "https://localhost:7001;http://localhost:5001" },
      },
      "http://localhost:5001",
    ],
    [
      "an https-only profile",
      { b: { commandName: "Project", applicationUrl: "https://localhost:7001/" } },
      "https://localhost:7001",
    ],
    ["a wildcard host", { b: { commandName: "Project", applicationUrl: "http://*:8080" } }, "http://localhost:8080"],
    ["a profile without an address", { b: { commandName: "Project" } }, null],
  ])("%s", (_, profiles, expected) => {
    expect(applicationUrl(JSON.stringify({ profiles }))).toBe(expected);
  });

  it("reads a settings file with comments and trailing commas", () => {
    const settings = `// Local profiles
{
  "profiles": {
    // "old": { "commandName": "Project", "applicationUrl": "http://localhost:1" },
    "http": {
      "commandName": "Project", /* Kestrel */
      "applicationUrl": "https://localhost:7180;http://localhost:5180",
    },
  },
}
`;
    expect(applicationUrl(settings)).toBe("http://localhost:5180");
    expect(applicationUrl(settings.replaceAll("\n", "\r\n"))).toBe("http://localhost:5180");
  });

  it("is null for a settings file that doesn't parse", () => {
    expect(applicationUrl("{ nope")).toBeNull();
  });

  it("comes from the nearest launchSettings.json above the source, else dotnet run's default", async () => {
    const settings = JSON.stringify({
      profiles: { http: { commandName: "Project", applicationUrl: "http://localhost:5180" } },
    });
    readText.mockImplementation(async (path) =>
      path === "/p/src/Web/Properties/launchSettings.json" ? text(settings) : missing,
    );
    expect(await aspnetHost("/p/src/Web/Controllers/Api/TodoController.cs", "/p")).toBe("http://localhost:5180");
    expect(await aspnetHost("/p/src/Other/Program.cs", "/p")).toBe("http://localhost:5000");
    expect(readText.mock.calls.map(([path]) => path)).not.toContain("/Properties/launchSettings.json");
  });
});
