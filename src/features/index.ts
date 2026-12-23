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
  finishInteractiveReady,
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
  { name: "color-preview", load: () => import("./color-preview") },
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
  { name: "python-packages", load: () => import("./python-packages") },
  { name: "viewers", load: () => import("./viewers") },
  { name: "web", load: () => import("./web") },
  { name: "analysis", load: () => import("./analysis") },
  { name: "services", load: () => import("./services") },
  { name: "github", load: () => import("./github") },
  { name: "http-client", load: () => import("./http-client") },
  { name: "cucumber", load: () => import("./cucumber") },
  { name: "pytest", load: () => import("./pytest") },
  { name: "rails", load: () => import("./rails") },
  { name: "aspnet", load: () => import("./aspnet") },
  { name: "thymeleaf", load: () => import("./thymeleaf") },
  { name: "jni", load: () => import("./jni") },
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

/**
 * Features on the first-interaction path: opening the command palette or a file
 * right after the first frame must not wait for tools, language support or
 * views. Vim is here because its key claims and context decide how shortcuts
 * replay; the engine itself still loads only when Vim mode is on.
 */
const interactiveNames = new Set(["project-trust", "editor", "app", "search", "vim"]);
const interactive = deferred.filter((f) => interactiveNames.has(f.name));
const background = deferred.filter((f) => !interactiveNames.has(f.name));

function afterFirstPaint(run: () => void, delayMs = 150): () => void {
  let cancelled = false;
  let frame = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const start = () => {
    if (cancelled) return;
    // Let the first frame (project tree) paint and settle before loading feature code.
    if (delayMs > 0) timer = setTimeout(run, delayMs);
    else run();
  };
  if (typeof requestAnimationFrame === "function") {
    frame = requestAnimationFrame(() => {
      if (cancelled) return;
      frame = requestAnimationFrame(start);
    });
    return () => {
      cancelled = true;
      cancelAnimationFrame(frame);
      if (timer !== undefined) clearTimeout(timer);
    };
  }
  start();
  return () => {
    cancelled = true;
    if (timer !== undefined) clearTimeout(timer);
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
  const load = (f: Feature) =>
    f.load!().then(
      (m) => ({ f, activate: m.activate }),
      (e: unknown) => {
        console.error(`loading feature ${f.name} failed`, e);
        return null;
      },
    );
  const yieldToMain = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
  const run = (features: Feature[], done: () => void, yieldBetween = false) => {
    const loaded = features.map(load);
    void (async () => {
      // Imports ran in parallel; activation stays in the declared order.
      for (const entry of loaded) {
        // oxlint-disable-next-line no-await-in-loop -- features activate in their declared order
        const value = await entry;
        if (!value || disposed) continue;
        activateOne("feature", value.f.name, value.activate, push);
        // Background features activate one per task so a slow one cannot block input or paint.
        if (yieldBetween) await yieldToMain();
      }
    })().finally(done);
  };

  let cancel = () => {};
  if (import.meta.env.DEV) {
    // Development starts every feature right away so tests and HMR see every contribution.
    run(deferred, () => {
      finishInteractiveReady();
      finishFeaturesReady();
      if (typeof window !== "undefined") prefetchLazyComponents();
    });
  } else {
    let interactiveDone = false;
    let backgroundDone = false;
    const maybeAllDone = () => {
      if (!interactiveDone || !backgroundDone) return;
      finishFeaturesReady();
      // Features register their prefetched views while activating; start the idle prefetch
      // after that so those views are warm before the first time they are opened.
      if (typeof window !== "undefined") prefetchLazyComponents();
    };
    // The first-interaction features start as soon as the first frame is painted; the rest
    // keep the settle delay so their downloads and activation don't compete with input.
    const cancelInteractive = afterFirstPaint(() => {
      run(interactive, () => {
        interactiveDone = true;
        finishInteractiveReady();
        maybeAllDone();
      });
    }, 0);
    const cancelBackground = afterFirstPaint(() => {
      run(
        background,
        () => {
          backgroundDone = true;
          maybeAllDone();
        },
        true,
      );
    }, 150);
    cancel = () => {
      cancelInteractive();
      cancelBackground();
    };
  }
  return () => {
    disposed = true;
    cancel();
    finishInteractiveReady();
    finishFeaturesReady();
    disposers.reverse().forEach((d) => d());
  };
}
