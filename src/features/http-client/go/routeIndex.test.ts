import { afterEach, describe, expect, it, vi } from "vitest";
import { commands, emitLocalIdeEvent, type ProjectInfo } from "@/platform/ipc";
import { ipcPath } from "@/platform/paths";
import { useProject } from "@/platform/project";
import { onEndpointsChanged, releaseEndpointCaches } from "@/workbench/contributions";
import { goEndpointsOf, goRouteIndex, registerGoEndpointProvider } from "./routeIndex";
import * as goRoutes from "./routes";
import * as goSource from "./source";

const scanSources = vi.spyOn(commands, "goRouteSources");
const readText = vi.spyOn(commands, "fsReadText");
const entryKind = vi.spyOn(commands, "fsEntryKind");

const main = (prefix: string) => `package main
import ("github.com/gin-gonic/gin"; "example.com/shop/users")
func main() { users.Register(gin.Default().Group("${prefix}")) }
`;
const users = (path: string) => `package users
import "github.com/gin-gonic/gin"
func Register(rg *gin.RouterGroup) {
	rg.GET("${path}", list)
}
`;

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  dispose = undefined;
  scanSources.mockReset();
  readText.mockReset();
  entryKind.mockReset();
  useProject.setState({ project: null });
});

const start = () => {
  dispose = registerGoEndpointProvider();
  scanSources.mockResolvedValue({
    status: "ok",
    data: [
      { path: ipcPath("/p/main.go"), text: main("/api") },
      { path: ipcPath("/p/users/users.go"), text: users("/users") },
    ],
  });
};
const urls = async () => (await goRouteIndex("/p")).map((e) => `${e.framework} ${e.method} ${e.url}`);
const changed = (kind: "created" | "modified" | "removed", path: string) =>
  emitLocalIdeEvent({ type: "fsChanged", created: [], modified: [], removed: [], [kind]: [ipcPath(path)] });
const text = (data: string) => ({ status: "ok" as const, data });

describe("the Go endpoint provider", () => {
  it.each([true, false])("only waits on timers without a task channel (supported: %s)", async (supported) => {
    start();
    if (!supported) vi.stubGlobal("MessageChannel", undefined);
    let now = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => (now += 20));
    const timer = vi.spyOn(globalThis, "setTimeout");
    try {
      expect(await urls()).toEqual(["Gin GET /api/users"]);
      if (supported) expect(timer).not.toHaveBeenCalled();
      else expect(timer).toHaveBeenCalled();
    } finally {
      timer.mockRestore();
      clock.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("stops parsing after trust changes between slices and closes both ports", async () => {
    const project = { root: "/p", trusted: true } as ProjectInfo;
    useProject.setState({ project });
    start();
    let now = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => (now += 20));
    const parsed = vi.spyOn(goSource, "parseGo");
    const receive = { close: vi.fn(), onmessage: null as (() => void) | null };
    const send = {
      close: vi.fn(),
      postMessage() {
        useProject.setState({ project: { ...project, trusted: false } });
        queueMicrotask(() => receive.onmessage?.());
      },
    };
    vi.stubGlobal(
      "MessageChannel",
      class {
        port1 = receive;
        port2 = send;
      },
    );
    try {
      expect(await urls()).toEqual([]);
      expect(parsed).toHaveBeenCalledOnce();
      expect(receive.close).toHaveBeenCalledOnce();
      expect(send.close).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
      parsed.mockRestore();
      clock.mockRestore();
    }
  });

  it("releases both project and gutter results and rescans only on demand", async () => {
    start();
    const path = ipcPath("/p/users/users.go");
    const edited = users("/edited");
    const before = await goRouteIndex("/p");
    const gutter = await goEndpointsOf("/p", path, edited);
    const changedEndpoints = vi.fn();
    const off = onEndpointsChanged(changedEndpoints);
    try {
      releaseEndpointCaches();
      releaseEndpointCaches();
      expect(changedEndpoints).not.toHaveBeenCalled();
      expect(scanSources).toHaveBeenCalledTimes(1);
      changed("modified", "/p/main.go");
      expect(changedEndpoints).toHaveBeenCalledOnce();
      expect(await goEndpointsOf("/p", path, edited)).toEqual(gutter);
      expect(await goRouteIndex("/p")).toEqual(before);
      expect(scanSources).toHaveBeenCalledTimes(2);
      expect(readText).not.toHaveBeenCalled();
      readText.mockResolvedValue(text(main("/v2")));
      changed("modified", "/p/main.go");
      expect(await urls()).toEqual(["Gin GET /v2/users"]);
      expect(scanSources).toHaveBeenCalledTimes(2);
    } finally {
      off();
    }
  });

  it("lets a scan finish for its caller without caching it again after a clear", async () => {
    useProject.setState({ project: { root: "/p", trusted: true } as ProjectInfo });
    start();
    const first = urls();
    releaseEndpointCaches();
    expect(await first).toEqual(["Gin GET /api/users"]);
    expect(scanSources).toHaveBeenCalledTimes(1);
    scanSources.mockResolvedValue({ status: "ok", data: [] });
    expect(await urls()).toEqual([]);
    expect(scanSources).toHaveBeenCalledTimes(2);
  });

  it("does not replace a new index with a late answer after repeated clears", async () => {
    useProject.setState({ project: { root: "/p", trusted: true } as ProjectInfo });
    start();
    let finish = (_: Awaited<ReturnType<typeof commands.goRouteSources>>) => {};
    scanSources.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    const old = urls();
    releaseEndpointCaches();
    releaseEndpointCaches();
    expect(await urls()).toEqual(["Gin GET /api/users"]);
    finish({ status: "ok", data: [] });
    expect(await old).toEqual(["Gin GET /api/users"]);
    expect(await urls()).toEqual(["Gin GET /api/users"]);
    expect(scanSources).toHaveBeenCalledTimes(2);
  });

  it("does not restart a cleared scan after the project loses trust", async () => {
    const project = { root: "/p", trusted: true } as ProjectInfo;
    useProject.setState({ project });
    start();
    const first = urls();
    releaseEndpointCaches();
    useProject.setState({ project: { ...project, trusted: false } });
    expect(await first).toEqual([]);
    expect(scanSources).toHaveBeenCalledTimes(1);
  });

  it("links a clean gutter and the project only once and keeps an edit local", async () => {
    start();
    const path = ipcPath("/p/users/users.go");
    const linked = vi.spyOn(goRoutes, "routesOf");
    const parsed = vi.spyOn(goSource, "parseGo");
    try {
      const clean = users("/users");
      const gutter = await goEndpointsOf("/p", path, clean);
      expect(gutter).toEqual(await goRouteIndex("/p"));
      expect(await goEndpointsOf("/p", ipcPath("/p/main.go"), main("/api"))).toEqual([]);
      expect(await goEndpointsOf("/p", path, clean)).toEqual(gutter);
      expect(linked).toHaveBeenCalledOnce();
      expect(parsed).toHaveBeenCalledTimes(2);

      const edited = await goEndpointsOf("/p", path, users("/new"));
      expect(edited.map((e) => e.url)).toEqual(["/api/new"]);
      expect(await goEndpointsOf("/p", path, clean)).toEqual(gutter);
      expect(await goRouteIndex("/p")).toEqual(gutter);
      expect(linked).toHaveBeenCalledTimes(2);
      readText.mockResolvedValue(text(main("/v2")));
      changed("modified", "/p/main.go");
      expect((await goEndpointsOf("/p", path, clean)).map((e) => e.url)).toEqual(["/v2/users"]);
      expect(linked).toHaveBeenCalledTimes(3);
    } finally {
      linked.mockRestore();
      parsed.mockRestore();
    }
  });

  it("preserves the requested path and UTF-16 column without rewriting the project entry", async () => {
    start();
    const path = "C:\\p\\users\\users.go";
    const line = "  /* 🐹 */ rg.GET";
    const clean = users("/users").replace("\trg.GET", line).replaceAll("\n", "\r\n");
    scanSources.mockResolvedValue({
      status: "ok",
      data: [
        { path: ipcPath("C:/p/main.go"), text: main("/api") },
        { path: ipcPath(path), text: clean },
      ],
    });
    const before = await goRouteIndex("C:/p");
    expect(before).toHaveLength(1);
    expect(await goEndpointsOf("C:/p", path, clean)).toEqual([{ ...before[0], path }]);
    expect(before[0]).toMatchObject({ path: ipcPath(path), line: 3, col: line.indexOf("GET") });
  });

  it("scans once, then reads only the changed file and puts all routes together again", async () => {
    start();
    expect(await urls()).toEqual(["Gin GET /api/users"]);
    expect((await goRouteIndex("/p"))[0]).toMatchObject({
      controller: "users",
      methodName: "list",
      path: ipcPath("/p/users/users.go"),
      rel: "users/users.go",
      line: 3,
      col: 4,
    });

    // The prefix is in another file than the route.
    readText.mockResolvedValue(text(main("/v2")));
    changed("modified", "/p/main.go");
    expect(await urls()).toEqual(["Gin GET /v2/users"]);
    expect(scanSources).toHaveBeenCalledTimes(1);
    expect(readText.mock.calls.map(([path]) => path)).toEqual([ipcPath("/p/main.go")]);

    changed("removed", "/p/users/users.go");
    expect(await urls()).toEqual([]);
    expect(readText).toHaveBeenCalledTimes(1);
  });

  it("drops the files of a deleted or renamed folder, which the change may not name", async () => {
    start();
    expect(await urls()).toEqual(["Gin GET /api/users"]);
    changed("removed", "/p/docs");
    changed("removed", "/p/users");
    expect(await urls()).toEqual([]);
    expect(readText).not.toHaveBeenCalled();
  });

  it("drops a folder deleted while another file is being read", async () => {
    start();
    await urls();
    let finish = (_: ReturnType<typeof text>) => {};
    readText.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    changed("modified", "/p/main.go");
    const routes = urls();
    await vi.waitFor(() => expect(readText).toHaveBeenCalled());
    changed("removed", "/p/users");
    finish(text(main("/v2")));
    expect(await routes).toEqual([]);
    expect(await urls()).toEqual([]);
  });

  it("scans again when a folder appears, whose files the change may not name", async () => {
    useProject.setState({ project: { root: "/p", trusted: true } as ProjectInfo });
    start();
    await urls();
    entryKind.mockImplementation(async (path) => ({ status: "ok", data: path.endsWith("LICENSE") ? "file" : "dir" }));
    changed("created", "/p/LICENSE");
    changed("created", "/p/app.ts");
    changed("created", "/p/.git/objects/ab");
    expect(await urls()).toEqual(["Gin GET /api/users"]);
    expect(scanSources).toHaveBeenCalledTimes(1);
    changed("removed", "/p/users");
    changed("created", "/p/accounts");
    expect(await urls()).toEqual(["Gin GET /api/users"]);
    expect(scanSources).toHaveBeenCalledTimes(2);
    expect(entryKind.mock.calls.map(([path]) => path)).toEqual(["/p/LICENSE", "/p/accounts"].map(ipcPath));
  });

  it("takes a moved folder together with the files that were in it", async () => {
    useProject.setState({ project: { root: "/p", trusted: true } as ProjectInfo });
    start();
    await urls();
    const moved = (kind: "created" | "removed", paths: string[]) =>
      emitLocalIdeEvent({ type: "fsChanged", created: [], modified: [], removed: [], [kind]: paths.map(ipcPath) });
    moved("removed", ["/p/user", "/p/user/LICENSE", "/p/users/LICENSE"]);
    expect(await urls()).toEqual(["Gin GET /api/users"]);
    moved("removed", ["/p/users", "/p/users/LICENSE", "/p/users/users.go"]);
    expect(await urls()).toEqual([]);

    entryKind.mockResolvedValue({ status: "ok", data: "dir" });
    moved("created", ["/p/users", "/p/users/LICENSE", "/p/users/sub/Makefile", "/p/users2"]);
    expect(await urls()).toEqual(["Gin GET /api/users"]);
    expect(entryKind.mock.calls.map(([path]) => path)).toEqual(["/p/users", "/p/users2"].map(ipcPath));
  });

  it("ignores tests, vendored packages and other files", async () => {
    start();
    await urls();
    for (const path of ["/p/main_test.go", "/p/vendor/x/a.go", "/p/testdata/a.go", "/p/app.ts"])
      changed("modified", path);
    expect(await urls()).toEqual(["Gin GET /api/users"]);
    expect(readText).not.toHaveBeenCalled();
  });

  it("gives the gutter the routes of the text being edited, under the prefix from another file", async () => {
    start();
    const path = ipcPath("/p/users/users.go");
    const routes = await goEndpointsOf("/p", path, `// Package users.\n${users("/edited")}`);
    expect(routes.map((e) => `${e.path} ${e.method} ${e.url} ${e.line}`)).toEqual([`${path} GET /api/edited 4`]);
    expect(await urls()).toEqual(["Gin GET /api/users"]);
    expect(await goEndpointsOf("/p", ipcPath("/p/users/model.go"), "package users\n")).toEqual([]);
  });
});
