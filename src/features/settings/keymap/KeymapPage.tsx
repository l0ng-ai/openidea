/**
 * Keymap page (IDEA layout): keymap selector with a gear menu (Duplicate… /
 * Import IntelliJ IDEA Keymap… / Rename… / Restore Defaults / Delete), search by name or by recorded shortcut,
 * and the action tree grouped as Main Menu › File…Help, Editor Actions, Tool
 * Windows, Other, Plugins. Enter / double-click opens the context menu to add,
 * remove or reset shortcuts and abbreviations. Edits are staged as the `keymap`,
 * `keymapOverrides` (bundled keymaps), `customKeymaps` (user keymaps) and
 * `actionAbbreviations` settings, global scope.
 */
import { useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import clsx from "clsx";
import { useFormFactor } from "@/platform/formFactor";
import { abbreviationMatches, type ActionAbbreviations } from "@/platform/actionAbbreviations";
import { useActions, type Action } from "@/platform/actions";
import {
  defaultPreset,
  formatBinding,
  keymapSettingForOs,
  type Keymap,
  type KeymapSetting,
  PRESET_TITLES,
  PRESETS,
  resolveKeymapSetting,
} from "@/platform/keymap";
import { shortcutParent } from "@/platform/keymaps/shortcutInheritance";
import { readDesktopText, writeDesktopText } from "@/platform/desktopFiles";
import { overlayQuickListActions } from "../quickLists";
import { notifications } from "@/workbench/contributions";
import { ask, confirm, showError } from "@/workbench/messages";
import {
  HighlightedText,
  Icon,
  IconButton,
  Kbd,
  SearchField,
  Select,
  Tree,
  showContextMenu,
  wordMatch,
  type MenuItem,
  type SelectOption,
  type TreeHandle,
  T,
} from "@/ui";
import { useSetting } from "../components/context";
import { useSettingsDialog } from "../model/staging";
import { SearchLabel } from "../components/Form";
import {
  activeDraft,
  addAbbreviation,
  addBinding,
  bindingMatches,
  copyName,
  deleteKeymap,
  duplicateKeymap,
  isModified,
  isKeymapAction,
  keymapName,
  keymapSearchLabels,
  parseShortcutQuery,
  shortcutQueryMatches,
  removeAbbreviation,
  removeBinding,
  removeConflicts,
  renameKeymap,
  resetBindings,
  resolveBindings,
  switchPreset,
  validateKeymapName,
  withBindings,
  withCustomOverrides,
  type CustomKeymaps,
  type KeymapDraft,
} from "./model";
import { groupIcon, groupPath, groupRank } from "./groups";
import { AbbreviationDialog, KeymapNameDialog } from "./KeymapDialogs";
import { parseIdeaKeymap } from "@/platform/ideaKeymap";
import { RecordShortcutDialog } from "./RecordShortcutDialog";
import { StrokeRecorder } from "./StrokeRecorder";
import styles from "./Keymap.module.css";
import { tx, txPart } from "@/platform/i18n";

type KNode =
  | { kind: "group"; key: string; name: string; path: string[]; children: KNode[] }
  | {
      kind: "action";
      key: string;
      action: Action;
      bindings: string[];
      abbreviations: string[];
      modified: boolean;
      hits: number[] | null;
    };

type GroupNode = Extract<KNode, { kind: "group" }>;

export { keymapSearchLabels };

const groupKey = (path: readonly string[]) => `grp:${path.join("/")}`;

/**
 * The JSON written by "Export Keymap as JSON…": the keymap's name, the preset
 * it is based on, and every configurable action's resolved bindings, so the
 * mapping can be read or compared to IDEA offline.
 */
export function keymapJson(name: string, basedOn: string, actions: readonly Action[], draft: KeymapDraft): string {
  const bindings: Keymap = {};
  for (const action of actions) {
    if (!isKeymapAction(action, draft)) continue;
    const keys = resolveBindings(draft, action.id);
    if (keys.length) bindings[action.id] = keys;
  }
  return JSON.stringify({ name, basedOn, actions: bindings }, null, 2);
}

function sortGroup(g: GroupNode): void {
  const actions = g.children.filter((c) => c.kind === "action");
  const groups = g.children.filter((c): c is GroupNode => c.kind === "group");
  actions.sort((x, y) =>
    x.kind === "action" && y.kind === "action" ? x.action.title.localeCompare(y.action.title) : 0,
  );
  groups.sort((x, y) => groupRank(g.path, x.name) - groupRank(g.path, y.name) || x.name.localeCompare(y.name));
  groups.forEach(sortGroup);
  // Like a menu: the group's own actions, then its submenus.
  g.children = [...actions, ...groups];
}

/** Groups actions into IDEA's keymap tree, applying the name / shortcut / abbreviation filters. Empty groups are dropped. */
export function buildKeymapTree(
  actions: readonly Action[],
  draft: KeymapDraft,
  query: string,
  shortcut: string,
  abbreviations: ActionAbbreviations = {},
): KNode[] {
  const root: GroupNode = { kind: "group", key: "", name: "", path: [], children: [] };
  const groups = new Map<string, GroupNode>();
  const groupAt = (path: string[]): GroupNode => {
    let parent = root;
    for (let i = 1; i <= path.length; i++) {
      const sub = path.slice(0, i);
      const key = groupKey(sub);
      let g = groups.get(key);
      if (!g) {
        g = { kind: "group", key, name: sub[i - 1]!, path: sub, children: [] };
        groups.set(key, g);
        parent.children.push(g);
      }
      parent = g;
    }
    return parent;
  };
  const q = query.toLowerCase();
  const typedShortcut = query ? parseShortcutQuery(query) : null;
  for (const action of actions) {
    const bindings = resolveBindings(draft, action.id);
    if (!isKeymapAction(action, draft)) continue;
    let hits: number[] | null = null;
    if (query) {
      hits = wordMatch(action.title, query);
      if (!hits) {
        const other =
          action.id.toLowerCase().includes(q) ||
          (action.keywords ?? []).some((k) => k.toLowerCase().includes(q)) ||
          abbreviationMatches(abbreviations[action.id], query) ||
          (!!typedShortcut && shortcutQueryMatches(bindings, typedShortcut));
        if (!other) continue;
        hits = [];
      }
    }
    if (shortcut && !bindingMatches(bindings, shortcut)) continue;
    groupAt(groupPath(action)).children.push({
      kind: "action",
      key: action.id,
      action,
      bindings,
      abbreviations: abbreviations[action.id] ?? [],
      modified: isModified(draft, action.id),
      hits,
    });
  }
  sortGroup(root);
  return root.children;
}

/** Keys of every group node (for Expand All). */
function groupKeys(nodes: readonly KNode[], out: string[] = []): string[] {
  for (const n of nodes) {
    if (n.kind !== "group") continue;
    out.push(n.key);
    groupKeys(n.children, out);
  }
  return out;
}

type NameDialog = { mode: "duplicate" | "rename"; initial: string } | null;

export function KeymapPage() {
  const phone = useFormFactor((s) => s.formFactor === "phone");
  const [selectedRaw, setSelectedRaw] = useSetting<KeymapSetting>("keymap", "global");
  // The active keymap belongs to this OS (#14083): its entry, a plain legacy id, or the default.
  const selected = resolveKeymapSetting(selectedRaw);
  /** Selecting a keymap writes only this OS's entry; other OSes keep theirs. */
  const selectRaw = (id: string) => setSelectedRaw(keymapSettingForOs(selectedRaw, id));
  const [overrides, setOverrides] = useSetting<Keymap>("keymapOverrides", "global");
  const [customsRaw, setCustoms] = useSetting<CustomKeymaps | undefined>("customKeymaps", "global");
  const [rawAbbreviations, setAbbreviations] = useSetting<ActionAbbreviations | undefined>(
    "actionAbbreviations",
    "global",
  );
  const [stagedQuickListsRaw] = useSetting<unknown>("quickLists", "global");
  const customs = useMemo(() => customsRaw ?? {}, [customsRaw]);
  const abbreviations = useMemo(() => rawAbbreviations ?? {}, [rawAbbreviations]);
  const isCustom = !PRESETS[selected] && !!customs[selected];
  const selectedId = isCustom || PRESETS[selected] ? selected : defaultPreset();
  const draft = useMemo(() => activeDraft(selectedId, overrides ?? {}, customs), [selectedId, overrides, customs]);
  const actionMap = useActions((s) => s.actions);
  const effectiveActionMap = useMemo(
    () => overlayQuickListActions(actionMap, stagedQuickListsRaw),
    [actionMap, stagedQuickListsRaw],
  );
  const actions = useMemo(() => [...effectiveActionMap.values()], [effectiveActionMap]);

  const [query, setQuery] = useState("");
  // A Settings search that landed here by action name filters the action tree too.
  const settingsQuery = useSettingsDialog((s) => s.query).trim();
  const [seenSettingsQuery, setSeenSettingsQuery] = useState<string | null>(null);
  if (seenSettingsQuery !== settingsQuery) {
    setSeenSettingsQuery(settingsQuery);
    const q = settingsQuery.toLowerCase();
    if (q && keymapSearchLabels().some((t) => t.toLowerCase().includes(q))) setQuery(settingsQuery);
    else if (!q) setQuery("");
  }
  const [byShortcut, setByShortcut] = useState(false);
  const [shortcut, setShortcut] = useState("");
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [lead, setLead] = useState<string | null>(null);
  const [recordFor, setRecordFor] = useState<Action | null>(null);
  const [recordMouse, setRecordMouse] = useState(false);
  const [abbreviationFor, setAbbreviationFor] = useState<Action | null>(null);
  const [nameDialog, setNameDialog] = useState<NameDialog>(null);
  const gearRef = useRef<HTMLButtonElement>(null);
  const treeRef = useRef<TreeHandle>(null);
  const pendingParent = useRef<string | null>(null);

  const roots = useMemo(
    () => buildKeymapTree(actions, draft, query.trim(), byShortcut ? shortcut : "", abbreviations),
    [actions, draft, query, byShortcut, shortcut, abbreviations],
  );
  const allGroups = useMemo(() => groupKeys(roots), [roots]);
  const filtering = !!query.trim() || (byShortcut && !!shortcut);
  const expanded = useMemo(
    () => new Set(allGroups.filter((k) => filtering || !collapsed.has(k))),
    [allGroups, collapsed, filtering],
  );

  useLayoutEffect(() => {
    if (!pendingParent.current) return;
    treeRef.current?.reveal(pendingParent.current);
    treeRef.current?.focus();
    pendingParent.current = null;
  }, [expanded]);

  const showParent = (parent: Action) => {
    if (treeRef.current?.reveal(parent.id)) {
      treeRef.current.focus();
      return;
    }
    // Clear filters only when they hide the parent, then reveal it in the expanded tree.
    pendingParent.current = parent.id;
    setQuery("");
    setShortcut("");
    const path = groupPath(parent);
    const next = new Set(collapsed);
    for (let i = 1; i <= path.length; i++) next.delete(groupKey(path.slice(0, i)));
    setCollapsed(next);
  };

  const inheritedLink = (id: string, lead: boolean) => {
    const parentId = shortcutParent(id, draft.overrides);
    const parent = parentId && effectiveActionMap.get(parentId);
    if (!parent) return null;
    const label = tx`Inherited from ${parent.title}`;
    return (
      <button
        type="button"
        className={styles.inherited}
        title={label}
        tabIndex={lead ? 0 : -1}
        onKeyDown={(e) => {
          if (e.key === "Enter") e.stopPropagation();
        }}
        onClick={(e) => {
          e.stopPropagation();
          showParent(parent);
        }}
      >
        {label}
      </button>
    );
  };

  const overrideCount = Object.keys(draft.overrides).length;

  const change = (next: Keymap) => {
    if (isCustom) setCustoms(withCustomOverrides(customs, selectedId, next));
    else setOverrides(next);
  };

  const selectKeymap = (id: string) => {
    if (id === selectedId) return;
    if (PRESETS[id] && !isCustom) {
      // Bundled → bundled: carry the modifications over (re-based on the new preset).
      const next = switchPreset(draft, id);
      selectRaw(next.preset);
      setOverrides(next.overrides);
    } else {
      selectRaw(id);
    }
  };

  const keymapOptions: SelectOption[] = [
    ...Object.keys(PRESETS).map((id) => ({ value: id, label: PRESET_TITLES[id] ?? id })),
    ...Object.entries(customs)
      .sort(([, a], [, b]) => a.name.localeCompare(b.name))
      .map(([id, k]) => ({
        value: id,
        verbatim: true,
        label: k.name,
        detail: tx`based on ${txPart(PRESET_TITLES[k.parent] ?? k.parent)}`,
      })),
  ];

  const confirmDelete = async () => {
    if (
      !(await confirm({
        title: "Delete Keymap",
        message: tx`Delete keymap '${keymapName(selectedId, customs)}'?`,
        ok: "Delete",
      }))
    )
      return;
    const next = deleteKeymap(customs, selectedId);
    setCustoms(next.customs);
    selectRaw(next.selected);
  };

  const importIdeaKeymap = async () => {
    const { open } = await import("@/platform/dialog");
    const path = await open({ multiple: false, filters: [{ name: tx("IntelliJ IDEA Keymap"), extensions: ["xml"] }] });
    if (!path) return;
    let parsed;
    try {
      parsed = parseIdeaKeymap(await readDesktopText(path));
    } catch (e) {
      await showError(tx("Import Keymap"), e instanceof Error ? e.message : String(e));
      return;
    }
    const name = validateKeymapName(parsed.name, customs) ? copyName(parsed.name, customs) : parsed.name;
    const next = duplicateKeymap({ preset: parsed.parent, overrides: parsed.overrides }, customs, name);
    setCustoms(next.customs);
    selectRaw(next.id);
    const unknown = parsed.unknownActions;
    await ask({
      title: tx("Import Keymap"),
      body: (
        <>
          <div>
            {tx`Imported '${name}' (based on ${txPart(PRESET_TITLES[parsed.parent] ?? parsed.parent)}): ${parsed.applied} actions.`}
          </div>
          {unknown.length > 0 && <div>{tx`Not available in OpenIDEA (${unknown.length}): ${unknown.join(", ")}.`}</div>}
          {parsed.skippedShortcuts > 0 && <div>{tx`Skipped ${parsed.skippedShortcuts} unsupported shortcuts.`}</div>}
        </>
      ),
      buttons: [{ id: "ok", label: tx("OK"), primary: true }],
    });
  };

  const exportKeymap = async () => {
    const { save } = await import("@/platform/dialog");
    const name = keymapName(selectedId, customs);
    const path = await save({
      title: tx("Export Keymap"),
      defaultPath: `${name.replace(/[/\\:*?"<>|]/g, "_")}.json`,
      filters: [{ name: tx("OpenIDEA Keymap"), extensions: ["json"] }],
    });
    if (!path) return;
    const json = keymapJson(
      name,
      isCustom ? (customs[selectedId]?.parent ?? draft.preset) : selectedId,
      actions,
      draft,
    );
    try {
      await writeDesktopText(path, json);
      notifications().notify({
        level: "info",
        title: tx("Keymap exported"),
        body: path,
        key: "keymap.export",
      });
    } catch (e) {
      notifications().notify({
        level: "error",
        title: tx("Cannot export keymap"),
        body: e instanceof Error ? e.message : String(e),
        key: "keymap.export",
      });
    }
  };

  const gearMenu = (): MenuItem[] => [
    {
      label: "Duplicate…",
      icon: "copy",
      run: () => setNameDialog({ mode: "duplicate", initial: copyName(keymapName(selectedId, customs), customs) }),
    },
    { label: "Import IntelliJ IDEA Keymap…", run: () => void importIdeaKeymap() },
    { label: "Export Keymap as JSON…", run: () => void exportKeymap() },
    {
      label: "Rename…",
      icon: "edit",
      disabled: !isCustom,
      run: () => setNameDialog({ mode: "rename", initial: keymapName(selectedId, customs) }),
    },
    { label: "Restore Defaults", icon: "undo", disabled: !overrideCount, run: () => change({}) },
    // Bundled keymaps cannot be deleted (IDEA hides the item for them).
    ...(isCustom
      ? ([
          { kind: "separator" },
          { label: "Delete", icon: "trash", danger: true, run: () => void confirmDelete() },
        ] satisfies MenuItem[])
      : []),
  ];

  const menuFor = (action: Action): MenuItem[] => {
    const bindings = resolveBindings(draft, action.id);
    const assigned = abbreviations[action.id] ?? [];
    return [
      {
        label: "Add Keyboard Shortcut",
        icon: "keyboard",
        run: () => {
          setRecordMouse(false);
          setRecordFor(action);
        },
      },
      {
        label: "Add Mouse Shortcut",
        run: () => {
          setRecordMouse(true);
          setRecordFor(action);
        },
      },
      {
        label: "Add Abbreviation",
        run: () => setAbbreviationFor(action),
      },
      { kind: "separator" },
      ...(bindings.length
        ? bindings.map((b) => ({
            label: tx`Remove ${formatBinding(b)}`,
            icon: "minus",
            run: () => change(removeBinding(draft, action.id, b)),
          }))
        : [{ label: "Remove", disabled: true }]),
      ...assigned.map((abbreviation) => ({
        label: tx`Remove Abbreviation '${abbreviation}'`,
        icon: "minus",
        run: () => setAbbreviations(removeAbbreviation(abbreviations, action.id, abbreviation)),
      })),
      { kind: "separator" },
      ...(shortcutParent(action.id, draft.overrides)
        ? [{ label: "Stop Inheriting Shortcuts", run: () => change(withBindings(draft, action.id, bindings)) }]
        : []),
      {
        label: "Reset Shortcuts",
        icon: "undo",
        disabled: !isModified(draft, action.id),
        run: () => change(resetBindings(draft, action.id)),
      },
    ];
  };

  const leadAction = lead ? effectiveActionMap.get(lead) : undefined;

  return (
    <div className={styles.page}>
      <div className={styles.presetRow}>
        <div className={styles.presetGroup}>
          <span className={styles.presetLabel}>
            <SearchLabel text="Keymap:" />
          </span>
          <Select
            value={selectedId}
            aria-label="Keymap"
            className={styles.presetSelect}
            options={keymapOptions}
            onChange={selectKeymap}
          />
          <IconButton
            ref={gearRef}
            icon="settings"
            title="Show Scheme Actions"
            onClick={() => {
              const r = gearRef.current?.getBoundingClientRect();
              showContextMenu(r ? { x: r.left, y: r.bottom + 2 } : { x: 0, y: 0 }, gearMenu());
            }}
          />
        </div>
        {overrideCount > 0 && (
          <span className={styles.modifiedNote}>
            {overrideCount === 1 ? tx`${overrideCount} modified action` : tx`${overrideCount} modified actions`}
          </span>
        )}
      </div>

      <div className={styles.toolbar}>
        <div className={styles.treeActions}>
          <IconButton icon="expand-all" title="Expand All" onClick={() => setCollapsed(new Set())} />
          <IconButton icon="collapse-all" title="Collapse All" onClick={() => setCollapsed(new Set(allGroups))} />
          <IconButton
            icon="plus"
            title="Add Keyboard Shortcut"
            disabled={!leadAction}
            onClick={() => {
              if (!leadAction) return;
              setRecordMouse(false);
              setRecordFor(leadAction);
            }}
          />
        </div>
        <div className={styles.filterGroup}>
          {byShortcut ? (
            <div className={styles.shortcutFilter}>
              <Icon name="keyboard" size={14} className={styles.leading} />
              <StrokeRecorder
                autoFocus
                chord
                value={shortcut}
                onChange={setShortcut}
                placeholder="Press a shortcut to find actions"
                aria-label="Find actions by shortcut"
                className={styles.filterRecorder}
              />
              {shortcut && (
                <IconButton icon="close" title="Clear" size="small" iconSize={12} onClick={() => setShortcut("")} />
              )}
            </div>
          ) : (
            <SearchField
              className={styles.search}
              value={query}
              onChange={setQuery}
              placeholder="Search actions"
              aria-label="Search actions"
            />
          )}
          <IconButton
            icon="keyboard"
            title="Find Actions by Shortcut"
            pressed={byShortcut}
            onClick={() => {
              setByShortcut((v) => !v);
              setShortcut("");
            }}
          />
          <IconButton
            icon="filter"
            title="Clear Filtering"
            disabled={!filtering}
            onClick={() => {
              setQuery("");
              setShortcut("");
            }}
          />
        </div>
      </div>

      <div className={styles.treeWrap}>
        <Tree<KNode>
          handleRef={treeRef}
          aria-label="Actions"
          horizontalScroll={!phone}
          indent={phone ? 12 : undefined}
          rowHeight={phone ? 48 : undefined}
          roots={roots}
          getKey={(n) => n.key}
          getLabel={(n) => (n.kind === "group" ? tx(n.name) : n.action.title)}
          getChildren={(n) => (n.kind === "group" ? n.children : undefined)}
          isExpandable={(n) => n.kind === "group"}
          expanded={expanded}
          onExpandedChange={(_set, node, isExpanded) => {
            if (filtering) return;
            setCollapsed((c) => {
              const next = new Set(c);
              if (isExpanded) next.delete(node.key);
              else next.add(node.key);
              return next;
            });
          }}
          multiSelect={false}
          speedSearch={false}
          onSelectionChange={(_sel, node) => setLead(node?.kind === "action" ? node.key : null)}
          onActivate={(n, e) => {
            if (n.kind !== "action") return;
            if ("clientX" in e) showContextMenu(e, menuFor(n.action));
            else {
              const row = document.getElementById(e.currentTarget.getAttribute("aria-activedescendant") ?? "");
              const rect = row?.getBoundingClientRect();
              if (rect) showContextMenu({ x: rect.left, y: rect.bottom }, menuFor(n.action));
            }
          }}
          onContextMenu={(n, _sel, e: MouseEvent) => {
            if (n?.kind !== "action") return;
            e.preventDefault();
            showContextMenu(e, menuFor(n.action));
          }}
          empty={
            <div className={styles.empty}>
              <T>Nothing to show</T>
            </div>
          }
          renderNode={(n, state) =>
            n.kind === "group" ? (
              <span className={styles.catRow}>
                <Icon name={groupIcon(n.path, state.expanded)} size={14} className={styles.catIcon} />
                <span className={styles.catName}>{tx(n.name)}</span>
              </span>
            ) : (
              <span className={styles.actionRow} title={n.action.title}>
                <span className={styles.actionIcon}>{n.action.icon && <Icon name={n.action.icon} size={14} />}</span>
                <HighlightedText
                  className={clsx(styles.actionTitle, n.modified && styles.modified)}
                  text={n.action.title}
                  indices={n.hits}
                  tone={state.selected ? "accent" : "strong"}
                />
                <span className={styles.bindings}>
                  {inheritedLink(n.key, state.lead)}
                  {n.bindings.map((b) => (
                    <Kbd key={b} binding={b} />
                  ))}
                  {n.abbreviations.map((abbreviation) => (
                    <kbd key={`abbr:${abbreviation}`} className={styles.abbreviation}>
                      {abbreviation}
                    </kbd>
                  ))}
                </span>
              </span>
            )
          }
        />
      </div>

      {recordFor && (
        <RecordShortcutDialog
          action={recordFor}
          mouse={recordMouse}
          actions={actions}
          draft={draft}
          onCancel={() => setRecordFor(null)}
          onSubmit={(binding, conflicts, remove) => {
            const base = remove ? { ...draft, overrides: removeConflicts(draft, conflicts) } : draft;
            change(addBinding(base, recordFor.id, binding));
            setRecordFor(null);
          }}
        />
      )}

      {abbreviationFor && (
        <AbbreviationDialog
          action={abbreviationFor}
          abbreviations={abbreviations}
          onCancel={() => setAbbreviationFor(null)}
          onSubmit={(abbreviation) => {
            setAbbreviations(addAbbreviation(abbreviations, abbreviationFor.id, abbreviation));
            setAbbreviationFor(null);
          }}
        />
      )}

      {nameDialog && (
        <KeymapNameDialog
          title={nameDialog.mode === "duplicate" ? "Duplicate Keymap" : "Rename Keymap"}
          initial={nameDialog.initial}
          customs={customs}
          ownId={nameDialog.mode === "rename" ? selectedId : undefined}
          onCancel={() => setNameDialog(null)}
          onSubmit={(name) => {
            if (nameDialog.mode === "duplicate") {
              const dup = duplicateKeymap(draft, customs, name);
              setCustoms(dup.customs);
              selectRaw(dup.id);
            } else {
              setCustoms(renameKeymap(customs, selectedId, name));
            }
            setNameDialog(null);
          }}
        />
      )}
    </div>
  );
}
