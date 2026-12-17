/**
 * Per-session memory inspector & auto-memory override for New Task, Session, and Automation
 * composers: shows the instruction files, path-scoped rules, and learned auto-memory notes
 * natively loaded by the selected agent (with one-click open), plus a per-session Auto-Memory
 * selector only for native drivers that enforce it (Claude Code, Codex).
 */
import { useMemo } from "react";
import type { AgentMemoryCatalog, AgentMemoryOverrides, AutoMemoryMode } from "@/bindings";
import { formatMessage, useTx } from "@/platform/i18n";
import { Select, T } from "@/ui";
import { editorService } from "@/workbench/contributions";
import { MEMORY_PAGE } from "./model";
import {
  MEMORY_SOURCE_GROUPS,
  autoMemoryModeLabel,
  defaultMemoryBackend,
  memoryGroupTitle,
  nextAutoMemoryOverride,
  refreshMemoryCatalog,
  resolveSessionMemory,
  useMemoryCatalog,
  useMemoryCatalogSync,
  type MemoryBackend,
  type ResolvedSessionMemory,
  type SessionMemoryItem,
} from "./memoryModel";
import {
  PickerEmpty,
  PickerGroupLabel,
  PickerInlineLink,
  PickerPill,
  PickerRow,
  PickerSessionPill,
  SessionPicker,
  type PickerAnchor,
} from "./SessionPicker";
import styles from "./MemoryPage.module.css";

export interface MemoryPickerProps {
  provider: string;
  overrides: AgentMemoryOverrides | null | undefined;
  /** Optional Level 0 observed read/write counts per canonical file path. */
  usageByPath?: ReadonlyMap<string, { reads: number; writes: number }>;
  onChange: (nextOverrides: AgentMemoryOverrides) => void;
  disabled?: boolean;
  busy?: boolean;
  openRequest?: number;
  externalAnchor?: PickerAnchor;
  backend?: MemoryBackend;
  onOpenFile?: (filePath: string) => void;
  testData?: {
    catalog: AgentMemoryCatalog;
  };
}

export function MemoryPicker({
  provider,
  overrides,
  usageByPath,
  onChange,
  disabled = false,
  busy = false,
  openRequest = 0,
  externalAnchor,
  backend = defaultMemoryBackend,
  onOpenFile,
  testData,
}: MemoryPickerProps) {
  const tx = useTx();
  useMemoryCatalogSync(!externalAnchor, backend);
  const storeCatalog = useMemoryCatalog((s) => s.catalog);
  const catalog = testData?.catalog ?? storeCatalog;

  const resolved = useMemo(() => resolveSessionMemory(catalog, provider, overrides), [catalog, provider, overrides]);

  const handleAutoMemory = (nextMode: AutoMemoryMode) => {
    onChange(nextAutoMemoryOverride(resolved.defaultAutoMemory, nextMode));
  };

  const openFile = (filePath: string, close: () => void) => {
    close();
    if (onOpenFile) {
      onOpenFile(filePath);
    } else {
      void editorService().openFile(filePath, { focus: true });
    }
  };

  const footerLead = resolved.supportsSessionAutoControl ? (
    busy ? (
      <T>Changes apply on the next message.</T>
    ) : (
      <T>Auto-memory override applies to this session only.</T>
    )
  ) : (
    <T>Instruction files are loaded directly by this agent.</T>
  );

  return (
    <SessionPicker
      icon="memory"
      brand="Memory"
      triggerTitles={{
        plain: tx("Memory ({total} files)"),
        withOverrides: tx("Memory ({total} files · auto-memory overridden)"),
      }}
      triggerAriaLabel={tx("Memory")}
      popupTitle={tx("Session Memory")}
      settingsTitle={tx("Memory…")}
      settingsPage={MEMORY_PAGE}
      counts={{ active: resolved.totalCount, total: resolved.totalCount, overrides: resolved.overrideCount }}
      search={{ placeholder: tx("Filter memories…"), ariaLabel: tx("Filter memories"), shown: resolved.totalCount > 5 }}
      disabled={disabled}
      busy={busy}
      openRequest={openRequest}
      externalAnchor={externalAnchor}
      refresh={testData ? undefined : () => void refreshMemoryCatalog(backend)}
      onReset={() => onChange({ autoMemory: null })}
      footerLead={footerLead}
      footerNote={
        <>
          {resolved.approxTokens > 0 && (
            <span>{formatMessage(tx("~{tokens} tokens"), { tokens: resolved.approxTokens })}</span>
          )}
          {resolved.nativeConfigOnly && (
            <span>
              <T>Configure Hermes auto-memory in Settings › Agents › Rules & Memory.</T>
            </span>
          )}
        </>
      }
    >
      {(query, controls) => {
        const q = query.trim().toLowerCase();
        const matchesQuery = (item: SessionMemoryItem) =>
          !q ||
          item.entry.title.toLowerCase().includes(q) ||
          item.entry.description.toLowerCase().includes(q) ||
          item.entry.path.toLowerCase().includes(q);
        const groups = resolved.groups
          .map((group) => ({ ...group, items: group.items.filter(matchesQuery) }))
          .filter((group) => group.items.length > 0);

        return (
          <>
            {resolved.supportsSessionAutoControl && (
              <div className={styles.autoRow}>
                <div className={styles.autoInfo}>
                  <span className={styles.autoTitle}>
                    <T>Auto Memory</T>
                    {resolved.autoMemoryOverridden && <PickerSessionPill />}
                  </span>
                  <span className={styles.autoSub}>
                    <T>Cross-session learning for this task</T>
                  </span>
                </div>
                <Select
                  aria-label={tx("Session auto-memory mode")}
                  value={resolved.autoMemory}
                  options={resolved.supportedModes.map((mode) => ({
                    value: mode,
                    label: autoMemoryModeLabel(mode, resolved.supportedModes, tx),
                  }))}
                  onChange={handleAutoMemory}
                />
              </div>
            )}

            {groups.map((group) => (
              <MemoryGroupRows
                key={group.source}
                source={group.source}
                items={group.items}
                usageByPath={usageByPath}
                onOpen={(path) => openFile(path, controls.close)}
              />
            ))}

            {groups.length === 0 && (
              <PickerEmpty>
                {resolved.totalCount === 0 ? <T>No memory files found.</T> : <T>No matching memories.</T>}
              </PickerEmpty>
            )}
          </>
        );
      }}
    </SessionPicker>
  );
}

function MemoryGroupRows({
  source,
  items,
  usageByPath,
  onOpen,
}: {
  source: ResolvedSessionMemory["groups"][number]["source"];
  items: readonly SessionMemoryItem[];
  usageByPath?: ReadonlyMap<string, { reads: number; writes: number }>;
  onOpen: (filePath: string) => void;
}) {
  const tx = useTx();
  const group = MEMORY_SOURCE_GROUPS[source];
  return (
    <>
      <PickerGroupLabel title={group.paths}>{memoryGroupTitle(source, tx)}</PickerGroupLabel>
      {items.map((item) => {
        const norm = item.entry.path.replace(/\\/g, "/");
        return (
          <SessionMemoryRow
            key={item.id}
            item={item}
            usage={usageByPath?.get(norm)}
            showLoaded={!!usageByPath}
            onOpen={() => onOpen(item.entry.path)}
          />
        );
      })}
    </>
  );
}

function SessionMemoryRow({
  item,
  usage,
  showLoaded,
  onOpen,
}: {
  item: SessionMemoryItem;
  usage?: { reads: number; writes: number };
  showLoaded?: boolean;
  onOpen: () => void;
}) {
  const tx = useTx();
  const { entry } = item;
  const ops = (usage?.reads ?? 0) + (usage?.writes ?? 0);
  return (
    <PickerRow
      name={entry.title}
      pills={
        <>
          {ops > 0 ? (
            <PickerPill>{usage?.writes ? <T>Read + Write</T> : <T>Read</T>}</PickerPill>
          ) : (
            showLoaded &&
            entry.kind === "instruction" && (
              <PickerPill>
                <T>Loaded</T>
              </PickerPill>
            )
          )}
          {entry.kind === "autoNote" && (
            <PickerPill>
              <T>Auto</T>
            </PickerPill>
          )}
          {(entry.paths?.length ?? 0) > 0 && (
            <PickerPill>
              <T>Paths</T>
            </PickerPill>
          )}
        </>
      }
      sub={entry.description || undefined}
      subTitle={entry.paths?.length ? `${entry.description} · ${entry.paths.join(", ")}` : entry.description}
      controls={
        item.untrusted ? (
          <PickerPill>
            <T>Untrusted workspace</T>
          </PickerPill>
        ) : (
          <PickerInlineLink title={formatMessage(tx("Open {file}"), { file: entry.path })} onClick={onOpen}>
            <T>Open</T>
          </PickerInlineLink>
        )
      }
    />
  );
}
