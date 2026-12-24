import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { _addEditor, _removeEditor, _setActiveEditor, type TextEditorHandle } from "@/editor/api";
import { commands, emitLocalIdeEvent } from "@/platform/ipc";
import { ipcPath } from "@/platform/paths";
import { useProject } from "@/platform/project";
import { searchEndpoints } from "@/workbench/contributions";
import { endpointRequest } from "../endpoints";
import { registerJaxrsEndpointProvider } from "../jaxrs/routeIndex";
import { springEditorExtension, springMenuItems, springTarget } from "../spring/editor";
import { registerSpringEndpointProvider } from "../spring/routeIndex";
import { registerMicronautEndpointProvider } from "./routeIndex";

const scanSources = vi.spyOn(commands, "springRouteSources");
const readTexts = vi.spyOn(commands, "fsReadTexts");
const readText = vi.spyOn(commands, "fsReadText");
const readDir = vi.spyOn(commands, "fsReadDir");
const findFilesNamed = vi.spyOn(commands, "findFilesNamed");

const DIR = "/p/src/main/java/demo";
const API = `${DIR}/api/UsersApi.java`;
const USERS = `${DIR}/Users.java`;
const PATHS = `${DIR}/Paths.java`;
const CONFIG = "/p/src/main/resources/application.yml";

let disk: Record<string, string>;
let disposers: (() => void)[];

beforeEach(() => {
  disk = {
    [API]: `package demo.api;\nimport io.micronaut.http.annotation.*;\npublic interface UsersApi { @Get("/{id}") String one(String id); }\n`,
    [USERS]: `package demo;\nimport demo.api.UsersApi;\nimport io.micronaut.http.annotation.*;\n@Controller(Paths.USERS)\nclass Users implements UsersApi {\n  public String one(String id) { return ""; }\n  @Post("/new") String save() { return ""; }\n}\n`,
    [PATHS]: `package demo;\nclass Paths { static final String USERS = "/users"; }\n`,
    [CONFIG]: "micronaut:\n  server:\n    port: 8085\n    context-path: /shop\n",
  };
  scanSources.mockImplementation(async () => ({
    status: "ok",
    data: [API, USERS].flatMap((path) => (disk[path] ? [{ path, text: disk[path] }] : [])),
  }));
  readTexts.mockImplementation(async (paths) => ({ status: "ok", data: paths.map((p) => disk[ipcPath(p)] ?? null) }));
  readText.mockImplementation(async (p) => {
    const data = disk[ipcPath(p)];
    return data === undefined
      ? { status: "error", error: { kind: "notFound", message: "missing" } }
      : { status: "ok", data };
  });
  readDir.mockResolvedValue({ status: "ok", data: [] });
  findFilesNamed.mockImplementation(async (name) => ({
    status: "ok",
    data: Object.keys(disk).filter((p) => p.endsWith(`/${name}`)),
  }));
  useProject.setState({ project: { root: "/p", name: "p", settings: {}, trusted: true, isGit: false } });
  disposers = [registerSpringEndpointProvider(), registerJaxrsEndpointProvider(), registerMicronautEndpointProvider()];
});

afterEach(() => {
  for (const dispose of disposers.reverse()) dispose();
  useProject.setState({ project: null });
  vi.clearAllMocks();
});

const urls = async () => (await searchEndpoints("/p")).map((e) => `${e.method} ${e.url}`);
const changed = (e: { created?: string[]; modified?: string[]; removed?: string[] }) =>
  emitLocalIdeEvent({ type: "fsChanged", created: [], modified: [], removed: [], ...e });

it("lists the routes once, from the scan Spring and JAX-RS use", async () => {
  const found = await searchEndpoints("/p");
  expect(found.map((e) => `${e.framework} ${e.method} ${e.url} ${e.rel}:${e.line}`)).toEqual([
    "Micronaut GET /users/{id} src/main/java/demo/Users.java:5",
    "Micronaut POST /users/new src/main/java/demo/Users.java:6",
  ]);
  expect(scanSources).toHaveBeenCalledTimes(1);
  expect(await endpointRequest(found[0]!)).toContain("GET http://localhost:8085/shop/users/{{id}}");
});

it("follows changed, added and deleted files without another scan", async () => {
  await urls();
  disk[API] = disk[API]!.replace("/{id}", "/by-id/{id}");
  changed({ modified: [API] });
  expect(await urls()).toEqual(["GET /users/by-id/{id}", "POST /users/new"]);

  // A constant's file has no mapping of its own.
  disk[PATHS] = disk[PATHS]!.replace("/users", "/people");
  changed({ modified: [PATHS] });
  expect(await urls()).toEqual(["GET /people/by-id/{id}", "POST /people/new"]);

  const added = `${DIR}/Added.java`;
  disk[added] =
    `import io.micronaut.http.annotation.*;\n@Controller("/added") class Added { @Get String x() { return ""; } }`;
  changed({ created: [added] });
  expect(await urls()).toEqual(["GET /added", "GET /people/by-id/{id}", "POST /people/new"]);

  delete disk[added];
  changed({ removed: [added] });
  delete disk[API];
  changed({ removed: [`${DIR}/api`] });
  expect(await urls()).toEqual(["POST /people/new"]);
  expect(scanSources).toHaveBeenCalledTimes(1);
});

it("scans again when Spring's index starts over", async () => {
  await urls();
  delete disk[API];
  emitLocalIdeEvent({ type: "projectRootsChanged", root: "/p" } as Parameters<typeof emitLocalIdeEvent>[0]);
  expect(await urls()).toEqual(["POST /users/new"]);
  expect(scanSources).toHaveBeenCalledTimes(2);
});

it("offers the request actions in the editor, with unsaved text and inherited mappings", async () => {
  await urls();
  const text = disk[USERS]!.replace('"/new"', '"/unsaved"');
  const ctx = { path: USERS, language: "java", virtual: false } as TextEditorHandle["ctx"];
  const view = new EditorView({ state: EditorState.create({ doc: text, extensions: springEditorExtension(ctx) }) });
  const handle = { view, ctx } as TextEditorHandle;
  _addEditor(handle);
  _setActiveEditor(handle);
  try {
    expect(springTarget({ offset: text.indexOf("one(") })?.endpoint?.paths).toEqual(["/users/{id}"]);
    expect(springTarget({ offset: text.indexOf("save(") })?.endpoint?.paths).toEqual(["/users/unsaved"]);
    expect(springMenuItems(USERS, text, text.indexOf("save("))).toHaveLength(2);
    // The globe before the mapping's path.
    await vi.waitFor(() => expect(view.dom.querySelectorAll('button[aria-label="Actions for URL"]')).toHaveLength(1));
  } finally {
    _removeEditor(handle);
    view.destroy();
  }
});
