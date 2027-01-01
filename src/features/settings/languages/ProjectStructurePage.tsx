/**
 * File › Project Structure… (⌘; / Ctrl+Alt+Shift+S):
 * IntelliJ IDEA-style Project Structure configuration across Project, Modules
 * (Sources, Paths, Dependencies), Libraries, Facets, Artifacts, and SDKs.
 */
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import clsx from "clsx";
import { Channel } from "@tauri-apps/api/core";
import {
  Button,
  Checkbox,
  Dialog,
  Icon,
  IconButton,
  Input,
  SearchField,
  Select,
  SplitGroup,
  SplitHandle,
  SplitPanel,
  Toolbar,
  Tree,
  folderIconName,
  showContextMenu,
  tooltipAttrs,
  type DialogButton,
  type FolderKind,
  type IconName,
  type SelectOption,
  T,
} from "@/ui";
import { SettingsFormContext, useSettingsForm } from "@/workbench/contributions";
import { call, commands, isTauri, nextRequestId, type FileEntry } from "@/platform/ipc";
import { useBuildModel } from "@/platform/buildModel";
import { mergeLibraryGroups } from "@/platform/libraries";
import type { BuildModel, LibraryGroup, WebArtifact } from "@/bindings";
import { relativePath, useProject } from "@/platform/project";
import { PageContext, useSearchQuery, useSettingsFormFor } from "../components/context";
import {
  applySettings,
  closeProjectStructure,
  pendingChanges,
  resetPage,
  selectProjectStructureSection,
  useSettingsDialog,
  type ProjectStructureSection,
} from "../model/staging";
import { matchesTerms, queryTerms } from "../model/pages";
import {
  ARTIFACT_KINDS,
  FACET_KINDS,
  WEB_DESCRIPTOR_VERSIONS,
  DEPENDENCY_SCOPES,
  JAVA_LANGUAGE_LEVELS,
  PROJECT_STRUCTURE_KEYS,
  effectiveRoots,
  markFolder,
  normalizeFolder,
  restoreDetected,
  rootRole,
  unmarkedRoots,
  validateProjectStructure,
  type ArtifactConfigValid,
  type ArtifactKindValid,
  type DependencyScopeValid,
  type FacetConfigValid,
  type FacetKind,
  type FolderListKey,
  type FolderRole,
  type ModuleStructureValid,
  type ProjectLibraryValid,
  type ProjectStructureValid,
} from "@/platform/languageSettings";
import { initProjectRoots, useDetectedRoots } from "@/platform/projectRoots";
import { FormGroup, Row, SearchLabel, Section } from "../components/Form";
import { detectSdks } from "./api";
import { SDK_TYPES, sameSdkPath, inspectSdk, useSdkRegistry, useSdkUpdate, type ManagedSdk } from "./sdkRegistry";
import { choosePath, choosePaths } from "@/platform/choosePath";
import { DownloadJdkDialog } from "./DownloadJdkDialog";
import { SdkField, tildify, useJdtlsJdk, useProjectSetting } from "./components";
import styles from "./Sdk.module.css";
import { executeAction } from "@/platform/actions";
import { tx } from "@/platform/i18n";
import { FACET_LABELS, newFacet, webResourceRoots } from "@/platform/projectFacets";
import { moduleBuildFiles, withNewModule } from "@/platform/projectModules";

interface DirNode {
  path: string;
  name: string;
  /** Project-relative; null outside the project (another content root). */
  rel: string | null;
  /** A content root besides the project folder. */
  contentRoot?: boolean;
}

const inside = (root: string, path: string) => path === root || path.startsWith(root + "/");

const isAbsolutePath = (path: string) => /^(?:[A-Za-z]:[\\/]|\/)/.test(path);

const browseDefault = (root: string | null, value: string | undefined): string | undefined => {
  const trimmed = value?.trim();
  if (!trimmed) return root || undefined;
  if (isAbsolutePath(trimmed)) return trimmed;
  return root ? `${root}/${trimmed}` : trimmed;
};

const ROLES: Array<{ role: FolderRole; label: string; title: string; kind: FolderKind; cls: string }> = [
  { role: "source", label: "Sources", title: "Source Folders", kind: "source", cls: styles.sourceTitle! },
  { role: "test", label: "Tests", title: "Test Source Folders", kind: "test", cls: styles.testTitle! },
  { role: "resources", label: "Resources", title: "Resource Folders", kind: "resources", cls: styles.resourcesTitle! },
  {
    role: "testResources",
    label: "Test Resources",
    title: "Test Resource Folders",
    kind: "testResources",
    cls: styles.testResourcesTitle!,
  },
  { role: "excluded", label: "Excluded", title: "Excluded Folders", kind: "excluded", cls: styles.excludedTitle! },
];

type ModuleTab = "sources" | "paths";

const MODULE_SEARCH_LABELS = {
  sources: [
    "Sources",
    "Add Content Root",
    "Exclude files:",
    "Restore detected roots",
    ...ROLES.flatMap(({ label, title }) => [label, title]),
  ],
  paths: ["Paths", "Module SDK & Compiler Output", "Module SDK", "Language level", "Output path", "Test output path"],
};

const PROJECT_JAVA_LEVEL_OPTIONS: SelectOption[] = JAVA_LANGUAGE_LEVELS.map((level) =>
  level ? { value: level, label: level } : { value: "", label: "SDK default", detail: "from build / JDK" },
);

const MODULE_JAVA_LEVEL_OPTIONS: SelectOption[] = JAVA_LANGUAGE_LEVELS.map((level) =>
  level ? { value: level, label: level } : { value: "", label: "Project default", detail: "inherit project" },
);

const SCOPE_OPTIONS: SelectOption[] = DEPENDENCY_SCOPES.map((s) => ({
  value: s,
  label: s === "compile" ? "Compile" : s === "test" ? "Test" : s === "runtime" ? "Runtime" : "Provided",
}));

const ARTIFACT_KIND_OPTIONS: SelectOption[] = ARTIFACT_KINDS.map((k) => ({
  value: k,
  label: k === "jar" ? "JAR" : k === "war" ? "WAR Archive" : "WAR (exploded)",
}));

const JAR_LIBRARY_MODE_OPTIONS: SelectOption[] = [
  { value: "copy", label: "Copy to the output directory and link via manifest" },
  { value: "extract", label: "Extract to the target JAR" },
];

const FACET_KIND_OPTIONS: SelectOption[] = FACET_KINDS.map((kind) => ({ value: kind, label: FACET_LABELS[kind] }));

const SDK_KINDS = Object.keys(SDK_TYPES) as ManagedSdk[];

async function readDirs(root: string, path: string): Promise<DirNode[]> {
  if (!isTauri()) return [];
  const entries: FileEntry[] = await call(commands.fsReadDir(path));
  return entries
    .filter((e) => e.kind === "dir" || (e.kind === "symlink" && e.targetKind === "dir"))
    .filter((e) => e.name !== ".git")
    .map((e) => ({ path: e.path, name: e.name, rel: inside(root, e.path) ? relativePath(root, e.path) : null }));
}

function useStructure(): [ProjectStructureValid, (next: ProjectStructureValid) => void] {
  const [sourceRoots, setSource] = useProjectSetting<string[] | undefined>("projectStructure.sourceRoots");
  const [testRoots, setTest] = useProjectSetting<string[] | undefined>("projectStructure.testRoots");
  const [resourceRoots, setResources] = useProjectSetting<string[] | undefined>("projectStructure.resourceRoots");
  const [testResourceRoots, setTestResources] = useProjectSetting<string[] | undefined>(
    "projectStructure.testResourceRoots",
  );
  const [excluded, setExcluded] = useProjectSetting<string[] | undefined>("projectStructure.excluded");
  const [unmarked, setUnmarked] = useProjectSetting<string[] | undefined>("projectStructure.unmarked");
  const [contentRoots] = useProjectSetting<string[] | undefined>("projectStructure.contentRoots");
  const [dependencies] = useProjectSetting<string[] | undefined>("projectStructure.dependencies");
  const [memberDependencies] = useProjectSetting<Record<string, string[]> | undefined>(
    "projectStructure.memberDependencies",
  );
  const [excludeFiles] = useProjectSetting<string | undefined>("projectStructure.excludeFiles");
  const [compilerOutput] = useProjectSetting<string | undefined>("projectStructure.compilerOutput");
  const [modules] = useProjectSetting<Record<string, ModuleStructureValid> | undefined>("projectStructure.modules");
  const [libraries] = useProjectSetting<ProjectLibraryValid[] | undefined>("projectStructure.libraries");
  const [facets] = useProjectSetting<FacetConfigValid[] | undefined>("projectStructure.facets");
  const [artifacts] = useProjectSetting<ArtifactConfigValid[] | undefined>("projectStructure.artifacts");

  const ps = useMemo<ProjectStructureValid>(
    () =>
      validateProjectStructure({
        sourceRoots: sourceRoots ?? [],
        testRoots: testRoots ?? [],
        resourceRoots: resourceRoots ?? [],
        testResourceRoots: testResourceRoots ?? [],
        excluded: excluded ?? [],
        unmarked: unmarked ?? [],
        contentRoots: contentRoots ?? [],
        dependencies: dependencies ?? [],
        memberDependencies: memberDependencies ?? {},
        excludeFiles: excludeFiles ?? "",
        compilerOutput: compilerOutput ?? "",
        modules: modules ?? {},
        libraries: libraries ?? [],
        facets: facets ?? [],
        artifacts: artifacts ?? [],
      }),
    [
      sourceRoots,
      testRoots,
      resourceRoots,
      testResourceRoots,
      excluded,
      unmarked,
      contentRoots,
      dependencies,
      memberDependencies,
      excludeFiles,
      compilerOutput,
      modules,
      libraries,
      facets,
      artifacts,
    ],
  );
  const set = useCallback(
    (next: ProjectStructureValid) => {
      const setters: Record<FolderListKey, (v: string[]) => void> = {
        sourceRoots: setSource,
        testRoots: setTest,
        resourceRoots: setResources,
        testResourceRoots: setTestResources,
        excluded: setExcluded,
        unmarked: setUnmarked,
      };
      for (const k of PROJECT_STRUCTURE_KEYS)
        if (JSON.stringify(next[k]) !== JSON.stringify(ps[k])) setters[k](next[k]);
    },
    [ps, setSource, setTest, setResources, setTestResources, setExcluded, setUnmarked],
  );
  return [ps, set];
}

function useBuildModelData(root: string | null): BuildModel | null {
  const [model, setModel] = useState<BuildModel | null>(null);
  useEffect(() => {
    if (!root || !isTauri()) return;
    let acceptInitial = true;
    // Import Module publishes a new model while the dialog stays open. A slower initial read must not replace it.
    const unsubscribe = useBuildModel.subscribe((s, prev) => {
      if (s.root !== root || !s.model || s.model === prev.model) return;
      acceptInitial = false;
      setModel(s.model);
    });
    call(commands.buildModel())
      .then((m) => acceptInitial && setModel(m))
      .catch(() => {});
    return () => {
      acceptInitial = false;
      unsubscribe();
    };
  }, [root]);
  return root && isTauri() ? model : null;
}

/** "+ Add Content Root" and the content roots, the project folder first (IDEA's module Sources tab). */
function ContentRoots({ root, children }: { root: string; children: ReactNode }) {
  const [roots, setRoots] = useProjectSetting<string[] | undefined>("projectStructure.contentRoots");
  const list = roots ?? [];
  const add = async () => {
    const picked = await choosePath({ directory: true, title: "Add Content Root", defaultPath: root });
    if (!picked || inside(root, picked) || list.includes(picked)) return;
    setRoots([...list, picked]);
  };
  return (
    <>
      <div className={styles.contentRootToolbar}>
        <Button size="small" variant="ghost" icon="plus" onClick={() => void add()}>
          <T>Add Content Root</T>
        </Button>
      </div>
      <div className={clsx(styles.rootItem, styles.contentRoot)}>
        <Icon name="module" size={14} />
        <span className={styles.rootPath} {...tooltipAttrs(root, undefined, true)}>
          {root}
        </span>
      </div>
      {children}
      {list.map((r) => (
        <div key={r} className={clsx(styles.rootItem, styles.contentRoot)}>
          <Icon name="module" size={14} />
          <span className={styles.rootPath} {...tooltipAttrs(r, undefined, true)}>
            {r}
          </span>
          <IconButton
            icon="close"
            size="small"
            iconSize={12}
            title={tx`Remove content root ${r}`}
            onClick={() => setRoots(list.filter((x) => x !== r))}
          />
        </div>
      ))}
    </>
  );
}

function ExcludeFiles() {
  const [value, setValue] = useProjectSetting<string | undefined>("projectStructure.excludeFiles");
  const id = useId();
  return (
    <div className={styles.excludeFiles}>
      <label htmlFor={id}>
        <T>Exclude files:</T>
      </label>
      <Input
        id={id}
        className={styles.excludeInput}
        value={value ?? ""}
        placeholder="*.log;tmp*"
        onChange={(e) => setValue(e.target.value)}
      />
      <div className={styles.excludeHint}>
        <T>Use ; to separate name patterns, * for any number of symbols, ? for one.</T>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 1. Project Section

/** The project's name (File › Rename Project…), renamed when the dialog applies; empty restores the folder name. */
function useProjectName() {
  const name = useProject((s) => s.project?.name ?? "");
  return useSettingsForm().useExternal<string>("projectName", name, async (value) => {
    const info = await call(commands.projectRename(value));
    useProject.setState((s) => ({ project: s.project && info, settings: info.settings }));
    void commands.menuRefresh();
    return info.name;
  });
}

function ProjectSection() {
  const root = useProject((s) => s.project?.root ?? null);
  const projectName = useProjectName();
  const nameId = useId();
  const [jdk, setJdk] = useProjectSetting<string>("languages.java.jdk");
  const [languageLevel, setLanguageLevel] = useProjectSetting<string>("languages.java.languageLevel");
  const [compilerOutput, setCompilerOutput] = useProjectSetting<string>("projectStructure.compilerOutput");
  const [jdtlsJdk, setJdtlsJdk] = useProjectSetting<string>("languages.java.jdtlsJdk");
  const jdtls = useJdtlsJdk(
    "JDK used to run the Eclipse JDT Language Server, independent of the target Project SDK.",
    jdtlsJdk ?? "",
  );
  const outId = useId();

  return (
    <FormGroup className={styles.projectSettings}>
      <Section title="Project" stackFields>
        <Row label="Project name" htmlFor={nameId} hint={root ?? "No project is currently open."}>
          {root && isTauri() ? (
            <span className={styles.alignedField}>
              <Input
                id={nameId}
                className={styles.pathInput}
                value={projectName.value}
                placeholder={root.slice(root.replace(/[\\/]+$/, "").search(/[^\\/]*$/))}
                disabled={projectName.saving}
                onChange={(e) => projectName.set(e.target.value)}
              />
            </span>
          ) : (
            <span className={styles.path}>{projectName.value || "Default Project"}</span>
          )}
        </Row>
        <Row
          label="SDK"
          hint="Default SDK used by modules, builds, and run configurations unless overridden at the module level."
        >
          <SdkField
            kind="jdk"
            value={jdk ?? ""}
            onChange={setJdk}
            emptyLabel="Auto"
            emptyDetail="per module, the JDK of its Java version"
            directory
            browseTitle="Select JDK Home Directory"
            aria-label="Project SDK"
          />
        </Row>
        <Row
          label="Language level"
          hint="Default Java language level for source code assistance and compilation across project modules."
        >
          <span className={styles.alignedField}>
            <Select
              value={languageLevel ?? ""}
              options={PROJECT_JAVA_LEVEL_OPTIONS}
              onChange={setLanguageLevel}
              aria-label="Project language level"
            />
          </span>
        </Row>
        <Row
          label="Compiler output"
          htmlFor={outId}
          hint="Default directory where compiled classes are placed when not managed by Maven or Gradle."
        >
          <span className={styles.alignedField}>
            <Input
              id={outId}
              mono
              className={styles.pathInput}
              value={compilerOutput ?? ""}
              placeholder="out"
              onChange={(e) => setCompilerOutput(e.target.value)}
            />
            <IconButton
              className={styles.alignedBrowse}
              icon="folder-open"
              size="small"
              title="Browse…"
              onClick={async () => {
                const picked = await choosePath({
                  directory: true,
                  title: "Select Compiler Output Directory",
                  defaultPath: browseDefault(root, compilerOutput),
                });
                if (picked) setCompilerOutput(root && inside(root, picked) ? relativePath(root, picked) : picked);
              }}
            />
          </span>
        </Row>
      </Section>
      <Section title="Language Server" stackFields>
        <Row label="JDK" hint={jdtls.hint}>
          <SdkField
            kind="jdk"
            value={jdtlsJdk ?? ""}
            onChange={setJdtlsJdk}
            emptyLabel="Auto"
            emptyDetail="auto-managed; uses an installed JDK or downloads a runtime when needed"
            directory
            browseTitle="Select JDK Home Directory"
            aria-label="Language server JDK"
            minJava={jdtls.minJava}
          />
        </Row>
      </Section>
    </FormGroup>
  );
}

// ---------------------------------------------------------------------------
// 2. Modules Section (Sources, Paths, Dependencies)

function ModuleSourcesTab({ moduleKey, externalKeys }: { moduleKey: string; externalKeys: readonly string[] }) {
  const root = useProject((s) => s.project?.root ?? null);
  const name = useProject((s) => s.project?.name ?? "");
  const members = useProject((s) => s.project?.workspace?.projects);
  const [ps, setPs] = useStructure();
  const detected = useDetectedRoots();
  const roots = useMemo(() => effectiveRoots(detected, ps), [detected, ps]);
  useEffect(() => initProjectRoots(), []);
  const [children, setChildren] = useState<Map<string, DirNode[]>>(new Map());
  const moduleRoot = root
    ? moduleKey === "."
      ? root
      : isAbsolutePath(moduleKey)
        ? moduleKey
        : `${root}/${moduleKey}`
    : null;
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set(moduleRoot ? [moduleRoot] : []));
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const container = useRef<HTMLDivElement>(null);
  const [stacked, setStacked] = useState(false);

  useLayoutEffect(() => {
    const view = container.current;
    if (!view) return;
    const measure = () => setStacked(view.clientWidth < 420);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(view);
    return () => observer.disconnect();
  }, [moduleRoot]);

  const load = useCallback(
    async (node: DirNode) => {
      if (!root) return;
      // An unreadable folder shows as empty rather than loading forever.
      const dirs = await readDirs(root, node.path).catch(() => []);
      setChildren((m) => new Map(m).set(node.path, dirs));
    },
    [root],
  );

  const rootNode = useMemo<DirNode | null>(
    () =>
      moduleRoot
        ? {
            path: moduleRoot,
            name: moduleKey === "." ? name : moduleKey.split("/").pop()!,
            rel: moduleKey === "." ? "" : isAbsolutePath(moduleKey) ? null : moduleKey,
          }
        : null,
    [moduleRoot, moduleKey, name],
  );
  const treeRoots = useMemo<DirNode[]>(
    () =>
      rootNode
        ? [
            rootNode,
            ...(moduleKey === "." ? ps.contentRoots : []).map((p) => ({
              path: p,
              name: p.slice(p.lastIndexOf("/") + 1) || p,
              rel: null,
              contentRoot: true,
            })),
          ]
        : [],
    [rootNode, ps.contentRoots, moduleKey],
  );
  useEffect(() => {
    if (!root) return;
    let live = true;
    for (const dir of [moduleRoot!, ...(moduleKey === "." ? ps.contentRoots : [])])
      void readDirs(root, dir)
        .catch(() => [])
        .then((dirs) => live && setChildren((m) => new Map(m).set(dir, dirs)));
    return () => {
      live = false;
    };
  }, [root, ps.contentRoots, moduleRoot, moduleKey]);

  if (!root || !rootNode)
    return (
      <div className={styles.note}>
        <T>Open a project to configure its folders.</T>
      </div>
    );

  // A module of this project's build outside its folder (a linked Maven or Gradle project) is
  // marked here by absolute path, the form its detected roots have.
  const external = isAbsolutePath(moduleKey) && !members?.some((m) => m !== root && inside(m, moduleKey));
  const markable = [...selected]
    // Folders of an attached project are marked in that project, not in this one.
    .filter((path) => inside(rootNode.path, path) && (inside(root, path) || external))
    .map((path) => (path === root ? "" : inside(root, path) ? relativePath(root, path) : path));
  // Roots of a module outside the project folder are keyed by its absolute path without the leading `/`.
  const rootsKey = isAbsolutePath(moduleKey) ? normalizeFolder(moduleKey) : moduleKey;
  const under = (path: string, key: string) => path === key || path.startsWith(key + "/");
  const inModule = (path: string) =>
    moduleKey === "." ? !externalKeys.some((key) => under(path, key)) : under(path, rootsKey);
  const moduleDetected = detected.filter((folder) => inModule(folder.path));
  const unmarkedDetected = unmarkedRoots(moduleDetected, ps);
  const restore = () => setPs(restoreDetected(ps, moduleDetected));

  const markedFolders = ROLES.map((r) => {
    const list = roots.filter((x) => x.kind === r.role && inModule(x.path));
    if (!list.length) return null;
    return (
      <div key={r.role} className={styles.rootGroup}>
        <div className={clsx(styles.rootTitle, r.cls)}>
          <Icon name={folderIconName(r.kind)} size={14} />
          {tx(r.title)}
        </div>
        {list.map((x) => {
          const shown = (rootsKey !== moduleKey && x.path.slice(rootsKey.length + 1)) || x.path || name || ".";
          const full = rootsKey !== moduleKey ? `${moduleKey}${x.path.slice(rootsKey.length)}` : x.path || root;
          return (
            <div key={x.path} className={styles.rootItem}>
              <span className={styles.rootPath} {...tooltipAttrs(full || undefined, undefined, true)}>
                {shown}
                {x.detectedFrom && <span className={styles.rootHint}> {tx`detected from ${x.detectedFrom}`}</span>}
              </span>
              <IconButton
                icon="close"
                size="small"
                iconSize={12}
                title={tx`Unmark ${shown}`}
                onClick={() => setPs(markFolder(ps, x.path, null, detected))}
              />
            </div>
          );
        })}
      </div>
    );
  });

  return (
    <div ref={container} className={clsx(styles.structure, stacked && styles.structureStacked)}>
      <SplitGroup key={stacked ? "stacked" : "side-by-side"} orientation={stacked ? "vertical" : "horizontal"}>
        <SplitPanel
          id="module-source-tree"
          minSize={stacked ? 212 : 190}
          defaultSize={stacked ? "52%" : "60%"}
          className={styles.structureTree}
        >
          <div className={styles.markBar} role="toolbar" aria-label={tx("Mark as")}>
            <span>
              <T>Mark as:</T>
            </span>
            {ROLES.map((r) => {
              const folders = r.role === "excluded" ? markable.filter(Boolean) : markable;
              const marked = folders.length > 0 && folders.every((path) => rootRole(roots, path) === r.role);
              return (
                <button
                  key={r.role}
                  type="button"
                  className={styles.markButton}
                  aria-pressed={marked}
                  disabled={folders.length === 0}
                  onClick={() =>
                    setPs(folders.reduce((next, path) => markFolder(next, path, marked ? null : r.role, detected), ps))
                  }
                >
                  <Icon name={folderIconName(r.kind)} size={14} />
                  {tx(r.label)}
                </button>
              );
            })}
          </div>
          <div className={styles.treeScroll}>
            <Tree<DirNode>
              aria-label="Content root"
              roots={treeRoots}
              getKey={(n) => n.path}
              getLabel={(n) => n.name}
              getChildren={(n) => children.get(n.path)}
              isExpandable={() => true}
              loadChildren={load}
              expanded={expanded}
              onExpandedChange={(set) => setExpanded(set)}
              horizontalScroll
              selected={selected}
              onSelectionChange={setSelected}
              getIcon={(n) => {
                if (n.rel === null && (!external || n.path === rootNode.path))
                  return n.contentRoot || n.path === rootNode.path ? "module" : folderIconName("plain");
                if (webResourceRoots(root, ps.facets).includes(n.path)) return "folder-web";
                const r = rootRole(roots, n.rel ?? n.path);
                if (n.rel === "" && !r) return "module";
                return folderIconName(r ? ROLES.find((x) => x.role === r)!.kind : "plain");
              }}
              getDetail={(n) => (n.rel === "" ? (root ?? undefined) : n.contentRoot ? n.path : undefined)}
            />
          </div>
          {moduleKey === "." && <ExcludeFiles />}
        </SplitPanel>
        <SplitHandle aria-label={tx("Marked folders")} />
        <SplitPanel id="module-marked-folders" minSize={stacked ? 160 : 175}>
          <section className={styles.roots} aria-label={tx("Marked folders")}>
            {moduleKey === "." ? <ContentRoots root={rootNode.path}>{markedFolders}</ContentRoots> : markedFolders}
            {unmarkedDetected.length > 0 && (
              <div className={styles.note}>
                {unmarkedDetected.length === 1
                  ? tx("1 detected folder is unmarked.")
                  : tx`${unmarkedDetected.length} detected folders are unmarked.`}{" "}
                <button type="button" className={styles.linkButton} onClick={restore}>
                  <T>Restore detected roots</T>
                </button>
              </div>
            )}
            <div className={styles.note}>
              <T>
                {
                  "Folders are detected from build files (pom.xml, build.gradle, Cargo.toml, go.mod, pyproject.toml, package.json, composer.json); marking or unmarking a folder overrides detection. Excluded folders are skipped by the Project view, Find in Files and the index (reopen the project to re-index)."
                }
              </T>
            </div>
          </section>
        </SplitPanel>
      </SplitGroup>
    </div>
  );
}

interface DiscoveredModule {
  key: string;
  name: string;
  buildTool: "maven" | "gradle" | "custom";
}

/** The innermost module holding project-relative `rel` (`""` = project folder), else the root module. */
export function moduleOfPath(modules: readonly { key: string }[], rel: string): string {
  let best = ".";
  for (const { key } of modules) {
    if (key === "." || !(rel === key || rel.startsWith(`${key}/`))) continue;
    if (best === "." || key.length > best.length) best = key;
  }
  return best;
}

/** One row of the Project Structure › Dependencies checklist. */
export interface DependencyCandidate {
  path: string;
  name: string;
  checked: boolean;
  disabled: boolean;
}

/**
 * Rows of the "project dependencies" checklist of a single root (the project folder, or a
 * workspace member): the configured dependencies. A workspace additionally lists the other
 * roots attached to the window, in MemberDependencies.
 */
export function dependencyCandidates(root: string | null, dependencies: readonly string[]): DependencyCandidate[] {
  const out: DependencyCandidate[] = [];
  const listed = new Set<string>();
  const nameOf = (p: string) => p.slice(p.lastIndexOf("/") + 1).replace(/[\\/]+$/, "") || p;
  const attachable = (p: string) => !!root && p !== root && !p.startsWith(`${root}/`);
  for (const p of dependencies) {
    if (listed.has(p) || !attachable(p)) continue;
    listed.add(p);
    out.push({ path: p, name: nameOf(p), checked: true, disabled: false });
  }
  return out;
}

/** Project Structure › Dependencies. */
function ModuleDependenciesTab() {
  const workspaceProjects = useProject((s) => s.project?.workspace?.projects ?? null);
  // A workspace: every member is an equal root that picks the roots it depends on.
  return workspaceProjects ? <MemberDependencies members={workspaceProjects} /> : <ProjectDependencies />;
}

/** The dependency checklist of a standalone project (no workspace). */
function ProjectDependencies() {
  const root = useProject((s) => s.project?.root ?? null);
  const [deps, setDeps] = useProjectSetting<string[] | undefined>("projectStructure.dependencies");
  const list = deps ?? [];
  // Only the configured projects: candidates come from Add Project…, not every recent project.
  const candidates = useMemo(() => dependencyCandidates(root, deps ?? []), [root, deps]);

  const toggle = (path: string, checked: boolean) =>
    setDeps(checked ? [...list, path] : list.filter((x) => x !== path));
  const add = async () => {
    const picked = await choosePath({
      directory: true,
      title: "Add Project Dependency",
      defaultPath: root ?? undefined,
    });
    if (!picked || !root || picked === root || inside(root, picked) || list.includes(picked)) return;
    setDeps([...list, picked]);
  };

  return (
    <Section title="Project Dependencies">
      <div className={styles.note}>
        <T>
          Dependency projects are indexed and navigable together with this project: Go to Declaration, Find Usages and
          the Project view include them.
        </T>
      </div>
      <div className={styles.entryList} role="group" aria-label={tx("The project depends on these projects")}>
        {candidates.length === 0 && (
          <div className={styles.note}>
            <T>No candidate projects yet. Use Add Project… to pick one.</T>
          </div>
        )}
        {candidates.map((c) => (
          <div key={c.path} className={styles.entryRow}>
            <Checkbox
              checked={c.checked}
              disabled={c.disabled}
              label={c.name}
              onChange={(checked) => toggle(c.path, checked)}
              aria-label={tx`The project depends on ${c.name}`}
            />
            <span className={styles.rootPath} {...tooltipAttrs(c.path, undefined, true)}>
              {tildify(c.path)}
            </span>
          </div>
        ))}
      </div>
      <div className={styles.entryActions}>
        <Button size="small" variant="ghost" icon="plus" onClick={() => void add()}>
          <T>Add Project…</T>
        </Button>
      </div>
    </Section>
  );
}

/** The per-root dependency checklist of a workspace: all members are equal roots. */
function MemberDependencies({ members }: { members: readonly string[] }) {
  const [memberDeps, setMemberDeps] = useProjectSetting<Record<string, string[]> | undefined>(
    "projectStructure.memberDependencies",
  );
  const [selected, setSelected] = useState(0);
  const active = members[Math.min(selected, members.length - 1)] ?? "";
  const activeName = active.slice(active.lastIndexOf("/") + 1);
  const deps = useMemo(() => memberDeps?.[active] ?? [], [memberDeps, active]);
  const others = useMemo(() => {
    const nameOf = (p: string) => p.slice(p.lastIndexOf("/") + 1);
    const extra = deps.filter((d) => !members.includes(d)).map((path) => ({ path, name: nameOf(path) }));
    return members
      .filter((m) => m !== active)
      .map((path) => ({ path, name: nameOf(path) }))
      .concat(extra);
  }, [members, active, deps]);
  const roots = useMemo(
    () => members.map((path) => ({ path, name: path.slice(path.lastIndexOf("/") + 1) })),
    [members],
  );
  const setDeps = (next: string[]) => setMemberDeps({ ...(memberDeps ?? {}), [active]: next });
  const toggle = (path: string, checked: boolean) =>
    setDeps(checked ? [...deps, path] : deps.filter((x) => x !== path));
  const add = async () => {
    const picked = await choosePath({
      directory: true,
      title: "Add Project Dependency",
      defaultPath: active,
    });
    if (!picked || picked === active || inside(active, picked) || deps.includes(picked)) return;
    setDeps([...deps, picked]);
  };

  return (
    <div className={styles.page}>
      <div className={styles.note}>
        <T>
          Every root is equal: pick a root on the left, then check the roots it depends on. Go to Declaration in it
          resolves only into its own code and its dependencies.
        </T>
      </div>
      <div className={styles.splitLayout}>
        <div className={styles.sideList}>
          <div className={styles.sideItems} role="listbox" aria-label={tx("Roots")}>
            {roots.map((m, i) => (
              <button
                key={m.path}
                type="button"
                role="option"
                aria-selected={m.path === active}
                className={clsx(styles.sideItem, m.path === active && styles.sideItemActive)}
                onClick={() => setSelected(i)}
                title={m.path}
              >
                <Icon name="module" size={14} />
                <span className={styles.sideItemLabel}>{m.name}</span>
              </button>
            ))}
          </div>
        </div>
        <div className={styles.detailPane}>
          <Section title={tx`Dependencies of ${activeName}`}>
            <div className={styles.entryList} role="group" aria-label={tx("The root depends on these projects")}>
              {others.length === 0 && (
                <div className={styles.note}>
                  <T>No other roots.</T>
                </div>
              )}
              {others.map((c) => (
                <div key={c.path} className={styles.entryRow}>
                  <Checkbox
                    checked={deps.includes(c.path)}
                    label={c.name}
                    onChange={(checked) => toggle(c.path, checked)}
                    aria-label={tx`The root depends on ${c.name}`}
                  />
                  <span className={styles.rootPath} {...tooltipAttrs(c.path, undefined, true)}>
                    {tildify(c.path)}
                  </span>
                </div>
              ))}
            </div>
            <div className={styles.entryActions}>
              <Button size="small" variant="ghost" icon="plus" onClick={() => void add()}>
                <T>Add Project…</T>
              </Button>
            </div>
          </Section>
        </div>
      </div>
    </div>
  );
}

function ModulesSection() {
  const root = useProject((s) => s.project?.root ?? null);
  const projectName = useProject((s) => s.project?.name ?? "");
  const model = useBuildModelData(root);
  const [modulesMap, setModulesMap] = useProjectSetting<Record<string, ModuleStructureValid> | undefined>(
    "projectStructure.modules",
  );
  const [selectedModule, setSelectedModule] = useState<string>(".");
  const [mavenLinks, setMavenLinks] = useProjectSetting<string[]>("languages.java.maven.linkedProjects");
  const [gradleLinks, setGradleLinks] = useProjectSetting<string[] | null>("languages.java.gradle.linkedProjects");
  const [rawFacets, setFacets] = useProjectSetting<FacetConfigValid[] | undefined>("projectStructure.facets");
  const facets = rawFacets ?? [];
  const [selectedFacet, setSelectedFacet] = useState<number | null>(null);
  const [tabChoice, setTabChoice] = useState<{ tab: ModuleTab; query: string }>({ tab: "sources", query: "" });
  const query = useSearchQuery();
  const terms = queryTerms(query);
  const matchingTabs = (["sources", "paths"] as const).filter((tab) =>
    matchesTerms(["Modules", ...MODULE_SEARCH_LABELS[tab]], terms),
  );
  const [matchingTab, otherTab] = matchingTabs;
  const subTab = matchingTab && !otherTab && tabChoice.query !== query ? matchingTab : tabChoice.tab;
  const [moduleError, setModuleError] = useState(false);
  const outId = useId();
  const testOutId = useId();

  const modules = useMemo<DiscoveredModule[]>(() => {
    const seen = new Set<string>();
    const list: DiscoveredModule[] = [];
    const add = (key: string, name: string, buildTool: "maven" | "gradle" | "custom") => {
      const folder = key.replace(/\\/g, "/").replace(/\/+$/, "");
      // Projects attached to the window report their modules by absolute path.
      const norm = isAbsolutePath(folder)
        ? root && inside(root, folder)
          ? folder === root
            ? "."
            : relativePath(root, folder)
          : folder
        : normalizeFolder(key) || ".";
      if (seen.has(norm)) return;
      seen.add(norm);
      list.push({ key: norm, name, buildTool });
    };
    add(".", projectName || "Root Module", model?.maven ? "maven" : model?.gradle?.length ? "gradle" : "custom");
    for (const p of model?.maven?.projects ?? []) {
      add(p.dir, p.displayName || p.artifactId || p.dir, "maven");
    }
    for (const gm of model?.gradle ?? []) {
      for (const p of gm.projects) {
        add(p.dir, p.name || p.path || p.dir, "gradle");
      }
    }
    for (const k of Object.keys(modulesMap ?? {})) {
      add(k, k === "." ? projectName || "Root Module" : k.split("/").pop() || k, "custom");
    }
    return list;
  }, [projectName, model, modulesMap, root]);
  const externalKeys = useMemo(
    () => modules.flatMap((m) => (isAbsolutePath(m.key) ? [normalizeFolder(m.key)] : [])),
    [modules],
  );

  // Open Module Settings: the innermost module holding the target path. The target stays
  // until the user picks a module, so Maven / Gradle modules found later still win.
  const moduleTarget = useSettingsDialog((s) => s.projectStructureModule);
  const pickModule = (key: string) => {
    setSelectedFacet(null);
    if (moduleTarget !== null) useSettingsDialog.setState({ projectStructureModule: null });
    setSelectedModule(key);
  };

  const activeKey =
    moduleTarget !== null
      ? moduleOfPath(modules, moduleTarget)
      : modules.some((m) => m.key === selectedModule)
        ? selectedModule
        : ".";
  const currentModuleCfg: ModuleStructureValid = modulesMap?.[activeKey] ?? {
    jdk: "",
    languageLevel: "",
    compilerOutput: "",
    testCompilerOutput: "",
    dependencies: [],
  };

  const updateModuleCfg = (patch: Partial<ModuleStructureValid>) => {
    const next: ModuleStructureValid = { ...currentModuleCfg, ...patch };
    setModulesMap({ ...(modulesMap ?? {}), [activeKey]: next });
  };

  const addModule = async () => {
    const picked = await choosePath({
      directory: true,
      title: "Select Module Directory",
      defaultPath: root ?? undefined,
    });
    if (!picked) return;
    if (!root || !inside(root, picked)) {
      setModuleError(true);
      return;
    }
    setModuleError(false);
    const rel = normalizeFolder(relativePath(root, picked)) || ".";
    if (!(modulesMap && modulesMap[rel])) {
      setModulesMap({
        ...(modulesMap ?? {}),
        [rel]: { jdk: "", languageLevel: "", compilerOutput: "", testCompilerOutput: "", dependencies: [] },
      });
    }
    pickModule(rel);
  };

  const removeModule = () => {
    if (activeKey === "." || !modulesMap?.[activeKey]) return;
    const next = { ...modulesMap };
    delete next[activeKey];
    setModulesMap(next);
    pickModule(".");
  };

  const activeMod = modules.find((m) => m.key === activeKey) ?? modules[0];
  const activeFacet =
    selectedFacet !== null && facets[selectedFacet]?.module === activeKey ? facets[selectedFacet] : null;
  const customTestOutputSupported = activeKey === "." && activeMod?.buildTool === "custom";

  return (
    <div className={styles.page}>
      {moduleError && (
        <div role="status" className={styles.note}>
          <T>
            Module overrides only apply to a directory inside the opened project. To import an existing module from
            outside it, use Import Module from Existing Sources.
          </T>
        </div>
      )}
      <div className={clsx(styles.splitLayout, styles.modulesLayout)}>
        <div className={styles.sideList}>
          <div className={styles.tableToolbar}>
            <IconButton
              icon="plus"
              size="small"
              title="Add"
              onClick={(e) => {
                const r = e.currentTarget.getBoundingClientRect();
                showContextMenu({ x: r.left, y: r.bottom + 2 }, [
                  {
                    label: tx("New Module…"),
                    icon: "module",
                    run: () =>
                      void executeAction("project.newModule", {
                        directory: root && activeKey !== "." ? `${root}/${activeKey}` : root,
                        onCreated: async (dir: string, files: string[], jdk = "") => {
                          if (!root) return;
                          const next = withNewModule({ modules: modulesMap }, root, dir, jdk);
                          const build = moduleBuildFiles(root, dir, files);
                          if (build.maven) setMavenLinks([...new Set([...(mavenLinks ?? []), build.maven])]);
                          if (build.gradle) setGradleLinks([...new Set([...(gradleLinks ?? [root]), build.gradle])]);
                          setModulesMap(next.modules);
                          pickModule(normalizeFolder(relativePath(root, dir)));
                        },
                      }),
                  },
                  { label: tx("Add Module Overrides…"), icon: "module", run: () => void addModule() },
                  {
                    label: tx("Import Module from Existing Sources…"),
                    icon: "folder-open",
                    run: () => void executeAction("maven.importExternal"),
                  },
                  { kind: "separator" },
                  { kind: "header", label: tx("Framework") },
                  ...FACET_KINDS.map((kind) => ({
                    label: FACET_LABELS[kind],
                    icon: "file-config",
                    run: () => {
                      const existing = facets.findIndex((f) => f.kind === kind && f.module === activeKey);
                      if (existing >= 0) setSelectedFacet(existing);
                      else {
                        setFacets([...facets, newFacet(kind, activeKey)]);
                        setSelectedFacet(facets.length);
                      }
                    },
                  })),
                ]);
              }}
            />
            <IconButton
              icon="minus"
              size="small"
              title={activeFacet ? "Remove Facet" : "Remove Module Overrides"}
              disabled={!activeFacet && (activeKey === "." || !modulesMap?.[activeKey])}
              onClick={() => {
                if (activeFacet) {
                  setFacets(facets.filter((_, idx) => idx !== selectedFacet));
                  setSelectedFacet(null);
                } else removeModule();
              }}
            />
          </div>
          <div className={styles.sideItems}>
            {modules.map((m) => (
              <div key={m.key}>
                <button
                  type="button"
                  className={clsx(styles.sideItem, m.key === activeKey && !activeFacet && styles.sideItemActive)}
                  onClick={() => pickModule(m.key)}
                >
                  <Icon name="module" size={14} />
                  <span className={styles.sideItemLabel}>{m.name}</span>
                  <span className={styles.sideItemMeta}>{m.buildTool}</span>
                </button>
                {facets.map(
                  (facet, idx) =>
                    facet.module === m.key && (
                      <button
                        // oxlint-disable-next-line react/no-array-index-key -- facets can repeat; position is the identity
                        key={idx}
                        type="button"
                        className={clsx(
                          styles.sideItem,
                          styles.moduleFacet,
                          idx === selectedFacet && styles.sideItemActive,
                        )}
                        onClick={() => {
                          pickModule(m.key);
                          setSelectedFacet(idx);
                        }}
                      >
                        <Icon name="file-config" size={14} />
                        <span className={styles.sideItemLabel}>{tx(FACET_LABELS[facet.kind])}</span>
                      </button>
                    ),
                )}
              </div>
            ))}
          </div>
        </div>

        <div className={styles.detailPane}>
          {activeFacet ? (
            <FacetEditor
              moduleFixed
              current={activeFacet}
              updateCurrent={(patch) =>
                setFacets(facets.map((f, idx) => (idx === selectedFacet ? { ...f, ...patch } : f)))
              }
            />
          ) : (
            <>
              <div className={styles.psModuleHeader} role="tablist" aria-label={tx("Module settings")}>
                <span className={styles.psModuleTitle}>
                  <Icon name="module" size={14} />
                  {activeMod?.name ?? activeKey}
                </span>
                {activeKey !== "." && <span className={styles.badge}>{activeKey}</span>}
                <span className={styles.spacer} />
                <button
                  type="button"
                  role="tab"
                  className={styles.sectionTab}
                  aria-selected={subTab === "sources"}
                  onClick={() => setTabChoice({ tab: "sources", query })}
                >
                  <T>Sources</T>
                </button>
                <button
                  type="button"
                  role="tab"
                  className={styles.sectionTab}
                  aria-selected={subTab === "paths"}
                  onClick={() => setTabChoice({ tab: "paths", query })}
                >
                  <T>Paths</T>
                </button>
              </div>

              {subTab === "sources" && (
                <ModuleSourcesTab key={activeKey} moduleKey={activeKey} externalKeys={externalKeys} />
              )}

              {subTab === "paths" && (
                <Section title="Module SDK & Compiler Output">
                  {activeKey !== "." && (
                    <div className={styles.note}>
                      <T>
                        Per-module language levels and compiler output overrides are not supported yet. Configure them
                        in Maven or Gradle.
                      </T>
                    </div>
                  )}
                  <Row
                    label="Module SDK"
                    hint="JDK used by Run/Debug for this module. Maven and Gradle manage their own compiler JDK."
                  >
                    <SdkField
                      kind="jdk"
                      value={currentModuleCfg.jdk}
                      onChange={(jdk) => updateModuleCfg({ jdk })}
                      emptyLabel="Project SDK"
                      emptyDetail="inherit from Project"
                      directory
                      browseTitle="Select JDK Home Directory"
                      aria-label="Module SDK"
                    />
                  </Row>
                  <Row label="Language level" hint="Override the Java language level for this module.">
                    <Select
                      disabled={activeKey !== "."}
                      value={currentModuleCfg.languageLevel}
                      options={MODULE_JAVA_LEVEL_OPTIONS}
                      onChange={(v) => updateModuleCfg({ languageLevel: v as (typeof JAVA_LANGUAGE_LEVELS)[number] })}
                      aria-label="Module language level"
                    />
                  </Row>
                  <Row
                    label="Output path"
                    htmlFor={outId}
                    hint="Directory for production classes, relative to the project root and inside this module."
                  >
                    <span className={styles.pathRow}>
                      <Input
                        id={outId}
                        mono
                        className={styles.pathInput}
                        disabled={activeKey !== "."}
                        value={currentModuleCfg.compilerOutput}
                        placeholder={activeKey === "." ? "target/classes" : `${activeKey}/target/classes`}
                        onChange={(e) => updateModuleCfg({ compilerOutput: e.target.value })}
                      />
                      <IconButton
                        disabled={activeKey !== "."}
                        icon="folder-open"
                        size="small"
                        title="Browse…"
                        onClick={async () => {
                          const picked = await choosePath({
                            directory: true,
                            title: "Select Compiler Output Directory",
                            defaultPath: browseDefault(root, currentModuleCfg.compilerOutput),
                          });
                          if (picked)
                            updateModuleCfg({
                              compilerOutput: root && inside(root, picked) ? relativePath(root, picked) : picked,
                            });
                        }}
                      />
                    </span>
                  </Row>
                  <Row
                    label="Test output path"
                    htmlFor={testOutId}
                    hint={
                      customTestOutputSupported
                        ? "Directory for test classes when not managed by Maven or Gradle."
                        : "Custom test output paths are not supported yet. Maven and Gradle manage their own test output."
                    }
                  >
                    <span className={styles.pathRow}>
                      <Input
                        id={testOutId}
                        mono
                        className={styles.pathInput}
                        disabled={!customTestOutputSupported}
                        value={currentModuleCfg.testCompilerOutput}
                        placeholder="target/test-classes"
                        onChange={(e) => updateModuleCfg({ testCompilerOutput: e.target.value })}
                      />
                      <IconButton
                        disabled={!customTestOutputSupported}
                        icon="folder-open"
                        size="small"
                        title="Browse…"
                        onClick={async () => {
                          const picked = await choosePath({
                            directory: true,
                            title: "Select Test Output Directory",
                            defaultPath: browseDefault(root, currentModuleCfg.testCompilerOutput),
                          });
                          if (picked)
                            updateModuleCfg({
                              testCompilerOutput: root && inside(root, picked) ? relativePath(root, picked) : picked,
                            });
                        }}
                      />
                    </span>
                  </Row>
                </Section>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 3. Libraries Section

type LibraryRootKind = "classes" | "sources";

interface LibraryRootNode {
  key: string;
  label: string;
  icon: IconName;
  kind: LibraryRootKind;
  children?: LibraryRootNode[];
}

function LibraryRoots({
  library,
  onAttach,
  onRemove,
}: {
  library: ProjectLibraryValid;
  onAttach: (kind: LibraryRootKind, directory: boolean, title: string) => Promise<void>;
  onRemove: (kind: LibraryRootKind, path: string) => void;
}) {
  const [selectedRoot, setSelectedRoot] = useState<LibraryRootNode | null>(null);
  const selected = selectedRoot && library[selectedRoot.kind].includes(selectedRoot.label) ? selectedRoot : null;

  const groups: { kind: LibraryRootKind; label: string; icon: IconName }[] = [
    { kind: "classes", label: tx("Classes"), icon: "folder-compiled" },
    { kind: "sources", label: tx("Sources"), icon: "folder-source" },
  ];
  const roots = groups
    .filter(({ kind }) => library[kind].length > 0)
    .map(({ kind, label, icon }): LibraryRootNode => ({
      key: kind,
      kind,
      label,
      icon,
      children: library[kind].map((path) => ({
        key: `${kind}:${path}`,
        kind,
        label: path,
        icon: /\.(jar|zip)$/i.test(path) ? "file-archive" : "folder",
      })),
    }));

  return (
    <Row label="Library Roots" stacked>
      <div className={styles.tablePanel}>
        <Toolbar aria-label="Library Roots" className={styles.tableToolbar}>
          <IconButton
            icon="plus"
            size="small"
            title="Attach Library Root"
            aria-haspopup="menu"
            onClick={(e) => {
              const rect = e.currentTarget.getBoundingClientRect();
              showContextMenu({ x: rect.left, y: rect.bottom + 2 }, [
                {
                  label: tx("JAR or Directory…"),
                  icon: "file-archive",
                  run: () => void onAttach("classes", false, tx("JAR or Directory…")),
                },
                {
                  label: tx("Add Folder…"),
                  icon: "folder-open",
                  run: () => void onAttach("classes", true, "Select Classes Directory"),
                },
                {
                  label: tx("Attach Sources…"),
                  icon: "file-archive",
                  run: () => void onAttach("sources", false, "Select Source Archive"),
                },
                {
                  label: tx("Attach Source Folder…"),
                  icon: "folder-source",
                  run: () => void onAttach("sources", true, "Select Source Directory"),
                },
              ]);
            }}
          />
          <IconButton
            icon="minus"
            size="small"
            title="Remove Library Root"
            disabled={!selected}
            onClick={() => {
              if (!selected) return;
              onRemove(selected.kind, selected.label);
              setSelectedRoot(null);
            }}
          />
        </Toolbar>
        <Tree
          roots={roots}
          getKey={(node) => node.key}
          getLabel={(node) => node.label}
          getChildren={(node) => node.children}
          isExpandable={(node) => !!node.children}
          getIcon={(node) => node.icon}
          defaultExpanded={["classes", "sources"]}
          multiSelect={false}
          horizontalScroll
          onSelectionChange={(_, lead) => setSelectedRoot(lead && !lead.children ? lead : null)}
          aria-label="Library Roots"
          className={styles.libraryRootsTree}
          empty={<T>None</T>}
        />
      </div>
      <div className={styles.libraryRootNotes}>
        <div>
          <T>
            Binary JAR archives support Java code assistance and Run/Debug. Class folders are used by Run/Debug only.
          </T>
        </div>
        <div>
          <T>Source archives (-sources.jar, .zip) or folders used for Go to Declaration.</T>
        </div>
      </div>
    </Row>
  );
}

function LibrariesSection() {
  const root = useProject((s) => s.project?.root ?? null);
  const [rawLibs, setRawLibs] = useProjectSetting<ProjectLibraryValid[] | undefined>("projectStructure.libraries");
  const libs = rawLibs ?? [];
  const [selectedIdx, setSelectedIdx] = useState<number>(0);
  const [detectedGroups, setDetectedGroups] = useState<LibraryGroup[]>([]);
  const nameId = useId();

  useEffect(() => {
    if (!root || !isTauri()) return;
    let live = true;
    const request = nextRequestId();
    const channel = new Channel<LibraryGroup[]>();
    let collected: LibraryGroup[] = [];
    channel.onmessage = (groups) => {
      collected = mergeLibraryGroups([...collected, ...groups]);
      if (live) setDetectedGroups(collected);
    };
    call(commands.sdkProjectLibraries(request, channel))
      .then((groups) => {
        collected = groups;
        if (live) setDetectedGroups(groups);
      })
      .catch(() => {});
    return () => {
      live = false;
      void commands.cancelRequest(request).catch(() => {});
    };
  }, [root, libs.length]);

  const activeIdx = selectedIdx >= 0 && selectedIdx < libs.length ? selectedIdx : libs.length > 0 ? 0 : -1;
  const current = activeIdx >= 0 ? libs[activeIdx]! : null;

  const updateCurrent = (patch: Partial<ProjectLibraryValid>) => {
    if (!current || activeIdx < 0) return;
    const next = [...libs];
    next[activeIdx] = { ...current, ...patch };
    setRawLibs(next);
  };

  /** The chosen roots, relative to the project when inside it. */
  const chooseRoots = async (directory: boolean, allowDirectory: boolean, title: string) =>
    (await choosePaths({ directory, allowDirectory, title, defaultPath: root ?? undefined })).map((picked) =>
      root && inside(root, picked) ? relativePath(root, picked) : picked,
    );

  /** One library holding every chosen JAR or folder, named after the first. */
  const addLibrary = async (directory: boolean) => {
    const picked = await chooseRoots(
      directory,
      !directory,
      directory ? tx("Select Classes Directory") : tx("JAR or Directory…"),
    );
    if (!picked.length) return;
    const baseName =
      picked[0]!
        .split(/[\\/]/)
        .pop()
        ?.replace(/\.jar$/i, "") || "Library";
    const created: ProjectLibraryValid = {
      name: baseName,
      classes: [...new Set(picked)],
      sources: [],
      javadocs: [],
      scope: "compile",
    };
    const next = [...libs, created];
    setRawLibs(next);
    setSelectedIdx(next.length - 1);
  };

  /** IDEA's Copy: a duplicate named "<name> (copy)", selected for editing. */
  const copySelectedLibrary = () => {
    if (!current) return;
    const names = new Set(libs.map((l) => l.name));
    let name = tx`${current.name} (copy)`;
    for (let n = 2; names.has(name); n++) name = tx`${current.name} (copy ${n})`;
    const next = [...libs, { ...current, name }];
    setRawLibs(next);
    setSelectedIdx(next.length - 1);
  };

  const removeSelectedLibrary = () => {
    if (activeIdx < 0) return;
    const next = libs.filter((_, idx) => idx !== activeIdx);
    setRawLibs(next);
    setSelectedIdx(Math.max(0, activeIdx - 1));
  };

  const appendPath = async (field: LibraryRootKind, directory: boolean, title: string) => {
    if (!current) return;
    const picked = await chooseRoots(directory, field === "classes" && !directory, title);
    const added = picked.filter((rel, i) => !current[field].includes(rel) && picked.indexOf(rel) === i);
    if (added.length) updateCurrent({ [field]: [...current[field], ...added] });
  };

  return (
    <div className={styles.page}>
      <div className={clsx(styles.splitLayout, styles.librariesLayout)}>
        <div className={styles.sideList}>
          <div className={styles.tableToolbar}>
            <IconButton
              icon="plus"
              size="small"
              title="New Project Library"
              onClick={(e) => {
                const r = e.currentTarget.getBoundingClientRect();
                showContextMenu({ x: r.left, y: r.bottom + 2 }, [
                  { label: tx("JAR or Directory…"), icon: "file-archive", run: () => void addLibrary(false) },
                  { label: tx("Classes Folder…"), icon: "folder-open", run: () => void addLibrary(true) },
                ]);
              }}
            />
            <IconButton
              icon="minus"
              size="small"
              title="Remove Library"
              disabled={activeIdx < 0}
              onClick={removeSelectedLibrary}
            />
            <IconButton
              icon="copy"
              size="small"
              title="Copy Library"
              disabled={activeIdx < 0}
              onClick={copySelectedLibrary}
            />
          </div>
          <div className={styles.sideItems}>
            {libs.length === 0 && (
              <div className={styles.empty}>
                <T>No project libraries added.</T>
              </div>
            )}
            {libs.map((lib, idx) => (
              <button
                // oxlint-disable-next-line react/no-array-index-key -- library names can repeat; position is the identity
                key={idx}
                type="button"
                className={clsx(styles.sideItem, idx === activeIdx && styles.sideItemActive)}
                onClick={() => setSelectedIdx(idx)}
              >
                <Icon name="folder-library" size={14} />
                <span className={styles.sideItemLabel}>{lib.name}</span>
                <span className={styles.sideItemMeta}>{lib.scope}</span>
              </button>
            ))}
          </div>
        </div>

        <div className={styles.detailPane}>
          {current ? (
            <Section title="Library Details">
              <Row label="Name" htmlFor={nameId}>
                <Input id={nameId} value={current.name} onChange={(e) => updateCurrent({ name: e.target.value })} />
              </Row>
              <Row label="Scope" hint="Scope controls Run/Debug only. JARs are also available to Java code assistance.">
                <Select
                  value={current.scope}
                  options={SCOPE_OPTIONS}
                  onChange={(v) => updateCurrent({ scope: v as DependencyScopeValid })}
                  aria-label="Library scope"
                />
              </Row>
              <LibraryRoots
                key={`${libs.length}:${activeIdx}`}
                library={current}
                onAttach={appendPath}
                onRemove={(kind, path) => updateCurrent({ [kind]: current[kind].filter((entry) => entry !== path) })}
              />
            </Section>
          ) : (
            <Section title="Project Libraries">
              <div className={styles.note}>
                <T>
                  Add JARs for Java code assistance and Run/Debug, or class directories for Run/Debug only. Libraries
                  are listed under External Libraries.
                </T>
              </div>
            </Section>
          )}

          {detectedGroups.length > 0 && (
            <Section title="Resolved Build & SDK Libraries">
              <div className={styles.entryList}>
                {detectedGroups.map((g) => (
                  <div key={`${g.kind}-${g.name}`} className={styles.entryRow}>
                    <Icon name="folder-library" size={14} />
                    <span className={styles.rootPath}>{g.name}</span>
                    <span className={styles.badge}>{g.kind}</span>
                  </div>
                ))}
              </div>
            </Section>
          )}
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 4. Facets Section (Web, Spring, JPA)

function FacetEditor({
  current,
  updateCurrent,
  moduleFixed = false,
}: {
  current: FacetConfigValid;
  updateCurrent: (patch: Partial<FacetConfigValid>) => void;
  moduleFixed?: boolean;
}) {
  const root = useProject((s) => s.project?.root ?? null);
  const moduleRoot =
    !root || !current.module || current.module === "."
      ? root
      : isAbsolutePath(current.module)
        ? current.module
        : `${root}/${current.module}`;
  const descId = useId();
  const webRootId = useId();
  return (
    <Section title="Facet Configuration">
      <Row label="Framework">
        <Select
          value={current.kind}
          options={FACET_KIND_OPTIONS}
          onChange={(v) => updateCurrent(newFacet(v as FacetKind, current.module))}
          aria-label="Facet framework"
        />
      </Row>
      <Row label="Module" hint="Module path ('.' for the root module).">
        <Input
          mono
          value={current.module}
          aria-label="Facet module"
          readOnly={moduleFixed}
          onChange={(e) => updateCurrent({ module: e.target.value })}
        />
      </Row>
      <Row
        label="Deployment descriptor"
        htmlFor={descId}
        hint="Path to web.xml, persistence.xml, or Spring configuration file."
      >
        <span className={styles.pathRow}>
          <Input
            id={descId}
            mono
            className={styles.pathInput}
            value={current.descriptor}
            onChange={(e) => updateCurrent({ descriptor: e.target.value })}
          />
          <IconButton
            icon="folder-open"
            size="small"
            title="Browse…"
            onClick={async () => {
              const picked = await choosePath({
                directory: false,
                title: "Select Deployment Descriptor",
                defaultPath: browseDefault(moduleRoot, current.descriptor),
              });
              if (picked)
                updateCurrent({
                  descriptor: moduleRoot && inside(moduleRoot, picked) ? relativePath(moduleRoot, picked) : picked,
                });
            }}
          />
        </span>
      </Row>
      {current.kind === "web" && (
        <Row
          label="Deployment descriptor version"
          hint="Creates a missing web.xml on Apply. Existing deployment descriptors are preserved."
        >
          <Select
            value={current.descriptorVersion ?? ""}
            options={[
              { value: "", label: "Use existing descriptor" },
              ...WEB_DESCRIPTOR_VERSIONS.map((value) => ({ value, label: value })),
            ]}
            onChange={(descriptorVersion) => updateCurrent({ descriptorVersion })}
            aria-label="Deployment descriptor version"
          />
        </Row>
      )}
      {current.kind === "web" && (
        <Row
          label="Web resource directory"
          htmlFor={webRootId}
          hint="Directory containing web resources and WEB-INF/lib jars (automatically indexed by jdtls)."
        >
          <span className={styles.pathRow}>
            <Input
              id={webRootId}
              mono
              className={styles.pathInput}
              value={current.webRoot}
              placeholder="./web"
              onChange={(e) => updateCurrent({ webRoot: e.target.value })}
            />
            <IconButton
              icon="folder-open"
              size="small"
              title="Browse…"
              onClick={async () => {
                const picked = await choosePath({
                  directory: true,
                  title: "Select Web Resource Directory",
                  defaultPath: browseDefault(moduleRoot, current.webRoot),
                });
                if (picked)
                  updateCurrent({
                    webRoot: moduleRoot && inside(moduleRoot, picked) ? relativePath(moduleRoot, picked) : picked,
                  });
              }}
            />
          </span>
        </Row>
      )}
    </Section>
  );
}

function FacetsSection() {
  const root = useProject((s) => s.project?.root ?? null);
  const model = useBuildModelData(root);
  const [rawFacets, setRawFacets] = useProjectSetting<FacetConfigValid[] | undefined>("projectStructure.facets");
  const facets = rawFacets ?? [];
  const [selectedIdx, setSelectedIdx] = useState<number>(0);

  const detectedSummary = useMemo(() => {
    const items: Array<{ kind: string; module: string; detail: string }> = [];
    for (const p of model?.maven?.projects ?? []) {
      const mod = p.dir || ".";
      if (p.packaging === "war") {
        items.push({ kind: "Web", module: mod, detail: "Maven WAR packaging" });
      }
      if (p.dependencies.some((d) => d.groupId.includes("spring"))) {
        items.push({ kind: "Spring", module: mod, detail: "Spring dependencies in pom.xml" });
      }
      if (p.dependencies.some((d) => d.artifactId.includes("persistence") || d.artifactId.includes("hibernate"))) {
        items.push({ kind: "JPA", module: mod, detail: "JPA / Hibernate dependencies in pom.xml" });
      }
    }
    return items;
  }, [model]);

  const activeIdx = selectedIdx >= 0 && selectedIdx < facets.length ? selectedIdx : facets.length > 0 ? 0 : -1;
  const current = activeIdx >= 0 ? facets[activeIdx]! : null;

  const updateCurrent = (patch: Partial<FacetConfigValid>) => {
    if (!current || activeIdx < 0) return;
    const next = [...facets];
    next[activeIdx] = { ...current, ...patch };
    setRawFacets(next);
  };

  const addFacet = (kind: FacetKind) => {
    const created = newFacet(kind);
    const next = [...facets, created];
    setRawFacets(next);
    setSelectedIdx(next.length - 1);
  };

  const removeFacet = () => {
    if (activeIdx < 0) return;
    const next = facets.filter((_, idx) => idx !== activeIdx);
    setRawFacets(next);
    setSelectedIdx(Math.max(0, activeIdx - 1));
  };

  return (
    <div className={styles.page}>
      <div className={styles.splitLayout}>
        <div className={styles.sideList}>
          <div className={styles.tableToolbar}>
            <IconButton
              icon="plus"
              size="small"
              title="Add Facet"
              onClick={(e) => {
                const r = e.currentTarget.getBoundingClientRect();
                showContextMenu(
                  { x: r.left, y: r.bottom + 2 },
                  FACET_KINDS.map((kind) => ({
                    label: FACET_LABELS[kind],
                    icon: "file-config",
                    run: () => addFacet(kind),
                  })),
                );
              }}
            />
            <span className={styles.spacer} />
            <IconButton icon="minus" size="small" title="Remove Facet" disabled={activeIdx < 0} onClick={removeFacet} />
          </div>
          <div className={styles.sideItems}>
            {facets.length === 0 && (
              <div className={styles.empty}>
                <T>No custom facets configured.</T>
              </div>
            )}
            {facets.map((f, idx) => (
              <button
                // oxlint-disable-next-line react/no-array-index-key -- facets can repeat; position is the identity
                key={idx}
                type="button"
                className={clsx(styles.sideItem, idx === activeIdx && styles.sideItemActive)}
                onClick={() => setSelectedIdx(idx)}
              >
                <Icon name="file-config" size={14} />
                <span className={styles.sideItemLabel}>{tx(FACET_LABELS[f.kind])}</span>
                <span className={styles.sideItemMeta}>{f.module}</span>
              </button>
            ))}
          </div>
        </div>

        <div className={styles.detailPane}>
          {current ? (
            <FacetEditor current={current} updateCurrent={updateCurrent} />
          ) : (
            <Section title="Framework Facets">
              <div className={styles.note}>
                <T>
                  Facets describe the frameworks (Web, Spring, JPA) used by a module. Adding a Web facet also registers
                  its WEB-INF/lib/*.jar archives with the Java language server.
                </T>
              </div>
            </Section>
          )}

          {detectedSummary.length > 0 && (
            <Section title="Auto-detected from Build">
              <div className={styles.entryList}>
                {detectedSummary.map((d, i) => (
                  // oxlint-disable-next-line react/no-array-index-key -- detected entries can repeat; position is the identity
                  <div key={i} className={styles.entryRow}>
                    <Icon name="check" size={14} />
                    <span className={styles.rootPath}>
                      {d.kind} ({d.module})
                    </span>
                    <span className={styles.badge}>{d.detail}</span>
                  </div>
                ))}
              </div>
            </Section>
          )}
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 5. Artifacts Section (JAR, WAR, Exploded WAR)

function ArtifactsSection() {
  const root = useProject((s) => s.project?.root ?? null);
  const projectName = useProject((s) => s.project?.name ?? "app");
  const [rawArtifacts, setRawArtifacts] = useProjectSetting<ArtifactConfigValid[] | undefined>(
    "projectStructure.artifacts",
  );
  const [libraries] = useProjectSetting<ProjectLibraryValid[] | undefined>("projectStructure.libraries");
  const artifacts = rawArtifacts ?? [];
  const [selectedIdx, setSelectedIdx] = useState<number>(0);
  const [webArtifacts, setWebArtifacts] = useState<WebArtifact[]>([]);
  // Maven and Gradle package their own archives; the IDE builds these only without a build tool
  // (Build › Build Artifacts, and Tomcat's "Deploy at the server startup").
  const model = useBuildModelData(root);
  const byBuildTool = !!model && (!!model.maven || (model.gradle?.length ?? 0) > 0);
  const nameId = useId();
  const outId = useId();
  const mainClassId = useId();

  useEffect(() => {
    if (!root || !isTauri()) return;
    let live = true;
    call(commands.runTomcatArtifacts())
      // Artifacts the IDE builds itself are the ones this page configures.
      .then((list) => live && setWebArtifacts(list.filter((a) => a.tool !== "project")))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [root]);

  const activeIdx = selectedIdx >= 0 && selectedIdx < artifacts.length ? selectedIdx : artifacts.length > 0 ? 0 : -1;
  const current = activeIdx >= 0 ? artifacts[activeIdx]! : null;

  const updateCurrent = (patch: Partial<ArtifactConfigValid>) => {
    if (!current || activeIdx < 0) return;
    const next = [...artifacts];
    next[activeIdx] = { ...current, ...patch };
    setRawArtifacts(next);
  };

  const addArtifact = (kind: ArtifactKindValid) => {
    const base = projectName || "app";
    const suffix = kind === "jar" ? "jar" : kind === "war" ? "war" : "war exploded";
    const created: ArtifactConfigValid = {
      name: `${base}:${suffix}`,
      kind,
      module: ".",
      outputDirectory: `out/artifacts/${base}_${suffix.replace(/\s+/g, "_")}`,
      mainClass: "",
      includeLibraries: (libraries ?? []).map((l) => l.name),
    };
    const next = [...artifacts, created];
    setRawArtifacts(next);
    setSelectedIdx(next.length - 1);
  };

  const removeArtifact = () => {
    if (activeIdx < 0) return;
    const next = artifacts.filter((_, idx) => idx !== activeIdx);
    setRawArtifacts(next);
    setSelectedIdx(Math.max(0, activeIdx - 1));
  };

  return (
    <div className={styles.page}>
      {byBuildTool && (
        <div className={styles.note}>
          <T>This project is built by Maven or Gradle: build and deploy the artifacts they define.</T>
        </div>
      )}
      <fieldset disabled={byBuildTool} className={styles.pendingFeature}>
        <div className={styles.splitLayout}>
          <div className={styles.sideList}>
            <div className={styles.tableToolbar}>
              <Button size="small" variant="ghost" icon="plus" onClick={() => addArtifact("jar")}>
                <T>JAR</T>
              </Button>
              <Button size="small" variant="ghost" icon="plus" onClick={() => addArtifact("warExploded")}>
                <T>WAR Exploded</T>
              </Button>
              <Button size="small" variant="ghost" icon="plus" onClick={() => addArtifact("war")}>
                <T>WAR</T>
              </Button>
              <span className={styles.spacer} />
              <IconButton
                icon="minus"
                size="small"
                title="Remove Artifact"
                disabled={activeIdx < 0}
                onClick={removeArtifact}
              />
            </div>
            <div className={styles.sideItems}>
              {artifacts.length === 0 && (
                <div className={styles.empty}>
                  <T>No custom artifacts configured.</T>
                </div>
              )}
              {artifacts.map((a, idx) => (
                <button
                  // oxlint-disable-next-line react/no-array-index-key -- artifact names can repeat; position is the identity
                  key={idx}
                  type="button"
                  className={clsx(styles.sideItem, idx === activeIdx && styles.sideItemActive)}
                  onClick={() => setSelectedIdx(idx)}
                >
                  <Icon name="file-archive" size={14} />
                  <span className={styles.sideItemLabel}>{a.name}</span>
                  <span className={styles.sideItemMeta}>{a.kind}</span>
                </button>
              ))}
            </div>
          </div>

          <div className={styles.detailPane}>
            {current ? (
              <Section title="Artifact Settings">
                <Row label="Name" htmlFor={nameId}>
                  <Input id={nameId} value={current.name} onChange={(e) => updateCurrent({ name: e.target.value })} />
                </Row>
                <Row label="Type">
                  <Select
                    value={current.kind}
                    options={ARTIFACT_KIND_OPTIONS}
                    onChange={(v) => updateCurrent({ kind: v as ArtifactKindValid })}
                    aria-label="Artifact type"
                  />
                </Row>
                <Row label="Module">
                  <Input
                    mono
                    value={current.module}
                    aria-label="Artifact module"
                    onChange={(e) => updateCurrent({ module: e.target.value })}
                  />
                </Row>
                <Row label="Output directory" htmlFor={outId}>
                  <span className={styles.pathRow}>
                    <Input
                      id={outId}
                      mono
                      className={styles.pathInput}
                      value={current.outputDirectory}
                      onChange={(e) => updateCurrent({ outputDirectory: e.target.value })}
                    />
                    <IconButton
                      icon="folder-open"
                      size="small"
                      title="Browse…"
                      onClick={async () => {
                        const picked = await choosePath({
                          directory: true,
                          title: "Select Artifact Output Directory",
                          defaultPath: root ?? undefined,
                        });
                        if (picked)
                          updateCurrent({
                            outputDirectory: root && inside(root, picked) ? relativePath(root, picked) : picked,
                          });
                      }}
                    />
                  </span>
                </Row>
                {current.kind === "jar" && (
                  <>
                    <Row
                      label="Main class"
                      htmlFor={mainClassId}
                      hint="Entry-point class written to META-INF/MANIFEST.MF."
                    >
                      <Input
                        id={mainClassId}
                        mono
                        value={current.mainClass}
                        placeholder="com.example.Main"
                        onChange={(e) => updateCurrent({ mainClass: e.target.value })}
                      />
                    </Row>
                    <Row
                      label="JAR files from libraries"
                      hint={
                        current.extractLibraries
                          ? "Library classes and resources are unpacked into the target JAR (self-contained)."
                          : "Library JARs are copied next to the output JAR and linked via MANIFEST.MF Class-Path."
                      }
                    >
                      <Select
                        value={current.extractLibraries ? "extract" : "copy"}
                        options={JAR_LIBRARY_MODE_OPTIONS}
                        onChange={(v) => updateCurrent({ extractLibraries: v === "extract" })}
                        aria-label="JAR files from libraries"
                      />
                    </Row>
                  </>
                )}
                {(libraries ?? []).length > 0 && (
                  <Row label="Included libraries" stacked hint="Project libraries packaged into the artifact.">
                    <div className={styles.entryList}>
                      {(libraries ?? []).map((lib) => {
                        const included = current.includeLibraries.includes(lib.name);
                        return (
                          <Checkbox
                            key={lib.name}
                            checked={included}
                            label={lib.name}
                            onChange={(checked) => {
                              const next = checked
                                ? [...current.includeLibraries, lib.name]
                                : current.includeLibraries.filter((n) => n !== lib.name);
                              updateCurrent({ includeLibraries: next });
                            }}
                          />
                        );
                      })}
                    </div>
                  </Row>
                )}
              </Section>
            ) : (
              <Section title="Packaging Artifacts">
                <div className={styles.note}>
                  <T>Configure JAR, WAR, or exploded WAR artifacts for packaging and application server deployment.</T>
                </div>
              </Section>
            )}

            {webArtifacts.length > 0 && (
              <Section title="Detected Build Web Artifacts">
                <div className={styles.entryList}>
                  {webArtifacts.map((w) => (
                    <div key={w.id} className={styles.entryRow}>
                      <Icon name="file-archive" size={14} />
                      <span className={styles.rootPath}>
                        {w.name} ({w.module || "."})
                      </span>
                      <span className={styles.badge}>{w.tool}</span>
                    </div>
                  ))}
                </div>
              </Section>
            )}
          </div>
        </div>
      </fieldset>
    </div>
  );
}

// ---------------------------------------------------------------------------
// 6. SDKs Section (IDEA 3-Column Master-Detail: SDK List | Selected SDK Details)

function SdksSection() {
  const registry = useSdkRegistry();
  const update = useSdkUpdate();
  const form = useSettingsForm();
  const homeId = useId();
  const [downloading, setDownloading] = useState(false);
  const [selectedKey, setSelectedKey] = useState("");
  const [addError, setAddError] = useState<string | null>(null);
  const [probing, setProbing] = useState(false);

  useEffect(() => {
    for (const kind of SDK_KINDS) void detectSdks(kind);
  }, []);

  const rows = SDK_KINDS.flatMap((kind) =>
    registry.list(kind).map((sdk) => ({
      ...sdk,
      key: `${kind}:${sdk.path}`,
      kind,
      kindLabel: SDK_TYPES[kind].name,
      added: registry.added(kind, sdk.path),
    })),
  );
  const activeSdk = rows.find((r) => r.key === selectedKey) ?? rows[0];
  const setting = SDK_TYPES[activeSdk?.kind ?? "jdk"].key;
  const current = String(form.useValue(setting) ?? "");

  const pick = async (kind: ManagedSdk, previous?: string) => {
    setAddError(null);
    const { title, directory, name } = SDK_TYPES[kind];
    const picked = await choosePath({ directory, title: tx(title), defaultPath: previous, keepLinks: true });
    if (!picked) return;
    setProbing(true);
    try {
      const sdk = await inspectSdk(kind, picked);
      if (!sdk) {
        setAddError(
          kind === "jdk"
            ? tx`The selected directory is not a valid home for JDK: ${tildify(picked)}`
            : tx`No valid ${name} installation found at ${tildify(picked)}.`,
        );
        return;
      }
      update(kind, sdk, previous);
      if (previous && sameSdkPath(current, previous)) form.set(setting, sdk.path);
      setSelectedKey(`${kind}:${sdk.path}`);
    } catch (e) {
      setAddError(e instanceof Error ? e.message : String(e));
    } finally {
      setProbing(false);
    }
  };

  const remove = () => {
    if (!activeSdk?.added) return;
    update(activeSdk.kind, null, activeSdk.path);
    if (sameSdkPath(current, activeSdk.path)) form.set(setting, activeSdk.kind === "typeScript" ? "auto" : "");
    setSelectedKey("");
    setAddError(null);
  };

  return (
    <div className={styles.page}>
      <div className={clsx(styles.splitLayout, styles.sdkLayout)}>
        <div className={styles.sideList}>
          <div className={styles.tableToolbar}>
            <IconButton
              icon="plus"
              size="small"
              title="Add SDK"
              disabled={probing}
              onClick={(e) => {
                const r = e.currentTarget.getBoundingClientRect();
                showContextMenu({ x: r.left, y: r.bottom + 2 }, [
                  { label: tx("Download JDK…"), icon: "download", run: () => setDownloading(true) },
                  ...SDK_KINDS.map((kind) => ({
                    label: kind === "jdk" ? tx("Add JDK from Disk…") : tx`Add ${SDK_TYPES[kind].name} from Disk…`,
                    icon: "folder-open" as const,
                    run: () => void pick(kind),
                  })),
                ]);
              }}
            />
            <IconButton
              icon="minus"
              size="small"
              title="Remove SDK"
              disabled={probing || !activeSdk?.added}
              onClick={remove}
            />
            <IconButton
              icon="edit"
              size="small"
              title="Edit SDK…"
              disabled={probing || !activeSdk?.added}
              onClick={() => activeSdk && void pick(activeSdk.kind, activeSdk.path)}
            />
            <span className={styles.spacer} />
            <IconButton
              icon="refresh"
              size="small"
              title="Detect again"
              onClick={() => SDK_KINDS.forEach((kind) => void detectSdks(kind, true))}
            />
          </div>
          {addError && (
            <div className={styles.error} role="alert">
              {addError}
            </div>
          )}
          <div className={styles.sideItems} role="listbox" aria-label={tx("SDKs")}>
            {rows.length === 0 && (
              <div className={styles.empty}>
                <T>No SDK installations detected yet.</T>
              </div>
            )}
            {rows.map((r) => (
              <button
                key={r.key}
                type="button"
                role="option"
                aria-selected={activeSdk?.key === r.key}
                title={`${r.name}\n${tildify(r.path)}`}
                className={clsx(styles.sideItem, activeSdk?.key === r.key && styles.sideItemActive)}
                onClick={() => setSelectedKey(r.key)}
              >
                <Icon name="settings" size={14} />
                <span className={styles.sideItemLabel}>{r.name}</span>
                <span className={styles.badge}>{r.kindLabel}</span>
              </button>
            ))}
          </div>
        </div>

        <div className={styles.detailPane}>
          {activeSdk && (
            <Section title="SDK Details">
              <dl className={styles.sdkProperties}>
                <dt>
                  <T>Name</T>
                </dt>
                <dd className={styles.sdkName}>{activeSdk.name}</dd>
                <dt>
                  <T>Type</T>
                </dt>
                <dd>{activeSdk.kindLabel}</dd>
                <dt>
                  <T>Version</T>
                </dt>
                <dd className={styles.versionCell}>{activeSdk.version || "—"}</dd>
                <dt>
                  <label htmlFor={homeId}>
                    <T>SDK home path</T>
                  </label>
                </dt>
                <dd>
                  <Input
                    id={homeId}
                    className={styles.sdkHome}
                    readOnly
                    value={tildify(activeSdk.path)}
                    title={activeSdk.path}
                  />
                </dd>
              </dl>
              <Button
                className={styles.sdkAction}
                size="small"
                variant="secondary"
                disabled={sameSdkPath(current, activeSdk.path)}
                onClick={() => form.set(setting, activeSdk.path)}
              >
                <T>Use as Project SDK</T>
              </Button>
            </Section>
          )}
        </div>
      </div>
      {downloading && (
        <DownloadJdkDialog
          onClose={() => setDownloading(false)}
          onDownloaded={(sdk) => {
            setDownloading(false);
            form.set(SDK_TYPES.jdk.key, sdk.path);
          }}
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Exported Pages

interface StructureNavItem {
  id: ProjectStructureSection;
  label: string;
  icon: IconName;
  searchLabels: readonly string[];
}

const NAV_GROUPS: Array<{
  title: string;
  items: StructureNavItem[];
}> = [
  {
    title: "Project Settings",
    items: [
      {
        id: "project",
        label: "Project",
        icon: "toolwindow-project",
        searchLabels: [
          "Project name",
          "Project SDK",
          "SDK",
          "Language level",
          "Compiler output",
          "Language Server",
          "JDK",
        ],
      },
      {
        id: "modules",
        label: "Modules",
        icon: "module-outline",
        searchLabels: [
          ...MODULE_SEARCH_LABELS.sources,
          ...MODULE_SEARCH_LABELS.paths,
          "Import Module from Existing Sources…",
        ],
      },
      {
        id: "dependencies",
        label: "Dependencies",
        icon: "hierarchy",
        searchLabels: ["Project Dependencies", "Add Project…"],
      },
      {
        id: "libraries",
        label: "Libraries",
        icon: "library-outline",
        searchLabels: ["Library Details", "Resolved Build & SDK Libraries", "Classes", "Sources", "Scope", "JAR"],
      },
      {
        id: "facets",
        label: "Facets",
        icon: "layers",
        searchLabels: [
          "Framework Facets",
          "Framework",
          "Web",
          "Spring",
          "JPA",
          "Deployment descriptor",
          "Web resource directory",
        ],
      },
      {
        id: "artifacts",
        label: "Artifacts",
        icon: "artifact",
        searchLabels: [
          "Packaging Artifacts",
          "JAR",
          "WAR",
          "WAR Exploded",
          "Output directory",
          "Main class",
          "JAR files from libraries",
          "Extract to the target JAR",
          "Copy to the output directory and link via manifest",
          "Included libraries",
        ],
      },
    ],
  },
  {
    title: "Platform Settings",
    items: [
      {
        id: "sdks",
        label: "SDKs",
        icon: "settings",
        searchLabels: [
          ...SDK_KINDS.map((kind) => SDK_TYPES[kind].name),
          "Edit SDK…",
          "SDK home path",
          "Use as Project SDK",
          "Download JDK…",
          "Detect again",
        ],
      },
    ],
  },
];

const NAV_ITEMS = NAV_GROUPS.flatMap((g) => g.items);

function matchingStructureSections(query: string): StructureNavItem[] {
  const terms = queryTerms(query);
  return terms.length
    ? NAV_ITEMS.filter(({ label, searchLabels }) => matchesTerms([label, ...searchLabels], terms))
    : NAV_ITEMS;
}

export function ProjectStructureDialog() {
  const open = useSettingsDialog((s) => s.projectStructureOpen);
  if (!open) return null;
  return <ProjectStructureDialogInner />;
}

function ProjectStructureStatus() {
  const error = useSettingsDialog((s) => s.error);
  return (
    <span className={styles.psFooterStatus} role="status">
      {error && (
        <span className={styles.psFooterError}>
          <Icon name="error" size={14} /> {tx`Could not save: ${error}`}
        </span>
      )}
    </span>
  );
}

function ProjectStructureDialogInner() {
  const {
    projectStructureSection: section,
    projectStructureQuery: query,
    staged,
    stagedExternal,
    base,
    globalBase,
    saving,
  } = useSettingsDialog();
  const hasProject = useProject((s) => !!s.project);
  const scope = hasProject ? "project" : "global";
  const pageId = "projectStructure";
  const ctx = useMemo(() => ({ pageId, scope, searchQuery: query }) as const, [scope, query]);
  const form = useSettingsFormFor(pageId, scope);
  const pending = useMemo(
    () => pendingChanges({ base, globalBase, staged }).length > 0 || Object.keys(stagedExternal).length > 0,
    [base, globalBase, staged, stagedExternal],
  );

  const activeGroup = NAV_GROUPS.find((g) => g.items.some((i) => i.id === section)) ?? NAV_GROUPS[0]!;
  const activeItem = activeGroup.items.find((i) => i.id === section) ?? activeGroup.items[0]!;
  const visible = matchingStructureSections(query);
  const visibleIds = new Set(visible.map((item) => item.id));

  const onQuery = (value: string) => {
    const next = matchingStructureSections(value);
    const title = value.trim().toLowerCase();
    const named = next.find((item) => [item.label, tx(item.label)].some((label) => label.toLowerCase() === title));
    const selected = named ?? next.find((item) => item.id === section) ?? next[0];
    useSettingsDialog.setState({ projectStructureQuery: value, projectStructureSection: selected?.id ?? section });
  };

  const ok = async () => {
    if (await applySettings()) closeProjectStructure();
  };

  const buttons: DialogButton[] = [
    { label: "OK", role: "default", disabled: saving, onClick: () => void ok() },
    { label: "Cancel", role: "cancel", onClick: closeProjectStructure },
    { label: "Apply", disabled: !pending || saving, onClick: () => void applySettings() },
  ];

  const onNavKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape" && query) {
      e.preventDefault();
      e.stopPropagation();
      onQuery("");
      return;
    }
    if ((e.key !== "ArrowDown" && e.key !== "ArrowUp") || e.altKey || e.metaKey || e.ctrlKey) return;
    if (!visible.length) return;
    e.preventDefault();
    const idx = visible.findIndex((item) => item.id === section);
    const nextIdx = e.key === "ArrowDown" ? Math.min(visible.length - 1, idx + 1) : Math.max(0, idx - 1);
    const next = visible[nextIdx]!;
    selectProjectStructureSection(next.id);
    if (e.target instanceof HTMLElement && e.target.closest("[data-section]")) {
      e.currentTarget.querySelector<HTMLButtonElement>("button[data-section='" + next.id + "']")?.focus();
    }
  };

  return (
    <Dialog
      open
      onClose={closeProjectStructure}
      title={tx("Project Structure")}
      width={1040}
      resizable="both"
      minWidth={760}
      minHeight={480}
      className={styles.psDialog}
      footerStart={<ProjectStructureStatus />}
      buttons={buttons}
    >
      <PageContext.Provider value={ctx}>
        <SettingsFormContext.Provider value={form}>
          <SplitGroup
            id="project-structure-layout"
            orientation="horizontal"
            className={styles.psDialogLayout}
            storageKey="openidea.projectStructure.layout"
          >
            <SplitPanel id="project-structure-sections" defaultSize="15%" minSize="152px" maxSize="45%">
              <nav
                className={styles.psNavSidebar}
                aria-label={tx("Project Structure sections")}
                onKeyDown={onNavKeyDown}
              >
                <SearchField
                  data-autofocus
                  className={styles.psNavSearch}
                  aria-label="Search settings"
                  value={query}
                  onChange={onQuery}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.ctrlKey && !e.metaKey) e.preventDefault();
                  }}
                />
                {visible.length === 0 && (
                  <div className={styles.empty} role="status">
                    <T>No matches</T>
                  </div>
                )}
                {NAV_GROUPS.map((group) => {
                  const items = group.items.filter((item) => visibleIds.has(item.id));
                  if (!items.length) return null;
                  return (
                    <div key={group.title} className={styles.psNavGroup}>
                      <div className={styles.psNavGroupHeader}>
                        <T>{group.title}</T>
                      </div>
                      {items.map((item) => (
                        <button
                          key={item.id}
                          type="button"
                          className={clsx(styles.psNavItem, section === item.id && styles.psNavItemActive)}
                          data-section={item.id}
                          aria-current={section === item.id ? "page" : undefined}
                          onClick={() => selectProjectStructureSection(item.id)}
                        >
                          <Icon name={item.icon} size={14} />
                          <SearchLabel text={item.label} />
                        </button>
                      ))}
                    </div>
                  );
                })}
              </nav>
            </SplitPanel>
            <SplitHandle aria-label={tx("Project Structure sections")} />
            <SplitPanel id="project-structure-details" className={styles.psDialogMain}>
              <div className={styles.psDialogHeader}>
                <div className={styles.psDialogCrumbs}>
                  <span>
                    <T>{activeGroup.title}</T>
                  </span>
                  <Icon name="chevron-right" size={12} className={styles.psDialogCrumbSep} />
                  <span>
                    <T>{activeItem.label}</T>
                  </span>
                </div>
                {pending && !saving && (
                  <button type="button" className={styles.psDialogReset} onClick={() => resetPage(pageId)}>
                    <T>Reset</T>
                  </button>
                )}
              </div>
              <div className={styles.psDialogBody}>
                {section === "project" && <ProjectSection />}
                {section === "modules" && <ModulesSection />}
                {section === "dependencies" && <ModuleDependenciesTab />}
                {section === "libraries" && <LibrariesSection />}
                {section === "facets" && <FacetsSection />}
                {section === "artifacts" && <ArtifactsSection />}
                {section === "sdks" && <SdksSection />}
              </div>
            </SplitPanel>
          </SplitGroup>
        </SettingsFormContext.Provider>
      </PageContext.Provider>
    </Dialog>
  );
}
