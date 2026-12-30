/** Project view: the "project" tool window, its file operations and actions. */
import type { ProjectInfo } from "@/bindings";
import cocosConfig from "../../../crates/ide-workspace/src/cocos.json";
import { onEditorEvent, openEditorPaths } from "@/editor/api";
import { useContextKeys } from "@/platform/context";
import { creatorProject } from "@/platform/assetMetadata";
import { commands, isTauri, onIdeEvent } from "@/platform/ipc";
import { tx } from "@/platform/i18n";
import { useBuildModel } from "@/platform/buildModel";
import {
  effectiveContentRoots,
  effectiveRoots,
  validateProjectStructure,
  type RootFolder,
} from "@/platform/languageSettings";
import { registerNativeFolderMenu } from "./nativeFolders";
import { projectSession } from "@/platform/projectSession";
import { useProject } from "@/platform/project";
import { initProjectRoots, useProjectRoots } from "@/platform/projectRoots";
import { onFilesMoved } from "@/platform/fileOps";
import { lazyWhen, folderIconName } from "@/ui";
import {
  localChangedPaths,
  notifyProjectViewExpanded,
  provideProjectItemMenu,
  provideProjectViewExpanded,
  provideProjectViewSelection,
  registerOverlay,
  registerProjectViewRoot,
  registerToolWindow,
  notifications,
  registerUndoHandler,
  setProjectViewLead,
  useLocalChanges,
  useProjectViewLead,
  useProjectViewRoots,
} from "@/workbench/contributions";
import { registerPluginPaneActions, registerProjectActions } from "./actions";
import { clearLibraryProbeCache } from "./addLibrary";
import { projectItemMenuItems } from "./itemMenu";
import { AddLibraryDialogHost } from "./AddLibraryDialog";
import { mavenExternalRoots } from "./mavenRoots";
import { moveMarkedFolders } from "./markDirectory";
import { gradleModuleGroups } from "./moduleGroups";
import { NewPopupHost } from "./NewPopup";
import { RefactoringPreviewHost } from "./RefactoringPreview";
import { ProjectHeaderActions, useProjectHeaderMenu, useProjectTitleMenu } from "./HeaderActions";
import { FileNestingDialogHost } from "./FileNestingDialog";
import { watchUnityTreeDecorations } from "./unityDecorations";
import { watchCocosTreeDecorations } from "./cocosDecorations";
import { loadHomeDir } from "./home";
import { joinPath, parentOf } from "./paths";
import { selectedNodes, undoLastFileOperation } from "./operations";
import { ProjectView } from "./ProjectView";
import { SCOPE_FILES_LIMIT, scopeFiles } from "./scopeFiles";
import { initProjectTypes } from "./projectTypes";
import {
  applyFsChange,
  dropOutlines,
  expandSolutionRoots,
  expandedFolderPaths,
  initProjectTree,
  leadSelection,
  reloadAll,
  reloadArchiveDirs,
  reloadLoadedDirs,
  reloadUnavailableRoots,
  selectionIsPassive,
  setChangedFiles,
  setOpenFiles,
  setScopeFiles,
  setViewMode,
  showSolutionOnFirstOpen,
  solutionAvailable,
  solutionViewAvailable,
  startProjectViewPanes,
  useProjectTree,
} from "./store";
import { useRequest } from "./fileRefactorState";

const FileRefactorDialogHost = lazyWhen(
  () => useRequest((s) => s.request !== null),
  () => import("./FileRefactorDialogs").then((m) => m.FileRefactorDialogHost),
);

export function activate(): () => void {
  loadHomeDir();
  let engineTimer: ReturnType<typeof setTimeout> | undefined;
  let engineGeneration = 0;
  const sync = () => {
    const p = useProject.getState().project;
    const s = useProjectTree.getState();
    if ((p?.root ?? null) !== s.root || p?.workspace?.projects !== (s.members ?? undefined))
      initProjectTree(
        p?.root ?? null,
        p?.name ?? "",
        p?.workspace?.projects ?? null,
        p?.unity ?? null,
        p?.unreal ?? null,
        p?.cocos ?? null,
      );
    else if (p) {
      const cocos = creatorProject(p);
      useProjectTree.setState({ name: p.name, unity: p.unity ?? null, unreal: p.unreal ?? null, cocos });
      const engine = p.unreal ? "unreal" : p.unity ? "unity" : cocos ? "cocos" : null;
      if (s.mode === "unity" || s.mode === "unreal" || s.mode === "cocos") {
        if (s.mode !== engine) setViewMode(engine ?? "project");
      } else if (engine && !s[engine] && (s.mode === "project" || s.mode === "solution")) setViewMode(engine);
    }
  };
  sync();
  const unsubProject = useProject.subscribe((s, prev) => {
    if (s.project?.root !== prev.project?.root) {
      engineGeneration++;
      clearTimeout(engineTimer);
      clearLibraryProbeCache();
    }
    if (s.project !== prev.project) sync();
  });
  // Editors regenerate project files while the IDE stays open. Refresh only metadata,
  // retaining the current settings and ignoring replies from a previous project.
  const refreshEngine = (project: ProjectInfo) => {
    if (!isTauri()) return;
    const session = projectSession();
    const generation = ++engineGeneration;
    clearTimeout(engineTimer);
    engineTimer = setTimeout(async () => {
      try {
        const fresh = await commands.projectCurrent();
        const current = useProject.getState().project;
        if (
          session !== projectSession() ||
          generation !== engineGeneration ||
          current?.root !== project.root ||
          fresh?.root !== project.root
        )
          return;
        useProject.setState({ project: { ...current, unity: fresh.unity, unreal: fresh.unreal, cocos: fresh.cocos } });
      } catch {
        // A project may have closed while the metadata request was in flight.
      }
    }, 150);
  };
  const engineMarkers = new Set([
    cocosConfig.assetRoot,
    cocosConfig.packageFile,
    cocosConfig.unitySettingsDir,
    cocosConfig.unityManifest,
    ...cocosConfig.unityMarkers,
  ]);
  const unsubEngine = onIdeEvent("fsChanged", (e) => {
    const project = useProject.getState().project;
    if (!project) return;
    const relevant = [...e.created, ...e.modified, ...e.removed].some((p) => {
      if (!p.startsWith(project.root + "/")) return false;
      const rel = p.slice(project.root.length + 1);
      return (
        engineMarkers.has(rel) ||
        (rel === cocosConfig.generatedTypes && !!creatorProject(project)) ||
        /^(Assets|Packages)$/.test(rel) ||
        /^Packages\/[^/]+(\/package\.json)?$/.test(rel) ||
        /^[^/]+\.(csproj|sln|slnx|uproject)$/i.test(rel)
      );
    });
    if (relevant) refreshEngine(project);
  });
  // Git-ignored file creation and removal report only their parent. Generated types
  // update an identified Creator project's status without identifying other projects.
  const unsubEngineIgnored = onIdeEvent("excludedDirsChanged", (e) => {
    const project = useProject.getState().project;
    if (project?.unity && !project.unity.projects.length && e.dirs.includes(project.root)) refreshEngine(project);
    if (
      project &&
      creatorProject(project) &&
      e.dirs.includes(parentOf(joinPath(project.root, cocosConfig.generatedTypes)))
    )
      refreshEngine(project);
  });
  // Excluded folders / exclude globs change which entries are `ignored`.
  const unsubExcludes = useProject.subscribe((s, prev) => {
    if (s.settings?.projectStructure?.facets !== prev.settings?.projectStructure?.facets)
      useProjectTree.setState((tree) => ({ listings: new Map(tree.listings) }));
    const ex = (x: typeof s.settings) =>
      JSON.stringify([
        x?.files?.exclude,
        x?.projectStructure?.excluded,
        x?.projectStructure?.unmarked,
        x?.projectStructure?.excludeFiles,
      ]);
    if (s.settings !== prev.settings && prev.settings && ex(s.settings) !== ex(prev.settings)) void reloadAll();
  });
  // …and so do excluded roots detected from build files (`target`, `node_modules`, …) and
  // the excluded folders of attached projects.
  const disposeRoots = initProjectRoots();
  const excludedOf = (roots: readonly RootFolder[]) => roots.filter((r) => r.kind === "excluded").map((r) => r.path);
  const detectedExcluded = (s: ReturnType<typeof useProjectRoots.getState>) =>
    JSON.stringify([
      s.root,
      excludedOf(s.detected),
      s.attached.map((p) => [p.root, excludedOf(effectiveRoots(p.detected, p.structure))]),
    ]);
  const unsubRoots = useProjectRoots.subscribe((s, prev) => {
    if (s.root && s.root === prev.root && detectedExcluded(s) !== detectedExcluded(prev)) void reloadAll();
  });
  // Workspace members show the name File › Rename Project… gave them, the open project included.
  const syncMemberNames = () => {
    const roots = useProjectRoots.getState();
    const custom = useProject.getState().settings?.general?.projectName?.trim();
    const names: Record<string, string> = {};
    for (const p of roots.attached) if (p.name) names[p.root] = p.name;
    if (roots.root && custom) names[roots.root] = custom;
    if (JSON.stringify(names) !== JSON.stringify(useProjectTree.getState().memberNames))
      useProjectTree.setState({ memberNames: names });
  };
  syncMemberNames();
  const unsubMemberNames = useProjectRoots.subscribe(syncMemberNames);
  const unsubOwnName = useProject.subscribe((s, prev) => {
    if (s.settings?.general?.projectName !== prev.settings?.general?.projectName) syncMemberNames();
  });

  // Project Structure content roots after the project folder, and IDEA's module groups of
  // a Gradle build with modules outside it (as of the last sync) before it.
  let contentRoots: Array<() => void> = [];
  let shownRoots = "";
  const syncContentRoots = () => {
    const { project, settings } = useProject.getState();
    const own = project && (!project.workspace || project.workspace.projects[0] === project.root);
    const paths = own ? effectiveContentRoots(validateProjectStructure(settings?.projectStructure)) : [];
    // The Build tool window's model (one load per build change), not a load of our own.
    const build = useBuildModel.getState();
    const gradleBuilds = build.root === project?.root ? (build.model?.gradle ?? []) : [];
    const groups =
      own && project
        ? gradleBuilds.flatMap((g) =>
            gradleModuleGroups(g.projects, g.projects.find((p) => p.path === ":")?.name ?? "", project.root, g.dir),
          )
        : [];
    const mavenRoots =
      own && project && build.root === project.root
        ? mavenExternalRoots(build.model?.maven?.projects ?? [], project.root, [
            ...paths,
            ...(project.workspace?.projects ?? []),
          ])
        : [];
    const key = JSON.stringify([paths, groups, mavenRoots]);
    if (key === shownRoots) return;
    shownRoots = key;
    contentRoots.forEach((d) => d());
    contentRoots = paths.map((path, i) =>
      registerProjectViewRoot({
        id: `contentRoot:${path}`,
        label: path.slice(path.lastIndexOf("/") + 1) || path,
        detail: path,
        icon: folderIconName("module"),
        path,
        order: -100 + i,
      }),
    );
    mavenRoots.forEach((root, i) =>
      contentRoots.push(
        registerProjectViewRoot({
          id: root.id,
          label: root.label,
          detail: root.detail,
          icon: folderIconName("module"),
          path: root.path,
          order: -50 + i,
        }),
      ),
    );
    groups.forEach((g, i) =>
      contentRoots.push(registerProjectViewRoot({ ...g, id: g.id!, order: -200 + i, beforeProject: true })),
    );
  };
  syncContentRoots();
  const unsubGradleRoots = useBuildModel.subscribe((s, prev) => {
    if (s.model !== prev.model || s.root !== prev.root) syncContentRoots();
  });
  const unsubContentRoots = useProject.subscribe((s, prev) => {
    if (s.settings !== prev.settings || s.project !== prev.project) syncContentRoots();
  });

  // Contributed roots (Scratches, Solution) are part of the derived model: re-render.
  const unsubExtraRoots = useProjectViewRoots.subscribe(() => {
    useProjectTree.setState((s) => ({ listings: new Map(s.listings) }));
    expandSolutionRoots();
    const state = useProjectTree.getState();
    // Scratches/Consoles can register before the .NET scan answers; only leave a remembered
    // Solution pane once `dotnet` is known and the pane is unavailable.
    if (state.mode === "solution" && state.dotnet !== null && !solutionViewAvailable()) setViewMode("project");
  });

  // The Solution pane: shown on the first open of a .NET project, left for "Project" when the
  // project has no solution or project file (any more).
  const unsubSolution = useProjectTree.subscribe((s, prev) => {
    if (s.dotnet === prev.dotnet || s.dotnet === null) return;
    if (solutionAvailable(s)) {
      if (prev.dotnet === null) showSolutionOnFirstOpen();
    } else if (s.mode === "solution" && !solutionViewAvailable(s.unity, undefined, s.dotnet, s.unreal))
      setViewMode("project");
  });

  // Open Files / All Changed Files panes: editor tabs and VCS changes, via the editor API and decorations.
  let openTimer: ReturnType<typeof setTimeout> | undefined;
  const syncOpenFiles = () => {
    clearTimeout(openTimer);
    // Tabs update after the document events.
    openTimer = setTimeout(() => setOpenFiles(openEditorPaths()), 0);
  };
  syncOpenFiles();
  const unsubEditor = onEditorEvent((e) => {
    if (e.type === "docOpened" || e.type === "docClosed" || e.type === "activeEditorChanged") syncOpenFiles();
    if (e.type === "docSaved") dropOutlines([e.path]);
  });
  // "All Changed Files": change-list files still on disk (IDEA leaves out unversioned, ignored and deleted ones).
  const syncChanged = () => setChangedFiles(localChangedPaths(useLocalChanges.getState().lists, null, true));
  syncChanged();
  const unsubDecorations = useLocalChanges.subscribe((s, prev) => {
    if (s.lists !== prev.lists) syncChanged();
  });

  // Scope panes: the files of the chosen user scope, again as files come and go.
  let scopeTimer: ReturnType<typeof setTimeout> | undefined;
  let scopeGeneration = 0;
  const syncScope = () => {
    clearTimeout(scopeTimer);
    scopeTimer = setTimeout(() => void loadScopeFiles(++scopeGeneration), 150);
  };
  const loadScopeFiles = async (gen: number) => {
    const { mode, scope } = useProjectTree.getState();
    if (mode !== "scope" || !scope || !isTauri()) return;
    try {
      const found = await scopeFiles(scope, () => gen !== scopeGeneration);
      if (!found || gen !== scopeGeneration) return;
      setScopeFiles(found.paths);
      if (found.truncated)
        notifications().notify({
          level: "info",
          group: "project",
          key: "project.scopeTruncated",
          title: tx`The scope ${scope} has more than ${SCOPE_FILES_LIMIT} files; the Project view shows the first ones`,
        });
    } catch (e) {
      if (gen !== scopeGeneration) return;
      setScopeFiles([]);
      notifications().notify({
        level: "warning",
        group: "project",
        key: "project.scopeError",
        title: tx`Cannot show the scope ${scope}`,
        body: e instanceof Error ? e.message : String(e),
      });
    }
  };
  syncScope();
  const unsubScopeMode = useProjectTree.subscribe((s, prev) => {
    if (s.mode !== prev.mode || s.scope !== prev.scope) syncScope();
  });
  const unsubScopeSettings = useProject.subscribe((s, prev) => {
    const scopes = (x: typeof s) => (x.settings as { scopes?: unknown } | null)?.scopes;
    if (scopes(s) !== scopes(prev) || s.settings?.projectStructure !== prev.settings?.projectStructure) syncScope();
  });
  // Package patterns, `$Production` and `$Tests` follow the roots.
  const unsubScopeRoots = useProjectRoots.subscribe((s, prev) => {
    if (s.detected !== prev.detected) syncScope();
  });
  const unsubScopeFs = onIdeEvent("fsChanged", (e) => {
    if (e.created.length || e.removed.length) syncScope();
  });

  // IDEA's navigation bar shows the tree's current node while the tree is the
  // user's context; the editor hands it back on focus or on a tab switch.
  const publishLead = () => setProjectViewLead(leadSelection());
  publishLead();
  const unsubLead = useProjectTree.subscribe((s, prev) => {
    if (s.selected !== prev.selected || s.lead !== prev.lead || s.selectedSegments !== prev.selectedSegments) {
      if (!selectionIsPassive || useProjectViewLead.getState().lead !== null) publishLead();
    }
  });
  const unsubFocus = useContextKeys.subscribe((ctx, prev) => {
    if (ctx.projectViewFocus && !prev.projectViewFocus) publishLead();
  });

  const onWindowFocus = () => {
    if (useProjectTree.getState().unavailableRoots.size > 0) void reloadUnavailableRoots();
  };
  if (typeof window !== "undefined") window.addEventListener("focus", onWindowFocus);

  provideProjectItemMenu(projectItemMenuItems);

  const disposers = [
    () => provideProjectItemMenu(undefined),
    registerNativeFolderMenu(),
    () => {
      if (typeof window !== "undefined") window.removeEventListener("focus", onWindowFocus);
    },
    () => {
      clearTimeout(engineTimer);
      engineGeneration++;
      unsubEngine();
      unsubEngineIgnored();
    },
    () => clearTimeout(openTimer),
    unsubEditor,
    unsubDecorations,
    () => clearTimeout(scopeTimer),
    unsubScopeMode,
    unsubScopeSettings,
    unsubScopeRoots,
    unsubScopeFs,
    () => {
      unsubLead();
      unsubFocus();
      setProjectViewLead(null);
    },
    unsubProject,
    unsubExtraRoots,
    unsubSolution,
    unsubExcludes,
    unsubContentRoots,
    unsubGradleRoots,
    () => contentRoots.forEach((d) => d()),
    disposeRoots,
    unsubRoots,
    unsubMemberNames,
    unsubOwnName,
    registerToolWindow({
      id: "project",
      title: "Project",
      icon: "toolwindow-project",
      anchor: "left",
      order: 0,
      component: ProjectView,
      headerActions: ProjectHeaderActions,
      headerMenu: useProjectHeaderMenu,
      titleMenu: useProjectTitleMenu,
    }),
    registerOverlay({ id: "project.fileRefactor", component: FileRefactorDialogHost }),
    registerOverlay({ id: "project.addLibrary", component: AddLibraryDialogHost }),
    registerOverlay({ id: "project.fileNesting", component: FileNestingDialogHost }),
    registerOverlay({ id: "project.refactoringPreview", component: RefactoringPreviewHost }),
    registerOverlay({ id: "project.newPopup", component: NewPopupHost }),
    registerProjectActions(),
    registerPluginPaneActions(),
    startProjectViewPanes(),
    // Edit › Undo while the Project view has focus.
    registerUndoHandler(
      (command, focused) =>
        command === "undo" &&
        focused.getAttribute("role") === "tree" &&
        !!focused.closest("[data-project-view]") &&
        undoLastFileOperation(),
    ),
    provideProjectViewSelection(
      () =>
        selectedNodes()
          .filter((n) => !n.group)
          .map((n) => n.path),
      () =>
        selectedNodes()
          .filter((n) => !n.group && n.dir)
          .map((n) => n.path),
    ),
    provideProjectViewExpanded(() => expandedFolderPaths(useProjectTree.getState())),
    useProjectTree.subscribe((s, prev) => {
      if (s.expanded === prev.expanded) return;
      const opened = expandedFolderPaths(s, prev.expanded);
      if (opened.length) notifyProjectViewExpanded(opened);
    }),
    initProjectTypes(),
    watchUnityTreeDecorations(),
    watchCocosTreeDecorations(),
    onIdeEvent("fsChanged", (e) => {
      clearLibraryProbeCache([...e.created, ...e.removed]);
      void applyFsChange(e);
    }),
    onIdeEvent("excludedDirsChanged", (e) => void reloadLoadedDirs(e.dirs)),
    onIdeEvent("projectRootsChanged", () => void reloadArchiveDirs()),
    onFilesMoved(moveMarkedFolders),
  ];
  return () => {
    disposers.reverse().forEach((d) => d());
    initProjectTree(null);
  };
}
