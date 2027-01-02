import { Text } from "@codemirror/state";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { EditorView } from "@codemirror/view";
import { contributedNavigation, registerNavigationProvider } from "@/editor/navigationProviders";
import { _emitEditorEvent } from "@/editor/api";
import { commands, emitLocalIdeEvent, type ProjectInfo } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { releaseEndpointCaches } from "@/workbench/contributions";
import { urlTargets } from "../urlNavigation";
import { goRouteIndex, registerGoEndpointProvider } from "./routeIndex";

const path = "/p/用户 api/routes.go";
const routes = `package main
import (
  "net/http"
  h "example.org/p0/handlers"
  "github.com/gin-gonic/gin"
  "github.com/go-chi/chi/v5"
  "github.com/gorilla/mux"
)
func GetUser() {}
func main() {
  m := http.NewServeMux()
  /* 🐹 */ m.HandleFunc("GET /users/{id}", h.GetUser)
  m.HandleFunc("POST /users/{id}", h.Update)
  m.HandleFunc("GET /docs/{rest...}", h.Docs)
  g := gin.New()
  g.GET("/assets/*path", auth, h.ServeFile)
  c := chi.NewRouter()
  c.Get("/downloads/*", h.Download)
  r := mux.NewRouter()
  r.HandleFunc("/img/{name:.*}", h.Image).Methods("GET")
}`;
const sources = [
  { path: "/p/go.mod", text: "module example.org/p0\n\ngo 1.24\n" },
  { path, text: routes },
  { path: "/p/handlers/users.go", text: "package handlers\nfunc GetUser() {}" },
];
const target = async (url: string, method = "GET") => {
  const doc = Text.of([`${method} {{host}}${url}?verbose=1`]);
  return (await urlTargets(doc, doc.toString().indexOf("?") - 1))?.targets;
};
const edit = () => _emitEditorEvent({ type: "docChanged", doc: 1, path, baseVersion: 1, version: 2, changes: [] });
let off: () => void;
beforeEach(() => {
  useProject.setState({ project: { root: "/p", trusted: true } as ProjectInfo });
  vi.spyOn(commands, "goRouteSources").mockResolvedValue({ status: "ok", data: sources });
  off = registerGoEndpointProvider();
});
afterEach(() => {
  off();
  vi.restoreAllMocks();
  useProject.setState({ project: null });
});

it("targets the registration, independent of the imported handler's spelling", async () => {
  const col = routes.split("\n")[11]!.indexOf("HandleFunc");
  expect(await target("/users/42")).toEqual([
    { path, name: "handlers.GetUser", range: { start: { line: 11, col }, end: { line: 11, col: col + 10 } } },
  ]);
  expect(await target("/users/{{id}}", "POST")).toMatchObject([{ name: "handlers.Update" }]);
  expect(await target("/users/42", "DELETE")).toBeUndefined();
  expect(await target("/users/42/profile")).toBeUndefined();
  expect(commands.goRouteSources).toHaveBeenCalledOnce();
});

it.each([
  ["/docs/a/b/c", "/docs/{rest}", "Docs"],
  ["/assets/a/b/c", "/assets/{path}", "ServeFile"],
  ["/downloads/a/b/c", "/downloads/*", "Download"],
  ["/img/a/b/c", "/img/{name}", "Image"],
])("navigates %s without changing the displayed route", async (url, pattern, handler) => {
  expect(await target(url)).toMatchObject([{ path, name: `handlers.${handler}` }]);
  expect(await goRouteIndex("/p")).toContainEqual(expect.objectContaining({ url: pattern }));
});

it("uses the unsaved route until the edit is discarded, without rescanning", async () => {
  const read = vi.spyOn(commands, "fsReadText");
  expect(await target("/users/42")).toHaveLength(1);
  read.mockResolvedValue({ status: "ok", data: routes.replace("/users", "/people").replace("h.GetUser", "h.Find") });
  edit();
  expect(await target("/users/42")).toBeUndefined();
  expect(await target("/people/42")).toMatchObject([{ name: "handlers.Find" }]);
  expect(read).toHaveBeenCalledOnce();
  read.mockResolvedValue({ status: "ok", data: routes });
  _emitEditorEvent({ type: "docClosed", doc: 1, path });
  expect(await target("/people/42")).toBeUndefined();
  expect(await target("/users/42")).toHaveLength(1);
  expect(commands.goRouteSources).toHaveBeenCalledOnce();
});

it("keeps a draft across cache eviction but never navigates to a removed file", async () => {
  vi.spyOn(commands, "fsReadText").mockResolvedValue({ status: "ok", data: routes.replace("/users", "/people") });
  await target("/users/42");
  edit();
  releaseEndpointCaches();
  expect(await target("/people/42")).toHaveLength(1);
  emitLocalIdeEvent({ type: "fsChanged", removed: [path], modified: [], created: [] });
  expect(await target("/people/42")).toBeUndefined();
});

it("returns every registration matching the method instead of guessing by function name", async () => {
  vi.mocked(commands.goRouteSources).mockResolvedValue({
    status: "ok",
    data: [
      ...sources,
      {
        path: "/p/other/service.go",
        text: `package other
import "net/http"
func Register() { http.HandleFunc("GET /users/{id}", GetUser) }`,
      },
    ],
  });
  const found = await target("/users/42");
  expect(found?.map((t) => [t.path, t.name])).toEqual([
    [path, "handlers.GetUser"],
    ["/p/other/service.go", "other.GetUser"],
  ]);
});

it("does not return the previous workspace's target when a module is detached during lookup", async () => {
  const reading = target("/users/42");
  useProject.setState({
    project: { ...useProject.getState().project!, workspace: { version: 1, name: "new", projects: [] } },
  });
  expect(await reading).toBeUndefined();
});

it("invalidates both hits and misses cached for the same unmodified request document", async () => {
  const doc = Text.of(["GET /users/42"]);
  const view = { state: { doc } } as EditorView;
  const unregister = registerNavigationProvider((v, offset) => urlTargets(v.state.doc, offset));
  const lookup = () => contributedNavigation(view, 6);
  try {
    expect((await lookup())?.targets).toHaveLength(1);
    const read = vi.spyOn(commands, "fsReadText");
    read.mockResolvedValue({ status: "ok", data: routes.replace("/users", "/people") });
    edit();
    expect(await lookup()).toBeNull();
    read.mockResolvedValue({ status: "ok", data: routes });
    edit();
    expect((await lookup())?.targets).toHaveLength(1);
    emitLocalIdeEvent({ type: "fsChanged", removed: [path], modified: [], created: [] });
    expect(await lookup()).toBeNull();
    expect(commands.goRouteSources).toHaveBeenCalledOnce();
  } finally {
    unregister();
  }
});
