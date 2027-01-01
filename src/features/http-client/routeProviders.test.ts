import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { commands, emitLocalIdeEvent } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { onEndpointsChanged, searchEndpoints } from "@/workbench/contributions";
import { registerRouteProviders } from "./routeProviders";

const loaded = vi.hoisted(() => vi.fn());
vi.mock("./go/routeIndex", async (original) => {
  loaded();
  return original();
});

const APP = 'package main\nimport "net/http"\nfunc main() { http.HandleFunc("GET /users", list) }\n';
const changed = (path: string) => emitLocalIdeEvent({ type: "fsChanged", created: [path], modified: [], removed: [] });
let dispose: () => void;
let sources: { path: string; text: string }[];
const goSources = vi.fn(async () => ({ status: "ok" as const, data: sources }));

beforeEach(() => {
  sources = [];
  for (const name of [
    "springRouteSources",
    "pythonRouteSources",
    "phpRouteSources",
    "aspnetRouteSources",
    "nodeRouteSources",
  ] as const)
    vi.spyOn(commands, name).mockResolvedValue({ status: "ok", data: [] });
  vi.spyOn(commands, "goRouteSources").mockImplementation(goSources);
  useProject.setState({ project: { root: "/p", name: "p", trusted: true, settings: {}, isGit: false } });
  dispose = registerRouteProviders();
});

afterEach(() => {
  dispose();
  vi.restoreAllMocks();
  goSources.mockClear();
  useProject.setState({ project: null });
});

it("loads a language's index with its first route source, and reads the sources once for it", async () => {
  const listener = vi.fn();
  const off = onEndpointsChanged(listener);
  expect(await searchEndpoints("/p")).toEqual([]);
  expect(await searchEndpoints("/p")).toEqual([]);
  expect(goSources).toHaveBeenCalledTimes(1);
  expect(loaded).not.toHaveBeenCalled();

  changed("/p/README.md");
  expect(listener).not.toHaveBeenCalled();
  sources = [{ path: "/p/main.go", text: APP }];
  changed("/p/main.go");
  expect(listener).toHaveBeenCalledWith(false);

  listener.mockClear();
  expect((await searchEndpoints("/p")).map((e) => e.url)).toEqual(["/users"]);
  expect(loaded).toHaveBeenCalledTimes(1);
  expect(goSources).toHaveBeenCalledTimes(2);
  // The index took the placeholder's place: the endpoints did not change.
  expect(listener).not.toHaveBeenCalled();
  off();
});
