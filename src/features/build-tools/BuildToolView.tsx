/** The Maven and Gradle tool windows: toolbar, status banner and the project tree. */
import { writeClipboardText } from "@/platform/clipboard";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import clsx from "clsx";
import type { BuildTool, GradleModel, MavenModel, RunConfig } from "@/platform/ipc";
import { chooseGradleJvmAction, gradleJvmUnsuitable, translateGradleJvmHint } from "@/platform/buildToolRecovery";
import { useBuildSync } from "@/platform/buildSync";
import { downloadJdkActions } from "@/platform/jdk";
import { useProject } from "@/platform/project";
import { ContributedToolbar } from "@/workbench/ContributedToolbar";
import {
  buildNodeMenuItems,
  buildNodesArg,
  buildNodeWhenContext,
  editorService,
  useMenuSlotItems,
  type BuildNodeContext,
} from "@/workbench/contributions";
import {
  Button,
  Checkbox,
  EmptyState,
  Icon,
  IconButton,
  Menu,
  Spinner,
  Tree,
  showContextMenu,
  type MenuItem,
  type TreeRowState,
  T,
} from "@/ui";
import {
  GOAL_TRIGGER_PHASES,
  buildNodeContext,
  goalTriggerPhases,
  gradleChildren,
  gradleRoots,
  gradleProjectKey,
  gradleTaskConfig,
  isMavenGoal,
  isRunnable,
  mavenChildren,
  mavenGoalConfig,
  mavenGoalOf,
  mavenRoots,
  missingPomLines,
  nextProfileChoice,
  nodeIcon,
  nodeLabel,
  pluginCoordinates,
  profileState,
  withGoalTriggers,
  withGradleOptions,
  gradleHasTestTask,
  type BuildNode,
  type GoalTriggerPhase,
} from "./model";
import { jumpToDependencyDeclaration } from "./dependencyDeclaration";
import {
  createRunConfig,
  initialExpanded,
  runConfig,
  setCurrentProject,
  setExpanded,
  setProfile,
  syncTool,
  updateSettings,
  useBuild,
} from "./store";
import { SyncOutput } from "./SyncOutput";
import styles from "./BuildTools.module.css";
import { tx } from "@/platform/i18n";
import { executeAction } from "@/platform/actions";
import { getContext } from "@/platform/context";

export function MavenView() {
  return <BuildToolView tool="maven" />;
}

export function GradleView() {
  return <BuildToolView tool="gradle" />;
}

const TRIGGER_LABELS: Record<GoalTriggerPhase, { menu: string; mark: string }> = {
  beforeBuild: { menu: "Execute Before Build", mark: "Before Build" },
  afterBuild: { menu: "Execute After Build", mark: "After Build" },
  beforeRebuild: { menu: "Execute Before Rebuild", mark: "Before Rebuild" },
  afterRebuild: { menu: "Execute After Rebuild", mark: "After Rebuild" },
};

/** Execute Before Build and the like; checked when every selected goal has it. */
function triggerItems(nodes: readonly BuildNode[]): MenuItem[] {
  const goals = nodes.filter(isMavenGoal);
  if (!goals.length || goals.length !== nodes.length) return [];
  const { goalTriggers } = useBuild.getState().settings;
  return GOAL_TRIGGER_PHASES.map((phase) => {
    const checked = goals.every((n) => goalTriggerPhases(n, goalTriggers).includes(phase));
    return {
      label: TRIGGER_LABELS[phase].menu,
      checked,
      run: () =>
        updateSettings((s) => ({ ...s, goalTriggers: withGoalTriggers(s.goalTriggers, goals, phase, !checked) })),
    };
  });
}

/** The run configuration a runnable node (or several of one project) starts. */
export function nodeConfig(
  nodes: readonly BuildNode[],
  model: { maven?: MavenModel | null; gradle?: readonly GradleModel[] },
) {
  const settings = useBuild.getState().settings;
  const first = nodes[0];
  if (!first) return null;
  if (first.kind === "runConfig")
    return first.config.kind === "gradle"
      ? withGradleOptions(first.config, settings.gradle, gradleHasTestTask(model.gradle ?? []))
      : first.config;
  if ((first.kind === "phase" || first.kind === "goal") && model.maven) {
    const goals = nodes
      .filter(isMavenGoal)
      .filter((n) => n.project.pom === first.project.pom)
      .map(mavenGoalOf);
    return mavenGoalConfig(first.project, goals, model.maven, settings.maven);
  }
  if (first.kind === "task") {
    const build = model.gradle?.find((g) => g.dir === first.build.dir);
    const project = build?.projects.find((p) => p.path === first.project.path);
    if (!build || !project) return null;
    const same = nodes.filter(
      (n): n is Extract<BuildNode, { kind: "task" }> =>
        n.kind === "task" && n.build.dir === first.build.dir && n.project.path === first.project.path,
    );
    return gradleTaskConfig(
      build,
      project,
      same.map((n) => n.task.name),
      settings.gradle,
    );
  }
  return null;
}

/** Memoised children lookup (node objects stay stable while the model is unchanged). */
function childrenOf(
  tool: BuildTool,
  maven: MavenModel | null,
  gradle: readonly GradleModel[],
  configs: readonly RunConfig[],
  root: string,
  basicPhasesOnly: boolean,
) {
  const cache = new Map<string, BuildNode[] | undefined>();
  return (n: BuildNode) => {
    if (cache.has(n.key)) return cache.get(n.key);
    const kids =
      tool === "maven"
        ? maven
          ? mavenChildren(n, maven, configs, basicPhasesOnly)
          : undefined
        : gradle
          ? gradleChildren(n, gradle, configs, root)
          : undefined;
    cache.set(n.key, kids);
    return kids;
  };
}

/** Maven `pom` / Gradle project path of the project a node belongs to. */
function nodeProject(n: BuildNode): string | undefined {
  if ("project" in n)
    return "pom" in n.project ? n.project.pom : "build" in n ? gradleProjectKey(n.build, n.project) : undefined;
  return undefined;
}

type ToolbarItem = Extract<MenuItem, { kind: "action" }> & { icon: string };

function toolbarButton({ action, icon, checked, label }: ToolbarItem) {
  return <IconButton key={action} action={action} icon={icon} title={label} size="small" pressed={checked} />;
}

function MoreActions({ items }: { items: MenuItem[] }) {
  const anchor = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  return (
    <>
      <IconButton
        ref={anchor}
        className={styles.toolbarMore}
        icon="more"
        title="More Actions"
        size="small"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      />
      <Menu
        anchor={anchor}
        open={open}
        onClose={() => setOpen(false)}
        placement="bottom-end"
        aria-label={tx("More Actions")}
        items={items}
      />
    </>
  );
}

// Small buttons, separators, gaps and padding in the full toolbar.
const FULL_TOOLBAR_WIDTH: Record<BuildTool, number> = { maven: 274, gradle: 230 };
const CONTRIBUTED_BUTTON_WIDTH = 26;

/** The project nodes among `nodes`, as plugins see them. */
function nodeContexts(nodes: readonly BuildNode[]): BuildNodeContext[] {
  const root = useProject.getState().project?.root ?? "";
  const projects = useBuild.getState().model?.maven?.projects ?? [];
  return nodes.flatMap((n) => buildNodeContext(n, root, projects) ?? []);
}

/** Toolbar entries see what the selected nodes have in common. */
function toolbarWhenContext(nodes: readonly BuildNodeContext[]) {
  const [first, ...rest] = nodes.map((n) => buildNodeWhenContext(n, nodes.length));
  if (!first) return buildNodeWhenContext(undefined, 0);
  return {
    ...first,
    buildNodeKind: rest.every((r) => r.buildNodeKind === first.buildNodeKind) ? first.buildNodeKind : "",
    buildNodeName: rest.length ? "" : first.buildNodeName,
    buildProjectPath: rest.every((r) => r.buildProjectPath === first.buildProjectPath) ? first.buildProjectPath : "",
  };
}

function Toolbar({ tool, selection }: { tool: BuildTool; selection: BuildNode[] }) {
  const toolbar = useRef<HTMLDivElement>(null);
  const [compact, setCompact] = useState(false);
  const syncing = useBuild((s) => !!s.syncing[tool]);
  const settings = useBuild((s) => s.settings[tool]);
  const model = useBuild((s) => s.model);
  const contributed = useMenuSlotItems((s) => s.slots[`${tool}.toolbar`]?.length ?? 0);
  const contexts = useMemo(() => nodeContexts(selection), [selection]);
  useLayoutEffect(() => {
    const node = toolbar.current;
    if (!node) return;
    const measure = () => {
      const full = FULL_TOOLBAR_WIDTH[tool] + contributed * CONTRIBUTED_BUTTON_WIDTH;
      if (node.clientWidth > 0) setCompact(node.clientWidth < full);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, [tool, contributed]);
  const runnable = selection.filter(isRunnable);
  const config = model && nodeConfig(runnable, model);
  const runSelected = () => {
    if (config) runConfig(config, "run", isMavenGoal(runnable[0]));
  };
  const maven = tool === "maven";
  const projectActions: ToolbarItem[] = [
    ...(maven ? [{ kind: "action" as const, action: "maven.generateSources", icon: "folder-generated-source" }] : []),
    { kind: "action", action: maven ? "maven.addProjects" : "gradle.linkProjects", icon: "plus" },
  ];
  const buildActions: ToolbarItem[] = [
    { kind: "action", action: `${tool}.toggleOffline`, icon: "build-offline", checked: settings.offline },
    { kind: "action", action: `${tool}.analyzeDependencies`, icon: "build-dependencies" },
    { kind: "action", action: `${tool}.toggleSkipTests`, icon: "skip-tests", checked: settings.skipTests },
  ];
  const treeActions: ToolbarItem[] = [
    { kind: "action", action: `${tool}.expandAll`, icon: "expand-all" },
    { kind: "action", action: `${tool}.collapseAll`, icon: "collapse-all" },
    ...(maven
      ? [{ kind: "action" as const, action: "maven.settings", icon: "settings", label: "Maven Settings…" }]
      : []),
  ];
  return (
    <div
      ref={toolbar}
      className={styles.toolbar}
      role="toolbar"
      aria-label={maven ? "Maven actions" : "Gradle actions"}
    >
      {syncing ? (
        <IconButton icon="stop" size="small" iconSize={16} action={`${tool}.cancelReload`} />
      ) : (
        <IconButton icon="refresh" size="small" iconSize={16} action={`${tool}.reload`} />
      )}
      {!compact && (
        <>
          {projectActions.map(toolbarButton)}
          <span className={styles.sep} />
        </>
      )}
      <IconButton
        icon="run"
        size="small"
        iconSize={16}
        title={maven ? "Run Maven Build" : "Run Gradle Task"}
        disabled={!config}
        onClick={runSelected}
      />
      <IconButton
        icon="run-anything"
        size="small"
        iconSize={16}
        action={maven ? "maven.executeGoal" : "gradle.executeTask"}
      />
      <ContributedToolbar
        slot={`${tool}.toolbar`}
        whenContext={{ ...getContext(), ...toolbarWhenContext(contexts) }}
        defaultArg={buildNodesArg(contexts)}
      />
      {compact ? (
        <MoreActions
          items={[...projectActions, { kind: "separator" }, ...buildActions, { kind: "separator" }, ...treeActions]}
        />
      ) : (
        <>
          {buildActions.map(toolbarButton)}
          <span className={styles.sep} />
          {treeActions.map(toolbarButton)}
        </>
      )}
    </div>
  );
}

function Banner({ tool }: { tool: BuildTool }) {
  const sync = useBuild((s) => s.syncing[tool]);
  const model = useBuild((s) => s.model);
  const infos = tool === "maven" ? (model?.maven ? [model.maven] : []) : (model?.gradle ?? []);
  if (sync)
    return (
      <div className={styles.banner} role="status">
        <Spinner size={12} />
        <span className={styles.bannerText}>{sync.message}</span>
        {sync.fraction != null && <span className={styles.bannerPct}>{Math.round(sync.fraction * 100)}%</span>}
      </div>
    );
  return infos.map((info) => <BuildBanner key={"dir" in info ? info.dir : "maven"} info={info} tool={tool} />);
}

function BuildBanner({ info, tool }: { info: MavenModel | GradleModel; tool: BuildTool }) {
  const dir = "dir" in info ? info.dir : null;
  const hasSync = useBuildSync((s) => s.run?.builds.some((b) => b.dir === dir));
  if (info.stale)
    return (
      <div className={styles.banner}>
        <Icon name={tool === "maven" ? "maven-load-changes" : "gradle-load-changes"} size={16} />
        <span className={styles.bannerText}>
          <T>Build files changed since the last reload</T>
        </span>
        <Button size="small" variant="ghost" onClick={() => void syncTool(tool, dir)}>
          {tool === "maven" ? "Load Maven Changes" : "Load Gradle Changes"}
        </Button>
      </div>
    );
  const problem = [info.syncError, ...("dir" in info ? [] : missingPomLines(info))].filter(Boolean).join("\n");
  if (problem) {
    const [jdkFix] = downloadJdkActions(problem);
    const fixes = [
      ...(tool === "gradle" && gradleJvmUnsuitable(problem) ? [chooseGradleJvmAction()] : []),
      ...(jdkFix ? [jdkFix] : []),
      ...(tool === "gradle" && hasSync
        ? [{ label: tx("Show in Build"), run: () => void executeAction("build.showSync", dir) }]
        : []),
    ];
    return (
      <div
        className={clsx(styles.banner, styles.bannerWarning, fixes.length > 0 && styles.bannerFixes)}
        title={translateGradleJvmHint(problem)}
      >
        <Icon name="warning" size={16} />
        <span className={styles.bannerText}>{translateGradleJvmHint(problem).split("\n")[0]}</span>
        {fixes.map((fix) => (
          <Button key={fix.label} size="small" variant="ghost" onClick={fix.run}>
            {fix.label}
          </Button>
        ))}
      </div>
    );
  }
  return null;
}

function NodeRow({ node, state }: { node: BuildNode; state: TreeRowState }) {
  const choices = useBuild((s) => s.settings.maven.profiles);
  // Each toggle strikes through only its own tool's tree: the Maven `test` phase, or the Gradle `test` task.
  const mavenSkipTests = useBuild((s) => s.settings.maven.skipTests);
  const gradleSkipTests = useBuild((s) => s.settings.gradle.skipTests);
  const triggers = useBuild((s) => s.settings.goalTriggers);
  if (node.kind === "profile") {
    const state = profileState(node.profile, choices);
    return (
      <span className={styles.row} onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
        <Checkbox
          checked={state === "default" || state === "enabled"}
          onChange={() => setProfile(node.profile, nextProfileChoice(node.profile, choices))}
          label={<span>{node.profile.id}</span>}
          className={clsx(styles.profile, state === "default" && styles.profileDefault)}
        />
      </span>
    );
  }
  const plugin = node.kind === "plugin" ? node.plugin : null;
  const coordinates = plugin && `(${pluginCoordinates(plugin)})`;
  const detail =
    node.kind === "profiles" && node.projectRoot
      ? node.projectRoot.split("/").pop()
      : node.kind === "dependency" && node.dependency.scope !== "compile"
        ? `(${node.dependency.scope}${node.dependency.optional ? ", optional" : ""})`
        : node.kind === "dependency" && node.dependency.optional
          ? "(optional)"
          : isMavenGoal(node)
            ? goalTriggerPhases(node, triggers)
                .map((phase) => tx(TRIGGER_LABELS[phase].mark))
                .join(", ")
            : null;
  const skipped =
    (mavenSkipTests && node.kind === "phase" && node.phase === "test") ||
    (gradleSkipTests && node.kind === "task" && node.task.name === "test");
  const label = (
    <span className={clsx(styles.label, state.selected && styles.selectedLabel, skipped && styles.skippedGoal)}>
      {plugin?.prefix ?? nodeLabel(node)}
    </span>
  );
  return (
    <span className={styles.row}>
      <Icon name={nodeIcon(node)} size={16} className={styles.icon} />
      {coordinates ? (
        <span className={styles.pluginText}>
          {label}
          <span className={styles.detail} title={coordinates}>
            {coordinates}
          </span>
        </span>
      ) : (
        label
      )}
      {detail && <span className={styles.detail}>{detail}</span>}
    </span>
  );
}

function BuildToolView({ tool }: { tool: BuildTool }) {
  const model = useBuild((s) => s.model);
  const configs = useBuild((s) => s.configs);
  const loading = useBuild((s) => s.loading);
  const error = useBuild((s) => s.error);
  const expanded = useBuild((s) => s.expanded[tool]);
  const basicPhasesOnly = useBuild((s) => s.settings.basicPhasesOnly);
  const root = useProject((s) => s.project?.root ?? "");
  const [selection, setSelection] = useState<BuildNode[]>([]);
  const maven = model?.maven ?? null;
  const gradle = model?.gradle;

  const roots = useMemo(
    () => (tool === "maven" ? (maven ? mavenRoots(maven) : []) : gradleRoots(gradle ?? [])),
    [tool, maven, gradle],
  );
  const getChildren = useMemo(
    () => childrenOf(tool, maven, gradle ?? [], configs, root, basicPhasesOnly),
    [tool, maven, gradle, configs, root, basicPhasesOnly],
  );

  const hasModel = tool === "maven" ? !!maven : !!gradle?.length;
  useEffect(() => {
    if (model && hasModel && useBuild.getState().expanded[tool].size === 0)
      setExpanded(tool, initialExpanded(tool, model));
  }, [model, hasModel, tool]);

  const nodesByKey = useCallback(
    (keys: Set<string>) => {
      const out: BuildNode[] = [];
      const walk = (nodes: readonly BuildNode[]) => {
        for (const n of nodes) {
          if (keys.has(n.key)) out.push(n);
          if (expanded.has(n.key)) walk(getChildren(n) ?? []);
        }
      };
      walk(roots);
      return out;
    },
    [roots, expanded, getChildren],
  );

  const run = (nodes: BuildNode[], mode: "run" | "debug") => {
    const config = model && nodeConfig(nodes, model);
    if (config) runConfig(config, mode, isMavenGoal(nodes[0]));
  };

  const activate = (n: BuildNode) => {
    if (n.kind === "profile") {
      setProfile(n.profile, nextProfileChoice(n.profile, useBuild.getState().settings.maven.profiles));
      return;
    }
    if (isRunnable(n)) run([n], "run");
  };

  const contextMenu = (node: BuildNode | null, keys: Set<string>, e: MouseEvent) => {
    if (!node) return;
    e.preventDefault();
    const nodes = keys.has(node.key) ? nodesByKey(keys) : [node];
    const items: MenuItem[] = [];
    const runnable = nodes.filter(isRunnable);
    const config = isRunnable(node) && model ? nodeConfig(runnable, model) : null;
    if (config) {
      const mavenGoal = isMavenGoal(runnable[0]);
      items.push(
        { label: tx`Run '${config.name}'`, icon: "run", run: () => runConfig(config, "run", mavenGoal) },
        { label: tx`Debug '${config.name}'`, icon: "debug", run: () => runConfig(config, "debug", mavenGoal) },
        { kind: "separator" },
      );
      if (node.kind === "runConfig")
        items.push({ kind: "action", action: "run.editConfigs", arg: node.config.id, label: "Edit Configuration…" });
      else items.push({ label: "Create Run Configuration…", icon: "edit", run: () => void createRunConfig(config) });
      const triggers = triggerItems(nodes);
      if (triggers.length) items.push({ kind: "separator" }, ...triggers);
    }
    if (node.kind === "mavenProject") {
      items.push({ kind: "action", action: "maven.unlinkProjects", arg: { pom: node.project.pom } });
      items.push(
        {
          label: "Open pom.xml",
          icon: "file-maven",
          run: () =>
            void editorService().openFile(node.project.projectRoot ? node.project.pom : `${root}/${node.project.pom}`),
        },
        { kind: "action", action: "maven.reload", label: "Reload All Maven Projects" },
        {
          kind: "action",
          action: "maven.generateSources",
          arg: { pom: node.project.pom },
          label: "Generate Sources and Update Folders",
        },
        {
          kind: "action",
          action: "maven.generateWrapper",
          arg: { pom: node.project.pom },
          label: "Generate Maven Wrapper",
        },
        { kind: "action", action: "maven.executeGoal" },
        { kind: "action", action: "maven.analyzeDependencies", arg: { pom: node.project.pom } },
        { kind: "action", action: "maven.showEffectivePom", arg: { pom: node.project.pom } },
      );
    }
    if (node.kind === "dependencies")
      items.push({ kind: "action", action: "maven.analyzeDependencies", arg: { pom: node.project.pom } });
    if (node.kind === "gradleProject") {
      const file = node.project.buildFile;
      if (file)
        items.push({
          label: tx`Open ${file.split("/").pop()}`,
          icon: "file-gradle",
          run: () => void editorService().openFile(/^(?:[A-Za-z]:[\\/]|\/)/.test(file) ? file : `${root}/${file}`),
        });
      if (node.project.path === ":")
        items.push({ kind: "action", action: "gradle.unlinkProjects", arg: { buildDir: node.build.dir } });
      items.push(
        { kind: "action", action: "gradle.reload", label: "Reload Gradle Project", arg: { buildDir: node.build.dir } },
        {
          kind: "action",
          action: "gradle.executeTask",
          arg: { projectKey: gradleProjectKey(node.build, node.project) },
        },
        {
          kind: "action",
          action: "gradle.analyzeDependencies",
          arg: { buildDir: node.build.dir, gradlePath: node.project.path },
        },
      );
    }
    if (node.kind === "dependency") {
      const d = node.dependency;
      const coords = [d.groupId, d.artifactId, d.version].filter(Boolean).join(":");
      const download = (classifier: "sources" | "javadoc") =>
        d.version
          ? {
              kind: "action" as const,
              action: "maven.downloadArtifact",
              arg: { pom: node.pom, groupId: d.groupId, artifactId: d.artifactId, version: d.version, classifier },
              label: classifier === "sources" ? tx("Download Sources") : tx("Download Documentation"),
            }
          : null;
      items.push(
        {
          id: "jumpToSource",
          label: "Jump to Source",
          icon: "edit-source",
          shortcut: "F4",
          run: () => void jumpToDependencyDeclaration(node.pom, node.direct),
        },
        { label: "Copy Coordinates", icon: "copy", run: () => void writeClipboardText(coords) },
        ...[download("sources"), download("javadoc")].filter((item): item is NonNullable<typeof item> => item !== null),
      );
    }
    const contexts = nodeContexts(nodes);
    // Not for a selection with nodes a plugin can't be told about.
    const contributed = contexts.length === nodes.length ? buildNodeMenuItems(tool, contexts) : [];
    if (contributed.length) items.push(...(items.length ? [{ kind: "separator" as const }] : []), ...contributed);
    if (items.length) showContextMenu({ x: e.clientX, y: e.clientY }, items);
  };

  if (!model) {
    return (
      <div className={styles.view}>
        <div className={styles.loading}>
          {error ? (
            error
          ) : loading ? (
            <>
              <Spinner size={14} /> <T>Loading…</T>
            </>
          ) : null}
        </div>
      </div>
    );
  }

  return (
    <div className={styles.view}>
      <Toolbar tool={tool} selection={selection} />
      <Banner tool={tool} />
      <SyncOutput tool={tool} />
      <div className={styles.body}>
        <Tree<BuildNode>
          roots={roots}
          getKey={(n) => n.key}
          getLabel={nodeLabel}
          getTooltip={(n) => (n.kind === "task" ? (n.task.description ?? undefined) : undefined)}
          getChildren={getChildren}
          isExpandable={(n) => !!getChildren(n)?.length}
          expanded={expanded}
          onExpandedChange={(next) => setExpanded(tool, next)}
          onSelectionChange={(keys, lead) => {
            setSelection(nodesByKey(keys));
            if (lead) setCurrentProject(tool, nodeProject(lead));
          }}
          renderNode={(n, state) => <NodeRow node={n} state={state} />}
          onActivate={activate}
          onJumpToSource={(n) => {
            // A dependency opens its declaration in the pom.xml, as in IDEA; other rows act like Enter.
            if (n.kind !== "dependency") return false;
            void jumpToDependencyDeclaration(n.pom, n.direct);
          }}
          onContextMenu={contextMenu}
          aria-label={tool === "maven" ? "Maven projects" : "Gradle projects"}
          empty={<EmptyState title={tool === "maven" ? "No Maven projects" : "No Gradle projects"} />}
        />
      </div>
    </div>
  );
}
