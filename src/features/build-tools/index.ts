/**
 * Maven, Gradle and sbt tool windows (right stripe), registered only while the open
 * project has that build system, like IDEA. The model is re-read when build
 * files change; running goals / tasks goes through the run feature's actions.
 */
import { onEditorEvent, registerEditorContribution } from "@/editor/api";
import { executeAction, registerActions } from "@/platform/actions";
import { setContext } from "@/platform/context";
import { isGradleBuildInput } from "@/platform/buildFiles";
import { registerBuildToolLaunch } from "@/platform/buildModel";
import { onIdeEvent, type BuildModel, type BuildTool } from "@/platform/ipc";
import { validateLanguages } from "@/platform/languageSettings";
import { insideAnyOf, isAbsolutePath } from "@/platform/paths";
import { useProject } from "@/platform/project";
import { projectSession } from "@/platform/projectSession";
import { isRemoteWindow, useRemote } from "@/platform/remote";
import { effectivePomUri } from "@/platform/virtualDocs";
import {
  registerEditorKind,
  registerMenuGroup,
  registerOverlay,
  registerRunAnythingProvider,
  notifications,
  registerToolWindow,
  toolWindowService,
  editorService,
} from "@/workbench/contributions";
import { lazyComponent } from "@/ui";
import { sbtExpandableKeys, useSbtTree } from "./sbtTree";
import { EditStartersHost, springPom } from "./EditStarters";
import { ExecutePopupHost } from "./ExecutePopup";
import { downloadArtifactArg, downloadMavenArtifact } from "./downloadArtifact";
import { generateMavenWrapper } from "./generateWrapper";
import { pomCompletionExtension } from "./pomCompletion";
import { pomDuplicateDependenciesExtension } from "./pomDuplicateDependencies";
import { pomModelInspectionsExtension } from "./pomModelInspections";
import { registerPomUsages } from "./pomUsages";
import { pomUndefinedPropertiesExtension } from "./pomUndefinedProperties";
import { pomNavigationExtension } from "./pomNavigation";
import { beforeLaunchBuildConfig, buildToolsRunAnything } from "./runAnything";
import { unresolvedCatalogReferences } from "./unresolvedCatalogReferences";
import { versionCatalogExtension } from "./versionCatalog";
import { registerBuildReloadBanner } from "./reloadBanner";
import { registerUnlinkedBuilds } from "./unlinkedBuild";
import { registerUnlinkedPom } from "./unlinkedPom";
import { openMavenSettingsXml } from "./settingsXml";
import {
  expandableKeys,
  gradleChildren,
  gradleRoots,
  mavenChildren,
  mavenGoalConfig,
  mavenRoots,
  mavenPomAtPath,
  gradleProjectKey,
} from "./model";
import {
  ANALYZER_KIND,
  addProjects,
  createRunConfig,
  importModuleFromExistingSources,
  linkedByUser,
  linkGradleProjects,
  linkSbtProjects,
  unlinkGradleProjects,
  unlinkSbtProjects,
  requestSync,
  unlinkProjects,
  cancelSync,
  loadModel,
  recheckMissingPoms,
  recheckModel,
  syncSbt,
  changedOutsideIde,
  noteExternalBuildChange,
  noteIdeSave,
  notePendingBuildSave,
  openAnalyzer,
  resetBuild,
  runConfig,
  setExpanded,
  setCurrentProject,
  generateSources,
  syncTool,
  toggleBasicPhasesOnly,
  toggleGradleOffline,
  toggleGradleSkipTests,
  toggleMavenOffline,
  toggleSkipTests,
  useBuild,
} from "./store";

const SbtView = lazyComponent(() => import("./SbtView").then((m) => m.SbtView));
const GradleView = lazyComponent(() => import("./BuildToolView").then((m) => m.GradleView));
const MavenView = lazyComponent(() => import("./BuildToolView").then((m) => m.MavenView));

export const MAVEN_WHEN = "projectOpen && build.maven";
export const GRADLE_WHEN = "projectOpen && build.gradle";
const SBT_WHEN = "projectOpen && build.sbt";

/** The .mvn option files tracked by the Maven sync cache. */
const isMavenOptionFile = (path: string) =>
  /(?:^|[\\/])\.mvn[\\/](?:maven\.config|jvm\.config|extensions\.xml)$/.test(path);

/**
 * A `pom.xml`, an alternate `pom-*.xml`, or a POM of the model under another name: a `<module>` can
 * name any `.xml` file.
 */
const isMavenBuildPom = (path: string) => {
  if (!/\.xml$/i.test(path)) return false;
  if (/(?:^|[\\/])pom(?:-[^\\/]+)?\.xml$/.test(path)) return true;
  const { model, root } = useBuild.getState();
  return mavenPomAtPath(model?.maven?.projects ?? [], root, path) !== null;
};

/** Build files whose creation / change / removal re-reads the model. */
const isBuildFile = (path: string) =>
  isMavenOptionFile(path) ||
  isGradleBuildInput(path) ||
  isMavenBuildPom(path) ||
  /(?:^|[\\/])(?:mvnw(?:\.cmd)?|gradlew(?:\.bat)?|project[\\/]build\.properties)$/.test(path) ||
  isSbtDefinition(path);

/** sbt build definition files; not the plugin file Metals writes there. */
const isSbtDefinition = (path: string) =>
  /(?:^|[\\/])(?:[^\\/]+\.sbt|project[\\/][^\\/]+\.scala)$/.test(path) && !/(?:^|[\\/])metals\.sbt$/.test(path);

function expandAll(tool: BuildTool) {
  const { model, configs } = useBuild.getState();
  if (tool === "maven" && model?.maven) {
    const m = model.maven;
    setExpanded(
      tool,
      expandableKeys(mavenRoots(m), (n) => mavenChildren(n, m, configs)),
    );
  } else if (tool === "gradle" && model?.gradle?.length) {
    const g = model.gradle;
    setExpanded(
      tool,
      expandableKeys(gradleRoots(g), (n) => gradleChildren(n, g, configs)),
    );
  }
}

function openExecute(tool: BuildTool) {
  useBuild.setState({ executeOpen: tool });
}

/** Project-relative `pom` of a Maven project from an action argument: `{ pom }`, or `{ path }` of a pom.xml. */
function analyzerPom(arg: unknown): string | null {
  const { model, root, current } = useBuild.getState();
  const projects = model?.maven?.projects ?? [];
  const a = (arg ?? {}) as { pom?: unknown; path?: unknown };
  if (typeof a.pom === "string") return a.pom;
  if (typeof a.path === "string" && root) {
    const pom = mavenPomAtPath(projects, root, a.path);
    if (pom) return pom;
  }
  return current.maven ?? null;
}

/** The analyzer module of a Gradle project from an action argument: `{ gradlePath }`, or `{ path }` of its build script. */
function analyzerGradle(arg: unknown): string | null {
  const { model, root } = useBuild.getState();
  const a = (arg ?? {}) as { buildDir?: unknown; gradlePath?: unknown; path?: unknown };
  for (const build of model?.gradle ?? []) {
    const project = build.projects.find((p) => {
      if (typeof a.gradlePath === "string")
        return p.path === a.gradlePath && (a.buildDir === undefined || a.buildDir === build.dir);
      const file = p.buildFile;
      return (
        typeof a.path === "string" &&
        root &&
        file &&
        (/^(?:[A-Za-z]:[\\/]|\/)/.test(file) ? file : `${root}/${file}`) === a.path
      );
    });
    if (project) return gradleProjectKey(build, project);
  }
  return null;
}

const syncedMaven = new Set<string>();
const syncedGradle = new Set<string>();

function listed(paths: string[]): string {
  return paths.length > 3 ? `${paths.slice(0, 3).join(", ")}, …` : paths.join(", ");
}

/** Registers / unregisters the tool windows to match the model; first sync of a never-synced build. */
type Registered = Partial<Record<BuildTool | "sbt", () => void>>;

function apply(model: BuildModel | null, registered: Registered) {
  const has: Record<BuildTool, boolean> = { maven: !!model?.maven, gradle: !!model?.gradle?.length };
  setContext("build.maven", has.maven);
  setContext("build.gradle", has.gradle);
  for (const tool of ["maven", "gradle"] as const) {
    const visible = has[tool] || (tool === "gradle" && model !== null && !!registered.gradle);
    if (visible && !registered[tool]) {
      registered[tool] =
        tool === "maven"
          ? registerToolWindow({
              id: "maven",
              title: "Maven",
              icon: "toolwindow-maven",
              anchor: "right",
              order: 10,
              component: MavenView,
              plainTitle: true,
              headerMenu: [{ kind: "action", action: "maven.toggleBasicPhasesOnly" }],
            })
          : registerToolWindow({
              id: "gradle",
              title: "Gradle",
              icon: "toolwindow-gradle",
              anchor: "right",
              order: 11,
              component: GradleView,
            });
    } else if (!visible && registered[tool]) {
      registered[tool]!();
      delete registered[tool];
    }
  }
  const sbt = !!model?.sbt?.length;
  setContext("build.sbt", sbt);
  if (sbt && !registered.sbt)
    registered.sbt = registerToolWindow({
      id: "sbt",
      title: "sbt",
      icon: "toolwindow-sbt",
      anchor: "right",
      order: 12,
      component: SbtView,
    });
  else if (!sbt && registered.sbt) {
    registered.sbt();
    delete registered.sbt;
  }
  // Import each independent build once; linking another build must not be hidden by the first sync.
  // Like IDEA, only a build at the project root or one the user linked loads on its own; builds found
  // in subfolders (samples, fixtures) are offered instead, so opening a folder never starts a build
  // tool nobody asked for.
  const root = useBuild.getState().root;
  const { settings, project } = useProject.getState();
  const { maven, gradle } = validateLanguages(settings?.languages).java;
  // In a workspace each member folder is a project root; its builds carry absolute paths.
  const members = new Set(project?.workspace?.projects ?? []);
  const offered = { maven: [] as Array<string | null>, gradle: [] as string[] };
  for (const member of new Set(model?.maven?.projects.map((p) => p.projectRoot ?? null))) {
    const key = JSON.stringify([root, member]);
    if (model?.maven?.syncedAt == null && !syncedMaven.has(key)) {
      syncedMaven.add(key);
      const atRoot = model?.maven?.projects.some(
        (p) => (p.projectRoot ?? null) === member && (p.dir === "" || p.dir === member),
      );
      if (atRoot || maven.linkedProjects.length > 0 || linkedByUser.has("maven")) requestSync("maven", member, true);
      else offered.maven.push(member);
    }
  }
  for (const build of model?.gradle ?? []) {
    const key = JSON.stringify([root, build.dir]);
    if (build.syncedAt == null && !syncedGradle.has(key)) {
      syncedGradle.add(key);
      const linked =
        build.linkedInIdea || gradle.linkedProjects?.includes(build.dir) || linkedByUser.has(`gradle:${build.dir}`);
      if (build.dir === "" || members.has(build.dir) || linked) requestSync("gradle", build.dir, true);
      else offered.gradle.push(build.dir);
    }
  }
  if (offered.maven.length)
    notifications().notify({
      group: "tools",
      level: "info",
      title: "Maven build scripts found",
      body: listed(
        (model?.maven?.projects ?? [])
          .filter((p) => !p.aggregated && offered.maven.includes(p.projectRoot ?? null))
          .map((p) => p.pom),
      ),
      actions: [{ label: "Load Maven Project", run: () => offered.maven.forEach((m) => requestSync("maven", m)) }],
      key: "build-found-maven",
    });
  if (offered.gradle.length)
    notifications().notify({
      group: "tools",
      level: "info",
      title: "Gradle build scripts found",
      body: listed(offered.gradle),
      actions: [{ label: "Load Gradle Project", run: () => offered.gradle.forEach((d) => requestSync("gradle", d)) }],
      key: "build-found-gradle",
    });
}

export function activate(): () => void {
  const registered: Registered = {};
  const showGradle = () => {
    registered.gradle ??= registerToolWindow({
      id: "gradle",
      title: "Gradle",
      icon: "toolwindow-gradle",
      anchor: "right",
      order: 11,
      component: GradleView,
    });
    toolWindowService().show("gradle", true);
  };
  const showSbt = () => {
    registered.sbt ??= registerToolWindow({
      id: "sbt",
      title: "sbt",
      icon: "toolwindow-sbt",
      anchor: "right",
      order: 12,
      component: SbtView,
    });
    toolWindowService().show("sbt", true);
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let fullReload = false;
  const schedule = (full: boolean) => {
    if (full) fullReload = true;
    clearTimeout(timer);
    timer = setTimeout(() => {
      const reload = fullReload;
      fullReload = false;
      void (reload ? loadModel() : recheckModel());
    }, 300);
  };
  const scheduleLoad = () => schedule(true);
  const scheduleRecheck = () => schedule(false);
  let missingPomsTimer: ReturnType<typeof setTimeout> | undefined;
  const scheduleMissingPoms = () => {
    clearTimeout(missingPomsTimer);
    missingPomsTimer = setTimeout(() => {
      // The result of a running sync can be older than this change.
      if (useBuild.getState().syncing.maven) scheduleMissingPoms();
      else void recheckMissingPoms();
    }, 300);
  };
  const disposers: Array<() => void> = [
    registerPomUsages(),
    registerOverlay({ id: "spring.editStarters", component: EditStartersHost }),
    useRemote.subscribe((s, prev) => {
      if (s.session !== prev.session && useBuild.getState().starters) useBuild.setState({ starters: null });
    }),
    registerOverlay({ id: "build-tools.execute", component: ExecutePopupHost }),
    registerEditorContribution({ id: "build-tools.versionCatalog", extensions: versionCatalogExtension }),
    registerEditorContribution({
      id: "build-tools.unresolvedCatalogReferences",
      extensions: unresolvedCatalogReferences,
    }),
    registerEditorContribution({ id: "build-tools.pomNavigation", extensions: pomNavigationExtension }),
    registerEditorContribution({ id: "build-tools.pomCompletion", extensions: pomCompletionExtension }),
    registerEditorContribution({
      id: "build-tools.pomDuplicateDependencies",
      extensions: pomDuplicateDependenciesExtension,
    }),
    registerEditorContribution({
      id: "build-tools.pomUndefinedProperties",
      extensions: pomUndefinedPropertiesExtension,
    }),
    registerEditorContribution({
      id: "build-tools.pomModelInspections",
      extensions: pomModelInspectionsExtension,
    }),
    registerRunAnythingProvider(buildToolsRunAnything),
    registerBuildToolLaunch(beforeLaunchBuildConfig),
    registerUnlinkedPom(),
    registerUnlinkedBuilds(),
    registerBuildReloadBanner(),
    registerEditorKind({
      kind: ANALYZER_KIND,
      component: lazyComponent(() => import("./DependencyAnalyzer").then((m) => m.DependencyAnalyzer)),
      title: () => "Dependency Analyzer",
      icon: () => "build-dependencies",
      restorable: true,
    }),
    // A Gradle build script in the editor, its tab and the project view: that project's dependencies.
    registerMenuGroup({
      id: "gradle.analyzeDependencies",
      menus: ["editor", "editorTab", "projectView"],
      order: 30,
      items: (_menu, { paths, dirs }) => {
        const path = paths.length === 1 && !dirs?.[0] ? paths[0]! : null;
        if (!path || !/\/build\.gradle(\.kts)?$/.test(path) || !analyzerGradle({ path })) return [];
        return [
          { kind: "action", action: "gradle.analyzeDependencies", arg: { path }, label: "Analyze Dependencies…" },
        ];
      },
    }),
    // pom.xml in the editor, its tab and the project view: Analyze Dependencies of that module, and
    // the user settings.xml (IDEA's Maven submenu there).
    registerMenuGroup({
      id: "maven.analyzeDependencies",
      menus: ["editor", "editorTab", "projectView"],
      order: 30,
      items: (_menu, { paths, dirs }) => {
        const path = paths.length === 1 && !dirs?.[0] ? paths[0]! : null;
        if (!path || !path.endsWith("/pom.xml")) return [];
        const { model, root } = useBuild.getState();
        const pom = mavenPomAtPath(model?.maven?.projects ?? [], root, path);
        if (!pom) return [];
        return [
          { kind: "action", action: "maven.analyzeDependencies", arg: { pom }, label: "Analyze Dependencies…" },
          { kind: "action", action: "maven.showEffectivePom", arg: { pom }, label: "Show Effective POM" },
          ...(isRemoteWindow() ? [] : [{ kind: "action" as const, action: "maven.openSettingsXml" }]),
        ];
      },
    }),
    registerMenuGroup({
      id: "spring.editStarters",
      menus: ["editor", "editorTab", "projectView"],
      order: 31,
      items: (_menu, { paths, dirs }) => {
        if (paths.length !== 1 || dirs?.[0]) return [];
        const path = springPom({ path: paths[0] });
        return path ? [{ kind: "action", action: "spring.editStarters", arg: { path }, label: "Edit Starters…" }] : [];
      },
    }),
    useBuild.subscribe((s, prev) => {
      if (s.model !== prev.model || s.root !== prev.root) apply(s.root ? s.model : null, registered);
    }),
    useProject.subscribe((s, prev) => {
      if (s.project?.root === prev.project?.root && s.project?.trusted === prev.project?.trusted) return;
      clearTimeout(timer);
      timer = undefined;
      fullReload = false;
      syncedGradle.clear();
      syncedMaven.clear();
      resetBuild();
      useSbtTree.setState({ expanded: null });
      if (s.project) void loadModel();
    }),
    onEditorEvent((e) => {
      if (e.type !== "docSaved" || !isBuildFile(e.path)) return;
      noteIdeSave(e.path);
      notePendingBuildSave(e.path);
      // A build file's save may have no watcher event. Share its debounce when both arrive.
      scheduleRecheck();
    }),
    onIdeEvent("fsChanged", (e) => {
      const changed = [...e.created, ...e.modified, ...e.removed].filter(isBuildFile);
      if (!changed.length) {
        // A watcher may report only the removed folder, without the build scripts inside it.
        const { root, model } = useBuild.getState();
        if (root && e.removed.length) {
          const removed = insideAnyOf(e.removed);
          if (model?.gradle?.some(({ dir }) => removed(isAbsolutePath(dir) ? dir : dir ? `${root}/${dir}` : root)))
            scheduleRecheck();
        }
        return;
      }
      // Changes the IDE's own saves didn't make came from outside (a VCS update, another tool),
      // also for a build file open in a tab.
      if (changedOutsideIde(changed)) noteExternalBuildChange();
      scheduleRecheck();
    }),
    onIdeEvent("projectRootsChanged", scheduleRecheck),
    // The Java server may just have downloaded an artifact that is published without a POM.
    onIdeEvent("lspRefresh", (e) => {
      if (e.kind === "javaClasspath") scheduleMissingPoms();
    }),
    // Launch settings affect the model's commands and file exclusions affect Maven discovery.
    onIdeEvent("settingsChanged", (e) => {
      if (e.key === "languages.java.maven.autoDiscover") {
        notifications().expire?.("build-found-maven");
        linkedByUser.delete("maven");
        syncedMaven.clear();
      }
      if (
        e.key === "languages" ||
        e.key.startsWith("languages.java") ||
        e.key === "files" ||
        e.key === "files.exclude" ||
        e.key === "files.ignoredNames"
      )
        scheduleLoad();
    }),
    registerActions([
      {
        id: "gradle.linkProjects",
        title: "Link Gradle Projects",
        category: "Gradle",
        icon: "plus",
        when: "projectOpen && !workspaceOpen",
        run: async () => {
          showGradle();
          await linkGradleProjects();
        },
      },
      {
        id: "gradle.unlinkProjects",
        title: "Unlink Gradle Project",
        category: "Gradle",
        hidden: true,
        when: `${GRADLE_WHEN} && !workspaceOpen`,
        run: async ({ arg }) => {
          const dir = (arg as { buildDir?: unknown } | undefined)?.buildDir;
          const root = useBuild.getState().root;
          if (await unlinkGradleProjects(typeof dir === "string" ? dir : null))
            syncedGradle.delete(JSON.stringify([root, dir]));
        },
      },
      {
        id: "maven.addProjects",
        title: "Add Maven Projects",
        description:
          "Choose one or more pom.xml files inside or outside the opened project. The opened folder stays the project root.",
        category: "Maven",
        icon: "plus",
        when: "projectOpen && !workspaceOpen",
        run: () => addProjects(),
      },
      {
        id: "maven.importExternal",
        title: "Import Module from Existing Sources",
        description:
          "Choose a module directory. A pom.xml is linked as a Maven project and a Gradle settings or build script as a Gradle build; a folder with neither is attached as another root. In a window with several projects, the directory is attached as another project. The opened folder stays the project root, and no build file is edited.",
        category: "Maven",
        icon: "plus",
        when: "projectOpen",
        keywords: ["import", "module", "existing", "sources", "external", "maven", "pom", "gradle"],
        run: () => importModuleFromExistingSources(),
      },
      {
        id: "maven.unlinkProjects",
        title: "Unlink Maven Projects",
        category: "Maven",
        hidden: true,
        when: `${MAVEN_WHEN} && !workspaceOpen`,
        run: ({ arg }) => unlinkProjects(analyzerPom(arg)),
      },
      {
        id: "maven.reload",
        title: "Reload All Maven Projects",
        description: "Re-reads the effective POMs and dependency trees with Maven",
        category: "Maven",
        icon: "refresh",
        when: MAVEN_WHEN,
        keywords: ["maven", "sync", "reimport", "refresh"],
        run: () => syncTool("maven"),
      },
      {
        id: "maven.generateSources",
        title: "Generate Sources and Update Folders For All Projects",
        description:
          "Runs generate-sources, then reloads the Maven projects so generated folders become source folders",
        category: "Maven",
        icon: "folder-generated-source",
        when: MAVEN_WHEN,
        keywords: ["maven", "generate", "sources", "generated", "update folders"],
        run: ({ arg }) => {
          const pom = (arg as { pom?: unknown } | null | undefined)?.pom;
          return generateSources(typeof pom === "string" ? pom : null);
        },
      },
      {
        id: "maven.generateWrapper",
        title: "Generate Maven Wrapper",
        description: "Writes mvnw, mvnw.cmd and .mvn/wrapper into the project (mvn -N wrapper:wrapper)",
        category: "Maven",
        icon: "maven-goal",
        when: MAVEN_WHEN,
        keywords: ["maven", "wrapper", "mvnw", "generate"],
        run: ({ arg }) => generateMavenWrapper(analyzerPom(arg)),
      },
      {
        id: "maven.showEffectivePom",
        title: "Show Effective POM",
        description: "Opens the effective POM of a Maven project from the last sync in a read-only editor",
        category: "Maven",
        icon: "file-maven",
        when: MAVEN_WHEN,
        keywords: ["maven", "effective", "pom", "effective-pom"],
        run: ({ arg }) => {
          const { model, current } = useBuild.getState();
          const given = (arg as { pom?: unknown } | null | undefined)?.pom;
          const pom = typeof given === "string" ? given : (current.maven ?? model?.maven?.projects[0]?.pom ?? null);
          if (!pom) return;
          return editorService().openFile(effectivePomUri(pom), { focus: true });
        },
      },
      {
        id: "maven.downloadArtifact",
        title: "Download Sources / Documentation",
        category: "Maven",
        hidden: true,
        when: MAVEN_WHEN,
        run: ({ arg }) => {
          const parsed = downloadArtifactArg(arg);
          return parsed ? downloadMavenArtifact(parsed) : undefined;
        },
      },
      {
        id: "maven.cancelReload",
        title: "Stop Reloading Maven Projects",
        category: "Maven",
        icon: "stop",
        hidden: true,
        when: MAVEN_WHEN,
        run: () => cancelSync("maven"),
      },
      {
        id: "maven.executeGoal",
        title: "Execute Maven Goal…",
        category: "Maven",
        icon: "run-anything",
        when: MAVEN_WHEN,
        keywords: ["maven", "mvn", "goal", "run anything"],
        run: () => openExecute("maven"),
      },
      {
        id: "maven.pluginRun",
        title: "Run Plugin Maven Goal",
        category: "Maven",
        hidden: true,
        when: MAVEN_WHEN,
        run: async ({ arg }) => {
          const req = arg as {
            pom?: unknown;
            goals?: unknown;
            debug?: unknown;
            name?: unknown;
            saveConfiguration?: unknown;
          } | null;
          if (!req || typeof req.pom !== "string" || !Array.isArray(req.goals)) {
            throw new Error("Invalid Maven run request");
          }
          const goals = req.goals.filter((g): g is string => typeof g === "string" && g.trim().length > 0);
          if (!goals.length) throw new Error("Maven goals must not be empty");
          const { model, settings } = useBuild.getState();
          const maven = model?.maven;
          const normPom = (p: string) =>
            p
              .replace(/\\/g, "/")
              .replace(/^(\.\/)+/, "")
              .replace(/\/+$/, "");
          const wantedPom = normPom(req.pom);
          const fallbackRoot = useProject.getState().project?.root ?? "";
          const project = maven?.projects.find((p) => {
            if (normPom(p.pom) === wantedPom) return true;
            const base = normPom(p.projectRoot ?? fallbackRoot);
            return Boolean(base && normPom(`${base}/${p.pom}`) === wantedPom);
          });
          if (!maven || !project) throw new Error(`Maven module not found: ${req.pom}`);
          const config = mavenGoalConfig(project, goals, maven, settings.maven);
          if (typeof req.name === "string" && req.name.trim()) config.name = req.name.trim();
          if (req.saveConfiguration === true) {
            await createRunConfig(config);
          } else {
            runConfig(config, req.debug === true ? "debug" : "run");
          }
        },
      },
      {
        id: "maven.analyzeDependencies",
        title: "Analyze Dependencies…",
        description: "Shows a Maven module's dependency tree, version conflicts and where each library comes from",
        category: "Maven",
        icon: "build-dependencies",
        when: MAVEN_WHEN,
        keywords: ["maven", "dependency", "dependencies", "conflict", "tree", "exclude", "analyzer"],
        run: ({ arg }) => openAnalyzer(analyzerPom(arg)),
      },
      {
        id: "spring.editStarters",
        title: "Edit Starters…",
        category: "Maven",
        when: MAVEN_WHEN,
        keywords: ["spring", "boot", "dependencies"],
        enabled: ({ arg }) => !useBuild.getState().starters && !!springPom(arg),
        run: ({ arg }) => {
          const path = springPom(arg);
          if (path) useBuild.setState({ starters: { path, session: projectSession() } });
        },
      },
      {
        id: "maven.toggleOffline",
        title: "Toggle Offline Mode",
        description: "Runs Maven with -o",
        category: "Maven",
        icon: "build-offline",
        when: MAVEN_WHEN,
        keywords: ["maven", "offline"],
        toggled: () => useBuild.getState().settings.maven.offline,
        run: () => toggleMavenOffline(),
      },
      {
        id: "maven.toggleSkipTests",
        title: "Toggle 'Skip Tests' Mode",
        description: "Runs Maven with -DskipTests",
        category: "Maven",
        icon: "skip-tests",
        when: MAVEN_WHEN,
        keywords: ["maven", "skip tests"],
        toggled: () => useBuild.getState().settings.maven.skipTests,
        run: () => toggleSkipTests(),
      },
      {
        id: "maven.toggleBasicPhasesOnly",
        title: "Show Basic Phases Only",
        description: "Lifecycle lists clean, validate, compile, test, package, verify, install, site and deploy only",
        category: "Maven",
        when: MAVEN_WHEN,
        keywords: ["maven", "lifecycle", "phases", "all phases"],
        toggled: () => useBuild.getState().settings.basicPhasesOnly,
        run: () => toggleBasicPhasesOnly(),
      },
      {
        id: "maven.expandAll",
        title: "Expand All",
        category: "Maven",
        icon: "expand-all",
        hidden: true,
        when: MAVEN_WHEN,
        run: () => expandAll("maven"),
      },
      {
        id: "maven.collapseAll",
        title: "Collapse All",
        category: "Maven",
        icon: "collapse-all",
        hidden: true,
        when: MAVEN_WHEN,
        run: () => setExpanded("maven", new Set()),
      },
      {
        id: "maven.settings",
        title: "Maven Settings…",
        description: "Opens Settings › Build, Execution, Deployment › Maven",
        category: "Maven",
        icon: "settings",
        when: MAVEN_WHEN,
        keywords: ["maven home", "mvn", "settings", "preferences"],
        run: () => void executeAction("file.settings", "build.maven"),
      },
      {
        id: "maven.openSettingsXml",
        title: "Open settings.xml",
        description: "Opens the Maven user settings file, creating it when it doesn't exist",
        category: "Maven",
        icon: "file-maven",
        // `~/` and the default `~/.m2` are this machine's, not a remote host's.
        when: `${MAVEN_WHEN} && !projectRemote`,
        keywords: ["maven", "settings.xml", "user settings", "mirrors", "servers"],
        run: () => openMavenSettingsXml(),
      },
      {
        id: "gradle.reload",
        title: "Reload All Gradle Projects",
        description: "Re-reads the task list with Gradle",
        category: "Gradle",
        icon: "refresh",
        when: GRADLE_WHEN,
        keywords: ["gradle", "sync", "refresh"],
        run: ({ arg }) => {
          const dir = (arg as { buildDir?: unknown } | undefined)?.buildDir;
          requestSync("gradle", typeof dir === "string" ? dir : null);
        },
      },
      {
        id: "gradle.analyzeDependencies",
        title: "Analyze Dependencies…",
        description:
          "Shows a Gradle project's resolved dependencies per configuration, version conflicts and where each library comes from",
        category: "Gradle",
        icon: "build-dependencies",
        when: GRADLE_WHEN,
        keywords: ["gradle", "dependency", "dependencies", "conflict", "tree", "configuration", "analyzer"],
        run: ({ arg }) => openAnalyzer(analyzerGradle(arg)),
      },
      {
        id: "gradle.cancelReload",
        title: "Stop Reloading Gradle Projects",
        category: "Gradle",
        icon: "stop",
        hidden: true,
        when: GRADLE_WHEN,
        run: () => cancelSync("gradle"),
      },
      {
        id: "gradle.executeTask",
        title: "Execute Gradle Task…",
        category: "Gradle",
        icon: "run-anything",
        when: GRADLE_WHEN,
        keywords: ["gradle", "task", "run anything"],
        run: ({ arg }) => {
          const key = (arg as { projectKey?: unknown } | undefined)?.projectKey;
          if (typeof key === "string") setCurrentProject("gradle", key);
          openExecute("gradle");
        },
      },
      {
        id: "gradle.toggleOffline",
        title: "Toggle Offline Mode",
        description: "Runs Gradle with --offline",
        category: "Gradle",
        icon: "build-offline",
        when: GRADLE_WHEN,
        keywords: ["gradle", "offline"],
        toggled: () => useBuild.getState().settings.gradle.offline,
        run: () => toggleGradleOffline(),
      },
      {
        id: "gradle.toggleSkipTests",
        title: "Toggle 'Skip Tests' Mode",
        description: "Runs Gradle with -x test",
        category: "Gradle",
        icon: "skip-tests",
        when: GRADLE_WHEN,
        keywords: ["gradle", "skip tests"],
        toggled: () => useBuild.getState().settings.gradle.skipTests,
        run: () => toggleGradleSkipTests(),
      },
      {
        id: "gradle.expandAll",
        title: "Expand All",
        category: "Gradle",
        icon: "expand-all",
        hidden: true,
        when: GRADLE_WHEN,
        run: () => expandAll("gradle"),
      },
      {
        id: "gradle.collapseAll",
        title: "Collapse All",
        category: "Gradle",
        icon: "collapse-all",
        hidden: true,
        when: GRADLE_WHEN,
        run: () => setExpanded("gradle", new Set()),
      },
      {
        id: "sbt.reload",
        title: "Reload sbt Projects",
        description: "Evaluates the sbt projects and their source roots",
        category: "sbt",
        icon: "refresh",
        when: SBT_WHEN,
        keywords: ["sbt", "scala", "refresh"],
        run: () => syncSbt(),
      },
      {
        id: "sbt.expandAll",
        title: "Expand All",
        category: "sbt",
        icon: "expand-all",
        hidden: true,
        when: SBT_WHEN,
        run: () => useSbtTree.setState({ expanded: sbtExpandableKeys(useBuild.getState().model?.sbt ?? []) }),
      },
      {
        id: "sbt.collapseAll",
        title: "Collapse All",
        category: "sbt",
        icon: "collapse-all",
        hidden: true,
        when: SBT_WHEN,
        run: () => useSbtTree.setState({ expanded: new Set() }),
      },
      {
        id: "sbt.linkProjects",
        title: "Link sbt Projects",
        description:
          "Choose one or more build.sbt files inside or outside the opened project. The opened folder stays the project root.",
        category: "sbt",
        icon: "plus",
        when: "projectOpen && !workspaceOpen",
        run: async () => {
          showSbt();
          await linkSbtProjects();
        },
      },
      {
        id: "sbt.unlinkProjects",
        title: "Unlink sbt Project",
        category: "sbt",
        hidden: true,
        when: `${SBT_WHEN} && !workspaceOpen`,
        run: async ({ arg }) => {
          const dir = (arg as { buildDir?: unknown } | undefined)?.buildDir;
          await unlinkSbtProjects(typeof dir === "string" ? dir : null);
        },
      },
      {
        id: "sbt.settings",
        title: "sbt Settings…",
        description: "Opens Settings › Build, Execution, Deployment › sbt",
        category: "sbt",
        icon: "settings",
        when: SBT_WHEN,
        keywords: ["sbt home", "launcher", "settings", "preferences"],
        run: () => void executeAction("file.settings", "build.sbt"),
      },
    ]),
  ];
  if (useProject.getState().project) void loadModel();
  return () => {
    clearTimeout(timer);
    clearTimeout(missingPomsTimer);
    disposers.reverse().forEach((d) => d());
    for (const d of Object.values(registered)) d?.();
    setContext("build.maven", false);
    setContext("build.gradle", false);
    setContext("build.sbt", false);
    useSbtTree.setState({ expanded: null });
    syncedGradle.clear();
    syncedMaven.clear();
    resetBuild();
  };
}
