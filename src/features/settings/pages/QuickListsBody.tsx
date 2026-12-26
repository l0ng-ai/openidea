/**
 * Settings › Appearance & Behavior › Quick Lists: create named popup menus of
 * frequently used actions that become bindable actions in Settings › Keymap.
 */
import { useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import clsx from "clsx";
import { useActions, type Action } from "@/platform/actions";
import { t, tx } from "@/platform/i18n";
import {
  defaultPreset,
  formatBinding,
  type Keymap,
  type KeymapSetting,
  PRESETS,
  resolveKeymapSetting,
} from "@/platform/keymap";
import {
  newQuickListId,
  overlayQuickListActions,
  QUICK_LIST_SEPARATOR,
  quickListActionId,
  quickListDisplayName,
  validateQuickLists,
  type QuickListValid,
} from "../quickLists";
import { Button, Dialog, fuzzyMatch, Icon, IconButton, Input, List, listNavigate, SearchField, T } from "@/ui";
import { Row, Section } from "../components/Form";
import { useSetting } from "../components/context";
import { activeDraft, resolveBindings, type CustomKeymaps } from "../keymap/model";
import { selectPage } from "../model/staging";
import { ListToolbar, moved } from "./ScopesBody";
import workflow from "./Workflow.module.css";
import styles from "./QuickLists.module.css";

/** A fresh display name not yet taken: `Quick List`, `Quick List 2`, … */
function freshQuickListName(taken: readonly string[]): string {
  const base = tx("Quick List");
  const lower = new Set(taken.map((n) => n.trim().toLowerCase()));
  for (let n = 1; ; n++) {
    const candidate = n === 1 ? base : `${base} ${n}`;
    if (!lower.has(candidate.toLowerCase())) return candidate;
  }
}

function AddActionDialog({
  actionMap,
  excludeId,
  onAdd,
  onClose,
}: {
  actionMap: ReadonlyMap<string, Action>;
  excludeId: string;
  onAdd: (actionId: string) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const listId = useId();

  const candidates = useMemo<Action[]>(() => {
    const all = [...actionMap.values()]
      .filter((a) => (!a.hidden || !!a.keymap) && a.id !== excludeId)
      .sort((a, b) => a.title.localeCompare(b.title));
    const q = query.trim();
    if (!q) return all;
    const lower = q.toLowerCase();
    const rank = (a: Action): number | null => {
      const title = a.title.toLowerCase();
      if (title === lower) return 0;
      if (title.startsWith(lower)) return 1;
      if (title.includes(lower)) return 2;
      if (fuzzyMatch(a.title, q)) return 3;
      if (
        a.id.toLowerCase().includes(lower) ||
        (a.category?.toLowerCase().includes(lower) ?? false) ||
        (a.keywords?.some((k) => k.toLowerCase().includes(lower)) ?? false)
      )
        return 4;
      return null;
    };
    return all
      .map((a) => ({ a, r: rank(a) }))
      .filter((x): x is { a: Action; r: number } => x.r !== null)
      .sort((x, y) => x.r - y.r || x.a.title.localeCompare(y.a.title))
      .map((x) => x.a);
  }, [actionMap, excludeId, query]);

  const index = candidates.length ? Math.min(active, candidates.length - 1) : -1;
  const chosen = index >= 0 ? candidates[index] : undefined;

  const onSearchKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "PageDown" || e.key === "PageUp") {
      e.preventDefault();
      const next = listNavigate(e.key, { items: candidates, active: index, wrap: false });
      if (next !== null) setActive(next);
      return;
    }
    if (e.key === "Enter" && chosen) {
      e.preventDefault();
      onAdd(chosen.id);
      return;
    }
    if (e.key !== "Escape" && e.key !== "Tab") e.stopPropagation();
  };

  return (
    <Dialog
      open
      title="Add Action"
      onClose={onClose}
      width={480}
      buttons={[
        { label: "OK", role: "default", disabled: !chosen, onClick: () => chosen && onAdd(chosen.id) },
        { label: t("common.cancel"), role: "cancel" },
      ]}
    >
      <div className={styles.picker}>
        <SearchField
          data-autofocus
          role="combobox"
          aria-expanded={true}
          aria-autocomplete="list"
          aria-controls={listId}
          aria-activedescendant={index >= 0 ? `${listId}-${index}` : undefined}
          value={query}
          onChange={(v) => {
            setQuery(v);
            setActive(0);
          }}
          onKeyDown={onSearchKeyDown}
          placeholder="Search actions"
          aria-label="Search actions"
        />
        <List
          id={listId}
          items={candidates}
          getKey={(a) => a.id}
          activeIndex={index}
          onActiveChange={setActive}
          focusable={false}
          onActivate={(a, _i, e) => {
            if (e.type !== "click" || e.detail > 1) onAdd(a.id);
          }}
          className={styles.pickerList}
          aria-label={tx("Actions")}
          empty={
            <div className={styles.empty}>
              <T>No matching actions</T>
            </div>
          }
          renderItem={(action) => (
            <div className={styles.actionRow}>
              <span className={styles.actionIcon} aria-hidden="true">
                {action.icon && <Icon name={action.icon} size={14} />}
              </span>
              <span className={styles.actionTitle}>{action.title}</span>
              {action.category && <span className={styles.actionCategory}>{action.category}</span>}
            </div>
          )}
        />
      </div>
    </Dialog>
  );
}

export function QuickListsEditor() {
  const [raw, setRaw] = useSetting<unknown>("quickLists", "global");
  const [keymapPresetRaw] = useSetting<KeymapSetting>("keymap", "global");
  const keymapPreset = resolveKeymapSetting(keymapPresetRaw);
  const [keymapOverrides] = useSetting<Keymap | undefined>("keymapOverrides", "global");
  const [customKeymapsRaw] = useSetting<CustomKeymaps | undefined>("customKeymaps", "global");
  const rawActionMap = useActions((s) => s.actions);

  const lists = useMemo(() => validateQuickLists(raw), [raw]);
  const actionMap = useMemo(() => overlayQuickListActions(rawActionMap, lists), [rawActionMap, lists]);
  const [selectedList, setSelectedList] = useState(0);
  const [selectedItem, setSelectedItem] = useState(0);
  const [addingAction, setAddingAction] = useState(false);

  const listIndex = lists.length ? Math.min(selectedList, lists.length - 1) : -1;
  const current = listIndex >= 0 ? lists[listIndex] : undefined;
  const actionIndex = current && current.actions.length ? Math.min(selectedItem, current.actions.length - 1) : -1;

  const nameId = useId();
  const descId = useId();
  const nameInput = useRef<HTMLInputElement>(null);
  const focusNewList = useRef(false);

  useLayoutEffect(() => {
    if (!focusNewList.current) return;
    focusNewList.current = false;
    nameInput.current?.focus();
    nameInput.current?.select();
  }, [lists.length]);

  const setLists = (next: QuickListValid[]) => setRaw(next);
  const updateCurrent = (patch: Partial<QuickListValid>) =>
    setLists(lists.map((l, i) => (i === listIndex ? { ...l, ...patch } : l)));

  const customs = useMemo(() => customKeymapsRaw ?? {}, [customKeymapsRaw]);
  const selectedKeymapId = PRESETS[keymapPreset] || customs[keymapPreset] ? keymapPreset : defaultPreset();
  const keymapDraft = useMemo(
    () => activeDraft(selectedKeymapId, keymapOverrides ?? {}, customs),
    [selectedKeymapId, keymapOverrides, customs],
  );
  const currentBindings = current ? resolveBindings(keymapDraft, quickListActionId(current.id)) : [];

  const trimmedNames = lists.map((l) => l.name.trim().toLowerCase());
  const currentTrimmed = current?.name.trim().toLowerCase() ?? "";
  const nameEmpty = !!current && !currentTrimmed;
  const nameClash = !!current && !!currentTrimmed && trimmedNames.filter((n) => n === currentTrimmed).length > 1;

  const insertEntry = (entry: string) => {
    if (!current) return;
    const at = actionIndex >= 0 ? actionIndex + 1 : current.actions.length;
    const next = [...current.actions];
    next.splice(at, 0, entry);
    updateCurrent({ actions: next });
    setSelectedItem(at);
  };

  const removeEntry = () => {
    if (!current || actionIndex < 0) return;
    updateCurrent({ actions: current.actions.filter((_, i) => i !== actionIndex) });
  };

  const moveEntry = (delta: -1 | 1) => {
    if (!current) return;
    const next = moved(current.actions, actionIndex, delta);
    if (!next) return;
    updateCurrent({ actions: next });
    setSelectedItem(actionIndex + delta);
  };

  return (
    <div className={styles.layout}>
      <div className={clsx(workflow.tableBox, styles.listsPane)}>
        <ListToolbar
          label="Quick lists"
          index={listIndex}
          count={lists.length}
          onAdd={() => {
            focusNewList.current = true;
            const next: QuickListValid = {
              id: newQuickListId(lists),
              name: freshQuickListName(lists.map((l) => l.name.trim())),
              description: "",
              actions: [],
            };
            setLists([...lists, next]);
            setSelectedList(lists.length);
            setSelectedItem(0);
          }}
          onRemove={() => {
            if (listIndex < 0) return;
            setLists(lists.filter((_, i) => i !== listIndex));
            setSelectedItem(0);
          }}
          onMove={(delta) => {
            const next = moved(lists, listIndex, delta);
            if (!next) return;
            setLists(next);
            setSelectedList(listIndex + delta);
          }}
        />
        <List
          aria-label={tx("Quick Lists")}
          className={styles.list}
          items={lists}
          activeIndex={listIndex}
          onActiveChange={(i) => {
            setSelectedList(i);
            setSelectedItem(0);
          }}
          getKey={(l) => l.id}
          renderItem={(l) => {
            const count = l.actions.filter((a) => a !== QUICK_LIST_SEPARATOR).length;
            const displayName = quickListDisplayName(l);
            return (
              <span className={styles.listRow} title={l.description ? `${displayName}\n${l.description}` : displayName}>
                <span className={styles.listName}>{displayName}</span>
                <span className={styles.listCount}>{count}</span>
              </span>
            );
          }}
          empty={
            <div className={styles.empty}>
              <T>No quick lists. Click + to add one.</T>
            </div>
          }
        />
      </div>

      {current ? (
        <div className={styles.detail}>
          <Section title="Quick List">
            <Row label="Display name" htmlFor={nameId}>
              <Input
                id={nameId}
                ref={nameInput}
                className={styles.input}
                value={current.name}
                invalid={nameEmpty || nameClash}
                onChange={(e) => updateCurrent({ name: e.target.value })}
              />
            </Row>
            {nameEmpty && (
              <p role="alert" className={workflow.error}>
                <T>Display name cannot be empty.</T>
              </p>
            )}
            {nameClash && (
              <p role="alert" className={workflow.error}>
                <T>Another quick list already has this name.</T>
              </p>
            )}
            <Row label="Description" htmlFor={descId}>
              <Input
                id={descId}
                className={styles.input}
                value={current.description}
                onChange={(e) => updateCurrent({ description: e.target.value })}
              />
            </Row>
          </Section>

          <Section title="Actions">
            <div className={clsx(workflow.tableBox, styles.actionsBox)}>
              <div className={workflow.toolbar} role="toolbar" aria-label={tx("Quick list actions")}>
                <IconButton icon="plus" title="Add Action…" size="small" onClick={() => setAddingAction(true)} />
                <IconButton icon="minus" title="Remove" size="small" disabled={actionIndex < 0} onClick={removeEntry} />
                <IconButton
                  icon="arrow-up"
                  title="Move Up"
                  size="small"
                  disabled={actionIndex <= 0}
                  onClick={() => moveEntry(-1)}
                />
                <IconButton
                  icon="arrow-down"
                  title="Move Down"
                  size="small"
                  disabled={actionIndex < 0 || actionIndex >= current.actions.length - 1}
                  onClick={() => moveEntry(1)}
                />
                <span className={styles.toolbarSpacer} />
                <Button size="small" variant="ghost" onClick={() => insertEntry(QUICK_LIST_SEPARATOR)}>
                  <T>Add Separator</T>
                </Button>
              </div>
              <List
                aria-label={tx("Quick list actions")}
                className={styles.list}
                items={current.actions}
                activeIndex={actionIndex}
                onActiveChange={setSelectedItem}
                getKey={(entry, i) => `${i}:${entry}`}
                renderItem={(entry) => {
                  if (entry === QUICK_LIST_SEPARATOR) {
                    return (
                      <span className={styles.separatorRow}>
                        <span className={styles.separatorLine} aria-hidden="true" />
                        <span>
                          <T>Separator</T>
                        </span>
                        <span className={styles.separatorLine} aria-hidden="true" />
                      </span>
                    );
                  }
                  const action = actionMap.get(entry);
                  const bindings = resolveBindings(keymapDraft, entry);
                  if (!action) {
                    return (
                      <span className={styles.actionRow}>
                        <span className={styles.actionIcon} aria-hidden="true" />
                        <span className={clsx(styles.actionTitle, styles.actionMissing)}>{entry}</span>
                        <span className={styles.actionCategory}>
                          <T>Unavailable</T>
                        </span>
                      </span>
                    );
                  }
                  return (
                    <span className={styles.actionRow}>
                      <span className={styles.actionIcon} aria-hidden="true">
                        {action.icon && <Icon name={action.icon} size={14} />}
                      </span>
                      <span className={styles.actionTitle}>{action.title}</span>
                      {action.category && <span className={styles.actionCategory}>{action.category}</span>}
                      {bindings[0] && <span className={styles.actionShortcut}>{formatBinding(bindings[0])}</span>}
                    </span>
                  );
                }}
                empty={
                  <div className={styles.empty}>
                    <T>No actions yet. Click + to add actions to this quick list.</T>
                  </div>
                }
              />
            </div>

            <div className={styles.keymapHint}>
              {currentBindings.length > 0 ? (
                <>
                  <span>
                    <T>Shortcut:</T>
                  </span>
                  <span className={styles.shortcutBadge}>
                    {currentBindings.map((b) => formatBinding(b)).join(", ")}
                  </span>
                </>
              ) : (
                <span>
                  <T>Assign a shortcut to open this quick list from anywhere.</T>
                </span>
              )}
              <button type="button" className={workflow.link} onClick={() => selectPage("keymap")}>
                <T>Configure in Keymap…</T>
              </button>
            </div>
          </Section>

          {addingAction && (
            <AddActionDialog
              actionMap={actionMap}
              excludeId={quickListActionId(current.id)}
              onAdd={(actionId) => {
                insertEntry(actionId);
                setAddingAction(false);
              }}
              onClose={() => setAddingAction(false)}
            />
          )}
        </div>
      ) : (
        <div className={styles.empty}>
          <T>
            Create a quick list to group frequently used actions into a popup menu and bind it to a shortcut in Keymap.
          </T>
        </div>
      )}
    </div>
  );
}
