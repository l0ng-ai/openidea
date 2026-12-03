/**
 * Settings › Agents › Agent Plugins: unified hub for composite agent plugin bundles
 * (`plugin.json`, `.claude-plugin`, `.plugin`, `.codex-plugin`,
 * `gemini-extension.json`), live projection into Skills / MCP Connections / Memory,
 * Keychain-backed `userConfig` options, marketplaces, and capability consent.
 */
import clsx from "clsx";
import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  AgentMarketplaceBrowseResult,
  AgentMarketplaceCandidate,
  AgentPluginCatalog,
  AgentPluginInstallTarget,
  AgentPluginPreview,
  AgentPluginSource,
  AgentPluginState,
  McpScope,
} from "@/bindings";
import { closeSettings, pendingChanges, useSettingsDialog } from "@/features/settings/model/staging";
import { settingsWindowParent } from "@/features/settings/window/bridge";
import { executeAction, getAction } from "@/platform/actions";
import { revealInFileManager, revealInFileManagerLabel } from "@/platform/fileManager";
import { formatMessage, useTx } from "@/platform/i18n";
import { isTauri, onIdeEvent } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { Button, Checkbox, Dialog, Icon, IconButton, Input, SearchField, Select, Tabs, Toggle, T } from "@/ui";
import { editorService } from "@/workbench/contributions";
import { AgentRemoteIcon } from "./AgentRemoteIcon";
import { MCP_PAGE, MEMORY_PAGE, SKILLS_PAGE, providerIcon } from "./model";
import {
  EMPTY_PLUGIN_CATALOG,
  PLUGIN_SOURCE_GROUPS,
  defaultPluginsBackend,
  isCliDiscoveredPluginSource,
  pluginFormatLabel,
  pluginGroupPath,
  pluginGroupTitle,
  unregisteredSuggestedMarketplaces,
  usePluginsCatalog,
  type PluginsBackend,
} from "./pluginsModel";
import page from "./SettingsPage.module.css";
import styles from "./AgentPluginsPage.module.css";

export { defaultPluginsBackend, type PluginsBackend };

type SourceTab = "all" | "cli";

const PLUGIN_HARNESSES = [
  { id: "claude", label: "Claude Code" },
  { id: "copilot", label: "GitHub Copilot" },
  { id: "codex", label: "Codex" },
  { id: "gemini", label: "Gemini CLI" },
] as const;

function pluginTarget(preview: AgentPluginPreview, harness: string): AgentPluginInstallTarget | undefined {
  return preview.targets.find((t) => t.harness === harness);
}

function supportsPluginHarness(preview: AgentPluginPreview, harness: string): boolean {
  return !!pluginTarget(preview, harness)?.supported;
}

function matchesTab(state: AgentPluginState, tab: SourceTab): boolean {
  const { source } = state.plugin;
  switch (tab) {
    case "all":
      return true;
    case "cli":
      return isCliDiscoveredPluginSource(source);
  }
}

function componentSummary(state: AgentPluginState, tx: (text: string) => string): string {
  const cap = state.plugin.capabilities;
  const parts: string[] = [];
  if (cap.skillCount > 0) {
    parts.push(formatMessage(tx("{count} skills"), { count: cap.skillCount }));
  }
  if (cap.mcpCount > 0) {
    parts.push(formatMessage(tx("{count} MCP"), { count: cap.mcpCount }));
  }
  if (cap.ruleCount > 0) {
    parts.push(formatMessage(tx("{count} rules"), { count: cap.ruleCount }));
  }
  const hookCount = cap.hookFiles?.length ?? 0;
  if (hookCount > 0) {
    parts.push(formatMessage(tx("{count} hooks"), { count: hookCount }));
  }
  if (cap.subagentCount > 0) {
    parts.push(formatMessage(tx("{count} agents"), { count: cap.subagentCount }));
  }
  return parts.join(" · ");
}

export function AgentPluginsPage({ backend = defaultPluginsBackend }: { backend?: PluginsBackend }) {
  const tx = useTx();
  const hasTrustedProject = useProject((s) => !!s.project?.root && !!s.project?.trusted);
  const [tab, setTab] = useState<SourceTab>("all");
  const [catalog, setCatalog] = useState<AgentPluginCatalog>(EMPTY_PLUGIN_CATALOG);
  const [query, setQuery] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [consentTarget, setConsentTarget] = useState<AgentPluginState | null>(null);
  const [marketplacesOpen, setMarketplacesOpen] = useState(false);
  const [installSourceInit, setInstallSourceInit] = useState<string | null>(null);

  const syncCatalog = useCallback(
    (next: AgentPluginCatalog) => {
      setCatalog(next);
      if (backend === defaultPluginsBackend) {
        usePluginsCatalog.setState({ catalog: next, loaded: true });
      }
    },
    [backend],
  );

  const load = useCallback(() => {
    backend
      .list()
      .then((next) => {
        syncCatalog(next);
        setError(null);
      })
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)));
  }, [backend, syncCatalog]);

  useEffect(() => {
    load();
    if (backend !== defaultPluginsBackend || !isTauri() || typeof onIdeEvent !== "function") return;
    return onIdeEvent("settingsChanged", (e) => {
      if (!e.key || e.key.startsWith("agents.plugins")) {
        load();
      }
    });
  }, [load, backend]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return catalog.plugins.filter((s) => {
      if (!matchesTab(s, tab)) return false;
      if (!q) return true;
      return (
        s.plugin.displayName.toLowerCase().includes(q) ||
        s.plugin.name.toLowerCase().includes(q) ||
        s.plugin.description.toLowerCase().includes(q) ||
        (s.plugin.marketplace ?? "").toLowerCase().includes(q) ||
        s.plugin.rootPath.toLowerCase().includes(q)
      );
    });
  }, [catalog.plugins, query, tab]);

  const suggestedMarketplaces = useMemo(
    () => unregisteredSuggestedMarketplaces(catalog.marketplaces),
    [catalog.marketplaces],
  );

  const grouped = useMemo(() => {
    const order = Object.keys(PLUGIN_SOURCE_GROUPS) as AgentPluginSource[];
    const out: Array<{ source: AgentPluginSource; scope: McpScope; items: AgentPluginState[]; key: string }> = [];
    for (const source of order) {
      for (const scope of ["workspace", "user"] as const) {
        const items = filtered.filter((s) => s.plugin.source === source && s.plugin.scope === scope);
        if (items.length > 0) out.push({ source, scope, items, key: `${source}:${scope}` });
      }
    }
    return out;
  }, [filtered]);

  const tabCount = (target: SourceTab) => catalog.plugins.filter((s) => matchesTab(s, target)).length;

  const scopeOf = (state: AgentPluginState): McpScope => state.plugin.scope;

  const runMutation = async (key: string, fn: () => Promise<AgentPluginCatalog>) => {
    setBusyKey(key);
    setError(null);
    try {
      const next = await fn();
      syncCatalog(next);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyKey(null);
    }
  };

  const openPluginFile = useCallback((filePath: string) => {
    const { project, lightEdit } = useProject.getState();
    const inSeparateWindow = !!settingsWindowParent();
    setError(null);
    void (async () => {
      if (!project && !lightEdit && !inSeparateWindow && getAction("file.openPaths")) {
        await executeAction("file.openPaths", [filePath]);
      } else {
        await editorService().openFile(filePath, { focus: true });
      }
      const dialog = useSettingsDialog.getState();
      if (
        dialog.open &&
        !inSeparateWindow &&
        pendingChanges(dialog).length === 0 &&
        Object.keys(dialog.stagedSecrets).length === 0 &&
        Object.keys(dialog.stagedExternal).length === 0
      ) {
        closeSettings();
      }
    })().catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)));
  }, []);

  return (
    <div className={page.page}>
      <p className={page.lead}>
        <T>
          Plugins installed by each agent harness, grouped by harness and scope. Changes update the harness's own
          configuration without staging or converting plugin files.
        </T>
      </p>

      <div className={styles.summaryBox}>
        <div className={styles.summaryHeader}>
          <span className={styles.summaryTitle}>
            <T>Active Bundle Projection</T>
          </span>
          {backend.addMarketplace && (
            <Button size="small" onClick={() => setMarketplacesOpen(true)}>
              {formatMessage(tx("Marketplaces ({count})…"), { count: catalog.marketplaces.length })}
            </Button>
          )}
        </div>
        <div className={styles.summaryPills}>
          <button
            type="button"
            className={styles.projectionLink}
            onClick={() => void executeAction("file.settings", SKILLS_PAGE)}
          >
            {formatMessage(tx("{count} skills → Skills"), { count: catalog.projectedSkills })}
          </button>
          <button
            type="button"
            className={styles.projectionLink}
            onClick={() => void executeAction("file.settings", MCP_PAGE)}
          >
            {formatMessage(tx("{count} MCP servers → MCP Connections"), { count: catalog.projectedMcpServers })}
          </button>
          <button
            type="button"
            className={styles.projectionLink}
            onClick={() => void executeAction("file.settings", MEMORY_PAGE)}
          >
            {formatMessage(tx("{count} rules → Memory"), { count: catalog.projectedRules })}
          </button>
        </div>

        {(catalog.marketplaces.length > 0 || (suggestedMarketplaces.length > 0 && backend.browseMarketplace)) && (
          <div className={styles.marketplaceRow}>
            <div className={styles.marketplaceChips}>
              {catalog.marketplaces.map((m) => (
                <span key={`${m.scope}:${m.id}`} className={styles.marketplaceChip}>
                  <span className={clsx(page.statusDot, page.statusOn)} />
                  <span>{m.name}</span>
                  {backend.browseMarketplace && (
                    <button type="button" className={page.link} onClick={() => setInstallSourceInit(m.source)}>
                      <T>Browse</T>
                    </button>
                  )}
                </span>
              ))}
              {backend.browseMarketplace &&
                suggestedMarketplaces.map((preset) => (
                  <span key={preset.id} className={styles.marketplaceChip} title={tx(preset.description)}>
                    <span className={page.statusDot} />
                    <span>{preset.name}</span>
                    <button type="button" className={page.link} onClick={() => setInstallSourceInit(preset.source)}>
                      <T>Browse</T>
                    </button>
                    {backend.addMarketplace && (
                      <>
                        <span className={styles.chipSep} aria-hidden="true">
                          ·
                        </span>
                        <button
                          type="button"
                          className={page.link}
                          disabled={busyKey === `add-mkt:${preset.source}`}
                          onClick={() =>
                            void runMutation(`add-mkt:${preset.source}`, () =>
                              backend.addMarketplace!("user", preset.source),
                            )
                          }
                        >
                          <T>Add</T>
                        </button>
                      </>
                    )}
                  </span>
                ))}
            </div>
          </div>
        )}
      </div>

      <div className={page.topControls}>
        <div className={page.tabBar}>
          <Tabs
            variant="compact"
            aria-label={tx("Agent plugin sources")}
            activeId={tab}
            onSelect={(id) => setTab(id as SourceTab)}
            items={[
              {
                id: "all",
                label: tx("All"),
                text: tx("All"),
                trailing: <span className={page.badge}>{catalog.plugins.length}</span>,
              },
              {
                id: "cli",
                label: tx("Agent Folders"),
                text: tx("Agent Folders"),
                trailing: <span className={page.badge}>{tabCount("cli")}</span>,
              },
            ]}
          />
        </div>

        <div className={clsx(page.searchRow, styles.searchRow)}>
          <SearchField
            className={page.search}
            value={query}
            onChange={setQuery}
            placeholder={tx("Type to search...")}
            aria-label={tx("Search agent plugins")}
          />
          {backend.install && (
            <Button onClick={() => setInstallSourceInit("")}>
              <T>Install Plugin…</T>
            </Button>
          )}
          <IconButton icon="refresh" title={tx("Rescan")} onClick={load} />
        </div>
      </div>

      {error && (
        <div className={page.error} role="alert">
          <Icon name="error" size={14} />
          <span>{error}</span>
        </div>
      )}

      <div className={page.sections}>
        {grouped.map(({ source, scope, items, key }) => {
          const isCollapsed = !!collapsed[key];
          const title = `${pluginGroupTitle(source, tx)} · ${tx(scope === "workspace" ? "Workspace" : "User")}`;
          return (
            <section key={key} className={page.section} aria-label={title}>
              <div className={page.sectionBar}>
                <button
                  type="button"
                  className={clsx(page.sectionToggle, styles.groupToggle)}
                  aria-expanded={!isCollapsed}
                  onClick={() => setCollapsed((prev) => ({ ...prev, [key]: !prev[key] }))}
                >
                  <Icon name={isCollapsed ? "chevron-right" : "chevron-down"} size={14} className={page.chevron} />
                  <span className={clsx(page.sectionTitle, styles.groupTitle)}>{title}</span>
                  <span className={page.badge}>{items.length}</span>
                  <span className={clsx(page.sectionHint, styles.groupPath)} title={pluginGroupPath(source, scope)}>
                    {pluginGroupPath(source, scope)}
                  </span>
                </button>
              </div>

              {!isCollapsed && (
                <div className={page.sectionBody} role="list">
                  {items.map((state) => (
                    <PluginCard
                      key={state.plugin.id}
                      state={state}
                      scope={scopeOf(state)}
                      hasTrustedProject={hasTrustedProject}
                      busy={busyKey === state.plugin.id}
                      isExpanded={!!expanded[state.plugin.id]}
                      onToggleExpand={() =>
                        setExpanded((prev) => ({ ...prev, [state.plugin.id]: !prev[state.plugin.id] }))
                      }
                      onToggleEnabled={(nextEnabled) => {
                        if (nextEnabled && (state.consentRequired || state.plugin.capabilities.requiresConsent)) {
                          setConsentTarget(state);
                          return;
                        }
                        void runMutation(state.plugin.id, () =>
                          backend.setEnabled(state.plugin.id, scopeOf(state), nextEnabled, false),
                        );
                      }}
                      onOpenFile={openPluginFile}
                    />
                  ))}
                </div>
              )}
            </section>
          );
        })}

        {grouped.length === 0 && !error && (
          <div className={page.emptyBox}>
            <T>No agent plugins found.</T>
          </div>
        )}
      </div>

      {consentTarget && (
        <CapabilityConsentDialog
          state={consentTarget}
          scope={scopeOf(consentTarget)}
          backend={backend}
          onApproved={(next) => {
            syncCatalog(next);
            setConsentTarget(null);
          }}
          onClose={() => setConsentTarget(null)}
        />
      )}

      {marketplacesOpen && backend.addMarketplace && backend.removeMarketplace && (
        <MarketplacesDialog
          catalog={catalog}
          hasTrustedProject={hasTrustedProject}
          backend={backend}
          onUpdated={syncCatalog}
          onBrowse={(source) => {
            setMarketplacesOpen(false);
            setInstallSourceInit(source);
          }}
          onClose={() => setMarketplacesOpen(false)}
        />
      )}

      {installSourceInit !== null && backend.install && backend.preview && (
        <InstallPluginDialog
          initialSource={installSourceInit}
          marketplaces={catalog.marketplaces}
          hasTrustedProject={hasTrustedProject}
          backend={backend}
          onInstalled={(next) => {
            syncCatalog(next);
            setInstallSourceInit(null);
          }}
          onClose={() => setInstallSourceInit(null)}
        />
      )}
    </div>
  );
}

function PluginCard({
  state,
  scope,
  hasTrustedProject,
  busy,
  isExpanded,
  onToggleExpand,
  onToggleEnabled,
  onOpenFile,
}: {
  state: AgentPluginState;
  scope: McpScope;
  hasTrustedProject: boolean;
  busy: boolean;
  isExpanded: boolean;
  onToggleExpand: () => void;
  onToggleEnabled: (enabled: boolean) => void;
  onOpenFile: (path: string) => void;
}) {
  const tx = useTx();
  const { plugin } = state;
  const summary = componentSummary(state, tx);
  const group = PLUGIN_SOURCE_GROUPS[plugin.source];
  const details = [summary, plugin.approxTokens > 0 ? `~${plugin.approxTokens}t` : ""].filter(Boolean).join(" · ");
  const subtitle = [details, plugin.description].filter(Boolean).join(" · ");
  const needsReview = state.consentRequired && !state.enabled;

  return (
    <div role="listitem" className={page.card}>
      <div className={clsx(page.cardHeader, styles.row, needsReview && styles.reviewRow)}>
        <button
          type="button"
          className={clsx(page.cardExpandBtn, styles.expand)}
          aria-expanded={isExpanded}
          onClick={onToggleExpand}
        >
          <Icon name={isExpanded ? "chevron-down" : "chevron-right"} size={13} className={page.chevron} />
          <span className={page.cardMain}>
            <span className={styles.titleRow}>
              <span className={styles.entryTitle} title={plugin.displayName}>
                {plugin.displayName}
              </span>
              {plugin.version && (
                <span className={styles.version} title={plugin.version}>
                  v{plugin.version}
                </span>
              )}
            </span>
            {subtitle && (
              <span className={styles.subtitle} title={subtitle}>
                {subtitle}
              </span>
            )}
            {(state.origin === "trust" || state.consentRequired) && (
              <span className={styles.statusRow}>
                {state.origin === "trust" && (
                  <span>
                    <T>Untrusted workspace</T>
                  </span>
                )}
                {state.consentRequired && (
                  <span>
                    <T>Approval required</T>
                  </span>
                )}
              </span>
            )}
          </span>
        </button>

        <div className={clsx(styles.controls, styles.rowControls)}>
          {needsReview ? (
            <Button
              size="small"
              disabled={busy || (state.origin === "trust" && !hasTrustedProject)}
              onClick={() => onToggleEnabled(true)}
            >
              <T>Review &amp; Enable…</T>
            </Button>
          ) : (
            <Toggle
              aria-label={formatMessage(tx("Enable {name}"), { name: plugin.displayName })}
              checked={state.enabled}
              disabled={busy || (state.origin === "trust" && !hasTrustedProject)}
              onChange={onToggleEnabled}
            />
          )}
        </div>
      </div>

      {isExpanded && (
        <div className={page.cardDrawer}>
          {plugin.description && <span className={styles.description}>{plugin.description}</span>}
          {details && <span className={styles.hint}>{details}</span>}
          <div className={page.metaGrid}>
            {plugin.version && (
              <>
                <span className={page.metaLabel}>
                  <T>Version</T>
                </span>
                <span className={page.metaValue}>{plugin.version}</span>
              </>
            )}
            {plugin.marketplace && (
              <>
                <span className={page.metaLabel}>
                  <T>Marketplace</T>
                </span>
                <span className={page.metaValue}>{plugin.marketplace}</span>
              </>
            )}
            {plugin.formats.length > 0 && (
              <>
                <span className={page.metaLabel}>
                  <T>Format</T>
                </span>
                <span className={page.metaValue}>{plugin.formats.map(pluginFormatLabel).join(" · ")}</span>
              </>
            )}

            <span className={page.metaLabel}>
              <T>Scope</T>
            </span>
            <span className={page.metaValue}>{scope === "workspace" ? tx("Workspace") : tx("User")}</span>

            <span className={page.metaLabel}>
              <T>Path</T>
            </span>
            <span className={page.metaValue}>{plugin.rootPath}</span>

            {(plugin.alsoIn?.length ?? 0) > 0 && (
              <>
                <span className={page.metaLabel}>
                  <T>Also linked in</T>
                </span>
                <span className={page.metaValue}>
                  {plugin.alsoIn
                    ?.map((s) => `${pluginGroupTitle(s, tx)} (${PLUGIN_SOURCE_GROUPS[s].paths})`)
                    .join(" · ")}
                </span>
              </>
            )}

            {plugin.author && (
              <>
                <span className={page.metaLabel}>
                  <T>Author</T>
                </span>
                <span className={page.metaValue}>{plugin.author}</span>
              </>
            )}

            <span className={page.metaLabel}>
              <T>Projected items</T>
            </span>
            <span className={styles.summaryPills}>
              {plugin.capabilities.skillCount > 0 && (
                <button
                  type="button"
                  className={styles.projectionLink}
                  onClick={() => void executeAction("file.settings", SKILLS_PAGE)}
                >
                  {formatMessage(tx("{count} skills → Skills"), { count: plugin.capabilities.skillCount })}
                </button>
              )}
              {plugin.capabilities.mcpCount > 0 && (
                <button
                  type="button"
                  className={styles.projectionLink}
                  onClick={() => void executeAction("file.settings", MCP_PAGE)}
                >
                  {formatMessage(tx("{count} MCP servers → MCP Connections"), { count: plugin.capabilities.mcpCount })}
                </button>
              )}
              {plugin.capabilities.ruleCount > 0 && (
                <button
                  type="button"
                  className={styles.projectionLink}
                  onClick={() => void executeAction("file.settings", MEMORY_PAGE)}
                >
                  {formatMessage(tx("{count} rules → Memory"), { count: plugin.capabilities.ruleCount })}
                </button>
              )}
              {(plugin.capabilities.hookFiles?.length ?? 0) > 0 && (
                <span className={page.metaValue}>{(plugin.capabilities.hookFiles ?? []).join(", ")}</span>
              )}
            </span>

            {(plugin.warnings?.length ?? 0) > 0 && (
              <>
                <span className={page.metaLabel}>
                  <T>Validation</T>
                </span>
                <span className={page.metaValue}>{plugin.warnings?.join("; ")}</span>
              </>
            )}
          </div>

          {group.agent && (
            <span className={clsx(styles.hint, styles.nativeHint)}>
              <Icon name={providerIcon(group.agent)} size={12} />
              <span>{tx(group.label)} reads this bundle natively.</span>
            </span>
          )}

          <div className={page.drawerFooter}>
            <div className={page.drawerButtons}>
              {plugin.readmePath && (
                <Button size="small" onClick={() => onOpenFile(plugin.readmePath!)}>
                  <T>Open README</T>
                </Button>
              )}
              {plugin.manifestPath && (
                <Button size="small" onClick={() => onOpenFile(plugin.manifestPath!)}>
                  <T>Open Manifest</T>
                </Button>
              )}
              <Button size="small" onClick={() => void revealInFileManager(plugin.rootPath)}>
                {tx(revealInFileManagerLabel())}
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

function CapabilityConsentDialog({
  state,
  scope,
  backend,
  onApproved,
  onClose,
}: {
  state: AgentPluginState;
  scope: McpScope;
  backend: PluginsBackend;
  onApproved: (next: AgentPluginCatalog) => void;
  onClose: () => void;
}) {
  const tx = useTx();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const cap = state.plugin.capabilities;

  const approve = async () => {
    setSaving(true);
    setError(null);
    try {
      const next = await backend.setEnabled(state.plugin.id, scope, true, true, cap.capabilityHash ?? null);
      onApproved(next);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      open
      title={formatMessage(tx("Approve Plugin Capabilities — {name}"), { name: state.plugin.displayName })}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button variant="primary" disabled={saving} onClick={() => void approve()}>
            <T>Trust &amp; Enable Plugin</T>
          </Button>
        </>
      }
    >
      <div className={styles.dialogBody}>
        <span className={styles.hint}>
          <T>
            This agent plugin declares local MCP processes or lifecycle hooks that execute commands when active. Review
            its capabilities before enabling:
          </T>
        </span>

        <div className={styles.capBox}>
          {(cap.stdioCommands ?? []).map((cmd) => (
            <div key={cmd}>
              <div>
                <strong>
                  <T>Stdio MCP Process</T>
                </strong>
              </div>
              <div className={styles.codeLine}>{cmd}</div>
            </div>
          ))}
          {(cap.hookFiles ?? []).map((hf) => (
            <div key={hf}>
              <div>
                <strong>
                  <T>Lifecycle Hook File</T>
                </strong>
              </div>
              <div className={styles.codeLine}>{hf}</div>
            </div>
          ))}
        </div>

        {error && (
          <div className={page.error} role="alert">
            <Icon name="error" size={14} />
            <span>{error}</span>
          </div>
        )}
      </div>
    </Dialog>
  );
}

function MarketplacesDialog({
  catalog,
  hasTrustedProject,
  backend,
  onUpdated,
  onBrowse,
  onClose,
}: {
  catalog: AgentPluginCatalog;
  hasTrustedProject: boolean;
  backend: PluginsBackend;
  onUpdated: (next: AgentPluginCatalog) => void;
  onBrowse: (source: string) => void;
  onClose: () => void;
}) {
  const tx = useTx();
  const [scope, setScope] = useState<McpScope>("user");
  const [source, setSource] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const suggested = useMemo(() => unregisteredSuggestedMarketplaces(catalog.marketplaces), [catalog.marketplaces]);

  const addSource = async (targetSource: string) => {
    if (!backend.addMarketplace || !targetSource.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const next = await backend.addMarketplace(scope, targetSource.trim());
      onUpdated(next);
      if (targetSource === source) setSource("");
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const add = () => addSource(source);

  const remove = async (mScope: McpScope, mSource: string) => {
    if (!backend.removeMarketplace) return;
    setBusy(true);
    setError(null);
    try {
      const next = await backend.removeMarketplace(mScope, mSource);
      onUpdated(next);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      title={tx("Plugin Marketplaces")}
      onClose={onClose}
      footer={
        <Button onClick={onClose}>
          <T>Close</T>
        </Button>
      }
    >
      <div className={styles.dialogBody}>
        <div className={styles.fieldRow}>
          <Select
            aria-label={tx("Marketplace scope")}
            value={scope}
            options={[
              { value: "user", label: tx("Global") },
              ...(hasTrustedProject ? [{ value: "workspace" as McpScope, label: tx("Workspace") }] : []),
            ]}
            onChange={setScope}
          />
          <Input
            className={page.search}
            aria-label={tx("Marketplace source")}
            value={source}
            placeholder="github/awesome-copilot"
            onChange={(e) => setSource(e.target.value)}
          />
          <Button variant="primary" disabled={busy || !source.trim()} onClick={() => void add()}>
            <T>Add</T>
          </Button>
        </div>

        <div className={styles.candidateList}>
          {catalog.marketplaces.map((m) => (
            <div key={`${m.scope}:${m.id}`} className={styles.candidateRow}>
              <div className={styles.candidateMain}>
                <span className={styles.entryTitle}>{m.name}</span>
                <span className={styles.codeLine}>{m.source}</span>
              </div>
              <div className={styles.controls}>
                <Button size="small" onClick={() => onBrowse(m.source)}>
                  <T>Browse</T>
                </Button>
                {!m.discovered && (
                  <Button size="small" disabled={busy} onClick={() => void remove(m.scope, m.source)}>
                    <T>Remove</T>
                  </Button>
                )}
              </div>
            </div>
          ))}
          {catalog.marketplaces.length === 0 && (
            <span className={styles.hint}>
              <T>No marketplaces registered yet. Add a GitHub owner/repo or local marketplace folder above.</T>
            </span>
          )}
        </div>

        {suggested.length > 0 && (
          <div className={styles.field}>
            <span className={styles.fieldLabel}>
              <T>Suggested Marketplaces</T>
            </span>
            <div className={styles.candidateList}>
              {suggested.map((preset) => (
                <div key={preset.id} className={styles.candidateRow}>
                  <div className={styles.candidateMain}>
                    <span className={styles.entryTitle}>{preset.name}</span>
                    <span className={styles.codeLine}>{preset.source}</span>
                  </div>
                  <div className={styles.controls}>
                    <Button size="small" onClick={() => onBrowse(preset.source)}>
                      <T>Browse</T>
                    </Button>
                    <Button
                      size="small"
                      variant="primary"
                      disabled={busy}
                      onClick={() => void addSource(preset.source)}
                    >
                      <T>Add</T>
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {error && (
          <div className={page.error} role="alert">
            <Icon name="error" size={14} />
            <span>{error}</span>
          </div>
        )}
      </div>
    </Dialog>
  );
}

function InstallPluginDialog({
  initialSource,
  marketplaces,
  hasTrustedProject,
  backend,
  onInstalled,
  onClose,
}: {
  initialSource: string;
  marketplaces: AgentPluginCatalog["marketplaces"];
  hasTrustedProject: boolean;
  backend: PluginsBackend;
  onInstalled: (next: AgentPluginCatalog) => void;
  onClose: () => void;
}) {
  const tx = useTx();
  const [source, setSource] = useState(initialSource);
  const [browsing, setBrowsing] = useState(() => Boolean(initialSource.trim() && backend.browseMarketplace));
  const [browseResult, setBrowseResult] = useState<AgentMarketplaceBrowseResult | null>(null);
  const [preview, setPreview] = useState<AgentPluginPreview | null>(null);
  const [previewFallbackIcon, setPreviewFallbackIcon] = useState<{
    iconUrl?: string | null;
    iconDarkUrl?: string | null;
  } | null>(null);
  const [scope, setScope] = useState<McpScope>(hasTrustedProject ? "workspace" : "user");
  const [harness, setHarness] = useState("claude");
  const [approveCaps, setApproveCaps] = useState(false);
  const [confirmWarnings, setConfirmWarnings] = useState(false);
  const [overwrite, setOverwrite] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const runBrowse = useCallback(
    async (targetSource: string) => {
      const clean = targetSource.trim();
      if (!clean || !backend.browseMarketplace) return;
      setBrowsing(true);
      setError(null);
      setPreview(null);
      try {
        const res = await backend.browseMarketplace(clean);
        setBrowseResult(res);
      } catch (e: unknown) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        setBrowsing(false);
      }
    },
    [backend],
  );

  useEffect(() => {
    const clean = initialSource.trim();
    const browseMarketplace = backend.browseMarketplace;
    if (!clean || !browseMarketplace) return;
    let cancelled = false;
    void browseMarketplace(clean)
      .then((res) => {
        if (!cancelled) setBrowseResult(res);
      })
      .catch((e: unknown) => {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (!cancelled) setBrowsing(false);
      });
    return () => {
      cancelled = true;
    };
  }, [initialSource, backend.browseMarketplace]);

  const openPreview = async (candidate: AgentMarketplaceCandidate) => {
    if (!backend.preview) return;
    setBrowsing(true);
    setError(null);
    try {
      const p = await backend.preview(candidate.sourceSpec, candidate.subpath || null, candidate.marketplace ?? null);
      setPreview(p);
      setPreviewFallbackIcon({ iconUrl: candidate.iconUrl, iconDarkUrl: candidate.iconDarkUrl });
      setHarness(PLUGIN_HARNESSES.find((h) => supportsPluginHarness(p, h.id))?.id ?? "claude");
      setApproveCaps(!p.capabilities.requiresConsent);
      setConfirmWarnings((p.scanWarnings?.length ?? 0) === 0);
      setOverwrite(false);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBrowsing(false);
    }
  };

  const previewDirect = async () => {
    const clean = source.trim();
    if (!clean) return;
    const isLocalPath = /^(?:\/|~[\\/]|\.\.?[\\/]|[A-Za-z]:[\\/])/.test(clean);
    if (!isLocalPath && backend.browseMarketplace) {
      try {
        setBrowsing(true);
        setError(null);
        const res = await backend.browseMarketplace(clean);
        setBrowseResult(res);
        setBrowsing(false);
        return;
      } catch (e: unknown) {
        if (!backend.preview) {
          setError(e instanceof Error ? e.message : String(e));
          setBrowsing(false);
          return;
        }
      }
    }
    if (backend.preview) {
      setBrowsing(true);
      setError(null);
      try {
        const p = await backend.preview(clean, null, null);
        setPreview(p);
        setPreviewFallbackIcon(null);
        setHarness(PLUGIN_HARNESSES.find((h) => supportsPluginHarness(p, h.id))?.id ?? "claude");
        setApproveCaps(!p.capabilities.requiresConsent);
        setConfirmWarnings((p.scanWarnings?.length ?? 0) === 0);
        setOverwrite(false);
      } catch (e: unknown) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        setBrowsing(false);
      }
    }
  };

  const doInstall = async () => {
    if (!preview || !backend.install) return;
    setInstalling(true);
    setError(null);
    try {
      const next = await backend.install({
        sourceKind: preview.sourceKind,
        owner: preview.owner ?? null,
        repo: preview.repo ?? null,
        gitRef: preview.gitRef ?? null,
        treeSha: preview.treeSha ?? null,
        commitSha: preview.commitSha ?? null,
        subpath: preview.subpath,
        localPath: preview.localPath ?? null,
        marketplace: preview.marketplace ?? null,
        marketplaceSource: preview.marketplaceSource ?? null,
        scope,
        harness,
        approveCapabilities: approveCaps,
        approvedCapabilityHash: approveCaps ? (preview.capabilities.capabilityHash ?? null) : null,
        confirmWarnings,
        overwrite,
      });
      onInstalled(next);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setInstalling(false);
    }
  };

  const needsCapConsent = !!preview?.capabilities.requiresConsent;
  const hasScanWarnings = (preview?.scanWarnings?.length ?? 0) > 0;
  const target = preview ? pluginTarget(preview, harness) : undefined;
  const overwriteRequired = !!target?.overwriteRequired;
  const workspaceBlocked = scope === "workspace" && !!target && !target.workspaceSupported;
  const canInstall =
    !!preview &&
    !installing &&
    !!target?.supported &&
    !workspaceBlocked &&
    (!overwriteRequired || overwrite) &&
    (!needsCapConsent || approveCaps) &&
    (!hasScanWarnings || confirmWarnings);

  return (
    <Dialog
      open
      title={tx("Install Agent Plugin")}
      onClose={onClose}
      footer={
        <>
          {preview && (
            <Button onClick={() => setPreview(null)}>
              <T>Back</T>
            </Button>
          )}
          <Button onClick={onClose}>
            <T>Cancel</T>
          </Button>
          {preview && (
            <Button variant="primary" disabled={!canInstall} onClick={() => void doInstall()}>
              <T>Trust &amp; Install Plugin</T>
            </Button>
          )}
        </>
      }
    >
      <div className={styles.dialogBody}>
        {!preview ? (
          <>
            <div className={styles.fieldRow}>
              <Input
                className={page.search}
                aria-label={tx("Plugin repository or local folder")}
                value={source}
                placeholder="owner/repo or /path/to/plugin"
                onChange={(e) => setSource(e.target.value)}
              />
              <Button variant="primary" disabled={browsing || !source.trim()} onClick={() => void previewDirect()}>
                <T>Browse</T>
              </Button>
            </div>

            {marketplaces.length > 0 && (
              <div className={styles.marketplaceChips}>
                {marketplaces.map((m) => (
                  <Button
                    key={`${m.scope}:${m.id}`}
                    size="small"
                    onClick={() => {
                      setSource(m.source);
                      void runBrowse(m.source);
                    }}
                  >
                    {m.name}
                  </Button>
                ))}
              </div>
            )}

            {browseResult && (
              <div className={styles.candidateList}>
                {browseResult.candidates.map((c) => (
                  <div key={`${c.name}:${c.subpath}`} className={styles.candidateRow}>
                    <AgentRemoteIcon iconUrl={c.iconUrl} iconDarkUrl={c.iconDarkUrl} className={styles.candidateIcon} />
                    <div className={styles.candidateMain}>
                      <span className={styles.entryTitle}>
                        {c.displayName} {c.version ? `v${c.version}` : ""}
                      </span>
                      {c.description && <span className={styles.hint}>{c.description}</span>}
                    </div>
                    <Button size="small" disabled={browsing} onClick={() => void openPreview(c)}>
                      <T>Preview…</T>
                    </Button>
                  </div>
                ))}
              </div>
            )}
          </>
        ) : (
          <>
            <div className={styles.fieldRow}>
              <AgentRemoteIcon
                iconUrl={preview.iconUrl ?? previewFallbackIcon?.iconUrl}
                iconDarkUrl={preview.iconUrl ? preview.iconDarkUrl : previewFallbackIcon?.iconDarkUrl}
                className={styles.candidateIcon}
              />
              <div className={styles.candidateMain}>
                <span className={styles.entryTitle}>
                  {preview.displayName} {preview.version ? `v${preview.version}` : ""}
                </span>
                {preview.description && <span className={styles.hint}>{preview.description}</span>}
              </div>
              <Select
                aria-label={tx("Install scope")}
                value={scope}
                options={[
                  { value: "user", label: tx("User") },
                  ...(hasTrustedProject ? [{ value: "workspace" as McpScope, label: tx("Workspace") }] : []),
                ]}
                onChange={(nextScope) => {
                  setScope(nextScope);
                  setOverwrite(false);
                }}
              />
            </div>
            <div className={styles.field}>
              <span className={styles.fieldLabel}>
                <T>Target harness</T>
              </span>
              <Select
                aria-label={tx("Target harness")}
                value={harness}
                options={PLUGIN_HARNESSES.map((h) => {
                  const t = pluginTarget(preview, h.id);
                  return {
                    value: h.id,
                    label: t?.supported ? tx(h.label) : `${tx(h.label)} — ${t?.reason ?? tx("unsupported manifest")}`,
                    disabled: !t?.supported,
                  };
                })}
                onChange={(next) => {
                  setHarness(next);
                  setOverwrite(false);
                }}
              />
            </div>
            {workspaceBlocked && (
              <div className={page.error} role="alert">
                <Icon name="error" size={14} />
                <span>
                  <T>Copilot enables plugins for one repository only when they come from a marketplace.</T>
                </span>
              </div>
            )}

            <div className={styles.capBox}>
              <div>
                {formatMessage(tx("{skills} skills · {mcp} MCP servers · {rules} rules · {files} files"), {
                  skills: preview.capabilities.skillCount,
                  mcp: preview.capabilities.mcpCount,
                  rules: preview.capabilities.ruleCount,
                  files: preview.files.length,
                })}
              </div>
              {(preview.capabilities.stdioCommands ?? []).map((cmd) => (
                <div key={cmd} className={styles.codeLine}>
                  MCP: {cmd}
                </div>
              ))}
              {(preview.capabilities.hookFiles ?? []).map((hf) => (
                <div key={hf} className={styles.codeLine}>
                  Hook: {hf}
                </div>
              ))}
              {(preview.scanWarnings ?? []).map((w) => (
                <div key={`${w.file}:${w.message}`} className={styles.codeLine}>
                  {w.file}: {w.message}
                </div>
              ))}
            </div>

            {needsCapConsent && (
              <Checkbox
                checked={approveCaps}
                onChange={setApproveCaps}
                label={tx("Approve bundled MCP server and lifecycle hook execution")}
              />
            )}
            {hasScanWarnings && (
              <Checkbox
                checked={confirmWarnings}
                onChange={setConfirmWarnings}
                label={tx("Confirm static security scan warnings")}
              />
            )}
            {overwriteRequired && (
              <Checkbox
                checked={overwrite}
                onChange={setOverwrite}
                label={tx("Replace the existing plugin directory")}
              />
            )}
          </>
        )}

        {error && (
          <div className={page.error} role="alert">
            <Icon name="error" size={14} />
            <span>{error}</span>
          </div>
        )}
      </div>
    </Dialog>
  );
}
