/**
 * Settings › Agents › Memory: unified view of curated instruction files, path-scoped rules,
 * and cross-session learned auto-memories across Claude Code, Codex, GitHub Copilot, Cursor,
 * Gemini CLI, Hermes, and generic ACP agents. Policies live in `settings.toml` without
 * modifying tracked repository files.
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
  PromoteMemoryTarget,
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
import { providerIcon } from "./model";
import {
  EMPTY_MEMORY_CATALOG,
  MEMORY_SOURCE_GROUPS,
  defaultMemoryBackend,
  isDiscoveredMemorySource,
  useMemoryCatalog,
  type MemoryBackend,
} from "./memoryModel";
import page from "./SettingsPage.module.css";
import styles from "./MemoryPage.module.css";

export { defaultMemoryBackend, type MemoryBackend };

type SourceTab = "all" | "instructions" | "auto" | "workspace" | "user" | "cli";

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

function matchesTab(state: AgentMemoryState, tab: SourceTab): boolean {
  const { source, kind } = state.entry;
  switch (tab) {
    case "all":
      return true;
    case "instructions":
      return kind === "instruction" || kind === "rule";
    case "auto":
      return kind === "autoNote";
    case "workspace":
      return (
        source === "workspace" ||
        source === "claudeWorkspace" ||
        source === "githubWorkspace" ||
        source === "cursorWorkspace" ||
        source === "geminiWorkspace"
      );
    case "user":
      return (
        source === "user" ||
        source === "claudeUser" ||
        source === "copilotUser" ||
        source === "codexUser" ||
        source === "geminiUser"
      );
    case "cli":
      return isDiscoveredMemorySource(source);
  }
}

export function MemoryPage({ backend = defaultMemoryBackend }: { backend?: MemoryBackend }) {
  const tx = useTx();
  const hasProject = useProject((s) => !!s.project?.root);
  const hasTrustedProject = useProject((s) => !!s.project?.root && !!s.project?.trusted);
  const [tab, setTab] = useState<SourceTab>("all");
  const [catalog, setCatalog] = useState<AgentMemoryCatalog>(EMPTY_MEMORY_CATALOG);
  const [query, setQuery] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [policyScope, setPolicyScope] = useState<McpScope>(hasProject ? "workspace" : "user");
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [scopes, setScopes] = useState<Record<string, McpScope>>({});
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
      if (!e.key || e.key.startsWith("agents.memory")) {
        load();
      }
    });
  }, [load, backend]);

  const effectivePolicyScope: McpScope = hasProject ? policyScope : "user";

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return catalog.entries.filter((s) => {
      if (!matchesTab(s, tab)) return false;
      if (!q) return true;
      return (
        s.entry.title.toLowerCase().includes(q) ||
        s.entry.description.toLowerCase().includes(q) ||
        s.entry.path.toLowerCase().includes(q) ||
        (s.entry.paths ?? []).some((p) => p.toLowerCase().includes(q))
      );
    });
  }, [catalog.entries, query, tab]);

  const grouped = useMemo(() => {
    const order = Object.keys(MEMORY_SOURCE_GROUPS) as AgentMemorySource[];
    const out: Array<[AgentMemorySource, AgentMemoryState[]]> = [];
    for (const source of order) {
      const items = filtered.filter((s) => s.entry.source === source);
      if (items.length > 0) out.push([source, items]);
    }
    return out;
  }, [filtered]);

  const tabCount = (t: SourceTab): number => catalog.entries.filter((s) => matchesTab(s, t)).length;

  const scopeOf = (state: AgentMemoryState): McpScope =>
    scopes[state.entry.id] ?? (state.origin === "workspace" || state.origin === "trust" ? "workspace" : "user");

  const runMutation = async (key: string, fn: () => Promise<AgentMemoryCatalog>) => {
    setBusyKey(key);
    setError(null);
    try {
      const next = await fn();
      syncCatalog(next);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : String(e));
      load();
    } finally {
      setBusyKey(null);
    }
  };

  const openMemoryFile = useCallback((filePath: string) => {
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
          Instructions, path-scoped rules, and cross-session auto-memories across agents. Modes set here never modify
          tracked repository files.
        </T>
      </p>

      <div className={styles.policyBox}>
        <div className={styles.policyHeader}>
          <div className={styles.policyTitleGroup}>
            <span className={styles.policyTitle}>
              <T>Cross-Session Auto-Memory</T>
            </span>
            {catalog.autoMemoryOrigin === "workspace" && (
              <span className={page.tag}>
                <T>Workspace</T>
              </span>
            )}
          </div>
          <div className={styles.policyControls}>
            {hasProject && (
              <Select
                className={styles.scopeSelect}
                aria-label={tx("Auto-memory policy scope")}
                value={effectivePolicyScope}
                disabled={busyKey === "auto"}
                options={[
                  { value: "user", label: tx("Global") },
                  { value: "workspace", label: tx("Workspace") },
                ]}
                onChange={setPolicyScope}
              />
            )}
            <Select
              aria-label={tx("Auto-memory mode")}
              value={catalog.autoMemory}
              disabled={busyKey === "auto"}
              options={AUTO_MEMORY_OPTIONS.map((o) => ({ value: o.value, label: tx(o.label) }))}
              onChange={(mode) => void runMutation("auto", () => backend.setAuto(effectivePolicyScope, null, mode))}
            />
          </div>
        </div>

        {catalog.providers.length > 0 && (
          <div className={styles.providerRow}>
            <div className={styles.providerChips}>
              {catalog.providers
                .filter((p) => p.supportsAutoControl)
                .map((p) => (
                  <span key={p.provider} className={styles.providerChip}>
                    <span className={clsx(page.statusDot, p.mode !== "off" && page.statusOn)} />
                    <span>{p.label}</span>
                    {p.noteCount > 0 && <span>· {p.noteCount}</span>}
                    {p.supportsReset && (p.noteCount > 0 || p.rolloutCount > 0) && backend.resetProvider && (
                      <button
                        type="button"
                        className={styles.resetInline}
                        disabled={busyKey === `reset:${p.provider}`}
                        onClick={() =>
                          void runMutation(`reset:${p.provider}`, () => backend.resetProvider!(p.provider))
                        }
                      >
                        <T>Reset</T>
                      </button>
                    )}
                  </span>
                ))}
            </div>
          </div>
        )}

        <div className={styles.syncToggleRow}>
          <span>
            <T>Share OpenIDEA memories (~/.agents/memory and .openidea/memory) via built-in MCP server</T>
          </span>
          <Toggle
            checked={catalog.crossAgentSync}
            disabled={busyKey === "sync" || (effectivePolicyScope === "workspace" && !hasTrustedProject)}
            aria-label={tx("Share OpenIDEA memories via built-in MCP server")}
            onChange={(on) => void runMutation("sync", () => backend.setCrossSync(effectivePolicyScope, on))}
          />
        </div>
      </div>

      <div className={page.topControls}>
        <div className={page.tabBar}>
          <Tabs
            variant="compact"
            aria-label={tx("Memory sources")}
            activeId={tab}
            onSelect={(id) => setTab(id as SourceTab)}
            items={[
              {
                id: "all",
                label: tx("All Sources"),
                text: tx("All Sources"),
                trailing: <span className={page.badge}>{catalog.entries.length}</span>,
              },
              {
                id: "instructions",
                label: tx("Instructions & Rules"),
                text: tx("Instructions & Rules"),
                trailing: <span className={page.badge}>{tabCount("instructions")}</span>,
              },
              {
                id: "auto",
                label: tx("Auto Memory"),
                text: tx("Auto Memory"),
                trailing: <span className={page.badge}>{tabCount("auto")}</span>,
              },
              {
                id: "workspace",
                label: tx("Workspace"),
                text: tx("Workspace"),
                trailing: <span className={page.badge}>{tabCount("workspace")}</span>,
              },
              {
                id: "user",
                label: tx("User"),
                text: tx("User"),
                trailing: <span className={page.badge}>{tabCount("user")}</span>,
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

        <div className={page.searchRow}>
          <SearchField
            className={page.search}
            value={query}
            onChange={setQuery}
            placeholder={tx("Type to search...")}
            aria-label={tx("Search memories")}
          />
          {backend.create && (
            <Button onClick={() => setCreateOpen(true)}>
              <T>Add Memory…</T>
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
        {grouped.map(([source, items]) => {
          const group = MEMORY_SOURCE_GROUPS[source];
          const isCollapsed = !!collapsed[source];
          return (
            <section key={source} className={page.section} aria-label={tx(group.label)}>
              <div className={page.sectionBar}>
                <button
                  type="button"
                  className={page.sectionToggle}
                  aria-expanded={!isCollapsed}
                  onClick={() => setCollapsed((prev) => ({ ...prev, [source]: !prev[source] }))}
                >
                  <Icon name={isCollapsed ? "chevron-right" : "chevron-down"} size={14} className={page.chevron} />
                  <span className={page.sectionTitle}>{tx(group.label)}</span>
                  <span className={page.badge}>{items.length}</span>
                  <span className={page.sectionHint}>{group.paths}</span>
                </button>
              </div>

              {!isCollapsed && (
                <div className={page.sectionBody} role="list">
                  {items.map((state) => (
                    <MemoryCard
                      key={state.entry.id}
                      state={state}
                      scope={scopeOf(state)}
                      hasProject={hasProject}
                      hasTrustedProject={hasTrustedProject}
                      busy={busyKey === state.entry.id}
                      isExpanded={!!expanded[state.entry.id]}
                      canPromote={!!backend.promote && hasTrustedProject && state.entry.kind === "autoNote"}
                      canDelete={!!backend.remove && state.entry.writable}
                      onToggleExpand={() =>
                        setExpanded((prev) => ({ ...prev, [state.entry.id]: !prev[state.entry.id] }))
                      }
                      onScopeChange={(scope) => setScopes((prev) => ({ ...prev, [state.entry.id]: scope }))}
                      onModeChange={(mode) =>
                        void runMutation(state.entry.id, () =>
                          backend.setMode(state.entry.id, scopeOf(state), mode, state.agents),
                        )
                      }
                      onOpenFile={() => openMemoryFile(state.entry.path)}
                      onPromote={() => setPromoting(state)}
                      onDelete={() => void runMutation(state.entry.id, () => backend.remove!(state.entry.id))}
                    />
                  ))}
                </div>
              )}
            </section>
          );
        })}

        {grouped.length === 0 && !error && (
          <div className={page.emptyBox}>
            <T>No instruction files, rules, or auto-memories found.</T>
          </div>
        )}
      </div>

      {createOpen && backend.create && (
        <CreateMemoryDialog
          backend={backend}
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
    </div>
  );
}

function MemoryCard({
  state,
  scope,
  hasProject,
  hasTrustedProject,
  busy,
  isExpanded,
  canPromote,
  canDelete,
  onToggleExpand,
  onScopeChange,
  onModeChange,
  onOpenFile,
  onPromote,
  onDelete,
}: {
  state: AgentMemoryState;
  scope: McpScope;
  hasProject: boolean;
  hasTrustedProject: boolean;
  busy: boolean;
  isExpanded: boolean;
  canPromote: boolean;
  canDelete: boolean;
  onToggleExpand: () => void;
  onScopeChange: (scope: McpScope) => void;
  onModeChange: (mode: AgentMemoryMode) => void;
  onOpenFile: () => void;
  onPromote: () => void;
  onDelete: () => void;
}) {
  const tx = useTx();
  const { entry } = state;
  const name = entry.title;
  const group = MEMORY_SOURCE_GROUPS[entry.source];
  const kindLabel = entry.kind === "autoNote" ? tx("Auto") : entry.kind === "rule" ? tx("Rule") : tx("Instruction");
  return (
    <div role="listitem" className={page.card}>
      <div className={clsx(page.cardHeader, styles.row)}>
        <button type="button" className={page.cardExpandBtn} aria-expanded={isExpanded} onClick={onToggleExpand}>
          <Icon name={isExpanded ? "chevron-down" : "chevron-right"} size={13} className={page.chevron} />
          <span className={styles.entryTitle}>{entry.title}</span>
          <span className={page.tag}>{kindLabel}</span>
          {(entry.paths?.length ?? 0) > 0 && <span className={page.tag}>paths</span>}
          {entry.description && (
            <span className={styles.subtitle} title={entry.description}>
              {entry.description}
            </span>
          )}
          <span className={page.tag}>~{entry.approxTokens}t</span>
          {state.origin === "workspace" && (
            <span className={page.tag}>
              <T>Workspace</T>
            </span>
          )}
          {state.origin === "trust" && (
            <span className={clsx(page.tag, page.tagWarning)}>
              <T>Untrusted workspace</T>
            </span>
          )}
          {(entry.warnings?.length ?? 0) > 0 && (
            <span className={clsx(page.tag, page.tagWarning)} title={entry.warnings?.join("; ")}>
              <T>Warning</T>
            </span>
          )}
        </button>
        <Select
          className={styles.modeSelect}
          variant="ghost"
          aria-label={tx`Mode for ${name}`}
          value={state.mode}
          disabled={busy || (state.origin === "trust" && !hasTrustedProject)}
          options={ENTRY_MODE_OPTIONS.map((o) => ({ value: o.value, label: tx(o.label) }))}
          onChange={onModeChange}
        />
      </div>

      {isExpanded && (
        <div className={page.cardDrawer}>
          <div className={page.metaGrid}>
            <span className={page.metaLabel}>
              <T>Mode applies to</T>
            </span>
            <span>
              <Select
                className={styles.scopeSelect}
                aria-label={tx`Scope for ${name}`}
                value={scope}
                disabled={busy}
                options={[
                  { value: "user", label: tx("Global") },
                  ...(hasProject ? [{ value: "workspace" as McpScope, label: tx("Workspace") }] : []),
                ]}
                onChange={onScopeChange}
              />
            </span>
            <span className={page.metaLabel}>
              <T>Path</T>
            </span>
            <span className={page.metaValue}>{entry.path}</span>
            {(entry.alsoIn?.length ?? 0) > 0 && (
              <>
                <span className={page.metaLabel}>
                  <T>Also linked in</T>
                </span>
                <span className={page.metaValue}>
                  {entry.alsoIn
                    ?.map((s) => `${tx(MEMORY_SOURCE_GROUPS[s].label)} (${MEMORY_SOURCE_GROUPS[s].paths})`)
                    .join(" · ")}
                </span>
              </>
            )}
            {(entry.paths?.length ?? 0) > 0 && (
              <>
                <span className={page.metaLabel}>
                  <T>Paths</T>
                </span>
                <span className={page.metaValue}>{entry.paths?.join(", ")}</span>
              </>
            )}
            {(entry.warnings?.length ?? 0) > 0 && (
              <>
                <span className={page.metaLabel}>
                  <T>Validation</T>
                </span>
                <span className={page.metaValue}>{entry.warnings?.join("; ")}</span>
              </>
            )}
          </div>

          {isDiscoveredMemorySource(entry.source) && group.agent && group.agent !== "claude" && (
            <span className={styles.hint}>
              <Icon name={providerIcon(group.agent)} size={12} />{" "}
              <T>
                This agent loads its own instruction files directly; Always additionally bridges the content to other
                agents.
              </T>
            </span>
          )}

          <div className={page.drawerFooter}>
            <div className={page.drawerButtons}>
              <Button size="small" onClick={onOpenFile}>
                <T>Open in Editor</T>
              </Button>
              <Button size="small" onClick={() => void revealInFileManager(entry.path)}>
                {tx(revealInFileManagerLabel())}
              </Button>
              {canPromote && (
                <Button size="small" onClick={onPromote}>
                  <T>Promote to Instructions…</T>
                </Button>
              )}
              {canDelete && (
                <Button size="small" disabled={busy} onClick={onDelete}>
                  <T>Delete</T>
                </Button>
              )}
            </div>
            <IconButton
              icon="copy"
              size="small"
              title={tx("Copy path")}
              aria-label={formatMessage(tx("Copy the path of {name}"), { name: entry.title })}
              onClick={() => void navigator.clipboard.writeText(entry.path)}
            />
          </div>
        </div>
      )}
    </div>
  );
}

function CreateMemoryDialog({
  backend,
  hasTrustedProject,
  onCreated,
  onClose,
}: {
  backend: MemoryBackend;
  hasTrustedProject: boolean;
  onCreated: (next: AgentMemoryCatalog) => void;
  onClose: () => void;
}) {
  const tx = useTx();
  const [scope, setScope] = useState<McpScope>(hasTrustedProject ? "workspace" : "user");
  const [target, setTarget] = useState<AgentMemoryCreateTarget>("sharedMemory");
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
      title="Add Memory"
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
                if (nextScope === "user" && target === "cursorRule") setTarget("sharedMemory");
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
                { value: "sharedMemory", label: tx("Shared Memory (.agents/memory)") },
                { value: "agentsMd", label: "AGENTS.md" },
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
          <div className={page.error} role="alert">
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
  const [target, setTarget] = useState<PromoteMemoryTarget>("agentsMd");
  const [heading, setHeading] = useState("");
  const [ruleName, setRuleName] = useState(() => state.entry.title.replace(/\.[^.]+$/, ""));
  const [pathsRaw, setPathsRaw] = useState("");
  const [removeSource, setRemoveSource] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    if (saving || !backend.promote) return;
    setSaving(true);
    setError(null);
    try {
      const paths = pathsRaw
        .split(",")
        .map((p) => p.trim())
        .filter(Boolean);
      const next = await backend.promote({
        sourceId: state.entry.id,
        target,
        ruleName: target === "sharedRule" ? ruleName.trim() || null : null,
        paths: target === "sharedRule" ? paths : [],
        heading: target === "agentsMd" ? heading.trim() || null : null,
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
      title="Promote Memory to Instructions"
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
            <T>Destination</T>
          </span>
          <Select
            aria-label={tx("Destination")}
            value={target}
            options={[
              { value: "agentsMd", label: "AGENTS.md" },
              { value: "sharedRule", label: tx("Shared Memory (.agents/memory)") },
            ]}
            onChange={setTarget}
          />
        </div>

        {target === "agentsMd" ? (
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
        ) : (
          <div className={styles.fieldRow}>
            <div className={styles.field}>
              <span className={styles.fieldLabel}>
                <T>Name</T>
              </span>
              <Input value={ruleName} onChange={(e) => setRuleName(e.target.value)} aria-label={tx("Name")} />
            </div>
            <div className={styles.field}>
              <span className={styles.fieldLabel}>
                <T>Paths</T>
              </span>
              <Input
                value={pathsRaw}
                onChange={(e) => setPathsRaw(e.target.value)}
                placeholder="src/**/*.tsx"
                aria-label={tx("Paths")}
              />
            </div>
          </div>
        )}

        {state.entry.writable && (
          <Checkbox
            checked={removeSource}
            onChange={setRemoveSource}
            label={tx("Remove original auto-memory note after promoting")}
          />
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
