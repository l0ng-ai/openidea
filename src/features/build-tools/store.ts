/**
 * Maven / Gradle tool window state: the build model of the open project (static
 * parse + cached sync, from `build_model`), background syncs (`build_sync`,
 * shown as cancellable background tasks), the toolbar toggles and profile
 * choices (per project, in localStorage) and running goals through the run
 * feature's actions.
 */
import { confirm } from "@/workbench/messages";
import { tx } from "@/platform/i18n";
import { create } from "zustand";
import { Channel } from "@tauri-apps/api/core";
import { executeAction, getAction, isActionEnabled } from "@/platform/actions";
import { choosePath, choosePaths } from "@/platform/choosePath";
import {
  call,
  commands,
  isCancelled,
  isTauri,
  nextRequestId,
  type BuildModel,
  type BuildTool,
  type MavenProfile,
  type RequestId,
  type RunConfig,
  type SyncProgress,
} from "@/platform/ipc";
import { buildToolRecovery } from "@/platform/buildToolRecovery";
import { useBuildModel } from "@/platform/buildModel";
import { useProject } from "@/platform/project";
import { canHoldJvmBuild } from "@/platform/projectFiles";
import { invalidateEffectivePomDocuments } from "@/platform/virtualDocs";
import { hostOs } from "@/platform/remote";
import { editorService, maybeEditorService, notifications, notifyBuildSynced } from "@/workbench/contributions";
import { cancelTask, removeTask, upsertTask, useTasks } from "@/workbench/tasks";
import { appendSyncLog, endSyncLog, resetSyncLogs, startSyncLog } from "./syncLog";
import { applySyncProgress, finishSyncRun, retainSyncBuilds, startSyncRun } from "@/platform/buildSync";
import {
  GOAL_TRIGGER_PHASES,
  gradleRoots,
  mavenGoalConfig,
  mavenPomAtPath,
  mavenProjectKey,
  missingPomLines,
  profileKey,
  profilesList,
  type GoalTrigger,
  type GradleRunOptions,
  type MavenRunOptions,
} from "./model";

export interface BuildSettings {
  maven: MavenRunOptions;
  gradle: GradleRunOptions;
  /** Unlinked `pom.xml` files (project-relative) whose "not loaded" banner was skipped, with their subfolders. */
  skippedPoms: string[];
  /** The same for Gradle and sbt: skipped folders, project-relative. */
  skippedBuilds: string[];
  /** Maven tool window › Show Basic Phases Only (IDEA: on): Lifecycle lists 9 phases instead of all of them. */
  basicPhasesOnly: boolean;
  /** Maven goals that run before or after Build / Rebuild, in the order they were added. */
  goalTriggers: GoalTrigger[];
}

export const DEFAULT_SETTINGS: BuildSettings = {
  maven: { offline: false, skipTests: false, profiles: {} },
  gradle: { offline: false, skipTests: false },
  skippedPoms: [],
  skippedBuilds: [],
  basicPhasesOnly: true,
  goalTriggers: [],
};

interface SyncState {
  request: RequestId;
  message: string;
  fraction: number | null;
}

export interface BuildState {
  /** Project the model belongs to. */
  root: string | null;
  model: BuildModel | null;
  loading: boolean;
  error: string | null;
  /** Run configurations (for the "Run Configurations" nodes). */
  configs: RunConfig[];
  syncing: Partial<Record<BuildTool, SyncState>>;
  /** An sbt Reload is running (sbt has no `BuildTool`). */
  sbtSyncing: boolean;
  settings: BuildSettings;
  expanded: Record<BuildTool, Set<string>>;
  /** Execute Goal / Task popup. */
  executeOpen: BuildTool | null;
  starters: { path: string; session: number } | null;
  /** Project selected in each tree (Maven `pom`, Gradle build/project key): where commands run. */
  current: Partial<Record<BuildTool, string>>;
  /** Build files saved in the IDE whose debounced model recheck hasn't settled yet. */
  pendingBuildSaves: ReadonlyMap<string, number>;
}

export const useBuild = create<BuildState>(() => ({
  root: null,
  model: null,
  loading: false,
  error: null,
  configs: [],
  syncing: {},
  sbtSyncing: false,
  settings: DEFAULT_SETTINGS,
  expanded: { maven: new Set(), gradle: new Set() },
  executeOpen: null,
  starters: null,
  current: {},
  pendingBuildSaves: new Map(),
}));

// Shared with the features that follow the build (run, Project view).
useBuild.subscribe((s, prev) => {
  if (s.root !== prev.root || s.model !== prev.model) {
    const dirs = new Set(s.model?.gradle?.map((g) => g.dir));
    retainSyncBuilds(s.root === prev.root ? dirs : null);
    const queued = queuedSyncs.get("gradle");
    if (queued) {
      for (const dir of queued.keys()) if (dir === null ? !dirs.size : !dirs.has(dir)) queued.delete(dir);
    }
  }
  const shared = useBuildModel.getState();
  const gradleOffline = s.settings.gradle.offline;
  const { offline: mavenOffline, skipTests: mavenSkipTests } = s.settings.maven;
  if (
    shared.root !== s.root ||
    shared.model !== s.model ||
    shared.gradleOffline !== gradleOffline ||
    shared.mavenOffline !== mavenOffline ||
    shared.mavenSkipTests !== mavenSkipTests
  )
    useBuildModel.setState({ root: s.root, model: s.model, gradleOffline, mavenOffline, mavenSkipTests });
});

// ---------------------------------------------------------------------------
// Settings (per project)

const SETTINGS_KEY = "openidea.buildTools:";
const HISTORY_KEY = "openidea.buildTools.history:";

export function readSettings(root: string): BuildSettings {
  try {
    const raw = JSON.parse(localStorage.getItem(SETTINGS_KEY + root) ?? "null") as Partial<BuildSettings> | null;
    return {
      maven: { ...DEFAULT_SETTINGS.maven, ...raw?.maven, profiles: { ...raw?.maven?.profiles } },
      gradle: { ...DEFAULT_SETTINGS.gradle, ...raw?.gradle },
      skippedPoms: Array.isArray(raw?.skippedPoms) ? raw.skippedPoms.filter((p) => typeof p === "string") : [],
      skippedBuilds: Array.isArray(raw?.skippedBuilds) ? raw.skippedBuilds.filter((p) => typeof p === "string") : [],
      basicPhasesOnly: raw?.basicPhasesOnly !== false,
      goalTriggers: Array.isArray(raw?.goalTriggers)
        ? raw.goalTriggers.filter(
            (t) =>
              GOAL_TRIGGER_PHASES.includes(t?.phase) && typeof t.project === "string" && typeof t.goal === "string",
          )
        : [],
    };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

function writeSettings(root: string, settings: BuildSettings) {
  try {
    localStorage.setItem(SETTINGS_KEY + root, JSON.stringify(settings));
  } catch {
    /* storage unavailable */
  }
}

export function updateSettings(patch: (s: BuildSettings) => BuildSettings) {
  const settings = patch(useBuild.getState().settings);
  useBuild.setState({ settings });
  const root = useBuild.getState().root;
  if (root) writeSettings(root, settings);
}

export function toggleMavenOffline() {
  updateSettings((s) => ({ ...s, maven: { ...s.maven, offline: !s.maven.offline } }));
  // The Java language server resolves the project offline when the last sync was.
  if (useBuild.getState().model?.maven) scheduleMavenReload(null);
}
export const toggleSkipTests = () =>
  updateSettings((s) => ({ ...s, maven: { ...s.maven, skipTests: !s.maven.skipTests } }));
export const toggleBasicPhasesOnly = () => updateSettings((s) => ({ ...s, basicPhasesOnly: !s.basicPhasesOnly }));
export const toggleGradleOffline = () =>
  updateSettings((s) => ({ ...s, gradle: { ...s.gradle, offline: !s.gradle.offline } }));
export const toggleGradleSkipTests = () =>
  updateSettings((s) => ({ ...s, gradle: { ...s.gradle, skipTests: !s.gradle.skipTests } }));

/** Delay before reloading Maven after a profile or offline toggle, so a few toggles in a row reload once. */
export const PROFILE_RELOAD_DELAY_MS = 800;
let profileReload: ReturnType<typeof setTimeout> | undefined;
const profileRoots = new Set<string | null>();

export function setProfile(profile: string | MavenProfile, checked: boolean | undefined) {
  const id = typeof profile === "string" ? profile : profileKey(profile);
  const projectRoot = typeof profile === "string" ? null : (profile.projectRoot ?? null);
  updateSettings((s) => {
    const profiles = { ...s.maven.profiles };
    if (checked === undefined) delete profiles[id];
    else profiles[id] = checked;
    return { ...s, maven: { ...s.maven, profiles } };
  });
  // The Java language server and Build Project resolve the project with the profiles of the
  // last sync, so a new choice reloads it (IDEA re-imports on a profile change too).
  scheduleMavenReload(projectRoot);
}

function scheduleMavenReload(projectRoot: string | null) {
  profileRoots.add(projectRoot);
  clearTimeout(profileReload);
  profileReload = setTimeout(() => {
    profileReload = undefined;
    for (const root of profileRoots) requestSync("maven", root, true);
    profileRoots.clear();
  }, PROFILE_RELOAD_DELAY_MS);
}

export function readHistory(tool: BuildTool): string[] {
  const root = useBuild.getState().root;
  try {
    const raw = JSON.parse(localStorage.getItem(`${HISTORY_KEY}${tool}:${root}`) ?? "[]") as unknown;
    return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export function pushHistory(tool: BuildTool, line: string) {
  const root = useBuild.getState().root;
  const next = [line, ...readHistory(tool).filter((h) => h !== line)].slice(0, 20);
  try {
    localStorage.setItem(`${HISTORY_KEY}${tool}:${root}`, JSON.stringify(next));
  } catch {
    /* storage unavailable */
  }
}

// ---------------------------------------------------------------------------
// Model

let generation = 0;
let latestRead = 0;
let externalChange = 0;
let buildSaveSeq = 0;
// The task can disappear before an in-flight model read returns.
let cancelledMaven: RequestId | null = null;
/** The automatic reload limited to stale members, and whether an external change came while it ran. */
let scopedSync: RequestId | null = null;
let scopedMissed = false;
/** The next model load is that follow-up. */
let followUp = false;
/** The members a follow-up handed to another reload found changed; null once an external change came since. */
let handedRoots: readonly string[] | null = null;

/**
 * A build file changed outside the editor (VCS update, another tool): the next model load
 * reloads a build it finds stale, IDEA's default "Reload after external changes". Edits in
 * the editor only show "Load … Changes".
 */
export function noteExternalBuildChange() {
  externalChange++;
}

/** How long after the IDE saves a build file its file-system events still count as that save. */
const IDE_SAVE_WINDOW_MS = 5000;
/** Build files the IDE saved, with when: their file-system events are edits made in the IDE. */
const savedByIde = new Map<string, number>();

/** The IDE saved `path` (an editor save, not a tool rewriting it). */
export function noteIdeSave(path: string, now = Date.now()) {
  savedByIde.set(path, now);
}

/** Keeps the reload banner steady from a build file's save until its debounced model recheck settles. */
export function notePendingBuildSave(path: string) {
  const seq = ++buildSaveSeq;
  useBuild.setState((s) => {
    const next = new Map(s.pendingBuildSaves);
    next.set(path, seq);
    return { pendingBuildSaves: next };
  });
}

function prunePendingSaves(saves: ReadonlyMap<string, number>, upTo: number): ReadonlyMap<string, number> {
  if (!saves.size) return saves;
  let changed = false;
  const next = new Map<string, number>();
  for (const [path, seq] of saves) {
    if (seq <= upTo) changed = true;
    else next.set(path, seq);
  }
  return changed ? next : saves;
}

function hasPendingSaveUpTo(upTo: number): boolean {
  for (const seq of useBuild.getState().pendingBuildSaves.values()) {
    if (seq <= upTo) return true;
  }
  return false;
}

/**
 * Whether any of the changed build files was written by something other than the IDE's own
 * save: a VCS update or a tool, also when the file is open in an editor tab.
 */
export function changedOutsideIde(paths: readonly string[], now = Date.now()): boolean {
  let external = false;
  for (const path of paths) {
    const at = savedByIde.get(path);
    if (at !== undefined && now - at <= IDE_SAVE_WINDOW_MS) continue;
    savedByIde.delete(path);
    external = true;
  }
  return external;
}

/** Re-reads the build model (and the run configurations) of the open project. */
export function loadModel(): Promise<void> {
  return readModel(false);
}

/** Re-reads the build model after file changes without invalidating concurrent syncs or link actions. */
export function recheckModel(): Promise<void> {
  return readModel(true);
}

async function readModel(recheck: boolean, suppressMavenAutoReload = false): Promise<void> {
  const root = useProject.getState().project?.root ?? null;
  // A recheck supersedes older reads, but must not invalidate concurrent syncs or link actions.
  const read = ++latestRead;
  const gen = recheck ? generation : ++generation;
  const checkedSaveSeq = buildSaveSeq;
  if (root !== useBuild.getState().root) {
    useBuild.setState({
      root,
      model: null,
      configs: [],
      error: null,
      pendingBuildSaves: new Map(),
      settings: root ? readSettings(root) : DEFAULT_SETTINGS,
      expanded: { maven: new Set(), gradle: new Set() },
      current: {},
    });
  }
  if (!root || useProject.getState().project?.trusted === false || !isTauri()) {
    if (useBuild.getState().pendingBuildSaves.size)
      useBuild.setState((s) => ({ pendingBuildSaves: prunePendingSaves(s.pendingBuildSaves, checkedSaveSeq) }));
    return;
  }
  useBuild.setState({ loading: true });
  const during = useBuild.getState().syncing.maven?.request;
  const previous = useBuild.getState().model;
  const external = externalChange;
  try {
    const [model, configs] = await Promise.all([
      call(commands.buildModel()),
      call(commands.runConfigs(null)).catch(() => [] as RunConfig[]),
    ]);
    if (gen !== generation || read !== latestRead) return;
    // Another reload finished while the hashes were being read. It may already have covered the change.
    if (recheck && previous !== useBuild.getState().model) {
      if (external || followUp || hasPendingSaveUpTo(checkedSaveSeq))
        return readModel(
          true,
          suppressMavenAutoReload || (!!(external || followUp) && during !== undefined && during === cancelledMaven),
        );
      useBuild.setState({ loading: false });
      return;
    }
    useBuild.setState((s) => ({
      model,
      configs,
      loading: false,
      error: null,
      pendingBuildSaves: prunePendingSaves(s.pendingBuildSaves, checkedSaveSeq),
    }));
    // An artifact in the balloon is there now; the banner keeps the others.
    if ((model.maven?.missingPoms?.length ?? 0) < (previous?.maven?.missingPoms?.length ?? 0))
      notifications().expire?.("build-missing-poms");
    if (external || followUp) {
      // Changes after this read began belong to the next debounced load.
      if (external === externalChange) externalChange = 0;
      const maven = suppressMavenAutoReload || during === cancelledMaven ? null : model.maven;
      const running = useBuild.getState().syncing.maven;
      // A follow-up skips members listed only for inputs the hash can't see: the reload just read them.
      // An external change since the reload ended is an ordinary one.
      const found = followUp && !external && maven?.staleRoots ? (maven.changedRoots ?? []) : maven?.staleRoots;
      const pending = followUp;
      // A pom saved in the IDE while the reload that took the follow-up over ran is not the follow-up's to reload.
      const roots = pending && !external && handedRoots ? found?.filter((r) => handedRoots!.includes(r)) : found;
      followUp = false;
      // The automatic reload's own conditions; a reload started by hand arms its follow-up only when they hold too.
      const reloads = !!maven?.stale && maven.syncedAt !== null && roots?.length !== 0;
      if (reloads && !running) void runSyncTool("maven", null, roots, true, true);
      // The running reload skips members outside its list: pick them up once it ends.
      // A follow-up that finds another reload running hands itself to that one.
      else if (
        maven?.stale &&
        running &&
        (running.request === scopedSync ||
          pending ||
          // Scoped, as only a scoped automatic reload has a follow-up: a single-scope model has no staleRoots.
          (running.request === during && reloads && roots))
      )
        [scopedSync, scopedMissed, handedRoots] = [running.request, true, external ? null : (roots ?? null)];
      if (external)
        for (const build of model.gradle ?? [])
          // Queued behind a Gradle reload already running, which may have read the files before the change.
          if (build.stale && build.syncedAt !== null) requestSync("gradle", build.dir, true);
      if (external && model.sbt?.some((b) => b.stale && b.syncedAt !== null)) void syncSbt(true);
    }
  } catch (e) {
    if (gen !== generation || read !== latestRead) return;
    useBuild.setState((s) => ({
      loading: false,
      error: e instanceof Error ? e.message : String(e),
      pendingBuildSaves: prunePendingSaves(s.pendingBuildSaves, checkedSaveSeq),
    }));
  }
}

const UNLINKED_PROJECTS = "languages.java.maven.unlinkedProjects";
const LINKED_PROJECTS = "languages.java.maven.linkedProjects";

/**
 * Adds `poms` to Maven (back from unlinked, or as independent top-level projects when no
 * reactor lists them), or removes them (a linked one is dropped, a discovered one unlinked).
 */
async function setLinked(root: string, poms: string[], linked: boolean) {
  if (useProject.getState().project?.root !== root || useProject.getState().project?.workspace) return;
  const settings = await commands.settingsGet();
  if (useProject.getState().project?.root !== root) return;
  const maven = settings.languages.java?.maven;
  const unlinked = maven?.unlinkedProjects ?? [];
  const extra = maven?.linkedProjects ?? [];
  const opposite = linked ? unlinked : extra;
  const remaining = opposite.filter((pom) => !poms.includes(pom));
  const removed = remaining.length !== opposite.length;
  let model = useBuild.getState().model;
  if (removed) {
    await call(
      commands.settingsSet("project", linked ? UNLINKED_PROJECTS : LINKED_PROJECTS, JSON.stringify(remaining)),
    );
    if (useProject.getState().project?.root !== root) return;
    // A parent can restore a module, and discovery can retain a project after its explicit link is gone.
    model = await call(commands.buildModel());
    if (useProject.getState().project?.root !== root) return;
  }
  const known = new Set(model?.maven?.projects.map((p) => p.pom));
  const current = linked ? extra : unlinked;
  const additions = poms.filter((pom) => known.has(pom) !== linked && !current.includes(pom));
  if (linked) {
    setPomsSkipped(poms, false);
    linkedByUser.add("maven");
  }
  if (!removed && !additions.length) return;
  if (additions.length) {
    await call(
      commands.settingsSet(
        "project",
        linked ? LINKED_PROJECTS : UNLINKED_PROJECTS,
        JSON.stringify([...current, ...additions]),
      ),
    );
  }
  await loadModel();
}

export async function unlinkProjects(pom: string | null) {
  const { root, model } = useBuild.getState();
  const project = model?.maven?.projects.find((p) => p.pom === pom);
  if (!root || !pom || !project || useProject.getState().project?.workspace) return;
  if (
    !(await confirm({
      title: "Unlink Maven projects?",
      message: project.aggregated
        ? "Remove this module and its submodules from Maven? The Java language server stops importing them, so they no longer use memory. Files will remain in the Project view; add the pom.xml again to restore them."
        : "Remove this project and its modules from Maven? Files will remain in the Project view.",
      ok: "Unlink",
    }))
  )
    return;
  cancelSync("maven");
  await setLinked(root, [pom], false);
  setPomsSkipped([pom], true);
}

function setPomsSkipped(poms: readonly string[], skipped: boolean) {
  const before = useBuild.getState().settings.skippedPoms;
  const after = skipped ? [...new Set([...before, ...poms])] : before.filter((p) => !poms.includes(p));
  if (after.length !== before.length) updateSettings((s) => ({ ...s, skippedPoms: after }));
}

/**
 * The project-relative (or, outside the opened project, absolute) `pom.xml` at `path`
 * when Maven doesn't load it: neither a linked project nor a module of one.
 */
export function unlinkedPom(path: string): string | null {
  const { model, root } = useBuild.getState();
  const project = useProject.getState().project;
  if (!model || !root || project?.root !== root || project.workspace || !isPomFileName(path)) return null;
  if (mavenPomAtPath(model.maven?.projects ?? [], root, path)) return null;
  return classifyPickedPoms(root, [path]).link[0] ?? null;
}

/** Whether to offer loading the unlinked `pom` above its editor: inside the project, not under build output or source sets, not skipped. */
export function suggestsLoadingPom(pom: string, skipped: readonly string[]): boolean {
  if (pom.startsWith("/") || /^[A-Za-z]:\//.test(pom)) return false;
  if (!canHoldJvmBuild(pom.split("/").slice(0, -1).join("/"))) return false;
  return !skipped.some((s) => {
    const dir = s.split("/").slice(0, -1).join("/");
    return s === pom || dir === "" || pom.startsWith(`${dir}/`);
  });
}

/** Add as Maven Project: links an unlinked `pom.xml`. */
export async function addPomAsProject(path: string) {
  const root = useBuild.getState().root;
  const pom = unlinkedPom(path);
  if (root && pom) await setLinked(root, [pom], true);
}

/** Skip on the "not loaded" banner: stop offering this project and the ones under it. */
export function skipPom(pom: string) {
  setPomsSkipped([pom], true);
}

/** A picked path in one comparable form: slashes unified, `\\?\` prefixes stripped. */
function comparablePath(p: string) {
  const slashes = p.replace(/\\/g, "/");
  const unc = /^\/\/\?\/UNC\//i.exec(slashes);
  if (unc) return `//${slashes.slice(unc[0].length)}`;
  return slashes.replace(/^\/\/\?\//, "");
}

function pomFileName(path: string): string {
  const name = path.split("/").pop() ?? "";
  return hostOs() === "windows" ? name.toLowerCase() : name;
}

function isPomFileName(path: string): boolean {
  return pomFileName(path) === "pom.xml";
}

/** Lexical `.` / `..` collapse. A drive letter stays the first component. */
function lexicalPath(path: string): string {
  const unc = path.startsWith("//");
  const rooted = path.startsWith("/");
  const drive = /^[A-Za-z]:\//.test(path);
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      const top = parts[parts.length - 1];
      if (top && top !== ".." && !(drive && parts.length === 1)) parts.pop();
      else if (!rooted && !drive) parts.push("..");
      continue;
    }
    parts.push(part);
  }
  if (unc) return `//${parts.join("/")}`;
  if (rooted) return `/${parts.join("/")}`;
  return parts.join("/");
}

function isInsideRoot(root: string, path: string): boolean {
  const prefix = `${root}/`;
  return hostOs() === "windows" ? path.toLowerCase().startsWith(prefix.toLowerCase()) : path.startsWith(prefix);
}

/**
 * POMs to link, and picks to reject. Inside the opened project the link is
 * project-relative; outside it the link is the absolute `pom.xml`. `.` and `..`
 * collapse first, so `root/a/../b/pom.xml` is `b/pom.xml` and `root/../B/pom.xml`
 * is that sibling. The backend canonicalizes spellings of the same file. A pick
 * outside the recognized POM file names is rejected. Drive-letter case and `\\?\` prefixes must
 * not matter on Windows (#2626).
 */
export function classifyPickedPoms(root: string, picked: readonly string[]): { link: string[]; rejected: string[] } {
  const base = lexicalPath(comparablePath(root).replace(/\/$/, ""));
  const link: string[] = [];
  const rejected: string[] = [];
  const seen = new Set<string>();
  for (const raw of picked) {
    const path = lexicalPath(comparablePath(raw));
    const file = pomFileName(path);
    const isPom = file === "pom.xml" || /^pom-.+\.xml$/.test(file);
    const absolute = path.startsWith("/") || path.startsWith("//") || /^[A-Za-z]:\//.test(path);
    if (!isPom || (!isInsideRoot(base, path) && !absolute)) {
      rejected.push(raw);
      continue;
    }
    const key = isInsideRoot(base, path) ? path.slice(base.length + 1) : path;
    const id = hostOs() === "windows" ? key.toLowerCase() : key;
    if (seen.has(id)) continue;
    seen.add(id);
    link.push(key);
  }
  return { link, rejected };
}

/** Choose Maven POM files and link them. `dialogTitle` is already translated. */
export async function addProjects(dialogTitle?: string) {
  const root = useProject.getState().project?.root;
  if (!root || useProject.getState().project?.workspace || !isTauri()) return;
  const paths = await choosePaths({
    title: dialogTitle ?? tx`Add Maven Projects`,
    directory: false,
    defaultPath: root,
    filters: [{ name: "pom.xml, pom-*.xml", extensions: ["xml"] }],
  });
  if (!paths.length) return;
  const { link, rejected } = classifyPickedPoms(root, paths);
  if (link.length) await setLinked(root, link, true);
  // Dropping every pick silently looks exactly like the button doing nothing (#2626).
  if (rejected.length)
    notifications().notify({
      group: "tools",
      level: "warning",
      title: tx`Some Maven projects were not added`,
      body: tx`Choose pom.xml or pom-*.xml files. These files were not added: ${rejected.slice(0, 3).join(", ")}${rejected.length > 3 ? ` (+${rejected.length - 3} more)` : ""}`,
      key: "maven-add-outside-root",
    });
}

/** `pom.xml` for a module directory, or the path itself when it already names that file. */
export function mavenPomForImport(picked: string): string {
  const path = lexicalPath(comparablePath(picked)).replace(/\/$/, "");
  return isPomFileName(path) ? path : `${path}/pom.xml`;
}

/** Gradle files that make a directory a Gradle build, most specific first. */
const GRADLE_BUILD_FILES = ["settings.gradle.kts", "settings.gradle", "build.gradle.kts", "build.gradle"];

/**
 * How a picked module directory (or its `pom.xml`) is imported: by its `pom.xml`, else by its
 * Gradle settings or build script, else as plain sources. One listing of the directory itself,
 * not a scan of its children; `null` when it can't be read.
 */
export async function moduleImportKind(
  picked: string,
): Promise<{ kind: "maven" | "gradle"; file: string } | { kind: "sources"; dir: string } | null> {
  const path = lexicalPath(comparablePath(picked)).replace(/\/$/, "");
  const dir = isPomFileName(path) ? path.slice(0, path.lastIndexOf("/")) || "/" : path;
  const files = await fileNames(dir);
  if (!files) return null;
  const has = (name: string) =>
    hostOs() === "windows" ? [...files].find((f) => f.toLowerCase() === name.toLowerCase()) : files.has(name) && name;
  const child = (name: string) => `${dir === "/" ? "" : dir}/${name}`;
  const pom = has("pom.xml");
  if (pom) return { kind: "maven", file: child(pom) };
  for (const name of GRADLE_BUILD_FILES) {
    const found = has(name);
    if (found) return { kind: "gradle", file: child(found) };
  }
  return { kind: "sources", dir };
}

/**
 * Project Structure › Modules › Import Module from Existing Sources: any directory, like IDEA.
 * A `pom.xml` is linked as a Maven project, a Gradle settings or build script as a Gradle build;
 * the opened folder stays the project root and no build file is edited. A directory without
 * either outside the project is attached as another root, where its sources are detected; one
 * inside the project is already part of it.
 */
export async function importModuleFromExistingSources() {
  const project = useProject.getState().project;
  const root = project?.root;
  if (!root || !isTauri()) return;
  const path = await choosePath({
    title: tx`Import Module from Existing Sources`,
    directory: true,
    defaultPath: project.workspace?.projects[0] ?? root,
  });
  if (!path) return;
  // A window with several projects has no single build to link into: each attached root is a
  // project with its own build, so the directory joins as another one, as Attach Project does.
  if (project.workspace) {
    const dir = lexicalPath(comparablePath(path)).replace(/\/$/, "");
    const inside = project.workspace.projects
      .map((p) => lexicalPath(comparablePath(p)).replace(/\/$/, ""))
      .find((p) => dir === p || isInsideRoot(p, dir));
    if (inside) {
      const name = dir.split("/").pop() || dir;
      notifications().notify({
        group: "tools",
        level: "info",
        title: tx`Already in the project`,
        body: tx`${name} is inside the opened project, so its sources are already part of it.`,
        key: "module-import-inside",
      });
      return;
    }
    await executeAction("project.attachFolder", path);
    return;
  }
  const found = await moduleImportKind(path);
  if (!found) {
    notifications().notify({
      group: "tools",
      level: "warning",
      title: tx`Module was not imported`,
      body: tx`Cannot read ${path}.`,
      key: "module-import-unreadable",
    });
    return;
  }
  const showTool = async (id: string) => {
    try {
      const { toolWindowService } = await import("@/workbench/contributions");
      toolWindowService().show(id);
    } catch {
      /* Tests and hosts without the tool-window service still link the build. */
    }
  };
  if (found.kind === "gradle") {
    await showTool("gradle");
    await linkGradleBuildFiles(root, [found.file]);
    return;
  }
  if (found.kind === "sources") {
    const dir = lexicalPath(comparablePath(found.dir));
    const base = lexicalPath(comparablePath(root).replace(/\/$/, ""));
    const name = dir.split("/").pop() || dir;
    if (dir === base || isInsideRoot(base, dir)) {
      notifications().notify({
        group: "tools",
        level: "info",
        title: tx`Already in the project`,
        body: tx`${name} is inside the opened project, so its sources are already part of it.`,
        key: "module-import-inside",
      });
      return;
    }
    const attach = getAction("project.attachFolder");
    if (!attach || !isActionEnabled(attach)) {
      // Another root can't be attached here (a remote window): say so instead of offering it.
      notifications().notify({
        group: "tools",
        level: "warning",
        title: tx`Module was not imported`,
        body: tx`${name} has no pom.xml or Gradle build file, and a folder outside the project can't be attached as another root in this window. Move it into the project folder, or add a pom.xml or Gradle build file to it.`,
        key: "module-import-no-attach",
      });
      return;
    }
    if (
      await confirm({
        title: tx`Import Module from Existing Sources`,
        message: tx`${name} has no pom.xml or Gradle build file. Attach it to this project as another root? Its source folders are detected automatically.`,
        ok: tx`Attach`,
      })
    )
      await executeAction("project.attachFolder", path);
    return;
  }
  await showTool("maven");
  const { link, rejected } = classifyPickedPoms(root, [found.file]);
  if (link.length) await setLinked(root, link, true);
  if (rejected.length)
    notifications().notify({
      group: "tools",
      level: "warning",
      title: tx`Some Maven projects were not added`,
      body: tx`Choose pom.xml or pom-*.xml files. These files were not added: ${rejected.slice(0, 3).join(", ")}${rejected.length > 3 ? ` (+${rejected.length - 3} more)` : ""}`,
      key: "maven-add-outside-root",
    });
}

/** The names of the regular files (or links to one) in `dir`; `null` when it can't be listed. */
async function fileNames(dir: string): Promise<Set<string> | null> {
  if (!dir) return null;
  try {
    const { call, commands } = await import("@/platform/ipc");
    const entries = await call(commands.fsReadDir(dir));
    return new Set(
      entries
        .filter((entry) => entry.kind === "file" || (entry.kind === "symlink" && entry.targetKind === "file"))
        .map((entry) => entry.name),
    );
  } catch {
    return null;
  }
}

/** Links independent Gradle builds without changing their files or build scripts. */
export async function linkGradleProjects() {
  const gen = generation;
  const root = useProject.getState().project?.root;
  if (
    !root ||
    useProject.getState().project?.workspace ||
    useProject.getState().project?.trusted === false ||
    !isTauri()
  )
    return;
  const paths = await choosePaths({
    title: tx`Link Gradle Projects`,
    directory: false,
    defaultPath: root,
    filters: [{ name: "Gradle build files", extensions: ["gradle", "kts"] }],
  });
  if (!paths.length || useProject.getState().project?.root !== root || gen !== generation) return;
  await linkGradleBuildFiles(root, paths);
}

/** Links the Gradle builds of `paths` (settings or build scripts) into the project at `root`. */
export async function linkGradleBuildFiles(root: string, paths: string[]) {
  const gen = generation;
  if (useProject.getState().project?.trusted === false) return;
  const before = new Set(useBuild.getState().model?.gradle?.map((g) => g.dir));
  const model = await call(commands.gradleLinkProjects(paths));
  if (useProject.getState().project?.root !== root || gen !== generation) return;
  const added = (model.gradle ?? []).map((b) => b.dir).filter((dir) => !before.has(dir));
  updateSettings((s) => ({ ...s, skippedBuilds: s.skippedBuilds.filter((dir) => !added.includes(dir)) }));
  for (const dir of added) linkedByUser.add(`gradle:${dir}`);
  const configs = await call(commands.runConfigs(null)).catch(() => useBuild.getState().configs);
  if (useProject.getState().project?.root === root && gen === generation)
    useBuild.setState((s) => ({
      model,
      configs,
      expanded: {
        ...s.expanded,
        gradle: new Set([...s.expanded.gradle, ...initialExpanded("gradle", model)]),
      },
    }));
}

/** Skip on the "not loaded" banner: stop offering this build and the ones under it. */
export function setBuildSkipped(dir: string) {
  updateSettings((s) => ({ ...s, skippedBuilds: [...new Set([...s.skippedBuilds, dir])] }));
}

export async function unlinkGradleProjects(buildDir: string | null) {
  const expectedGeneration = generation;
  const { root, model } = useBuild.getState();
  const build = model?.gradle?.find((g) => g.dir === buildDir);
  if (
    !root ||
    useProject.getState().project?.workspace ||
    !build ||
    !(await confirm({
      title: "Unlink Gradle project?",
      message:
        "Remove this build from Gradle? Files will remain in the Project view; link its build file again to restore it.",
      ok: "Unlink",
    }))
  )
    return;
  if (useProject.getState().project?.root !== root || expectedGeneration !== generation) return;
  const gen = ++generation;
  const unlinkedSaveSeq = buildSaveSeq;
  queuedSyncs.delete("gradle");
  cancelSync("gradle");
  let next: BuildModel;
  try {
    next = await call(commands.gradleUnlinkProjects([build.dir]));
  } catch (e) {
    if (gen === generation) {
      if (hasPendingSaveUpTo(unlinkedSaveSeq)) void readModel(true);
      else useBuild.setState({ loading: false });
    }
    throw e;
  }
  if (useProject.getState().project?.root !== root || gen !== generation) return;
  setBuildSkipped(build.dir);
  const configs = await call(commands.runConfigs(null)).catch(() => useBuild.getState().configs);
  if (useProject.getState().project?.root !== root || gen !== generation) return;
  useBuild.setState((s) => ({
    model: next,
    configs,
    loading: false,
    current: { ...s.current, gradle: undefined },
    pendingBuildSaves: prunePendingSaves(s.pendingBuildSaves, unlinkedSaveSeq),
  }));
  if (buildSaveSeq > unlinkedSaveSeq) void readModel(true);
  return true;
}

/** Links independent sbt builds without changing their files or build definitions. */
export async function linkSbtProjects() {
  // Like linkGradleProjects: a pick must not survive a model reload or unlink (which
  // bumps the generation), but linking itself must not invalidate a concurrent link.
  const gen = generation;
  const root = useProject.getState().project?.root;
  if (
    !root ||
    useProject.getState().project?.workspace ||
    useProject.getState().project?.trusted === false ||
    !isTauri()
  )
    return;
  const paths = await choosePaths({
    title: tx`Link sbt Projects`,
    directory: false,
    defaultPath: root,
    filters: [{ name: tx`sbt build files`, extensions: ["sbt"] }],
  });
  if (!paths.length || useProject.getState().project?.root !== root || gen !== generation) return;
  await linkSbtBuildFiles(root, paths);
}

/** Links the sbt builds of `paths` (`build.sbt` files) into the project at `root`. */
export async function linkSbtBuildFiles(root: string, paths: string[]) {
  const gen = generation;
  if (useProject.getState().project?.trusted === false) return;
  const model = await call(commands.sbtLinkProjects(paths));
  if (useProject.getState().project?.root !== root || gen !== generation) return;
  const configs = await call(commands.runConfigs(null)).catch(() => useBuild.getState().configs);
  if (useProject.getState().project?.root === root && gen === generation) useBuild.setState({ model, configs });
}

export async function unlinkSbtProjects(buildDir: string | null) {
  const expectedGeneration = generation;
  const { root, model } = useBuild.getState();
  // Mirrors unlinkGradleProjects (minus its sync teardown): no trusted check, the
  // backend's require_trust is the gate; ++generation invalidates in-flight links.

  const build = model?.sbt?.find((b) => b.dir === buildDir);
  if (
    !root ||
    useProject.getState().project?.workspace ||
    !build ||
    !(await confirm({
      title: "Unlink sbt project?",
      // Outside-root builds are not registered in the Project view, so they promise
      // only that the files stay on disk.
      message: /^(?:[A-Za-z]:[\\/]|\/)/.test(build.dir)
        ? "Remove this build from sbt? Its files stay on disk; link its build.sbt again to restore it."
        : "Remove this build from sbt? Files will remain in the Project view; link its build.sbt again to restore it.",
      ok: "Unlink",
    }))
  )
    return;
  if (useProject.getState().project?.root !== root || expectedGeneration !== generation) return;
  const gen = ++generation;
  const unlinkedSaveSeq = buildSaveSeq;
  let next: BuildModel;
  try {
    next = await call(commands.sbtUnlinkProjects([build.dir]));
  } catch (e) {
    if (gen === generation) {
      if (hasPendingSaveUpTo(unlinkedSaveSeq)) void readModel(true);
      else useBuild.setState({ loading: false });
    }
    throw e;
  }
  if (useProject.getState().project?.root !== root || gen !== generation) return;
  setBuildSkipped(build.dir);
  const configs = await call(commands.runConfigs(null)).catch(() => useBuild.getState().configs);
  if (useProject.getState().project?.root === root && gen === generation) {
    useBuild.setState((s) => ({
      model: next,
      configs,
      loading: false,
      pendingBuildSaves: prunePendingSaves(s.pendingBuildSaves, unlinkedSaveSeq),
    }));
    if (buildSaveSeq > unlinkedSaveSeq) void readModel(true);
  }
  return true;
}

/** Tree keys expanded on first show: the top-level projects. */
export function initialExpanded(tool: BuildTool, model: BuildModel): Set<string> {
  if (tool === "maven") return new Set(model.maven?.projects.filter((p) => !p.aggregated).map(mavenProjectKey) ?? []);
  return new Set(gradleRoots(model.gradle ?? []).map((n) => n.key));
}

const TITLES: Record<BuildTool, string> = { maven: "Syncing Maven projects", gradle: "Syncing Gradle projects" };

/** Tools to sync again once their running sync ends: buildDir -> automatic flag. */
const queuedSyncs = new Map<BuildTool, Map<string | null, boolean>>();

/** Builds linked this session (`maven`, `gradle:<dir>`): their first sync starts like a root build's. */
export const linkedByUser = new Set<string>();

/** Syncs `tool` now, or right after the sync in progress (which used the previous options). */
export function requestSync(tool: BuildTool, buildDir: string | null = null, automatic = false) {
  if (useBuild.getState().syncing[tool]) {
    const queued = queuedSyncs.get(tool) ?? new Map<string | null, boolean>();
    // A manual request promotes an already-queued automatic request for the same buildDir.
    const existing = queued.get(buildDir);
    queued.set(buildDir, existing === undefined ? automatic : existing && automatic);
    queuedSyncs.set(tool, queued);
  } else void runSyncTool(tool, buildDir, null, false, automatic);
}

/**
 * Reloads one Maven workspace member / linked Gradle build, or all builds when `buildDir` is null.
 * `changedOnly` lets Maven skip the top-level projects whose files are the same as in a recent sync.
 */
export function syncTool(
  tool: BuildTool,
  buildDir: string | null = null,
  staleRoots?: readonly string[] | null,
  changedOnly = false,
): Promise<void> {
  return runSyncTool(tool, buildDir, staleRoots, changedOnly, false);
}

async function runSyncTool(
  tool: BuildTool,
  buildDir: string | null,
  staleRoots: readonly string[] | null | undefined,
  changedOnly: boolean,
  automatic: boolean,
): Promise<void> {
  const state = useBuild.getState();
  const gen = generation;
  const root = state.root;
  if (!root || useProject.getState().project?.trusted === false || !isTauri() || state.syncing[tool]) return;
  const request = nextRequestId();
  if (tool === "maven" && staleRoots) [scopedSync, scopedMissed] = [request, false];
  let ended = false;
  let failed = false;
  let cancelled = false;
  const taskId = `build-sync:${tool}`;
  const cancel = () => {
    cancelled = true;
    // Stop drops the follow-up, as cancelSync does.
    if (tool === "maven") {
      cancelledMaven = request;
      followUp = false;
    }
    if (scopedSync === request) [scopedSync, scopedMissed] = [null, false];
    void commands.cancelRequest(request);
  };
  const setSync = (s: SyncState | undefined) => useBuild.setState((st) => ({ syncing: { ...st.syncing, [tool]: s } }));
  setSync({ request, message: TITLES[tool], fraction: null });
  startSyncLog(tool);
  // The Build tool window's Sync tab: Gradle reports each build's sync.
  const syncRun = tool === "gradle" ? startSyncRun(useProject.getState().project?.name ?? TITLES[tool]) : null;
  let syncError: string | null = null;
  upsertTask({ id: taskId, title: TITLES[tool], message: null, fraction: null, done: false, cancel });
  let syncing: Channel<SyncProgress> | undefined;
  const onProgress = (p: SyncProgress, channel: Channel<SyncProgress>) => {
    if (useBuild.getState().syncing[tool]?.request !== request) return;
    if (syncRun !== null) applySyncProgress(syncRun, p);
    // A build's start or end alone: nothing for the progress line.
    if (p.event && p.line == null && !p.message) return;
    if (p.line != null) {
      appendSyncLog(tool, p.line);
      return;
    }
    // A large message can arrive after the next member's sync started.
    if (channel !== syncing) return;
    setSync({ request, message: p.message, fraction: p.fraction });
    upsertTask({ id: taskId, title: TITLES[tool], message: p.message, fraction: p.fraction, done: false, cancel });
  };
  try {
    const editor = !automatic ? maybeEditorService() : undefined;
    if (editor?.saveAll) {
      await editor.saveAll({ skipUntitled: true }).catch(() => undefined);
      if (
        cancelled ||
        useBuild.getState().root !== root ||
        gen !== generation ||
        useBuild.getState().syncing[tool]?.request !== request
      ) {
        ended = true;
        return;
      }
    }
    const syncedSaveSeq = buildSaveSeq;
    const { settings, model } = useBuild.getState();
    const offline = tool === "maven" ? settings.maven.offline : settings.gradle.offline;
    const roots =
      tool === "maven" && useProject.getState().project?.workspace
        ? [...new Set(model?.maven?.projects.map((p) => p.projectRoot ?? null))].filter(
            (r) => !buildDir || r === buildDir,
          )
        : [buildDir];
    let next = model;
    // A scoped reload sends only its stale members; an attached primary (null owner) then
    // sends its folder, since null would reload every workspace member.
    const requests = roots
      .filter((member) => !staleRoots || staleRoots.includes(member ?? root))
      .map((member) => ({ member, dir: staleRoots ? (member ?? root) : member }));
    if (!requests.length) return;
    // With an attached primary every reply is kept, as before.
    const replies = roots.includes(null) ? -1 : requests.length - 1;
    for (const [i, { member, dir }] of requests.entries()) {
      if (cancelled || useBuild.getState().root !== root || useBuild.getState().syncing[tool]?.request !== request) {
        ended = true;
        return;
      }
      const profiles =
        tool === "maven" && model?.maven
          ? profilesList(
              model.maven.profiles.filter((p) => (p.projectRoot ?? null) === member),
              settings.maven.profiles,
            )
          : [];
      // Only the last model is kept: the members before it skip building theirs.
      const skipModel = replies >= 0 && i < replies;
      // A channel ends with the command it was given to: each member's sync needs its own.
      const channel = new Channel<SyncProgress>();
      syncing = channel;
      channel.onmessage = (p) => onProgress(p, channel);
      // oxlint-disable-next-line no-await-in-loop -- roots sync in order; cancellation is checked between them and the last model wins
      const reply = await call(
        commands.buildSync(tool, request, offline, profiles, dir, channel, skipModel, changedOnly),
      );
      if (!skipModel) next = reply;
    }
    if (!next) return;
    if (cancelled) {
      ended = true;
      return;
    }
    if (useBuild.getState().root !== root || gen !== generation) return;
    const configs = await call(commands.runConfigs(null)).catch(() => useBuild.getState().configs);
    if (cancelled) {
      ended = true;
      return;
    }
    if (useBuild.getState().root !== root || gen !== generation) return;
    useBuild.setState((s) => ({
      model: next,
      configs,
      pendingBuildSaves: prunePendingSaves(s.pendingBuildSaves, syncedSaveSeq),
    }));
    // A build file saved while this sync was in flight may have been missed by `next`.
    if (buildSaveSeq > syncedSaveSeq) void readModel(true);
    const failures = tool === "gradle" ? next.gradle?.filter((g) => g.syncError) : undefined;
    const error = tool === "maven" ? next.maven?.syncError : failures?.map((g) => g.syncError).join("\n");
    const missing = tool === "maven" && next.maven ? missingPomLines(next.maven) : [];
    failed = !!error;
    if (error)
      notifications().notify({
        group: "run",
        level: "warning",
        title: tool === "maven" ? "Maven sync finished with errors" : "Gradle sync failed",
        ...withShowInBuild(tool, buildToolRecovery([error, ...missing].join("\n")), failures?.[0]?.dir),
        key: `build-sync-${tool}`,
      });
    // A clean reload takes down the previous failure's balloon; the log keeps it.
    else notifications().expire?.(`build-sync-${tool}`);
    // Its own key: "Don't Show Again" for it must not hide a failed sync.
    if (missing.length && !error)
      notifications().notify({
        group: "run",
        level: "warning",
        title: "Maven sync finished with warnings",
        body: missing.join("\n"),
        key: "build-missing-poms",
      });
    else if (tool === "maven") notifications().expire?.("build-missing-poms");
    if (tool === "maven" && !error) invalidateEffectivePomDocuments();
    notifyBuildSynced(tool, !error);
  } catch (e) {
    ended = true;
    if (!isCancelled(e)) {
      failed = true;
      syncError = e instanceof Error ? e.message : String(e);
      if (useBuild.getState().syncing[tool]?.request === request)
        appendSyncLog(tool, e instanceof Error ? e.message : String(e));
      notifications().notify({
        group: "run",
        level: "error",
        title: tool === "maven" ? "Cannot reload Maven projects" : "Cannot reload Gradle projects",
        ...withShowInBuild(tool, buildToolRecovery(e instanceof Error ? e.message : String(e))),
        key: `build-sync-${tool}`,
      });
      notifyBuildSynced(tool, false);
    }
  } finally {
    if (syncRun !== null) finishSyncRun(syncRun, { cancelled: ended && !failed, error: syncError });
    if (useBuild.getState().syncing[tool]?.request === request) {
      setSync(undefined);
      endSyncLog(tool, failed);
      upsertTask({ id: taskId, title: TITLES[tool], message: null, fraction: 1, done: true });
      const queued = queuedSyncs.get(tool);
      const next = queued?.entries().next();
      if (next && !next.done && useBuild.getState().root === root) {
        const [nextDir, nextAutomatic] = next.value;
        queued!.delete(nextDir);
        if (!queued!.size) queuedSyncs.delete(tool);
        void runSyncTool(tool, nextDir, null, false, nextAutomatic);
        // A member queued by hand runs first; the follow-up waits for it.
        if (scopedSync === request && scopedMissed && !ended)
          scopedSync = useBuild.getState().syncing.maven?.request ?? null;
      } else if (scopedSync === request && scopedMissed && !ended && useBuild.getState().root === root) {
        // Let the backend choose again from the hashes as they are now.
        followUp = true;
        void readModel(true);
      }
    }
    if (scopedSync === request) [scopedSync, scopedMissed] = [null, false];
  }
}

/** A failed Gradle sync also offers its Sync tab in the Build tool window. */
function withShowInBuild<R extends { actions: { label: string; run: () => void }[] }>(
  tool: BuildTool,
  recovery: R,
  dir?: string,
): R {
  if (tool !== "gradle") return recovery;
  const show = { label: tx("Show in Build"), run: () => void executeAction("build.showSync", dir) };
  return { ...recovery, actions: [...recovery.actions, show] };
}

export function cancelSync(tool: BuildTool) {
  queuedSyncs.delete(tool);
  if (tool === "maven") [scopedSync, scopedMissed, followUp] = [null, false, false];
  const s = useBuild.getState().syncing[tool];
  if (!s) return;
  const taskId = `build-sync:${tool}`;
  if (useTasks.getState().tasks.some((t) => t.id === taskId && t.cancel)) cancelTask(taskId);
  else void commands.cancelRequest(s.request);
}

/** The in-flight sbt reload, so the toolbar shows it once and cancels it. */
let sbtSyncRequest: RequestId | null = null;

/** sbt has no `BuildTool`; its Reload runs the report task and caches the evaluated roots. */
export async function syncSbt(automatic = false): Promise<void> {
  const root = useBuild.getState().root;
  const gen = generation;
  if (!root || useProject.getState().project?.trusted === false || !isTauri() || sbtSyncRequest !== null) return;
  const request = nextRequestId();
  sbtSyncRequest = request;
  useBuild.setState({ sbtSyncing: true });
  const taskId = "build-sync:sbt";
  const title = "Syncing sbt projects";
  let cancelled = false;
  const cancel = () => {
    cancelled = true;
    void commands.cancelRequest(request);
  };
  startSyncLog("sbt");
  upsertTask({ id: taskId, title, message: null, fraction: null, done: false, cancel });
  let failed = false;
  const channel = new Channel<SyncProgress>();
  channel.onmessage = (p) => {
    if (sbtSyncRequest !== request) return;
    if (p.line != null) {
      appendSyncLog("sbt", p.line);
      return;
    }
    upsertTask({ id: taskId, title, message: p.message, fraction: p.fraction, done: false, cancel });
  };
  try {
    const editor = !automatic ? maybeEditorService() : undefined;
    if (editor?.saveAll) {
      await editor.saveAll({ skipUntitled: true }).catch(() => undefined);
      if (cancelled || useBuild.getState().root !== root || gen !== generation || sbtSyncRequest !== request) return;
    }
    const syncedSaveSeq = buildSaveSeq;
    const model = await call(commands.sbtSync(request, channel));
    if (cancelled || useBuild.getState().root !== root || gen !== generation) return;
    const configs = await call(commands.runConfigs(null)).catch(() => useBuild.getState().configs);
    if (cancelled || useBuild.getState().root !== root || gen !== generation) return;
    useBuild.setState((s) => ({
      model,
      configs,
      pendingBuildSaves: prunePendingSaves(s.pendingBuildSaves, syncedSaveSeq),
    }));
    if (buildSaveSeq > syncedSaveSeq) void readModel(true);
    notifications().expire?.("build-sync-sbt");
  } catch (e) {
    failed = !isCancelled(e);
    if (failed && sbtSyncRequest === request) appendSyncLog("sbt", e instanceof Error ? e.message : String(e));
    if (!isCancelled(e))
      notifications().notify({
        group: "run",
        level: "error",
        title: "Cannot reload sbt projects",
        ...buildToolRecovery(e instanceof Error ? e.message : String(e)),
        key: "build-sync-sbt",
      });
    // The failed run was recorded: the model no longer reports the build files as changed.
    if (!isCancelled(e) && useBuild.getState().root === root && gen === generation) void readModel(true);
  } finally {
    if (sbtSyncRequest === request) {
      sbtSyncRequest = null;
      useBuild.setState({ sbtSyncing: false });
      endSyncLog("sbt", failed);
      upsertTask({ id: taskId, title, message: null, fraction: 1, done: true });
    }
  }
}

export function resetBuild() {
  generation++;
  externalChange = 0;
  savedByIde.clear();
  clearTimeout(profileReload);
  profileReload = undefined;
  profileRoots.clear();
  queuedSyncs.clear();
  linkedByUser.clear();
  useAnalyzer.setState({ module: null });
  for (const tool of ["maven", "gradle"] as const) {
    cancelSync(tool);
    removeTask(`build-sync:${tool}`);
  }
  if (sbtSyncRequest !== null) {
    void commands.cancelRequest(sbtSyncRequest);
    sbtSyncRequest = null;
  }
  removeTask("build-sync:sbt");
  resetSyncLogs();
  useBuild.setState({
    root: null,
    model: null,
    configs: [],
    syncing: {},
    sbtSyncing: false,
    error: null,
    executeOpen: null,
    starters: null,
    current: {},
    pendingBuildSaves: new Map(),
    settings: DEFAULT_SETTINGS,
    expanded: { maven: new Set(), gradle: new Set() },
  });
}

// ---------------------------------------------------------------------------
// Running (through the run feature's actions)

export function runConfig(config: RunConfig, mode: "run" | "debug", mavenGoal = false) {
  // `select: false`: running a goal or task from the tool window leaves the selected configuration alone, like IDEA.
  void executeAction(mode === "debug" ? "run.debugConfig" : "run.runConfig", {
    config,
    temporary: true,
    select: false,
    ...(mavenGoal ? { mavenGoal: true } : {}),
  });
}

/**
 * Runs `config` in the Run tool window; resolves with its exit code, "stopped" when it was stopped,
 * or `null` when it didn't start.
 */
export function runToExit(
  config: RunConfig,
  options: { temporary?: boolean; show?: boolean; signal?: AbortSignal; launch?: string } = { temporary: true },
): Promise<number | "stopped" | null> {
  return new Promise((resolve) => {
    const onExit = (code: number | null, stopped: boolean) => resolve(stopped ? "stopped" : code);
    void executeAction("run.runConfig", { config, ...options, onExit }).then((ran) => {
      if (!ran) resolve(null);
    });
  });
}

/**
 * Generate Sources and Update Folders: runs `generate-sources` for the Maven project at `pom`, or
 * for every top-level project, then reloads the Maven projects so folders created by the build
 * (`target/generated-sources/...`) become source folders.
 */
export async function generateSources(pom?: string | null): Promise<void> {
  const { model, settings } = useBuild.getState();
  const maven = model?.maven;
  if (!maven) return;
  const projects = maven.projects.filter((p) => (pom ? p.pom === pom : !p.aggregated));
  let ran = false;
  for (const project of projects) {
    // oxlint-disable-next-line no-await-in-loop -- goals run one project at a time in the Run tool window and stop on cancellation
    const code = await runToExit(mavenGoalConfig(project, ["generate-sources"], maven, settings.maven));
    if (typeof code !== "number") return;
    ran ||= code === 0;
  }
  if (ran) await syncTool("maven");
}

export async function createRunConfig(config: RunConfig) {
  await executeAction("run.createConfig", config);
  const configs = await call(commands.runConfigs(null)).catch(() => useBuild.getState().configs);
  useBuild.setState({ configs });
}

export function setExpanded(tool: BuildTool, expanded: Set<string>) {
  useBuild.setState((s) => ({ expanded: { ...s.expanded, [tool]: expanded } }));
}

export function setCurrentProject(tool: BuildTool, id: string | undefined) {
  if (useBuild.getState().current[tool] !== id) useBuild.setState((s) => ({ current: { ...s.current, [tool]: id } }));
}

// ---------------------------------------------------------------------------
// Dependency Analyzer (an editor tab)

export const ANALYZER_KIND = "maven.dependencyAnalyzer";

/**
 * Module the Dependency Analyzer shows: a Maven `pom` or a Gradle build/project key;
 * `null` = the first one.
 */
export const useAnalyzer = create<{ module: string | null }>(() => ({ module: null }));

/** Opens (or focuses) the Dependency Analyzer tab, showing `module` when given. */
export async function openAnalyzer(module: string | null) {
  if (module) useAnalyzer.setState({ module });
  await editorService().openInput({ kind: ANALYZER_KIND, key: ANALYZER_KIND, data: {} }, { focus: true });
}
