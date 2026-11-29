/**
 * Per-session memory picker for the New Task and Session composers: shows cross-session
 * Auto-Memory control plus discovered instruction files, path-scoped rules, and learned
 * memory notes, lets the user override them for this session only, reset overrides, or
 * jump to Settings › Agents › Memory.
 */
import { useMemo } from "react";
import type { AgentMemoryCatalog, AgentMemoryOverrides, AutoMemoryMode } from "@/bindings";
import { formatMessage, useTx } from "@/platform/i18n";
import { Select, T } from "@/ui";
import { MEMORY_PAGE } from "./model";
import {
  MEMORY_SOURCE_GROUPS,
  memoryGroupTitle,
  defaultMemoryBackend,
  nextAutoMemoryOverride,
  nextMemoryEntryOverrides,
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
  PickerPill,
  PickerRow,
  PickerSessionPill,
  PickerToggle,
  SessionPicker,
} from "./SessionPicker";
import styles from "./MemoryPage.module.css";

export interface MemoryPickerProps {
  provider: string;
  overrides: AgentMemoryOverrides | null | undefined;
  onChange: (nextOverrides: AgentMemoryOverrides) => void;
  disabled?: boolean;
  busy?: boolean;
  openRequest?: number;
  hideTrigger?: boolean;
  backend?: MemoryBackend;
  testData?: {
    catalog: AgentMemoryCatalog;
  };
}

const AUTO_MEMORY_OPTIONS: ReadonlyArray<{ value: AutoMemoryMode; label: string }> = [
  { value: "inherit", label: "Inherit" },
  { value: "readWrite", label: "Read & Write" },
  { value: "readOnly", label: "Read Only" },
  { value: "off", label: "Off" },
];

export function MemoryPicker({
  provider,
  overrides,
  onChange,
  disabled = false,
  busy = false,
  openRequest = 0,
  hideTrigger = false,
  backend = defaultMemoryBackend,
  testData,
}: MemoryPickerProps) {
  const tx = useTx();
  useMemoryCatalogSync(!hideTrigger, backend);
  const storeCatalog = useMemoryCatalog((s) => s.catalog);
  const catalog = testData?.catalog ?? storeCatalog;

  const resolved = useMemo(() => resolveSessionMemory(catalog, provider, overrides), [catalog, provider, overrides]);

  const handleToggleItem = (item: Pick<SessionMemoryItem, "id" | "defaultMode">, nextEnabled: boolean) => {
    onChange(nextMemoryEntryOverrides(overrides, item, nextEnabled));
  };

  const handleAutoMemory = (nextMode: AutoMemoryMode) => {
    onChange(nextAutoMemoryOverride(overrides, resolved.defaultAutoMemory, nextMode));
  };

  return (
    <SessionPicker
      icon="history"
      brand="Memory"
      triggerTitles={{
        plain: tx("Memory ({active}/{total} active)"),
        withOverrides: tx("Memory ({active}/{total} active · {overrides} session overrides)"),
      }}
      triggerAriaLabel={tx("Memory")}
      popupTitle={tx("Session Memory")}
      settingsTitle={tx("Memory…")}
      settingsPage={MEMORY_PAGE}
      counts={{ active: resolved.activeCount, total: resolved.totalCount, overrides: resolved.overrideCount }}
      search={{ placeholder: tx("Filter memories…"), ariaLabel: tx("Filter memories"), shown: resolved.totalCount > 5 }}
      disabled={disabled}
      busy={busy}
      openRequest={openRequest}
      hideTrigger={hideTrigger}
      refresh={testData ? undefined : () => void refreshMemoryCatalog(backend)}
      onReset={() => onChange({ autoMemory: null, entries: {} })}
      footerNote={
        <>
          {resolved.activeTokens > 0 && (
            <span>{formatMessage(tx("~{tokens} tokens active"), { tokens: resolved.activeTokens })}</span>
          )}
          {!resolved.supportsAutoControl && (
            <span>
              <T>This agent manages its own memory. Set a file to Always in Settings to pass it to this agent.</T>
            </span>
          )}
        </>
      }
    >
      {(query) => {
        const q = query.trim().toLowerCase();
        const matchesQuery = (item: SessionMemoryItem) =>
          !q ||
          item.state.entry.title.toLowerCase().includes(q) ||
          item.state.entry.description.toLowerCase().includes(q) ||
          item.state.entry.path.toLowerCase().includes(q);
        const groups = resolved.groups
          .map((group) => ({ ...group, items: group.items.filter(matchesQuery) }))
          .filter((group) => group.items.length > 0);

        return (
          <>
            {resolved.supportsAutoControl && (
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
                  options={AUTO_MEMORY_OPTIONS.map((o) => ({ value: o.value, label: tx(o.label) }))}
                  onChange={handleAutoMemory}
                />
              </div>
            )}

            {groups.map((group) => (
              <MemoryGroupRows
                key={group.source}
                source={group.source}
                items={group.items}
                onToggle={handleToggleItem}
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
  onToggle,
}: {
  source: ResolvedSessionMemory["groups"][number]["source"];
  items: readonly SessionMemoryItem[];
  onToggle: (item: SessionMemoryItem, enabled: boolean) => void;
}) {
  const tx = useTx();
  const group = MEMORY_SOURCE_GROUPS[source];
  return (
    <>
      <PickerGroupLabel title={group.paths}>{memoryGroupTitle(source, tx)}</PickerGroupLabel>
      {items.map((item) => (
        <SessionMemoryRow key={item.id} item={item} onToggle={(on) => onToggle(item, on)} />
      ))}
    </>
  );
}

function SessionMemoryRow({ item, onToggle }: { item: SessionMemoryItem; onToggle: (enabled: boolean) => void }) {
  const tx = useTx();
  const { entry } = item.state;
  return (
    <PickerRow
      name={entry.title}
      pills={
        <>
          {entry.kind === "autoNote" && (
            <PickerPill>
              <T>Auto</T>
            </PickerPill>
          )}
          {(entry.paths?.length ?? 0) > 0 && <PickerPill>paths</PickerPill>}
          {item.overridden && <PickerSessionPill />}
        </>
      }
      sub={entry.description || undefined}
      subTitle={entry.paths?.length ? `${entry.description} · ${entry.paths.join(", ")}` : entry.description}
      controls={
        item.locked ? (
          <PickerPill>
            <T>Untrusted workspace</T>
          </PickerPill>
        ) : (
          <PickerToggle
            enabled={item.mode !== "off"}
            ariaLabel={formatMessage(tx("Enable {name} for this session"), { name: entry.title })}
            onChange={onToggle}
          />
        )
      }
    />
  );
}
