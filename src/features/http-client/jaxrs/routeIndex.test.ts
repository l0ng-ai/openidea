import { afterEach, describe, expect, it, vi } from "vitest";
import { CompletionContext } from "@codemirror/autocomplete";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { _addEditor, _removeEditor, _setActiveEditor, iconAreaSource, type TextEditorHandle } from "@/editor/api";
import { commands, emitLocalIdeEvent } from "@/platform/ipc";
import { ipcPath } from "@/platform/paths";
import { useProject } from "@/platform/project";
import { useContextMenuStore, type MenuItem } from "@/ui";
import {
  onEndpointsChanged,
  provideEditorService,
  provideNotificationService,
  registerEndpointProvider,
  searchEndpoints,
} from "@/workbench/contributions";
import { matchRoutes } from "@/features/search/everywhere/routes";
import { endpointCompletion, endpointRequest } from "../endpoints";
import { endpointRow, moduleDir } from "../endpointsWindow/model";
import { resetConstantPool } from "../spring/constants";
import { copyUrlAtCaret, generateRequests, springEditorExtension, urlActionsAtCaret } from "../spring/editor";
import { configCandidates } from "../spring/request";
import { clearRouteIndex, registerSpringEndpointProvider, routeIndex } from "../spring/routeIndex";
import { endpointsFor, requestPathAt } from "../urlNavigation";
import {
  clearJaxrsRouteIndex,
  jaxrsControllersSync,
  jaxrsRouteIndex,
  mayHaveJaxrsControllers,
  registerJaxrsEndpointProvider,
} from "./routeIndex";

const copied = vi.hoisted(() => [] as string[]);
vi.mock("@/platform/clipboard", () => ({ writeClipboardText: async (text: string) => void copied.push(text) }));

const scanSources = vi.spyOn(commands, "springRouteSources");
const readTexts = vi.spyOn(commands, "fsReadTexts");
const readText = vi.spyOn(commands, "fsReadText");
const readDir = vi.spyOn(commands, "fsReadDir");
const findFilesNamed = vi.spyOn(commands, "findFilesNamed");
const scratchesDir = vi.spyOn(commands, "fsScratchesDir");
const createFile = vi.spyOn(commands, "fsCreateFile");

const USER_RESOURCE = `package com.example;

import jakarta.ws.rs.*;
import jakarta.ws.rs.core.MediaType;

@Path("/users")
@Produces(MediaType.APPLICATION_JSON)
@Consumes(MediaType.APPLICATION_JSON)
public class UserResource {
    @GET
    @Path("/{id: \\\\d+}")
    public String one(@PathParam("id") long id, @QueryParam("fields") @DefaultValue("basic") String fields) {
        return "";
    }

    @POST
    public String create(NewUser payload) {
        return "";
    }

    @Path("/{id}/orders")
    public OrderSubResource orders(@PathParam("id") long id) {
        return new OrderSubResource();
    }
}
`;

const ORDER_SUB = `package com.example;

import jakarta.ws.rs.*;

public class OrderSubResource {
    @GET
    @Path("/{orderId}")
    public String show(@PathParam("orderId") long orderId) {
        return "";
    }
}
`;

const NEW_USER_DTO = `package com.example;
public class NewUser {
    String email;
    int age;
}
`;

const APP_PROPS = `quarkus.rest.path=/api
quarkus.http.port=9090
quarkus.http.root-path=/shop
`;

let disposers: (() => void)[] = [];

function setDisk(files: Record<string, string>) {
  readTexts.mockImplementation(async (paths) => ({
    status: "ok",
    data: paths.map((p) => files[ipcPath(String(p))] ?? null),
  }));
  readText.mockImplementation(async (p) => {
    const text = files[ipcPath(String(p))];
    return text !== undefined
      ? { status: "ok", data: text }
      : { status: "error", error: { kind: "notFound", message: "missing" } };
  });
  findFilesNamed.mockImplementation(async (name) => ({
    status: "ok",
    data: Object.keys(files).filter((p) => p.endsWith(`/${name}`)),
  }));
  readDir.mockResolvedValue({ status: "ok", data: [] });
}

function openProject(root = "/p") {
  useProject.setState({
    project: {
      root,
      name: "shop-service",
      settings: {},
      trusted: true,
      isGit: false,
    },
  });
}

afterEach(() => {
  for (const d of disposers.reverse()) d();
  disposers = [];
  clearJaxrsRouteIndex();
  clearRouteIndex();
  copied.length = 0;
  useContextMenuStore.setState({ menu: null });
  useProject.setState({ project: null });
  scanSources.mockReset();
  readTexts.mockReset();
  readText.mockReset();
  readDir.mockReset();
  findFilesNamed.mockReset();
  scratchesDir.mockReset();
  createFile.mockReset();
});

const labels = (items: MenuItem[]) => items.map((i) => ("label" in i && i.label) || ("action" in i && i.action));

describe("JAX-RS endpoint provider integration", () => {
  it("feeds Search Everywhere, Endpoints window, .http completion, URL navigation and coalesces Java scans", async () => {
    openProject("/p");
    const userPath = "/p/src/main/java/com/example/UserResource.java";
    const subPath = "/p/src/main/java/com/example/OrderSubResource.java";
    const propsPath = "/p/src/main/resources/application.properties";
    scanSources.mockResolvedValue({
      status: "ok",
      data: [
        { path: userPath, text: USER_RESOURCE },
        { path: subPath, text: ORDER_SUB },
      ],
    });
    setDisk({
      [userPath]: USER_RESOURCE,
      [subPath]: ORDER_SUB,
      [propsPath]: APP_PROPS,
    });
    disposers.push(registerSpringEndpointProvider(), registerJaxrsEndpointProvider());

    const all = await searchEndpoints("/p");
    // Concurrent Spring + JAX-RS providers coalesce into a single backend scan call.
    expect(scanSources).toHaveBeenCalledTimes(1);
    expect(all.map((e) => `${e.method} ${e.url}`)).toEqual([
      "GET /api/users/{id}",
      "POST /api/users",
      "GET /api/users/{id}/orders/{orderId}",
    ]);
    expect(all.every((e) => e.framework === "JAX-RS")).toBe(true);

    // Search Everywhere Endpoints tab ranking.
    const matched = matchRoutes(all, "GET /api/users", 10);
    expect(matched.items.map((i) => i.display)).toContain("GET /api/users/{id}");
    expect(matched.items.map((i) => i.display)).toContain("GET /api/users/{id}/orders/{orderId}");

    // Endpoints tool window row model reports framework "JAX-RS".
    const row = endpointRow(all[0]!, 0, useProject.getState().project);
    expect(row.framework).toBe("JAX-RS");
    expect(row.target).toBe("UserResource.one");

    // `.http` URL completion suggests normalized JAX-RS routes with `{{var}}`.
    const httpDoc = EditorState.create({ doc: "GET {{host}}/api/us" });
    const completion = await endpointCompletion(new CompletionContext(httpDoc, httpDoc.doc.length, true));
    expect(completion?.options.map((o) => o.label)).toEqual([
      "/api/users/{{id}}",
      "/api/users/{{id}}/orders/{{orderId}}",
    ]);

    // `.http` URL navigation resolves both root and sub-resource endpoints.
    expect(endpointsFor(all, "GET", "/shop/api/users/42/orders/99").map((e) => e.methodName)).toEqual(["show"]);

    // Endpoints tool window HTTP request generation honors Quarkus port & root path.
    expect(await endpointRequest(all[0]!)).toContain("GET http://localhost:9090/shop/api/users/{{id}}");
  });

  it("updates incrementally when a resource file or application.properties changes", async () => {
    openProject("/p");
    const userPath = "/p/src/main/java/com/example/UserResource.java";
    const propsPath = "/p/src/main/resources/application.properties";
    const disk: Record<string, string> = {
      [userPath]: USER_RESOURCE,
      [propsPath]: "quarkus.rest.path=/v1\n",
    };
    scanSources.mockResolvedValue({ status: "ok", data: [{ path: userPath, text: USER_RESOURCE }] });
    setDisk(disk);
    disposers.push(registerJaxrsEndpointProvider());

    expect((await jaxrsRouteIndex("/p")).map((e) => e.url)).toEqual(["/v1/users/{id}", "/v1/users"]);

    // Updating `application.properties` refreshes the Quarkus prefix without a full Java rescan.
    disk[propsPath] = "quarkus.rest.path=/v2\n";
    emitLocalIdeEvent({ type: "fsChanged", created: [], modified: [ipcPath(propsPath)], removed: [] });
    expect((await jaxrsRouteIndex("/p")).map((e) => e.url)).toEqual(["/v2/users/{id}", "/v2/users"]);
    expect(scanSources).toHaveBeenCalledTimes(1);

    // Updating the resource file refreshes its route incrementally.
    disk[userPath] = USER_RESOURCE.replace('"/users"', '"/accounts"');
    emitLocalIdeEvent({ type: "fsChanged", created: [], modified: [ipcPath(userPath)], removed: [] });
    expect((await jaxrsRouteIndex("/p")).map((e) => e.url)).toEqual(["/v2/accounts/{id}", "/v2/accounts"]);
    expect(scanSources).toHaveBeenCalledTimes(1);

    // Adding the first resource in another module loads that module's existing application.properties.
    const modBPath = "/p/mod-b/src/main/java/com/b/BillingResource.java";
    const modBProps = "/p/mod-b/src/main/resources/application.properties";
    disk[modBPath] =
      `package com.b;\nimport jakarta.ws.rs.*;\n@Path("/bills")\npublic class BillingResource { @GET public String list() { return ""; } }\n`;
    disk[modBProps] = "quarkus.rest.path=/billing\n";
    emitLocalIdeEvent({ type: "fsChanged", created: [ipcPath(modBPath)], modified: [], removed: [] });
    expect((await jaxrsRouteIndex("/p")).map((e) => e.url)).toEqual([
      "/billing/bills",
      "/v2/accounts/{id}",
      "/v2/accounts",
    ]);

    // Deleting a module folder drops every indexed resource beneath it.
    delete disk[modBPath];
    emitLocalIdeEvent({ type: "fsChanged", created: [], modified: [], removed: [ipcPath("/p/mod-b")] });
    expect((await jaxrsRouteIndex("/p")).map((e) => e.url)).toEqual(["/v2/accounts/{id}", "/v2/accounts"]);
  });

  it("loads sub-resource classes that only use a custom @HttpMethod without importing ws.rs", async () => {
    openProject("/p");
    const metaPath = "/p/src/main/java/com/example/LOCK.java";
    const constPath = "/p/src/main/java/com/example/ApiPaths.java";
    const rootPath = "/p/src/main/java/com/example/RootResource.java";
    const subPath = "/p/src/main/java/com/example/LockSubResource.java";
    const meta = `package com.example;
import jakarta.ws.rs.HttpMethod;
@HttpMethod("LOCK")
public @interface LOCK {}
`;
    const apiPaths = `package com.example;
public class ApiPaths {
    public static final String LOCKS = "/locks";
}
`;
    const rootSrc = `package com.example;
import jakarta.ws.rs.Path;
@Path(ApiPaths.LOCKS)
public class RootResource {
    @Path("/{id}")
    public LockSubResource lock() { return new LockSubResource(); }
}
`;
    const subSrc = `package com.example;
public class LockSubResource {
    @LOCK
    public void acquire() {}
}
`;
    scanSources.mockResolvedValue({
      status: "ok",
      data: [
        { path: metaPath, text: meta },
        { path: rootPath, text: rootSrc },
      ],
    });
    setDisk({ [metaPath]: meta, [constPath]: apiPaths, [rootPath]: rootSrc, [subPath]: subSrc });
    disposers.push(registerJaxrsEndpointProvider());

    const routes = await jaxrsRouteIndex("/p");
    expect(routes.map((r) => `${r.method} ${r.url} (${r.controller}.${r.methodName})`)).toEqual([
      "LOCK /locks/{id} (LockSubResource.acquire)",
    ]);

    // Custom @HttpMethod verbs also complete in `.http`, navigate from request lines and filter in Search Everywhere.
    const httpDoc = EditorState.create({ doc: "LOCK {{host}}/lo" });
    const completion = await endpointCompletion(new CompletionContext(httpDoc, httpDoc.doc.length, true));
    expect(completion?.options.map((o) => o.label)).toEqual(["/locks/{{id}}"]);

    const navDoc = EditorState.create({ doc: "LOCK http://localhost:8080/locks/7" }).doc;
    const target = requestPathAt(navDoc, navDoc.length - 1);
    expect(target).toMatchObject({ method: "LOCK", path: "/locks/7" });
    expect(endpointsFor(routes, target!.method, target!.path).map((e) => e.methodName)).toEqual(["acquire"]);

    expect(matchRoutes(routes, "LOCK /locks", 10).items.map((i) => i.display)).toEqual(["LOCK /locks/{id}"]);

    // Non-standard uppercase words must NOT match wildcard `*` endpoints or break pre-request scripts / body text.
    disposers.push(
      registerEndpointProvider({
        id: "test.wildcard",
        endpoints: async () => [
          {
            method: "*",
            url: "/any",
            controller: "Any",
            methodName: "any",
            path: "/p/any.txt",
            rel: "any.txt",
            line: 0,
            col: 0,
          },
        ],
      }),
    );
    const todoDoc = EditorState.create({ doc: "TODO /" });
    expect((await endpointCompletion(new CompletionContext(todoDoc, todoDoc.doc.length, true)))?.options).toEqual([]);
    const scriptDoc = EditorState.create({
      doc: `< {%\nconst ratio = TOTAL / count;\n%}\nLOCK {{host}}/lo`,
    });
    expect(
      (await endpointCompletion(new CompletionContext(scriptDoc, scriptDoc.doc.length, true)))?.options.map(
        (o) => o.label,
      ),
    ).toEqual(["/locks/{{id}}"]);
    const bodyDoc = EditorState.create({
      doc: `POST http://localhost:8080/locks/1\n\nSEE https://example.com/any`,
    }).doc;
    expect(requestPathAt(bodyDoc, bodyDoc.length - 1)).toBeNull();
    expect(endpointsFor([{ ...routes[0]!, method: "*" }], "SEE", "/any")).toEqual([]);

    // Custom-@HttpMethod-only sub-resource editor recovers its gutter icons after a full cache clear.
    const lockView = new EditorView({
      doc: subSrc,
      extensions: springEditorExtension({ doc: 5, path: subPath, language: "java", uiMode: null, readOnly: false }),
    });
    try {
      await vi.waitFor(() => expect(lockView.state.facet(iconAreaSource)[0]!.markers(lockView).size).toBe(2));
      emitLocalIdeEvent({ type: "fsChanged", created: [], modified: [], removed: [], ignoreRules: ["**/.gitignore"] });
      await vi.waitFor(() => expect(lockView.state.facet(iconAreaSource)[0]!.markers(lockView).size).toBe(2));
    } finally {
      lockView.destroy();
    }
  });

  it("shows URL actions, Copy Full URL, gutter icons and generated requests on JAX-RS resources and sub-resources", async () => {
    openProject("/p");
    const userPath = "/p/src/main/java/com/example/UserResource.java";
    const subPath = "/p/src/main/java/com/example/OrderSubResource.java";
    const dtoPath = "/p/src/main/java/com/example/NewUser.java";
    const propsPath = "/p/src/main/resources/application.properties";
    scanSources.mockResolvedValue({
      status: "ok",
      data: [
        { path: userPath, text: USER_RESOURCE },
        { path: subPath, text: ORDER_SUB },
      ],
    });
    setDisk({
      [userPath]: USER_RESOURCE,
      [subPath]: ORDER_SUB,
      [dtoPath]: NEW_USER_DTO,
      [propsPath]: APP_PROPS,
    });
    scratchesDir.mockResolvedValue({ status: "ok", data: "/scratches" });
    createFile.mockResolvedValue({ status: "ok", data: null });
    disposers.push(registerJaxrsEndpointProvider());

    const view = new EditorView({
      doc: USER_RESOURCE,
      extensions: springEditorExtension({ doc: 1, path: userPath, language: "java", uiMode: null, readOnly: false }),
    });
    const handle = { view, ctx: { doc: 1, path: userPath, language: "java" } } as unknown as TextEditorHandle;
    _addEditor(handle);
    _setActiveEditor(handle);
    try {
      // Both class `@Path("/users")` and method `@Path("/{id: \\d+}")` get the globe URL action widget,
      // and the async project pass applies Quarkus `quarkus.rest.path=/api` to the gutter marks.
      await vi.waitFor(() => {
        expect(view.dom.querySelectorAll('button[aria-label="Actions for URL"]')).toHaveLength(2);
        const titles: string[] = [];
        view.state
          .facet(iconAreaSource)[0]!
          .markers(view)
          .between(0, view.state.doc.length, (_from, _to, m) => {
            const dom = m.toDOM?.(view);
            if (dom instanceof HTMLElement) titles.push(dom.title);
          });
        expect(titles).toContain("GET /api/users/{id}");
      });
      // Class + 2 endpoint methods get JAX-RS gutter icons, independent of `springRequests`,
      // while respecting the global `showGutterIcons: false` switch.
      expect(view.state.facet(iconAreaSource)[0]!.markers(view).size).toBe(3);
      const prevSettings = useProject.getState().settings;
      useProject.setState({
        settings: { ...prevSettings, editor: { ...prevSettings?.editor, gutterIconsDisabled: ["springRequests"] } },
      });
      expect(view.state.facet(iconAreaSource)[0]!.markers(view).size).toBe(3);
      useProject.setState({
        settings: { ...prevSettings, editor: { ...prevSettings?.editor, showGutterIcons: false } },
      });
      expect(view.state.facet(iconAreaSource)[0]!.markers(view).size).toBe(0);
      useProject.setState({ settings: prevSettings });

      // Copy Full URL resolves Quarkus `quarkus.rest.path`, `quarkus.http.port` and `quarkus.http.root-path`.
      await copyUrlAtCaret({ offset: USER_RESOURCE.indexOf("/{id:") });
      await copyUrlAtCaret({ offset: USER_RESOURCE.indexOf('"/users"') });
      expect(copied).toEqual(["http://localhost:9090/shop/api/users/{{id}}", "http://localhost:9090/shop/api/users"]);

      // Actions for URL popup on method `@Path`.
      view.dispatch({ selection: { anchor: USER_RESOURCE.indexOf("/{id:") } });
      urlActionsAtCaret();
      const items = useContextMenuStore.getState().menu!.items.slice(1);
      expect(labels(items)).toEqual(["Copy Full URL", "Generate Request in HTTP Client", "http.showModuleEndpoints"]);

      // Generated request carries `@Produces` (`Accept`), `@Consumes` (`Content-Type`) and DTO skeleton.
      const dispatched: { changes?: { insert?: string } }[] = [];
      provideEditorService({ openFile: async () => undefined } as never);
      provideNotificationService({ notify: () => undefined } as never);
      const scratchEditor = {
        view: {
          state: { doc: { toString: () => "" } },
          dispatch: (spec: { changes?: { insert?: string } }) => void dispatched.push(spec),
        },
        ctx: { doc: 2, path: "/scratches/generated-requests.http", language: "http" },
      } as unknown as TextEditorHandle;
      _addEditor(scratchEditor);
      try {
        const endpoints = await jaxrsRouteIndex("/p");
        expect(endpoints).toHaveLength(3);
        const target = (await import("./routeIndex")).jaxrsControllersSync("/p", userPath, USER_RESOURCE)[0]!;
        const createEp = target.endpoints.find((e) => e.methodName === "create")!;
        await generateRequests(userPath, USER_RESOURCE, [{ endpoint: createEp }]);
      } finally {
        _removeEditor(scratchEditor);
      }
      const generated = dispatched[0]?.changes?.insert ?? "";
      expect(generated).toContain("POST http://localhost:9090/shop/api/users");
      expect(generated).toContain("Accept: application/json");
      expect(generated).toContain("Content-Type: application/json");
      expect(generated).toContain('"email": ""');
      expect(generated).toContain('"age": 0');
    } finally {
      _removeEditor(handle);
      view.destroy();
    }

    // Opening the sub-resource file shows its parent-prefixed path in URL actions & Copy Full URL.
    copied.length = 0;
    const subView = new EditorView({
      doc: ORDER_SUB,
      extensions: springEditorExtension({ doc: 3, path: subPath, language: "java", uiMode: null, readOnly: false }),
    });
    const subHandle = {
      view: subView,
      ctx: { doc: 3, path: subPath, language: "java" },
    } as unknown as TextEditorHandle;
    _addEditor(subHandle);
    _setActiveEditor(subHandle);
    try {
      await vi.waitFor(() =>
        expect(subView.dom.querySelectorAll('button[aria-label="Actions for URL"]')).toHaveLength(1),
      );
      await copyUrlAtCaret({ offset: ORDER_SUB.indexOf("/{orderId}") });
      expect(copied).toEqual(["http://localhost:9090/shop/api/users/{{id}}/orders/{{orderId}}"]);

      // Marking a file changed (pending > 0) keeps the warm snapshot for synchronous editor lookups.
      emitLocalIdeEvent({ type: "fsChanged", created: [], modified: [ipcPath(userPath)], removed: [] });
      expect(jaxrsControllersSync("/p", subPath, ORDER_SUB)[0]?.endpoints[0]?.paths).toEqual([
        "/api/users/{id}/orders/{orderId}",
      ]);
    } finally {
      _removeEditor(subHandle);
      subView.destroy();
    }
  });

  it("indexes generated OpenAPI interfaces under their owning module and transitive Application subclasses", async () => {
    openProject("/p");
    const baseAppPath = "/p/svc/src/main/java/com/acme/BaseApp.java";
    const appPath = "/p/svc/src/main/java/com/acme/MyApp.java";
    const genApiPath = "/p/svc/target/generated-sources/openapi/src/main/java/com/acme/OrdersApi.java";
    const baseApp = `package com.acme;
import jakarta.ws.rs.core.Application;
public abstract class BaseApp extends Application {}
`;
    const myApp = `package com.acme;
import jakarta.ws.rs.ApplicationPath;
@ApplicationPath("/rest")
public class MyApp extends BaseApp {}
`;
    const genApi = `package com.acme;
import jakarta.ws.rs.*;
@Path("/orders")
public interface OrdersApi {
    @GET
    @Path("/{id}")
    String get(@PathParam("id") String id);
}
`;
    scanSources.mockResolvedValue({
      status: "ok",
      data: [
        { path: baseAppPath, text: baseApp },
        { path: appPath, text: myApp },
        { path: genApiPath, text: genApi },
      ],
    });
    setDisk({ [baseAppPath]: baseApp, [appPath]: myApp, [genApiPath]: genApi });
    disposers.push(registerSpringEndpointProvider(), registerJaxrsEndpointProvider());

    // Generated interface inherits `/p/svc`'s `@ApplicationPath("/rest")` via `BaseApp`, resolves its owning
    // module `/p/svc` for host config and module scope, and is ignored by Spring.
    expect(await jaxrsRouteIndex("/p")).toMatchObject([
      { method: "GET", url: "/rest/orders/{id}", controller: "OrdersApi", methodName: "get" },
    ]);
    expect(await routeIndex("/p")).toEqual([]);
    expect(moduleDir(genApiPath, useProject.getState().project)).toBe("/p/svc");
    expect(configCandidates(genApiPath, "/p")[0]).toBe("/p/svc/src/main/resources/application.properties");
  });

  it("coalesces ignoreRules rescans into one walk, preserves Snapshot constants, and clears quarkusPaths on resources dir deletion", async () => {
    openProject("/p");
    const appConstPath = "/p/src/main/java/com/acme/AppConsts.java";
    const appPath = "/p/src/main/java/com/acme/App.java";
    const resPath = "/p/src/main/java/com/acme/UsersController.java";
    const propsPath = "/p/src/main/resources/application.properties";
    const appConsts = `package com.acme;\npublic class AppConsts { public static final String ROOT = "/const-api"; }\n`;
    const appSrc = `package com.acme;\nimport jakarta.ws.rs.ApplicationPath;\nimport jakarta.ws.rs.core.Application;\n@ApplicationPath(AppConsts.ROOT)\npublic class App extends Application {}\n`;
    const resSrc = `package com.acme;\nimport jakarta.ws.rs.*;\n@Path("/users")\npublic class UsersController { @GET public String list() { return ""; } }\n`;
    const disk: Record<string, string> = {
      [appConstPath]: appConsts,
      [appPath]: appSrc,
      [resPath]: resSrc,
      [propsPath]: "quarkus.rest.path=/q\n",
    };
    scanSources.mockResolvedValue({
      status: "ok",
      data: [
        { path: appPath, text: appSrc },
        { path: resPath, text: resSrc },
      ],
    });
    setDisk(disk);
    disposers.push(registerSpringEndpointProvider(), registerJaxrsEndpointProvider());
    // Simulate Endpoints tool window synchronously refreshing on every `endpointsChanged`.
    disposers.push(
      onEndpointsChanged(() => {
        void searchEndpoints("/p");
      }),
    );

    expect((await searchEndpoints("/p")).map((e) => e.url)).toEqual(["/const-api/users"]);
    // JAX-RS resource named `*Controller` must NOT leak into Spring's index.
    expect(await routeIndex("/p")).toEqual([]);
    // Plain unrelated Java file short-circuits cleanly without parsing or world-building.
    expect(mayHaveJaxrsControllers("/p", "/p/src/main/java/com/acme/PlainDto.java", "class PlainDto {}")).toBe(false);

    // Resetting the global ConstantPool (e.g. pom.xml edit) preserves snapshot constants for overlay lookups.
    resetConstantPool();
    expect(jaxrsControllersSync("/p", resPath, resSrc)[0]?.endpoints[0]?.paths).toEqual(["/const-api/users"]);

    // `ignoreRules` rescan must trigger only ONE additional backend walk across both Spring and JAX-RS.
    scanSources.mockClear();
    emitLocalIdeEvent({ type: "fsChanged", created: [], modified: [], removed: [], ignoreRules: ["**/.gitignore"] });
    await vi.waitFor(() => expect(scanSources).toHaveBeenCalledTimes(1));

    // Deleting `src/main/resources` clears cached `quarkusPaths` so the deleted prefix is not retained.
    scanSources.mockResolvedValue({ status: "ok", data: [{ path: resPath, text: resSrc }] });
    delete disk[appPath];
    clearJaxrsRouteIndex();
    expect((await jaxrsRouteIndex("/p")).map((e) => e.url)).toEqual(["/q/users"]);
    delete disk[propsPath];
    emitLocalIdeEvent({
      type: "fsChanged",
      created: [],
      modified: [],
      removed: [ipcPath("/p/src/main/resources")],
    });
    expect((await jaxrsRouteIndex("/p")).map((e) => e.url)).toEqual(["/users"]);
  });

  it("does not reuse an in-flight scan across project switches or cache stale Quarkus config across edits", async () => {
    openProject("/proj-a");
    let resolveA!: (v: { status: "ok"; data: { path: string; text: string }[] }) => void;
    scanSources.mockImplementationOnce(
      () =>
        new Promise((r) => {
          resolveA = r;
        }),
    );
    scanSources.mockResolvedValueOnce({
      status: "ok",
      data: [
        {
          path: "/proj-b/src/main/java/BResource.java",
          text: `import jakarta.ws.rs.*;\n@Path("/b")\npublic class BResource { @GET public String get() { return ""; } }`,
        },
      ],
    });
    const propsPath = "/proj-b/src/main/resources/application.properties";
    let readCount = 0;
    let resolveFirstRead!: (v: { status: "ok"; data: (string | null)[] }) => void;
    readTexts.mockImplementation((paths) => {
      readCount++;
      if (readCount === 1) {
        return new Promise((r) => {
          resolveFirstRead = r;
        });
      }
      return Promise.resolve({
        status: "ok",
        data: paths.map((p) => (ipcPath(String(p)) === propsPath ? "quarkus.rest.path=/fresh\n" : null)),
      });
    });
    readDir.mockResolvedValue({ status: "ok", data: [] });
    findFilesNamed.mockResolvedValue({ status: "ok", data: [] });
    disposers.push(registerJaxrsEndpointProvider());

    // Start scan for /proj-a, then immediately switch to /proj-b before /proj-a resolves.
    const pA = jaxrsRouteIndex("/proj-a");
    openProject("/proj-b");
    const pB = jaxrsRouteIndex("/proj-b");
    resolveA({ status: "ok", data: [] });
    await pA;

    // While /proj-b's first config read is suspended, `application.properties` changes on disk.
    await vi.waitFor(() => expect(readCount).toBe(1));
    emitLocalIdeEvent({ type: "fsChanged", created: [], modified: [ipcPath(propsPath)], removed: [] });
    resolveFirstRead({ status: "ok", data: ["quarkus.rest.path=/stale\n", null, null] });
    await pB;

    // Next query must NOT serve `/stale` from the discarded config cache.
    expect((await jaxrsRouteIndex("/proj-b")).map((e) => e.url)).toEqual(["/fresh/b"]);
    expect(scanSources).toHaveBeenCalledTimes(2);
  });

  it("recomputes editor URL actions after loading an external constants class for an unresolved @Path", async () => {
    openProject("/p");
    const resPath = "/p/src/main/java/com/example/ConstResource.java";
    const constPath = "/p/src/main/java/com/example/ApiPaths.java";
    const resSrc = `package com.example;
import jakarta.ws.rs.*;

@Path(ApiPaths.USERS)
public class ConstResource {
    @GET
    @Path("/all")
    public String all() { return ""; }
}
`;
    const constSrc = `package com.example;
public class ApiPaths {
    public static final String USERS = "/const-users";
}
`;
    scanSources.mockResolvedValue({ status: "ok", data: [] });
    setDisk({ [resPath]: resSrc, [constPath]: constSrc });
    disposers.push(registerJaxrsEndpointProvider());

    // Prime empty project snapshot before opening an unsaved editor referencing `ApiPaths.USERS`.
    await jaxrsRouteIndex("/p");
    const view = new EditorView({
      doc: resSrc,
      extensions: springEditorExtension({ doc: 4, path: resPath, language: "java", uiMode: null, readOnly: false }),
    });
    const handle = { view, ctx: { doc: 4, path: resPath, language: "java" } } as unknown as TextEditorHandle;
    _addEditor(handle);
    _setActiveEditor(handle);
    try {
      await vi.waitFor(() => {
        expect(view.dom.querySelectorAll('button[aria-label="Actions for URL"]')).toHaveLength(1);
        expect(view.state.facet(iconAreaSource)[0]!.markers(view).size).toBe(2);
      });
      await copyUrlAtCaret({ offset: resSrc.indexOf('"/all"') });
      expect(copied).toEqual(["http://localhost:8080/const-users/all"]);
    } finally {
      _removeEditor(handle);
      view.destroy();
    }
  });
});
