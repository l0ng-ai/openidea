/**
 * Settings › Agents › Rules & Memory: JetBrains Master-Detail view split cleanly
 * into two header tabs — Rules & Instructions (CLAUDE.md, AGENTS.md, path-scoped
 * rules) and Auto-Memory (cross-session agent memory policy and learned notes) —
 * honoring the Settings dialog's native Global / This project ScopeSwitch.
 */
import clsx from "clsx";
import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  AgentMemoryCatalog,
  AgentMemoryCreateTarget,
  AgentMemoryMode,
  AgentMemorySource,
  AgentMemoryState,
  AutoMemoryMode,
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
  defaultMemoryBackend,
  isDiscoveredMemorySource,
  memoryGroupTitle,
  useMemoryCatalog,
  type MemoryBackend,
} from "./memoryModel";
import styles from "./MemoryPage.module.css";

export { defaultMemoryBackend, type MemoryBackend };

type MainTab = "rules" | "auto";
type SourceFilter = "all" | "workspace" | "user" | "cli";

const ENTRY_MODE_OPTIONS: ReadonlyArray<{ value: AgentMemoryMode; label: string }> = [
  { value: "auto", label: "Auto" },
  { value: "always", label: "Always" },
  { value: "off", label: "Off" },
];

const AUTO_MEMORY_OPTIONS: ReadonlyArray<{ value: AutoMemoryMode; label: string }> = [
  { value: "inherit", label: "Inherit" },
  { value: "readWrite", label: "Read & Write" },
  { value: "readOnly", label: "Read Only" },
  { value: "off", label: "Off" },
];

function matchesSourceFilter(source: AgentMemorySource, filter: SourceFilter): boolean {
  switch (filter) {
    case "all":
      return true;
    case "workspace":
      return (
        source === "workspace" ||
        source === "claudeWorkspace" ||
        source === "githubWorkspace" ||
        source === "cursorWorkspace" ||
        source === "geminiWorkspace"
      );
    case "user":
      return source === "claudeUser" || source === "copilotUser" || source === "codexUser" || source === "geminiUser";
    case "cli":
      return isDiscoveredMemorySource(source);
  }
}

function modeLabel(mode: AgentMemoryMode, tx: (s: string) => string): string {
  return tx(ENTRY_MODE_OPTIONS.find((o) => o.value === mode)?.label ?? mode);
}

export function MemoryPage({ backend = defaultMemoryBackend }: { backend?: MemoryBackend }) {
  const tx = useTx();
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
  const [promoting, setPromoting] = useState<AgentMemoryState | null>(null);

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
    () => catalog.entries.filter((e) => e.entry.kind === "instruction" || e.entry.kind === "rule").length,
    [catalog.entries],
  );
  const autoCount = useMemo(() => catalog.entries.filter((e) => e.entry.kind === "autoNote").length, [catalog.entries]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return catalog.entries.filter((s) => {
      const matchesKind =
        tab === "rules" ? s.entry.kind === "instruction" || s.entry.kind === "rule" : s.entry.kind === "autoNote";
      if (!matchesKind) return false;
      if (tab === "rules" && !matchesSourceFilter(s.entry.source, sourceFilter)) return false;
      if (!q) return true;
      return (
        s.entry.title.toLowerCase().includes(q) ||
        s.entry.description.toLowerCase().includes(q) ||
        s.entry.path.toLowerCase().includes(q) ||
        (s.entry.paths ?? []).some((p) => p.toLowerCase().includes(q))
      );
    });
  }, [catalog.entries, tab, sourceFilter, query]);

  const grouped = useMemo(() => {
    const order = Object.keys(MEMORY_SOURCE_GROUPS) as AgentMemorySource[];
    const out: Array<[AgentMemorySource, AgentMemoryState[]]> = [];
    for (const source of order) {
      const items = filtered.filter((s) => s.entry.source === source);
      if (items.length > 0) out.push([source, items]);
    }
    return out;
  }, [filtered]);

  const flatFiltered = useMemo(() => grouped.flatMap(([, items]) => items), [grouped]);
  const selectedEntry = useMemo(
    () => flatFiltered.find((s) => s.entry.id === selectedId) ?? flatFiltered[0] ?? null,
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
        <div className={styles.policyTop}>
          <div className={styles.policyTitleGroup}>
            <span className={styles.policyTitle}>
              <T>Cross-Session Auto-Memory</T>
            </span>
            {catalog.autoMemoryOrigin === "workspace" && (
              <span className={clsx(masterStyles.pill, masterStyles.pillAccent)}>
                <T>Project override</T>
              </span>
            )}
          </div>
          <Select
            aria-label={tx("Auto-memory mode")}
            value={catalog.autoMemory}
            disabled={busyKey === "auto"}
            options={AUTO_MEMORY_OPTIONS.map((o) => ({ value: o.value, label: tx(o.label) }))}
            onChange={(mode) => void runMutation("auto", () => backend.setAuto(settingsScope, null, mode))}
          />
        </div>
        {catalog.providers.some((p) => p.supportsAutoControl) && (
          <div className={styles.providerChips}>
            {catalog.providers
              .filter((p) => p.supportsAutoControl)
              .map((p) => (
                <span key={p.provider} className={styles.providerChip}>
                  <span className={clsx(masterStyles.statusDot, p.mode !== "off" && masterStyles.statusDotOn)} />
                  <span>{p.label}</span>
                  {p.noteCount > 0 && <span>· {p.noteCount}</span>}
                  {p.supportsReset && (p.noteCount > 0 || p.rolloutCount > 0) && backend.resetProvider && (
                    <button
                      type="button"
                      className={styles.resetInline}
                      disabled={busyKey === `reset:${p.provider}`}
                      onClick={() => void runMutation(`reset:${p.provider}`, () => backend.resetProvider!(p.provider))}
                    >
                      <T>Reset</T>
                    </button>
                  )}
                </span>
              ))}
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
        error={error}
        footerNote={tx("Mode changes apply immediately without modifying tracked repository files.")}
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
                  {items.map((state) => {
                    const { entry } = state;
                    const kindLabel =
                      entry.kind === "autoNote" ? tx("Auto") : entry.kind === "rule" ? tx("Rule") : tx("Instruction");
                    const hasWarn = (entry.warnings?.length ?? 0) > 0 || state.origin === "trust";
                    return (
                      <MasterRow
                        key={entry.id}
                        selected={selectedEntry?.entry.id === entry.id}
                        disabled={state.mode === "off"}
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
                            <span
                              className={clsx(
                                masterStyles.pill,
                                state.origin === "workspace" && masterStyles.pillAccent,
                              )}
                            >
                              {modeLabel(state.mode, tx)}
                            </span>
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
              state={selectedEntry}
              activeScope={settingsScope}
              hasTrustedProject={hasTrustedProject}
              busy={busyKey === selectedEntry.entry.id}
              canPromote={selectedEntry.entry.kind === "autoNote" && !!backend.promote && hasTrustedProject}
              canDelete={selectedEntry.entry.writable && !!backend.remove}
              onModeChange={(mode) =>
                void runMutation(selectedEntry.entry.id, () =>
                  backend.setMode(selectedEntry.entry.id, settingsScope, mode),
                )
              }
              onOpenFile={() => openFile(selectedEntry.entry.path)}
              onPromote={() => setPromoting(selectedEntry)}
              onDelete={() => void runMutation(selectedEntry.entry.id, () => backend.remove!(selectedEntry.entry.id))}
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
          state={promoting}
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
  state,
  activeScope,
  hasTrustedProject,
  busy,
  canPromote,
  canDelete,
  onModeChange,
  onOpenFile,
  onPromote,
  onDelete,
}: {
  state: AgentMemoryState;
  activeScope: McpScope;
  hasTrustedProject: boolean;
  busy: boolean;
  canPromote: boolean;
  canDelete: boolean;
  onModeChange: (mode: AgentMemoryMode) => void;
  onOpenFile: () => void;
  onPromote: () => void;
  onDelete: () => void;
}) {
  const tx = useTx();
  const { entry } = state;
  const group = MEMORY_SOURCE_GROUPS[entry.source];
  const kindLabel =
    entry.kind === "autoNote" ? tx("Auto-Memory") : entry.kind === "rule" ? tx("Rule") : tx("Instruction");
  const untrusted = state.origin === "trust" && !hasTrustedProject;

  return (
    <>
      <div className={masterStyles.detailHeader}>
        <div className={masterStyles.detailHeading}>
          <div className={masterStyles.detailTitleLine}>
            <h3 className={masterStyles.detailTitle}>{entry.title}</h3>
            <span className={masterStyles.pill}>{kindLabel}</span>
            {state.origin === "workspace" && (
              <span className={clsx(masterStyles.pill, masterStyles.pillAccent)}>
                <T>Project override</T>
              </span>
            )}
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
        <div className={masterStyles.detailActions}>
          <Select
            className={styles.modeSelect}
            aria-label={tx`Mode for ${entry.title}`}
            value={state.mode}
            disabled={busy || untrusted}
            options={ENTRY_MODE_OPTIONS.map((o) => ({ value: o.value, label: tx(o.label) }))}
            onChange={onModeChange}
          />
        </div>
      </div>

      {state.origin === "trust" && (
        <div className={clsx(masterStyles.callout, masterStyles.calloutWarn)}>
          <Icon name="warning" size={14} />
          <span>
            <T>Untrusted workspace: trust this project before changing workspace instruction modes.</T>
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
            <T>Editing scope</T>
          </span>
          <span className={masterStyles.metaValue}>
            {activeScope === "workspace" ? tx("This project") : tx("Global")}
          </span>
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

        {isDiscoveredMemorySource(entry.source) && group.agent && group.agent !== "claude" && (
          <span className={styles.nativeHint}>
            <Icon name={providerIcon(group.agent)} size={12} />
            <span>
              <T>
                This agent loads its own instruction files directly; Always additionally bridges the content to other
                agents.
              </T>
            </span>
          </span>
        )}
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
            aria-label={tx("Content")}
          />
        </div>

        {error && (
          <div className={styles.errorBox} role="alert">
            <Icon name="error" size={14} />
            <span>{error}</span>
          </div>
        )}
      </div>
    </Dialog>
  );
}

function PromoteMemoryDialog({
  state,
  backend,
  onPromoted,
  onClose,
}: {
  state: AgentMemoryState;
  backend: MemoryBackend;
  onPromoted: (next: AgentMemoryCatalog) => void;
  onClose: () => void;
}) {
  const tx = useTx();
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
        sourceId: state.entry.id,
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

        {state.entry.writable && (
          <Checkbox
            checked={removeSource}
            onChange={setRemoveSource}
            label={tx("Remove original auto-memory note after promoting")}
          />
        )}

        {error && (
          <div className={styles.errorBox} role="alert">
            <Icon name="error" size={14} />
            <span>{error}</span>
          </div>
        )}
      </div>
    </Dialog>
  );
}
