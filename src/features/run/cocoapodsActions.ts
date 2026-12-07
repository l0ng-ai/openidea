/**
 * CocoaPods (#6665 B5): Pod Install / Pod Update run `pod install|update` in the Run tool window
 * for the right-clicked or active `Podfile`, else the project root's; in Find Action, Build › Xcode
 * and the Project view's context menu. The IDE doesn't install CocoaPods: without `pod` on PATH it
 * says so. Afterwards the run configurations are detected again (they build through the workspace
 * `pod install` writes, host: `ide_run::xcode::root_workspace`) and the build server config is
 * pointed at that workspace. Opening a project whose `Pods/Manifest.lock` differs from
 * `Podfile.lock` offers Pod Install.
 */
import { executeAction, getAction, registerActions } from "@/platform/actions";
import { tx } from "@/platform/i18n";
import { call, commands, isTauri, type RunConfig } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import {
  maybeEditorService,
  notifications,
  registerMenuGroup,
  registerMenuSlotItem,
  type ContextMenuId,
  type MenuGroupContext,
} from "@/workbench/contributions";
import { loadConfigs, startRun, useRun } from "./store";

export type PodOperation = "install" | "update";
const ACTIONS = {
  install: { id: "cocoapods.install", title: "Pod Install" },
  update: { id: "cocoapods.update", title: "Pod Update" },
} as const;

const PODFILE = "/Podfile";
const dirOf = (path: string) => path.slice(0, path.lastIndexOf("/"));

/** `pod install|update` in the folder of a `Podfile`. */
export function podCommand(operation: PodOperation, podfile: string, pod = "pod"): RunConfig | null {
  if (!podfile.endsWith(PODFILE) || podfile.includes("\0")) return null;
  return {
    id: `cocoapods:${operation}:${podfile}`,
    name: `pod ${operation}`,
    kind: "cocoapods",
    command: pod,
    args: [operation],
    cwd: dirOf(podfile),
    env: {},
    detected: true,
    isTest: false,
    debugAdapter: null,
  };
}

/** The given or active `Podfile`, else the project root's one if `exists` finds it. */
export async function podfileFor(
  path: string,
  root: string | undefined,
  exists: (path: string) => Promise<boolean>,
): Promise<string | null> {
  if (path.endsWith(PODFILE)) return path;
  const fallback = root ? `${root}${PODFILE}` : "";
  return fallback && (await exists(fallback)) ? fallback : null;
}

/** `pod install` would change the installed pods: `Pods/Manifest.lock` is missing or differs. */
export function podsOutOfDate(podfileLock: string | null, manifestLock: string | null): boolean {
  return podfileLock !== null && podfileLock !== manifestLock;
}

/**
 * The workspace `pod install` wrote in a folder with these entries: the one named after an
 * `.xcodeproj`, else the first by name. Same rule as `ide_run::xcode::root_workspace`.
 */
export function podsWorkspace(names: readonly string[]): string | null {
  const workspaces = names.filter((n) => n.endsWith(".xcworkspace")).sort();
  const projects = new Set(names.filter((n) => n.endsWith(".xcodeproj")).map((n) => n.slice(0, -".xcodeproj".length)));
  return workspaces.find((w) => projects.has(w.slice(0, -".xcworkspace".length))) ?? workspaces[0] ?? null;
}

/**
 * What the build server config needs after `pod install` wrote `workspace` (an absolute path),
 * given the root's `buildServer.json` (null: none). Only xcode-build-server's config names the
 * workspace or project it was generated for (`workspace`), so only one naming another path is
 * generated again; other configs (sourcekit-xcode-bsp's, hand-written ones) are left alone.
 * Without any BSP config the usual hint is offered.
 */
export function bspAfterInstall(
  workspace: string | null,
  buildServer: string | null,
  hasBspDir: boolean,
): "regenerate" | "offer" | null {
  if (!workspace) return null;
  if (buildServer === null) return hasBspDir ? null : "offer";
  let named: unknown;
  try {
    named = (JSON.parse(buildServer) as { workspace?: unknown } | null)?.workspace;
  } catch {
    return null;
  }
  return typeof named === "string" && named !== workspace ? "regenerate" : null;
}

const readText = (path: string) => call(commands.fsReadText(path)).catch(() => null);

const fileExists = (path: string) =>
  call(commands.fsReadDir(dirOf(path)))
    .then((entries) => entries.some((e) => e.name === path.slice(path.lastIndexOf("/") + 1)))
    .catch(() => false);

async function refreshBsp(dir: string) {
  const project = useProject.getState().project;
  if (!project || project.root !== dir) return;
  const names = (await call(commands.fsReadDir(dir)).catch(() => [])).map((e) => e.name);
  const workspace = podsWorkspace(names);
  const buildServer = names.includes("buildServer.json") ? await readText(`${dir}/buildServer.json`) : null;
  const next = bspAfterInstall(workspace && `${dir}/${workspace}`, buildServer, names.includes(".bsp"));
  if (next === "offer") {
    if (getAction("xcode.bsp.check")) void executeAction("xcode.bsp.check");
    return;
  }
  if (next !== "regenerate" || !workspace) return;
  try {
    await call(commands.xcodeBspGenerate("xcode-build-server", workspace));
  } catch (e) {
    notifications().notify({
      group: "tools",
      level: "error",
      title: tx`Could not update buildServer.json for ${workspace}`,
      body: e instanceof Error ? e.message : String(e),
    });
  }
}

async function runPod(operation: PodOperation, path: string) {
  const root = useProject.getState().project?.root;
  const podfile = await podfileFor(path, root, fileExists);
  if (!podfile) {
    notifications().notify({
      group: "run",
      level: "warning",
      title: "No Podfile found",
      body: "Open a Podfile, or a project with one in its root folder.",
    });
    return;
  }
  const dir = dirOf(podfile);
  let located;
  try {
    located = await call(commands.sdkLocateTools(["pod"], dir));
  } catch (e) {
    notifications().notify({
      group: "run",
      level: "warning",
      title: "Could not look up pod",
      body: e instanceof Error ? e.message : String(e),
    });
    return;
  }
  const pod = located.tools.find((t) => t.name === "pod");
  if (!pod?.path) {
    notifications().notify({
      group: "run",
      level: "warning",
      title: "CocoaPods is not installed",
      body: "`pod` was not found on PATH. Install CocoaPods (https://cocoapods.org), then try again.",
    });
    return;
  }
  const config = podCommand(operation, podfile, pod.path);
  if (!config) return;
  await startRun(config, undefined, undefined, {
    onExit: (code, stopped) => {
      // A stopped or failed run (including a `null` code) changed nothing worth detecting again.
      if (stopped || code !== 0) return;
      void loadConfigs();
      void refreshBsp(dir);
    },
  });
}

/** In the project view, Pod Install is the shared install item (`run.installDependencies`). */
export function podMenu(ctx: MenuGroupContext, menu?: ContextMenuId) {
  const path = ctx.paths.length === 1 ? ctx.paths[0]! : "";
  if (!path.endsWith(PODFILE)) return [];
  return Object.values(ACTIONS)
    .filter((a) => menu !== "projectView" || a !== ACTIONS.install)
    .map((a) => ({ kind: "action" as const, action: a.id, arg: path }));
}

/** The native Build menu's Xcode submenu (`ide_host::menu::DYNAMIC_XCODE_BUILD`). */
const XCODE_BUILD_SLOT = "xcodeBuild";

/** Lists the actions in Build › Xcode while the project has an `xcode` configuration. */
function syncBuildMenu(): () => void {
  let inMenu: (() => void)[] = [];
  const sync = () => {
    const xcode = useRun.getState().configs.some((c) => c.kind === "xcode");
    if (xcode === inMenu.length > 0) return;
    inMenu.forEach((d) => d());
    inMenu = xcode
      ? Object.values(ACTIONS).map((a) =>
          registerMenuSlotItem(XCODE_BUILD_SLOT, {
            action: a.id,
            label: a.title,
          }),
        )
      : [];
  };
  sync();
  const off = useRun.subscribe((s, old) => {
    if (s.configs !== old.configs) sync();
  });
  return () => {
    off();
    inMenu.forEach((d) => d());
  };
}

/** Offers Pod Install once per opened project whose installed pods differ from `Podfile.lock`. */
async function checkPods() {
  const project = useProject.getState().project;
  if (!project?.trusted || !isTauri()) return;
  const root = project.root;
  const [lock, manifest] = await Promise.all([
    readText(`${root}/Podfile.lock`),
    readText(`${root}/Pods/Manifest.lock`),
  ]);
  if (!podsOutOfDate(lock, manifest) || useProject.getState().project?.root !== root) return;
  notifications().notify({
    group: "run",
    level: "info",
    key: `cocoapods:${root}`,
    title: "Pods are not up to date",
    body:
      manifest === null
        ? "Pods/ is missing. Run pod install?"
        : "Pods/Manifest.lock differs from Podfile.lock. Run pod install?",
    actions: [{ label: "Pod Install", run: () => void runPod("install", `${root}${PODFILE}`) }],
  });
}

export function registerCocoaPodsActions(): () => void {
  void checkPods().catch(() => {});
  const disposers = [
    syncBuildMenu(),
    registerActions(
      Object.entries(ACTIONS).map(([operation, spec]) => ({
        ...spec,
        category: "Build",
        keywords: ["cocoapods", `pod ${operation}`, "xcode"],
        when: "projectOpen",
        run: ({ arg }: { arg?: unknown }) =>
          runPod(operation as PodOperation, typeof arg === "string" ? arg : (maybeEditorService()?.activePath() ?? "")),
      })),
    ),
    registerMenuGroup({
      id: "cocoapods",
      menus: ["projectView", "editorTab", "editor"],
      items: (menu, ctx) => podMenu(ctx, menu),
    }),
    useProject.subscribe((s, prev) => {
      if (s.project?.root !== prev.project?.root || s.project?.trusted !== prev.project?.trusted)
        void checkPods().catch(() => {});
    }),
  ];
  return () => disposers.reverse().forEach((d) => d());
}
