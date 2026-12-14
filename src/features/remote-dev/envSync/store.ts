/**
 * State and pure helpers for the Selective Remote Environment Sync dialog (#6657).
 */
import { create } from "zustand";
import {
  call,
  commands,
  type EnvSyncAgent,
  type EnvSyncApplyItem,
  type EnvSyncApplyResult,
  type EnvSyncBackupSummary,
  type EnvSyncCategory,
  type EnvSyncConflictAction,
  type EnvSyncDirection,
  type EnvSyncPlan,
  type EnvSyncPlanItem,
  type EnvSyncPreview,
  type EnvSyncScope,
} from "@/platform/ipc";

export type StatusFilter = "all" | "changed" | "conflicts";
export type TriCheckState = "checked" | "unchecked" | "indeterminate";

interface EnvSyncStore {
  open: boolean;
  plan: EnvSyncPlan | null;
  loading: boolean;
  applying: boolean;
  error: string | null;
  direction: EnvSyncDirection;
  selectedIds: Record<string, boolean>;
  conflictActions: Record<string, EnvSyncConflictAction>;
  binaryRewrites: Record<string, Record<string, string>>;
  allowExecutablePull: boolean;
  agentFilter: EnvSyncAgent | "all";
  statusFilter: StatusFilter;
  search: string;
  activeItemId: string | null;
  preview: EnvSyncPreview | null;
  previewLoading: boolean;
  previewError: string | null;
  lastResult: EnvSyncApplyResult | null;
  backups: EnvSyncBackupSummary[];
  activeTab: "sync" | "backups";
}

const INITIAL: EnvSyncStore = {
  open: false,
  plan: null,
  loading: false,
  applying: false,
  error: null,
  direction: "push",
  selectedIds: {},
  conflictActions: {},
  binaryRewrites: {},
  allowExecutablePull: false,
  agentFilter: "all",
  statusFilter: "all",
  search: "",
  activeItemId: null,
  preview: null,
  previewLoading: false,
  previewError: null,
  lastResult: null,
  backups: [],
  activeTab: "sync",
};

export const useEnvSync = create<EnvSyncStore>(() => ({ ...INITIAL }));

/** Pure tri-state checkbox computation for a scope or category group. */
export function triStateForItems(items: readonly EnvSyncPlanItem[], selected: Record<string, boolean>): TriCheckState {
  if (items.length === 0) return "unchecked";
  let checked = 0;
  for (const item of items) {
    if (selected[item.id]) checked += 1;
  }
  if (checked === 0) return "unchecked";
  if (checked === items.length) return "checked";
  return "indeterminate";
}

/** Pure filter for left-pane plan items by agent, status, and search query. */
export function filterPlanItems(
  items: readonly EnvSyncPlanItem[],
  opts: {
    agentFilter: EnvSyncAgent | "all";
    statusFilter: StatusFilter;
    search: string;
  },
): EnvSyncPlanItem[] {
  const q = opts.search.trim().toLowerCase();
  return items.filter((item) => {
    if (opts.agentFilter !== "all" && item.agent !== opts.agentFilter) return false;
    if (opts.statusFilter === "changed" && item.status === "identical") return false;
    if (opts.statusFilter === "conflicts" && item.status !== "conflict" && item.status !== "remoteNewer") {
      return false;
    }
    if (
      q &&
      !item.label.toLowerCase().includes(q) &&
      !item.displayPath.toLowerCase().includes(q) &&
      !item.agent.toLowerCase().includes(q) &&
      !item.category.toLowerCase().includes(q)
    ) {
      return false;
    }
    return true;
  });
}

/** Computes initial item selections for a given direction. */
export function buildInitialSelections(
  plan: EnvSyncPlan,
  direction: EnvSyncDirection,
): { selected: Record<string, boolean>; actions: Record<string, EnvSyncConflictAction> } {
  const selected: Record<string, boolean> = {};
  const actions: Record<string, EnvSyncConflictAction> = {};
  for (const item of plan.items) {
    actions[item.id] = item.conflictDefault;
    if (direction === "pull") {
      // Pull never auto-selects executable items; default to SafeText remote-newer / remote-only.
      const eligible =
        (item.status === "remoteOnly" || item.status === "remoteNewer") &&
        item.trust === "safeText" &&
        !item.gitIgnored;
      selected[item.id] = eligible;
      if (eligible) actions[item.id] = "useSource";
      continue;
    }
    selected[item.id] = item.defaultSelected;
    if (selected[item.id]) actions[item.id] = "useSource";
  }
  return { selected, actions };
}

/** True when pulling and at least one selected item is classified as `executable`. */
export function hasSelectedExecutablePull(
  plan: EnvSyncPlan | null,
  direction: EnvSyncDirection,
  selectedIds: Record<string, boolean>,
): boolean {
  if (!plan || direction !== "pull") return false;
  return plan.items.some((item) => selectedIds[item.id] && item.trust === "executable");
}

export function openEnvSyncDialog(): void {
  useEnvSync.setState({
    open: true,
    direction: "push",
    activeTab: "sync",
    allowExecutablePull: false,
    lastResult: null,
  });
  void refreshEnvSyncPlan();
  void refreshEnvSyncBackups();
}

export function closeEnvSyncDialog(): void {
  useEnvSync.setState({ open: false });
}

export async function refreshEnvSyncBackups(): Promise<void> {
  try {
    const backups = await call(commands.remoteEnvSyncBackups());
    useEnvSync.setState({ backups });
  } catch (e) {
    useEnvSync.setState({ error: e instanceof Error ? e.message : String(e) });
  }
}

export async function refreshEnvSyncPlan(): Promise<void> {
  useEnvSync.setState({ loading: true, error: null });
  try {
    const plan = await call(commands.remoteEnvSyncPlan(null));
    const { direction } = useEnvSync.getState();
    const { selected, actions } = buildInitialSelections(plan, direction);
    const firstItem =
      plan.items.find((i) => selected[i.id]) ??
      plan.items.find((i) => i.status !== "identical") ??
      plan.items[0] ??
      null;

    useEnvSync.setState({
      plan,
      loading: false,
      selectedIds: selected,
      conflictActions: actions,
      activeItemId: firstItem?.id ?? null,
      preview: null,
      allowExecutablePull: false,
    });
    if (firstItem) {
      void loadItemPreview(firstItem.id);
    }
  } catch (e) {
    useEnvSync.setState({
      loading: false,
      error: e instanceof Error ? e.message : String(e),
    });
  }
}

export async function loadItemPreview(itemId: string): Promise<void> {
  const { direction, binaryRewrites } = useEnvSync.getState();
  useEnvSync.setState({ activeItemId: itemId, previewLoading: true, previewError: null });
  try {
    const preview = await call(commands.remoteEnvSyncPreview(itemId, direction, binaryRewrites[itemId] ?? {}, null));
    if (useEnvSync.getState().activeItemId === itemId) {
      useEnvSync.setState({ preview, previewLoading: false });
    }
  } catch (e) {
    if (useEnvSync.getState().activeItemId === itemId) {
      useEnvSync.setState({
        preview: null,
        previewLoading: false,
        previewError: e instanceof Error ? e.message : String(e),
      });
    }
  }
}

export function setSyncDirection(direction: EnvSyncDirection): void {
  const { plan, activeItemId } = useEnvSync.getState();
  if (plan) {
    const { selected, actions } = buildInitialSelections(plan, direction);
    useEnvSync.setState({
      direction,
      selectedIds: selected,
      conflictActions: actions,
      allowExecutablePull: false,
      lastResult: null,
    });
  } else {
    useEnvSync.setState({ direction, allowExecutablePull: false, lastResult: null });
  }
  if (activeItemId) void loadItemPreview(activeItemId);
}

export function toggleItemSelected(itemId: string, checked: boolean): void {
  useEnvSync.setState((s) => ({
    selectedIds: { ...s.selectedIds, [itemId]: checked },
    conflictActions: checked ? { ...s.conflictActions, [itemId]: "useSource" } : s.conflictActions,
  }));
}

export function toggleGroupSelected(items: readonly EnvSyncPlanItem[], checked: boolean): void {
  useEnvSync.setState((s) => {
    const selectedIds = { ...s.selectedIds };
    const conflictActions = { ...s.conflictActions };
    for (const item of items) {
      selectedIds[item.id] = checked;
      if (checked) conflictActions[item.id] = "useSource";
    }
    return { selectedIds, conflictActions };
  });
}

export function setItemConflictAction(itemId: string, action: EnvSyncConflictAction): void {
  useEnvSync.setState((s) => ({
    conflictActions: { ...s.conflictActions, [itemId]: action },
    selectedIds: { ...s.selectedIds, [itemId]: action === "useSource" },
  }));
}

export function setBinaryRewrite(itemId: string, original: string, replacement: string): void {
  useEnvSync.setState((s) => ({
    binaryRewrites: {
      ...s.binaryRewrites,
      [itemId]: { ...(s.binaryRewrites[itemId] ?? {}), [original]: replacement },
    },
  }));
  void loadItemPreview(itemId);
}

export async function runEnvSyncApply(dryRun: boolean): Promise<EnvSyncApplyResult | null> {
  const state = useEnvSync.getState();
  if (!state.plan) return null;
  const items: EnvSyncApplyItem[] = [];
  for (const item of state.plan.items) {
    if (!state.selectedIds[item.id]) continue;
    items.push({
      itemId: item.id,
      conflictAction: state.conflictActions[item.id] ?? "useSource",
      rewriteBinaries: state.binaryRewrites[item.id] ?? {},
      deleteTarget: false,
    });
  }
  useEnvSync.setState({ applying: true, error: null });
  try {
    const result = await call(
      commands.remoteEnvSyncApply(
        {
          direction: state.direction,
          dryRun,
          allowExecutablePull: state.allowExecutablePull,
          items,
        },
        null,
      ),
    );
    useEnvSync.setState({ applying: false, lastResult: result });
    if (!dryRun) {
      await Promise.all([refreshEnvSyncPlan(), refreshEnvSyncBackups()]);
    }
    return result;
  } catch (e) {
    useEnvSync.setState({
      applying: false,
      error: e instanceof Error ? e.message : String(e),
    });
    return null;
  }
}

export async function runEnvSyncRollback(snapshotId: string, location: string): Promise<void> {
  useEnvSync.setState({ applying: true, error: null });
  try {
    await call(commands.remoteEnvSyncRollback(snapshotId, location));
    useEnvSync.setState({ applying: false });
    await Promise.all([refreshEnvSyncPlan(), refreshEnvSyncBackups()]);
  } catch (e) {
    useEnvSync.setState({
      applying: false,
      error: e instanceof Error ? e.message : String(e),
    });
  }
}

export const SCOPE_ORDER: readonly EnvSyncScope[] = ["user", "workspace"];

export const CATEGORY_ORDER: readonly EnvSyncCategory[] = [
  "instructions",
  "skills",
  "commands",
  "hooks",
  "mcpConfig",
  "agentDefaults",
  "plugins",
];

export const AGENT_FILTERS: readonly (EnvSyncAgent | "all")[] = [
  "all",
  "openIdea",
  "claude",
  "copilot",
  "codex",
  "cursor",
  "gemini",
  "hermes",
  "shared",
];
