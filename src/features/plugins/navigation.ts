/** Background navigation indexing. Opening a project discovers files once;
 * edits and filesystem events then enqueue only affected paths. */
import { EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import {
  invalidateNavigationProviders,
  offsetToPos,
  rangeToOffsets,
  registerEditorContribution,
  registerNavigationProvider,
  whenSynced,
} from "@/editor/api";
import { docOf } from "@/editor/lsp/lsp";
import { call, commands, isCancelled, isTauri, nextRequestId, onIdeEvent } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { notifications, registerDocumentIndexSync } from "@/workbench/contributions";
import { tx } from "@/platform/i18n";
import { pluginsBackend } from "./backend";
import { invalidatePluginMarkers, settlePluginMarkers } from "./markerStore";
import { usePlugins } from "./store";

const INDEX_BATCH_SIZE = 128;

/** Whether file `name` matches a `filenames` entry: the name itself, or a pattern where `*` matches
 * any run of characters and `?` one (as a language's `filenames`). */
export function fileNameMatches(pattern: string, name: string): boolean {
  let p = 0;
  let n = 0;
  let star = -1;
  let mark = 0;
  while (n < name.length) {
    if (p < pattern.length && (pattern[p] === "?" || pattern[p] === name[n])) {
      p++;
      n++;
    } else if (p < pattern.length && pattern[p] === "*") {
      star = ++p;
      mark = n;
    } else if (star >= 0) {
      p = star;
      n = ++mark;
    } else return false;
  }
  while (pattern[p] === "*") p++;
  return p === pattern.length;
}
/** Background indexing waits this long after the plugin crashes on it the 1st and 2nd time; the 3rd stops it. */
const CRASH_RETRY_DELAYS = [15_000, 60_000];
const DISCOVERY_RETRY_BASE = 1_000;
const DISCOVERY_RETRY_MAX = 60_000;

export function startPluginNavigation(): () => void {
  if (!isTauri()) return () => {};
  let generation = 0;
  let disposed = false;
  let running = false;
  let request: number | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const priorityPending = new Set<string>();
  const pending = new Set<string>();
  const dirty = new Set<string>();
  /** Paths whose last index batch failed: retried on the next usages or refactoring. */
  const failed = new Set<string>();
  const views = new Map<EditorView, string>();
  let discovered = false;
  let discovering = false;
  let discoveryFailed = false;
  let discoveryTimer: ReturnType<typeof setTimeout> | undefined;
  let discoveryRetryDelay = DISCOVERY_RETRY_BASE;
  let pendingIndexComplete = false;
  const known = new Set<string>();
  let signature = "";
  let reportedError = false;
  /** A plugin crash clears its indexes and so re-runs the work that crashed it. Count crashes
   * until a full pass succeeds; while paused, background indexing waits (or has stopped). */
  let crashes = 0;
  let paused = false;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let lastFailureAt = 0;
  let lastError: unknown = "plugin crashed";
  function report(error: unknown) {
    console.warn("Plugin navigation", error);
    if (reportedError) return;
    reportedError = true;
    notifications().notify({
      group: "plugins",
      level: "warning",
      title: "Plugin navigation indexing incomplete",
      body: String(error),
    });
  }
  let reportedTruncated = false;
  function reportTruncated(count: number, total: number) {
    if (reportedTruncated) return;
    reportedTruncated = true;
    const project = useProject.getState().project;
    const name = project?.displayName || project?.name || "";
    const plugins = indexers()
      .map((p) => p.name)
      .join(", ");
    notifications().notify({
      group: "plugins",
      level: "warning",
      title: "Plugin navigation indexing truncated",
      body: tx`${plugins} indexed only ${count.toLocaleString()} of ${total.toLocaleString()} files in ${name}: their Go to Declaration, Find Usages and gutter markers do not reach the other files. In the Project view, mark folders you don't need (build output, dependencies, generated code) as Excluded to fit the project within the limit.`,
    });
  }
  let fileExtensions = new Set<string>();
  let fileNames: string[] = [];
  const extensions = () => fileExtensions;
  const eligible = (path: string) => {
    if (extensions().has(path.split(".").pop() ?? "")) return true;
    const name = path.slice(path.lastIndexOf("/") + 1);
    return fileNames.some((pattern) => fileNameMatches(pattern, name));
  };
  const indexers = () =>
    usePlugins
      .getState()
      .plugins.filter(
        (p) =>
          (p.status === "active" || p.status === "inactive") &&
          p.contributions.some((c) => c.point === "documentIndexers"),
      );
  const ready = () => !disposed && !!useProject.getState().project?.trusted && indexers().length > 0;
  let lastNotifyAt = 0;
  const notify = () => {
    lastNotifyAt = Date.now();
    invalidateNavigationProviders();
  };
  const takeBatch = (limit: number): string[] => {
    const out: string[] = [];
    for (const set of [priorityPending, pending]) {
      for (const p of set) {
        out.push(p);
        set.delete(p);
        if (out.length >= limit) return out;
      }
    }
    return out;
  };
  const hasQueued = () => priorityPending.size > 0 || pending.size > 0;
  const isQueued = (path: string) => priorityPending.has(path) || pending.has(path);

  let flushing: Promise<void> | null = null;
  function flush(): Promise<void> {
    if (flushing) return flushing;
    const task = runFlush().finally(() => {
      if (flushing === task) flushing = null;
    });
    flushing = task;
    return task;
  }
  async function runFlush() {
    timer = undefined;
    if (running || paused || !ready() || !hasQueued()) return;
    running = true;
    const at = generation;
    const paths = takeBatch(INDEX_BATCH_SIZE);
    const batchSet = new Set(paths);
    const id = nextRequestId();
    request = id;
    try {
      const openViews = [...views].filter(([, p]) => batchSet.has(p));
      await Promise.all(openViews.map(([v]) => whenSynced(v)));
      if (at !== generation || !ready()) return;
      await call(commands.pluginNavigationIndex(paths, id));
      if (at === generation) {
        paths.forEach((p) => {
          failed.delete(p);
          if (!isQueued(p)) dirty.delete(p);
        });
        settlePluginMarkers(paths.filter((p) => !isQueued(p)));
        if (openViews.length > 0 || !hasQueued() || Date.now() - lastNotifyAt >= 250) notify();
        if (discovered && !hasQueued() && !failed.size) crashes = 0;
      }
    } catch (error) {
      if (!isCancelled(error)) {
        lastFailureAt = Date.now();
        lastError = error;
      }
      if (at === generation && isCancelled(error)) paths.forEach((p) => pending.add(p));
      else if (at === generation) {
        // Not "still updating": the batch is done, its paths just have no fresh index.
        paths.forEach((p) => {
          if (isQueued(p)) return;
          dirty.delete(p);
          failed.add(p);
        });
        settlePluginMarkers(paths);
        report(error);
      }
    } finally {
      request = null;
      running = false;
      if (hasQueued() && ready()) timer = setTimeout(() => void flush(), 0);
    }
  }
  function queue(paths: string[], priority = false) {
    const matching = paths.filter(eligible);
    if (!matching.length || !ready()) return;
    invalidatePluginMarkers(matching);
    for (const p of matching) {
      dirty.add(p);
      if (priority) {
        pending.delete(p);
        priorityPending.add(p);
      } else if (!priorityPending.has(p)) {
        pending.add(p);
      }
    }
    notify();
    clearTimeout(timer);
    timer = setTimeout(() => void flush(), priority ? 150 : 30);
  }
  const clearDiscoveryRetry = () => {
    clearTimeout(discoveryTimer);
    discoveryTimer = undefined;
    discoveryRetryDelay = DISCOVERY_RETRY_BASE;
  };
  const scheduleDiscoveryRetry = () => {
    if (!ready() || discovered || !discoveryFailed) return;
    clearTimeout(discoveryTimer);
    const delay = discoveryRetryDelay;
    discoveryRetryDelay = Math.min(discoveryRetryDelay * 2, DISCOVERY_RETRY_MAX);
    discoveryTimer = setTimeout(() => void discover(), delay);
  };
  let discovery: Promise<void> | null = null;
  function discover(): Promise<void> {
    if (discovery) return discovery;
    const task = runDiscovery().finally(() => {
      if (discovery === task) discovery = null;
    });
    discovery = task;
    return task;
  }
  async function runDiscovery() {
    if (!ready() || paused || discovered || discovering) return;
    discovering = true;
    const at = generation;
    try {
      const inventory = await call(commands.pluginNavigationFiles());
      if (at !== generation) return;
      fileExtensions = new Set(inventory.extensions);
      // An older host sends no file names.
      fileNames = inventory.filenames ?? [];
      discovered = !inventory.indexing;
      discoveryFailed = false;
      clearDiscoveryRetry();
      const fresh = inventory.paths.filter((p) => !known.has(p));
      inventory.paths.forEach((p) => known.add(p));
      queue(fresh);
      queue([...views.values()], true);
      if (inventory.truncated) reportTruncated(inventory.paths.length, inventory.total);
    } catch (error) {
      discovered = false;
      discoveryFailed = true;
      report(error);
    } finally {
      if (at === generation) {
        discovering = false;
        if (pendingIndexComplete) {
          pendingIndexComplete = false;
          discovery = null;
          void discover();
        } else if (!discovered && discoveryFailed) scheduleDiscoveryRetry();
      }
    }
  }
  /** `crash`: the plugin trapped on a batch, so the host dropped its indexes. Keep the streak
   * and its one notification, and retry after a delay instead of at once. */
  function reset(crash = false) {
    invalidatePluginMarkers();
    generation++;
    if (request !== null) void commands.cancelRequest(request);
    request = null;
    clearTimeout(timer);
    clearTimeout(retryTimer);
    clearDiscoveryRetry();
    pendingIndexComplete = false;
    lastFailureAt = 0;
    priorityPending.clear();
    pending.clear();
    dirty.clear();
    failed.clear();
    known.clear();
    discovered = false;
    discovering = false;
    discoveryFailed = false;
    discovery = null;
    if (crash) {
      crashes++;
      paused = true;
      const delay = CRASH_RETRY_DELAYS[crashes - 1];
      if (delay === undefined) report(lastError);
      else
        retryTimer = setTimeout(() => {
          paused = false;
          void discover();
          void flush();
        }, delay);
    } else {
      crashes = 0;
      paused = false;
      reportedError = false;
      reportedTruncated = false;
    }
    notify();
    if (ready())
      void call(commands.pluginNavigationInvalidate(null))
        .then(discover)
        .catch(() => {});
  }
  const offs = [
    registerDocumentIndexSync(async (path, purpose) => {
      if (!ready()) return;
      const root = useProject.getState().project!.root;
      if (!path.startsWith(root.endsWith("/") ? root : `${root}/`)) return;
      if (paused && eligible(path)) {
        // An explicit request retries once; another crash stops background indexing again.
        clearTimeout(retryTimer);
        paused = false;
        crashes = Math.max(crashes, CRASH_RETRY_DELAYS.length);
      }
      const at = generation;
      await discover();
      if (!eligible(path)) return;
      if (failed.size) queue([...failed]);
      while (ready() && at === generation && (hasQueued() || flushing)) {
        clearTimeout(timer);
        await flush();
      }
      const complete = at === generation && discovered && !dirty.size && !failed.size;
      if (complete) return true;
      if (purpose === "usages") return false;
      if (paused || (at === generation && (failed.size || discoveryFailed))) {
        throw new Error(tx`Plugin indexes could not be updated; see the plugin notification`);
      }
      throw new Error(tx`Plugin indexes are still updating; try again shortly`);
    }),
    pluginsBackend().onEvent((event) => {
      // The host clears a plugin's indexes when it crashes: during a batch, or just after one failed.
      if (event.type === "documentIndexesChanged") reset(request !== null || Date.now() - lastFailureAt < 2000);
    }),
    registerNavigationProvider(async (view, offset) => {
      const doc = docOf(view);
      if (!ready() || !doc || doc.virtual || !eligible(doc.path) || dirty.has(doc.path) || failed.has(doc.path))
        return null;
      const before = view.state.doc;
      await whenSynced(view);
      const result = await call(commands.pluginNavigationGoto(doc.doc, offsetToPos(before, offset)));
      if (!result || view.state.doc !== before) return null;
      return {
        ...rangeToOffsets(before, result.range),
        targets: result.targets.filter((t) => !dirty.has(t.path) && !failed.has(t.path)),
      };
    }),
    registerEditorContribution({
      id: "plugins.navigation",
      extensions: (ctx) =>
        ctx.virtual || ctx.doc < 0
          ? []
          : ViewPlugin.fromClass(
              class {
                constructor(readonly view: EditorView) {
                  views.set(view, ctx.path);
                  queue([ctx.path], true);
                }
                update(update: ViewUpdate) {
                  if (update.docChanged) queue([ctx.path], true);
                }
                destroy() {
                  views.delete(this.view);
                  queue([ctx.path]);
                }
              },
            ),
    }),
    onIdeEvent("fsChanged", (event) => {
      const paths = [...event.created, ...event.modified, ...event.removed];
      queue(paths);
    }),
    onIdeEvent("indexState", (event) => {
      if (event.indexing) return;
      if (discovering || discovery) pendingIndexComplete = true;
      else void discover();
    }),
    onIdeEvent("projectRootsChanged", () => reset()),
    useProject.subscribe((s, prev) => {
      if (s.project?.root !== prev.project?.root || s.project?.trusted !== prev.project?.trusted) reset();
    }),
    usePlugins.subscribe((state) => {
      const next = state.plugins
        .map(
          (p) =>
            `${p.id}:${p.version}:${p.status === "active" || p.status === "inactive" ? "live" : p.status}:${JSON.stringify(p.contributions)}`,
        )
        .join("|");
      if (next !== signature) {
        signature = next;
        reset();
      }
    }),
  ];
  // Index completion events may predate feature activation; querying the current
  // inventory now is safe, and an incomplete inventory is retried on IndexState.
  signature = usePlugins
    .getState()
    .plugins.map(
      (p) =>
        `${p.id}:${p.version}:${p.status === "active" || p.status === "inactive" ? "live" : p.status}:${JSON.stringify(p.contributions)}`,
    )
    .join("|");
  void discover();
  return () => {
    disposed = true;
    reset();
    offs.reverse().forEach((off) => off());
    views.clear();
  };
}
