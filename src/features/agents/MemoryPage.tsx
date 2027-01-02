/**
 * Settings › Agents › Rules & Memory: JetBrains Master-Detail view split into two tabs —
 * Rules & Instructions (unified discovery, health diagnostics, and editing for AGENTS.md,
 * CLAUDE.md, path-scoped rules) and Auto-Memory (per-provider auto-memory controls matching
 * each native driver's real capabilities, plus learned notes with promote/delete/reset).
 */
import clsx from "clsx";
import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  AgentMemoryCatalog,
  AgentMemoryCreateTarget,
  AgentMemoryEntry,
  AgentMemorySource,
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
  SearchField,
  Select,
  Tabs,
  T,
  copyText,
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
import { AGENT_PLUGINS_PAGE, providerIcon } from "./model";
import {
  EMPTY_MEMORY_CATALOG,
  MEMORY_SOURCE_GROUPS,
  autoMemoryModeLabel,
  defaultMemoryBackend,
  isDiscoveredMemorySource,
  isWorkspaceMemorySource,
  memoryGroupTitle,
  nativeReadersLabel,
  useMemoryCatalog,
  type MemoryBackend,
} from "./memoryModel";
import styles from "./MemoryPage.module.css";

export { defaultMemoryBackend, type MemoryBackend };

type MainTab = "rules" | "auto";
type SourceFilter = "all" | "workspace" | "user" | "cli";

function matchesSourceFilter(source: AgentMemorySource, filter: SourceFilter): boolean {
  switch (filter) {
    case "all":
      return true;
    case "workspace":
      return isWorkspaceMemorySource(source);
    case "user":
      return source === "claudeUser" || source === "copilotUser" || source === "codexUser" || source === "geminiUser";
    case "cli":
      return isDiscoveredMemorySource(source);
  }
}

export function MemoryPage({ backend = defaultMemoryBackend }: { backend?: MemoryBackend }) {
  const tx = useTx();
  const errorText = useAgentErrorText();
  const hasTrustedProject = useProject((s) => !!s.project?.root && !!s.project?.trusted);
  const settingsScope = useSettingsMcpScope();
  const defaultCreateScope: McpScope = hasTrustedProject && settingsScope === "workspace" ? "workspace" : "user";

  const [tab, setTab] = useState<MainTab>("rules");
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>("all");
  const [catalog, setCatalog] = useState<AgentMemoryCatalog>(() =>
    backend === defaultMemoryBackend && useMemoryCatalog.getState().loaded
      ? useMemoryCatalog.getState().catalog
      : EMPTY_MEMORY_CATALOG,
  );
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [error, setError] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [createOpen, setCreateOpen] = useState(false);
  const [promoting, setPromoting] = useState<AgentMemoryEntry | null>(null);

  const syncCatalog = useCallback(
    (next: AgentMemoryCatalog) => {
      setCatalog(next);
      if (backend === defaultMemoryBackend) {
        useMemoryCatalog.setState({ catalog: next, loaded: true });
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
    if (backend !== defaultMemoryBackend || !isTauri() || typeof onIdeEvent !== "function") return;
    return onIdeEvent("settingsChanged", (e) => {
      if (!e.key || e.key.startsWith("agents.memory")) load();
    });
  }, [load, backend]);

  const runMutation = useCallback(
    async (key: string, fn: () => Promise<AgentMemoryCatalog>) => {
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

  const openFile = useCallback((filePath: string) => {
    void openAgentSettingsFile(filePath).catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)));
  }, []);

  const rulesCount = useMemo(
    () => catalog.entries.filter((e) => e.kind === "instruction" || e.kind === "rule").length,
    [catalog.entries],
  );
  const autoCount = useMemo(() => catalog.entries.filter((e) => e.kind === "autoNote").length, [catalog.entries]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return catalog.entries.filter((e) => {
      const matchesKind = tab === "rules" ? e.kind === "instruction" || e.kind === "rule" : e.kind === "autoNote";
      if (!matchesKind) return false;
      if (tab === "rules" && !matchesSourceFilter(e.source, sourceFilter)) return false;
      if (!q) return true;
      return (
        e.title.toLowerCase().includes(q) ||
        e.description.toLowerCase().includes(q) ||
        e.path.toLowerCase().includes(q) ||
        (e.paths ?? []).some((p) => p.toLowerCase().includes(q))
      );
    });
  }, [catalog.entries, tab, sourceFilter, query]);

  const grouped = useMemo(() => {
    const order = Object.keys(MEMORY_SOURCE_GROUPS) as AgentMemorySource[];
    const out: Array<[AgentMemorySource, AgentMemoryEntry[]]> = [];
    for (const source of order) {
      const items = filtered.filter((e) => e.source === source);
      if (items.length > 0) out.push([source, items]);
    }
    return out;
  }, [filtered]);

  const flatFiltered = useMemo(() => grouped.flatMap(([, items]) => items), [grouped]);
  const selectedEntry = useMemo(
    () => flatFiltered.find((e) => e.id === selectedId) ?? flatFiltered[0] ?? null,
    [flatFiltered, selectedId],
  );

  const headerControls = (
    <Tabs
      variant="compact"
      aria-label={tx("Rules and memory views")}
      activeId={tab}
      onSelect={(id) => setTab(id as MainTab)}
      items={[
        {
          id: "rules",
          label: tx("Rules & Instructions"),
          text: tx("Rules & Instructions"),
          trailing: <span className={masterStyles.tabBadge}>{rulesCount}</span>,
        },
        {
          id: "auto",
          label: tx("Auto-Memory"),
          text: tx("Auto-Memory"),
          trailing: <span className={masterStyles.tabBadge}>{autoCount}</span>,
        },
      ]}
    />
  );

  const autoMemoryStrip =
    tab === "auto" ? (
      <div className={styles.policyStrip}>
        <div className={styles.policyHeader}>
          <div className={styles.policyTitleGroup}>
            <span className={styles.policyTitle}>
              <T>Cross-Session Auto-Memory</T>
            </span>
          </div>
          <span className={styles.policyHint}>
            <T>Other agents manage cross-session auto-memory in their own settings.</T>
          </span>
        </div>
        {catalog.providers.length > 0 && (
          <div className={styles.providerRows}>
            {catalog.providers.map((p) => {
              const supported = p.supportedModes ?? [];
              const hasControl = supported.length > 0;
              const metaParts = [
                p.noteCount > 0 ? formatMessage(tx("{count} notes"), { count: p.noteCount }) : "",
                p.rolloutCount > 0 ? formatMessage(tx("{count} rollouts"), { count: p.rolloutCount }) : "",
              ].filter(Boolean);
              return (
                <div key={p.provider} className={styles.providerRow}>
                  <div className={styles.providerRowInfo}>
                    <span className={clsx(masterStyles.statusDot, p.mode !== "off" && masterStyles.statusDotOn)} />
                    <Icon name={providerIcon(p.provider)} size={14} />
                    <span>{p.label}</span>
                    {metaParts.length > 0 && <span className={styles.providerMeta}>{metaParts.join(" · ")}</span>}
                    {p.origin === "workspace" && (
                      <span className={clsx(masterStyles.pill, masterStyles.pillAccent)}>
                        <T>Project override</T>
                      </span>
                    )}
                    {p.nativeConfigOnly && (
                      <span
                        className={masterStyles.pill}
                        title={tx("Saved directly in this agent's native config file")}
                      >
                        <T>Native config</T>
                      </span>
                    )}
                  </div>
                  <div className={styles.providerRowControls}>
                    {hasControl && (
                      <Select
                        className={styles.providerSelect}
                        aria-label={formatMessage(tx("Auto-memory mode for {provider}"), { provider: p.label })}
                        value={p.mode}
                        disabled={busyKey === `auto:${p.provider}`}
                        options={supported.map((mode) => ({
                          value: mode,
                          label: autoMemoryModeLabel(mode, supported, tx),
                        }))}
                        onChange={(mode) =>
                          void runMutation(`auto:${p.provider}`, () => backend.setAuto(settingsScope, p.provider, mode))
                        }
                      />
                    )}
                    {p.supportsReset && backend.resetProvider && (
                      <Button
                        size="small"
                        variant="ghost"
                        disabled={busyKey === `reset:${p.provider}` || (p.noteCount === 0 && p.rolloutCount === 0)}
                        onClick={() =>
                          void runMutation(`reset:${p.provider}`, () => backend.resetProvider!(p.provider))
                        }
                      >
                        <T>Reset</T>
                      </Button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    ) : undefined;

  return (
    <>
      <AgentMasterDetailShell
        id={`agent-memory-${tab}`}
        headerControls={headerControls}
        topStrip={autoMemoryStrip}
        error={error && errorText(error)}
        footerNote={
          tab === "rules"
            ? tx(
                "Instruction and rule files are loaded directly by each agent. Edit or remove files to change what an agent reads.",
              )
            : tx("Auto-memory settings apply to new or idle sessions for agents that support them.")
        }
        listToolbar={
          <>
            <div className={masterStyles.toolbarRow}>
              <SearchField
                className={masterStyles.searchField}
                value={query}
                onChange={setQuery}
                placeholder={tab === "rules" ? tx("Search rules & instructions...") : tx("Search auto-memories...")}
                aria-label={tx("Search rules and memory")}
              />
              {tab === "rules" && backend.create && (
                <IconButton
                  icon="plus"
                  title={tx("Add Rule or Instruction…")}
                  aria-label={tx("Add Rule or Instruction…")}
                  onClick={() => setCreateOpen(true)}
                />
              )}
              <IconButton icon="refresh" title={tx("Rescan")} onClick={load} />
            </div>
            {tab === "rules" && (
              <div className={masterStyles.filterRow}>
                <Select
                  className={styles.filterSelect}
                  aria-label={tx("Filter by source")}
                  value={sourceFilter}
                  options={[
                    { value: "all", label: tx("All sources") },
                    { value: "workspace", label: tx("Workspace") },
                    { value: "user", label: tx("User") },
                    { value: "cli", label: tx("Agent Folders") },
                  ]}
                  onChange={(v) => setSourceFilter(v as SourceFilter)}
                />
              </div>
            )}
          </>
        }
        listContent={
          grouped.length === 0 ? (
            <div className={masterStyles.emptyList}>
              {tab === "rules" ? (
                <T>No instruction files or rules found.</T>
              ) : (
                <T>No cross-session auto-memories recorded yet.</T>
              )}
            </div>
          ) : (
            grouped.map(([source, items]) => {
              const group = MEMORY_SOURCE_GROUPS[source];
              const isCollapsed = !!collapsed[source];
              return (
                <MasterGroup
                  key={source}
                  title={memoryGroupTitle(source, tx)}
                  count={items.length}
                  collapsed={isCollapsed}
                  titleTooltip={group.paths}
                  onToggle={() => setCollapsed((prev) => ({ ...prev, [source]: !prev[source] }))}
                >
                  {items.map((entry) => {
                    const kindLabel =
                      entry.kind === "autoNote" ? tx("Auto") : entry.kind === "rule" ? tx("Rule") : tx("Instruction");
                    const untrusted = !catalog.workspaceTrusted && isWorkspaceMemorySource(entry.source);
                    const hasWarn = (entry.warnings?.length ?? 0) > 0 || untrusted;
                    return (
                      <MasterRow
                        key={entry.id}
                        selected={selectedEntry?.id === entry.id}
                        icon={<Icon name={group.agent ? providerIcon(group.agent) : "file-md"} size={14} />}
                        title={entry.title}
                        subtitle={[
                          kindLabel,
                          entry.approxTokens > 0 ? `~${entry.approxTokens}t` : "",
                          entry.description,
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                        trailing={
                          <>
                            {hasWarn && (
                              <span
                                className={clsx(masterStyles.statusDot, masterStyles.statusDotWarn)}
                                title={entry.warnings?.join("; ") || tx("Untrusted workspace")}
                              />
                            )}
                            {(entry.paths?.length ?? 0) > 0 && (
                              <span className={masterStyles.pill}>
                                <T>Paths</T>
                              </span>
                            )}
                            {entry.category && <span className={masterStyles.pill}>{entry.category}</span>}
                          </>
                        }
                        onSelect={() => setSelectedId(entry.id)}
                      />
                    );
                  })}
                </MasterGroup>
              );
            })
          )
        }
        detailContent={
          selectedEntry ? (
            <MemoryDetail
              entry={selectedEntry}
              workspaceTrusted={catalog.workspaceTrusted}
              busy={busyKey === selectedEntry.id}
              canPromote={selectedEntry.kind === "autoNote" && !!backend.promote && hasTrustedProject}
              canDelete={selectedEntry.writable && !!backend.remove}
              onOpenFile={() => openFile(selectedEntry.path)}
              onPromote={() => setPromoting(selectedEntry)}
              onDelete={() => void runMutation(selectedEntry.id, () => backend.remove!(selectedEntry.id))}
            />
          ) : (
            <EmptyState
              title={tab === "rules" ? tx("No rule or instruction selected") : tx("No auto-memory note selected")}
              icon="file"
              actions={
                tab === "rules" && backend.create ? (
                  <Button size="small" variant="primary" onClick={() => setCreateOpen(true)}>
                    <T>Add Rule…</T>
                  </Button>
                ) : undefined
              }
            />
          )
        }
      />

      {createOpen && backend.create && (
        <CreateMemoryDialog
          backend={backend}
          defaultScope={defaultCreateScope}
          hasTrustedProject={hasTrustedProject}
          onCreated={(next) => {
            syncCatalog(next);
            setCreateOpen(false);
          }}
          onClose={() => setCreateOpen(false)}
        />
      )}

      {promoting && backend.promote && (
        <PromoteMemoryDialog
          entry={promoting}
          backend={backend}
          onPromoted={(next) => {
            syncCatalog(next);
            setPromoting(null);
          }}
          onClose={() => setPromoting(null)}
        />
      )}
    </>
  );
}

function MemoryDetail({
  entry,
  workspaceTrusted,
  busy,
  canPromote,
  canDelete,
  onOpenFile,
  onPromote,
  onDelete,
}: {
  entry: AgentMemoryEntry;
  workspaceTrusted: boolean;
  busy: boolean;
  canPromote: boolean;
  canDelete: boolean;
  onOpenFile: () => void;
  onPromote: () => void;
  onDelete: () => void;
}) {
  const tx = useTx();
  const group = MEMORY_SOURCE_GROUPS[entry.source];
  const kindLabel =
    entry.kind === "autoNote" ? tx("Auto-Memory") : entry.kind === "rule" ? tx("Rule") : tx("Instruction");
  const untrusted = !workspaceTrusted && isWorkspaceMemorySource(entry.source);

  return (
    <>
      <div className={masterStyles.detailHeader}>
        <div className={masterStyles.detailHeading}>
          <div className={masterStyles.detailTitleLine}>
            <h3 className={masterStyles.detailTitle}>{entry.title}</h3>
            <span className={masterStyles.pill}>{kindLabel}</span>
            {entry.category && <span className={masterStyles.pill}>{entry.category}</span>}
          </div>
          <div className={masterStyles.detailMeta}>
            {group.agent && <Icon name={providerIcon(group.agent)} size={13} />}
            <span>{memoryGroupTitle(entry.source, tx)}</span>
            {entry.approxTokens > 0 && (
              <>
                <span>·</span>
                <span>~{entry.approxTokens}t</span>
              </>
            )}
            {entry.lineCount > 0 && (
              <>
                <span>·</span>
                <span>{formatMessage(tx("{count} lines"), { count: entry.lineCount })}</span>
              </>
            )}
          </div>
        </div>
      </div>

      {untrusted && (
        <div className={clsx(masterStyles.callout, masterStyles.calloutWarn)}>
          <Icon name="warning" size={14} />
          <span>
            <T>Untrusted workspace: agents do not run in this project until you trust it.</T>
          </span>
        </div>
      )}

      {(entry.warnings?.length ?? 0) > 0 && (
        <div className={clsx(masterStyles.callout, masterStyles.calloutWarn)}>
          <Icon name="warning" size={14} />
          <span>{entry.warnings?.join("; ")}</span>
        </div>
      )}

      {entry.description && <p className={masterStyles.detailDescription}>{entry.description}</p>}

      <div className={masterStyles.detailSection}>
        <h4 className={masterStyles.detailSectionTitle}>
          <T>Details</T>
        </h4>
        <div className={masterStyles.metaGrid}>
          <span className={masterStyles.metaLabel}>
            <T>Loaded by</T>
          </span>
          <span className={masterStyles.metaValue}>{nativeReadersLabel(entry, tx)}</span>
          {entry.pluginId && (
            <>
              <span className={masterStyles.metaLabel}>
                <T>Plugin</T>
              </span>
              <span className={masterStyles.metaValue}>
                <button
                  type="button"
                  className={masterStyles.linkButton}
                  onClick={() => void executeAction("file.settings", AGENT_PLUGINS_PAGE)}
                >
                  {entry.pluginName ?? entry.pluginId}
                </button>
              </span>
            </>
          )}
          {(entry.paths?.length ?? 0) > 0 && (
            <>
              <span className={masterStyles.metaLabel}>
                <T>Applies to</T>
              </span>
              <span className={clsx(masterStyles.metaValue, masterStyles.metaMono)}>{entry.paths?.join(", ")}</span>
            </>
          )}
          <span className={masterStyles.metaLabel}>
            <T>Location</T>
          </span>
          <span className={clsx(masterStyles.metaValue, masterStyles.metaMono)}>{entry.path}</span>
          {(entry.alsoIn?.length ?? 0) > 0 && (
            <>
              <span className={masterStyles.metaLabel}>
                <T>Also linked in</T>
              </span>
              <span className={masterStyles.metaValue}>
                {entry.alsoIn?.map((s) => `${memoryGroupTitle(s, tx)} (${MEMORY_SOURCE_GROUPS[s].paths})`).join(" · ")}
              </span>
            </>
          )}
        </div>
      </div>

      <div className={masterStyles.actionBar}>
        <Button size="small" variant="primary" onClick={onOpenFile}>
          <T>Open in Editor</T>
        </Button>
        <Button size="small" onClick={() => void revealInFileManager(entry.path)}>
          {tx(revealInFileManagerLabel())}
        </Button>
        <Button size="small" onClick={() => void copyText(entry.path)}>
          <T>Copy Path</T>
        </Button>
        {canPromote && (
          <Button size="small" onClick={onPromote}>
            <T>Promote to AGENTS.md…</T>
          </Button>
        )}
        {canDelete && (
          <Button size="small" variant="ghost" disabled={busy} onClick={onDelete}>
            <T>Delete</T>
          </Button>
        )}
      </div>
    </>
  );
}

function CreateMemoryDialog({
  backend,
  defaultScope,
  hasTrustedProject,
  onCreated,
  onClose,
}: {
  backend: MemoryBackend;
  defaultScope: McpScope;
  hasTrustedProject: boolean;
  onCreated: (next: AgentMemoryCatalog) => void;
  onClose: () => void;
}) {
  const tx = useTx();
  const errorText = useAgentErrorText();
  const [scope, setScope] = useState<McpScope>(defaultScope);
  const [target, setTarget] = useState<AgentMemoryCreateTarget>("agentsMd");
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [pathsRaw, setPathsRaw] = useState("");
  const [content, setContent] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const needsName = target !== "agentsMd";
  const canSave = !saving && content.trim().length > 0 && (!needsName || name.trim().length > 0);

  const submit = async () => {
    if (!canSave || !backend.create) return;
    setSaving(true);
    setError(null);
    try {
      const paths = pathsRaw
        .split(",")
        .map((p) => p.trim())
        .filter(Boolean);
      const next = await backend.create({
        scope,
        target,
        name: name.trim(),
        description: description.trim() || null,
        paths,
        content,
      });
      onCreated(next);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      open
      title={tx("Add Rule or Instruction")}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button variant="primary" disabled={!canSave} onClick={() => void submit()}>
            <T>Create</T>
          </Button>
        </>
      }
    >
      <div className={styles.dialogBody}>
        <div className={styles.fieldRow}>
          <div className={styles.field}>
            <span className={styles.fieldLabel}>
              <T>Scope</T>
            </span>
            <Select
              aria-label={tx("Scope")}
              value={scope}
              options={[
                ...(hasTrustedProject ? [{ value: "workspace" as McpScope, label: tx("Workspace") }] : []),
                { value: "user", label: tx("Global") },
              ]}
              onChange={(nextScope) => {
                setScope(nextScope);
                if (nextScope === "user" && target === "cursorRule") setTarget("agentsMd");
              }}
            />
          </div>
          <div className={styles.field}>
            <span className={styles.fieldLabel}>
              <T>Format</T>
            </span>
            <Select
              aria-label={tx("Format")}
              value={target}
              options={[
                { value: "agentsMd", label: scope === "user" ? "~/.codex/AGENTS.md" : "AGENTS.md" },
                { value: "claudeRule", label: tx("Claude Rule (.claude/rules)") },
                { value: "copilotInstruction", label: tx("Copilot Instruction (*.instructions.md)") },
                ...(scope === "workspace"
                  ? [{ value: "cursorRule" as AgentMemoryCreateTarget, label: tx("Cursor Rule (.cursor/rules)") }]
                  : []),
              ]}
              onChange={setTarget}
            />
          </div>
        </div>

        {needsName && (
          <div className={styles.field}>
            <span className={styles.fieldLabel}>
              <T>Name</T>
            </span>
            <Input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="rust-ipc-conventions"
              aria-label={tx("Name")}
            />
          </div>
        )}

        {target !== "agentsMd" && (
          <div className={styles.fieldRow}>
            <div className={styles.field}>
              <span className={styles.fieldLabel}>
                <T>Description</T>
              </span>
              <Input
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder={tx("Short summary")}
                aria-label={tx("Description")}
              />
            </div>
            <div className={styles.field}>
              <span className={styles.fieldLabel}>
                <T>Paths</T>
              </span>
              <Input
                value={pathsRaw}
                onChange={(e) => setPathsRaw(e.target.value)}
                placeholder="crates/**/*.rs, src/**/*.tsx"
                aria-label={tx("Paths")}
              />
            </div>
          </div>
        )}

        <div className={styles.field}>
          <span className={styles.fieldLabel}>
            <T>Content</T>
          </span>
          <textarea
            className={styles.textarea}
            value={content}
            onChange={(e) => setContent(e.target.value)}
            placeholder={tx("Markdown instructions the agent reads, for example: Use pnpm, not npm.")}
            aria-label={tx("Content")}
          />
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

function PromoteMemoryDialog({
  entry,
  backend,
  onPromoted,
  onClose,
}: {
  entry: AgentMemoryEntry;
  backend: MemoryBackend;
  onPromoted: (next: AgentMemoryCatalog) => void;
  onClose: () => void;
}) {
  const tx = useTx();
  const errorText = useAgentErrorText();
  const [heading, setHeading] = useState("");
  const [removeSource, setRemoveSource] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    if (saving || !backend.promote) return;
    setSaving(true);
    setError(null);
    try {
      const next = await backend.promote({
        sourceId: entry.id,
        heading: heading.trim() || null,
        removeSource,
      });
      onPromoted(next);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog
      open
      title={tx("Promote Memory to AGENTS.md")}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button variant="primary" disabled={saving} onClick={() => void submit()}>
            <T>Promote</T>
          </Button>
        </>
      }
    >
      <div className={styles.dialogBody}>
        <div className={styles.field}>
          <span className={styles.fieldLabel}>
            <T>Section heading (optional)</T>
          </span>
          <Input
            value={heading}
            onChange={(e) => setHeading(e.target.value)}
            placeholder={tx("Conventions")}
            aria-label={tx("Section heading (optional)")}
          />
        </div>

        {entry.writable && (
          <Checkbox
            checked={removeSource}
            onChange={setRemoveSource}
            label={tx("Remove original auto-memory note after promoting")}
          />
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
