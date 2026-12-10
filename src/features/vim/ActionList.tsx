/** IdeaVim's `:actionlist [pattern]`: browse registered action IDs and mapped IDEA IDs. */
import { useEffect, useId, useMemo, useState, type KeyboardEvent, type MouseEvent } from "react";
import { create } from "zustand";
import { executeAction, useActions, type Action } from "@/platform/actions";
import { tx } from "@/platform/i18n";
import { IDEA_ACTIONS } from "@/platform/ideaActions";
import { effectiveBindings, formatBinding, useKeymap } from "@/platform/keymap";
import {
  Dialog,
  Kbd,
  List,
  SearchField,
  T,
  copyText,
  listNavigate,
  showContextMenu,
  type DialogButton,
  type MenuItem,
} from "@/ui";
import { showStatusInfo } from "@/workbench/contributions";
import styles from "./ActionList.module.css";

const ROW_HEIGHT = 44;

export interface VimActionEntry {
  id: string;
  ideaIds: readonly string[];
  title: string;
  category: string;
  shortcuts: readonly string[];
}

const IDEA_IDS_BY_ACTION: ReadonlyMap<string, readonly string[]> = (() => {
  const map = new Map<string, string[]>();
  for (const [ideaId, id] of Object.entries(IDEA_ACTIONS)) {
    const list = map.get(id) ?? [];
    list.push(ideaId);
    map.set(id, list);
  }
  for (const list of map.values()) list.sort((a, b) => a.localeCompare(b));
  return map;
})();

export const useVimActionList = create<{ open: boolean; query: string; nonce: number }>(() => ({
  open: false,
  query: "",
  nonce: 0,
}));

export function showVimActionList(query = "") {
  useVimActionList.setState((s) => ({ open: true, query, nonce: s.nonce + 1 }));
}

export function closeVimActionList() {
  useVimActionList.setState({ open: false });
}

/**
 * All user-facing actions sorted by OpenIDEA id, paired with any mapped IDEA
 * action ids and active shortcuts, filtered case-insensitively by whitespace-separated terms.
 */
export function vimActionEntries(
  actions: ReadonlyMap<string, Action>,
  bindings: ReadonlyArray<[string, string]>,
  filter = "",
): VimActionEntry[] {
  const byId = new Map<string, string[]>();
  for (const [binding, id] of bindings) {
    const list = byId.get(id) ?? [];
    if (!list.includes(binding)) list.push(binding);
    byId.set(id, list);
  }
  const terms = filter.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const entries: VimActionEntry[] = [];
  for (const action of actions.values()) {
    if (action.hidden && !action.keymap) continue;
    const ideaIds = IDEA_IDS_BY_ACTION.get(action.id) ?? [];
    const rawKeys = byId.get(action.id) ?? [];
    const shortcuts = rawKeys.map((k) => formatBinding(k));
    const category = action.category ?? "";
    if (terms.length) {
      const hay = [action.id, ...ideaIds, action.title, category, ...(action.keywords ?? []), ...shortcuts, ...rawKeys]
        .join(" ")
        .toLowerCase();
      if (terms.some((term) => !hay.includes(term))) continue;
    }
    entries.push({ id: action.id, ideaIds, title: action.title, category, shortcuts });
  }
  entries.sort((a, b) => a.id.localeCompare(b.id));
  return entries;
}

export function VimActionListOverlay() {
  const { open, query, nonce } = useVimActionList();
  if (!open) return null;
  return <VimActionListDialog initialQuery={query} requestKey={nonce} onClose={closeVimActionList} />;
}

function VimActionListDialog({
  initialQuery,
  requestKey,
  onClose,
}: {
  initialQuery: string;
  requestKey: number;
  onClose: () => void;
}) {
  const listId = useId();
  const actions = useActions((s) => s.actions);
  const keymap = useKeymap();
  const [query, setQuery] = useState(initialQuery);
  const [active, setActive] = useState(0);
  const [copied, setCopied] = useState<string | null>(null);

  useEffect(() => {
    setQuery(initialQuery);
    setActive(0);
  }, [initialQuery, requestKey]);

  const entries = useMemo(
    () => vimActionEntries(actions, effectiveBindings(), query),
    // `keymap` triggers recomputation of `effectiveBindings()`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [actions, keymap, query],
  );
  const selected = entries.length ? Math.max(0, Math.min(active, entries.length - 1)) : -1;
  const activeEntry = selected >= 0 ? entries[selected] : undefined;

  const copyId = (text: string) => {
    void copyText(text);
    setCopied(text);
    showStatusInfo(tx`Copied ${text}`);
  };

  const runEntry = (entry: VimActionEntry) => {
    onClose();
    setTimeout(() => void executeAction(entry.id), 0);
  };

  const onSearchKeyDown = (event: KeyboardEvent) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Enter") {
      event.preventDefault();
      if (activeEntry) copyId(activeEntry.id);
      return;
    }
    if (event.key === "Home" || event.key === "End") return;
    const next = listNavigate(event.key, { items: entries, active: selected, wrap: true, pageSize: 10 });
    if (next === null) return;
    event.preventDefault();
    setActive(next);
  };

  const onRowContextMenu = (entry: VimActionEntry, index: number, event: MouseEvent) => {
    event.preventDefault();
    setActive(index);
    const items: MenuItem[] = [{ id: "copy-id", label: "Copy Action ID", icon: "copy", run: () => copyId(entry.id) }];
    if (entry.ideaIds.length) {
      items.push({
        id: "copy-idea-id",
        label: "Copy IDEA Action ID",
        icon: "copy",
        run: () => copyId(entry.ideaIds[0]!),
      });
    }
    items.push({ kind: "separator" }, { id: "run", label: "Run Action", icon: "run", run: () => runEntry(entry) });
    showContextMenu(event, items);
  };

  const count = entries.length;
  const countLabel = count === 1 ? tx`${count} matching action` : tx`${count} matching actions`;
  const buttons: DialogButton[] = [
    { label: "Run Action", disabled: !activeEntry, onClick: () => activeEntry && runEntry(activeEntry) },
    { label: "Copy ID", role: "default", disabled: !activeEntry, onClick: () => activeEntry && copyId(activeEntry.id) },
    { label: "Close", role: "cancel" },
  ];

  const text = copied;
  const footerStart = (
    <span className={styles.hint}>{text ? tx`Copied ${text}` : <T>Press Enter to copy action ID</T>}</span>
  );

  return (
    <Dialog
      open
      onClose={onClose}
      title="Vim Action List"
      width={680}
      position="top"
      buttons={buttons}
      footerStart={footerStart}
    >
      <div className={styles.dialog}>
        <div className={styles.bar}>
          <SearchField
            data-autofocus=""
            role="combobox"
            aria-expanded
            aria-controls={listId}
            aria-autocomplete="list"
            aria-activedescendant={selected >= 0 ? `${listId}-${selected}` : undefined}
            value={query}
            onChange={(value) => {
              setQuery(value);
              setActive(0);
              setCopied(null);
            }}
            onKeyDown={onSearchKeyDown}
            placeholder="Filter by action ID, IDEA ID, name, or shortcut"
            aria-label="Filter by action ID, IDEA ID, name, or shortcut"
            clearable
            className={styles.search}
          />
          <span className={styles.count}>{countLabel}</span>
        </div>
        <div className={styles.results}>
          <List
            id={listId}
            items={entries}
            getKey={(entry) => entry.id}
            activeIndex={selected}
            onActiveChange={setActive}
            onActivate={(entry) => copyId(entry.id)}
            onContextMenu={onRowContextMenu}
            focusable={false}
            rowHeight={ROW_HEIGHT}
            aria-label={tx("Vim Action List")}
            empty={<T>No matching actions</T>}
            className={styles.list}
            renderItem={(entry) => {
              const ideaText = entry.ideaIds.join(", ");
              const tooltip = [entry.id, ideaText && `IDEA: ${ideaText}`, entry.title].filter(Boolean).join("\n");
              return (
                <span className={styles.row} title={tooltip}>
                  <span className={styles.top}>
                    <span className={styles.ids}>
                      <span className={styles.actionId}>{entry.id}</span>
                      {ideaText && <span className={styles.ideaIds}>{ideaText}</span>}
                    </span>
                    {entry.shortcuts.length > 0 && (
                      <span className={styles.shortcuts}>
                        {entry.shortcuts.map((s) => (
                          <Kbd key={`${entry.id}:${s}`}>{s}</Kbd>
                        ))}
                      </span>
                    )}
                  </span>
                  <span className={styles.meta}>
                    <span className={styles.title}>{entry.title}</span>
                    {entry.category && <span className={styles.category}>· {entry.category}</span>}
                  </span>
                </span>
              );
            }}
          />
        </div>
      </div>
    </Dialog>
  );
}
