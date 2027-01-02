import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";
import { iconAreaSource } from "@/editor/api";
import { commands, emitLocalIdeEvent } from "@/platform/ipc";
import { ipcPath } from "@/platform/paths";
import { useProject } from "@/platform/project";
import { notifyBuildSynced, onEndpointsChanged, searchEndpoints } from "@/workbench/contributions";
import { installEndpointsStore, refreshEndpoints, useEndpoints } from "../endpointsWindow/store";
import { registerJaxrsEndpointProvider } from "../jaxrs/routeIndex";
import { springEditorExtension } from "./editor";
import {
  clearRouteIndex,
  isRouteSource,
  registerSpringEndpointProvider,
  routeIndex,
  routeSourceTouched,
} from "./routeIndex";

const scanSources = vi.spyOn(commands, "springRouteSources");

const source = (method = "searchMenus", url = "/menu/search") => ({
  path: "/p/DeepLinkController.java",
  text: `@RestController
@RequestMapping("/deeplink")
class DeepLinkController {
    @PostMapping("${url}")
    String ${method}() { return "ok"; }
}`,
});

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  dispose = undefined;
  clearRouteIndex();
  scanSources.mockReset();
  useProject.setState({ project: null });
});

function workspace(projects: string[]) {
  useProject.setState({
    project: {
      root: "/workspace",
      name: "Workspace",
      settings: {},
      trusted: true,
      isGit: false,
      workspace: { version: 1, name: "Workspace", projects },
    },
  });
}

describe("the request-path index follows the workspace", () => {
  it("is invalidated by a change to a mapping source", () => {
    for (const [path, expected] of [
      ["/p/A.java", true],
      ["/p/B.kt", true],
      ["/p/C.kts", true],
      ["/p/pom.xml", false],
      ["/p/notes.md", false],
    ] as const) {
      expect(isRouteSource(path), path).toBe(expected);
    }
  });
});

describe("the Spring endpoint provider", () => {
  it("includes linked members with member-relative paths and excludes files outside every member", async () => {
    workspace(["/p", "/linked", "/linked/nested"]);
    scanSources.mockResolvedValue({
      status: "ok",
      data: [
        source(),
        { ...source(), path: "/linked/src/Controller.kt" },
        { ...source(), path: "/linked/nested/src/NestedController.java" },
        { ...source(), path: "/linked-other/Outside.java" },
        { ...source(), path: "/workspace/State.java" },
      ],
    });
    expect(await routeIndex("/workspace")).toMatchObject([
      { path: "/p/DeepLinkController.java", rel: "DeepLinkController.java", line: 4, col: 11 },
      { path: "/linked/src/Controller.kt", rel: "src/Controller.kt", line: 4, col: 11 },
      { path: "/linked/nested/src/NestedController.java", rel: "src/NestedController.java" },
    ]);
  });

  it("rescans when members are added or removed without changing the workspace root", async () => {
    scanSources.mockResolvedValue({
      status: "ok",
      data: [source(), { ...source(), path: "/linked/Controller.java" }],
    });
    workspace(["/p"]);
    expect(await routeIndex("/workspace")).toHaveLength(1);
    workspace(["/p", "/linked"]);
    const both = await routeIndex("/workspace");
    expect(both).toHaveLength(2);
    expect(await routeIndex("/workspace")).toBe(both);
    workspace(["/linked"]);
    expect(await routeIndex("/workspace")).toMatchObject([{ path: "/linked/Controller.java" }]);
    workspace([]);
    expect(await routeIndex("/workspace")).toEqual([]);
    expect(scanSources).toHaveBeenCalledTimes(4);
  });

  it("scans once per root with method coordinates and rescans for another root", async () => {
    scanSources.mockResolvedValue({ status: "ok", data: [source()] });
    expect(await routeIndex(null)).toEqual([]);
    const first = await routeIndex("/p");
    expect(first).toEqual([
      {
        method: "POST",
        url: "/deeplink/menu/search",
        controller: "DeepLinkController",
        methodName: "searchMenus",
        path: "/p/DeepLinkController.java",
        rel: "DeepLinkController.java",
        line: 4,
        col: 11,
      },
    ]);
    expect(await routeIndex("/p")).toBe(first);
    expect(scanSources).toHaveBeenCalledTimes(1);
    expect(await routeIndex("/other")).toEqual([]);
    expect(scanSources).toHaveBeenCalledTimes(2);
  });

  it("matches sources by path segments, whatever separator the host used", async () => {
    scanSources.mockResolvedValue({
      status: "ok",
      data: [
        { ...source(), path: "D:\\work\\demo\\src\\DeepLinkController.java" },
        { ...source("other"), path: "D:/work/demo2/DeepLinkController.java" },
      ],
    });
    expect(await routeIndex("D:/work/demo")).toMatchObject([
      {
        methodName: "searchMenus",
        path: "D:/work/demo/src/DeepLinkController.java",
        rel: "src/DeepLinkController.java",
      },
    ]);
  });

  it.each(["created", "modified", "removed"] as const)(
    "looks at a %s mapping source again on its own",
    async (kind) => {
      scanSources.mockResolvedValue({ status: "ok", data: [source()] });
      dispose = registerSpringEndpointProvider();
      expect((await searchEndpoints("/p"))[0]?.methodName).toBe("searchMenus");
      emitLocalIdeEvent({ type: "fsChanged", created: [], modified: [ipcPath("/p/pom.xml")], removed: [] });
      await searchEndpoints("/p");
      expect(readTexts).not.toHaveBeenCalled();
      onDisk({ "/p/DeepLinkController.java": kind === "removed" ? null : source("listMenus", "/menu/list").text });
      emitLocalIdeEvent({
        type: "fsChanged",
        created: [],
        modified: [],
        removed: [],
        [kind]: [ipcPath("/p/DeepLinkController.java")],
      });
      expect((await searchEndpoints("/p"))[0]?.url).toBe(kind === "removed" ? undefined : "/deeplink/menu/list");
      expect(scanSources).toHaveBeenCalledTimes(1);
      if (kind === "removed") expect(readTexts).not.toHaveBeenCalled();
      else expect(readTexts).toHaveBeenCalledWith(["/p/DeepLinkController.java"]);
      dispose();
      expect(await searchEndpoints("/p")).toEqual([]);
    },
  );
});

const controller = (name: string, mapping: string, extra = "") => ({
  path: `/p/src/${name}.java`,
  text: `package com.acme;
${extra}
@RestController
@RequestMapping(${mapping})
class ${name} {
    @GetMapping("/list")
    String list() { return "ok"; }
}`,
});
const readTexts = vi.spyOn(commands, "fsReadTexts");
const filesNamed = vi.spyOn(commands, "findFilesNamed");
const readText = vi.spyOn(commands, "fsReadText");
const libraryConstants = vi.spyOn(commands, "javaLibraryConstants");
const jar = (base: string) => ({
  status: "ok" as const,
  data: `package com.lib; public final class ApiPaths { public static final String BASE = "${base}"; }`,
});
const imported = controller("AController", 'ApiPaths.BASE + "/a"', "import com.lib.ApiPaths;");
let disk: Record<string, string | null> = {};
/** What the changed files hold on disk now; anything else reads as missing. */
function onDisk(files: Record<string, string | null>) {
  disk = { ...disk, ...files };
  readTexts.mockImplementation(async (paths) => ({ status: "ok", data: paths.map((p) => disk[p] ?? null) }));
  readText.mockImplementation(async (path) =>
    disk[path] == null
      ? { status: "error", error: { kind: "notFound", message: path } }
      : { status: "ok", data: disk[path] },
  );
  filesNamed.mockImplementation(async (name) => ({
    status: "ok",
    data: Object.keys(disk).filter((p) => disk[p] != null && p.endsWith(`/${name}`)),
  }));
}
afterEach(() => {
  disk = {};
  readTexts.mockReset();
  filesNamed.mockReset();
  readText.mockReset();
  libraryConstants.mockReset();
});
const changed = (...modified: string[]) =>
  emitLocalIdeEvent({ type: "fsChanged", created: [], modified: modified.map((p) => ipcPath(p)), removed: [] });
const urls = async () => (await routeIndex("/p")).map((r) => `${r.url} ${r.path}`).sort();
/** What a full rescan of `files` finds, for comparison with the updated index. */
async function rescanned(files: { path: string; text: string }[]) {
  clearRouteIndex();
  scanSources.mockResolvedValue({ status: "ok", data: files });
  return urls();
}

describe("the Spring index after a change", () => {
  it("tells endpoint listeners", () => {
    scanSources.mockResolvedValue({ status: "ok", data: [] });
    dispose = registerSpringEndpointProvider();
    const listener = vi.fn();
    const off = onEndpointsChanged(listener);
    changed("/p/A.java");
    off();
    expect(listener).toHaveBeenCalled();
  });

  it("matches a full rescan when a controller is changed, added or deleted", async () => {
    const a = controller("AController", '"/a"');
    const b = controller("BController", '"/b"');
    scanSources.mockResolvedValue({ status: "ok", data: [a, b] });
    dispose = registerSpringEndpointProvider();
    expect(await urls()).toEqual(["/a/list /p/src/AController.java", "/b/list /p/src/BController.java"]);
    const a2 = controller("AController", '"/a2"');
    const c = controller("CController", '"/c"');
    onDisk({ [a.path]: a2.text, [c.path]: c.text, [b.path]: null, "/p/src/Dto.java": "class Dto {}" });
    emitLocalIdeEvent({
      type: "fsChanged",
      created: [ipcPath(c.path), ipcPath("/p/src/Dto.java")],
      modified: [ipcPath(a.path)],
      removed: [ipcPath(b.path)],
    });
    const updated = await urls();
    expect(scanSources).toHaveBeenCalledTimes(1);
    expect(updated).toEqual(["/a2/list /p/src/AController.java", "/c/list /p/src/CController.java"]);
    expect(updated).toEqual(await rescanned([a2, c]));
  });

  it("follows a class another controller takes constants from", async () => {
    const paths = "/p/src/ApiPaths.java";
    const a = controller("AController", 'ApiPaths.BASE + "/a"');
    onDisk({ [paths]: 'package com.acme;\npublic interface ApiPaths { String BASE = "/v1"; }' });
    scanSources.mockResolvedValue({ status: "ok", data: [a] });
    dispose = registerSpringEndpointProvider();
    expect(await urls()).toEqual(["/v1/a/list /p/src/AController.java"]);
    onDisk({ [paths]: 'package com.acme;\npublic interface ApiPaths { String BASE = "/v2"; }' });
    changed(paths);
    expect(await urls()).toEqual(["/v2/a/list /p/src/AController.java"]);
    expect(scanSources).toHaveBeenCalledTimes(1);
  });

  it.each(["maven", "gradle"] as const)("refreshes a dependency jar's path after a %s sync", async (tool) => {
    scanSources.mockResolvedValue({ status: "ok", data: [imported] });
    onDisk({});
    libraryConstants.mockResolvedValue(jar("/v1"));
    dispose = registerSpringEndpointProvider();
    expect(await urls()).toEqual(["/v1/a/list /p/src/AController.java"]);
    expect(libraryConstants).toHaveBeenCalledWith("com.lib.ApiPaths", expect.any(Number));

    libraryConstants.mockResolvedValue(jar("/v2"));
    notifyBuildSynced(tool, false);
    emitLocalIdeEvent({ type: "lspRefresh", server: 1, kind: "codeLens" });
    expect(await urls()).toEqual(["/v1/a/list /p/src/AController.java"]);
    notifyBuildSynced(tool, true);
    expect(await urls()).toEqual(["/v2/a/list /p/src/AController.java"]);
    expect(libraryConstants).toHaveBeenCalledTimes(2);
    expect(scanSources).toHaveBeenCalledTimes(1);
  });

  it("indexes a custom route annotation declared in a dependency jar (#15257)", async () => {
    const annotation = `package com.example.annotation;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestMethod;
import org.springframework.core.annotation.AliasFor;
@RequestMapping
public @interface OpenApi {
    @AliasFor(annotation = RequestMapping.class)
    String name() default "";
    @AliasFor(annotation = RequestMapping.class, attribute = "value")
    String[] value() default {};
    @AliasFor(annotation = RequestMapping.class, attribute = "path")
    String[] path() default {};
    @AliasFor(annotation = RequestMapping.class)
    RequestMethod[] method() default RequestMethod.POST;
}`;
    const source = {
      path: "/p/src/ExampleController.java",
      text: `package com.acme;
import com.example.annotation.OpenApi;
@RestController
@RequestMapping({"/api/open/v2"})
class ExampleController {
    @OpenApi("/seal/fetchSignResult") public void fetchSignResult() {}
}`,
    };
    scanSources.mockResolvedValue({ status: "ok", data: [source] });
    onDisk({});
    libraryConstants.mockResolvedValue({ status: "ok", data: annotation });
    dispose = registerSpringEndpointProvider();
    expect(await routeIndex("/p")).toMatchObject([
      {
        method: "POST",
        url: "/api/open/v2/seal/fetchSignResult",
        controller: "ExampleController",
        methodName: "fetchSignResult",
        path: source.path,
      },
    ]);
    expect(libraryConstants).toHaveBeenCalledWith("com.example.annotation.OpenApi", expect.any(Number));
  });

  it("retries a missing library constant after a Java classpath refresh", async () => {
    scanSources.mockResolvedValue({ status: "ok", data: [imported] });
    onDisk({});
    libraryConstants.mockResolvedValueOnce({ status: "ok", data: null });
    dispose = registerSpringEndpointProvider();
    expect(await urls()).toEqual(["/list /p/src/AController.java"]);
    libraryConstants.mockResolvedValue(jar("/v2"));
    emitLocalIdeEvent({ type: "lspRefresh", server: 1, kind: "javaClasspath" });
    expect(await urls()).toEqual(["/v2/a/list /p/src/AController.java"]);
    expect(scanSources).toHaveBeenCalledTimes(1);
  });

  it("refreshes the mapping in an open editor without scanning the project", async () => {
    onDisk({});
    libraryConstants.mockResolvedValue(jar("/v1"));
    dispose = registerSpringEndpointProvider();
    const view = new EditorView({
      doc: imported.text,
      extensions: springEditorExtension({
        doc: 1,
        path: imported.path,
        language: "java",
        uiMode: null,
        readOnly: false,
      }),
    });
    const titles = () => {
      const result: string[] = [];
      view.state
        .facet(iconAreaSource)[0]!
        .markers(view)
        .between(0, view.state.doc.length, (_from, _to, marker) => {
          const icon = marker.toDOM?.(view);
          if (icon instanceof HTMLElement) result.push(icon.title);
        });
      return result;
    };
    try {
      await vi.waitFor(() => expect(titles()).toContain("GET /v1/a/list"));
      libraryConstants.mockResolvedValue(jar("/v2"));
      notifyBuildSynced("gradle", true);
      await vi.waitFor(() => expect(titles()).toContain("GET /v2/a/list"));
      expect(scanSources).not.toHaveBeenCalled();
    } finally {
      view.destroy();
    }
  });

  it("refreshes the open window once per import and only scans again when project roots change", async () => {
    vi.useFakeTimers();
    workspace(["/p"]);
    const resource = {
      path: "/p/src/Orders.java",
      text: `import jakarta.ws.rs.*;
import com.lib.ApiPaths;
@Path(ApiPaths.BASE) class Orders { @GET @Path("/orders") String list() { return ""; } }`,
    };
    scanSources.mockResolvedValue({ status: "ok", data: [imported, resource] });
    onDisk({});
    libraryConstants.mockResolvedValue(jar("/v1"));
    const spring = registerSpringEndpointProvider();
    const jaxrs = registerJaxrsEndpointProvider();
    const store = installEndpointsStore();
    const listener = vi.fn();
    const off = onEndpointsChanged(listener);
    const paths = () => useEndpoints.getState().endpoints.map((e) => e.path);
    try {
      notifyBuildSynced("gradle", true);
      await vi.runOnlyPendingTimersAsync();
      expect(scanSources).not.toHaveBeenCalled();
      await refreshEndpoints();
      expect(paths()).toEqual(["/v1/a/list", "/v1/orders"]);

      listener.mockClear();
      libraryConstants.mockResolvedValue(jar("/v2"));
      emitLocalIdeEvent({ type: "projectRootsChanged", root: ipcPath("/other") });
      notifyBuildSynced("maven", true);
      emitLocalIdeEvent({ type: "lspRefresh", server: 1, kind: "javaClasspath" });
      await vi.runOnlyPendingTimersAsync();
      expect(paths()).toEqual(["/v2/a/list", "/v2/orders"]);
      expect(listener).toHaveBeenCalledTimes(1);
      expect(scanSources).toHaveBeenCalledTimes(1);
      expect(libraryConstants).toHaveBeenCalledTimes(2);

      libraryConstants.mockResolvedValue(jar("/v3"));
      scanSources.mockResolvedValue({ status: "ok", data: [imported] });
      emitLocalIdeEvent({ type: "projectRootsChanged", root: ipcPath("/workspace") });
      await vi.runOnlyPendingTimersAsync();
      expect(paths()).toEqual(["/v3/a/list"]);
      expect(scanSources).toHaveBeenCalledTimes(2);
    } finally {
      off();
      useProject.setState({ project: null });
      store();
      jaxrs();
      spring();
      vi.useRealTimers();
    }
  });

  it("follows a missing constant class that appears", async () => {
    const paths = "/p/src/ApiPaths.java";
    const a = controller("AController", 'ApiPaths.BASE + "/a"');
    onDisk({});
    scanSources.mockResolvedValue({ status: "ok", data: [a] });
    dispose = registerSpringEndpointProvider();
    expect(await urls()).toEqual(["/list /p/src/AController.java"]);
    onDisk({ [paths]: 'package com.acme;\npublic interface ApiPaths { String BASE = "/v1"; }' });
    emitLocalIdeEvent({ type: "fsChanged", created: [ipcPath(paths)], modified: [], removed: [] });
    expect(await urls()).toEqual(["/v1/a/list /p/src/AController.java"]);
  });

  it("matches a full rescan when a new controller loads constants an existing one needs", async () => {
    const chain = {
      "/p/src/P1.java": "package com.acme;\npublic interface P1 { String V = P2.V; }",
      "/p/src/P2.java": "package com.acme;\npublic interface P2 { String V = P3.V; }",
      "/p/src/P3.java": "package com.acme;\npublic interface P3 { String V = P4.V; }",
      "/p/src/P4.java": 'package com.acme;\npublic interface P4 { String V = "/real"; }',
    };
    const a = controller("AController", 'P1.V + "/a"');
    const b = controller("BController", 'P4.V + "/b"');
    onDisk(chain);
    scanSources.mockResolvedValue({ status: "ok", data: [a] });
    dispose = registerSpringEndpointProvider();
    await urls();
    onDisk({ [b.path]: b.text });
    emitLocalIdeEvent({ type: "fsChanged", created: [ipcPath(b.path)], modified: [], removed: [] });
    const updated = await urls();
    expect(updated).toEqual(await rescanned([a, b]));
  });

  it("recomputes the controllers implementing a changed mapping interface", async () => {
    const api = (path: string) => ({
      path: "/p/src/OwnersApi.java",
      text: `package com.acme;\npublic interface OwnersApi { @GetMapping("${path}") String list(); }`,
    });
    const rest = {
      path: "/p/src/OwnerRestController.java",
      text: `package com.acme;\n@RestController class OwnerRestController implements OwnersApi { public String list() { return ""; } }`,
    };
    scanSources.mockResolvedValue({ status: "ok", data: [api("/owners"), rest] });
    dispose = registerSpringEndpointProvider();
    expect(await urls()).toEqual(["/owners /p/src/OwnerRestController.java"]);
    onDisk({ [api("").path]: api("/people").text });
    changed(api("").path);
    expect(await urls()).toEqual(["/people /p/src/OwnerRestController.java"]);
    expect(scanSources).toHaveBeenCalledTimes(1);
  });

  it("keeps a controller that names no mapping itself when it is saved", async () => {
    const api = {
      path: "/p/src/OwnersApi.java",
      text: `package com.acme;\npublic interface OwnersApi { @GetMapping("/owners") String list(); }`,
    };
    const rest = {
      path: "/p/src/OwnerRestController.java",
      text: `package com.acme;\n@RestController class OwnerRestController implements OwnersApi { public String list() { return ""; } }`,
    };
    scanSources.mockResolvedValue({ status: "ok", data: [api, rest] });
    dispose = registerSpringEndpointProvider();
    await urls();
    onDisk({ [rest.path]: rest.text.replace('""', '"saved"') });
    changed(rest.path);
    expect(await urls()).toEqual(["/owners /p/src/OwnerRestController.java"]);
  });

  it("keeps a change made while the last one is still being read", async () => {
    const a = controller("AController", '"/a"');
    scanSources.mockResolvedValue({ status: "ok", data: [a] });
    dispose = registerSpringEndpointProvider();
    await urls();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    onDisk({ [a.path]: controller("AController", '"/a2"').text });
    const slow = readTexts.getMockImplementation()!;
    readTexts.mockImplementationOnce(async (paths) => {
      const read = await slow(paths);
      await gate;
      return read;
    });
    changed(a.path);
    const first = urls();
    onDisk({ [a.path]: controller("AController", '"/a3"').text });
    changed(a.path);
    const second = urls();
    release();
    await first;
    expect(await second).toEqual(["/a3/list /p/src/AController.java"]);
    expect(await urls()).toEqual(["/a3/list /p/src/AController.java"]);
  });

  it("works routes out only once the constants they need are loaded, whatever else changes meanwhile", async () => {
    const a = controller("AController", 'Paths.BASE + "/a"');
    const b = controller("BController", '"/b"');
    onDisk({
      "/p/src/Paths.java": 'package com.acme;\npublic interface Paths { String BASE = ParentPaths.ROOT + "/v1"; }',
      "/p/src/ParentPaths.java": 'package com.acme;\npublic interface ParentPaths { String ROOT = "/real"; }',
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const read = readText.getMockImplementation()!;
    readText.mockImplementation(async (path) => {
      if (path.endsWith("ParentPaths.java")) await gate;
      return read(path);
    });
    scanSources.mockResolvedValue({ status: "ok", data: [a, b] });
    dispose = registerSpringEndpointProvider();
    const first = urls();
    await vi.waitFor(() => expect(readText).toHaveBeenCalledWith("/p/src/ParentPaths.java"));
    onDisk({ [b.path]: controller("BController", '"/b2"').text });
    changed(b.path);
    const second = urls();
    release();
    const expected = ["/b2/list /p/src/BController.java", "/real/v1/a/list /p/src/AController.java"];
    expect(await second).toEqual(expected);
    await first;
    expect(await urls()).toEqual(expected);
  });

  it("drops a deleted controller without reading the text an editor may still hold", async () => {
    const a = controller("AController", '"/a"');
    scanSources.mockResolvedValue({ status: "ok", data: [a] });
    dispose = registerSpringEndpointProvider();
    await urls();
    onDisk({ [a.path]: a.text });
    emitLocalIdeEvent({ type: "fsChanged", created: [], modified: [], removed: [ipcPath(a.path)] });
    expect(await urls()).toEqual([]);
    expect(readTexts).not.toHaveBeenCalled();
  });

  it("follows a renamed folder reported without the files it held", async () => {
    const a = { ...controller("AController", '"/a"'), path: "/p/a/AController.java" };
    scanSources.mockResolvedValue({ status: "ok", data: [a] });
    dispose = registerSpringEndpointProvider();
    await urls();
    onDisk({ "/p/b/AController.java": a.text });
    emitLocalIdeEvent({
      type: "fsChanged",
      created: [ipcPath("/p/b"), ipcPath("/p/b/AController.java")],
      modified: [],
      removed: [ipcPath("/p/a")],
    });
    expect(await urls()).toEqual(["/a/list /p/b/AController.java"]);
  });

  it("rescans on the next change after a generated source is added", async () => {
    const api = {
      path: "/p/target/generated-sources/openapi/OwnersApi.java",
      text: `package com.acme;\npublic interface OwnersApi { @GetMapping("/owners") String list(); }`,
    };
    const rest = {
      path: "/p/src/OwnerRestController.java",
      text: `package com.acme;\n@RestController class OwnerRestController implements OwnersApi { public String list() { return ""; } }`,
    };
    scanSources.mockResolvedValue({ status: "ok", data: [rest] });
    dispose = registerSpringEndpointProvider();
    expect(await urls()).toEqual([]);
    scanSources.mockResolvedValue({ status: "ok", data: [api, rest] });
    emitLocalIdeEvent({ type: "excludedDirsChanged", dirs: [ipcPath("/p/target/generated-sources/openapi")] });
    onDisk({ [rest.path]: rest.text });
    changed(rest.path);
    expect(await urls()).toEqual(["/owners /p/src/OwnerRestController.java"]);
    expect(scanSources).toHaveBeenCalledTimes(2);
  });

  it("leaves out a new file in an ignored folder, as the scan does", async () => {
    scanSources.mockResolvedValue({ status: "ok", data: [] });
    dispose = registerSpringEndpointProvider();
    await urls();
    const moved = { ...controller("AController", '"/a"'), path: "/p/out/AController.java" };
    onDisk({ [moved.path]: moved.text });
    vi.spyOn(commands, "fsReadDir").mockResolvedValueOnce({
      status: "ok",
      data: [
        {
          path: moved.path,
          name: "AController.java",
          kind: "file",
          size: 1,
          mtimeMs: 0,
          ignored: true,
          excluded: false,
          hidden: false,
        },
      ],
    });
    emitLocalIdeEvent({ type: "fsChanged", created: [ipcPath(moved.path)], modified: [], removed: [] });
    expect(await urls()).toEqual([]);
  });

  it("reads a generated source changed in place again when another source changes", async () => {
    const api = (path: string) => ({
      path: "/p/target/generated-sources/openapi/OwnersApi.java",
      text: `package com.acme;\npublic interface OwnersApi { @GetMapping("${path}") String list(); }`,
    });
    const rest = {
      path: "/p/src/OwnerRestController.java",
      text: `package com.acme;\n@RestController @RequestMapping("/api") class OwnerRestController implements OwnersApi { public String list() { return ""; } }`,
    };
    scanSources.mockResolvedValue({ status: "ok", data: [api("/old"), rest] });
    dispose = registerSpringEndpointProvider();
    expect(await urls()).toEqual(["/api/old /p/src/OwnerRestController.java"]);
    onDisk({ [api("").path]: api("/new").text, [rest.path]: rest.text });
    changed(rest.path);
    expect(await urls()).toEqual(["/api/new /p/src/OwnerRestController.java"]);
    expect(scanSources).toHaveBeenCalledTimes(1);
  });

  it("rescans when ignore rules change", async () => {
    const a = controller("AController", '"/a"');
    const b = controller("BController", '"/b"');
    scanSources.mockResolvedValue({ status: "ok", data: [a, b] });
    dispose = registerSpringEndpointProvider();
    await urls();
    scanSources.mockResolvedValue({ status: "ok", data: [b] });
    const listener = vi.fn();
    const off = onEndpointsChanged(listener);
    emitLocalIdeEvent({
      type: "fsChanged",
      created: [],
      modified: [ipcPath("/p/.gitignore")],
      removed: [],
      ignoreRules: [ipcPath("/p/.gitignore")],
    });
    off();
    expect(listener).toHaveBeenCalled();
    expect(await urls()).toEqual(["/b/list /p/src/BController.java"]);
  });

  it("follows a folder renamed while the first scan is running", async () => {
    const a = { ...controller("AController", '"/a"'), path: "/p/before/AController.java" };
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => (finish = resolve));
    scanSources.mockImplementation(async () => {
      await gate;
      return { status: "ok", data: [a] };
    });
    dispose = registerSpringEndpointProvider();
    const first = urls();
    onDisk({ "/p/after/AController.java": a.text });
    emitLocalIdeEvent({
      type: "fsChanged",
      created: [ipcPath("/p/after"), ipcPath("/p/after/AController.java")],
      modified: [],
      removed: [ipcPath("/p/before")],
    });
    const second = urls();
    finish();
    await first;
    expect(await second).toEqual(["/a/list /p/after/AController.java"]);
  });

  it("follows a deleted folder whose name has a dot, and a source with an upper-case extension", async () => {
    const a = { ...controller("AController", '"/a"'), path: "/p/my.module/AController.java" };
    const b = { ...controller("BController", '"/b"'), path: "/p/src/BController.KT" };
    scanSources.mockResolvedValue({ status: "ok", data: [a, b] });
    dispose = registerSpringEndpointProvider();
    expect(await urls()).toHaveLength(2);
    emitLocalIdeEvent({
      type: "fsChanged",
      created: [],
      modified: [],
      removed: [ipcPath("/p/my.module"), ipcPath(b.path)],
    });
    expect(await urls()).toEqual([]);
  });

  it("leaves out generated test sources in an ignored folder, which the scan does not read", async () => {
    scanSources.mockResolvedValue({ status: "ok", data: [] });
    dispose = registerSpringEndpointProvider();
    await urls();
    const api = {
      path: "/p/target/generated-test-sources/openapi/OwnersApi.java",
      text: `package com.acme;\n@RestController public class OwnersApi { @GetMapping("/owners") String list() { return ""; } }`,
    };
    onDisk({ [api.path]: api.text });
    vi.spyOn(commands, "fsReadDir").mockResolvedValueOnce({
      status: "ok",
      data: [
        {
          path: api.path,
          name: "OwnersApi.java",
          kind: "file",
          size: 1,
          mtimeMs: 0,
          ignored: true,
          excluded: true,
          hidden: false,
        },
      ],
    });
    routeSourceTouched(api.path);
    expect(await urls()).toEqual([]);
  });

  it("keeps the full scan's order, which decides between interfaces of the same name", async () => {
    const api = (dir: string) => ({
      path: `/p/${dir}/Api.java`,
      text: `package ${dir};\npublic interface Api { @GetMapping("/base/${dir}") String list(); }`,
    });
    const rest = {
      path: "/p/src/Rest.java",
      text: `package src;\n@RestController class Rest implements Api { public String list() { return ""; } }`,
    };
    scanSources.mockResolvedValue({ status: "ok", data: [rest, api("z")] });
    dispose = registerSpringEndpointProvider();
    expect(await urls()).toEqual(["/base/z /p/src/Rest.java"]);
    onDisk({ [api("a").path]: api("a").text });
    emitLocalIdeEvent({ type: "fsChanged", created: [ipcPath(api("a").path)], modified: [], removed: [] });
    const updated = await urls();
    expect(updated).toEqual(await rescanned([api("a"), rest, api("z")]));
  });

  it("ignores deleted files and folders that hold no indexed source", async () => {
    scanSources.mockResolvedValue({ status: "ok", data: [controller("AController", '"/a"')] });
    dispose = registerSpringEndpointProvider();
    await urls();
    const listener = vi.fn();
    const off = onEndpointsChanged(listener);
    emitLocalIdeEvent({
      type: "fsChanged",
      created: [],
      modified: [],
      removed: [ipcPath("/p/notes.txt"), ...Array.from({ length: 51 }, (_, i) => ipcPath(`/p/out/${i}.png`))],
    });
    off();
    expect(listener).not.toHaveBeenCalled();
    await urls();
    expect(scanSources).toHaveBeenCalledTimes(1);
  });

  it("ignores deleted files in a project without Spring sources", async () => {
    scanSources.mockResolvedValue({ status: "ok", data: [] });
    dispose = registerSpringEndpointProvider();
    await urls();
    const listener = vi.fn();
    const off = onEndpointsChanged(listener);
    emitLocalIdeEvent({ type: "fsChanged", created: [], modified: [], removed: [ipcPath("/p/notes.txt")] });
    off();
    expect(listener).not.toHaveBeenCalled();
  });

  it("keeps a file changed while its folder was deleted and restored", async () => {
    const a = controller("AController", '"/a"');
    scanSources.mockResolvedValue({ status: "ok", data: [a] });
    dispose = registerSpringEndpointProvider();
    await urls();
    const a2 = controller("AController", '"/a2"');
    onDisk({ [a.path]: a2.text });
    changed(a.path);
    emitLocalIdeEvent({ type: "fsChanged", created: [], modified: [], removed: [ipcPath("/p/src")] });
    emitLocalIdeEvent({ type: "fsChanged", created: [ipcPath("/p/src")], modified: [], removed: [] });
    expect(await urls()).toEqual(await rescanned([a2]));
  });

  it("reads a closed file again, dropping what an editor held unsaved", async () => {
    const a = controller("AController", '"/a"');
    scanSources.mockResolvedValue({ status: "ok", data: [a] });
    dispose = registerSpringEndpointProvider();
    await urls();
    onDisk({ [a.path]: controller("AController", '"/unsaved"').text });
    changed(a.path);
    expect(await urls()).toEqual(["/unsaved/list /p/src/AController.java"]);
    onDisk({ [a.path]: a.text });
    routeSourceTouched(a.path);
    expect(await urls()).toEqual(["/a/list /p/src/AController.java"]);
  });

  it("rescans after more changed files than it updates one by one", async () => {
    scanSources.mockResolvedValue({ status: "ok", data: [] });
    dispose = registerSpringEndpointProvider();
    await urls();
    changed(...Array.from({ length: 51 }, (_, i) => `/p/src/C${i}.java`));
    await urls();
    expect(scanSources).toHaveBeenCalledTimes(2);
    expect(readTexts).not.toHaveBeenCalled();
  });
});
