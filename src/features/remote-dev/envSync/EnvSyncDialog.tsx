/**
 * Selective Push/Pull dialog for Remote Agent & IDE Environment Sync (#6657).
 *
 * Opened from the Remote Host status bar pill. Shows User (`~`) and Workspace scope trees
 * with tri-state checkboxes, side-by-side DiffEditor preview, portability hints / remote `which`
 * checks, CAS-verified Push/Pull (with executable Pull confirmation), and pre-overwrite Backups.
 */
import { Suspense, useMemo } from "react";
import clsx from "clsx";
import { tx, useTx } from "@/platform/i18n";
import type {
  EnvSyncAgent,
  EnvSyncCategory,
  EnvSyncConflictAction,
  EnvSyncItemStatus,
  EnvSyncPlanItem,
} from "@/platform/ipc";
import { useRemote } from "@/platform/remote";
import { Button, Checkbox, Dialog, Icon, Input, Select, Spinner, SplitGroup, SplitHandle, SplitPanel, T } from "@/ui";
import { useContributions } from "@/workbench/contributions";
import {
  AGENT_FILTERS,
  CATEGORY_ORDER,
  SCOPE_ORDER,
  closeEnvSyncDialog,
  filterPlanItems,
  hasSelectedExecutablePull,
  loadItemPreview,
  refreshEnvSyncBackups,
  refreshEnvSyncPlan,
  runEnvSyncApply,
  runEnvSyncRollback,
  setBinaryRewrite,
  setItemConflictAction,
  setSyncDirection,
  toggleGroupSelected,
  toggleItemSelected,
  triStateForItems,
  useEnvSync,
  type StatusFilter,
} from "./store";
import styles from "./EnvSync.module.css";

const AGENT_LABEL: Record<EnvSyncAgent | "all", string> = {
  all: "All Agents",
  openIdea: "OpenIDEA",
  claude: "Claude",
  copilot: "Copilot",
  codex: "Codex",
  cursor: "Cursor",
  gemini: "Gemini",
  hermes: "Hermes",
  shared: "Shared",
};

const CATEGORY_LABEL: Record<EnvSyncCategory, string> = {
  instructions: "Instructions & Memories",
  skills: "Skills",
  commands: "Subagents & Commands",
  hooks: "Hooks (Executable)",
  mcpConfig: "MCP Connections",
  agentDefaults: "Agent Defaults & Settings",
  plugins: "Agent Plugins",
};

const STATUS_LABEL: Record<EnvSyncItemStatus, string> = {
  new: "New",
  modified: "Modified",
  identical: "Identical",
  remoteNewer: "Remote Newer",
  conflict: "Conflict",
  remoteOnly: "Remote Only",
};

function statusBadgeClass(status: EnvSyncItemStatus): string | undefined {
  switch (status) {
    case "new":
      return styles.badgeNew;
    case "modified":
    case "remoteNewer":
      return styles.badgeModified;
    case "conflict":
      return styles.badgeConflict;
    default:
      return undefined;
  }
}

function formatTimestamp(ms: number | null | undefined): string {
  if (ms == null) return "";
  try {
    return new Date(ms).toLocaleString();
  } catch {
    return String(ms);
  }
}

export function EnvSyncDialogHost() {
  const open = useEnvSync((s) => s.open);
  if (!open) return null;
  return <EnvSyncDialog />;
}

export function EnvSyncDialog() {
  const tr = useTx();
  const session = useRemote((s) => s.session);
  const state = useEnvSync();
  const diffViewer = useContributions((s) => s.editorKinds.get("diff"));

  const filteredItems = useMemo(
    () =>
      state.plan
        ? filterPlanItems(state.plan.items, {
            agentFilter: state.agentFilter,
            statusFilter: state.statusFilter,
            search: state.search,
          })
        : [],
    [state.plan, state.agentFilter, state.statusFilter, state.search],
  );

  const activeItem: EnvSyncPlanItem | null = useMemo(
    () => state.plan?.items.find((i) => i.id === state.activeItemId) ?? null,
    [state.plan, state.activeItemId],
  );

  const selectedCount = useMemo(
    () => (state.plan ? state.plan.items.filter((i) => state.selectedIds[i.id]).length : 0),
    [state.plan, state.selectedIds],
  );

  const needsExecPullConfirm = useMemo(
    () => hasSelectedExecutablePull(state.plan, state.direction, state.selectedIds),
    [state.plan, state.direction, state.selectedIds],
  );

  const canApply =
    selectedCount > 0 && !state.applying && !state.loading && (!needsExecPullConfirm || state.allowExecutablePull);

  const title = session ? tx`Sync Agent & IDE Environment — ${session.host}` : tx("Sync Agent & IDE Environment");

  return (
    <Dialog
      open={state.open}
      onClose={closeEnvSyncDialog}
      title={title}
      width="min(1040px, 94vw)"
      resizable="both"
      minWidth={560}
      minHeight={460}
      footerStart={
        <div className={styles.badges}>
          {state.plan && (
            <span className={styles.muted}>
              {tr`${selectedCount} selected · ${state.plan.counts.newCount} new · ${state.plan.counts.modifiedCount} modified · ${state.plan.counts.conflictCount} conflicts`}
            </span>
          )}
        </div>
      }
      buttons={[
        { label: tr("Close"), role: "cancel", onClick: closeEnvSyncDialog },
        {
          label: tr("Dry Run"),
          role: "extra",
          disabled: selectedCount === 0 || state.applying || state.loading,
          onClick: () => void runEnvSyncApply(true),
        },
        {
          label: state.direction === "push" ? tr`Push (${selectedCount})` : tr`Pull (${selectedCount})`,
          role: "default",
          disabled: !canApply,
          title:
            needsExecPullConfirm && !state.allowExecutablePull
              ? tr("Confirm executable items before pulling to desktop")
              : undefined,
          onClick: () => void runEnvSyncApply(false),
        },
      ]}
    >
      <div className={styles.shell}>
        {/* Top bar: Direction, Diff/Backups tabs, Refresh */}
        <div className={styles.topBar}>
          <div className={styles.directionGroup} role="group" aria-label={tr("Sync direction")}>
            <button
              type="button"
              className={clsx(styles.dirBtn, state.direction === "push" && styles.dirBtnActive)}
              onClick={() => setSyncDirection("push")}
            >
              <T>Push (Local → Remote)</T>
            </button>
            <button
              type="button"
              className={clsx(styles.dirBtn, state.direction === "pull" && styles.dirBtnActive)}
              onClick={() => setSyncDirection("pull")}
            >
              <T>Pull (Remote → Local)</T>
            </button>
          </div>

          <div className={styles.spacer} />

          <div className={styles.tabRow}>
            <Button
              size="small"
              variant={state.activeTab === "sync" ? "primary" : "secondary"}
              onClick={() => useEnvSync.setState({ activeTab: "sync" })}
            >
              <T>Diff & Sync</T>
            </Button>
            <Button
              size="small"
              variant={state.activeTab === "backups" ? "primary" : "secondary"}
              onClick={() => {
                useEnvSync.setState({ activeTab: "backups" });
                void refreshEnvSyncBackups();
              }}
            >
              {tr`Backups (${state.backups.length})`}
            </Button>
            <Button size="small" disabled={state.loading} onClick={() => void refreshEnvSyncPlan()}>
              <T>Refresh</T>
            </Button>
          </div>
        </div>

        {/* Status banners */}
        {state.error && (
          <div className={clsx(styles.banner, styles.bannerError)} role="alert">
            <Icon name="warning" size={14} />
            <span>{state.error}</span>
          </div>
        )}
        {state.plan?.remoteRebuilt && (
          <div className={clsx(styles.banner, styles.bannerWarn)} role="status">
            <Icon name="info" size={14} />
            <span>
              <T>
                Remote host or Dev Container was rebuilt (new host marker detected). Baseline was reset so local assets
                appear as New rather than remote deletions.
              </T>
            </span>
          </div>
        )}
        {needsExecPullConfirm && (
          <div className={clsx(styles.banner, styles.bannerWarn)} role="alert">
            <Icon name="warning" size={14} />
            <Checkbox
              checked={state.allowExecutablePull}
              onChange={(checked) => useEnvSync.setState({ allowExecutablePull: checked })}
              label={tr(
                "I reviewed the selected executable remote items (MCP commands, scripts, hooks, or plugins) and approve pulling them to my desktop.",
              )}
            />
          </div>
        )}
        {state.lastResult && (
          <div className={clsx(styles.banner, styles.bannerSuccess)} role="status">
            <Icon name="check" size={14} />
            <span>
              {state.lastResult.dryRun
                ? tr`Dry run complete: ${state.lastResult.appliedCount} would apply, ${state.lastResult.skippedCount} skipped, ${state.lastResult.conflictCount} conflicts.`
                : tr`Sync complete: ${state.lastResult.appliedCount} applied, ${state.lastResult.skippedCount} skipped, ${state.lastResult.conflictCount} conflicts, ${state.lastResult.errorCount} errors.`}
            </span>
            {state.lastResult.snapshotId && !state.lastResult.dryRun && (
              <Button
                size="small"
                onClick={() =>
                  void runEnvSyncRollback(
                    state.lastResult!.snapshotId!,
                    state.lastResult!.direction === "push" ? "remote" : "local",
                  )
                }
              >
                <T>Undo (Rollback)</T>
              </Button>
            )}
          </div>
        )}

        {/* Diff & Sync tab */}
        {state.activeTab === "sync" && (
          <>
            <div className={styles.filterBar}>
              <div className={styles.pills} role="group" aria-label={tr("Filter by agent")}>
                {AGENT_FILTERS.map((agent) => (
                  <button
                    key={agent}
                    type="button"
                    className={clsx(styles.pill, state.agentFilter === agent && styles.pillActive)}
                    onClick={() => useEnvSync.setState({ agentFilter: agent })}
                  >
                    {AGENT_LABEL[agent]}
                  </button>
                ))}
              </div>
              <div className={styles.spacer} />
              <Select<StatusFilter>
                aria-label={tr("Filter by status")}
                value={state.statusFilter}
                options={[
                  { value: "all", label: tr("All statuses") },
                  { value: "changed", label: tr("Changed only") },
                  { value: "conflicts", label: tr("Conflicts & Remote newer") },
                ]}
                onChange={(v) => useEnvSync.setState({ statusFilter: v })}
              />
              <Input
                placeholder={tr("Filter paths…")}
                value={state.search}
                onChange={(e) => useEnvSync.setState({ search: e.target.value })}
                aria-label={tr("Filter paths")}
              />
            </div>

            {state.loading ? (
              <div className={styles.center}>
                <Spinner size={18} />
                <T>Scanning desktop and remote host environment…</T>
              </div>
            ) : !state.plan ? (
              <div className={styles.center}>
                <T>Connect to a remote host to inspect environment customizations.</T>
              </div>
            ) : (
              <div className={styles.splitWrap}>
                <SplitGroup orientation="horizontal" defaultLayout={{ tree: 42, inspector: 58 }}>
                  <SplitPanel id="tree" minSize={28}>
                    <div className={styles.treePane} aria-label={tr("Environment assets tree")}>
                      {SCOPE_ORDER.map((scope) => {
                        const scopeItems = filteredItems.filter((i) => i.scope === scope);
                        if (scopeItems.length === 0) return null;
                        const scopeTri = triStateForItems(scopeItems, state.selectedIds);
                        return (
                          <div key={scope} className={styles.scopeBlock}>
                            <div className={styles.scopeHeader}>
                              <Checkbox
                                checked={scopeTri === "checked"}
                                indeterminate={scopeTri === "indeterminate"}
                                onChange={(checked) => toggleGroupSelected(scopeItems, checked)}
                                label={
                                  scope === "user"
                                    ? tr`User / Host (${state.plan!.localHome} ↔ ${state.plan!.remoteHome})`
                                    : tr`Workspace (${state.plan!.remoteWorkspace ?? "project"})`
                                }
                              />
                            </div>
                            {CATEGORY_ORDER.map((category) => {
                              const catItems = scopeItems.filter((i) => i.category === category);
                              if (catItems.length === 0) return null;
                              const catTri = triStateForItems(catItems, state.selectedIds);
                              return (
                                <div key={`${scope}:${category}`} className={styles.categoryBlock}>
                                  <div className={styles.categoryHeader}>
                                    <Checkbox
                                      checked={catTri === "checked"}
                                      indeterminate={catTri === "indeterminate"}
                                      onChange={(checked) => toggleGroupSelected(catItems, checked)}
                                      label={tr(CATEGORY_LABEL[category])}
                                    />
                                  </div>
                                  {catItems.map((item) => (
                                    <div
                                      key={item.id}
                                      className={clsx(
                                        styles.itemRow,
                                        state.activeItemId === item.id && styles.itemRowActive,
                                      )}
                                      onClick={() => void loadItemPreview(item.id)}
                                    >
                                      <span onClick={(e) => e.stopPropagation()}>
                                        <Checkbox
                                          checked={Boolean(state.selectedIds[item.id])}
                                          onChange={(checked) => toggleItemSelected(item.id, checked)}
                                          aria-label={item.displayPath}
                                        />
                                      </span>
                                      <div className={styles.itemMain}>
                                        <span className={styles.itemTitle}>{item.label}</span>
                                        <span className={styles.itemPath}>{item.displayPath}</span>
                                      </div>
                                      <div className={styles.badges}>
                                        <span className={clsx(styles.badge, statusBadgeClass(item.status))}>
                                          {STATUS_LABEL[item.status]}
                                        </span>
                                        {item.hasPathRewrite && (
                                          <span className={clsx(styles.badge, styles.badgeWarn)}>Path Rewrite</span>
                                        )}
                                        {item.trust === "executable" && (
                                          <span className={clsx(styles.badge, styles.badgeWarn)}>Exec</span>
                                        )}
                                        {item.gitIgnored && <span className={styles.badge}>Git-ignored</span>}
                                      </div>
                                    </div>
                                  ))}
                                </div>
                              );
                            })}
                          </div>
                        );
                      })}
                    </div>
                  </SplitPanel>

                  <SplitHandle />

                  <SplitPanel id="inspector" minSize={35}>
                    <div className={styles.inspectorPane} aria-label={tr("Portability and diff inspector")}>
                      {!activeItem ? (
                        <div className={styles.center}>
                          <T>Select an item to preview its diff and portability checks.</T>
                        </div>
                      ) : (
                        <>
                          <div className={styles.inspectorHeader}>
                            <div className={styles.inspectorTitleRow}>
                              <strong>{activeItem.label}</strong>
                              <span className={clsx(styles.badge, statusBadgeClass(activeItem.status))}>
                                {STATUS_LABEL[activeItem.status]}
                              </span>
                              <span className={styles.badge}>{AGENT_LABEL[activeItem.agent]}</span>
                              <div className={styles.spacer} />
                              {(activeItem.status === "conflict" || activeItem.status === "remoteNewer") && (
                                <Select<EnvSyncConflictAction>
                                  aria-label={tr("Conflict action")}
                                  value={state.conflictActions[activeItem.id] ?? activeItem.conflictDefault}
                                  options={[
                                    {
                                      value: "useSource",
                                      label:
                                        state.direction === "push" ? tr("Overwrite Remote") : tr("Overwrite Local"),
                                    },
                                    {
                                      value: "keepTarget",
                                      label: state.direction === "push" ? tr("Keep Remote") : tr("Keep Local"),
                                    },
                                    { value: "skip", label: tr("Skip") },
                                  ]}
                                  onChange={(a) => setItemConflictAction(activeItem.id, a)}
                                />
                              )}
                            </div>
                            <span className={styles.inspectorPath}>
                              {activeItem.displayPath} · {activeItem.mergeStrategy}
                            </span>

                            {(activeItem.portabilityHints.length > 0 ||
                              activeItem.warnings.length > 0 ||
                              (state.preview?.patchSummary.length ?? 0) > 0) && (
                              <div className={styles.hintsBox}>
                                {activeItem.portabilityHints.map((hint) => (
                                  <div key={`${hint.kind}:${hint.original}`} className={styles.hintRow}>
                                    <Icon name={hint.reversible ? "info" : "warning"} size={12} />
                                    <span>{hint.message}</span>
                                    {hint.kind === "stdioBinary" && hint.remoteAvailable != null && (
                                      <span
                                        className={clsx(
                                          styles.badge,
                                          hint.remoteAvailable ? styles.badgeNew : styles.badgeConflict,
                                        )}
                                      >
                                        {hint.remoteAvailable
                                          ? tr`Remote which: ${hint.remoteResolvedPath ?? "found"}`
                                          : tr("Missing on remote PATH")}
                                      </span>
                                    )}
                                    {hint.kind === "stdioBinary" && hint.suggested && (
                                      <Button
                                        size="small"
                                        onClick={() => setBinaryRewrite(activeItem.id, hint.original, hint.suggested!)}
                                      >
                                        {tr`Rewrite to "${hint.suggested}"`}
                                      </Button>
                                    )}
                                  </div>
                                ))}
                                {activeItem.warnings.map((w) => (
                                  <div key={w} className={styles.hintRow}>
                                    <Icon name="warning" size={12} />
                                    <span>{w}</span>
                                  </div>
                                ))}
                                {state.preview && state.preview.patchSummary.length > 0 && (
                                  <div className={styles.hintRow}>
                                    <strong>
                                      <T>Key-level patch:</T>
                                    </strong>
                                    <span className={styles.mono}>{state.preview.patchSummary.join(" · ")}</span>
                                  </div>
                                )}
                              </div>
                            )}
                          </div>

                          <div className={styles.diffBody}>
                            {state.previewLoading ? (
                              <div className={styles.center}>
                                <Spinner size={14} />
                                <T>Loading diff preview…</T>
                              </div>
                            ) : state.previewError ? (
                              <div className={styles.center}>
                                <span className={styles.bannerError}>{state.previewError}</span>
                              </div>
                            ) : !state.preview ? (
                              <div className={styles.center}>
                                <T>No preview available.</T>
                              </div>
                            ) : state.preview.binary ? (
                              <div className={styles.center}>
                                <T>Binary file cannot be previewed as text.</T>
                              </div>
                            ) : state.preview.tooLarge ? (
                              <div className={styles.center}>
                                <T>File exceeds text preview size limit.</T>
                              </div>
                            ) : diffViewer ? (
                              <Suspense
                                fallback={
                                  <div className={styles.center}>
                                    <Spinner size={14} />
                                  </div>
                                }
                              >
                                <diffViewer.component
                                  input={{
                                    kind: "diff",
                                    key: `env-sync:${state.direction}:${state.preview.itemId}`,
                                    path: state.preview.displayPath,
                                    data: {
                                      path: state.preview.displayPath,
                                      title: state.preview.label,
                                      left: {
                                        type: "text",
                                        text: state.preview.beforeText,
                                        label: state.preview.beforeLabel,
                                      },
                                      right: {
                                        type: "text",
                                        text: state.preview.afterText,
                                        label: state.preview.afterLabel,
                                      },
                                      embedded: true,
                                      mode: "split",
                                    },
                                  }}
                                />
                              </Suspense>
                            ) : (
                              <pre className={styles.panelScroll}>{state.preview.afterText}</pre>
                            )}
                          </div>
                        </>
                      )}
                    </div>
                  </SplitPanel>
                </SplitGroup>
              </div>
            )}
          </>
        )}

        {/* Backups tab */}
        {state.activeTab === "backups" && (
          <div className={styles.panelScroll}>
            <div className={styles.card}>
              <strong>
                <T>Pre-Overwrite Backup Snapshots</T>
              </strong>
              {state.backups.length === 0 ? (
                <span className={styles.muted}>
                  <T>No backup snapshots recorded yet. A snapshot is saved automatically before overwriting files.</T>
                </span>
              ) : (
                state.backups.map((snap) => (
                  <div key={`${snap.location}:${snap.id}`} className={styles.cardRow}>
                    <div>
                      <div className={styles.mono}>
                        {snap.id} ({snap.location} · {snap.direction})
                      </div>
                      <div className={styles.muted}>
                        {formatTimestamp(snap.createdAtMs)} · {snap.itemCount} files
                      </div>
                    </div>
                    <Button
                      size="small"
                      disabled={state.applying}
                      onClick={() => void runEnvSyncRollback(snap.id, snap.location)}
                    >
                      <T>Rollback</T>
                    </Button>
                  </div>
                ))
              )}
            </div>
          </div>
        )}
      </div>
    </Dialog>
  );
}
