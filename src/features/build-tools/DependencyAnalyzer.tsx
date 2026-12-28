/**
 * Dependency Analyzer editor tab: a Maven module's or a Gradle project's resolved
 * artifacts (flat list or the transitive tree) with conflicts marked, and for the
 * selected artifact every path that brings it in, with Exclude / Update to latest version /
 * Jump to Source (Maven) and Copy Coordinates. Gradle trees are read per configuration, on demand.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import clsx from "clsx";
import { executeAction } from "@/platform/actions";
import {
  call,
  commands,
  isCancelled,
  nextRequestId,
  type GradleModel,
  type MavenDependency,
  type MavenProject,
} from "@/platform/ipc";
import { tx, useTx, useTxTemplate } from "@/platform/i18n";
import { notifications, type EditorInput } from "@/workbench/contributions";
import {
  Button,
  EmptyState,
  Icon,
  IconButton,
  SearchField,
  Select,
  SplitGroup,
  SplitHandle,
  SplitPanel,
  Spinner,
  T,
  Tree,
  copyText,
  showContextMenu,
  type MenuItem,
  type SelectOption,
} from "@/ui";
import {
  analyze,
  artifactKey,
  coordinates,
  exclusionFor,
  filterArtifacts,
  filterTree,
  fromGradle,
  isBuildProject,
  scopesOf,
  sortedUsages,
  statusText,
  usageStatus,
  type AnalyzedArtifact,
  type DependencyTreeNode,
  type DependencyUsage,
} from "./analyzer";
import { jumpToDependencyDeclaration } from "./dependencyDeclaration";
import { gradleProjectKey } from "./model";
import { cancelSync, syncTool, useAnalyzer, useBuild } from "./store";
import styles from "./DependencyAnalyzer.module.css";

type Mode = "list" | "tree";
type Node =
  | { kind: "artifact"; key: string; artifact: AnalyzedArtifact }
  | { kind: "node"; key: string; node: DependencyTreeNode; children: Node[] };

const ALL_SCOPES = "*";
const GRADLE = "gradle:";
const DEFAULT_GRADLE_CONFIGURATION = "runtimeClasspath";
const NO_DEPENDENCIES: readonly MavenDependency[] = [];

type GradleTree = { deps: MavenDependency[] | null; error: string | null; loading: boolean };
/** Reports already read in this session, by workspace, build, project and configuration: reopening the tab doesn't run Gradle again. */
const gradleTrees = new Map<string, MavenDependency[]>();

/** The `dependencies` report of `path` for `configuration`, cached; a new `generation` runs Gradle again. */
function useGradleTree(
  path: string | null,
  buildDir: string | null,
  configuration: string | null,
  syncedAt: number | null,
  generation: number,
) {
  const root = useBuild((s) => s.root);
  const key = path && root && configuration ? JSON.stringify([root, buildDir, path, configuration, syncedAt]) : null;
  const [state, setState] = useState<GradleTree & { key: string | null }>({
    key: null,
    deps: null,
    error: null,
    loading: false,
  });
  const served = useRef(generation);
  const running = useRef<number | null>(null);
  useEffect(() => {
    if (!key || !path || !configuration) return;
    const forced = served.current !== generation;
    served.current = generation;
    const cached = gradleTrees.get(key);
    if (cached && !forced) {
      setState({ key, deps: cached, error: null, loading: false });
      return;
    }
    const request = nextRequestId();
    running.current = request;
    // Answers of a run this effect no longer owns (a cancelled one included) are dropped.
    let live = true;
    let done = false;
    setState({ key, deps: cached ?? null, error: null, loading: true });
    const offline = useBuild.getState().settings.gradle.offline;
    call(commands.gradleDependencies(path, configuration, offline, request, buildDir))
      .then((deps) => {
        if (!live) return;
        const tree = fromGradle(deps);
        gradleTrees.set(key, tree);
        void executeAction("libraries.reload");
        setState({ key, deps: tree, error: null, loading: false });
      })
      .catch((e) => {
        if (live) setState({ key, deps: cached ?? null, error: isCancelled(e) ? null : errorText(e), loading: false });
      })
      .finally(() => {
        done = true;
        if (running.current === request) running.current = null;
      });
    return () => {
      live = false;
      if (!done) void commands.cancelRequest(request).catch(() => {});
    };
  }, [key, path, buildDir, configuration, generation]);
  const current: GradleTree = state.key === key ? state : { deps: null, error: null, loading: !!key };
  const cancel = () => {
    if (running.current != null) void commands.cancelRequest(running.current).catch(() => {});
  };
  return { ...current, cancel };
}

function errorText(e: unknown) {
  return e instanceof Error ? e.message : String(e);
}

async function exclude(pom: string, usage: DependencyUsage) {
  const target = exclusionFor(usage);
  if (!target) return;
  const what = `${target.exclusion.groupId}:${target.exclusion.artifactId}`;
  try {
    await call(commands.mavenExcludeDependency(pom, target.dependency, target.exclusion));
  } catch (e) {
    notifications().notify({ level: "error", group: "tools", title: `Cannot exclude ${what}`, body: errorText(e) });
    return;
  }
  await syncTool("maven");
}

function upgradableVersion(d: MavenDependency): string | null {
  const v = d.version;
  if (!v || v.startsWith("${") || v.includes(",") || v === "LATEST" || v === "RELEASE" || v.endsWith("-SNAPSHOT")) {
    return null;
  }
  return v;
}

async function upgrade(pom: string, d: MavenDependency) {
  const version = upgradableVersion(d);
  if (!version) return;
  const what = `${d.groupId}:${d.artifactId}`;
  const request = nextRequestId();
  try {
    const latest = await call(commands.mavenUpdateDependencyVersion(pom, d.groupId, d.artifactId, version, request));
    if (!latest) {
      notifications().notify({ level: "info", group: "tools", title: tx`No newer version for ${what}` });
      return;
    }
    notifications().notify({ level: "info", group: "tools", title: tx`Updated ${what} to ${latest}` });
    await syncTool("maven");
  } catch (e) {
    if (isCancelled(e)) return;
    notifications().notify({ level: "error", group: "tools", title: tx`Cannot update ${what}`, body: errorText(e) });
  }
}

function versionLabel(d: MavenDependency) {
  return d.version ?? "";
}

function moduleOptions(maven: readonly MavenProject[], gradle: readonly GradleModel[]): SelectOption[] {
  return [
    ...maven
      .filter((p) => p.packaging !== "pom" || p.dependencies.length > 0)
      .map((p) => ({ value: p.pom, label: p.displayName, verbatim: true, detail: p.pom, icon: "maven-project" })),
    // buildSrc's tasks can't be run from the build.
    ...gradle.flatMap((build) =>
      build.projects
        .filter((p) => !p.build?.endsWith(":buildSrc"))
        .map((p) => ({
          value: gradleProjectKey(build, p),
          label: p.name,
          verbatim: true,
          detail: `${build.dir || "."} ${p.path}`,
          icon: p.path === ":" ? "gradle-project" : "gradle-module",
        })),
    ),
  ];
}

/** `groupId:artifactId[:classifier]`, or without the groupId when View Options › Show GroupId is off. */
function rowLabel(d: Pick<MavenDependency, "groupId" | "artifactId" | "classifier">, showGroupId: boolean) {
  return showGroupId ? artifactKey(d) : [d.artifactId, d.classifier].filter(Boolean).join(":");
}

function ArtifactRow({
  artifact,
  selected,
  showGroupId,
}: {
  artifact: AnalyzedArtifact;
  selected: boolean;
  showGroupId: boolean;
}) {
  const tx = useTx();
  return (
    <span className={styles.row}>
      <Icon
        name={artifact.conflict ? "warning" : isBuildProject(artifact) ? "gradle-module" : "library"}
        size={16}
        className={styles.icon}
      />
      <span className={clsx(styles.label, artifact.conflict && styles.conflict, selected && styles.selectedLabel)}>
        {rowLabel(artifact, showGroupId)}
      </span>
      <span className={styles.version}>{artifact.version ?? tx("omitted")}</span>
      {artifact.conflict && (
        <span className={styles.detail}>{artifact.requested.filter((v) => v !== artifact.version).join(", ")}</span>
      )}
      {artifact.scope !== "compile" && <span className={styles.detail}>({artifact.scope})</span>}
    </span>
  );
}

function TreeRow({
  node,
  conflict,
  selected,
  showGroupId,
}: {
  node: DependencyTreeNode;
  conflict: boolean;
  selected: boolean;
  showGroupId: boolean;
}) {
  const tx = useTxTemplate();
  const d = node.dependency;
  const status = statusText(usageStatus(d));
  return (
    <span className={clsx(styles.row, d.omitted != null && styles.omitted)}>
      <Icon
        name={conflict ? "warning" : isBuildProject(d) ? "gradle-module" : "library"}
        size={16}
        className={styles.icon}
      />
      <span className={clsx(styles.label, conflict && styles.conflict, selected && styles.selectedLabel)}>
        {rowLabel(d, showGroupId)}
      </span>
      <span className={styles.version}>{versionLabel(d)}</span>
      {d.scope !== "compile" && <span className={styles.detail}>({d.scope})</span>}
      {status && <span className={styles.detail}>{tx(status)}</span>}
    </span>
  );
}

function UsageBlock({
  usage,
  moduleName,
  moduleIcon,
  pom,
}: {
  usage: DependencyUsage;
  moduleName: string;
  moduleIcon: string;
  /** The Maven module's pom; `null` for Gradle (no Exclude / Jump to Source). */
  pom: string | null;
}) {
  const tx = useTxTemplate();
  const status = usageStatus(usage.dependency);
  const text = statusText(status);
  const direct = usage.path[0]!;
  const canExclude = pom != null && !!exclusionFor(usage);
  return (
    <section className={styles.usage} aria-label={coordinates(usage.dependency)}>
      <div className={styles.usageHeader}>
        <Icon
          name={
            status.kind === "conflict" ||
            status.kind === "unresolved" ||
            (status.kind === "resolved" && status.requested)
              ? "warning"
              : status.kind === "resolved"
                ? "success"
                : "info"
          }
          size={16}
          className={styles.icon}
        />
        <span className={styles.usageVersion}>{status.version}</span>
        <span className={clsx(styles.usageStatus, status.kind === "conflict" && styles.conflict)}>
          {text ? tx(text) : tx("resolved")}
        </span>
        <span className={styles.spacer} />
        {canExclude && (
          <Button size="small" variant="ghost" onClick={() => void exclude(pom, usage)}>
            Exclude
          </Button>
        )}
        {pom != null && (
          <IconButton
            icon="autoscroll-to-source"
            size="small"
            title="Jump to Source"
            onClick={() => void jumpToDependencyDeclaration(pom, direct)}
          />
        )}
      </div>
      <ol className={styles.path}>
        <li className={styles.step} style={{ paddingLeft: 0 }}>
          <Icon name={moduleIcon} size={16} className={styles.icon} />
          <span className={styles.stepLabel}>{moduleName}</span>
        </li>
        {usage.path.map((d, i) => (
          <li key={`${coordinates(d)}:${d.scope}`} className={styles.step} style={{ paddingLeft: (i + 1) * 16 }}>
            <Icon name="library" size={16} className={styles.icon} />
            <span className={clsx(styles.stepLabel, i === usage.path.length - 1 && styles.stepTarget)}>
              {coordinates(d)}
            </span>
            {d.scope !== "compile" && <span className={styles.detail}>({d.scope})</span>}
          </li>
        ))}
      </ol>
    </section>
  );
}

function UsagesPane({
  artifact,
  moduleName,
  moduleIcon,
  pom,
}: {
  artifact: AnalyzedArtifact | null;
  moduleName: string;
  moduleIcon: string;
  pom: string | null;
}) {
  const tx = useTx();
  const symbol = artifact ? coordinates(artifact) : null;
  return (
    <div className={styles.usages}>
      <div className={styles.paneHeader}>
        <h2 className={styles.paneTitle} title={symbol ?? undefined}>
          {symbol ? tx`Usages of ${symbol}` : tx("Usages")}
        </h2>
        {symbol && (
          <IconButton icon="copy" size="small" title="Copy Coordinates" onClick={() => void copyText(symbol)} />
        )}
      </div>
      {artifact ? (
        <>
          {artifact.conflict && (
            <div className={styles.conflictNote} role="note">
              <Icon name="warning" size={16} />
              <span>
                <T>Versions requested</T>: {artifact.requested.join(", ")}
              </span>
            </div>
          )}
          <div className={styles.usageList} aria-label={tx("Usages")}>
            {sortedUsages(artifact.usages).map((u) => (
              <UsageBlock
                key={`${coordinates(u.dependency)}:${u.path.map((d) => coordinates(d)).join("/")}`}
                usage={u}
                moduleName={moduleName}
                moduleIcon={moduleIcon}
                pom={pom}
              />
            ))}
          </div>
        </>
      ) : (
        <EmptyState title="Select a dependency to see its usages" />
      )}
    </div>
  );
}

export function DependencyAnalyzer(_props: { input: EditorInput }) {
  const tx = useTx();
  const maven = useBuild((s) => s.model?.maven ?? null);
  const gradle = useBuild((s) => s.model?.gradle);
  const syncing = useBuild((s) => s.syncing.maven);
  const gradleSync = useBuild((s) => s.syncing.gradle);
  const root = useBuild((s) => s.root);
  const chosen = useAnalyzer((s) => s.module);
  const hasProject = !!maven || !!gradle?.length;
  const view = useRef<HTMLDivElement>(null);
  const [stacked, setStacked] = useState(false);
  useLayoutEffect(() => {
    const frame = view.current;
    if (!frame) return;
    const measure = () => setStacked(frame.clientWidth < 580);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(frame);
    return () => observer.disconnect();
  }, [hasProject]);
  const [query, setQuery] = useState("");
  const [conflictsOnly, setConflictsOnly] = useState(false);
  const [scope, setScope] = useState<string>(ALL_SCOPES);
  const [chosenConfiguration, setConfiguration] = useState(DEFAULT_GRADLE_CONFIGURATION);
  const [generation, setGeneration] = useState(0);
  const [mode, setMode] = useState<Mode>("list");
  const [showGroupId, setShowGroupId] = useState(true);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);

  const options = useMemo(() => moduleOptions(maven?.projects ?? [], gradle ?? []), [maven, gradle]);
  const value = options.some((o) => o.value === chosen) ? chosen! : (options[0]?.value ?? null);
  const selectedGradle = value?.startsWith(GRADLE)
    ? (gradle ?? [])
        .flatMap((build) => build.projects.map((project) => ({ build, project })))
        .find(({ build, project }) => gradleProjectKey(build, project) === value)
    : null;
  const gradlePath = selectedGradle?.project.path ?? null;
  const pom = value != null && gradlePath == null ? value : null;
  const module = pom ? (maven?.projects.find((p) => p.pom === pom) ?? null) : null;
  const gradleProject = selectedGradle?.project ?? null;
  const buildDir = selectedGradle?.build.dir ?? null;
  const configurations = selectedGradle?.build.stale ? null : (gradleProject?.resolvableConfigurations ?? null);
  const configuration = configurations?.includes(chosenConfiguration)
    ? chosenConfiguration
    : configurations?.includes(DEFAULT_GRADLE_CONFIGURATION)
      ? DEFAULT_GRADLE_CONFIGURATION
      : (configurations?.[0] ?? null);
  const discoveryKey = root && buildDir !== null && configurations === null ? JSON.stringify([root, buildDir]) : null;
  const attemptedDiscovery = useRef<string | null>(null);
  useEffect(() => {
    if (!discoveryKey) attemptedDiscovery.current = null;
    else if (!gradleSync && attemptedDiscovery.current !== discoveryKey) {
      attemptedDiscovery.current = discoveryKey;
      void syncTool("gradle", buildDir);
    }
  }, [discoveryKey, gradleSync, buildDir]);
  const report = useGradleTree(gradlePath, buildDir, configuration, selectedGradle?.build.syncedAt ?? null, generation);
  const deps = (gradlePath !== null ? report.deps : module?.dependencies) ?? NO_DEPENDENCIES;
  const artifacts = useMemo(() => analyze(deps), [deps]);
  const conflicted = useMemo(() => new Set(artifacts.filter((a) => a.conflict).map((a) => a.key)), [artifacts]);
  const scopeFilter = scope === ALL_SCOPES || gradlePath !== null ? null : scope;
  const filter = useMemo(() => ({ query, conflictsOnly, scope: scopeFilter }), [query, conflictsOnly, scopeFilter]);
  const listed = useMemo(() => filterArtifacts(artifacts, filter), [artifacts, filter]);
  const tree = useMemo(() => filterTree(deps, filter, conflicted), [deps, filter, conflicted]);
  const listRoots: Node[] = useMemo(() => {
    // `listed` is sorted by groupId first; with the groupId hidden, sort by the name the rows show.
    const shown = showGroupId
      ? listed
      : listed
          .map((artifact) => ({ artifact, label: rowLabel(artifact, false) }))
          .sort((x, y) => x.label.localeCompare(y.label))
          .map(({ artifact }) => artifact);
    return shown.map((artifact) => ({ kind: "artifact", key: `a:${artifact.key}`, artifact }));
  }, [listed, showGroupId]);
  const treeRoots: Node[] = useMemo(() => {
    const toNode = (node: DependencyTreeNode): Node => ({
      kind: "node",
      key: `n:${node.key}`,
      node,
      children: node.children.map(toNode),
    });
    return tree.map(toNode);
  }, [tree]);
  const roots = mode === "list" ? listRoots : treeRoots;

  // A narrowing filter opens the tree down to its matches until the user expands or collapses.
  const filterId = `${mode}|${filter.query}|${filter.conflictsOnly}|${filter.scope}|${value}|${configuration}`;
  const [manual, setManual] = useState<{ id: string; keys: Set<string> } | null>(null);
  const expanded = useMemo(() => {
    if (manual?.id === filterId) return manual.keys;
    const keys = new Set<string>();
    if (filter.conflictsOnly || filter.scope != null || filter.query.trim()) {
      const walk = (nodes: readonly Node[]) => {
        for (const n of nodes)
          if (n.kind === "node" && n.children.length) {
            keys.add(n.key);
            walk(n.children);
          }
      };
      walk(roots);
    }
    return keys;
  }, [manual, filterId, filter, roots]);

  const selected = artifacts.find((a) => a.key === selectedKey) ?? null;
  const scopeOptions: SelectOption[] = [
    { value: ALL_SCOPES, label: tx("All scopes") },
    ...scopesOf(artifacts).map((s) => ({ value: s, label: s, verbatim: true })),
  ];
  const configurationOptions: SelectOption[] = (configurations ?? []).map((c) => ({
    value: c,
    label: c,
    verbatim: true,
  }));
  const refreshGradle = () => {
    if (configuration === null) void syncTool("gradle", buildDir);
    else setGeneration((g) => g + 1);
  };

  const nodeArtifactKey = (n: Node) => (n.kind === "artifact" ? n.artifact.key : artifactKey(n.node.dependency));
  /** The usage a row stands for: a tree node's own, else the artifact's direct (or first) one. */
  const usageOf = (n: Node): DependencyUsage | undefined => {
    if (n.kind === "node")
      return artifacts
        .find((a) => a.key === nodeArtifactKey(n))
        ?.usages.find((u) => u.dependency === n.node.dependency);
    return n.artifact.usages.find((u) => u.path.length === 1) ?? n.artifact.usages[0];
  };

  const contextMenu = (n: Node | null, _sel: Set<string>, e: MouseEvent) => {
    if (!n || !value) return;
    e.preventDefault();
    const usage = usageOf(n);
    if (!usage) return;
    const items: MenuItem[] = [];
    if (pom) {
      items.push({
        label: "Jump to Source",
        icon: "autoscroll-to-source",
        run: () => void jumpToDependencyDeclaration(pom, usage.path[0]!),
      });
      if (exclusionFor(usage)) items.push({ label: "Exclude", run: () => void exclude(pom, usage) });
      if (upgradableVersion(usage.dependency))
        items.push({
          label: tx("Update to latest version…"),
          run: () => void upgrade(pom, usage.dependency),
        });
    }
    items.push({ label: "Copy Coordinates", icon: "copy", run: () => void copyText(coordinates(usage.dependency)) });
    showContextMenu({ x: e.clientX, y: e.clientY }, items);
  };

  if (!hasProject) return <EmptyState title="No Maven or Gradle projects" />;

  const treeView = (
    <div className={styles.body}>
      <SplitGroup
        orientation={stacked ? "vertical" : "horizontal"}
        id="maven-dependency-analyzer-split"
        storageKey={stacked ? "openidea.dependencyAnalyzer.split.vertical" : "openidea.dependencyAnalyzer.split"}
      >
        <SplitPanel id="dependencies" minSize={stacked ? "30%" : 200}>
          <div className={styles.paneHeader}>
            <h2 className={styles.paneTitle}>
              <T>Resolved Dependencies</T>
            </h2>
            <div className={styles.viewActions}>
              <IconButton
                icon="list"
                size="small"
                iconSize={16}
                title="Show as List"
                pressed={mode === "list"}
                onClick={() => setMode("list")}
              />
              <IconButton
                icon="hierarchy"
                size="small"
                iconSize={16}
                title="Show as Tree"
                pressed={mode === "tree"}
                onClick={() => setMode("tree")}
              />
              <IconButton
                icon="eye"
                size="small"
                iconSize={16}
                title="View Options"
                aria-haspopup="menu"
                onClick={(e) => {
                  const rect = e.currentTarget.getBoundingClientRect();
                  showContextMenu({ x: rect.left, y: rect.bottom }, [
                    { label: "Show GroupId", checked: showGroupId, run: () => setShowGroupId((shown) => !shown) },
                  ]);
                }}
              />
            </div>
          </div>
          <Tree<Node>
            className={styles.tree}
            aria-label="Dependencies"
            roots={roots}
            getKey={(n) => n.key}
            getLabel={(n) => rowLabel(n.kind === "artifact" ? n.artifact : n.node.dependency, showGroupId)}
            getChildren={(n) => (n.kind === "node" ? n.children : undefined)}
            isExpandable={(n) => n.kind === "node" && n.node.children.length > 0}
            expanded={expanded}
            onExpandedChange={(next) => setManual({ id: filterId, keys: next })}
            onSelectionChange={(_keys, lead) => setSelectedKey(lead ? nodeArtifactKey(lead) : null)}
            renderNode={(n, state) =>
              n.kind === "artifact" ? (
                <ArtifactRow artifact={n.artifact} selected={state.selected} showGroupId={showGroupId} />
              ) : (
                <TreeRow
                  node={n.node}
                  conflict={conflicted.has(artifactKey(n.node.dependency))}
                  selected={state.selected}
                  showGroupId={showGroupId}
                />
              )
            }
            onActivate={(n) => {
              const usage = usageOf(n);
              if (usage && pom) void jumpToDependencyDeclaration(pom, usage.path[0]!);
            }}
            onContextMenu={contextMenu}
            multiSelect={false}
            empty={<EmptyState title={artifacts.length ? "No dependencies match the filter" : "No dependencies"} />}
          />
        </SplitPanel>
        <SplitHandle />
        <SplitPanel id="usages" minSize={stacked ? "30%" : 240}>
          <UsagesPane
            artifact={selected}
            moduleName={module?.displayName ?? gradleProject?.name ?? ""}
            moduleIcon={pom ? "maven-project" : gradlePath === ":" ? "gradle-project" : "gradle-module"}
            pom={pom}
          />
        </SplitPanel>
      </SplitGroup>
    </div>
  );

  return (
    <div ref={view} className={styles.view}>
      <div className={styles.toolbar} role="toolbar" aria-label={tx("Dependency Analyzer")}>
        <Select
          aria-label="Module"
          className={styles.module}
          value={value}
          options={options}
          onChange={(v) => {
            useAnalyzer.setState({ module: v });
            setSelectedKey(null);
          }}
        />
        <SearchField
          className={styles.search}
          value={query}
          onChange={setQuery}
          placeholder={tx("Search dependencies")}
          aria-label="Search dependencies"
          clearable
        />
        {gradlePath != null ? (
          <Select
            aria-label="Configuration"
            className={styles.scope}
            value={configuration}
            options={configurationOptions}
            disabled={!configurationOptions.length}
            onChange={(c) => {
              setConfiguration(c);
              setSelectedKey(null);
            }}
          />
        ) : (
          <Select
            aria-label="Scope"
            className={styles.scope}
            value={scope}
            options={scopeOptions}
            onChange={setScope}
          />
        )}
        <div className={styles.toolbarActions}>
          <IconButton
            icon="warning"
            size="small"
            iconSize={16}
            title="Show conflicts only"
            pressed={conflictsOnly}
            onClick={() => setConflictsOnly((current) => !current)}
          />
          {gradlePath != null ? (
            configuration === null && gradleSync ? (
              <IconButton icon="stop" size="small" iconSize={16} title="Stop" onClick={() => cancelSync("gradle")} />
            ) : report.loading ? (
              <IconButton icon="stop" size="small" iconSize={16} title="Stop" onClick={report.cancel} />
            ) : (
              <IconButton icon="refresh" size="small" iconSize={16} title="Refresh" onClick={refreshGradle} />
            )
          ) : syncing ? (
            <IconButton icon="stop" size="small" iconSize={16} action="maven.cancelReload" />
          ) : (
            <IconButton icon="refresh" size="small" iconSize={16} action="maven.reload" />
          )}
        </div>
      </div>
      {gradlePath != null ? (
        <>
          {configuration === null && gradleSync ? (
            <div className={styles.banner} role="status">
              <Spinner size={12} />
              <span className={styles.bannerText}>{gradleSync.message}</span>
            </div>
          ) : report.loading ? (
            <div className={styles.banner} role="status">
              <Spinner size={12} />
              <span className={styles.bannerText}>
                <T>Resolving dependencies…</T>
              </span>
            </div>
          ) : report.error && report.deps ? (
            <div className={styles.banner} role="alert" title={report.error}>
              <Icon name="warning" size={16} />
              <span className={styles.bannerText}>
                <T>Cannot resolve dependencies</T>: {report.error}
              </span>
            </div>
          ) : null}
          {configuration === null ? (
            gradleSync ? null : configurations === null ? (
              <EmptyState
                title="Cannot load Gradle configurations"
                actions={
                  <Button size="small" onClick={refreshGradle}>
                    Retry
                  </Button>
                }
              >
                {selectedGradle?.build.syncError}
              </EmptyState>
            ) : (
              <EmptyState title="No resolvable Gradle configurations" />
            )
          ) : report.error && !report.deps ? (
            <EmptyState
              title="Cannot resolve dependencies"
              actions={
                <Button size="small" onClick={() => setGeneration((g) => g + 1)}>
                  Retry
                </Button>
              }
            >
              <span className={styles.errorText}>{report.error}</span>
            </EmptyState>
          ) : report.deps ? (
            treeView
          ) : report.loading ? null : (
            <EmptyState
              title="Stopped"
              actions={
                <Button size="small" onClick={() => setGeneration((g) => g + 1)}>
                  Retry
                </Button>
              }
            />
          )}
        </>
      ) : !maven ? (
        <EmptyState title="No Maven modules" />
      ) : (
        <>
          {syncing ? (
            <div className={styles.banner} role="status">
              <Spinner size={12} />
              <span className={styles.bannerText}>{syncing.message}</span>
            </div>
          ) : maven.stale && maven.syncedAt != null ? (
            <div className={styles.banner}>
              <Icon name="maven-load-changes" size={16} />
              <span className={styles.bannerText}>
                <T>Dependency trees may be out of date</T>
              </span>
              <Button size="small" variant="ghost" onClick={() => void syncTool("maven")}>
                Load Maven Changes
              </Button>
            </div>
          ) : null}
          {maven.syncedAt == null ? (
            <EmptyState
              title="Dependency trees are read when Maven projects are reloaded"
              actions={
                <Button size="small" onClick={() => void syncTool("maven")} disabled={!!syncing}>
                  Reload All Maven Projects
                </Button>
              }
            />
          ) : !module || !pom ? (
            <EmptyState title="No Maven modules" />
          ) : (
            treeView
          )}
        </>
      )}
    </div>
  );
}
