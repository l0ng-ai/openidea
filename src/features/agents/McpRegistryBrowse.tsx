/**
 * In-app MCP Registry browser (open MCP Registry v0.1 / v0 API) with one-click install &
 * uninstall, custom registry support, runtime availability hints, and secret input prompts.
 */
import clsx from "clsx";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type {
  McpRegistryInputField,
  McpRegistryInstallOption,
  McpRegistryServer,
  McpScope,
  McpServer,
  McpServerInput,
} from "@/bindings";
import { formatMessage, useTx } from "@/platform/i18n";
import { nextRequestId } from "@/platform/ipc";
import { openExternalUrl } from "@/platform/openUrl";
import { useProject } from "@/platform/project";
import { Button, Dialog, Icon, IconButton, Input, SearchField, Select, Spinner, T } from "@/ui";
import { AgentRemoteIcon } from "./AgentRemoteIcon";
import {
  MCP_REGISTRY_PRESETS,
  canOneClickInstall,
  findInstalledRegistryServer,
  formatOptionPreview,
  formatStarCount,
  initialRegistryInputValues,
  normalizeRegistryBaseUrl,
  pickDefaultInstallOption,
  resolveRegistryInstallInput,
  type McpBackend,
} from "./mcpModel";
import { useAgentErrorText } from "./agentErrorText";
import { agentIcon } from "./store";
import page from "./SettingsPage.module.css";
import styles from "./McpServers.module.css";

const CUSTOM_REGISTRY_ID = "__custom__";
const SEARCH_DEBOUNCE_MS = 250;
const INFINITE_SCROLL_ROOT_MARGIN = "320px 0px";

function findScrollParent(el: HTMLElement): HTMLElement | null {
  let cur = el.parentElement;
  while (cur) {
    const { overflowY } = window.getComputedStyle(cur);
    if (overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay") {
      return cur;
    }
    cur = cur.parentElement;
  }
  return null;
}

interface Props {
  backend: McpBackend;
  query: string;
  onQueryChange?: (q: string) => void;
  servers: readonly McpServer[];
  hasProject: boolean;
  /** When controlled by SettingsDialog's header ScopeSwitch, hides the duplicate scope dropdown. */
  scope?: McpScope;
  defaultScope?: McpScope;
  agentOptions: ReadonlyArray<{ id: string; name: string }>;
  onInstalled: (next: McpServer[], serverName: string, scope: McpScope) => void;
  onUninstalled: (next: McpServer[], serverName: string) => void;
}

export function McpRegistryBrowse({
  backend,
  query,
  onQueryChange,
  servers,
  hasProject,
  scope: controlledScope,
  defaultScope = "user",
  agentOptions,
  onInstalled,
  onUninstalled,
}: Props) {
  const tx = useTx();
  const errorText = useAgentErrorText();
  const configuredUrl = useProject((s) => s.settings?.agents?.mcpRegistryUrl ?? "");
  const initialRegistryUrl = normalizeRegistryBaseUrl(configuredUrl);
  const initialPreset = MCP_REGISTRY_PRESETS.find((p) => p.url === initialRegistryUrl);

  const [selectedSource, setSelectedSource] = useState<string>(initialPreset ? initialPreset.url : CUSTOM_REGISTRY_ID);
  const [customUrlDraft, setCustomUrlDraft] = useState<string>(initialPreset ? "" : initialRegistryUrl);
  const [activeRegistryUrl, setActiveRegistryUrl] = useState<string>(initialRegistryUrl);
  const [installScope, setInstallScope] = useState<McpScope>(defaultScope);
  const effectiveScope: McpScope = controlledScope ?? (hasProject ? installScope : "user");
  const [items, setItems] = useState<McpRegistryServer[]>([]);
  const [resolvedUrl, setResolvedUrl] = useState<string>(initialRegistryUrl);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [total, setTotal] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [configuring, setConfiguring] = useState<{
    entry: McpRegistryServer;
    optionId?: string;
  } | null>(null);
  const [savingRegistry, setSavingRegistry] = useState(false);

  const activeReqRef = useRef<number | null>(null);
  const generationRef = useRef(0);
  const loadMoreInFlightRef = useRef(false);
  const sentinelRef = useRef<HTMLDivElement | null>(null);

  const cancelInFlight = useCallback(() => {
    if (activeReqRef.current !== null) {
      const prev = activeReqRef.current;
      activeReqRef.current = null;
      void backend.cancelRequest?.(prev);
    }
  }, [backend]);

  const fetchPage = useCallback(
    async (registryUrl: string, searchText: string, cursor: string | null, append: boolean): Promise<string | null> => {
      if (!backend.searchRegistry) return null;
      cancelInFlight();
      const requestId = nextRequestId();
      activeReqRef.current = requestId;
      const gen = ++generationRef.current;

      if (append) {
        setLoadingMore(true);
        setLoadMoreError(null);
      } else {
        setLoading(true);
        setError(null);
        setLoadMoreError(null);
      }

      try {
        const res = await backend.searchRegistry({
          registryUrl,
          query: searchText.trim() || null,
          cursor,
          limit: 30,
          requestId,
        });
        if (generationRef.current !== gen) return null;
        setResolvedUrl(res.registryUrl);
        const returnedCursor = res.nextCursor ?? null;
        // Stop auto-paging if a registry repeats the same cursor.
        setNextCursor(append && returnedCursor === cursor ? null : returnedCursor);
        setTotal(res.total ?? null);
        setItems((prev) => {
          if (!append) return res.servers;
          const seen = new Set(prev.map((s) => s.name));
          return [...prev, ...res.servers.filter((s) => !seen.has(s.name))];
        });
        return res.registryUrl;
      } catch (e: unknown) {
        if (generationRef.current !== gen) return null;
        const message = e instanceof Error ? e.message : String(e);
        if (append) {
          setLoadMoreError(message);
        } else {
          setError(message);
        }
        return null;
      } finally {
        if (generationRef.current === gen) {
          activeReqRef.current = null;
          setLoading(false);
          setLoadingMore(false);
        }
      }
    },
    [backend, cancelInFlight],
  );

  // Debounce search text changes; fetch immediately on initial mount or registry switch.
  const prevRegistryRef = useRef<string | null>(null);
  const skipNextFetchRef = useRef(false);
  useEffect(() => {
    if (skipNextFetchRef.current) {
      skipNextFetchRef.current = false;
      prevRegistryRef.current = activeRegistryUrl;
      return;
    }
    const registryChanged = prevRegistryRef.current !== activeRegistryUrl;
    prevRegistryRef.current = activeRegistryUrl;
    const delay = registryChanged || !query.trim() ? 0 : SEARCH_DEBOUNCE_MS;
    const timer = window.setTimeout(() => {
      void fetchPage(activeRegistryUrl, query, null, false);
    }, delay);
    return () => {
      window.clearTimeout(timer);
    };
  }, [activeRegistryUrl, query, fetchPage]);

  useEffect(() => cancelInFlight, [cancelInFlight]);

  // Pageless infinite scroll: prefetch the next page when the bottom sentinel nears view.
  useEffect(() => {
    if (!nextCursor || loading || loadingMore || loadMoreError) return;
    if (typeof IntersectionObserver === "undefined") return;
    const el = sentinelRef.current;
    if (!el) return;
    const root = findScrollParent(el);
    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        if (loadMoreInFlightRef.current) return;
        loadMoreInFlightRef.current = true;
        void fetchPage(activeRegistryUrl, query, nextCursor, true).finally(() => {
          loadMoreInFlightRef.current = false;
        });
      },
      { root, rootMargin: INFINITE_SCROLL_ROOT_MARGIN },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [activeRegistryUrl, query, nextCursor, loading, loadingMore, loadMoreError, fetchPage]);

  const selectRegistrySource = (val: string) => {
    setSelectedSource(val);
    if (val !== CUSTOM_REGISTRY_ID) {
      setActiveRegistryUrl(val);
      void backend.saveRegistryUrl?.(val === MCP_REGISTRY_PRESETS[0].url ? "" : val);
    }
  };

  const applyCustomRegistry = async () => {
    const clean = customUrlDraft.trim();
    if (!clean) return;
    setSavingRegistry(true);
    setError(null);
    try {
      const verifiedUrl = await fetchPage(clean, query, null, false);
      if (verifiedUrl) {
        skipNextFetchRef.current = true;
        setActiveRegistryUrl(verifiedUrl);
        setCustomUrlDraft(verifiedUrl);
        await backend.saveRegistryUrl?.(verifiedUrl);
      }
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSavingRegistry(false);
    }
  };

  const runDirectInstall = async (entry: McpRegistryServer, option: McpRegistryInstallOption) => {
    setBusyKey(entry.name);
    setError(null);
    try {
      const input = resolveRegistryInstallInput(entry, option, initialRegistryInputValues(option), {
        scope: effectiveScope,
        registryUrl: resolvedUrl,
      });
      const next = await backend.save(input);
      onInstalled(next, input.name, input.scope);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyKey(null);
    }
  };

  const runUninstall = async (entry: McpRegistryServer, installed: McpServer) => {
    setBusyKey(entry.name);
    setError(null);
    try {
      const next = await backend.remove(installed.id);
      onUninstalled(next, installed.name);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyKey(null);
    }
  };

  const registrySelectOptions = useMemo(
    () => [
      ...MCP_REGISTRY_PRESETS.map((p) => ({ value: p.url, label: tx(p.label) })),
      { value: CUSTOM_REGISTRY_ID, label: tx("Custom Registry…") },
    ],
    [tx],
  );

  const scopeOptions = useMemo(
    () => [
      { value: "user", label: tx("Install to Global (settings.toml)") },
      ...(hasProject ? [{ value: "workspace", label: tx("Install to Project (.openidea/settings.toml)") }] : []),
    ],
    [hasProject, tx],
  );

  if (!backend.searchRegistry) {
    return (
      <div className={page.emptyBox}>
        <T>MCP Registry browsing is unavailable in this environment.</T>
      </div>
    );
  }

  return (
    <div className={styles.registryTabPage}>
      <div className={styles.registryToolbar}>
        {onQueryChange && (
          <SearchField
            className={styles.registrySearch}
            value={query}
            onChange={onQueryChange}
            placeholder={tx("Search MCP registry...")}
            aria-label={tx("Search MCP registry")}
          />
        )}
        <Select
          aria-label={tx("MCP registry source")}
          value={selectedSource}
          options={registrySelectOptions}
          onChange={selectRegistrySource}
        />
        {!controlledScope && (
          <Select
            aria-label={tx("Install target scope")}
            value={effectiveScope}
            options={scopeOptions}
            onChange={(v) => setInstallScope(v as McpScope)}
          />
        )}
        {total !== null && !loading && (
          <span className={styles.registryCount}>{formatMessage(tx("{count} servers"), { count: total })}</span>
        )}
        <IconButton
          icon="refresh"
          size="small"
          disabled={loading}
          title={tx("Refresh registry")}
          aria-label={tx("Refresh registry")}
          onClick={() => void fetchPage(activeRegistryUrl, query, null, false)}
        />
      </div>

      <div className={styles.registryScroll}>
        <div className={page.sections}>
          {selectedSource === CUSTOM_REGISTRY_ID && (
            <div className={styles.customRegistryBar}>
              <Input
                className={page.search}
                aria-label={tx("Custom MCP registry URL")}
                placeholder="https://registry.example.com"
                value={customUrlDraft}
                onChange={(e) => setCustomUrlDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void applyCustomRegistry();
                  }
                }}
              />
              <Button
                size="small"
                variant="primary"
                disabled={savingRegistry || !customUrlDraft.trim()}
                onClick={() => void applyCustomRegistry()}
              >
                <T>Use Registry</T>
              </Button>
            </div>
          )}

          {error && (
            <div className={page.error} role="alert">
              <Icon name="error" size={14} />
              <span>{errorText(error)}</span>
            </div>
          )}

          {loading && items.length === 0 ? (
            <div className={styles.loadingRow}>
              <Spinner size={14} />
              <span>
                <T>Loading MCP registry…</T>
              </span>
            </div>
          ) : items.length === 0 && !error ? (
            <div className={page.emptyBox}>
              {query.trim() ? (
                formatMessage(tx("No MCP servers matching “{query}”."), { query: query.trim() })
              ) : (
                <T>No MCP servers found in this registry.</T>
              )}
            </div>
          ) : (
            <div className={page.sectionBody} role="list" aria-label={tx("MCP Registry servers")}>
              {items.map((entry) => {
                const installed = findInstalledRegistryServer(servers, entry, effectiveScope);
                const primaryOption = pickDefaultInstallOption(entry);
                const oneClick = canOneClickInstall(entry);
                const isBusy = busyKey === entry.name;
                const isExpanded = !!expanded[entry.name];
                const previewText = primaryOption ? formatOptionPreview(primaryOption) : null;

                return (
                  <div key={entry.name} role="listitem" className={page.card}>
                    <div className={clsx(page.cardHeader, styles.registryRowHeader)}>
                      <button
                        type="button"
                        className={clsx(page.cardExpandBtn, styles.registryExpandBtn)}
                        aria-expanded={isExpanded}
                        onClick={() => setExpanded((prev) => ({ ...prev, [entry.name]: !prev[entry.name] }))}
                      >
                        <Icon name={isExpanded ? "chevron-down" : "chevron-right"} size={13} className={page.chevron} />
                        <AgentRemoteIcon iconUrl={entry.iconUrl} iconDarkUrl={entry.iconDarkUrl} />
                        <div className={page.cardMain}>
                          <div className={page.cardTitleRow}>
                            <span className={styles.serverName}>{entry.displayName}</span>
                            {primaryOption && <span className={page.tag}>{primaryOption.transport.toUpperCase()}</span>}
                            {entry.version && <span className={page.tag}>v{entry.version}</span>}
                            {entry.stars != null && entry.stars > 0 && (
                              <span
                                className={page.tag}
                                title={formatMessage(tx("{count} GitHub stars"), { count: entry.stars })}
                              >
                                <Icon name="star" size={11} />
                                {formatStarCount(entry.stars)}
                              </span>
                            )}
                            {installed && (
                              <span className={clsx(page.tag, styles.tagSuccess)}>
                                {installed.scope === "workspace" ? tx("Installed (Project)") : tx("Installed")}
                              </span>
                            )}
                            {primaryOption && !primaryOption.runtimeAvailable && primaryOption.command && (
                              <span className={clsx(page.tag, page.tagWarning)}>
                                {formatMessage(tx("Needs {cmd}"), { cmd: primaryOption.command })}
                              </span>
                            )}
                          </div>
                          {entry.description && (
                            <span className={styles.registryDesc} title={entry.description}>
                              {entry.description}
                            </span>
                          )}
                          {previewText && (
                            <span className={styles.subtitle} title={previewText}>
                              {previewText}
                            </span>
                          )}
                        </div>
                      </button>

                      <div className={page.rowActions}>
                        {installed ? (
                          <Button
                            size="small"
                            className={styles.registryActionBtn}
                            disabled={isBusy}
                            onClick={() => void runUninstall(entry, installed)}
                          >
                            <T>Uninstall</T>
                          </Button>
                        ) : primaryOption ? (
                          oneClick ? (
                            <Button
                              size="small"
                              variant="primary"
                              className={styles.registryActionBtn}
                              disabled={isBusy}
                              onClick={() => void runDirectInstall(entry, primaryOption)}
                            >
                              <T>Install</T>
                            </Button>
                          ) : (
                            <Button
                              size="small"
                              variant="primary"
                              className={styles.registryActionBtn}
                              disabled={isBusy}
                              onClick={() => setConfiguring({ entry, optionId: primaryOption.id })}
                            >
                              <T>Install…</T>
                            </Button>
                          )
                        ) : (
                          <span className={page.tag}>
                            <T>Manual setup</T>
                          </span>
                        )}
                      </div>
                    </div>

                    {isExpanded && (
                      <div className={page.cardDrawer}>
                        <div className={page.metaGrid}>
                          <span className={page.metaLabel}>
                            <T>Registry ID</T>
                          </span>
                          <span className={page.metaValue}>{entry.name}</span>
                          {entry.publisher && (
                            <>
                              <span className={page.metaLabel}>
                                <T>Publisher</T>
                              </span>
                              <span className={page.metaValue}>{entry.publisher}</span>
                            </>
                          )}
                          {entry.license && (
                            <>
                              <span className={page.metaLabel}>
                                <T>License</T>
                              </span>
                              <span className={page.metaValue}>{entry.license}</span>
                            </>
                          )}
                        </div>

                        {entry.installOptions.length > 0 && (
                          <div className={styles.registryOptions}>
                            {entry.installOptions.map((opt) => (
                              <div key={opt.id} className={styles.registryOptionRow}>
                                <div className={styles.registryOptionInfo}>
                                  <div className={page.cardTitleRow}>
                                    <span className={styles.optionLabel}>{opt.label}</span>
                                    {!opt.runtimeAvailable && opt.command && (
                                      <span className={clsx(page.tag, page.tagWarning)}>
                                        {formatMessage(tx("Missing {cmd} on PATH"), { cmd: opt.command })}
                                      </span>
                                    )}
                                    {opt.inputs.length > 0 && (
                                      <span className={page.tag}>
                                        {formatMessage(tx("{count} inputs"), { count: opt.inputs.length })}
                                      </span>
                                    )}
                                  </div>
                                  <span className={styles.subtitle}>{formatOptionPreview(opt)}</span>
                                </div>
                                {!installed && (
                                  <Button
                                    size="small"
                                    disabled={isBusy}
                                    onClick={() => {
                                      if (opt.runtimeAvailable && opt.inputs.every((f) => !f.required)) {
                                        void runDirectInstall(entry, opt);
                                      } else {
                                        setConfiguring({ entry, optionId: opt.id });
                                      }
                                    }}
                                  >
                                    {opt.inputs.some((f) => f.required) ? (
                                      <T>Configure &amp; Install…</T>
                                    ) : opt.runtimeAvailable ? (
                                      <T>Install</T>
                                    ) : (
                                      <T>Install…</T>
                                    )}
                                  </Button>
                                )}
                              </div>
                            ))}
                          </div>
                        )}

                        <div className={page.drawerFooter}>
                          <div className={page.drawerButtons}>
                            {entry.repositoryUrl && (
                              <Button size="small" onClick={() => void openExternalUrl(entry.repositoryUrl!)}>
                                <Icon name="external-link" size={12} /> <T>Repository</T>
                              </Button>
                            )}
                            {entry.websiteUrl && (
                              <Button size="small" onClick={() => void openExternalUrl(entry.websiteUrl!)}>
                                <Icon name="external-link" size={12} /> <T>Website</T>
                              </Button>
                            )}
                            {!installed && primaryOption && (
                              <Button
                                size="small"
                                disabled={isBusy}
                                onClick={() => setConfiguring({ entry, optionId: primaryOption.id })}
                              >
                                <T>Customize Install…</T>
                              </Button>
                            )}
                          </div>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {nextCursor && (
            <div ref={sentinelRef} className={styles.scrollSentinel} data-testid="mcp-registry-sentinel">
              {loadingMore && (
                <div className={styles.loadingMoreRow} role="status">
                  <Spinner size={12} />
                  <span>
                    <T>Loading more servers…</T>
                  </span>
                </div>
              )}
              {loadMoreError && !loadingMore && (
                <div className={clsx(page.error, styles.loadMoreError)} role="alert">
                  <Icon name="error" size={14} />
                  <span className={styles.loadMoreErrorText}>{errorText(loadMoreError)}</span>
                  <Button size="small" onClick={() => void fetchPage(activeRegistryUrl, query, nextCursor, true)}>
                    <T>Retry</T>
                  </Button>
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {configuring && (
        <McpRegistryInstallDialog
          backend={backend}
          entry={configuring.entry}
          initialOptionId={configuring.optionId}
          initialScope={effectiveScope}
          hasProject={hasProject}
          registryUrl={resolvedUrl}
          agentOptions={agentOptions}
          onClose={() => setConfiguring(null)}
          onInstalled={(next, name, scope) => {
            setConfiguring(null);
            onInstalled(next, name, scope);
          }}
        />
      )}
    </div>
  );
}

function McpRegistryInstallDialog({
  backend,
  entry,
  initialOptionId,
  initialScope,
  hasProject,
  registryUrl,
  agentOptions,
  onClose,
  onInstalled,
}: {
  backend: McpBackend;
  entry: McpRegistryServer;
  initialOptionId?: string;
  initialScope: McpScope;
  hasProject: boolean;
  registryUrl: string;
  agentOptions: ReadonlyArray<{ id: string; name: string }>;
  onClose: () => void;
  onInstalled: (next: McpServer[], serverName: string, scope: McpScope) => void;
}) {
  const tx = useTx();
  const errorText = useAgentErrorText();
  const baseId = useId();
  const initialOpt =
    entry.installOptions.find((o) => o.id === initialOptionId) ??
    pickDefaultInstallOption(entry) ??
    entry.installOptions[0]!;

  const [optionId, setOptionId] = useState(initialOpt.id);
  const option = entry.installOptions.find((o) => o.id === optionId) ?? initialOpt;

  const [scope, setScope] = useState<McpScope>(hasProject ? initialScope : "user");
  const [serverName, setServerName] = useState(entry.suggestedName);
  const [valuesByOpt, setValuesByOpt] = useState<Record<string, Record<string, string>>>(() => ({
    [initialOpt.id]: initialRegistryInputValues(initialOpt),
  }));
  const [selectedAgents, setSelectedAgents] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const values = useMemo(() => valuesByOpt[option.id] ?? initialRegistryInputValues(option), [valuesByOpt, option]);

  const setFieldValue = (key: string, value: string) => {
    setValuesByOpt((prev) => ({
      ...prev,
      [option.id]: {
        ...(prev[option.id] ?? initialRegistryInputValues(option)),
        [key]: value,
      },
    }));
  };

  const sortedInputs = useMemo(
    () => [...option.inputs].sort((a, b) => Number(b.required) - Number(a.required)),
    [option.inputs],
  );

  const previewInput: McpServerInput = useMemo(
    () =>
      resolveRegistryInstallInput(entry, option, values, {
        scope,
        name: serverName,
        agents: selectedAgents,
        registryUrl,
        maskSecrets: true,
      }),
    [entry, option, values, scope, serverName, selectedAgents, registryUrl],
  );

  const previewSummary =
    previewInput.transport === "stdio"
      ? [previewInput.command, ...(previewInput.args ?? [])].filter(Boolean).join(" ")
      : `${previewInput.transport.toUpperCase()} · ${previewInput.url ?? ""}`;

  const missingRequired = useMemo(
    () => sortedInputs.filter((f) => f.required && !(values[f.key] ?? "").trim()),
    [sortedInputs, values],
  );

  const toggleAgent = (id: string) => {
    setSelectedAgents((prev) => (prev.includes(id) ? prev.filter((a) => a !== id) : [...prev, id]));
  };

  const submit = async () => {
    if (!serverName.trim()) {
      setError(tx("Server name is required"));
      return;
    }
    if (missingRequired.length > 0) {
      setError(formatMessage(tx("Required field missing: {name}"), { name: missingRequired[0]!.label }));
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const input = resolveRegistryInstallInput(entry, option, values, {
        scope,
        name: serverName,
        agents: selectedAgents,
        registryUrl,
      });
      const next = await backend.save(input);
      onInstalled(next, input.name, input.scope);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  const fieldId = (suffix: string) => `${baseId}-${suffix}`;

  return (
    <Dialog
      open
      title={formatMessage(tx("Install MCP Server — {name}"), { name: entry.displayName })}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button variant="primary" disabled={saving} onClick={() => void submit()}>
            <T>Install</T>
          </Button>
        </>
      }
    >
      <form
        className={styles.form}
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <label className={styles.formLabel} htmlFor={fieldId("name")}>
          <T>Name</T>
        </label>
        <div className={styles.formControl}>
          <Input
            id={fieldId("name")}
            value={serverName}
            onChange={(e) => setServerName(e.target.value)}
            placeholder={entry.suggestedName}
          />
        </div>

        <label className={styles.formLabel} htmlFor={fieldId("scope")}>
          <T>Scope</T>
        </label>
        <div className={styles.formControl}>
          <Select
            id={fieldId("scope")}
            value={scope}
            options={[
              { value: "user", label: tx("Global (settings.toml)") },
              ...(hasProject ? [{ value: "workspace", label: tx("Project (.openidea/settings.toml)") }] : []),
            ]}
            onChange={(v) => setScope(v as McpScope)}
          />
        </div>

        {entry.installOptions.length > 1 && (
          <>
            <label className={styles.formLabel} htmlFor={fieldId("method")}>
              <T>Method</T>
            </label>
            <div className={styles.formControl}>
              <Select
                id={fieldId("method")}
                value={option.id}
                options={entry.installOptions.map((o) => ({
                  value: o.id,
                  label: o.runtimeAvailable ? o.label : `${o.label} (${tx("runtime missing")})`,
                }))}
                onChange={setOptionId}
              />
            </div>
          </>
        )}

        <span className={styles.formLabel}>
          <T>Preview</T>
        </span>
        <div className={styles.formControl}>
          <div className={styles.previewBox}>{previewSummary}</div>
          {!option.runtimeAvailable && option.command && (
            <span className={styles.runtimeWarn}>
              {formatMessage(tx("`{cmd}` was not found on PATH. Install it before using this server."), {
                cmd: option.command,
              })}
            </span>
          )}
        </div>

        {sortedInputs.length > 0 && <hr className={styles.formDivider} />}

        {sortedInputs.map((field: McpRegistryInputField) => (
          <RegistryInputRow
            key={field.key}
            id={fieldId(field.key)}
            field={field}
            value={values[field.key] ?? ""}
            scope={scope}
            onChange={(val) => setFieldValue(field.key, val)}
          />
        ))}

        <hr className={styles.formDivider} />

        <span className={styles.formLabel}>
          <T>Agents</T>
        </span>
        <div className={styles.formControl}>
          <div className={styles.agentPicker}>
            {agentOptions.map((agent) => {
              const active = selectedAgents.includes(agent.id);
              return (
                <button
                  key={agent.id}
                  type="button"
                  aria-pressed={active}
                  className={clsx(styles.agentChip, active && styles.agentChipSelected)}
                  onClick={() => toggleAgent(agent.id)}
                >
                  <Icon name={agentIcon(agent.id)} size={12} />
                  <span>{agent.name}</span>
                </button>
              );
            })}
          </div>
          <span className={styles.hint}>
            <T>Leave all unselected to enable this server for every agent.</T>
          </span>
        </div>

        {error && (
          <div className={clsx(page.error, styles.formWide)} role="alert">
            <Icon name="error" size={14} />
            <span>{errorText(error)}</span>
          </div>
        )}
      </form>
    </Dialog>
  );
}

function RegistryInputRow({
  id,
  field,
  value,
  scope,
  onChange,
}: {
  id: string;
  field: McpRegistryInputField;
  value: string;
  scope: McpScope;
  onChange: (value: string) => void;
}) {
  const tx = useTx();
  return (
    <>
      <label className={styles.formLabel} htmlFor={id}>
        {field.label}
        {field.required && <span className={styles.requiredMark}> *</span>}
      </label>
      <div className={styles.formControl}>
        {field.choices.length > 0 ? (
          <Select
            id={id}
            value={value}
            options={[
              ...(!field.required ? [{ value: "", label: tx("None") }] : []),
              ...field.choices.map((c) => ({ value: c, label: c })),
            ]}
            onChange={onChange}
          />
        ) : (
          <Input
            id={id}
            type={field.secret ? "password" : "text"}
            value={value}
            placeholder={field.placeholder ?? (field.defaultValue ? field.defaultValue : undefined)}
            onChange={(e) => onChange(e.target.value)}
          />
        )}
        {(field.description || (field.secret && scope === "user")) && (
          <span className={styles.hint}>
            {field.description}
            {field.description && field.secret && scope === "user" ? " · " : ""}
            {field.secret && scope === "user" ? tx("Stored in OS Keychain") : ""}
          </span>
        )}
      </div>
    </>
  );
}
