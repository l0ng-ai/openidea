/**
 * Feature activation. Each feature exports `activate(): void | (() => void)`
 * that registers actions, tool windows, status items and services, returning
 * a disposer. The editor provides the editor service; app must install its launch
 * barrier before welcome can restore a remembered project.
 *
 * Features needed for the first frame (shell, project tree) are imported
 * synchronously. The rest load in the background after that frame: their code
 * is most of the workbench bundle, and waiting for it only delays startup.
 * Their activation order still follows the list below.
 */
import { activate as projectTree } from "./project-tree";
import { prefetchLazyComponents } from "@/ui/lazy";
import {
  beginFeaturesReady,
  featuresReady as waitFeaturesReady,
  finishFeaturesReady,
} from "@/platform/startupReadiness";

type Activate = () => void | (() => void);
type FeatureLoader = () => Promise<{ activate: Activate }>;

interface Feature {
  name: string;
  activate?: Activate;
  load?: FeatureLoader;
}

const core: Feature[] = [{ name: "project-tree", activate: projectTree }];

const settingsPages: Feature[] = [
  {
    name: "templates.settings",
    load: () => import("./templates/settingsPages").then((m) => ({ activate: m.activateSettingsPages })),
  },
  {
    name: "todo.settings",
    load: () => import("./todo/settingsPages").then((m) => ({ activate: m.activateSettingsPages })),
  },
  {
    name: "tools.settings",
    load: () => import("./tools/settingsPages").then((m) => ({ activate: m.activateSettingsPages })),
  },
  {
    name: "vim.settings",
    load: () => import("./vim/settingsPages").then((m) => ({ activate: m.activateSettingsPages })),
  },
  {
    name: "github.settings",
    load: () => import("./github/settingsPages").then((m) => ({ activate: m.activateSettingsPages })),
  },
  {
    name: "account.settings",
    load: () => import("./account/settingsPages").then((m) => ({ activate: m.activateSettingsPages })),
  },
];

const deferred: Feature[] = [
  { name: "project-trust", load: () => import("./project-trust") },
  { name: "editor", load: () => import("@/editor/core") },
  { name: "editor-lsp", load: () => import("@/editor/lsp") },
  { name: "mcp", load: () => import("./mcp") },
  { name: "app", load: () => import("./app") },
  { name: "whats-new", load: () => import("./whats-new") },
  { name: "welcome", load: () => import("./welcome") },
  { name: "search", load: () => import("./search") },
  { name: "code-insight", load: () => import("./code-insight") },
  { name: "dependencies", load: () => import("./dependencies") },
  { name: "vcs", load: () => import("./vcs") },
  { name: "terminal", load: () => import("./terminal") },
  { name: "run", load: () => import("./run") },
  { name: "dotnet", load: () => import("./dotnet") },
  { name: "unity", load: () => import("./unity") },
  { name: "run-anything", load: () => import("./run-anything") },
  { name: "macros", load: () => import("./macros") },
  { name: "debugger", load: () => import("./debugger") },
  { name: "coverage", load: () => import("./coverage") },
  { name: "cron", load: () => import("./cron") },
  { name: "check-regexp", load: () => import("./check-regexp") },
  { name: "color-preview", load: () => import("./color-preview") },
  { name: "css-shorthand", load: () => import("./css-shorthand") },
  { name: "profiler", load: () => import("./profiler") },
  { name: "logcat", load: () => import("./logcat") },
  { name: "android-preview", load: () => import("./android-preview") },
  { name: "build-tools", load: () => import("./build-tools") },
  { name: "build", load: () => import("./build") },
  { name: "templates", load: () => import("./templates") },
  { name: "todo", load: () => import("./todo") },
  { name: "settings", load: () => import("./settings") },
  ...settingsPages,
  { name: "perf", load: () => import("./perf") },
  { name: "plugins", load: () => import("./plugins") },
  { name: "tools", load: () => import("./tools") },
  { name: "scratch", load: () => import("./scratch") },
  { name: "libraries", load: () => import("./libraries") },
  { name: "notebook", load: () => import("./notebook") },
  { name: "plots", load: () => import("./plots") },
  { name: "python-console", load: () => import("./python-console") },
  { name: "django", load: () => import("./django") },
  { name: "jinja", load: () => import("./jinja") },
  { name: "editorconfig", load: () => import("./editorconfig") },
  { name: "python-packages", load: () => import("./python-packages") },
  { name: "viewers", load: () => import("./viewers") },
  { name: "web", load: () => import("./web") },
  { name: "export-html", load: () => import("./export-html") },
  { name: "analysis", load: () => import("./analysis") },
  { name: "services", load: () => import("./services") },
  { name: "gitlab-ci", load: () => import("./gitlab-ci") },
  { name: "github", load: () => import("./github") },
  { name: "github-workflows", load: () => import("./github-workflows") },
  { name: "go-playground", load: () => import("./go-playground") },
  { name: "github-expressions", load: () => import("./github-expressions") },
  { name: "makefile", load: () => import("./makefile") },
  { name: "http-client", load: () => import("./http-client") },
  { name: "cucumber", load: () => import("./cucumber") },
  { name: "pytest", load: () => import("./pytest") },
  { name: "rails", load: () => import("./rails") },
  { name: "aspnet", load: () => import("./aspnet") },
  { name: "thymeleaf", load: () => import("./thymeleaf") },
  { name: "jni", load: () => import("./jni") },
  { name: "jshell", load: () => import("./jshell") },
  { name: "xml-java", load: () => import("./xml-java") },
  { name: "database", load: () => import("./database") },
  { name: "graphql", load: () => import("./graphql") },
  { name: "deployment", load: () => import("./deployment") },
  { name: "agents", load: () => import("./agents") },
  { name: "vim", load: () => import("./vim") },
  { name: "ssh", load: () => import("./ssh") },
  { name: "lsp-messages", load: () => import("./lsp-messages") },
  { name: "remote-dev", load: () => import("./remote-dev") },
  { name: "mobile-pairing", load: () => import("./mobile-pairing") },
];

function activateOne(what: string, name: string, activate: Activate, push: (d: () => void) => void): void {
  try {
    const d = activate();
    if (d) push(d);
  } catch (e) {
    console.error(`${what} of ${name} failed to activate`, e);
  }
}

/** Starts the features anyway when no frame is painted: a hidden or covered window gets none. */
const NO_FRAME_START_MS = 1000;

function afterFirstPaint(run: () => void): () => void {
  let frame = 0;
  let timer = setTimeout(run, NO_FRAME_START_MS);
  frame = requestAnimationFrame(() => {
    frame = requestAnimationFrame(() => {
      clearTimeout(timer);
      // Let the first frame (project tree) paint and settle before loading feature code.
      timer = setTimeout(run, 150);
    });
  });
  return () => {
    cancelAnimationFrame(frame);
    clearTimeout(timer);
  };
}

/** Resolves once every deferred feature finished activating (tests, or a caller that needs all actions). */
export function featuresReady(): Promise<void> {
  return waitFeaturesReady();
}

export function activateFeatures(): () => void {
  let disposed = false;
  const disposers: Array<() => void> = [];
  const push = (d: () => void) => {
    if (disposed) d();
    else disposers.push(d);
  };
  for (const f of core) activateOne("feature", f.name, f.activate!, push);

  beginFeaturesReady();
  let started = false;
  const load = (f: Feature) =>
    f.load!().then(
      (m) => ({ f, activate: m.activate }),
      (e: unknown) => {
        console.error(`loading feature ${f.name} failed`, e);
        return null;
      },
    );
  const start = () => {
    if (started || disposed) return;
    started = true;
    const loaded = deferred.map(load);
    void (async () => {
      // Imports ran in parallel; activation stays in the declared order.
      for (const entry of loaded) {
        // oxlint-disable-next-line no-await-in-loop -- features activate in their declared order
        const value = await entry;
        if (!value || disposed) continue;
        activateOne("feature", value.f.name, value.activate, push);
      }
    })().finally(() => {
      finishFeaturesReady();
      // Features register their prefetched views while activating; start the idle prefetch
      // after that so those views are warm before the first time they are opened.
      if (typeof window !== "undefined") prefetchLazyComponents();
    });
  };
  // Development starts the deferred features right away so tests and HMR see every
  // contribution; a production launch paints its first frame before loading the rest.
  const cancel = import.meta.env.DEV ? (start(), () => {}) : afterFirstPaint(start);
  return () => {
    disposed = true;
    cancel();
    finishFeaturesReady();
    disposers.reverse().forEach((d) => d());
  };
}
