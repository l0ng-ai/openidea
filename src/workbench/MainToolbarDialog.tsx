/** Customize Main Toolbar dialog: the entries of each side, reorderable, plus added actions. */
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import clsx from "clsx";
import { create } from "zustand";
import { useActions } from "@/platform/actions";
import { isAbsolutePath } from "@/platform/paths";
import { basename } from "@/platform/project";
import { useChromeIconSize } from "@/ui/density";
import { useT, useTx } from "@/platform/i18n";
import { open as openFile } from "@/platform/dialog";
import { Button, Dialog, Icon, IconButton, Input, List, listNavigate, SearchField, T, fuzzyMatch } from "@/ui";
import { useContributions } from "./contributions";
import {
  ACTION_PREFIX,
  editableToolbar,
  isActionEntry,
  isSeparatorEntry,
  newSeparator,
  NO_ICON,
  readIconFile,
  saveToolbar,
  defaultToolbar,
  entryAction,
  useEntryIcon,
  useMainToolbarSettings,
  widgetIcon,
  widgetLabel,
  widgetTitle,
  TOOLBAR_SIDES,
  type ToolbarIcons,
  type ToolbarLayout,
  type ToolbarSide,
} from "./mainToolbar";
import styles from "./MainToolbarDialog.module.css";

const useCustomize = create<{ open: boolean }>(() => ({ open: false }));
export const showCustomizeToolbar = () => useCustomize.setState({ open: true });

export function MainToolbarDialogHost() {
  const open = useCustomize((s) => s.open);
  return open ? <CustomizeDialog onClose={() => useCustomize.setState({ open: false })} /> : null;
}

type Side = ToolbarSide;

const SIDE_TITLES: Record<Side, string> = { left: "Left", center: "Center", right: "Right" };
const GROUP_LABELS: Record<Side, string> = { left: "Left group", center: "Center group", right: "Right group" };
const MOVE_TITLES: Record<Side, string> = { left: "Move to Left", center: "Move to Center", right: "Move to Right" };

/** Moves entry `index` of `side` to the end of the group `to`. */
export function moveToGroup(layout: ToolbarLayout, side: Side, index: number, to: Side): ToolbarLayout {
  const id = layout[side][index];
  if (id === undefined || to === side) return layout;
  return { ...layout, [side]: layout[side].filter((_, i) => i !== index), [to]: [...layout[to], id] };
}

function move(layout: ToolbarLayout, side: Side, index: number, delta: -1 | 1): ToolbarLayout {
  const list = [...layout[side]];
  const j = index + delta;
  if (j < 0 || j >= list.length) return layout;
  [list[index], list[j]] = [list[j]!, list[index]!];
  return { ...layout, [side]: list };
}

function remove(layout: ToolbarLayout, side: Side, index: number): ToolbarLayout {
  const id = layout[side][index];
  if (id === undefined) return layout;
  return {
    ...layout,
    [side]: layout[side].filter((_, i) => i !== index),
    hidden:
      isActionEntry(id) || isSeparatorEntry(id) || layout.hidden.includes(id) ? layout.hidden : [...layout.hidden, id],
  };
}

function CustomizeDialog({ onClose }: { onClose: () => void }) {
  const tx = useTx();
  const t = useT();
  const items = useContributions((s) => s.titleItems);
  const saved = useMainToolbarSettings();
  const [layout, setLayout] = useState<ToolbarLayout>(() => editableToolbar(saved, items.values()));
  const [sel, setSel] = useState<{ side: Side; index: number }>({ side: "left", index: 0 });
  const [icons, setIcons] = useState<ToolbarIcons>(() => ({ ...saved?.icons }));
  const [adding, setAdding] = useState(false);
  const [editingIcon, setEditingIcon] = useState<string>();
  const selected = layout[sel.side][sel.index];
  const actions = useActions((s) => s.actions);
  // Like IDEA's Edit Icon, only for an action that still exists.
  const selectedAction =
    selected !== undefined && isActionEntry(selected) && actions.has(entryAction(selected)) ? selected : undefined;
  const ownIcon = (id: string) => actions.get(entryAction(id))?.icon ?? NO_ICON;

  const apply = async () => {
    const entries = new Set(TOOLBAR_SIDES.flatMap((side) => layout[side]));
    await saveToolbar(layout, Object.fromEntries(Object.entries(icons).filter(([id]) => entries.has(id))));
    onClose();
  };
  const add = (id: string) => {
    const side = sel.side;
    const at = selected === undefined ? layout[side].length : sel.index + 1;
    const list = [...layout[side].filter((x) => x !== id)];
    list.splice(Math.min(at, list.length), 0, id);
    setLayout({ ...layout, [side]: list, hidden: layout.hidden.filter((x) => x !== id) });
    setSel({ side, index: list.indexOf(id) });
    setAdding(false);
  };

  return (
    <Dialog
      open
      title="Customize Main Toolbar"
      onClose={onClose}
      width={760}
      buttons={[
        { label: "OK", role: "default", onClick: () => void apply() },
        { label: t("common.cancel"), role: "cancel" },
      ]}
    >
      <div className={styles.body}>
        <div className={styles.toolbar} role="toolbar" aria-label={tx("Toolbar actions")}>
          <IconButton
            icon="plus"
            title="Add…"
            size="small"
            onClick={() => setAdding((v) => !v)}
            aria-expanded={adding}
          />
          <IconButton
            icon="edit"
            title="Edit Icon…"
            size="small"
            disabled={selectedAction === undefined}
            onClick={() => setEditingIcon(selectedAction)}
            aria-haspopup="dialog"
          />
          <IconButton
            icon="arrow-up"
            title="Move Up"
            size="small"
            disabled={sel.index <= 0 || selected === undefined}
            onClick={() => {
              setLayout(move(layout, sel.side, sel.index, -1));
              setSel({ ...sel, index: sel.index - 1 });
            }}
          />
          <IconButton
            icon="arrow-down"
            title="Move Down"
            size="small"
            disabled={selected === undefined || sel.index >= layout[sel.side].length - 1}
            onClick={() => {
              setLayout(move(layout, sel.side, sel.index, 1));
              setSel({ ...sel, index: sel.index + 1 });
            }}
          />
          {([-1, 1] as const).map((step) => {
            const to = TOOLBAR_SIDES[TOOLBAR_SIDES.indexOf(sel.side) + step];
            return (
              <IconButton
                key={step}
                icon={step < 0 ? "arrow-left" : "arrow-right"}
                title={MOVE_TITLES[to ?? (step < 0 ? "left" : "right")]}
                size="small"
                disabled={selected === undefined || !to}
                onClick={() => {
                  if (!to) return;
                  setLayout(moveToGroup(layout, sel.side, sel.index, to));
                  setSel({ side: to, index: layout[to].length });
                }}
              />
            );
          })}
          <span className={styles.separator} />
          <IconButton
            icon="minus"
            title="Remove"
            size="small"
            disabled={selected === undefined}
            onClick={() => {
              setLayout(remove(layout, sel.side, sel.index));
              setSel({ ...sel, index: Math.max(0, sel.index - 1) });
            }}
          />
          <IconButton
            icon="undo"
            title="Restore Defaults"
            size="small"
            onClick={() => {
              setLayout(defaultToolbar(items.values()));
              setIcons({});
              setSel({ side: "left", index: 0 });
            }}
          />
          <span className={styles.toolbarSpacer} />
          <Button size="small" variant="ghost" onClick={() => add(newSeparator(layout))}>
            <T>Add Separator</T>
          </Button>
        </div>
        {adding && (
          <AddPicker hidden={layout.hidden} present={TOOLBAR_SIDES.flatMap((side) => layout[side])} onPick={add} />
        )}
        <div className={styles.sides}>
          {TOOLBAR_SIDES.map((side) => (
            <section key={side} className={styles.side} aria-label={tx(SIDE_TITLES[side])}>
              <h3 className={styles.heading}>
                <T>{SIDE_TITLES[side]}</T>
              </h3>
              <List
                items={layout[side]}
                getKey={(id) => id}
                activeIndex={sel.side === side ? sel.index : -1}
                onActiveChange={(index) => setSel({ side, index })}
                autoFocus={side === "left"}
                className={styles.list}
                aria-label={tx(GROUP_LABELS[side])}
                empty={
                  <div className={styles.empty}>
                    <T>Empty</T>
                  </div>
                }
                renderItem={(id) =>
                  isSeparatorEntry(id) ? (
                    <div className={styles.row}>
                      <span className={styles.listSeparator} role="img" aria-label={tx("Separator")} />
                    </div>
                  ) : (
                    <div className={styles.row}>
                      <EntryIcon
                        choice={icons[id]}
                        fallback={isActionEntry(id) ? ownIcon(id) : widgetIcon(id, items)}
                      />
                      <span className={styles.rowLabel}>{widgetLabel(id, items, tx)}</span>
                    </div>
                  )
                }
              />
            </section>
          ))}
        </div>
      </div>
      {editingIcon !== undefined && (
        <ChooseIconDialog
          ownIcon={ownIcon(editingIcon)}
          current={icons[editingIcon]}
          usedFiles={Object.values(icons).filter(isAbsolutePath)}
          onClose={() => setEditingIcon(undefined)}
          onChoose={(choice) => {
            const entry = editingIcon;
            // As in IDEA, choosing the action's own icon resets it.
            const own = ownIcon(entry);
            setIcons(({ [entry]: _, ...rest }) => (choice === own ? rest : { ...rest, [entry]: choice }));
            setEditingIcon(undefined);
          }}
        />
      )}
    </Dialog>
  );
}

function EntryIcon({ choice, fallback }: { choice: string | undefined; fallback: string }) {
  return <Icon name={useEntryIcon(choice, fallback)} size={14} className={styles.rowIcon} />;
}

/** IDEA's common action icons, listed first in Choose Action Icon. */
const COMMON_ICONS: readonly (readonly [icon: string, label: string])[] = [
  [NO_ICON, "Default icon"],
  ["plus", "Add"],
  ["minus", "Remove"],
  ["edit", "Edit"],
  ["filter", "Filter"],
  ["search", "Find"],
  ["settings", "Gear plain"],
  ["list", "List files"],
  ["export", "Export"],
  ["general-import", "Import"],
];

type IconRow = { value: string; label: string; searchTerms: string[] } | { separator: string };
const isSeparator = (row: IconRow) => "separator" in row;
const SEPARATOR_HEIGHT = 9;

/**
 * IDEA's Choose Action Icon: its common icons, then the files in use and the other actions' icons,
 * or an SVG or PNG file. A choice is an icon name or a file path; the action's own icon resets it.
 */
function ChooseIconDialog({
  ownIcon,
  current,
  usedFiles,
  onChoose,
  onClose,
}: {
  ownIcon: string;
  current: string | undefined;
  usedFiles: readonly string[];
  onChoose: (choice: string) => void;
  onClose: () => void;
}) {
  const tx = useTx();
  const t = useT();
  const actions = useActions((s) => s.actions);
  const listId = useId();
  const iconSize = useChromeIconSize();
  const [query, setQuery] = useState("");
  const [browsed, setBrowsed] = useState<string[]>([]);
  const [chosen, setChosen] = useState(current ?? ownIcon);
  const [error, setError] = useState(false);
  // A file being read, for Browse… or to accept it; OK waits for it.
  const [reading, setReading] = useState(false);
  // The latest Browse… or accept; anything that changes the choice, or closing, makes an earlier one stale.
  const request = useRef(0);
  useEffect(
    () => () => {
      request.current++;
    },
    [],
  );
  const rows = useMemo((): IconRow[] => {
    const common = new Set(COMMON_ICONS.map(([icon]) => icon));
    const files = [...new Set([...browsed, ...usedFiles])].map((path) => {
      const label = basename(path);
      return { value: path, label, searchTerms: [label] };
    });
    // `close` draws as a close button in IconButton, not as the action's icon.
    common.add("close");
    const others = [...actions.values()]
      .filter((a) => a.icon && !common.has(a.icon) && (common.add(a.icon), true))
      .map((a) => ({
        value: a.icon!,
        label: a.title,
        searchTerms: a.keywords?.length ? [a.title, ...a.keywords] : [a.title],
      }))
      .sort((a, b) => a.label.localeCompare(b.label, undefined, { sensitivity: "base" }));
    const first = COMMON_ICONS.map(([value, raw]) => {
      const label = tx(raw);
      return { value, label, searchTerms: label === raw ? [label] : [label, raw] };
    });
    // Keep the current icon listed even when no other action offers it, so OK alone changes nothing.
    for (const keep of new Set([ownIcon, current ?? ownIcon]))
      if (!isAbsolutePath(keep) && ![...first, ...others].some((row) => row.value === keep))
        others.unshift({ value: keep, label: keep, searchTerms: [keep] });
    const q = query.trim();
    if (q) return [...first, ...files, ...others].filter((row) => row.searchTerms.some((term) => fuzzyMatch(term, q)));
    return [...first, { separator: "" }, ...files, ...others];
  }, [actions, browsed, usedFiles, query, current, ownIcon, tx]);
  const found = rows.findIndex((row) => !isSeparator(row) && row.value === chosen);
  const active = found >= 0 ? found : rows.findIndex((row) => !isSeparator(row));
  const activeRow = rows[active];
  /** Makes any read in flight stale. */
  const invalidate = () => {
    request.current++;
    setReading(false);
  };
  const choose = (value: string) => {
    invalidate();
    setError(false);
    setChosen(value);
  };
  /** Chooses `value`; a file only once it reads, since it may be gone or changed since it was picked. */
  const accept = async (value: string) => {
    if (!isAbsolutePath(value)) return onChoose(value);
    const id = ++request.current;
    setReading(true);
    const icon = await readIconFile(value, true);
    if (id !== request.current) return;
    setReading(false);
    if (icon) onChoose(value);
    else setError(true);
  };
  const acceptActive = () => {
    if (!reading && activeRow && !isSeparator(activeRow)) void accept(activeRow.value);
  };
  const browse = async () => {
    invalidate();
    const id = request.current;
    setError(false);
    const path = await openFile({
      title: tx("Browse Icon"),
      filters: [{ name: tx("Icon files"), extensions: ["svg", "png"] }],
    });
    if (typeof path !== "string" || id !== request.current) return;
    setReading(true);
    const icon = await readIconFile(path, true);
    if (id !== request.current) return;
    setReading(false);
    if (!icon) return setError(true);
    setBrowsed((list) => [path, ...list.filter((p) => p !== path)]);
    setQuery("");
    setChosen(path);
  };
  const onFilterKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "PageDown" || e.key === "PageUp") {
      e.preventDefault();
      const next = listNavigate(e.key, { items: rows, active, isSection: isSeparator, wrap: false });
      const row = next === null ? undefined : rows[next];
      if (row && !isSeparator(row)) choose(row.value);
      return;
    }
    if (e.key === "Enter") {
      e.preventDefault();
      // IDEA's shortcut for browsing an icon file.
      if (e.shiftKey) void browse();
      else acceptActive();
      return;
    }
    // Escape and Tab must reach the dialog (cancel, focus trap); every other key stays in the field.
    if (e.key !== "Escape" && e.key !== "Tab") e.stopPropagation();
  };
  return (
    <Dialog
      open
      title="Choose Action Icon"
      onClose={onClose}
      width={420}
      buttons={[
        { label: "OK", role: "default", disabled: !activeRow || reading, onClick: acceptActive },
        { label: t("common.cancel"), role: "cancel" },
      ]}
    >
      <div className={clsx(styles.picker, styles.iconPicker)}>
        <div className={styles.pickerBar}>
          <Input
            data-autofocus
            role="combobox"
            aria-expanded
            aria-controls={listId}
            aria-autocomplete="list"
            aria-activedescendant={active >= 0 ? `${listId}-${active}` : undefined}
            value={query}
            onChange={(e) => {
              invalidate();
              setQuery(e.target.value);
            }}
            onKeyDown={onFilterKeyDown}
            placeholder="Search icons"
            aria-label="Search icons"
          />
          <Button onClick={() => void browse()}>
            <T>Browse…</T>
          </Button>
        </div>
        {error && (
          <div role="alert" className={styles.error}>
            <T>Choose an SVG file of at most 16 KB or a PNG file of at most 47 KB.</T>
          </div>
        )}
        <List
          id={listId}
          items={rows}
          getKey={(row, i) => (isSeparator(row) ? `separator-${i}` : row.value)}
          isSection={isSeparator}
          sectionHeightOf={() => SEPARATOR_HEIGHT}
          renderSection={() => <span className={styles.listSeparator} role="separator" />}
          activeIndex={active}
          onActiveChange={(i) => {
            const row = rows[i];
            if (row && !isSeparator(row)) choose(row.value);
          }}
          focusable={false}
          // A click selects; a double click, like Enter and OK, accepts.
          onActivate={(row, _i, e) => {
            if (!isSeparator(row) && !reading && (e.type !== "click" || e.detail > 1)) void accept(row.value);
          }}
          className={styles.pickerList}
          aria-label={tx("Icons")}
          empty={
            <div className={styles.empty}>
              <T>Nothing matches the filter</T>
            </div>
          }
          renderItem={(row, state) =>
            isSeparator(row) ? null : (
              <div className={clsx(styles.row, state.active && styles.activeRow)}>
                <ChoiceIcon value={row.value} size={iconSize} />
                <span className={styles.rowLabel}>{row.label}</span>
              </div>
            )
          }
        />
      </div>
    </Dialog>
  );
}

/** A choice at the toolbar's own icon size, so what is chosen is what the toolbar shows. */
function ChoiceIcon({ value, size }: { value: string; size: number }) {
  return <Icon name={useEntryIcon(value, NO_ICON)} size={size} className={styles.rowIcon} />;
}

/** Removed widgets, then every visible action, filtered by the query. */
function AddPicker({ hidden, present, onPick }: { hidden: string[]; present: string[]; onPick: (id: string) => void }) {
  const tx = useTx();
  const items = useContributions((s) => s.titleItems);
  const actionMap = useActions((s) => s.actions);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const candidates = useMemo(() => {
    const widgetDetail = tx("Widget");
    const widgets = hidden.map((id) => {
      const raw = widgetTitle(id, items);
      const label = widgetLabel(id, items, tx);
      return {
        id,
        label,
        detail: widgetDetail,
        icon: widgetIcon(id, items),
        searchTerms: label === raw ? [label] : [label, raw],
      };
    });
    const asWidgets = new Set([...items.values()].map((i) => i.action));
    const actions = [...actionMap.values()]
      .filter((a) => !a.hidden && !asWidgets.has(a.id) && !present.includes(`${ACTION_PREFIX}${a.id}`))
      .map((a) => ({
        id: `${ACTION_PREFIX}${a.id}`,
        label: a.title,
        detail: a.category ?? "",
        icon: a.icon ?? NO_ICON,
        searchTerms: a.keywords?.length ? [a.title, ...a.keywords] : [a.title],
      }))
      .sort((a, b) => a.label.localeCompare(b.label));
    const all = [...widgets, ...actions];
    const q = query.trim();
    return q ? all.filter((c) => c.searchTerms.some((term) => fuzzyMatch(term, q))) : all;
  }, [hidden, present, items, actionMap, tx, query]);
  return (
    <div className={styles.picker}>
      <SearchField
        value={query}
        onChange={(v) => {
          setQuery(v);
          setActive(0);
        }}
        placeholder="Search actions"
        aria-label="Search actions"
        autoFocus
      />
      <List
        items={candidates}
        getKey={(c) => c.id}
        activeIndex={active}
        onActiveChange={setActive}
        onActivate={(c) => onPick(c.id)}
        className={styles.pickerList}
        aria-label={tx("Actions and widgets to add")}
        renderItem={(c, state) => (
          <div className={clsx(styles.row, state.active && styles.activeRow)}>
            <Icon name={c.icon} size={14} className={styles.rowIcon} />
            <span className={styles.rowLabel}>{c.label}</span>
            <span className={styles.rowDetail}>{c.detail}</span>
          </div>
        )}
      />
    </div>
  );
}
