import { branchesByRepo } from "./multiRoot";
import { reviewCount, useReviews } from "./reviewStore";
import { fileCount } from "./model";
/** Title bar branch widget (branch name + incoming / outgoing markers) + Branches popup. */
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import clsx from "clsx";
import { create } from "zustand";
import type { Branch } from "@/bindings";
import { executeAction, useActions } from "@/platform/actions";
import { useContextKeys } from "@/platform/context";
import { useFormFactor } from "@/platform/formFactor";
import { useProject } from "@/platform/project";
import { bindingsFor, normalizeBinding, registerKeyClaim, shortcutLabel, strokeOf } from "@/platform/keymap";
import {
  BarButton,
  HighlightedText,
  Icon,
  IconButton,
  List,
  listNavigate,
  Menu,
  MenuList,
  PickerPopup,
  SearchField,
  firstSelectable,
  type MenuItem,
  T,
} from "@/ui";
import { useRowHeight } from "@/ui/density";
import { isGitActionArgument, useGitBranchActions } from "@/workbench/gitActions";
import type { PopupAnchor } from "@/ui/Popup";
import { isSubmenuAim, type MenuPointer } from "@/ui/menuAim";
import { useActiveRepository, useWidgetBranch } from "./activeRepository";
import {
  buildBranchRows,
  popupActionLabel,
  preferredBranchRow,
  scopedExpansion,
  withExpanded,
  type BranchRow,
  type PopupAction,
} from "./branches";
import { branchPresentation, extensionPopupActions, useBranchWidgetExtensions } from "./branchWidgetExtensions";
import { branchMenu, commonBranchMenu, inRepo, tagMenu } from "./branchMenu";
import { recentBranches, configuredRemoteNames, toggleFavoriteBranch, useFavoriteBranchesOf } from "./branchOps";
import { gitBranchPopupActions } from "./gitPluginActions";
import { inProgress, operationTitle, type InProgress } from "./operations";
import {
  branchRepositoryRoots,
  buildMultiRepoRows,
  preferredRepoRow,
  repoHeadLabel,
  widgetShowsRepo,
  type RepoEntry,
  type RepoRow,
} from "./repoBranches";
import {
  branchLines,
  currentRepo,
  currentRepoRoot,
  focusRepo,
  loadBranches,
  repoName,
  tagLines,
  unfetchedBranch,
  useVcs,
  useVcsKind,
  vcsKindOf,
} from "./store";
import { vcsIcon } from "./vcsKind";
import { useBranchWorktrees } from "./worktrees";
import { BranchSync } from "./BranchSync";
import { summarizeBranchSync, type BranchSyncSummary } from "./branchSyncState";
import { FetchButton } from "./FetchButton";
import { RepoSwatch } from "./RepoColor";
import { showBranchSync } from "./SyncCommitsPopup";
import { outgoingCount, outgoingDestination, type SyncDirection } from "./syncCommits";
import styles from "./BranchWidget.module.css";
import { tx } from "@/platform/i18n";
import { useWorkflowSettings } from "@/platform/workflowSettings";
import { branchWidgetAnchor, useBranchesPopup, type BranchWidgetPlace } from "./branchesPopupState";

export { showBranchesPopup, STATUS_BRANCH_WIDGET, useBranchesPopup } from "./branchesPopupState";

/** `active` until the user moves: a new filter selects the row IDEA prefers for it. */
const PREFERRED = -1;

function pickActive<R>(
  rows: readonly R[],
  active: number,
  isSection: (r: R) => boolean,
  preferred: () => number,
): number {
  if (active === PREFERRED) {
    const i = preferred();
    if (i >= 0) return i;
  } else if (rows[active] && !isSection(rows[active]!)) return active;
  return firstSelectable(rows, isSection);
}

export function headLabel(branch: { head: string | null; headCommit: string | null } | null): string {
  if (!branch) return "";
  if (branch.head) return branch.head;
  return branch.headCommit ? branch.headCommit.slice(0, 8) : tx("No commits");
}

function useBranchRepositories(current: string | null) {
  const roots = useVcs((s) => s.roots);
  const branchRoots = useVcs((s) => s.branchRoots);
  return useMemo(() => branchRepositoryRoots(roots, branchRoots, current), [roots, branchRoots, current]);
}

export function StatusBranchWidget() {
  return <BranchWidget place="status" />;
}

export function BranchWidget({ place = "toolbar" }: { place?: BranchWidgetPlace }) {
  const changed = useReviews(reviewCount);
  const reviewLabel = tx`Review ${fileCount(changed)}`;
  const available = useVcs((s) => s.available);
  const current = useActiveRepository();
  const roots = useBranchRepositories(current);
  const count = roots.length;
  const branch = useWidgetBranch(current);
  const kind = useVcsKind(current);
  const heads = useVcs((s) => s.heads);
  const branchRoot = useVcs((s) => (current ? (s.branchRoots[current] ?? current) : null));
  const selected = useVcs((s) => s.repo ?? s.roots[0] ?? null);
  // Several repositories on different branches: the tooltip names the current one (the button,
  // like IDEA's widget, shows only the branch).
  const diverged = widgetShowsRepo(roots.map((r) => ({ head: heads[r]?.head ?? null })));
  const pending = useVcs((s) => unfetchedBranch(s.unfetched, current, branch?.head, branch?.trackedTip));
  const open = useBranchesPopup((s) => s.open && (s.from ?? "toolbar") === place);
  const extensions = useBranchWidgetExtensions((s) => s.extensions);
  if (!available || !branch) return null;
  const toolbar = place === "toolbar";
  // Another feature presents the current branch (the GitHub pull request on it).
  const presented = current === selected ? branchPresentation(extensions) : null;
  const repo = diverged && branchRoot ? repoName(branchRoot) : null;
  const head = branch.operation ? `${headLabel(branch)} (${branch.operation})` : headLabel(branch);
  const ahead = outgoingCount(branch);
  const destination = outgoingDestination(branch.outgoing);
  const sync =
    branch.behind > 0 && ahead > 0
      ? tx`${branch.behind} incoming, ${ahead} outgoing commits`
      : branch.behind > 0
        ? tx`${branch.behind} incoming commits`
        : ahead > 0
          ? tx`${ahead} outgoing commits`
          : "";
  const tooltip = [
    presented?.tooltip ?? "",
    repo ? tx`Repository: ${repo}` : "",
    kind === "subversion" ? tx`Subversion: ${head}` : tx`Git branch: ${head}`,
    branch.upstream ? tx`Tracking ${branch.upstream}` : "",
    destination && destination !== branch.upstream ? tx`Push destination: ${destination}` : "",
    count > 1 && !repo ? tx`In all ${count} repositories` : "",
    sync,
    pending ? tx("Remote changes available to fetch") : "",
  ]
    .filter(Boolean)
    .join("\n");
  // A marker lists its commits; the rest of the widget keeps opening the branches popup.
  const openSync = (direction: SyncDirection) => {
    useBranchesPopup.setState({ open: false, from: place });
    showBranchSync(current, branch, direction);
  };
  return (
    <>
      <BarButton
        data-branches-widget={place}
        data-toolbar-icon-dropdown={toolbar ? "" : undefined}
        variant={toolbar ? "title" : undefined}
        className={toolbar ? styles.widget : styles.statusWidget}
        tooltip={tooltip}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => useBranchesPopup.setState({ open: !open, from: place })}
      >
        <Icon
          name={presented?.icon ?? vcsIcon(kind) ?? (branch.head ? "branch" : "commit")}
          size={16}
          className={styles.icon}
        />
        <span className={styles.name} data-toolbar-label={toolbar ? "" : undefined}>
          {inProgress(branch.operation)
            ? operationTitle(inProgress(branch.operation)!, branch.head)
            : (presented?.text ?? headLabel(branch))}
        </span>
        {branch.operation && !inProgress(branch.operation) && (
          <span className={styles.operation}>{branch.operation}</span>
        )}
        {/* Like IDEA's widget: icons only; counts are in the tooltip. */}
        <BranchSync behind={branch.behind} ahead={ahead} unfetched={!!pending} showCounts={false} onSelect={openSync} />
        {toolbar && <Icon name="chevron-down" size={16} className={styles.widgetChevron} />}
      </BarButton>
      {toolbar && changed > 0 && (
        <BarButton
          variant="title"
          className={styles.widget}
          aria-label={reviewLabel}
          tooltip="Review branch and uncommitted changes across all repositories"
          onClick={() => void executeAction("vcs.reviewChanges")}
        >
          <Icon name="diff" size={16} className={styles.icon} />
          <span>{reviewLabel}</span>
        </BarButton>
      )}
    </>
  );
}

export function BranchesPopupHost() {
  const open = useBranchesPopup((s) => s.open);
  const allUnavailable = useVcs((s) => s.roots.length === 0 && s.unavailableRoots.length > 0);
  const from = useBranchesPopup((s) => s.from);
  if (!open || allUnavailable) return null;
  const anchor = branchWidgetAnchor(from) ?? { x: window.innerWidth / 2 - 160, y: 60 };
  return <BranchesPopup anchor={anchor} onClose={() => useBranchesPopup.setState({ open: false })} />;
}

const POPUP_ACTIONS: PopupAction[] = [
  { id: "vcs.reviewChanges", label: "Review Changes", icon: "diff", group: "review" },
  { id: "vcs.update", label: "Update Project…", icon: "git-pull", group: "sync" },
  { id: "vcs.commit", label: "Commit…", icon: "commit", group: "sync" },
  { id: "vcs.push", label: "Push…", icon: "git-push", group: "sync" },
  { id: "vcs.syncCommits", label: "Incoming and Outgoing Commits…", icon: "history", group: "sync" },
  { id: "vcs.newWorktree", label: "New Worktree…", icon: "folder", group: "branch" },
  { id: "vcs.newBranch", label: "New Branch…", icon: "plus", group: "branch" },
  { id: "vcs.checkoutRevision", label: "Checkout Tag or Revision…", icon: "branch", group: "branch" },
];

/** A single repository's own entries (its submenu in the popup with several repositories). */
const REPO_ACTIONS: PopupAction[] = [
  { id: "vcs.newBranch", label: "New Branch…", icon: "plus", group: "branch" },
  { id: "vcs.newWorktree", label: "New Worktree…", icon: "folder", group: "branch" },
  { id: "vcs.checkoutRevision", label: "Checkout Tag or Revision…", icon: "branch", group: "branch" },
];

const OPTIONS_KEY = "openidea.vcs.branchesPopup.options";

interface PopupOptions {
  groupByPrefix: boolean;
  showRecent: boolean;
  showTags: boolean;
}

function loadOptions(): PopupOptions {
  const out: PopupOptions = { groupByPrefix: true, showRecent: true, showTags: true };
  try {
    const v: unknown = JSON.parse(localStorage.getItem(OPTIONS_KEY) ?? "null");
    if (v && typeof v === "object")
      for (const k of Object.keys(out) as (keyof PopupOptions)[]) {
        const x = (v as Record<string, unknown>)[k];
        if (typeof x === "boolean") out[k] = x;
      }
  } catch {
    // Storage unavailable: defaults.
  }
  return out;
}

/** The popup's gear options (Group by Prefix, Show Recent Branches, Show Tags), kept across sessions. */
const usePopupOptions = create<PopupOptions>(loadOptions);

/** The size the popup was last resized to, as IDEA keeps it across sessions. */
const SIZE_KEY = "openidea.vcs.branchesPopup.size";
/** The same for a repository's branches opened from the multi-repository popup. */
const REPO_SIZE_KEY = "openidea.vcs.branchesPopup.repoSize";

function loadPopupSize(key = SIZE_KEY): { w: number; h: number } | null {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(key) ?? "null");
    const { w, h } = (v ?? {}) as Record<string, unknown>;
    return typeof w === "number" && typeof h === "number" ? { w, h } : null;
  } catch {
    return null;
  }
}

function savePopupSize(size: { w: number; h: number }, key = SIZE_KEY) {
  try {
    localStorage.setItem(key, JSON.stringify(size));
  } catch {
    // Storage unavailable: the next popup opens at its default size.
  }
}

function toggleOption(key: keyof PopupOptions) {
  usePopupOptions.setState((s) => ({ [key]: !s[key] }));
  try {
    localStorage.setItem(OPTIONS_KEY, JSON.stringify(usePopupOptions.getState()));
  } catch {
    // Kept for this session only.
  }
}

/**
 * Groups and folders the user expanded or collapsed (per popup kind), kept per project across
 * sessions as IDEA's GitBranchesPopupTreeState does.
 */
const useExpansion = create<{
  root: string | null;
  single: ReadonlyMap<string, boolean>;
  multi: ReadonlyMap<string, boolean>;
}>(() => ({ root: null, single: new Map(), multi: new Map() }));

const EXPANSION_KEY = "openidea.vcs.branchesPopup.expanded:";

/** Switches to the expansion stored for the project at `root`. */
function loadExpansion(root: string | null) {
  if (useExpansion.getState().root === root) return;
  const next = { root, single: new Map<string, boolean>(), multi: new Map<string, boolean>() };
  try {
    const v: unknown = root ? JSON.parse(localStorage.getItem(EXPANSION_KEY + root) ?? "null") : null;
    for (const kind of ["single", "multi"] as const) {
      const entries = (v as Record<string, unknown> | null)?.[kind];
      if (Array.isArray(entries))
        for (const e of entries)
          if (Array.isArray(e) && typeof e[0] === "string" && typeof e[1] === "boolean") next[kind].set(e[0], e[1]);
    }
  } catch {
    // Storage unavailable: defaults.
  }
  useExpansion.setState(next);
}

/**
 * The expansion of one popup kind. `repo` scopes it to one repository's branches (a
 * repository's submenu in a multi-repository project), so expanding a group there leaves
 * the other repositories' submenus as they were.
 */
function useExpanded(kind: "single" | "multi", repo?: string) {
  const all = useExpansion((s) => s[kind]);
  const prefix = repo === undefined ? "" : `${repo}\u0000`;
  const expanded = useMemo(() => scopedExpansion(all, prefix), [all, prefix]);
  const setOpen = (key: string, open: boolean) => {
    const s = useExpansion.getState();
    if (s[kind].get(prefix + key) === open) return;
    const next = { ...s, [kind]: withExpanded(s[kind], prefix + key, open) };
    useExpansion.setState(next);
    if (!next.root) return;
    try {
      localStorage.setItem(
        EXPANSION_KEY + next.root,
        JSON.stringify({ single: [...next.single], multi: [...next.multi] }),
      );
    } catch {
      // Kept for this session only.
    }
  };
  return [expanded, setOpen] as const;
}

/** Whether a keystroke is New Branch's shortcut (⌥⌘N, shared with Inline: the popup claims it). */
function isNewBranchStroke(stroke: string | null): boolean {
  if (!stroke) return false;
  const s = normalizeBinding(stroke);
  return bindingsFor("vcs.newBranch").some((b) => normalizeBinding(b) === s);
}

function OptionsButton({ hasTags }: { hasTags: boolean }) {
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const options = usePopupOptions();
  const items: MenuItem[] = [
    { label: "Group by Prefix", checked: options.groupByPrefix, run: () => toggleOption("groupByPrefix") },
    { label: "Show Recent Branches", checked: options.showRecent, run: () => toggleOption("showRecent") },
    ...(hasTags ? [{ label: "Show Tags", checked: options.showTags, run: () => toggleOption("showTags") }] : []),
  ];
  return (
    <>
      <IconButton
        icon="settings"
        title="Options"
        size="small"
        aria-haspopup="menu"
        aria-expanded={!!anchor}
        onClick={(e) => setAnchor(anchor ? null : e.currentTarget)}
      />
      {anchor && (
        <Menu
          open
          anchor={anchor}
          placement="bottom-end"
          items={items}
          onClose={() => setAnchor(null)}
          aria-label="Branches Popup Options"
        />
      )}
    </>
  );
}

/** Entries IDEA puts at the top of the Branches popup while an operation is stopped. */
export function operationActions(op: InProgress | null, conflicts: number): PopupAction[] {
  const out: PopupAction[] = [];
  // Conflicts are resolved whether or not an operation is stopped: applying a stash, or the
  // autostash of a pull, leaves them with none in progress.
  if (conflicts) out.push({ id: "vcs.resolveConflicts", label: "Resolve Conflicts…", icon: "warning" });
  if (!op) return out;
  const ids: Record<InProgress, Array<[string, string]>> = {
    rebase: [
      ["vcs.rebase.continue", "Continue Rebase"],
      ["vcs.rebase.skip", "Skip Commit"],
      ["vcs.rebase.abort", "Abort Rebase"],
    ],
    merge: [["vcs.merge.abort", "Abort Merge"]],
    "cherry-pick": [
      ["vcs.cherryPick.continue", "Continue Cherry-Pick"],
      ["vcs.cherryPick.abort", "Abort Cherry-Pick"],
    ],
    revert: [
      ["vcs.revert.continue", "Continue Revert"],
      ["vcs.revert.abort", "Abort Revert"],
    ],
    am: [],
  };
  for (const [id, label] of ids[op]) out.push({ id, label });
  return out;
}

const NO_BRANCHES: readonly Branch[] = [];
const INDENT = 16;
const ROW_HEIGHT = 24;
const PHONE_SECTION_HEIGHT = 28;
const SEPARATOR_HEIGHT = 9;
const listHeight = (rows: readonly { type: string; key: string }[], rowHeight: number) =>
  Math.min(
    440,
    Math.max(
      rowHeight * 3,
      rows.reduce(
        (h, r) => h + (r.type === "section" && r.key.startsWith("separator:") ? SEPARATOR_HEIGHT : rowHeight),
        0,
      ),
    ),
  );

/** The option element of the row with `key`, to anchor a submenu on. */
function rowElement(list: HTMLElement | null, key: string): HTMLElement | null {
  const el = list?.querySelector<HTMLElement>(`[data-row-key="${CSS.escape(key)}"]`);
  return el ? ((el.closest('[role="option"]') as HTMLElement | null) ?? el) : null;
}

/** Caret at the end (→ opens) / start (← closes) of the search field. */
const caretAt = (e: KeyboardEvent, where: "start" | "end") => {
  const input = e.target as HTMLInputElement;
  if (input.selectionStart !== input.selectionEnd) return false;
  return where === "end" ? input.selectionStart === input.value.length : input.selectionStart === 0;
};

function BranchesPopup({ anchor, onClose }: { anchor: PopupAnchor; onClose: () => void }) {
  const current = useActiveRepository();
  const roots = useBranchRepositories(current);
  const selected = useVcs((s) => s.repo);
  const multi = roots.length > 1;
  const worktreeFor = useBranchWorktrees();
  const extensions = useBranchWidgetExtensions((s) => s.extensions);
  const kinds = useVcs((s) => s.kinds);
  const menu = useGitBranchActions((s) => s["git.branches.popup"]);
  const registered = useActions((s) => s.actions);
  const context = useContextKeys();
  const actions = useMemo(
    () => [
      ...POPUP_ACTIONS,
      ...extensionPopupActions(extensions),
      ...gitBranchPopupActions(
        roots.filter((root) => (kinds[root] ?? "git") === "git"),
        menu,
        registered,
        context,
      ),
    ],
    [extensions, roots, kinds, menu, registered, context],
  );
  // ⌥⌘N is also Inline (enabled while a popup is open over an editor): the search field handles it here.
  useEffect(() => registerKeyClaim((_e, stroke) => isNewBranchStroke(stroke)), []);
  const [initialSize] = useState(loadPopupSize);
  const root = useProject((s) => s.project?.root ?? null);
  useLayoutEffect(() => loadExpansion(root), [root]);
  return (
    <PickerPopup
      open
      anchor={anchor}
      onClose={onClose}
      placement="bottom-start"
      aria-label="Git Branches"
      className={clsx(styles.popup, multi && styles.wide)}
      resizable="both"
      minWidth={280}
      minHeight={200}
      initialSize={initialSize}
      onResized={(size) => savePopupSize(size)}
    >
      {multi ? (
        <MultiRepoPanel onClose={onClose} actions={actions} roots={roots} current={current} worktreeFor={worktreeFor} />
      ) : (
        <BranchesPanel
          onClose={onClose}
          actions={actions}
          worktreeFor={worktreeFor}
          root={current !== selected ? (current ?? undefined) : undefined}
        />
      )}
    </PickerPopup>
  );
}

interface BranchesPanelProps {
  onClose: () => void;
  actions: readonly PopupAction[];
  worktreeFor: ReturnType<typeof useBranchWorktrees>;
  /** A repository other than the selected one (the submenu of a repository): it is selected before acting. */
  root?: string;
  /** Its branches until the selected repository's are loaded. */
  fallback?: readonly Branch[];
  /** ← at the start of the search field (back to the repositories). */
  onBack?: () => void;
}

function useBranchSubmenu() {
  const [menuFor, setMenuFor] = useState<{ items: MenuItem[]; label: string; el: HTMLElement } | null>(null);
  const openTagMenu = (tag: string, el: HTMLElement, done: () => void, root?: string) => {
    const repo = root ?? currentRepoRoot();
    const items = (remotes?: string[]) => {
      const menu = tagMenu(tag, done, { repo, remotes });
      return root ? inRepo(root, menu) : menu;
    };
    const pending = { items: items(), label: tx`Tag ${tag}`, el };
    setMenuFor(pending);
    void configuredRemoteNames(repo).then((remotes) =>
      setMenuFor((menu) => (menu === pending && el.isConnected ? { ...menu, items: items(remotes) } : menu)),
    );
  };
  return { menuFor, setMenuFor, openTagMenu };
}

/** Search, actions and the branches of one repository (the selected one, or `root`). */
function BranchesPanel({ onClose, actions: baseActions, worktreeFor, root, fallback, onBack }: BranchesPanelProps) {
  const phone = useFormFactor((s) => s.formFactor === "phone");
  const rowHeight = useRowHeight(ROW_HEIGHT);
  const selected = useVcs((s) => s.repo);
  const live = root === undefined || selected === root;
  const storeBranches = useVcs((s) => s.branches);
  const storeLoaded = useVcs((s) => s.branchesLoaded);
  const [fetched, setFetched] = useState<{ root: string; branches: Branch[] }>();
  const otherBranches = fallback ?? (fetched && fetched.root === root ? fetched.branches : undefined);
  const branches = live && (storeLoaded || !otherBranches) ? storeBranches : (otherBranches ?? NO_BRANCHES);
  const loaded = (live && storeLoaded) || !!otherBranches;
  const current = useVcs((s) =>
    live ? (s.branch?.head ?? null) : root ? (s.heads[root]?.head ?? null) : (s.branch?.head ?? null),
  );
  const [query, setQuery] = useState("");
  const recent = useMemo(() => recentBranches(root ?? selected), [root, selected]);
  const [active, setActive] = useState(phone ? -1 : 0);
  const { menuFor, setMenuFor, openTagMenu } = useBranchSubmenu();
  const listRef = useRef<HTMLDivElement>(null);
  const favoritesOf = useFavoriteBranchesOf();
  const favorites = useMemo(() => favoritesOf(root), [favoritesOf, root]);
  const [tags, setTags] = useState<string[]>([]);
  const repoHasTags = useVcs((s) => s.repoHasTags);
  const tagTarget = root ?? selected ?? currentRepo();
  const visibleTags = useMemo(
    () => (tagTarget && repoHasTags[tagTarget] === false ? [] : tags),
    [tagTarget, repoHasTags, tags],
  );
  useEffect(() => {
    if (live) void loadBranches().catch(() => undefined);
  }, [root, live]);
  useEffect(() => {
    if (!root || live || fallback) return;
    let active = true;
    branchLines(root).then(
      (branches) => active && setFetched({ root, branches }),
      () => undefined,
    );
    return () => {
      active = false;
    };
  }, [root, live, fallback]);
  useEffect(() => {
    let live = true;
    if (tagTarget && repoHasTags[tagTarget] === false) return;
    tagLines(tagTarget).then(
      (t) => live && setTags(t),
      () => live && setTags([]),
    );
    return () => {
      live = false;
    };
  }, [tagTarget, repoHasTags, branches]);

  const op = useVcs((s) => inProgress(root ? s.operations[root] : s.branch?.operation));
  const conflicts = useVcs((s) => s.status.filter((f) => f.unstaged === "conflicted").length);
  const actions = useMemo(() => [...operationActions(op, conflicts), ...baseActions], [op, conflicts, baseActions]);
  const options = usePopupOptions();
  const [expanded, setOpen] = useExpanded("single", root);
  const rows = useMemo(
    () => buildBranchRows(branches, recent, query, actions, favorites, visibleTags, { ...options, expanded }),
    [branches, recent, query, actions, favorites, visibleTags, options, expanded],
  );
  const isSection = (r: BranchRow) => r.type === "section";
  const activeIndex =
    phone && active < 0 ? -1 : pickActive(rows, active, isSection, () => preferredBranchRow(rows, query));
  const scoped = (items: MenuItem[]) => (root ? inRepo(root, items) : items);

  const closeAll = () => {
    setMenuFor(null);
    onClose();
  };
  const openMenu = (i: number) => {
    const row = rows[i];
    if (row?.type !== "branch" && row?.type !== "tag") return;
    const el = rowElement(listRef.current, row.key);
    if (!el) return;
    if (row.type === "tag") {
      openTagMenu(row.tag, el, closeAll, root);
      return;
    }
    setMenuFor({
      items: scoped(
        branchMenu(row.branch, current, closeAll, {
          branches,
          repo: root,
          headCommit: root ? (useVcs.getState().heads[root]?.headCommit ?? null) : undefined,
          existingWorktree: worktreeFor(root ?? currentRepo(), row.branch.name),
        }),
      ),
      label: tx`Branch ${row.branch.name}`,
      el,
    });
  };

  const run = (id: string, arg?: unknown) => {
    onClose();
    if (root && (id === "vcs.newWorktree" || id === "vcs.checkoutRevision")) {
      void executeAction(id, { repo: root });
      return;
    }
    void (root && !isGitActionArgument(arg) ? focusRepo(root) : Promise.resolve()).then(() => executeAction(id, arg));
  };
  const activate = (i: number) => {
    const row = rows[i];
    if (!row) return;
    if (row.type === "action") {
      if (row.action.disabled) return;
      run(row.action.id, row.action.arg);
    } else if (row.type === "group") {
      if (!query.trim()) setOpen(row.key, !row.expanded);
    } else if (row.type === "branch" || row.type === "tag") {
      openMenu(i);
    }
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (isNewBranchStroke(strokeOf(e))) {
      e.preventDefault();
      run("vcs.newBranch");
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      activate(activeIndex);
      return;
    }
    const row = rows[activeIndex];
    if (e.key === "ArrowRight" && (row?.type === "branch" || row?.type === "tag" || row?.type === "group")) {
      if (caretAt(e, "end")) {
        e.preventDefault();
        if (row.type !== "group") openMenu(activeIndex);
        else if (!query.trim()) setOpen(row.key, true);
      }
      return;
    }
    if (e.key === "ArrowLeft" && row?.type === "group" && row.expanded && !query.trim() && caretAt(e, "start")) {
      e.preventDefault();
      setOpen(row.key, false);
      return;
    }
    if (e.key === "ArrowLeft" && onBack && caretAt(e, "start")) {
      e.preventDefault();
      onBack();
      return;
    }
    const next = listNavigate(e.key, { items: rows, active: activeIndex, isSection, wrap: true });
    if (next !== null) {
      e.preventDefault();
      setActive(next);
    }
  };

  const label = root && !phone ? `Search branches of ${repoName(root)}` : "Search branches and actions";
  return (
    <>
      <div className={styles.search}>
        <SearchField
          className={styles.searchGrow}
          data-autofocus
          value={query}
          onChange={(v) => {
            setQuery(v);
            setActive(PREFERRED);
          }}
          placeholder={label}
          aria-label={label}
          variant="bare"
          onKeyDown={onKeyDown}
        />
        {!root && <FetchButton />}
        {!root && <OptionsButton hasTags={tags.length > 0} />}
      </div>
      <div ref={listRef} style={{ height: listHeight(rows, rowHeight) }} className={styles.listWrap}>
        <List
          items={rows}
          getKey={(r) => r.key}
          isSection={isSection}
          sectionHeight={phone ? PHONE_SECTION_HEIGHT : undefined}
          sectionHeightOf={(r) => (r.type === "section" && !r.label ? SEPARATOR_HEIGHT : undefined)}
          renderSection={(r) =>
            r.type === "section" && r.label ? (
              <span className={styles.section}>{tx(r.label)}</span>
            ) : (
              <span className={styles.separator} role="separator" />
            )
          }
          activeIndex={activeIndex}
          onActiveChange={setActive}
          onActivate={(_r, i) => activate(i)}
          focusable={false}
          hoverSelects={!phone}
          rowHeight={rowHeight}
          aria-label="Branches"
          className={styles.list}
          empty={<span className={styles.empty}>{loaded ? tx("No matching branches") : tx("Loading…")}</span>}
          renderItem={(r) =>
            r.type === "group" ? <GroupRowView row={r} /> : <BranchRowView row={r} repo={root} branches={branches} />
          }
        />
      </div>
      {menuFor && <SubMenu {...menuFor} onClose={() => setMenuFor(null)} />}
    </>
  );
}

function SubMenu({
  items,
  label,
  el,
  onClose,
}: {
  items: MenuItem[];
  label: string;
  el: HTMLElement;
  onClose: () => void;
}) {
  return (
    <PickerPopup
      phoneView="actions"
      aria-label={label}
      open
      anchor={el}
      placement="right-start"
      offset={2}
      role="presentation"
      autoFocus={false}
      onClose={onClose}
      className={styles.menuPopup}
    >
      <MenuList items={items} onDone={onClose} onCloseLevel={onClose} aria-label={label} />
    </PickerPopup>
  );
}

/**
 * Branches popup of a project with several repositories: actions; the repositories,
 * each opening its own branches (on hover or →); then the branches they all have
 * (acting on all of them) or, when their branches differ, the current repository's.
 */
function MultiRepoPanel({
  onClose,
  actions: popupActions,
  roots,
  current,
  worktreeFor,
}: Pick<BranchesPanelProps, "onClose" | "actions" | "worktreeFor"> & {
  roots: readonly string[];
  current: string | null;
}) {
  const phone = useFormFactor((s) => s.formFactor === "phone");
  const rowHeight = useRowHeight(ROW_HEIGHT);
  const branchRoots = useVcs((s) => s.branchRoots);
  const heads = useVcs((s) => s.heads);
  const operations = useVcs((s) => s.operations);
  const version = useVcs((s) => s.version);
  const favorites = useFavoriteBranchesOf();
  // The branches listed below are the current repository's, and so are its recent ones.
  const recent = useMemo(() => recentBranches(current), [current]);
  const [tags, setTags] = useState<string[]>([]);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(phone ? -1 : 0);
  const [expanded, setOpen] = useExpanded("multi");
  const options = usePopupOptions();
  const sync = useWorkflowSettings((s) => s.vcs.git.syncBranchOperations);
  const kinds = useVcs((s) => s.kinds);
  // Branch operations on all repositories are Git's (a working copy switches lines its own way).
  const gitRoots = useMemo(() => roots.filter((root) => (kinds[root] ?? "git") === "git"), [roots, kinds]);
  const [all, setAll] = useState<Record<string, Branch[]>>({});
  const unfetched = useVcs((s) => s.unfetched);
  const { menuFor, setMenuFor, openTagMenu } = useBranchSubmenu();
  const [repoMenu, setRepoMenu] = useState<{ root: string; el: HTMLElement; focus: boolean } | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const aim = useRef<{
    previous: MenuPointer | null;
    pointer: MenuPointer | null;
    moved: boolean;
    pending: number | null;
    timer?: ReturnType<typeof setTimeout>;
  }>({ previous: null, pointer: null, moved: false, pending: null });
  const repoMenuLabel = repoMenu ? tx`Branches of ${repoName(repoMenu.root)}` : "";
  const searchRef = useRef<HTMLInputElement>(null);
  /** Back from a repository's submenu to the search field. */
  const closeRepoMenu = () => {
    setRepoMenu(null);
    if (!phone) searchRef.current?.focus();
  };

  // Every repository's branches (common ones, submenus, search); refreshed after operations.
  useEffect(() => {
    let live = true;
    void branchesByRepo(roots)
      .then((entries) => live && setAll(entries))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [roots, version]);
  const repoHasTags = useVcs((s) => s.repoHasTags);
  const visibleTags = useMemo(
    () => (current && repoHasTags[current] === false ? [] : tags),
    [current, repoHasTags, tags],
  );
  useEffect(() => {
    let live = true;
    if (current && repoHasTags[current] !== false) {
      tagLines(current).then(
        (t) => live && setTags(t),
        () => live && setTags([]),
      );
    }
    return () => {
      live = false;
    };
  }, [current, version, repoHasTags]);

  const repos = useMemo<RepoEntry[]>(
    () =>
      roots.map((root) => ({
        root,
        name: repoName(branchRoots[root] ?? root),
        head: heads[root]?.head ?? null,
        headCommit: heads[root]?.headCommit ?? null,
        git: vcsKindOf(root) === "git",
      })),
    // `kinds`: a root's system is known once the roots are read.
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- vcsKindOf reads the kinds from the store
    [roots, heads, branchRoots, kinds],
  );
  const op = useVcs((s) => inProgress(s.branch?.operation));
  const conflicts = useVcs((s) => s.status.filter((f) => f.unstaged === "conflicted").length);
  const actions = useMemo(
    () => [
      ...operationActions(op, conflicts),
      ...popupActions.map((a) => {
        if (a.id === "vcs.newBranch" && sync) return { ...a, arg: { repos: gitRoots } };
        if (a.id === "vcs.checkoutRevision") return { ...a, arg: sync ? { repos: gitRoots } : { repo: current } };
        if (a.id === "vcs.newWorktree") return { ...a, arg: { repo: current } };
        return a;
      }),
    ],
    [op, conflicts, gitRoots, popupActions, sync, current],
  );
  const rows = useMemo(
    () =>
      buildMultiRepoRows({
        ...options,
        repos,
        branches: all,
        query,
        actions,
        expanded,
        favorites,
        current,
        recent,
        tags: visibleTags,
        sync,
      }),
    [repos, all, query, actions, expanded, favorites, current, recent, visibleTags, options, sync],
  );
  const isSection = (r: RepoRow) => r.type === "section" || r.type === "notice";
  const activeIndex =
    phone && active < 0 ? -1 : pickActive(rows, active, isSection, () => preferredRepoRow(rows, query));

  const closeAll = () => {
    setMenuFor(null);
    setRepoMenu(null);
    onClose();
  };
  /** Opens the submenu of row `i`; `focus` moves the keyboard into a repository's submenu. */
  const openSub = (i: number, focus: boolean) => {
    const row = rows[i];
    if (!row) return;
    const el = rowElement(listRef.current, row.key);
    if (!el) return;
    if (row.type === "repo") {
      setMenuFor(null);
      setRepoMenu((prev) =>
        prev?.root === row.repo.root && prev.el === el && prev.focus === focus
          ? prev
          : { root: row.repo.root, el, focus },
      );
      return;
    }
    setRepoMenu(null);
    if (row.type === "common") {
      const checkedOutInWorktree = !row.branch.remote && roots.some((root) => worktreeFor(root, row.branch.name));
      const gitRepos = repos.filter((r) => r.git !== false);
      const shared = widgetShowsRepo(gitRepos) ? null : (gitRepos[0]?.head ?? null);
      setMenuFor({
        items: commonBranchMenu(row.branch, gitRoots, shared, closeAll, checkedOutInWorktree),
        label: tx`Branch ${row.branch.name}`,
        el,
      });
    } else if (row.type === "branch") {
      const items = inRepo(
        row.repo.root,
        branchMenu(row.branch, row.repo.head, closeAll, {
          branches: all[row.repo.root],
          repo: row.repo.root,
          headCommit: row.repo.headCommit,
          existingWorktree: worktreeFor(row.repo.root, row.branch.name),
        }),
      );
      setMenuFor({ items, label: tx`Branch ${row.branch.name} of ${row.repo.name}`, el });
    } else if (row.type === "tag") {
      openTagMenu(row.tag, el, closeAll, row.repo.root);
    }
  };
  const activate = (i: number) => {
    const row = rows[i];
    if (!row) return;
    if (row.type === "action") {
      if (row.action.disabled) return;
      onClose();
      void executeAction(row.action.id, row.action.id === "vcs.newWorktree" ? { repo: current } : row.action.arg);
    } else if (row.type === "group") {
      if (!query.trim()) setOpen(row.key, !row.expanded);
    } else {
      openSub(i, true);
    }
  };
  // The pointer on a repository opens its branches right away; elsewhere it closes them.
  const applyHover = (i: number) => {
    clearTimeout(aim.current.timer);
    aim.current.pending = null;
    setActive(i);
    if (rows[i]?.type === "repo") openSub(i, false);
    else setRepoMenu(null);
  };
  // The open branch list's popup and its rect: measured once per menu open, not on every pointer move.
  const aimTarget = useRef<{ el: HTMLElement; rect: DOMRect } | null>(null);
  const popupTarget = () => {
    if (aimTarget.current) return aimTarget.current;
    const el =
      repoMenu && document.querySelector<HTMLElement>(`[data-popup][aria-label="${CSS.escape(repoMenuLabel)}"]`);
    if (!el) return null;
    aimTarget.current = { el, rect: el.getBoundingClientRect() };
    return aimTarget.current;
  };
  /** While the pointer heads for the open branch list, the rows it crosses wait (like submenus of a menu). */
  const aiming = () => {
    const { previous, pointer } = aim.current;
    if (!pointer) return false;
    const popup = popupTarget();
    return !!popup && isSubmenuAim(previous, pointer, popup.rect);
  };
  const deferHover = (i: number) => {
    clearTimeout(aim.current.timer);
    aim.current.pending = i;
    aim.current.timer = setTimeout(() => applyHover(i), 300);
  };
  const hover = (i: number) => {
    const fromPointer = aim.current.moved;
    aim.current.moved = false;
    const row = rows[i];
    const openRepo = row?.type === "repo" && row.repo.root === repoMenu?.root;
    if (fromPointer && repoMenu && !openRepo && aiming()) deferHover(i);
    else applyHover(i);
  };
  // Pointer positions for the aim check, recorded before the rows see the move (capture phase).
  // The listener stays while the menu is open and calls the latest handler through a ref,
  // so re-renders no longer re-register it.
  const onAimMove = useRef<(e: PointerEvent) => void>(() => undefined);
  useLayoutEffect(() => {
    onAimMove.current = (e: PointerEvent) => {
      const a = aim.current;
      if (a.pointer?.x === e.clientX && a.pointer.y === e.clientY) return;
      a.previous = a.pointer;
      a.pointer = { x: e.clientX, y: e.clientY };
      a.moved = true;
      if (a.pending === null) return;
      const popup = popupTarget();
      if (popup?.el.contains(e.target as Node)) {
        clearTimeout(a.timer);
        a.pending = null;
      } else if (!aiming()) applyHover(a.pending);
    };
  });
  const repoMenuOpen = repoMenu !== null;
  useEffect(() => {
    if (!repoMenuOpen) return;
    const onMove = (e: PointerEvent) => onAimMove.current(e);
    document.addEventListener("pointermove", onMove, true);
    return () => document.removeEventListener("pointermove", onMove, true);
  }, [repoMenuOpen]);
  // Drop the cached rect when the menu opens, closes, moves or resizes.
  useEffect(() => {
    aimTarget.current = null;
    if (!repoMenu) return;
    const invalidate = () => {
      aimTarget.current = null;
    };
    window.addEventListener("resize", invalidate);
    // Scrolling moves the row the popup is anchored to, and the popup with it.
    document.addEventListener("scroll", invalidate, true);
    const el = document.querySelector<HTMLElement>(`[data-popup][aria-label="${CSS.escape(repoMenuLabel)}"]`);
    const resize = el && typeof ResizeObserver !== "undefined" ? new ResizeObserver(invalidate) : null;
    if (el && resize) resize.observe(el);
    return () => {
      aimTarget.current = null;
      window.removeEventListener("resize", invalidate);
      document.removeEventListener("scroll", invalidate, true);
      resize?.disconnect();
    };
  }, [repoMenu, repoMenuLabel]);
  useEffect(() => () => clearTimeout(aim.current.timer), []);

  const onKeyDown = (e: KeyboardEvent) => {
    if (isNewBranchStroke(strokeOf(e))) {
      e.preventDefault();
      onClose();
      void executeAction("vcs.newBranch", sync ? { repos: roots } : undefined);
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      activate(activeIndex);
      return;
    }
    const row = rows[activeIndex];
    if (e.key === "ArrowRight" && row && row.type !== "action" && row.type !== "section") {
      if (!caretAt(e, "end")) return;
      e.preventDefault();
      if (row.type === "group") {
        if (!query.trim()) setOpen(row.key, true);
      } else openSub(activeIndex, true);
      return;
    }
    if (e.key === "ArrowLeft" && row?.type === "group" && row.expanded) {
      if (!caretAt(e, "start") || query.trim()) return;
      e.preventDefault();
      setOpen(row.key, false);
      return;
    }
    const next = listNavigate(e.key, { items: rows, active: activeIndex, isSection, wrap: true });
    if (next !== null) {
      e.preventDefault();
      setActive(next);
    }
  };

  return (
    <>
      <div className={styles.search}>
        <SearchField
          ref={searchRef}
          className={styles.searchGrow}
          data-autofocus
          value={query}
          onChange={(v) => {
            setQuery(v);
            setActive(PREFERRED);
          }}
          placeholder="Search for branches, actions, repositories"
          aria-label="Search for branches, actions, repositories"
          variant="bare"
          onKeyDown={onKeyDown}
        />
        <FetchButton />
        <OptionsButton hasTags={tags.length > 0} />
      </div>
      <div ref={listRef} style={{ height: listHeight(rows, rowHeight) }} className={styles.listWrap}>
        <List
          items={rows}
          getKey={(r) => r.key}
          isSection={isSection}
          sectionHeight={phone ? PHONE_SECTION_HEIGHT : undefined}
          sectionHeightOf={(r) => (r.type === "section" && !r.label ? SEPARATOR_HEIGHT : undefined)}
          renderSection={(r) =>
            r.type === "notice" ? (
              <span className={styles.notice} title={r.detail} role="status">
                <Icon name="warning" size={14} />
                <span className={styles.noticeLabel}>{r.label}</span>
                <span className={styles.noticeDetail}>{r.detail}</span>
              </span>
            ) : r.type === "section" && r.label ? (
              // Repository names: shown as written.
              <span className={styles.section}>{r.label}</span>
            ) : (
              <span className={styles.separator} role="separator" />
            )
          }
          activeIndex={activeIndex}
          onActiveChange={phone ? setActive : hover}
          onActivate={(_r, i) => activate(i)}
          focusable={false}
          hoverSelects={!phone}
          rowHeight={rowHeight}
          aria-label="Repositories and branches"
          className={styles.list}
          empty={
            <span className={styles.empty}>
              <T>No matching repositories or branches</T>
            </span>
          }
          renderItem={(r) => (
            <RepoRowView
              row={r}
              branches={r.type === "branch" ? all[r.repo.root] : undefined}
              operation={r.type === "repo" ? operations[r.repo.root] : undefined}
              sync={
                r.type === "common" && !r.branch.remote
                  ? summarizeBranchSync(
                      roots.map((root, i) => [root, r.branch.members[i]!]),
                      unfetched,
                    )
                  : undefined
              }
            />
          )}
        />
      </div>
      {menuFor && <SubMenu {...menuFor} onClose={() => setMenuFor(null)} />}
      {repoMenu && (
        <PickerPopup
          phoneView="detail"
          open
          anchor={repoMenu.el}
          placement="right-start"
          offset={2}
          autoFocus={repoMenu.focus}
          aria-label={repoMenuLabel}
          onClose={closeRepoMenu}
          className={styles.popup}
          resizable="both"
          minWidth={280}
          minHeight={200}
          // Read on each opening: the submenu remounts, and the last resize applies to the next one.
          initialSize={loadPopupSize(REPO_SIZE_KEY)}
          onResized={(size) => savePopupSize(size, REPO_SIZE_KEY)}
        >
          <BranchesPanel
            key={repoMenu.root}
            root={repoMenu.root}
            fallback={all[repoMenu.root]}
            actions={REPO_ACTIONS}
            worktreeFor={worktreeFor}
            onClose={closeAll}
            onBack={closeRepoMenu}
          />
        </PickerPopup>
      )}
    </>
  );
}

function branchIndent(depth: number) {
  // Leave room for the row controls while keeping each deeper level indented.
  return depth ? { paddingInlineStart: `min(${depth * INDENT}px, ${(30 * depth) / (depth + 3)}%)` } : undefined;
}

function RepoRowView({
  row,
  branches,
  operation,
  sync,
}: {
  row: RepoRow;
  branches?: readonly Branch[];
  operation?: string;
  sync?: BranchSyncSummary;
}) {
  switch (row.type) {
    case "branch":
      return <BranchRowView row={row} repo={row.repo.root} branches={branches} />;
    case "action":
    case "tag":
      return <BranchRowView row={row} />;
    case "repo":
      return (
        <span className={styles.row} data-row-key={row.key}>
          <RepoSwatch slot={row.color} className={styles.repoColor} />
          {vcsIcon(vcsKindOf(row.repo.root)) && (
            <Icon name="subversion" size={14} className={styles.rowIcon} label={tx("Subversion")} />
          )}
          <HighlightedText className={styles.label} text={row.repo.name} indices={row.matches} tone="accent" />
          {operation && <span className={styles.operation}>{operation}</span>}
          <span className={styles.repoHead}>{repoHeadLabel(row.repo)}</span>
          <Icon name="chevron-right" size={10} className={styles.subChevron} />
        </span>
      );
    case "group":
      return <GroupRowView row={row} />;
    case "common":
      return (
        <span className={styles.row} data-row-key={row.key} style={branchIndent(row.depth)} title={row.branch.name}>
          <Icon
            name={row.branch.current ? "current-branch" : row.branch.favorite ? "star" : "branch"}
            size={14}
            className={clsx(styles.rowIcon, styles.treeIcon, row.branch.current && styles.currentIcon)}
          />
          <HighlightedText
            className={clsx(styles.label, styles.branchName, row.branch.current && styles.current)}
            text={row.label}
            indices={row.matches}
            tone="accent"
          />
          {row.branch.current && (
            <span className={styles.tag}>
              <T>current</T>
            </span>
          )}
          {sync && <BranchSync {...sync} />}
          <Icon name="chevron-right" size={10} className={styles.chevron} />
        </span>
      );
    default:
      return null;
  }
}

/** A collapsible group (Recent / Local / Remote / Tags) or a prefix folder. Folder names are not translated. */
function GroupRowView({ row }: { row: { key: string; label: string; expanded: boolean; depth: number } }) {
  return (
    <span
      className={clsx(styles.row, row.depth === 0 && styles.groupRow)}
      data-row-key={row.key}
      style={branchIndent(row.depth)}
      aria-expanded={row.expanded}
    >
      <Icon
        name={row.expanded ? "chevron-down" : "chevron-right"}
        size={12}
        className={clsx(styles.rowIcon, row.depth > 0 && styles.folderChevron)}
      />
      {row.depth > 0 && <Icon name="folder" size={14} className={clsx(styles.rowIcon, styles.treeIcon)} />}
      <span className={styles.label}>{row.depth > 0 ? row.label : tx(row.label)}</span>
    </span>
  );
}

function BranchRowView({
  row,
  repo,
  branches,
}: {
  row: BranchRow | Extract<RepoRow, { type: "action" | "branch" | "tag" }>;
  repo?: string;
  /** The branches of `repo`, for the star. */
  branches?: readonly Branch[];
}) {
  const pending = useVcs((s) =>
    row.type === "branch"
      ? unfetchedBranch(s.unfetched, repo ?? s.repo ?? s.roots[0] ?? null, row.branch.name, row.branch.trackedTip)
      : undefined,
  );
  const indent = "depth" in row ? branchIndent(row.depth) : undefined;
  if (row.type === "action") {
    const keys = shortcutLabel(row.action.id);
    return (
      <span
        className={clsx(styles.row, row.action.disabled && styles.disabledAction)}
        data-row-key={row.key}
        aria-disabled={row.action.disabled || undefined}
      >
        {row.action.checked === false ? (
          <span className={styles.rowIcon} style={{ width: 14 }} />
        ) : (
          <Icon
            name={row.action.checked ? "check" : (row.action.icon ?? "more")}
            size={14}
            className={styles.rowIcon}
          />
        )}
        <HighlightedText
          className={styles.label}
          text={popupActionLabel(row.action)}
          indices={row.action.disabled ? null : row.matches}
          tone="accent"
        />
        {keys && <span className={styles.keys}>{keys}</span>}
      </span>
    );
  }
  if (row.type === "tag") {
    return (
      <span className={styles.row} data-row-key={row.key} style={indent} title={row.tag}>
        <Icon name="tag" size={14} className={clsx(styles.rowIcon, styles.treeIcon)} />
        <HighlightedText
          className={clsx(styles.label, styles.branchName)}
          text={row.tag}
          indices={row.matches}
          tone="accent"
        />
        <Icon name="chevron-right" size={10} className={styles.chevron} />
      </span>
    );
  }
  if (row.type !== "branch") return null;
  const b = row.branch;
  return (
    <span className={styles.row} data-row-key={row.key} style={indent} title={b.name}>
      {b.current ? (
        <Icon name="current-branch" size={14} className={clsx(styles.rowIcon, styles.treeIcon, styles.currentIcon)} />
      ) : (
        // Like IDEA: favorites show a star; others show an empty star on hover. Click toggles.
        <button
          type="button"
          className={clsx(styles.star, row.favorite && styles.starOn)}
          aria-label={row.favorite ? tx("Remove from Favorites") : tx("Add to Favorites")}
          aria-pressed={row.favorite}
          tabIndex={-1}
          onMouseDown={(e) => e.preventDefault()}
          onClick={(e) => {
            e.stopPropagation();
            void toggleFavoriteBranch(b, repo, branches);
          }}
        >
          <Icon name={row.favorite ? "star" : "star-outline"} size={14} className={styles.starIcon} />
          {!row.favorite && <Icon name="branch" size={14} className={styles.branchIcon} />}
        </button>
      )}
      <HighlightedText
        className={clsx(styles.label, styles.branchName, b.current && styles.current)}
        text={row.label}
        indices={row.matches}
        tone="accent"
      />
      {b.current && (
        <span className={styles.tag}>
          <T>current</T>
        </span>
      )}
      <BranchSync behind={b.behind} ahead={outgoingCount(b)} unfetched={!!pending} />
      {!b.remote && b.upstream && (
        <span className={styles.upstream} title={b.upstream}>
          {b.upstream}
        </span>
      )}
      <Icon name="chevron-right" size={10} className={styles.chevron} />
    </span>
  );
}
