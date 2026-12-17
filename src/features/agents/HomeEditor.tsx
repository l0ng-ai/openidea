/** New Task page: one prompt box with the agent and its settings; where it works in a quiet line under it. */
import clsx from "clsx";
import { useEffect, useMemo, useRef, useState } from "react";
import type { AgentConfigOption, AgentProbe, AgentTask, Branch, RecentProject, Worktree } from "@/bindings";
import { useActiveWorkspace } from "@/platform/phoneWorkspace";
import { executeAction } from "@/platform/actions";
import { call, commands } from "@/platform/ipc";
import { formatMessage, useTx, useTxTemplate } from "@/platform/i18n";
import { basename, useProject } from "@/platform/project";
import { useRemote } from "@/platform/remote";
import { Button, Icon, IconButton, Select, Spinner, T, tooltipAttrs, type SelectOption } from "@/ui";
import { defaultTaskProject } from "./project";
import { maybeEditorService, usePaneShown, type EditorInput } from "@/workbench/contributions";
import { AgentBranchPicker } from "./AgentBranchPicker";
import { CompareModelsPopup } from "./CompareModelsPopup";
import { Composer } from "./Composer";
import { useForwardComposerFocus } from "./sessionFocus";
import { SubmitButton } from "./SubmitButton";
import { canSend, emptyDraft, isPerModelOption, isPerModelOptionId, toPrompt } from "./composerModel";
import { ComposerConfigPickers } from "./ConfigPickers";
import { HermesProfilePicker } from "./HermesProfilePicker";
import { McpPicker } from "./McpPicker";
import { MemoryPicker } from "./MemoryPicker";
import { SkillsPicker } from "./SkillsPicker";
import { SwarmToggle, useSwarmAvailable } from "./SwarmToggle";
import { stripSwarmCommand } from "./swarm";

const SWARM_HINT = "<task>";
import { useEffortFocus } from "./effortFocus";
import { useAgentFontZoomSurface } from "./fontZoom";
import { AgentFontZoomIndicator } from "./AgentFontZoomIndicator";
import { HOME_KEY, isBusy, providerLogo } from "./model";
import { ADD_AGENT, providerOptions as agentOptions } from "./providerOptions";
import {
  HOME,
  NO_COMMANDS,
  clearCompareTargets,
  customModels,
  draftConfig,
  focusComposer,
  refreshProviders,
  refreshModels,
  setCompareTargets,
  setDraftMcpOverrides,
  setDraftMemoryOverrides,
  setDraftSkillOverrides,
  setDraftOption,
  startCompareTasks,
  startTask,
  updateComposer,
  updateDraft,
  useAgentCommands,
  useAgents,
  useVisibleProviders,
} from "./store";
import { useGitEnabled } from "@/platform/gitEnabled";
import { useAgentSettings } from "@/platform/agentSettings";
import { openAutomationDialog } from "./automationsModel";
import styles from "./Home.module.css";
import { useSubagentMentions } from "./subagentMentions";
import { useSwarmMentions } from "./swarmMentions";

const NO_WORKTREES: Worktree[] = [];

function splitPerModelConfig(config: Record<string, string>, options: readonly AgentConfigOption[]) {
  const perModelIds = new Set(options.filter(isPerModelOption).map((o) => o.id));
  const base: Record<string, string> = {};
  const perModel: Record<string, string> = {};
  for (const [k, v] of Object.entries(config)) (perModelIds.has(k) || isPerModelOptionId(k) ? perModel : base)[k] = v;
  return { base, perModel };
}

/** A Where picker entry: a folder the task can run in, or a fixed action. */
export interface PickedWhere {
  path: string | null;
  /** Not the window project or a workspace member: opening it may switch windows. */
  external: boolean;
}

/** Parses a Where picker value: a path (member, recent or worktree) or a fixed entry. */
export function parseWhereValue(value: string, members: readonly string[]): PickedWhere {
  if (value === WHERE_NEW_WORKTREE || value === WHERE_OPEN_FOLDER) return { path: null, external: false };
  return { path: value, external: !members.includes(value) };
}

export const WHERE_NEW_WORKTREE = "where:new-worktree";
export const WHERE_OPEN_FOLDER = "where:open-folder";

/** The Where picker's entries: the project and its members, then recent projects and repo worktrees. */
export function wherePickerOptions(
  members: readonly string[],
  recent: readonly RecentProject[],
  worktrees: readonly Worktree[],
  tx: (text: string) => string,
  isGit: boolean,
): SelectOption[] {
  const options: SelectOption[] = members.map((path) => ({
    value: path,
    label: basename(path),
    verbatim: true,
    detail: path,
    icon: "folder",
  }));
  // Remotes (ssh://, wsl://, devcontainer://) open through their own flow, which cannot carry a task yet.
  const elsewhere = recent.filter((r) => !r.path.includes("://") && r.path !== members[0] && !members.includes(r.path));
  if (elsewhere.length) {
    options.push({ value: "__recent__", label: tx("Recent projects"), section: true });
    for (const r of elsewhere)
      options.push({
        value: r.path,
        label: r.name || basename(r.path),
        verbatim: true,
        detail: [r.path, r.branch].filter(Boolean).join(" · "),
        verbatimDetail: true,
        icon: "folder",
      });
  }
  const linked = worktrees.filter((w) => !w.main && !w.prunable);
  if (linked.length) {
    options.push({ value: "__worktrees__", label: tx("Worktrees"), section: true });
    for (const w of linked)
      options.push({
        value: w.path,
        label: w.branch || basename(w.path),
        verbatim: true,
        detail: w.path,
        verbatimDetail: true,
        icon: "branch",
      });
  }
  if (isGit) options.push({ value: WHERE_NEW_WORKTREE, label: tx("New Worktree…"), icon: "branch" });
  options.push({ value: WHERE_OPEN_FOLDER, label: tx("Open Folder…"), icon: "folder-open" });
  return options;
}

/** Normalizes separators, trailing slashes, and Windows drive-letter casing for worktree matching. */
export function normalizeWorktreePath(path: string): string {
  const slashes = path.replace(/\\/g, "/").replace(/\/+$/, "");
  return /^[A-Za-z]:(?:\/|$)/.test(slashes) ? `${slashes.slice(0, 1).toLowerCase()}${slashes.slice(1)}` : slashes;
}

function matchLiveWorktree(cwd: string, liveByPath: ReadonlyMap<string, Worktree>): Worktree | undefined {
  const normCwd = normalizeWorktreePath(cwd);
  const exact = liveByPath.get(normCwd);
  if (exact) return exact;
  for (const [wtRoot, wt] of liveByPath) {
    if (normCwd.startsWith(`${wtRoot}/`)) return wt;
  }
  return undefined;
}

export interface ReusableWorktree {
  cwd: string;
  branch: string | null;
  title: string;
  updatedMs: number;
}

/**
 * Picks up to 8 live reusable worktrees for `root`.
 * When `worktreesLoaded` is true, strictly filters against `worktrees` (matching both exact
 * worktree roots and subdirectory project checkouts across Windows/POSIX path formats) so
 * deleted/pruned worktrees are never offered even when zero live secondary worktrees exist.
 */
export function selectReusableWorktrees(
  tasks: Iterable<AgentTask>,
  worktrees: readonly Worktree[],
  worktreesLoaded: boolean,
  root: string,
  fallbackProjectRoot: string,
): ReusableWorktree[] {
  const liveByPath = new Map(
    worktrees.filter((w) => !w.main && !w.prunable).map((w) => [normalizeWorktreePath(w.path), w]),
  );
  const normRoot = root ? normalizeWorktreePath(root) : "";
  const seen = new Set<string>();
  const out: ReusableWorktree[] = [];
  const candidates = [...tasks]
    .filter((t) => {
      if (t.isolation !== "worktree") return false;
      const taskRoot = t.projectRoot ?? fallbackProjectRoot;
      if (normRoot && taskRoot && normalizeWorktreePath(taskRoot) !== normRoot) return false;
      return worktreesLoaded ? matchLiveWorktree(t.cwd, liveByPath) !== undefined : t.status !== "archived";
    })
    .sort((a, b) => (b.updatedMs ?? b.createdMs ?? 0) - (a.updatedMs ?? a.createdMs ?? 0));
  for (const t of candidates) {
    const live = matchLiveWorktree(t.cwd, liveByPath);
    const key = live ? normalizeWorktreePath(live.path) : normalizeWorktreePath(t.cwd);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      cwd: t.cwd,
      branch: live?.branch ?? t.branch ?? null,
      title: t.title,
      updatedMs: t.updatedMs ?? t.createdMs ?? 0,
    });
    if (out.length >= 8) break;
  }
  return out;
}

export function HomeEditor({ docked = false, input }: { docked?: boolean; input?: EditorInput }) {
  const tx = useTx();
  const txTemplate = useTxTemplate();
  const draft = useAgents((s) => s.draft);
  const providers = useVisibleProviders();
  const history = useAgents((s) => s.history);
  const composer = useAgents((s) => s.composers.get(HOME)) ?? emptyDraft();
  const group = useAgents((s) => s.organize.groups.find((g) => g.id === s.homeGroup?.id));
  const remote = useRemote((s) => s.session !== null);
  const project = useProject((s) => s.project);
  const phone = useActiveWorkspace((s) => docked && s.current);
  const [selected, setSelected] = useState(
    () =>
      defaultTaskProject(project, maybeEditorService()?.activePath() ?? null, draft.projectRoot) ??
      draft.chosenRoot ??
      null,
  );
  const members = project?.workspace?.projects ?? [];
  // The picked root: a member, or a folder from the Where picker that lives elsewhere.
  const root = members.includes(selected ?? "") ? selected! : (draft.chosenRoot ?? members[0] ?? project?.root ?? "");
  const rootIsMember = members.includes(root);
  // A folder outside this window's workspace: opening it may switch windows.
  const elsewhere = !!root && !rootIsMember && root !== project?.root;
  // Send to Agent resolves references against the project picked here.
  useEffect(() => {
    if (rootIsMember && members.length && draft.projectRoot !== root) updateDraft({ projectRoot: root });
  }, [members.length, root, rootIsMember, draft.projectRoot]);
  // A window without a project yet has no fact to show: the where row stays empty until it does.
  const projectLabel = members.length ? basename(root) : project?.name;
  const [repoState, setRepoState] = useState<{
    root: string;
    branches: Branch[];
    worktrees: Worktree[];
    worktreesLoaded: boolean;
    current: string | null;
    isGit: boolean;
  } | null>(null);
  const [repoRefreshTick, setRepoRefreshTick] = useState(0);
  const repoLoaded = repoState?.root === root;
  const branches = repoLoaded ? repoState.branches : [];
  const worktrees = repoLoaded ? repoState.worktrees : NO_WORKTREES;
  const worktreesLoaded = repoLoaded && (repoState?.worktreesLoaded ?? false);
  const current = repoLoaded ? repoState.current : null;
  const tasks = useAgents((s) => s.tasks);
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const addContextRef = useRef<HTMLButtonElement>(null);
  const addAnchor = { button: addContextRef, placement: "bottom-start" } as const;
  const [mcpOpenRequest, setMcpOpenRequest] = useState(0);
  const [skillsOpenRequest, setSkillsOpenRequest] = useState(0);
  const [memoryOpenRequest, setMemoryOpenRequest] = useState(0);
  const [compareOpen, setCompareOpen] = useState(false);
  // Kept mounted while another tab shows: what changed meanwhile is read again when it shows.
  const shown = usePaneShown();

  // Agents installed in Settings (its own window) show up when this one is back in front.
  useEffect(() => {
    const refresh = () => void refreshProviders();
    refresh();
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, []);

  useEffect(() => {
    if (!shown) return;
    let live = true;
    const repo = elsewhere ? root : project?.workspace ? root : null;
    const loadWorktrees =
      typeof commands.vcsWorktrees === "function"
        ? call(commands.vcsWorktrees(repo)).then(
            (list) => ({ list, loaded: true }),
            () => ({ list: [] as Worktree[], loaded: false }),
          )
        : Promise.resolve({ list: [] as Worktree[], loaded: false });
    void Promise.all([call(commands.vcsBranchInfo(repo)), call(commands.vcsBranches(repo)), loadWorktrees])
      .then(([info, list, wt]) => {
        if (!live) return;
        setRepoState({
          root,
          branches: list,
          worktrees: wt.list,
          worktreesLoaded: wt.loaded,
          current: info.head,
          isGit: true,
        });
      })
      .catch(() => {
        if (live)
          setRepoState({
            root,
            branches: [],
            worktrees: [],
            worktreesLoaded: false,
            current: null,
            isGit: false,
          });
      });
    return () => {
      live = false;
    };
  }, [root, elsewhere, shown, repoRefreshTick]);

  const provider = providers.find((p) => p.id === draft.provider) ?? providers[0];
  const probe = useProbe(provider?.installed ? provider.id : null, provider?.command, shown);
  const catalog = useAgents((s) => s.modelCatalogs.get(provider?.id ?? ""));
  const requestingModels = useAgents((s) => s.modelRequests.has(provider?.id ?? ""));
  const requestTarget = useAgents((s) => s.modelRequestTargets.get(provider?.id ?? ""));
  const { defaults, conversationWidth, newTaskApprovals } = useAgentSettings();
  const providerDefaults = (provider && defaults[provider.id]) || {};
  const config = draftConfig(provider, draft, providerDefaults, newTaskApprovals);
  const model = config.find((o) => o.category === "model");
  const selectedModel = model?.current ?? null;
  const selectedModelRef = useRef(selectedModel);
  useEffect(() => {
    selectedModelRef.current = selectedModel;
  }, [selectedModel]);
  const attemptedModels = useRef(new Set<string>());
  const launch = provider && JSON.stringify([provider.program, provider.args, provider.env, provider.command]);
  useEffect(() => {
    if (!provider?.installed) return;
    const refresh = () => void refreshModels(provider.id, false, selectedModelRef.current);
    refresh();
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [provider?.id, provider?.installed, launch, project?.root]);
  const unknownModelSettings =
    !!selectedModel &&
    !!model?.values.some((v) => v.value === selectedModel) &&
    !customModels(provider)?.includes(selectedModel) &&
    !Object.hasOwn((catalog ?? provider)?.thoughtLevels ?? {}, selectedModel);
  useEffect(() => {
    if (!provider?.installed || !selectedModel || !unknownModelSettings) return;
    const key = JSON.stringify([provider.id, launch, project?.root, selectedModel]);
    if (requestTarget === selectedModel) attemptedModels.current.add(key);
    if (requestingModels || catalog?.refreshing || attemptedModels.current.has(key)) return;
    attemptedModels.current.add(key);
    void refreshModels(provider.id, false, selectedModel);
  }, [
    provider?.id,
    provider?.installed,
    launch,
    project?.root,
    selectedModel,
    unknownModelSettings,
    requestingModels,
    catalog,
    requestTarget,
  ]);
  const currentModelRequest = requestTarget === undefined || requestTarget === selectedModel;
  const homeRoot = useRef<HTMLDivElement>(null);
  const { zoomStyle, customChat, indicator } = useAgentFontZoomSurface(homeRoot, input?.key ?? HOME_KEY, docked);
  const unavailableModel = config.some(
    (o) =>
      o.category === "model" &&
      draft.config[o.id] !== undefined &&
      !o.values.some((v) => v.value === draft.config[o.id]),
  );
  const effortAnnouncement = useEffortFocus(homeRoot, shown && !starting && !unavailableModel, config, setDraftOption);
  const rawAgentCommands = useAgentCommands(provider?.id, null, provider?.commands ?? NO_COMMANDS);
  const agentCommands = useMemo(
    () =>
      remote || rawAgentCommands.some((c) => c.name === "swarm")
        ? rawAgentCommands
        : [
            ...rawAgentCommands,
            {
              name: "swarm",
              description: tx("Plan a team of agents that work on this in parallel"),
              hint: SWARM_HINT,
            },
          ],
    [rawAgentCommands, remote, tx],
  );
  const providerOptions: SelectOption[] = agentOptions(providers, tx);

  // When the editor area focuses this tab's wrapper ([data-editor-focus]), hand focus on to the
  // Composer so typing goes straight into the prompt box (#8736). The same pattern is used by
  // CliEditor and DiffEditor to forward focus to their own input.
  useEffect(() => {
    if (!shown) return;
    const el = homeRoot.current;
    const host = el?.closest<HTMLElement>("[data-editor-focus]");
    if (!host) return;
    const onFocus = (e: FocusEvent) => {
      if (e.target === host) focusComposer(HOME);
    };
    host.addEventListener("focus", onFocus);
    if (document.activeElement === host) focusComposer(HOME);
    return () => host.removeEventListener("focus", onFocus);
  }, [shown]);
  // Without git under the project there are no worktrees: force the local checkout.
  const gitOn = useGitEnabled();
  const isGit =
    gitOn &&
    (elsewhere
      ? repoLoaded && repoState.isGit
      : project?.workspace
        ? repoState?.root === root && repoState.isGit
        : (project?.isGit ?? false));
  const compareTargets = draft.compareTargets ?? [];
  const compareActive = compareTargets.length >= 2;
  const isolation = isGit ? draft.isolation : "local";
  const base = draft.base ?? current;
  const reusableWorktrees = useMemo(
    () =>
      !compareActive && isGit && repoLoaded
        ? selectReusableWorktrees(tasks.values(), worktrees, worktreesLoaded, root, project?.root ?? "")
        : [],
    [compareActive, isGit, repoLoaded, tasks, worktrees, worktreesLoaded, root, project?.root],
  );
  const selectedWorktree =
    !compareActive && isolation === "worktree" && draft.worktreePath
      ? (reusableWorktrees.find((w) => normalizeWorktreePath(w.cwd) === normalizeWorktreePath(draft.worktreePath!)) ??
        null)
      : null;
  const isolationValue = selectedWorktree ? `wt:${selectedWorktree.cwd}` : isolation;
  const checkout = selectedWorktree?.cwd ?? root;
  const shared =
    phone &&
    isGit &&
    [...tasks.values()].find(
      (task) =>
        !task.remote && isBusy(task.status) && normalizeWorktreePath(task.cwd) === normalizeWorktreePath(checkout),
    );
  const chooseAgent = (id: string) =>
    id === ADD_AGENT ? void executeAction("agents.addAgent") : updateDraft({ provider: id, config: {} });
  const createInWorktree = () => updateDraft({ isolation: "worktree", isolationChosen: true, worktreePath: null });
  const swarmPrompt = remote || compareActive ? null : stripSwarmCommand(composer.text);
  const swarmOn = !remote && !compareActive && (!!draft.swarm || swarmPrompt !== null);
  const mentions = useSubagentMentions(useSwarmMentions(swarmOn), provider);
  const swarmAvailable = useSwarmAvailable(!remote);
  const setSwarm = (on: boolean) => {
    if (on && compareActive) clearCompareTargets();
    updateDraft({ swarm: on });
    const rest = stripSwarmCommand(composer.text);
    if (!on && rest !== null) updateComposer(HOME, { text: rest });
  };
  const compareValid =
    !compareActive ||
    compareTargets.every((slot) => {
      const p = providers.find((item) => item.id === slot.provider);
      return !!p && (p.installed || p.source.kind !== "builtin" || p.commandOverridden);
    });
  const canStart =
    canSend(composer) &&
    (compareActive
      ? compareValid
      : (swarmPrompt === null || swarmPrompt.trim() !== "" || composer.images.length > 0) &&
        !!provider?.installed &&
        !unavailableModel) &&
    !starting &&
    (!rootIsMember || !project?.workspace || repoState?.root === root);

  const openMcp = () => setMcpOpenRequest((n) => n + 1);
  const openSkills = () => setSkillsOpenRequest((n) => n + 1);
  const openMemory = () => setMemoryOpenRequest((n) => n + 1);
  const openCompare = () => {
    if (draft.swarm) updateDraft({ swarm: false });
    // Seed with current single-agent selection when opening Compare Models for the first time.
    if (compareTargets.length === 0 && provider?.installed) {
      const seedConfig: Record<string, string> = {
        ...splitPerModelConfig(draft.config, config).base,
        ...(selectedModel ? draft.thoughtLevels?.[selectedModel] : undefined),
      };
      if (model && selectedModel && seedConfig[model.id] === undefined) {
        seedConfig[model.id] = selectedModel;
      }
      setCompareTargets([{ id: `cmp-seed-${Date.now()}`, provider: provider.id, config: seedConfig }]);
    }
    setCompareOpen(true);
  };
  useForwardComposerFocus(homeRoot, shown);
  // The agent shows as its icon; its name and version are in the tooltip.
  const agentTitle = [provider?.name ?? tx("Agent"), probe?.version].filter(Boolean).join(" ");

  // The Where picker's external entries: recent projects and the repo's live worktrees.
  const [recent, setRecent] = useState<RecentProject[]>([]);
  useEffect(() => {
    if (!shown) return;
    let live = true;
    void commands
      .recentProjects()
      .then((list: RecentProject[]) => live && setRecent(list))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [shown]);
  const pickWhere = async (value: string) => {
    if (value === WHERE_NEW_WORKTREE) {
      const { showNewWorktree } = await import("@/features/vcs/NewWorktreeDialog");
      showNewWorktree({
        repo: root || project?.root || null,
        onCreated: (path) => {
          setSelected(path);
          updateDraft({ chosenRoot: path, base: null, worktreePath: null });
        },
      });
      return;
    }
    if (value === WHERE_OPEN_FOLDER) {
      const { open } = await import("@/platform/dialog");
      const picked = await open({
        directory: true,
        multiple: false,
        title: tx("Choose a folder for the task"),
        defaultPath: useProject.getState().settings?.general?.defaultProjectDirectory?.trim() || undefined,
      });
      const path = Array.isArray(picked) ? picked[0] : picked;
      if (!path) return;
      setSelected(path);
      updateDraft({ chosenRoot: path, base: null, worktreePath: null });
      return;
    }
    const where = parseWhereValue(value, members);
    if (!where.path) return;
    setSelected(where.path);
    updateDraft({
      chosenRoot: where.external ? where.path : null,
      ...(where.external ? {} : { projectRoot: where.path }),
      base: null,
      worktreePath: null,
    });
  };

  const start = () => {
    if (!canStart) return;
    setStarting(true);
    setError(null);
    const elsewhere = !!root && !rootIsMember && root !== project?.root;
    const done = (p: Promise<unknown>) =>
      p.catch((e: unknown) => setError(e instanceof Error ? e.message : String(e))).finally(() => setStarting(false));
    if (elsewhere) {
      // A folder outside the workspace: opening it decides the window, the task starts there.
      // Compare drafts and Swarm carry into the destination like a local Start would.
      const compareSlots = compareActive ? compareTargets : [];
      const swarmText = !compareActive ? stripSwarmCommand(composer.text) : null;
      const swarmOn = !compareActive && (!!draft.swarm || swarmText !== null);
      done(
        (async () => {
          const { openProjectWithPolicy } = await import("@/features/app/windows");
          const opened = await openProjectWithPolicy(root, [], null, {
            prompt: toPrompt(swarmText !== null ? { ...composer, text: swarmText } : composer),
            provider: provider?.id ?? draft.provider,
            config: config
              .filter((o) => o.values.some((v) => v.value === o.current))
              .map((o) => ({ id: o.id, value: o.current! })),
            isolation,
            base: isolation === "worktree" && !selectedWorktree ? draft.base : null,
            worktreePath: selectedWorktree?.cwd ?? null,
            mcpOverrides: draft.mcpOverrides ?? {},
            skillOverrides: draft.skillOverrides ?? {},
            memoryOverrides: draft.memoryOverrides ?? null,
            idle: false,
            swarm: swarmOn,
            ...(compareSlots.length >= 2
              ? {
                  compareTargets: compareSlots.map((slot) => ({ provider: slot.provider, config: slot.config })),
                  compareJudge: draft.compareJudge
                    ? { provider: draft.compareJudge.provider, config: draft.compareJudge.config }
                    : null,
                }
              : {}),
          });
          if (!opened) return; // Cancelled: keep the draft for the next Start.
          if (
            useProject.getState().project?.root === root ||
            useProject.getState().project?.workspace?.projects.includes(root)
          )
            await (compareActive
              ? startCompareTasks(isolation, root)
              : startTask(isolation, root, selectedWorktree?.cwd ?? null));
          else updateDraft({ chosenRoot: null });
        })(),
      );
      return;
    }
    const projectArg = project?.workspace ? root : null;
    const run = compareActive
      ? startCompareTasks(isolation, projectArg)
      : startTask(isolation, projectArg, selectedWorktree?.cwd ?? null);
    done(run);
  };

  // The picked folder may not be listed (Open Folder…, a fresh worktree): keep the trigger filled.
  const whereOptions = wherePickerOptions(
    members.length ? members : project?.root ? [project.root] : [],
    recent,
    worktrees,
    tx,
    isGit,
  );
  if (root && !whereOptions.some((o) => o.value === root)) {
    const at = whereOptions.findIndex((o) => o.value === "__recent__");
    whereOptions.splice(at === -1 ? whereOptions.length - 2 : at, 0, {
      value: root,
      label: basename(root),
      verbatim: true,
      detail: root,
      icon: "folder",
    });
  }
  return (
    <div
      ref={homeRoot}
      className={clsx(
        styles.home,
        docked && styles.docked,
        conversationWidth === "wide" && styles.wideWidth,
        conversationWidth === "full" && styles.fitWidth,
      )}
      style={zoomStyle}
      data-agent-custom-chat={customChat ? "" : undefined}
    >
      {/* In the tool window the box sits at the bottom, with the question as a hint line just above it. */}
      {docked && !phone && (
        <div className={styles.dockedIntro}>
          <h1 className={styles.heading}>
            <T>What should the agent do?</T>
          </h1>
        </div>
      )}
      <div className={styles.inner}>
        {(!docked || phone) && (
          <div className={styles.hero}>
            {phone && provider && <Icon name={providerLogo(provider)} size={28} />}
            <h1 className={styles.heading}>
              <T>What should the agent do?</T>
            </h1>
          </div>
        )}
        <Composer
          id={HOME}
          optimization={
            !compareActive && !remote && project?.trusted !== false && provider?.installed && !unavailableModel
              ? { provider: provider.id, config }
              : undefined
          }
          mentions={mentions}
          className={docked ? styles.dockedComposer : styles.composer}
          autoFocus={shown && !phone}
          placeholder={docked ? "Describe a task…" : "Describe a task. @ for files, / for commands"}
          root={root}
          projectRoot={root}
          commands={agentCommands}
          history={history}
          config={config}
          onConfig={setDraftOption}
          onSubmit={start}
          addContextRef={addContextRef}
          onOpenMcp={openMcp}
          onOpenSkills={openSkills}
          onOpenMemory={openMemory}
          disabled={!canStart}
          addMenu={[
            ...(!remote
              ? [
                  {
                    id: "swarm",
                    label: "Swarm",
                    icon: "swarm",
                    checked: swarmOn,
                    disabled: !swarmAvailable && !swarmOn,
                    run: () => setSwarm(!swarmOn),
                  },
                ]
              : []),
            { id: "compare", label: "Compare Models…", icon: "scale", run: openCompare },
            { kind: "separator" },
            ...(provider
              ? [
                  { id: "mcp", label: "MCP Servers…", icon: "plugin", run: openMcp },
                  { id: "skills", label: "Skills…", icon: "skills", run: openSkills },
                  { id: "memory", label: "Memory…", icon: "memory", run: openMemory },
                ]
              : []),
            { kind: "separator" },
            {
              id: "automation",
              label: "New Agent Automation…",
              icon: "clock",
              run: () =>
                openAutomationDialog({
                  prefillPrompt: composer.text.trim(),
                  prefillSettings: {
                    projectRoot: root || null,
                    isolation,
                    base: isolation === "worktree" ? draft.base : null,
                    provider: provider?.id ?? draft.provider,
                    config: config.filter(
                      (o) => o.category !== "permissions" && o.category !== "approval" && o.category !== "mode",
                    ),
                    mcpOverrides: draft.mcpOverrides,
                    skillOverrides: draft.skillOverrides,
                    memoryOverrides: draft.memoryOverrides,
                  },
                }),
            },
          ]}
          toolbar={
            <>
              {!compareActive && (
                <ComposerConfigPickers
                  agentName={provider?.name ?? tx("Agent")}
                  agentPicker={(phone) => (
                    <>
                      {!remote && !phone && <SwarmToggle on={swarmOn} available={swarmAvailable} onChange={setSwarm} />}
                      <span
                        className={styles.agentPicker}
                        {...tooltipAttrs(swarmOn ? `${tx("Coordinator")}: ${agentTitle}` : agentTitle, undefined, true)}
                      >
                        <Select
                          variant="ghost"
                          aria-label={swarmOn ? tx("Coordinator") : "Agent"}
                          value={provider?.id ?? null}
                          options={providerOptions}
                          renderValue={(o) =>
                            phone ? (o?.label ?? agentTitle) : o?.icon ? <Icon name={o.icon} size={14} /> : <T>Agent</T>
                          }
                          onChange={chooseAgent}
                        />
                      </span>
                    </>
                  )}
                  extraControls={(phone) => (
                    <>
                      <HermesProfilePicker
                        phone={phone}
                        provider={provider?.id}
                        onChange={(id) => updateDraft({ provider: id, config: {} })}
                      />
                      {!remote && phone && (
                        <SwarmToggle phone on={swarmOn} available={swarmAvailable} onChange={setSwarm} />
                      )}
                    </>
                  )}
                  config={config}
                  provider={provider?.id}
                  onChange={setDraftOption}
                  modelRefresh={
                    provider?.installed
                      ? {
                          draft: true,
                          refreshing: requestingModels || (catalog?.refreshing ?? false),
                          loadingSettings: unknownModelSettings && (requestingModels || (catalog?.refreshing ?? false)),
                          retryAtMs:
                            currentModelRequest || (!unknownModelSettings && !catalog?.error)
                              ? (catalog?.retryAtMs ?? null)
                              : null,
                          error: !requestingModels && currentModelRequest ? (catalog?.error ?? null) : null,
                          onRefresh: () => void executeAction("agents.refreshModels", null),
                        }
                      : undefined
                  }
                />
              )}
              <span className={styles.compareAnchor}>
                {compareActive ? (
                  <>
                    <button
                      type="button"
                      className={styles.compareChip}
                      aria-haspopup="dialog"
                      aria-expanded={compareOpen}
                      onClick={() => setCompareOpen((v) => !v)}
                      title={tx("Configure model comparison")}
                    >
                      <Icon name="scale" size={13} />
                      <span>
                        {draft.compareJudge
                          ? tx`${compareTargets.length} models · Judge`
                          : tx`${compareTargets.length} models`}
                      </span>
                    </button>
                    <IconButton size="small" icon="close" title="Exit model comparison" onClick={clearCompareTargets} />
                  </>
                ) : null}
              </span>
              <CompareModelsPopup
                open={compareOpen}
                anchor={addContextRef}
                targets={compareTargets}
                judge={draft.compareJudge ?? null}
                onChange={(nextTargets, nextJudge) => setCompareTargets(nextTargets, nextJudge)}
                onClear={() => {
                  clearCompareTargets();
                  setCompareOpen(false);
                }}
                onClose={() => {
                  // If only 1 model was left selected, return cleanly to single-model mode on that model.
                  if (compareTargets.length === 1) {
                    const sole = compareTargets[0]!;
                    const soleProvider = providers.find((p) => p.id === sole.provider);
                    const soleOpts = draftConfig(
                      soleProvider,
                      Object.entries(sole.config).map(([id, value]) => ({ id, value })),
                      defaults[sole.provider] || {},
                      newTaskApprovals,
                    );
                    const soleModel = soleOpts.find((o) => o.category === "model")?.current ?? null;
                    const { base: nextConfig, perModel: nextPerModel } = splitPerModelConfig(sole.config, soleOpts);
                    const nextThoughtLevels = {
                      ...(sole.provider === draft.provider ? draft.thoughtLevels : undefined),
                    };
                    if (soleModel) {
                      if (Object.keys(nextPerModel).length > 0) nextThoughtLevels[soleModel] = nextPerModel;
                      else delete nextThoughtLevels[soleModel];
                    }
                    updateDraft({
                      provider: sole.provider,
                      config: nextConfig,
                      thoughtLevels: nextThoughtLevels,
                      compareTargets: [],
                      compareJudge: null,
                      compareIsolationChosen: false,
                    });
                  }
                  setCompareOpen(false);
                }}
              />
              {provider && (
                <McpPicker
                  swarm={swarmOn}
                  provider={provider.id}
                  overrides={draft.mcpOverrides}
                  onChange={setDraftMcpOverrides}
                  openRequest={mcpOpenRequest}
                  externalAnchor={addAnchor}
                />
              )}
              {provider && (
                <SkillsPicker
                  provider={provider.id}
                  overrides={draft.skillOverrides}
                  onChange={setDraftSkillOverrides}
                  openRequest={skillsOpenRequest}
                  externalAnchor={addAnchor}
                />
              )}
              {provider && (
                <MemoryPicker
                  provider={provider.id}
                  overrides={draft.memoryOverrides}
                  onChange={setDraftMemoryOverrides}
                  openRequest={memoryOpenRequest}
                  externalAnchor={addAnchor}
                />
              )}
            </>
          }
          actions={
            compareActive ? (
              <Button
                variant="primary"
                size="small"
                icon={starting ? undefined : "arrow-up"}
                disabled={!canStart}
                onClick={start}
              >
                {starting && <Spinner size={12} />}
                <span>{starting ? tx("Starting…") : tx`Run ${compareTargets.length} Attempts`}</span>
              </Button>
            ) : (
              <SubmitButton
                label={starting ? "Starting…" : swarmOn ? "Start Swarm" : phone ? "Create Task" : "Start"}
                pending={starting}
                disabled={!canStart}
                onClick={start}
              />
            )
          }
        />
        {/* Under the box: where the agent works. Project and checkout on the left, the branch on the right. */}
        <div className={styles.where}>
          {group && (
            <span className={styles.project} title={`${tx("Group")}: ${group.name}`}>
              <Icon name="folder" size={14} />
              <span className={styles.label}>
                {tx("Group")}: {group.name}
              </span>
              <IconButton
                size="small"
                icon="close"
                title="No Group"
                onClick={() => useAgents.setState({ homeGroup: null })}
              />
            </span>
          )}
          {(projectLabel || members.length > 1) && !phone && (
            <Select
              variant="ghost"
              aria-label={tx("Project")}
              className={styles.projectPicker}
              value={root || null}
              options={whereOptions}
              onChange={(value) => void pickWhere(value)}
            />
          )}
          {isGit && (
            <Select
              variant="ghost"
              aria-label="Isolation"
              alignDetails
              value={isolationValue}
              options={[
                {
                  value: "local",
                  label: tx("Local checkout"),
                  icon: "folder",
                  detail: tx("edits your files directly"),
                },
                {
                  value: "worktree",
                  label: tx("New worktree"),
                  icon: "branch",
                  detail: compareActive ? tx("one worktree per attempt") : tx("away from your changes"),
                },
                ...(reusableWorktrees.length > 0
                  ? [
                      { value: "__existing_worktrees__", label: "Existing worktrees", section: true },
                      ...reusableWorktrees.map((wt) => ({
                        value: `wt:${wt.cwd}`,
                        label: wt.branch || basename(wt.cwd),
                        verbatim: true,
                        icon: "branch" as const,
                        detail: wt.title,
                        verbatimDetail: true,
                      })),
                    ]
                  : []),
              ]}
              renderValue={(o) => {
                if (o?.value.startsWith("wt:")) {
                  return `${tx("Worktree")} · ${basename(o.value.slice(3))}`;
                }
                return o?.value === "worktree" ? tx("Worktree") : tx("Local");
              }}
              onChange={(next) => {
                if (next.startsWith("wt:")) {
                  updateDraft({ isolation: "worktree", isolationChosen: true, worktreePath: next.slice(3) });
                } else {
                  updateDraft({
                    isolation: next as "local" | "worktree",
                    isolationChosen: true,
                    ...(compareActive ? { compareIsolationChosen: true } : {}),
                    worktreePath: null,
                  });
                }
              }}
            />
          )}
          {/* A folder that isn't a repository has no branch: the one Git found below it isn't where the agent runs. */}
          {isolation === "local" && isGit && current && (
            <AgentBranchPicker
              mode="checkout"
              repo={elsewhere ? root : project?.workspace ? root : null}
              branches={branches}
              value={current}
              onCheckedOut={() => setRepoRefreshTick((n) => n + 1)}
            />
          )}
          {isolation === "worktree" && !selectedWorktree && branches.length > 0 && (
            <AgentBranchPicker
              mode="base"
              branches={branches}
              value={base}
              onSelectBase={(b) => updateDraft({ base: b === current ? null : b })}
            />
          )}
          {isolation === "worktree" && selectedWorktree && (
            <span className={styles.project} title={selectedWorktree.cwd}>
              <Icon name="branch" size={13} />
              <span className={styles.label}>{selectedWorktree.branch ?? basename(selectedWorktree.cwd)}</span>
            </span>
          )}
        </div>
        {shared && (
          <div className={styles.shared} role="status">
            <strong>{tx`${shared.title} is using ${shared.branch || current || checkout}`}</strong>
            <span>
              <T>A separate worktree keeps the changes apart.</T>
            </span>
            {reusableWorktrees.length > 0 && !compareActive && (isolation === "local" || selectedWorktree) && (
              <Button variant="ghost" icon="branch" onClick={createInWorktree}>
                New Git worktree
              </Button>
            )}
          </div>
        )}
        {/* Notes under the box don't take part in centring, so the box stays put as they come and go. */}
        <div className={styles.notes}>
          {swarmOn && (
            <p className={styles.note}>
              <T>The agent adds members as the work needs them, each in its own task. Uses more of your quota.</T>
            </p>
          )}
          {effortAnnouncement && (
            <p className={styles.note} role="status" aria-live="polite" aria-atomic="true">
              {tx("Effort: {level}").replace("{level}", effortAnnouncement)}
            </p>
          )}
          {!compareActive && unavailableModel && (
            <p className={styles.warning} role="alert">
              <T>Choose another model before starting.</T>
            </p>
          )}
          {probe?.error && (
            <p className={styles.warning}>
              {formatMessage(tx("{provider} didn't start: {error}"), {
                provider: provider?.name ?? probe.provider,
                error: probe.error,
              })}
            </p>
          )}
          {(error || (provider && !provider.installed)) && (
            <p
              className={error || !provider?.installed ? styles.warning : styles.note}
              role={error ? "alert" : undefined}
            >
              {error ?? txTemplate(`${provider?.command ?? ""} was not found on PATH`)}
            </p>
          )}
        </div>
      </div>
      <AgentFontZoomIndicator indicator={indicator} />
    </div>
  );
}

/** Rechecks the installed agent when this page is shown or its window regains focus; opens no session. */
function useProbe(provider: string | null, command: string | undefined, shown: boolean): AgentProbe | null {
  const [probe, setProbe] = useState<AgentProbe | null>(null);
  useEffect(() => {
    if (!provider || !shown) return;
    let live = true;
    let pending = false;
    const refresh = () => {
      if (pending) return;
      pending = true;
      call(commands.agentProbe(provider, true))
        .then((p) => live && setProbe(p))
        .catch(() => {})
        .finally(() => {
          pending = false;
        });
    };
    refresh();
    window.addEventListener("focus", refresh);
    return () => {
      live = false;
      window.removeEventListener("focus", refresh);
    };
  }, [provider, command, shown]);
  return probe?.provider === provider ? probe : null;
}
