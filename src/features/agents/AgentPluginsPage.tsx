/**
 * Settings › Agents › Agent Plugins: JetBrains Master-Detail hub for composite
 * agent plugin bundles (Installed | Marketplace), with capability approval,
 * marketplace management, and direct links into Skills, MCP, and Rules & Memory.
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
import { executeAction } from "@/platform/actions";
import { revealInFileManager, revealInFileManagerLabel } from "@/platform/fileManager";
import { formatMessage, useTx } from "@/platform/i18n";
import { isTauri, onIdeEvent } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import {
  Button,
  Checkbox,
  Dialog,
  EmptyState,
  Icon,
  IconButton,
  Input,
  Menu,
  SearchField,
  Select,
  Spinner,
  Tabs,
  Toggle,
  T,
  type MenuItem,
} from "@/ui";
import { useAgentErrorText } from "./agentErrorText";
import {
  AgentMasterDetailShell,
  MasterGroup,
  MasterRow,
  masterStyles,
  openAgentSettingsFile,
  useSettingsMcpScope,
} from "./AgentMasterDetail";
import { AgentRemoteIcon } from "./AgentRemoteIcon";
import { MCP_PAGE, MEMORY_PAGE, SKILLS_PAGE, providerIcon } from "./model";
import {
  EMPTY_PLUGIN_CATALOG,
  PLUGIN_SOURCE_GROUPS,
  defaultPluginsBackend,
  pluginFormatLabel,
  pluginGroupPath,
  pluginGroupTitle,
  unregisteredSuggestedMarketplaces,
  usePluginsCatalog,
  type PluginsBackend,
} from "./pluginsModel";
import styles from "./AgentPluginsPage.module.css";

export { defaultPluginsBackend, type PluginsBackend };

type MainTab = "installed" | "marketplace";
type StatusFilter = "all" | "enabled" | "disabled" | "approval";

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

function componentSummary(state: AgentPluginState, tx: (text: string) => string): string {
  const cap = state.plugin.capabilities;
  const parts: string[] = [];
  if (cap.skillCount > 0) parts.push(formatMessage(tx("{count} skills"), { count: cap.skillCount }));
  if (cap.mcpCount > 0) parts.push(formatMessage(tx("{count} MCP"), { count: cap.mcpCount }));
  if (cap.ruleCount > 0) parts.push(formatMessage(tx("{count} rules"), { count: cap.ruleCount }));
  const hookCount = cap.hookFiles?.length ?? 0;
  if (hookCount > 0) parts.push(formatMessage(tx("{count} hooks"), { count: hookCount }));
  if (cap.subagentCount > 0) parts.push(formatMessage(tx("{count} agents"), { count: cap.subagentCount }));
  return parts.join(" · ");
}

function scopeOf(state: AgentPluginState): McpScope {
  return state.plugin.scope === "workspace" ? "workspace" : "user";
}

export function AgentPluginsPage({ backend = defaultPluginsBackend }: { backend?: PluginsBackend }) {
  const tx = useTx();
  const errorText = useAgentErrorText();
  const hasTrustedProject = useProject((s) => !!s.project?.root && !!s.project?.trusted);
  const settingsScope = useSettingsMcpScope();
  const defaultInstallScope: McpScope = hasTrustedProject && settingsScope === "workspace" ? "workspace" : "user";

  const [tab, setTab] = useState<MainTab>("installed");
  const [catalog, setCatalog] = useState<AgentPluginCatalog>(() =>
    backend === defaultPluginsBackend && usePluginsCatalog.getState().loaded
      ? usePluginsCatalog.getState().catalog
      : EMPTY_PLUGIN_CATALOG,
  );
  const [query, setQuery] = useState("");
  const [agentFilter, setAgentFilter] = useState<string>("all");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [error, setError] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const [consentTarget, setConsentTarget] = useState<AgentPluginState | null>(null);
  const [marketplacesOpen, setMarketplacesOpen] = useState(false);
  const [gearAnchor, setGearAnchor] = useState<HTMLElement | null>(null);
  const [installSourceInit, setInstallSourceInit] = useState<string | null>(null);
  const [installCandidateInit, setInstallCandidateInit] = useState<AgentMarketplaceCandidate | null>(null);

  // Marketplace tab state
  const [marketSource, setMarketSource] = useState<string>("");
  const [marketQuery, setMarketQuery] = useState("");
  const [marketReloadTick, setMarketReloadTick] = useState(0);
  const [marketFetch, setMarketFetch] = useState<{
    key: string;
    result: AgentMarketplaceBrowseResult | null;
    error: string | null;
  } | null>(null);
  const [selectedCandidateKey, setSelectedCandidateKey] = useState<string | null>(null);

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
      if (!e.key || e.key.startsWith("agents.plugins")) load();
    });
  }, [load, backend]);

  const runMutation = useCallback(
    async (key: string, fn: () => Promise<AgentPluginCatalog>) => {
      setBusyKey(key);
      setError(null);
      try {
        syncCatalog(await fn());
      } catch (e: unknown) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        setBusyKey(null);
      }
    },
    [syncCatalog],
  );

  const openPluginFile = useCallback((filePath: string) => {
    void openAgentSettingsFile(filePath).catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)));
  }, []);

  const availableAgents = useMemo(() => {
    const seen = new Map<AgentPluginSource, string>();
    for (const s of catalog.plugins) {
      if (!seen.has(s.plugin.source)) seen.set(s.plugin.source, pluginGroupTitle(s.plugin.source, tx));
    }
    return [...seen.entries()];
  }, [catalog.plugins, tx]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return catalog.plugins.filter((s) => {
      if (agentFilter !== "all" && s.plugin.source !== agentFilter) return false;
      if (statusFilter === "enabled" && !s.enabled) return false;
      if (statusFilter === "disabled" && (s.enabled || s.consentRequired)) return false;
      if (statusFilter === "approval" && !(s.consentRequired && !s.enabled)) return false;
      if (!q) return true;
      return (
        s.plugin.displayName.toLowerCase().includes(q) ||
        s.plugin.name.toLowerCase().includes(q) ||
        s.plugin.description.toLowerCase().includes(q) ||
        s.plugin.rootPath.toLowerCase().includes(q) ||
        (s.plugin.marketplace ?? "").toLowerCase().includes(q)
      );
    });
  }, [catalog.plugins, agentFilter, statusFilter, query]);

  const grouped = useMemo(() => {
    const order = Object.keys(PLUGIN_SOURCE_GROUPS) as AgentPluginSource[];
    const buckets: Array<{ source: AgentPluginSource; scope: McpScope; items: AgentPluginState[]; key: string }> = [];
    for (const source of order) {
      const bySource = filtered.filter((s) => s.plugin.source === source);
      if (bySource.length === 0) continue;
      for (const scope of ["workspace", "user"] as const) {
        const items = bySource.filter((s) => scopeOf(s) === scope);
        if (items.length > 0) buckets.push({ source, scope, items, key: `${source}:${scope}` });
      }
    }
    return buckets;
  }, [filtered]);

  const flatFiltered = useMemo(() => grouped.flatMap((g) => g.items), [grouped]);
  const selectedPlugin = useMemo(
    () => flatFiltered.find((s) => s.plugin.id === selectedId) ?? flatFiltered[0] ?? null,
    [flatFiltered, selectedId],
  );

  // Marketplace list combining registered + suggested presets
  const suggestedMarketplaces = useMemo(
    () => unregisteredSuggestedMarketplaces(catalog.marketplaces),
    [catalog.marketplaces],
  );
  const allMarketOptions = useMemo(() => {
    const list: Array<{ value: string; label: string; registered: boolean }> = catalog.marketplaces.map((m) => ({
      value: m.source,
      label: m.name,
      registered: true,
    }));
    for (const preset of suggestedMarketplaces) {
      list.push({ value: preset.source, label: `${preset.name} (${tx("Suggested")})`, registered: false });
    }
    return list;
  }, [catalog.marketplaces, suggestedMarketplaces, tx]);

  const activeMarketSource = marketSource || allMarketOptions[0]?.value || "";
  const marketKey = tab === "marketplace" && activeMarketSource ? `${activeMarketSource}#${marketReloadTick}` : null;
  const marketLoading = !!marketKey && !!backend.browseMarketplace && marketFetch?.key !== marketKey;
  const marketResult = marketKey && marketFetch?.key === marketKey ? marketFetch.result : null;
  const marketError = marketKey && marketFetch?.key === marketKey ? marketFetch.error : null;
  const pluginsError = marketError ?? error;

  useEffect(() => {
    if (!marketKey || !activeMarketSource || !backend.browseMarketplace) return;
    let cancelled = false;
    void backend
      .browseMarketplace(activeMarketSource)
      .then((res) => {
        if (!cancelled) setMarketFetch({ key: marketKey, result: res, error: null });
      })
      .catch((e: unknown) => {
        if (!cancelled) {
          setMarketFetch({ key: marketKey, result: null, error: e instanceof Error ? e.message : String(e) });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [marketKey, activeMarketSource, backend]);

  const filteredCandidates = useMemo(() => {
    const items = marketResult?.candidates ?? [];
    const q = marketQuery.trim().toLowerCase();
    if (!q) return items;
    return items.filter(
      (c) =>
        c.displayName.toLowerCase().includes(q) ||
        c.name.toLowerCase().includes(q) ||
        (c.description ?? "").toLowerCase().includes(q),
    );
  }, [marketResult, marketQuery]);

  const candidateKey = (c: AgentMarketplaceCandidate) => `${c.sourceSpec}:${c.subpath}:${c.name}`;
  const selectedCandidate = useMemo(
    () => filteredCandidates.find((c) => candidateKey(c) === selectedCandidateKey) ?? filteredCandidates[0] ?? null,
    [filteredCandidates, selectedCandidateKey],
  );

  const installedNames = useMemo(
    () => new Set(catalog.plugins.map((p) => p.plugin.name.toLowerCase())),
    [catalog.plugins],
  );

  const gearItems = useMemo<MenuItem[]>(() => {
    const items: MenuItem[] = [];
    if (backend.install) {
      items.push({
        label: tx("Install Plugin from Path or Repo…"),
        run: () => setInstallSourceInit(""),
      });
    }
    if (backend.addMarketplace && backend.removeMarketplace) {
      items.push({
        label: tx("Manage Marketplaces…"),
        run: () => setMarketplacesOpen(true),
      });
    }
    items.push({ label: tx("Rescan"), run: load });
    return items;
  }, [backend, tx, load]);

  const handleToggleEnabled = (state: AgentPluginState, nextEnabled: boolean) => {
    if (nextEnabled && (state.consentRequired || state.plugin.capabilities.requiresConsent)) {
      setConsentTarget(state);
      return;
    }
    void runMutation(state.plugin.id, () => backend.setEnabled(state.plugin.id, scopeOf(state), nextEnabled, false));
  };

  const headerControls = (
    <Tabs
      variant="compact"
      aria-label={tx("Agent plugin views")}
      activeId={tab}
      onSelect={(id) => setTab(id as MainTab)}
      items={[
        {
          id: "installed",
          label: tx("Installed"),
          text: tx("Installed"),
          trailing: <span className={masterStyles.tabBadge}>{catalog.plugins.length}</span>,
        },
        ...(backend.browseMarketplace || backend.install
          ? [{ id: "marketplace", label: tx("Marketplace"), text: tx("Marketplace") }]
          : []),
      ]}
    />
  );

  return (
    <>
      {tab === "installed" ? (
        <AgentMasterDetailShell
          id="agent-plugins-installed"
          headerControls={headerControls}
          error={error && errorText(error)}
          footerNote={tx("Plugin changes apply immediately.")}
          listToolbar={
            <>
              <div className={masterStyles.toolbarRow}>
                <SearchField
                  className={masterStyles.searchField}
                  value={query}
                  onChange={setQuery}
                  placeholder={tx("Search installed plugins...")}
                  aria-label={tx("Search agent plugins")}
                />
                {backend.install && (
                  <IconButton icon="plus" title={tx("Install Plugin…")} onClick={() => setInstallSourceInit("")} />
                )}
                <IconButton
                  icon="settings"
                  title={tx("Plugin options")}
                  aria-label={tx("Plugin options")}
                  aria-haspopup="menu"
                  onClick={(e) => setGearAnchor(e.currentTarget)}
                />
              </div>
              {(availableAgents.length > 1 || catalog.plugins.length > 0) && (
                <div className={masterStyles.filterRow}>
                  {availableAgents.length > 1 && (
                    <Select
                      className={styles.filterSelect}
                      aria-label={tx("Filter by agent")}
                      value={agentFilter}
                      options={[
                        { value: "all", label: tx("All agents") },
                        ...availableAgents.map(([value, label]) => ({ value, label })),
                      ]}
                      onChange={setAgentFilter}
                    />
                  )}
                  <Select
                    className={styles.filterSelect}
                    aria-label={tx("Filter by status")}
                    value={statusFilter}
                    options={[
                      { value: "all", label: tx("All statuses") },
                      { value: "enabled", label: tx("Enabled") },
                      { value: "disabled", label: tx("Disabled") },
                      { value: "approval", label: tx("Needs approval") },
                    ]}
                    onChange={(v) => setStatusFilter(v as StatusFilter)}
                  />
                </div>
              )}
            </>
          }
          listContent={
            grouped.length === 0 ? (
              <div className={masterStyles.emptyList}>
                <T>No agent plugins found.</T>
              </div>
            ) : (
              grouped.map(({ source, scope, items, key }) => {
                const isCollapsed = !!collapsed[key];
                const title = `${pluginGroupTitle(source, tx)} · ${tx(scope === "workspace" ? "Workspace" : "User")}`;
                const group = PLUGIN_SOURCE_GROUPS[source];
                return (
                  <MasterGroup
                    key={key}
                    title={title}
                    count={items.length}
                    collapsed={isCollapsed}
                    titleTooltip={pluginGroupPath(source, scope)}
                    onToggle={() => setCollapsed((prev) => ({ ...prev, [key]: !prev[key] }))}
                  >
                    {items.map((state) => {
                      const needsReview = state.consentRequired && !state.enabled;
                      const summary = componentSummary(state, tx);
                      return (
                        <MasterRow
                          key={state.plugin.id}
                          selected={selectedPlugin?.plugin.id === state.plugin.id}
                          disabled={!state.enabled && !needsReview}
                          icon={<Icon name={group.agent ? providerIcon(group.agent) : "plugin"} size={14} />}
                          title={state.plugin.displayName}
                          version={state.plugin.version ? `v${state.plugin.version}` : null}
                          subtitle={summary || state.plugin.description}
                          trailing={
                            <>
                              {needsReview && (
                                <span
                                  className={clsx(masterStyles.pill, masterStyles.pillWarn)}
                                  title={tx("Approval required")}
                                >
                                  <T>Review</T>
                                </span>
                              )}
                              <span
                                className={clsx(
                                  masterStyles.statusDot,
                                  state.enabled && masterStyles.statusDotOn,
                                  needsReview && masterStyles.statusDotWarn,
                                )}
                                aria-hidden="true"
                              />
                            </>
                          }
                          onSelect={() => setSelectedId(state.plugin.id)}
                        />
                      );
                    })}
                  </MasterGroup>
                );
              })
            )
          }
          detailContent={
            selectedPlugin ? (
              <PluginDetail
                state={selectedPlugin}
                hasTrustedProject={hasTrustedProject}
                busy={busyKey === selectedPlugin.plugin.id}
                onToggleEnabled={(next) => handleToggleEnabled(selectedPlugin, next)}
                onOpenFile={openPluginFile}
              />
            ) : (
              <EmptyState title={tx("No plugin selected")} icon="plugin" />
            )
          }
        />
      ) : (
        <AgentMasterDetailShell
          id="agent-plugins-marketplace"
          headerControls={headerControls}
          error={pluginsError && errorText(pluginsError)}
          footerNote={tx("Install target follows the selected Global / This project scope.")}
          listToolbar={
            <>
              <div className={masterStyles.toolbarRow}>
                <SearchField
                  className={masterStyles.searchField}
                  value={marketQuery}
                  onChange={setMarketQuery}
                  placeholder={tx("Filter marketplace plugins...")}
                  aria-label={tx("Filter marketplace plugins")}
                />
                {backend.install && (
                  <IconButton
                    icon="plus"
                    title={tx("Install Plugin from Path or Repo…")}
                    aria-label={tx("Install Plugin from Path or Repo…")}
                    onClick={() => setInstallSourceInit("")}
                  />
                )}
                <IconButton
                  icon="refresh"
                  title={tx("Refresh marketplace")}
                  disabled={!activeMarketSource || marketLoading}
                  onClick={() => setMarketReloadTick((n) => n + 1)}
                />
              </div>
              <div className={masterStyles.toolbarRow}>
                <Select
                  className={masterStyles.searchField}
                  aria-label={tx("Marketplace")}
                  value={activeMarketSource}
                  options={
                    allMarketOptions.length > 0
                      ? allMarketOptions.map((o) => ({ value: o.value, label: o.label }))
                      : [{ value: "", label: tx("No marketplaces configured") }]
                  }
                  onChange={setMarketSource}
                />
                {backend.addMarketplace && backend.removeMarketplace && (
                  <IconButton
                    icon="settings"
                    title={tx("Manage Marketplaces…")}
                    onClick={() => setMarketplacesOpen(true)}
                  />
                )}
              </div>
            </>
          }
          listContent={
            marketLoading ? (
              <div className={styles.loadingState}>
                <Spinner size={14} />
                <T>Loading marketplace…</T>
              </div>
            ) : filteredCandidates.length === 0 ? (
              <div className={masterStyles.emptyList}>
                <T>No plugins in this marketplace.</T>
              </div>
            ) : (
              <div role="list">
                {filteredCandidates.map((c) => {
                  const key = candidateKey(c);
                  const installed = installedNames.has(c.name.toLowerCase());
                  return (
                    <MasterRow
                      key={key}
                      selected={selectedCandidate ? candidateKey(selectedCandidate) === key : false}
                      icon={
                        <AgentRemoteIcon
                          iconUrl={c.iconUrl}
                          iconDarkUrl={c.iconDarkUrl}
                          className={styles.marketplaceRowIcon}
                        />
                      }
                      title={c.displayName}
                      version={c.version ? `v${c.version}` : null}
                      subtitle={c.description}
                      trailing={
                        installed ? (
                          <span className={clsx(masterStyles.pill, masterStyles.pillAccent)}>
                            <T>Installed</T>
                          </span>
                        ) : undefined
                      }
                      onSelect={() => setSelectedCandidateKey(key)}
                    />
                  );
                })}
              </div>
            )
          }
          detailContent={
            selectedCandidate ? (
              <MarketplaceCandidateDetail
                candidate={selectedCandidate}
                installed={installedNames.has(selectedCandidate.name.toLowerCase())}
                source={activeMarketSource}
                isRegistered={catalog.marketplaces.some((m) => m.source === activeMarketSource)}
                busy={busyKey === `add-mkt:${activeMarketSource}`}
                onAddMarketplace={
                  backend.addMarketplace
                    ? () =>
                        void runMutation(`add-mkt:${activeMarketSource}`, () =>
                          backend.addMarketplace!(defaultInstallScope, activeMarketSource),
                        )
                    : undefined
                }
                onInstall={
                  backend.install && backend.preview
                    ? () => {
                        setInstallCandidateInit(selectedCandidate);
                        setInstallSourceInit(activeMarketSource);
                      }
                    : undefined
                }
              />
            ) : (
              <EmptyState title={tx("Select a plugin to preview and install")} icon="plugin" />
            )
          }
        />
      )}

      {gearAnchor && (
        <Menu
          open
          anchor={gearAnchor}
          placement="bottom-end"
          aria-label={tx("Plugin options")}
          items={gearItems}
          onClose={() => setGearAnchor(null)}
        />
      )}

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
          defaultScope={defaultInstallScope}
          hasTrustedProject={hasTrustedProject}
          backend={backend}
          onUpdated={syncCatalog}
          onBrowse={(source) => {
            setMarketplacesOpen(false);
            setMarketSource(source);
            setTab("marketplace");
          }}
          onClose={() => setMarketplacesOpen(false)}
        />
      )}

      {installSourceInit !== null && backend.install && backend.preview && (
        <InstallPluginDialog
          initialSource={installSourceInit}
          initialCandidate={installCandidateInit}
          defaultScope={defaultInstallScope}
          marketplaces={catalog.marketplaces}
          hasTrustedProject={hasTrustedProject}
          backend={backend}
          onInstalled={(next) => {
            syncCatalog(next);
            setInstallSourceInit(null);
            setInstallCandidateInit(null);
          }}
          onClose={() => {
            setInstallSourceInit(null);
            setInstallCandidateInit(null);
          }}
        />
      )}
    </>
  );
}

function PluginDetail({
  state,
  hasTrustedProject,
  busy,
  onToggleEnabled,
  onOpenFile,
}: {
  state: AgentPluginState;
  hasTrustedProject: boolean;
  busy: boolean;
  onToggleEnabled: (enabled: boolean) => void;
  onOpenFile: (path: string) => void;
}) {
  const tx = useTx();
  const { plugin } = state;
  const scope = scopeOf(state);
  const group = PLUGIN_SOURCE_GROUPS[plugin.source];
  const needsReview = state.consentRequired && !state.enabled;
  const untrusted = state.origin === "trust" && !hasTrustedProject;
  const cap = plugin.capabilities;
  const hasIncludes =
    cap.skillCount > 0 ||
    cap.mcpCount > 0 ||
    cap.ruleCount > 0 ||
    (cap.hookFiles?.length ?? 0) > 0 ||
    cap.subagentCount > 0;

  return (
    <>
      <div className={masterStyles.detailHeader}>
        <div className={masterStyles.detailHeading}>
          <div className={masterStyles.detailTitleLine}>
            <h3 className={masterStyles.detailTitle}>{plugin.displayName}</h3>
            {plugin.version && <span className={masterStyles.rowVersion}>v{plugin.version}</span>}
          </div>
          <div className={masterStyles.detailMeta}>
            {group.agent && <Icon name={providerIcon(group.agent)} size={13} />}
            <span>{pluginGroupTitle(plugin.source, tx)}</span>
            <span>·</span>
            <span>{scope === "workspace" ? tx("Workspace") : tx("User")}</span>
            {plugin.approxTokens > 0 && (
              <>
                <span>·</span>
                <span>~{plugin.approxTokens}t</span>
              </>
            )}
          </div>
        </div>
        <div className={masterStyles.detailActions}>
          {needsReview ? (
            <Button size="small" variant="primary" disabled={busy || untrusted} onClick={() => onToggleEnabled(true)}>
              <T>Review &amp; Enable…</T>
            </Button>
          ) : (
            <Toggle
              aria-label={formatMessage(tx("Enable {name}"), { name: plugin.displayName })}
              checked={state.enabled}
              disabled={busy || untrusted}
              onChange={onToggleEnabled}
            />
          )}
        </div>
      </div>

      {needsReview && (
        <div className={clsx(masterStyles.callout, masterStyles.calloutWarn)}>
          <Icon name="warning" size={14} />
          <span>
            <T>
              Approval required: this plugin declares local MCP commands or lifecycle hooks. Review its capabilities
              before enabling.
            </T>
          </span>
        </div>
      )}

      {state.origin === "trust" && (
        <div className={clsx(masterStyles.callout, masterStyles.calloutWarn)}>
          <Icon name="warning" size={14} />
          <span>
            <T>Untrusted workspace: trust this project before enabling workspace plugins.</T>
          </span>
        </div>
      )}

      {(plugin.warnings?.length ?? 0) > 0 && (
        <div className={clsx(masterStyles.callout, masterStyles.calloutWarn)}>
          <Icon name="warning" size={14} />
          <span>{plugin.warnings?.join("; ")}</span>
        </div>
      )}

      {plugin.description && <p className={masterStyles.detailDescription}>{plugin.description}</p>}

      {hasIncludes && (
        <div className={masterStyles.detailSection}>
          <h4 className={masterStyles.detailSectionTitle}>
            <T>Includes</T>
          </h4>
          <div className={styles.includesList}>
            {cap.skillCount > 0 && (
              <div className={styles.includeRow}>
                <span className={styles.includeLeft}>
                  {formatMessage(tx("{count} skills"), { count: cap.skillCount })}
                </span>
                <button
                  type="button"
                  className={masterStyles.linkButton}
                  onClick={() => void executeAction("file.settings", SKILLS_PAGE)}
                >
                  <T>View in Skills →</T>
                </button>
              </div>
            )}
            {cap.mcpCount > 0 && (
              <div className={styles.includeRow}>
                <span className={styles.includeLeft}>
                  {formatMessage(tx("{count} MCP servers"), { count: cap.mcpCount })}
                </span>
                <button
                  type="button"
                  className={masterStyles.linkButton}
                  onClick={() => void executeAction("file.settings", MCP_PAGE)}
                >
                  <T>View in MCP →</T>
                </button>
              </div>
            )}
            {cap.ruleCount > 0 && (
              <div className={styles.includeRow}>
                <span className={styles.includeLeft}>
                  {formatMessage(tx("{count} rules"), { count: cap.ruleCount })}
                </span>
                <button
                  type="button"
                  className={masterStyles.linkButton}
                  onClick={() => void executeAction("file.settings", MEMORY_PAGE)}
                >
                  <T>View in Rules &amp; Memory →</T>
                </button>
              </div>
            )}
            {(cap.hookFiles?.length ?? 0) > 0 && (
              <div className={styles.includeRow}>
                <span className={styles.includeLeft}>
                  {formatMessage(tx("{count} hooks"), { count: cap.hookFiles!.length })}
                </span>
                <span className={masterStyles.metaMono}>{cap.hookFiles!.join(", ")}</span>
              </div>
            )}
            {cap.subagentCount > 0 && (
              <div className={styles.includeRow}>
                <span className={styles.includeLeft}>
                  {formatMessage(tx("{count} subagents"), { count: cap.subagentCount })}
                </span>
              </div>
            )}
          </div>
        </div>
      )}

      <div className={masterStyles.detailSection}>
        <h4 className={masterStyles.detailSectionTitle}>
          <T>Details</T>
        </h4>
        <div className={masterStyles.metaGrid}>
          {plugin.marketplace && (
            <>
              <span className={masterStyles.metaLabel}>
                <T>Marketplace</T>
              </span>
              <span className={masterStyles.metaValue}>{plugin.marketplace}</span>
            </>
          )}
          {plugin.formats.length > 0 && (
            <>
              <span className={masterStyles.metaLabel}>
                <T>Format</T>
              </span>
              <span className={masterStyles.metaValue}>{plugin.formats.map(pluginFormatLabel).join(" · ")}</span>
            </>
          )}
          {plugin.author && (
            <>
              <span className={masterStyles.metaLabel}>
                <T>Author</T>
              </span>
              <span className={masterStyles.metaValue}>{plugin.author}</span>
            </>
          )}
          <span className={masterStyles.metaLabel}>
            <T>Location</T>
          </span>
          <span className={clsx(masterStyles.metaValue, masterStyles.metaMono)}>{plugin.rootPath}</span>
          {(plugin.alsoIn?.length ?? 0) > 0 && (
            <>
              <span className={masterStyles.metaLabel}>
                <T>Also linked in</T>
              </span>
              <span className={masterStyles.metaValue}>
                {plugin.alsoIn?.map((s) => `${pluginGroupTitle(s, tx)} (${PLUGIN_SOURCE_GROUPS[s].paths})`).join(" · ")}
              </span>
            </>
          )}
        </div>
        {group.agent && (
          <span className={styles.nativeHint}>
            <Icon name={providerIcon(group.agent)} size={12} />
            <span>{formatMessage(tx("Loaded directly by {agent}."), { agent: tx(group.label) })}</span>
          </span>
        )}
      </div>

      <div className={masterStyles.actionBar}>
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
    </>
  );
}

function MarketplaceCandidateDetail({
  candidate,
  installed,
  source,
  isRegistered,
  busy,
  onAddMarketplace,
  onInstall,
}: {
  candidate: AgentMarketplaceCandidate;
  installed: boolean;
  source: string;
  isRegistered: boolean;
  busy: boolean;
  onAddMarketplace?: () => void;
  onInstall?: () => void;
}) {
  return (
    <>
      <div className={masterStyles.detailHeader}>
        <div className={styles.candidateDetailTitle}>
          <AgentRemoteIcon
            iconUrl={candidate.iconUrl}
            iconDarkUrl={candidate.iconDarkUrl}
            className={styles.candidateIcon}
          />
          <div className={masterStyles.detailHeading}>
            <div className={masterStyles.detailTitleLine}>
              <h3 className={masterStyles.detailTitle}>{candidate.displayName}</h3>
              {candidate.version && <span className={masterStyles.rowVersion}>v{candidate.version}</span>}
              {installed && (
                <span className={clsx(masterStyles.pill, masterStyles.pillAccent)}>
                  <T>Installed</T>
                </span>
              )}
            </div>
            <div className={masterStyles.detailMeta}>
              <span>{candidate.marketplace ?? source}</span>
            </div>
          </div>
        </div>
        <div className={masterStyles.detailActions}>
          {!isRegistered && onAddMarketplace && (
            <Button size="small" disabled={busy} onClick={onAddMarketplace}>
              <T>Add Marketplace</T>
            </Button>
          )}
          {onInstall && (
            <Button size="small" variant="primary" onClick={onInstall}>
              <T>Preview &amp; Install…</T>
            </Button>
          )}
        </div>
      </div>

      {candidate.description && <p className={masterStyles.detailDescription}>{candidate.description}</p>}

      <div className={masterStyles.detailSection}>
        <h4 className={masterStyles.detailSectionTitle}>
          <T>Source</T>
        </h4>
        <div className={masterStyles.metaGrid}>
          <span className={masterStyles.metaLabel}>
            <T>Repository</T>
          </span>
          <span className={clsx(masterStyles.metaValue, masterStyles.metaMono)}>{candidate.sourceSpec}</span>
          {candidate.subpath && (
            <>
              <span className={masterStyles.metaLabel}>
                <T>Path</T>
              </span>
              <span className={clsx(masterStyles.metaValue, masterStyles.metaMono)}>{candidate.subpath}</span>
            </>
          )}
        </div>
      </div>
    </>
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
  const errorText = useAgentErrorText();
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
      width={520}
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
            This agent plugin declares local MCP processes, language servers, background monitors, extensions or
            lifecycle hooks that execute commands when active. Review its capabilities before enabling:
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
          {(cap.lspCommands ?? []).map((cmd) => (
            <div key={`lsp:${cmd}`}>
              <div>
                <strong>
                  <T>Language Server Process</T>
                </strong>
              </div>
              <div className={styles.codeLine}>{cmd}</div>
            </div>
          ))}
          {(cap.monitorCommands ?? []).map((cmd) => (
            <div key={`monitor:${cmd}`}>
              <div>
                <strong>
                  <T>Background Monitor</T>
                </strong>
              </div>
              <div className={styles.codeLine}>{cmd}</div>
            </div>
          ))}
          {(cap.extensions ?? []).map((path) => (
            <div key={`extension:${path}`}>
              <div>
                <strong>
                  <T>Copilot Extension</T>
                </strong>
              </div>
              <div className={styles.codeLine}>{path}</div>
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
          <div className={styles.errorBox} role="alert">
            <Icon name="error" size={14} />
            <span>{errorText(error)}</span>
          </div>
        )}
      </div>
    </Dialog>
  );
}

function MarketplacesDialog({
  catalog,
  defaultScope,
  hasTrustedProject,
  backend,
  onUpdated,
  onBrowse,
  onClose,
}: {
  catalog: AgentPluginCatalog;
  defaultScope: McpScope;
  hasTrustedProject: boolean;
  backend: PluginsBackend;
  onUpdated: (next: AgentPluginCatalog) => void;
  onBrowse: (source: string) => void;
  onClose: () => void;
}) {
  const tx = useTx();
  const errorText = useAgentErrorText();
  const [scope, setScope] = useState<McpScope>(defaultScope);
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
      width={520}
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
            className={styles.fieldGrow}
            aria-label={tx("Marketplace source")}
            value={source}
            placeholder="github/awesome-copilot"
            onChange={(e) => setSource(e.target.value)}
          />
          <Button variant="primary" disabled={busy || !source.trim()} onClick={() => void addSource(source)}>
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
          <div className={styles.errorBox} role="alert">
            <Icon name="error" size={14} />
            <span>{errorText(error)}</span>
          </div>
        )}
      </div>
    </Dialog>
  );
}

function InstallPluginDialog({
  initialSource,
  initialCandidate,
  defaultScope,
  marketplaces,
  hasTrustedProject,
  backend,
  onInstalled,
  onClose,
}: {
  initialSource: string;
  initialCandidate: AgentMarketplaceCandidate | null;
  defaultScope: McpScope;
  marketplaces: AgentPluginCatalog["marketplaces"];
  hasTrustedProject: boolean;
  backend: PluginsBackend;
  onInstalled: (next: AgentPluginCatalog) => void;
  onClose: () => void;
}) {
  const tx = useTx();
  const errorText = useAgentErrorText();
  const [source, setSource] = useState(initialSource);
  const [browsing, setBrowsing] = useState(() =>
    Boolean(initialCandidate || (initialSource.trim() && backend.browseMarketplace)),
  );
  const [browseResult, setBrowseResult] = useState<AgentMarketplaceBrowseResult | null>(null);
  const [preview, setPreview] = useState<AgentPluginPreview | null>(null);
  const [previewFallbackIcon, setPreviewFallbackIcon] = useState<{
    iconUrl?: string | null;
    iconDarkUrl?: string | null;
  } | null>(() =>
    initialCandidate ? { iconUrl: initialCandidate.iconUrl, iconDarkUrl: initialCandidate.iconDarkUrl } : null,
  );
  const [scope, setScope] = useState<McpScope>(defaultScope);
  const [harness, setHarness] = useState("claude");
  const [approveCaps, setApproveCaps] = useState(false);
  const [confirmWarnings, setConfirmWarnings] = useState(false);
  const [overwrite, setOverwrite] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const applyPreview = useCallback((p: AgentPluginPreview) => {
    setPreview(p);
    setHarness(PLUGIN_HARNESSES.find((h) => supportsPluginHarness(p, h.id))?.id ?? "claude");
    setApproveCaps(!p.capabilities.requiresConsent);
    setConfirmWarnings((p.scanWarnings?.length ?? 0) === 0);
    setOverwrite(false);
  }, []);

  const runBrowse = useCallback(
    async (targetSource: string) => {
      const clean = targetSource.trim();
      if (!clean || !backend.browseMarketplace) return;
      setBrowsing(true);
      setError(null);
      setPreview(null);
      try {
        setBrowseResult(await backend.browseMarketplace(clean));
      } catch (e: unknown) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        setBrowsing(false);
      }
    },
    [backend],
  );

  useEffect(() => {
    let cancelled = false;
    if (initialCandidate && backend.preview) {
      void backend
        .preview(initialCandidate.sourceSpec, initialCandidate.subpath || null, initialCandidate.marketplace ?? null)
        .then((p) => {
          if (!cancelled) applyPreview(p);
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
    }
    const clean = initialSource.trim();
    const browseMarketplace = backend.browseMarketplace;
    if (!clean || !browseMarketplace) return;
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
  }, [initialCandidate, initialSource, backend, applyPreview]);

  const openPreview = async (candidate: AgentMarketplaceCandidate) => {
    if (!backend.preview) return;
    setBrowsing(true);
    setError(null);
    try {
      applyPreview(
        await backend.preview(candidate.sourceSpec, candidate.subpath || null, candidate.marketplace ?? null),
      );
      setPreviewFallbackIcon({ iconUrl: candidate.iconUrl, iconDarkUrl: candidate.iconDarkUrl });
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
        setBrowseResult(await backend.browseMarketplace(clean));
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
        applyPreview(await backend.preview(clean, null, null));
        setPreviewFallbackIcon(null);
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
      width={520}
      title={tx("Install Agent Plugin")}
      onClose={onClose}
      footer={
        <>
          {preview && !initialCandidate && (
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
        {browsing && !preview ? (
          <div className={styles.loadingState}>
            <Spinner size={14} />
            <T>Loading plugin details…</T>
          </div>
        ) : !preview ? (
          <>
            <div className={styles.fieldRow}>
              <Input
                className={styles.fieldGrow}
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
                <T>Target agent</T>
              </span>
              <Select
                aria-label={tx("Target agent")}
                value={harness}
                options={PLUGIN_HARNESSES.map((h) => {
                  const t = pluginTarget(preview, h.id);
                  return {
                    value: h.id,
                    label: t?.supported
                      ? tx(h.label)
                      : `${tx(h.label)} — ${t?.reason ? errorText(t.reason) : tx("unsupported manifest")}`,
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
              <div className={styles.errorBox} role="alert">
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
              {(preview.capabilities.lspCommands ?? []).map((cmd) => (
                <div key={`lsp:${cmd}`} className={styles.codeLine}>
                  LSP: {cmd}
                </div>
              ))}
              {(preview.capabilities.monitorCommands ?? []).map((cmd) => (
                <div key={`monitor:${cmd}`} className={styles.codeLine}>
                  Monitor: {cmd}
                </div>
              ))}
              {(preview.capabilities.extensions ?? []).map((path) => (
                <div key={`extension:${path}`} className={styles.codeLine}>
                  Extension: {path}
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
                label={tx(
                  "Approve bundled MCP server, language server, monitor, extension and lifecycle hook execution",
                )}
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
          <div className={styles.errorBox} role="alert">
            <Icon name="error" size={14} />
            <span>{errorText(error)}</span>
          </div>
        )}
      </div>
    </Dialog>
  );
}
