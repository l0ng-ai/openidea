/**
 * HTTP Client (IDEA's `.http` / `.rest` files): highlighting, ▶ gutter per
 * request, environments, Run All, and a tool window with the responses and
 * their history, and requests generated from Spring Web mappings in Java /
 * Kotlin sources (`spring/`). Parsing, variable resolution and sending happen in Rust
 * (`ide-http`).
 */
import { activeEditor, registerEditorContribution, registerLanguageMode } from "@/editor/api";
import { executeAction, getAction, registerActions } from "@/platform/actions";
import { call, commands, emitLocalIdeEvent, IpcError, isTauri } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { scratchesDir } from "@/platform/scratchesDir";
import { lazyComponent } from "@/ui";
import {
  editorService,
  notifications,
  provideHttpClientEnvironmentService,
  registerEndpointProvider,
  registerMenuGroup,
  registerServiceView,
  registerToolWindow,
  showServiceView,
  toolWindowService,
} from "@/workbench/contributions";
import { registerFileNavigation } from "./fileNavigation";
import { registerUrlNavigation } from "./urlNavigation";
import { registerVariableNavigation } from "./variableNavigation";
import {
  HTTP_LANGUAGE,
  copyAsCurlMenuItems,
  copyAtCaret as copyHttpAtCaret,
  httpEditorExtension,
  runAtCaret as runHttpAtCaret,
} from "./editor";
import { httpLanguageDescription } from "./language";
import { SERVICE_VIEW, openEnvironmentFile, resetHttpClient, runAll, setEnvironment, useHttpClient } from "./store";
import {
  GENERATE_CONTROLLER_REQUESTS,
  GENERATE_REQUEST,
  COPY_URL,
  copyUrlAtCaret,
  MODULE_ENDPOINTS,
  URL_ACTIONS,
  urlActionsAtCaret,
  springTarget,
  generateAtCaret,
  menuGroupItems,
  springEditorExtension,
} from "./spring/editor";
import { endpointEditorExtension, OPEN_ENDPOINT, openEndpoint } from "./endpoints";
import { moduleDir } from "./endpointsWindow/model";
import { installEndpointsStore, refreshEndpoints } from "./endpointsWindow/store";

const ENDPOINTS_WINDOW = "endpoints";
const EndpointsView = lazyComponent<{ id: string }>(() =>
  import("./endpointsWindow/EndpointsView").then((m) => m.EndpointsView),
);
const EndpointsHeaderActions = lazyComponent<{ id: string }>(() =>
  import("./endpointsWindow/EndpointsView").then((m) => m.EndpointsHeaderActions),
);
import type { EndpointEntry } from "@/workbench/contributions";
import { registerJaxrsEndpointProvider } from "./jaxrs/routeIndex";
import { registerSpringEndpointProvider } from "./spring/routeIndex";
import {
  feignEditorExtension,
  feignMenuItems,
  FIND_FEIGN_CLIENTS,
  GO_TO_FEIGN_ENDPOINT,
  navigateFeign,
  registerFeignNavigation,
} from "./spring/feignNavigation";

const SPRING_WHEN = "editorLangId == java || editorLangId == kotlin";

export const NEW_REQUEST_TEMPLATE = `### Example request
# Variables come from http-client.env.json / http-client.private.env.json
# next to this file or in the project root: {{host}}
GET https://example.com/
Accept: application/json

###
`;

function activeHttpEditor() {
  const e = activeEditor();
  return e && e.ctx.language === HTTP_LANGUAGE ? e : null;
}

function filePath(path: string, virtual?: boolean): string | null {
  return virtual ? null : path;
}

async function runAtCaret() {
  const e = activeHttpEditor();
  if (!e) return;
  await runHttpAtCaret(e.view, filePath(e.ctx.path, e.ctx.virtual));
}

/** New › HTTP Request in `directory`: the name prompt of the file templates (features/templates), with the example body. */
async function copyAtCaret() {
  const e = activeHttpEditor();
  if (!e) return;
  await copyHttpAtCaret(e.view, filePath(e.ctx.path, e.ctx.virtual));
}

function addEnvironment(isPrivate: boolean) {
  const e = activeHttpEditor();
  const path = e && filePath(e.ctx.path, e.ctx.virtual);
  if (path) void openEnvironmentFile(path, isPrivate);
}

function newRequestArg(directory: string) {
  return {
    directory,
    template: {
      id: "http-request",
      name: "HTTP Request",
      icon: "file-http",
      extension: "http",
      nameStyle: "asis",
      kinds: [{ id: "request", label: "HTTP Request", body: NEW_REQUEST_TEMPLATE }],
    },
  };
}

function directoryArg(arg: unknown): string | null {
  const dir = (arg as { directory?: unknown } | undefined)?.directory;
  return typeof dir === "string" && dir ? dir : null;
}

/** New HTTP Request: `requests[_n].http` in `directory`, else a scratch, with an example request. */
async function newRequest(directory?: string) {
  try {
    const dir = directory ?? (await scratchesDir());
    if (directory) {
      try {
        await call(commands.fsCreateDir(dir));
      } catch (e) {
        if (!(e instanceof IpcError && e.kind === "alreadyExists")) throw e;
      }
    }
    const names = new Set((await call(commands.fsReadDir(dir))).map((e) => e.name.toLowerCase()));
    let name = "requests.http";
    for (let i = 1; names.has(name); i++) name = `requests_${i}.http`;
    const path = `${dir}/${name}`;
    await call(commands.fsCreateFile(path));
    emitLocalIdeEvent({ type: "fsChanged", created: [path], modified: [], removed: [] });
    await editorService().openFile(path, { focus: true });
    const e = activeEditor();
    if (e?.ctx.path === path) e.view.dispatch({ changes: { from: 0, insert: NEW_REQUEST_TEMPLATE } });
  } catch (e) {
    notifications().notify({
      level: "error",
      title: "Cannot create the HTTP request file",
      body: e instanceof Error ? e.message : String(e),
    });
  }
}

const HttpClientView = lazyComponent(() => import("./HttpClientView").then((m) => m.HttpClientView));
const HttpClientHeaderActions = lazyComponent(() => import("./HttpClientView").then((m) => m.HttpClientHeaderActions));

function lazyEndpointProvider(
  id: string,
  load: () => Promise<{
    register: () => () => void;
    endpoints: (root: string) => Promise<EndpointEntry[]>;
  }>,
): () => void {
  let alive = true;
  let disposeReal: (() => void) | null = null;
  let loading: Promise<(root: string) => Promise<EndpointEntry[]>> | null = null;
  const unregisterStub = registerEndpointProvider({
    id,
    endpoints: async (root) => {
      if (!root) return [];
      const fn = await (loading ??= load().then(({ register, endpoints }) => {
        if (alive) {
          unregisterStub();
          disposeReal = register();
        }
        return endpoints;
      }));
      return fn(root);
    },
  });
  return () => {
    alive = false;
    unregisterStub();
    disposeReal?.();
  };
}

export function activate(): () => void {
  const disposers = [
    installEndpointsStore(() => void import("./endpointsWindow/EndpointsView").then((m) => m.resetEndpointsView())),
    registerToolWindow({
      id: ENDPOINTS_WINDOW,
      title: "Endpoints",
      icon: "toolwindow-endpoints",
      anchor: "right",
      order: 45,
      stripe: "shown",
      component: EndpointsView,
      headerActions: EndpointsHeaderActions,
    }),
    registerSpringEndpointProvider(),
    registerJaxrsEndpointProvider(),
    lazyEndpointProvider("http.python", () =>
      import("./python/routeIndex").then((m) => ({
        register: m.registerPythonEndpointProvider,
        endpoints: m.pythonRouteIndex,
      })),
    ),
    lazyEndpointProvider("http.php", () =>
      import("./php/routeIndex").then((m) => ({
        register: m.registerPhpEndpointProvider,
        endpoints: m.phpRouteIndex,
      })),
    ),
    lazyEndpointProvider("http.aspnet", () =>
      import("./aspnet/routeIndex").then((m) => ({
        register: m.registerAspnetEndpointProvider,
        endpoints: m.aspnetRouteIndex,
      })),
    ),
    registerFeignNavigation(),
    registerVariableNavigation(),
    registerUrlNavigation(),
    registerFileNavigation(),
    useProject.subscribe((s, prev) => {
      if (s.project?.root !== prev.project?.root) resetHttpClient();
    }),
    registerLanguageMode(httpLanguageDescription),
    registerEditorContribution({ id: "http.requests", order: 56, extensions: httpEditorExtension }),
    registerEditorContribution({ id: "http.endpoints", order: 58, extensions: endpointEditorExtension }),
    registerEditorContribution({ id: "http.spring", order: 57, extensions: springEditorExtension }),
    registerEditorContribution({ id: "http.feign", order: 59, extensions: feignEditorExtension }),
    registerMenuGroup({
      id: "http.spring",
      menus: ["editor"],
      order: 40,
      items: (_menu, ctx) => [...menuGroupItems(ctx), ...feignMenuItems(ctx)],
    }),
    registerMenuGroup({
      id: "http.copyAsCurl",
      menus: ["copyPasteSpecial"],
      order: 20,
      items: (_menu, ctx) => copyAsCurlMenuItems(ctx),
    }),
    registerServiceView({
      id: SERVICE_VIEW,
      title: "HTTP Client",
      icon: "file-http",
      order: 10,
      onUse: true,
      component: HttpClientView,
      headerActions: HttpClientHeaderActions,
    }),
    registerMenuGroup({
      id: "http.new",
      menus: ["new"],
      order: 20,
      items: (_menu, { paths: [directory] }) =>
        directory ? [{ kind: "action", action: "http.newRequest", arg: { directory }, label: "HTTP Request" }] : [],
    }),
    registerActions([
      {
        id: GO_TO_FEIGN_ENDPOINT,
        title: "Go to Feign Endpoint",
        category: "Navigate",
        icon: "arrow-right",
        keywords: ["spring", "feign", "microservice", "endpoint"],
        when: SPRING_WHEN,
        run: ({ arg }) => navigateFeign("endpoint", arg),
      },
      {
        id: FIND_FEIGN_CLIENTS,
        title: "Find Feign Clients",
        category: "Navigate",
        icon: "search",
        keywords: ["spring", "feign", "client", "endpoint", "caller"],
        when: SPRING_WHEN,
        run: ({ arg }) => navigateFeign("clients", arg),
      },
      {
        id: OPEN_ENDPOINT,
        title: "Open in HTTP Client",
        category: "Tools",
        icon: "file-http",
        run: async ({ arg }) => {
          if (arg) await openEndpoint(arg as EndpointEntry);
        },
      },
      {
        id: "http.runRequest",
        title: "Run HTTP Request at Caret",
        category: "Tools",
        icon: "run",
        when: "editorTextFocus && editorLangId == http",
        run: () => runAtCaret(),
      },
      {
        id: "http.copyAsCurl",
        title: "Convert to cURL and Copy",
        category: "Tools",
        icon: "copy",
        keywords: ["curl", "http client", "copy"],
        when: "editorLangId == http",
        run: () => copyAtCaret(),
      },
      {
        id: "http.addPublicEnvironment",
        title: "Add Environment to Public File",
        description: "Opens http-client.env.json for this request file, creating it if missing",
        category: "Tools",
        keywords: ["http client", "environment", "env.json"],
        when: "editorLangId == http",
        run: () => addEnvironment(false),
      },
      {
        id: "http.addPrivateEnvironment",
        title: "Add Environment to Private File",
        description: "Opens http-client.private.env.json for this request file, creating it if missing",
        category: "Tools",
        keywords: ["http client", "environment", "env.json", "secrets"],
        when: "editorLangId == http",
        run: () => addEnvironment(true),
      },
      {
        id: "http.runAll",
        title: "Run All HTTP Requests in File",
        category: "Tools",
        icon: "gutter-run-all",
        when: "editorLangId == http",
        run: async () => {
          const e = activeHttpEditor();
          if (e) await runAll(filePath(e.ctx.path, e.ctx.virtual), e.view.state.doc.toString());
        },
      },
      {
        id: "endpoints.show",
        title: "Endpoints",
        category: "Tools",
        icon: "toolwindow-endpoints",
        keywords: ["routes", "rest", "url", "api"],
        when: "projectOpen",
        run: () => toolWindowService().show(ENDPOINTS_WINDOW, true),
      },
      {
        id: "endpoints.refresh",
        title: "Refresh Endpoints",
        category: "Tools",
        icon: "refresh",
        when: "projectOpen",
        run: () => refreshEndpoints(),
      },
      {
        id: "http.newRequest",
        title: "New HTTP Request",
        category: "Tools",
        icon: "file-http",
        keywords: ["http client", "rest", "scratch", "curl"],
        when: "projectOpen",
        // `{ directory }` (New › HTTP Request): ask for the name there, like IDEA.
        run: async ({ arg }) => {
          const directory = directoryArg(arg);
          if (directory && getAction("templates.newFromTemplate"))
            await executeAction("templates.newFromTemplate", newRequestArg(directory));
          else if (isTauri()) await newRequest(directory ?? undefined);
        },
      },
      {
        id: GENERATE_REQUEST,
        title: "Generate Request in HTTP Client",
        category: "Tools",
        icon: "file-http",
        keywords: ["spring", "request mapping", "rest", "endpoint", "http client"],
        when: SPRING_WHEN,
        run: ({ arg }) => generateAtCaret("endpoint", arg),
      },
      {
        id: GENERATE_CONTROLLER_REQUESTS,
        title: "Generate Requests for Controller",
        category: "Tools",
        icon: "file-http",
        keywords: ["spring", "request mapping", "rest", "endpoints", "http client"],
        when: SPRING_WHEN,
        run: ({ arg }) => generateAtCaret("controller", arg),
      },
      {
        id: URL_ACTIONS,
        title: "Actions for URL",
        category: "Tools",
        icon: "web",
        keywords: ["spring", "request mapping", "url", "copy"],
        when: SPRING_WHEN,
        run: () => urlActionsAtCaret(),
      },
      {
        id: COPY_URL,
        title: "Copy Full URL",
        category: "Tools",
        icon: "copy",
        keywords: ["spring", "request mapping", "url", "endpoint"],
        when: SPRING_WHEN,
        run: ({ arg }) => copyUrlAtCaret(arg),
      },
      {
        id: MODULE_ENDPOINTS,
        title: "Show All Endpoints of Module",
        category: "Tools",
        icon: "toolwindow-endpoints",
        keywords: ["spring", "routes", "rest", "url"],
        when: SPRING_WHEN,
        run: ({ arg }) => {
          const target = springTarget(arg);
          if (!target) return;
          void import("./endpointsWindow/EndpointsView").then((m) =>
            m.showModuleEndpoints(moduleDir(target.sourcePath, useProject.getState().project)),
          );
          toolWindowService().show(ENDPOINTS_WINDOW, true);
        },
      },
      {
        id: "http.showToolWindow",
        title: "HTTP Client",
        category: "Tools",
        icon: "file-http",
        keywords: ["responses", "http history"],
        when: "projectOpen",
        run: () => showServiceView(SERVICE_VIEW, true),
      },
    ]),
  ];
  provideHttpClientEnvironmentService({
    environmentsByFile: () => useHttpClient.getState().envByFile,
    setEnvironment,
  });
  disposers.push(() => provideHttpClientEnvironmentService(undefined));
  return () => disposers.reverse().forEach((d) => d());
}
