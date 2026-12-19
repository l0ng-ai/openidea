/**
 * Feature activation. Each feature exports `activate(): void | (() => void)`
 * that registers actions, tool windows, status items and services, returning
 * a disposer. The editor provides the editor service; app must install its launch
 * barrier before welcome can restore a remembered project.
 *
 * Non-core and ecosystem-specific features are registered via `lazyFeature()` so
 * their code only loads when a matching file/project opens, a tool window or
 * custom editor mounts, an IDE event arrives, or an action runs.
 */
import { useEditorRegistry } from "@/editor/api";
import { batchActionRegistrations, onActionExecuted } from "@/platform/actions";
import { call, commands, onIdeEvent } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import {
  getFileEditorProvider,
  registerFileEditorProvider,
  registerLazyRunConfigTypeLoader,
  registerMenuSlotItem,
  useServicesRunningCount,
} from "@/workbench/contributions";
import { projectHasFiles } from "@/workbench/toolwindows/availability";
import { lazyFeature } from "./lazyFeature";
import { activate as mcp } from "./mcp";
import { activate as projectTrust } from "./project-trust";
import { activate as editor } from "@/editor/core";
import { activate as editorLsp } from "@/editor/lsp";
import { activate as welcome } from "./welcome";
import { activate as projectTree } from "./project-tree";
import { activate as search } from "./search";
import { activate as dependencies } from "./dependencies";
import { activate as codeInsight } from "./code-insight";
import { activate as vcs } from "./vcs";
import { activate as terminal } from "./terminal";
import { activate as run } from "./run";
import { activate as runAnything } from "./run-anything";
import { activate as colorPreview } from "./color-preview";
import { activate as androidPreview } from "./android-preview";
import { activate as buildTools } from "./build-tools";
import { activate as build } from "./build";
import { activate as templates } from "./templates";
import { activate as todo } from "./todo";
import { activate as settings } from "./settings";
import { deferredSettingsPages } from "./deferredSettingsPages";
import { activate as app } from "./app";
import { activate as perf } from "./perf";
import { activate as plugins } from "./plugins";
import { activate as tools } from "./tools";
import { activate as scratch } from "./scratch";
import { activate as libraries } from "./libraries";
import { activate as viewers } from "./viewers";
import { activate as web } from "./web";
import { activate as analysis } from "./analysis";
import { activate as github } from "./github";
import { activate as agents } from "./agents";
import { activate as vim } from "./vim";
import { activate as remoteDev } from "./remote-dev";
import { activate as whatsNew } from "./whats-new";

type Activate = () => void | (() => void);

function hasSavedProjectBreakpoints(root: string | null): boolean {
  if (!root || typeof localStorage === "undefined") return false;
  try {
    const raw = localStorage.getItem(`openidea.debugger.breakpoints:${root}`);
    if (raw) {
      const parsed = JSON.parse(raw) as { files?: Record<string, unknown[]> };
      if (parsed.files && Object.values(parsed.files).some((list) => Array.isArray(list) && list.length > 0))
        return true;
    }
    const special = localStorage.getItem(`openidea.debugger.special:${root}`);
    if (special && special !== "{}" && special !== '{"methods":[],"fields":[]}') return true;
  } catch {
    // Ignore malformed storage.
  }
  return false;
}

const baseNameOf = (path: string) => {
  const i = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return i >= 0 ? path.slice(i + 1) : path;
};

const hasExt = (path: string, exts: readonly string[]) => {
  const lower = path.toLowerCase();
  return exts.some((e) => lower.endsWith(e));
};

const NON_DEBUG_LANGUAGES = new Set([
  "plaintext",
  "markdown",
  "json",
  "jsonc",
  "yaml",
  "toml",
  "ini",
  "dotenv",
  "css",
  "scss",
  "sass",
  "less",
  "html",
  "xml",
  "svg",
  "csv",
  "log",
  "http",
]);

const SPRING_OR_JAXRS_RE =
  /@(?:RestController|Controller|RequestMapping|GetMapping|PostMapping|PutMapping|DeleteMapping|PatchMapping|Path)\b/;

const useServicesBadge = () => useServicesRunningCount((s) => s.count);

const debuggerFeature = lazyFeature({
  id: "debugger",
  load: () => import("./debugger"),
  toolWindows: [
    {
      id: "debug",
      title: "Debug",
      icon: "toolwindow-debug",
      anchor: "bottom",
      stripe: "onUse",
      sessionContent: true,
      order: 20,
    },
  ],
  editorKinds: [
    { kind: "heap-snapshot", title: () => "Heap Snapshot", icon: () => "toolwindow-profiler" },
    { kind: "stream-trace", title: () => "Stream Trace", icon: () => "toolwindow-debug" },
  ],
  actions: [
    { id: "debug.toggleBreakpoint", title: "Toggle Line Breakpoint", category: "Run", when: "editorFocus" },
    { id: "debug.toggleBreakpointEnabled", title: "Toggle Breakpoint Enabled", category: "Run", when: "editorFocus" },
    { id: "debug.viewBreakpoints", title: "View Breakpoints…", category: "Run", when: "projectOpen" },
    { id: "debug.attachToProcess", title: "Attach to Process…", category: "Run", when: "projectOpen" },
    { id: "debug.showToolWindow", title: "Debug", category: "View", icon: "toolwindow-debug", when: "projectOpen" },
    { id: "debug.startConfig", title: "Debug Configuration", category: "Run", hidden: true },
    { id: "debug.attach", title: "Attach Debugger", category: "Run", hidden: true },
    { id: "debug.androidApp", title: "Debug Android App", category: "Run", hidden: true },
    { id: "debug.pluginStart", title: "Debug Plugin Configuration", category: "Run", hidden: true },
    { id: "debug.stop", title: "Stop", category: "Debug", hidden: true },
    { id: "debug.reloadChangedClasses", title: "Reload Changed Classes", category: "Run", hidden: true },
    { id: "debug.debugInBrowser", title: "Debug in Browser", category: "Run", hidden: true },
    { id: "debug.attachUnity", title: "Attach to Unity Process", category: "Run", hidden: true },
  ],
  actionPrefixes: ["debug."],
  ideEvents: ["debug"],
  watch: (trigger) => {
    const checkProject = () => {
      const root = useProject.getState().project?.root ?? null;
      if (hasSavedProjectBreakpoints(root)) void trigger();
    };
    const offProject = useProject.subscribe((s, prev) => {
      if (s.project?.root !== prev.project?.root) checkProject();
    });
    checkProject();

    const offRunConfigTypes = registerLazyRunConfigTypeLoader(trigger);

    // Clicking (not dragging) the editor line-number gutter on a code file loads the
    // debugger on demand and toggles the breakpoint on that line without moving the caret.
    let pendingUp: ((u: MouseEvent) => void) | null = null;
    const clearPendingUp = () => {
      if (pendingUp) {
        window.removeEventListener("mouseup", pendingUp, true);
        pendingUp = null;
      }
    };
    const lineAtClientY = (
      view: {
        documentTop: number;
        lineBlockAtHeight: (h: number) => { from: number };
        state: { doc: { lineAt: (pos: number) => { number: number } } };
      },
      y: number,
    ) => view.state.doc.lineAt(view.lineBlockAtHeight(y - view.documentTop).from).number - 1;
    const onMouseDown = (e: MouseEvent) => {
      if (e.button !== 0 || e.shiftKey || e.altKey || !(e.target instanceof Element)) return;
      const el = e.target.closest(".cm-lineNumbers .cm-gutterElement");
      if (!el) return;
      const cmDom = el.closest(".cm-editor");
      if (!cmDom) return;
      const editor = [...useEditorRegistry.getState().editors].find((ed) => ed.view.dom === cmDom);
      if (!editor || editor.ctx.virtual || NON_DEBUG_LANGUAGES.has(editor.ctx.language)) return;
      const startX = e.clientX;
      const startY = e.clientY;
      const startLine = lineAtClientY(editor.view, startY);
      clearPendingUp();
      pendingUp = (u: MouseEvent) => {
        clearPendingUp();
        if (
          u.button !== 0 ||
          Math.abs(u.clientX - startX) >= 12 ||
          Math.abs(u.clientY - startY) >= 12 ||
          lineAtClientY(editor.view, u.clientY) !== startLine
        ) {
          return;
        }
        const path = editor.ctx.path;
        const language = editor.ctx.language;
        void trigger().then(async () => {
          const [{ canPlaceBreakpoint }, { lineHasCode }, { toggleBreakpointSmart }] = await Promise.all([
            import("./debugger/breakpoints/languages"),
            import("./debugger/breakpoints/codeLines"),
            import("./debugger/breakpoints/toggle"),
          ]);
          if (!canPlaceBreakpoint(language, path)) return;
          if (!lineHasCode(editor.view.state, startLine)) return;
          toggleBreakpointSmart(path, startLine, language, editor.view.state.doc.toString());
        });
      };
      window.addEventListener("mouseup", pendingUp, true);
    };
    if (typeof document !== "undefined") document.addEventListener("mousedown", onMouseDown, true);
    return () => {
      clearPendingUp();
      offRunConfigTypes();
      offProject();
      if (typeof document !== "undefined") document.removeEventListener("mousedown", onMouseDown, true);
    };
  },
});

const database = lazyFeature({
  id: "database",
  load: () => import("./database"),
  toolWindows: [
    {
      id: "database",
      title: "Database",
      icon: "toolwindow-database",
      anchor: "right",
      order: 20,
      stripe: "onUse",
    },
  ],
  editorKinds: [
    { kind: "db-workspace", singleton: true, title: () => "Query Workspace", icon: () => "db-consoles" },
    { kind: "db-table", title: () => "Table", icon: () => "database" },
    { kind: "db-diagram", title: () => "Diagram", icon: () => "db-table" },
  ],
  actions: [{ id: "db.pluginConnect", title: "Connect Plugin Data Source", category: "Tools", hidden: true }],
  actionPrefixes: ["db.", "database."],
  languages: ["sql"],
  fileTest: (ctx) => hasExt(ctx.path, [".sql", ".sqlite", ".sqlite3", ".db", ".csv", ".tsv"]),
  ideEvents: ["dbSourcesChanged"],
  watch: (trigger) => {
    let alive = true;
    const checkSources = () => {
      if (!useProject.getState().project) return;
      void call(commands.dbSources())
        .then((sources) => {
          if (alive && sources.length > 0) void trigger();
        })
        .catch(() => {});
    };
    const offProject = useProject.subscribe((s, prev) => {
      if (s.project?.root !== prev.project?.root) checkSources();
    });
    const offAction = onActionExecuted((id) => {
      if (id === "file.importJetBrainsSettings") void trigger();
    });
    checkSources();
    return () => {
      alive = false;
      offProject();
      offAction();
    };
  },
});

const httpClient = lazyFeature({
  id: "http-client",
  load: () => import("./http-client"),
  toolWindows: [
    {
      id: "endpoints",
      title: "Endpoints",
      icon: "toolwindow-endpoints",
      anchor: "right",
      order: 45,
      stripe: "shown",
    },
  ],
  actions: [
    {
      id: "endpoints.show",
      title: "Endpoints",
      category: "Tools",
      icon: "toolwindow-endpoints",
      keywords: ["routes", "rest", "url", "api"],
      when: "projectOpen",
    },
    {
      id: "http.newRequest",
      title: "New HTTP Request",
      category: "Tools",
      icon: "file-http",
      keywords: ["http client", "rest", "scratch", "curl"],
      when: "projectOpen",
    },
    {
      id: "http.showToolWindow",
      title: "HTTP Client",
      category: "Tools",
      icon: "file-http",
      keywords: ["responses", "http history"],
      when: "projectOpen",
    },
  ],
  actionPrefixes: ["http.", "endpoints."],
  languages: ["http"],
  fileTest: (ctx) => hasExt(ctx.path, [".http", ".rest"]),
  watch: (trigger) => {
    const inspected = new WeakSet<object>();
    const check = () => {
      const { active, editors } = useEditorRegistry.getState();
      const candidates = active ? [active, ...editors] : [...editors];
      for (const ed of candidates) {
        if (inspected.has(ed.view)) continue;
        if (ed.ctx.language !== "java" && ed.ctx.language !== "kotlin") continue;
        inspected.add(ed.view);
        if (SPRING_OR_JAXRS_RE.test(ed.view.state.doc.sliceString(0, 32768))) {
          void trigger();
          return;
        }
      }
    };
    const off = useEditorRegistry.subscribe(check);
    check();
    return off;
  },
});

const services = lazyFeature({
  id: "services",
  load: () => import("./services"),
  toolWindows: [
    {
      id: "services",
      title: "Services",
      icon: "toolwindow-services",
      anchor: "bottom",
      order: 8,
      stripe: "onUse",
      useBadge: useServicesBadge,
    },
  ],
  editorKinds: [{ kind: "docker-log", title: () => "Container Log", icon: () => "file-log" }],
  actionPrefixes: ["services.", "docker."],
  fileTest: (ctx) => {
    const name = baseNameOf(ctx.path).toLowerCase();
    return (
      name === "dockerfile" ||
      name.startsWith("dockerfile.") ||
      name.endsWith(".dockerfile") ||
      name.includes("compose")
    );
  },
  watch: (trigger) => registerLazyRunConfigTypeLoader(trigger),
});

const dotnet = lazyFeature({
  id: "dotnet",
  load: () => import("./dotnet"),
  toolWindows: [
    {
      id: "nuget",
      title: "NuGet Packages",
      icon: "toolwindow-nuget",
      anchor: "bottom",
      stripe: "onUse",
      order: 29,
    },
  ],
  actionPrefixes: ["dotnet.", "nuget."],
  languages: ["csharp", "fsharp", "vb", "razor"],
  fileTest: (ctx) =>
    hasExt(ctx.path, [".cs", ".fs", ".vb", ".sln", ".slnx", ".csproj", ".fsproj", ".vbproj", ".cshtml", ".razor"]),
  projectTest: (p) => !!p.unity,
  watch: (trigger) => {
    let alive = true;
    const probe = () => {
      if (!useProject.getState().project) return;
      void projectHasFiles({ extensions: ["sln", "slnx", "csproj", "fsproj", "vbproj"] })
        .then((found) => {
          if (alive && found) void trigger();
        })
        .catch(() => {});
    };
    const offProject = useProject.subscribe((s, prev) => {
      if (s.project?.root !== prev.project?.root) probe();
    });
    const offIndex = onIdeEvent("indexState", (e) => {
      if (!e.indexing) probe();
    });
    probe();
    return () => {
      alive = false;
      offProject();
      offIndex();
    };
  },
});

const unity = lazyFeature({
  id: "unity",
  load: () => import("./unity"),
  actionPrefixes: ["unity."],
  languages: ["csharp", "uss", "uxml", "shaderlab"],
  projectTest: (p) => !!p.unity,
});

const aspnet = lazyFeature({
  id: "aspnet",
  load: () => import("./aspnet"),
  languages: ["csharp", "razor"],
  fileTest: (ctx) => hasExt(ctx.path, [".cshtml", ".razor", ".csproj"]),
});

const deployment = lazyFeature({
  id: "deployment",
  load: () => import("./deployment"),
  toolWindows: [
    {
      id: "remoteHost",
      title: "Remote Host",
      icon: "web",
      anchor: "right",
      order: 30,
      requiresProject: false,
      stripe: "onUse",
    },
  ],
  actionPrefixes: ["deployment."],
});

const graphql = lazyFeature({
  id: "graphql",
  load: () => import("./graphql"),
  toolWindows: [
    {
      id: "graphql",
      title: "GraphQL",
      icon: "toolwindow-graphql",
      anchor: "bottom",
      order: 49,
      stripe: "onUse",
    },
  ],
  actionPrefixes: ["graphql."],
  languages: ["graphql"],
  fileTest: (ctx) => hasExt(ctx.path, [".graphql", ".gql"]),
});

const notebook = lazyFeature({
  id: "notebook",
  load: () => import("./notebook"),
  toolWindows: [
    {
      id: "jupyterVariables",
      title: "Jupyter Variables",
      icon: "toolwindow-jupyter-variables",
      anchor: "bottom",
      stripe: "onUse",
      order: 28,
    },
  ],
  editorKinds: [
    {
      kind: "notebook",
      restorable: true,
      title: (input) => baseNameOf(input.path ?? input.key),
      icon: () => "file",
    },
  ],
  actionPrefixes: ["notebook.", "jupyter."],
  fileTest: (ctx) => hasExt(ctx.path, [".ipynb"]),
  watch: (trigger) =>
    registerFileEditorProvider({
      id: "notebook",
      order: 5,
      matches: (path) => /\.ipynb$/i.test(path),
      resolve: async (path, context) => {
        await trigger();
        const real = getFileEditorProvider("notebook");
        if (real && real.resolve !== undefined) return real.resolve(path, context);
        return { kind: "notebook", key: `notebook:${path}`, path };
      },
    }),
});

const profiler = lazyFeature({
  id: "profiler",
  load: () => import("./profiler"),
  toolWindows: [
    {
      id: "profiler",
      title: "Profiler",
      icon: "toolwindow-profiler",
      anchor: "bottom",
      stripe: "onUse",
      order: 25,
    },
  ],
  actions: [
    {
      id: "profiler.openSnapshot",
      title: "Open Snapshot…",
      category: "Run",
      icon: "toolwindow-profiler",
      when: "projectOpen",
    },
  ],
  actionPrefixes: ["profiler."],
});

const coverage = lazyFeature({
  id: "coverage",
  load: () => import("./coverage"),
  toolWindows: [
    {
      id: "coverage",
      title: "Coverage",
      icon: "toolwindow-coverage",
      anchor: "right",
      stripe: "onUse",
      order: 30,
    },
  ],
  actions: [
    { id: "coverage.hide", title: "Hide Coverage", category: "Run", when: "projectOpen" },
    { id: "coverage.manageReports", title: "Manage Coverage Reports…", category: "Run", when: "projectOpen" },
  ],
  actionPrefixes: ["coverage."],
});

const logcat = lazyFeature({
  id: "logcat",
  load: () => import("./logcat"),
  toolWindows: [
    {
      id: "logcat",
      title: "Logcat",
      icon: "toolwindow-logcat",
      anchor: "bottom",
      stripe: "onUse",
      appliesToProject: () => projectHasFiles({ names: ["AndroidManifest.xml"] }),
    },
  ],
  actions: [{ id: "logcat.showAppLog", title: "Show Logcat for the App", category: "View", hidden: true }],
  actionPrefixes: ["logcat."],
});

const django = lazyFeature({
  id: "django",
  load: () => import("./django"),
  actions: [
    {
      id: "django.runManageTask",
      title: "Run manage.py Task…",
      category: "Tools",
      keywords: ["django", "manage.py", "migrate", "makemigrations"],
      when: "projectOpen",
    },
  ],
  actionPrefixes: ["django."],
  languages: ["python"],
  fileTest: (ctx) => baseNameOf(ctx.path) === "manage.py",
});

const jinja = lazyFeature({
  id: "jinja",
  load: () => import("./jinja"),
  languages: ["jinja", "jinja2"],
  fileTest: (ctx) => hasExt(ctx.path, [".jinja", ".jinja2", ".j2"]),
});

const pytest = lazyFeature({
  id: "pytest",
  load: () => import("./pytest"),
  languages: ["python"],
});

const pythonConsole = lazyFeature({
  id: "python-console",
  load: () => import("./python-console"),
  toolWindows: [
    {
      id: "pythonConsole",
      title: "Python Console",
      icon: "toolwindow-python-console",
      anchor: "bottom",
      stripe: "onUse",
      order: 27,
    },
  ],
  actionPrefixes: ["python.console."],
  languages: ["python"],
});

const pythonPackages = lazyFeature({
  id: "python-packages",
  load: () => import("./python-packages"),
  toolWindows: [
    {
      id: "pythonPackages",
      title: "Python Packages",
      icon: "toolwindow-python-packages",
      anchor: "bottom",
      stripe: "onUse",
      order: 28,
    },
  ],
  languages: ["python"],
});

const plots = lazyFeature({
  id: "plots",
  load: () => import("./plots"),
  toolWindows: [
    {
      id: "plots",
      title: "Plots",
      icon: "image",
      anchor: "right",
      stripe: "onUse",
      sessionContent: true,
    },
  ],
  ideEvents: ["plotAdded"],
  languages: ["python"],
});

const rails = lazyFeature({
  id: "rails",
  load: () => import("./rails"),
  languages: ["ruby", "erb"],
  fileTest: (ctx) => hasExt(ctx.path, [".rb", ".erb", ".rake"]) || baseNameOf(ctx.path) === "Gemfile",
});

const cucumber = lazyFeature({
  id: "cucumber",
  load: () => import("./cucumber"),
  languages: ["gherkin", "cucumber"],
  fileTest: (ctx) => hasExt(ctx.path, [".feature"]),
});

const thymeleaf = lazyFeature({
  id: "thymeleaf",
  load: () => import("./thymeleaf"),
  languages: ["html"],
  fileTest: (ctx) => hasExt(ctx.path, [".html", ".xhtml"]),
});

const jni = lazyFeature({
  id: "jni",
  load: () => import("./jni"),
  languages: ["c", "cpp"],
  fileTest: (ctx) => hasExt(ctx.path, [".c", ".cc", ".cpp", ".cxx", ".h", ".hh", ".hpp"]),
});

const macros = lazyFeature({
  id: "macros",
  load: () => import("./macros"),
  actionPrefixes: ["macros."],
  watch: (trigger) => {
    try {
      const saved = typeof localStorage !== "undefined" ? localStorage.getItem("openidea.macros.v1") : null;
      if (saved && saved !== "{}" && saved !== "[]") void trigger();
    } catch {
      // Ignore storage access errors.
    }
  },
});

const ssh = lazyFeature({
  id: "ssh",
  load: () => import("./ssh"),
  actions: [
    {
      id: "ssh.startSession",
      title: "Start SSH Session…",
      category: "Tools",
      icon: "terminal",
      when: "projectOpen",
      keywords: ["ssh", "remote", "terminal", "shell", "connect"],
    },
    {
      id: "ssh.browseHost",
      title: "Browse SSH Host…",
      category: "Tools",
      icon: "folder",
      keywords: ["ssh", "remote", "sftp", "files", "browser", "host", "finder"],
    },
    {
      id: "ssh.configurations",
      title: "SSH Configurations…",
      category: "Tools",
      icon: "settings",
      keywords: ["ssh", "remote", "host"],
    },
  ],
  actionPrefixes: ["ssh."],
});

const mobilePairing = lazyFeature({
  id: "mobile-pairing",
  load: () => import("./mobile-pairing"),
  actions: [
    {
      id: "mobile.pair",
      title: "Pair Mobile Device…",
      category: "Tools",
      icon: "mobile",
      keywords: ["phone", "mobile", "ios", "android", "pair", "qr", "remote"],
    },
    {
      id: "mobile.pairRemote",
      title: "Pair Mobile Device with Remote Host…",
      category: "Tools",
      icon: "mobile",
      keywords: ["phone", "mobile", "ios", "android", "pair", "qr", "remote"],
      when: "projectRemote && !remoteConnectionLost",
    },
  ],
  actionPrefixes: ["mobile."],
  watch: () => registerMenuSlotItem("pluginTools", { action: "mobile.pair", label: "Pair Mobile Device…" }),
});

const lspMessages = lazyFeature({
  id: "lsp-messages",
  load: () => import("./lsp-messages"),
  ideEvents: ["lspMessageRequest", "lspMessageRequestDone", "lspShowDocument"],
});

const features: Array<[string, Activate]> = [
  ["project-trust", projectTrust],
  ["editor", editor],
  ["editor-lsp", editorLsp],
  ["mcp", mcp],
  ["app", app],
  ["whats-new", whatsNew],
  ["welcome", welcome],
  ["project-tree", projectTree],
  ["search", search],
  ["code-insight", codeInsight],
  ["dependencies", dependencies],
  ["vcs", vcs],
  ["terminal", terminal],
  ["run", run],
  ["dotnet", dotnet],
  ["unity", unity],
  ["run-anything", runAnything],
  ["macros", macros],
  ["debugger", debuggerFeature],
  ["coverage", coverage],
  ["color-preview", colorPreview],
  ["profiler", profiler],
  ["logcat", logcat],
  ["android-preview", androidPreview],
  ["build-tools", buildTools],
  ["build", build],
  ["templates", templates],
  ["todo", todo],
  ["settings", settings],
  ...deferredSettingsPages,
  ["perf", perf],
  ["plugins", plugins],
  ["tools", tools],
  ["scratch", scratch],
  ["libraries", libraries],
  ["notebook", notebook],
  ["plots", plots],
  ["python-console", pythonConsole],
  ["django", django],
  ["jinja", jinja],
  ["python-packages", pythonPackages],
  ["viewers", viewers],
  ["web", web],
  ["analysis", analysis],
  ["services", services],
  ["github", github],
  ["http-client", httpClient],
  ["cucumber", cucumber],
  ["pytest", pytest],
  ["rails", rails],
  ["aspnet", aspnet],
  ["thymeleaf", thymeleaf],
  ["jni", jni],
  ["database", database],
  ["graphql", graphql],
  ["deployment", deployment],
  ["agents", agents],
  ["vim", vim],
  ["ssh", ssh],
  ["lsp-messages", lspMessages],
  ["remote-dev", remoteDev],
  ["mobile-pairing", mobilePairing],
];

function activateAll(what: string, list: Array<[string, Activate]>): () => void {
  const disposers: Array<() => void> = [];
  batchActionRegistrations(() => {
    for (const [name, activate] of list) {
      try {
        const d = activate();
        if (d) disposers.push(d);
      } catch (e) {
        console.error(`${what} of ${name} failed to activate`, e);
      }
    }
  });
  return () => batchActionRegistrations(() => disposers.reverse().forEach((d) => d()));
}

/**
 * What the phone's fixed pages (Agents, Editor, Git, Database) and its header need. The rest
 * start when the user first reaches for them, so opening a project asks the desktop only for
 * what is on screen.
 */
const PHONE_STARTUP = new Set([
  "project-trust",
  "editor",
  "editor-lsp",
  // Images, media, binary files and Markdown previews in the editor.
  "viewers",
  "app",
  // The title's project popup, with Switch Project.
  "welcome",
  "search",
  "vcs",
  "settings",
  ...deferredSettingsPages.map(([name]) => name),
  "database",
  "agents",
]);

export function activateFeatures(): () => void {
  return activateAll("feature", features);
}

/** Features of the tool windows people pin to the phone's bar, so a pinned one starts alone. */
const TOOL_WINDOW_FEATURE: Readonly<Record<string, string>> = {
  project: "project-tree",
  terminal: "terminal",
  run: "run",
  debug: "debugger",
  services: "services",
  problems: "code-insight",
  usages: "code-insight",
  hierarchy: "code-insight",
  todo: "todo",
  build: "build",
  coverage: "coverage",
  // Already started with the fixed pages.
  find: "search",
  structure: "search",
  bookmarks: "search",
  notifications: "app",
  commit: "vcs",
  git: "vcs",
};

/**
 * The phone's features: the fixed pages' now. `start(toolWindow)` starts the feature of that
 * tool window, or every other one when it is not known (More lists them all).
 */
export function activatePhoneFeatures(): { dispose: () => void; start: (toolWindow?: string) => void } {
  const started = new Set(PHONE_STARTUP);
  const disposers = [
    activateAll(
      "feature",
      features.filter(([name]) => started.has(name)),
    ),
  ];
  const startOnly = (names: (name: string) => boolean) => {
    const list = features.filter(([name]) => !started.has(name) && names(name));
    list.forEach(([name]) => started.add(name));
    if (list.length) disposers.push(activateAll("feature", list));
  };
  return {
    dispose: () => disposers.reverse().forEach((d) => d()),
    start: (toolWindow) => {
      const feature = toolWindow && TOOL_WINDOW_FEATURE[toolWindow];
      startOnly(feature ? (name) => name === feature : () => true);
    },
  };
}
