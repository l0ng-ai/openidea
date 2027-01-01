/**
 * Menus and context menus. Items are either ad-hoc (`{label, run}`) or bound
 * to registered actions (`{kind: "action", action: "editor.closeTab"}`), which
 * supplies title, shortcut and enablement from the action registry.
 */
import {
  Fragment,
  useContext,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { flushSync } from "react-dom";
import clsx from "clsx";
import { create } from "zustand";
import { useFormFactor } from "@/platform/formFactor";
import { getAction, isActionEnabled, isActionVisible, executeActionFrom, actionToggled } from "@/platform/actions";
import { getContext, useContextKeys, type ContextKeys } from "@/platform/context";
import {
  hasPrimaryModifier,
  isModifiedCharacter,
  registerKeyClaim,
  registerMenuShortcuts,
  shortcutLabel,
  useKeymap,
} from "@/platform/keymap";
import { Icon, type IconName } from "./icons";
import { HighlightedText } from "./HighlightedText";
import { wordMatch } from "./match";
import { SpeedSearchQuery } from "./SpeedSearchQuery";
import { focusedPopupDocument, PopupDocument } from "./popupDocument";
import { PickerPopup } from "./PickerPopup";
import { tooltipAttrs } from "./Tooltip";
import { Popup, type PopupAnchor } from "./Popup";
import { topPopupElement } from "./popupState";
import type { Placement } from "@floating-ui/react-dom";
import styles from "./Menu.module.css";
import { tx } from "@/platform/i18n";
import { isSubmenuAim, type MenuPointer } from "./menuAim";

export type MenuItem =
  | { kind: "separator" }
  | {
      kind: "header";
      label: string;
      asTitle?: boolean;
      verbatim?: boolean;
      /**
       * Stays while a speed search filters the rows, like a title (a context menu's title).
       */
      persistent?: boolean;
    }
  | {
      kind: "action";
      action: string;
      arg?: unknown;
      label?: string;
      /** The label is data (e.g. a shell path): shown as is, never looked up in the catalog. */
      verbatim?: boolean;
      /** A check mark in this state instead of the action's own `toggled` (one row per argument). */
      checked?: boolean;
      /** Overrides the action's icon; `null` shows the row without one. */
      icon?: IconName | (string & {}) | null;
      disabled?: boolean;
      /** Context keys the row is shown and enabled in, laid over the current ones. */
      context?: Partial<ContextKeys>;
      /** Runs before the action (e.g. selects the repository the row is for). */
      before?: () => void | Promise<void>;
    }
  | {
      kind?: "item";
      id?: string;
      label: string;
      /** User text (e.g. a past query): shown as is, never looked up in the catalog. */
      verbatim?: boolean;
      /** Keep the end of a long label visible when the menu has to truncate it. */
      preserveLabelEnd?: boolean;
      icon?: IconName | (string & {});
      shortcut?: string;
      /** Display and handle this action's binding with the row's own run callback. */
      shortcutAction?: string;
      disabled?: boolean;
      checked?: boolean;
      current?: boolean;
      danger?: boolean;
      /** `row`: the menu row that ran it, for a popup that opens next to it. */
      run?: (row?: HTMLElement) => void;
      /** Run instead of `run` on ⌘-click (macOS) / Ctrl-click, e.g. "only this one" in a multi-choice filter. */
      runWithModifier?: () => void;
      /**
       * Leave the menu open after running, as IntelliJ keeps popups open for toggles
       * (`KeepPopupOnPerform`): a choice in a multi-choice filter. The menu's owner passes the
       * items again with the new `checked` states.
       */
      keepOpen?: boolean;
      /** Tooltip of the whole row (the label's own tooltip shows a truncated label). */
      hint?: string;
      /** The pointer or the keyboard made it the active item (not on opening the menu). */
      onActive?: () => void;
      submenu?: MenuItem[];
      /**
       * The mark of a row with a submenu: the chevron, or `more` (⋯) for a row's own actions, as in the
       * run configuration chooser: shown on the row under the pointer or with focus, and the submenu
       * opens from it (or Right Arrow), not by hovering the row.
       */
      submenuIcon?: "chevron" | "more";
      /** Run the item when activated. Hover, Right Arrow and the chevron open its submenu. */
      performOnSelect?: boolean;
      /** The text the item copies, for choosers that show it (Copy Path/Reference…). */
      preview?: string;
    };

interface Resolved {
  kind: "item" | "separator" | "header" | "title";
  key: string;
  label: string;
  /**
   * A header kept while a speed search filters the rows.
   */
  persistent?: boolean;
  preserveLabelEnd?: boolean;
  icon?: string;
  shortcut?: string;
  shortcutAction?: string;
  disabled?: boolean;
  checked?: boolean;
  current?: boolean;
  danger?: boolean;
  run?: (row?: HTMLElement) => void;
  runWithModifier?: () => void;
  keepOpen?: boolean;
  hint?: string;
  onActive?: () => void;
  submenu?: MenuItem[];
  submenuIcon?: "chevron" | "more";
  performOnSelect?: boolean;
}

export function resolveMenuItems(items: MenuItem[]): Resolved[] {
  const out: Resolved[] = [];
  items.forEach((item, i) => {
    if (item.kind === "separator") {
      if (out.length && out[out.length - 1]!.kind !== "separator")
        out.push({ kind: "separator", key: `sep${i}`, label: "" });
      return;
    }
    if (item.kind === "header") {
      out.push({
        kind: item.asTitle ? "title" : "header",
        key: `h${i}`,
        label: item.verbatim ? item.label : tx(item.label),
        persistent: item.persistent,
      });
      return;
    }
    if (item.kind === "action") {
      const a = getAction(item.action);
      const ctx = item.context && { ...getContext(), ...item.context };
      if (!a || !isActionVisible(a, ctx, item.arg)) return;
      out.push({
        kind: "item",
        key: typeof item.arg === "string" ? `${item.action}|${item.arg}` : item.action,
        label: (item.verbatim ? item.label : tx(item.label)) ?? a.title,
        icon: item.icon === null ? undefined : (item.icon ?? a.icon),
        shortcut: shortcutLabel(item.action),
        shortcutAction: item.action,
        disabled: !!item.disabled || !isActionEnabled(a, ctx, item.arg),
        checked: item.checked ?? actionToggled(a),
        // A failed `before` (selecting a repository whose server is down) still runs the action.
        run: item.before
          ? () =>
              void Promise.resolve()
                .then(item.before)
                .catch(() => undefined)
                .then(() => executeActionFrom("menu", item.action, item.arg))
          : () => void executeActionFrom("menu", item.action, item.arg),
      });
      return;
    }
    out.push({
      ...item,
      shortcut: item.shortcutAction ? shortcutLabel(item.shortcutAction) : item.shortcut,
      label: item.verbatim ? item.label : tx(item.label),
      kind: "item",
      key: item.id ?? `${i}:${item.label}`,
    });
  });
  while (out.length && out[out.length - 1]!.kind === "separator") out.pop();
  // One action can appear several times with object args (Run with Coverage, Profile… all run
  // `run.withExecutor`): suffix repeats so React keys stay unique.
  const seen = new Map<string, number>();
  for (const r of out) {
    const n = seen.get(r.key) ?? 0;
    seen.set(r.key, n + 1);
    if (n) r.key = `${r.key}#${n}`;
  }
  return out;
}

const selectable = (r: Resolved | undefined) => !!r && r.kind === "item" && !r.disabled;

function focusMenuItem(item: HTMLButtonElement | null | undefined) {
  if (!item) return;
  item.focus({ preventScroll: true });
  const popup = item.closest<HTMLElement>("[data-popup], [data-phone-sheet] > [data-dialog-body]");
  if (popup && popup.scrollHeight > popup.clientHeight) {
    item.scrollIntoView({ block: "nearest", inline: "nearest" });
  }
}

/**
 * Rows left by a speed search query: titles, persistent headers and items whose label matches
 * by substring or word starts (as in IDEA), with their matched label indices by key.
 */
function filterMenuRows(resolved: Resolved[], query: string): { rows: Resolved[]; matches: Map<string, number[]> } {
  const matches = new Map<string, number[]>();
  if (!query) {
    return { rows: resolved, matches };
  }
  const rows = resolved.filter((row) => {
    if (row.kind === "title" || row.persistent) {
      return true;
    }
    if (row.kind !== "item") {
      return false;
    }
    const hit = wordMatch(row.label, query);
    if (hit) {
      matches.set(row.key, hit);
    }
    return hit !== null;
  });
  return { rows, matches };
}

interface MenuLabelTextProps {
  /**
   * The row's label.
   */
  label: string;
  /**
   * Code points kept in the truncatable start of a label whose end stays visible; 0 when not split.
   */
  split: number;
  /**
   * UTF-16 indices of the label the speed search matched.
   */
  matches?: number[];
}

/**
 * A row's label text with the characters a speed search matched highlighted. A label split to
 * keep its end visible highlights each part with the indices that fall in it.
 */
function MenuLabelText({ label, split, matches }: MenuLabelTextProps) {
  if (!split) {
    return matches ? <HighlightedText text={label} indices={matches} tone="accent" /> : label;
  }
  const characters = Array.from(label);
  const start = characters.slice(0, split).join("");
  const end = characters.slice(split).join("");
  return (
    <>
      <HighlightedText
        className={styles.labelStart}
        text={start}
        indices={matches?.filter((index) => index < start.length)}
        tone="accent"
      />
      <HighlightedText
        className={styles.labelEnd}
        text={end}
        indices={matches?.filter((index) => index >= start.length).map((index) => index - start.length)}
        tone="accent"
      />
    </>
  );
}

interface MenuSpeedSearchProps {
  /**
   * Nothing matches the query.
   */
  noMatch: boolean;
  /**
   * The typed query.
   */
  query: string;
}

/**
 * The speed search query, shown above the rows while it filters them.
 */
function MenuSpeedSearch({ noMatch, query }: MenuSpeedSearchProps) {
  return (
    <div className={styles.speedSearch}>
      <SpeedSearchQuery caret noMatch={noMatch} query={query} iconSize={14} queryClassName={styles.speedQuery} />
    </div>
  );
}

interface MenuListProps {
  items: MenuItem[];
  /** Reserve space for item icons even when an item has none. */
  iconColumn?: boolean;
  /** Called after an item ran (closes the whole menu chain). */
  onDone: () => void;
  /** Close just this level (submenus). */
  onCloseLevel?: () => void;
  "aria-label"?: string;
  /** Focus the first item on mount. */
  autoFocusFirst?: boolean;
  /**
   * Numeric mnemonics, like IDEA's Select In popup: label the first nine
   * enabled rows 1–9 and activate one on that digit. Submenus never inherit it.
   */
  numbers?: boolean;
  /**
   * Typing filters the rows, as in IDEA's list popups; submenus inherit it. Off, a letter
   * moves to the next row starting with it.
   */
  speedSearch?: boolean;
}

let pointerAt: MenuPointer | null = null;
let keyPressed = false;
if (typeof window !== "undefined") {
  window.addEventListener(
    "pointermove",
    ({ clientX: x, clientY: y }) => {
      // A layout change repeats the event where the pointer already is.
      if (pointerAt?.x === x && pointerAt.y === y) return;
      pointerAt = { x, y };
      keyPressed = false;
    },
    { capture: true, passive: true },
  );
  window.addEventListener("pointerdown", () => (keyPressed = false), true);
  window.addEventListener("keydown", () => (keyPressed = true), true);
}

/** Where the pointer rests if a key was pressed since it moved: a menu opening there by key is not hovered. */
const restingPointer = () => (keyPressed ? pointerAt : null);

export function MenuList({
  items,
  iconColumn = true,
  onDone,
  onCloseLevel,
  autoFocusFirst = true,
  numbers = false,
  speedSearch = true,
  ...aria
}: MenuListProps) {
  // Action enablement follows the context keys: opening the menu moves focus
  // (e.g. editorTextFocus → popupOpen) right after the first render.
  const document = useContext(PopupDocument) ?? globalThis.document;
  useContextKeys();
  useKeymap();
  const phone = useFormFactor((s) => s.formFactor === "phone");
  const resolved = resolveMenuItems(items);
  const title = resolved.find((item) => item.kind === "title")?.label;
  // Shortcuts sit flush right; only when a submenu row also has one do the others leave room for its chevron.
  const shortcutBesideArrow = resolved.some((item) => item.submenu && item.shortcut);
  const [query, setQuery] = useState("");
  // Every index below (active row, open submenu, row refs, mnemonics) addresses the visible rows.
  const { rows: visible, matches } = filterMenuRows(resolved, query);
  const noMatch = query !== "" && !visible.some((row) => row.kind === "item");
  // The query shows below the menu's title, if it starts with one.
  const leadingHeading = visible[0]?.kind === "title" || !!visible[0]?.persistent;
  // IDEA numeric mnemonics: the first nine selectable rows, in display order. While a query is
  // typed, digits extend it, as in IDEA's list popups.
  const numbersOf: Array<number | undefined> = [];
  if (numbers && !query) {
    let n = 0;
    visible.forEach((row, index) => {
      if (n < 9 && selectable(row)) {
        numbersOf[index] = ++n;
      }
    });
  }
  const [active, setActive] = useState(() => (autoFocusFirst && !phone ? resolved.findIndex(selectable) : -1));
  const [openSub, setOpenSubIndex] = useState<number | null>(null);
  const [subAnchor, setSubAnchor] = useState<HTMLElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const submenuRef = useRef<HTMLDivElement | null>(null);
  const pointer = useRef<MenuPointer | null>(null);
  const previousPointer = useRef<MenuPointer | null>(null);
  const pendingAim = useRef<number | null>(null);
  // Pointer movement highlights a row without focusing it. Focusing on every
  // enter drops the hover paint in the Windows webview, so the menu looks frozen.
  const pointerHover = useRef(false);
  // Row the pointer last entered: pointerenter and mouseenter both report it.
  const hovered = useRef(-1);
  const [openedAt] = useState(restingPointer);
  /** Set by a key until the pointer moves: where it rests and the row under it. */
  const keyboard = useRef<{ at: MenuPointer | null; row: number } | null>(openedAt && { at: openedAt, row: -1 });
  // Key of the row active when typing began: clearing the query returns to it.
  const activeBeforeSearch = useRef<string | null>(null);
  // Width when typing began: the menu keeps it while filtering, so rows don't jump as matches go.
  const [widthBeforeSearch, setWidthBeforeSearch] = useState<number | null>(null);
  const setOpenSub = (i: number | null) => {
    setSubAnchor(i === null ? null : (itemRefs.current[i] ?? null));
    setOpenSubIndex(i);
  };

  const searching = query !== "";
  const focusList =
    searching || (autoFocusFirst && !phone && active < 0 && resolved.some((row) => row.shortcutAction && row.shortcut));
  const activeKey = visible[active]?.key;
  // Follows the active row's key too: filtering can move it to another index or element.
  useLayoutEffect(() => {
    if (pointerHover.current) {
      pointerHover.current = false;
      return;
    }
    if (active >= 0 && openSub === null) {
      focusMenuItem(itemRefs.current[active]);
    } else if (active < 0 && focusList) {
      // The list keeps the keyboard when a query misses or only disabled shortcut rows are present.
      menuRef.current?.focus({ preventScroll: true });
    }
  }, [active, activeKey, openSub, focusList]);
  useEffect(() => () => clearTimeout(hoverTimer.current), []);

  // Keys the global keymap leaves to the menu: ⌥ / AltGr characters (AltGr+L is Ctrl+Alt+L,
  // Reformat Code) and deletion keys while a query is typed (the view behind may delete on them).
  const claimsKey = useEffectEvent(
    (event: KeyboardEvent) =>
      event.target instanceof Node &&
      !!menuRef.current?.contains(event.target) &&
      (isModifiedCharacter(event) || (searching && (event.key === "Backspace" || event.key === "Delete"))),
  );
  useEffect(() => {
    if (!speedSearch) {
      return;
    }
    return registerKeyClaim((event) => claimsKey(event));
  }, [speedSearch]);

  const cancelHover = () => {
    clearTimeout(hoverTimer.current);
    pendingAim.current = null;
  };

  /**
   * Filters the rows by `next`: the first selectable match becomes active, any open submenu
   * closes. Clearing the query returns to the row that was active before typing began.
   */
  const changeQuery = (next: string) => {
    cancelHover();
    hovered.current = -1;
    setOpenSub(null);
    const nextRows = filterMenuRows(resolved, next).rows;
    const current = visible[active];
    if (!query && next) {
      activeBeforeSearch.current = current?.key ?? null;
      setWidthBeforeSearch(menuRef.current?.getBoundingClientRect().width ?? null);
    }
    if (!next) {
      setWidthBeforeSearch(null);
    }
    const restored = next ? -1 : nextRows.findIndex((row) => row.key === activeBeforeSearch.current && selectable(row));
    const index = restored >= 0 ? restored : nextRows.findIndex(selectable);
    if (index >= 0 && nextRows[index] !== current) {
      nextRows[index]!.onActive?.();
    }
    setQuery(next);
    setActive(index);
  };

  const focusItem = (i: number) => {
    if (i === active && openSub === null) focusMenuItem(itemRefs.current[i]);
    setActive(i);
    visible[i]?.onActive?.();
  };

  const move = (delta: number, from = active) => {
    const n = visible.length;
    if (!n) return;
    let i = from;
    for (let step = 0; step < n; step++) {
      i = (i + delta + n) % n;
      if (selectable(visible[i])) {
        focusItem(i);
        return;
      }
    }
  };

  const activate = (
    i: number,
    modifiers?: Pick<KeyboardEvent, "metaKey" | "ctrlKey">,
    openChild = false,
    close = onDone,
  ) => {
    cancelHover();
    const item = visible[i];
    if (!selectable(item)) return;
    if (item!.submenu && (openChild || !item!.performOnSelect)) {
      setActive(i);
      setOpenSub(i);
      return;
    }
    const row = itemRefs.current[i] ?? undefined;
    if (!item!.keepOpen) close();
    if (item!.runWithModifier && modifiers && hasPrimaryModifier(modifiers)) item!.runWithModifier();
    else item!.run?.(row);
  };

  const reservesShortcutKey = useEffectEvent((event: KeyboardEvent) => {
    const { key, metaKey, ctrlKey, altKey } = event;
    return (
      (key.length === 1 && ((!metaKey && !ctrlKey && !altKey) || isModifiedCharacter(event))) ||
      key.startsWith("Arrow") ||
      ["Enter", " ", "Escape", "Tab", "Home", "End"].includes(key) ||
      (searching && (key === "Backspace" || key === "Delete"))
    );
  });

  const matchShortcut = useEffectEvent((exact: readonly string[], prefixes: readonly string[]) => {
    const matches = (row: Resolved | undefined, ids: readonly string[]) =>
      !!row?.shortcutAction && ids.includes(row.shortcutAction);
    const index =
      selectable(visible[active]) && matches(visible[active], exact)
        ? active
        : visible.findIndex((row) => selectable(row) && matches(row, exact));
    // Finish the close and focus restoration before the action can open another popup.
    if (index >= 0) return () => activate(index, undefined, false, () => flushSync(onDone));
    if (visible.some((row) => matches(row, exact))) return "disabled" as const;
    if (visible.some((row) => matches(row, prefixes))) return "prefix" as const;
  });
  const dismissAfterShortcut = useEffectEvent(() => onDone());

  useLayoutEffect(
    () =>
      registerMenuShortcuts({
        ownsEvent: (event) => {
          const menu = menuRef.current;
          const target = event.composedPath()[0] as Node | undefined;
          return (
            !!menu &&
            target?.ownerDocument === menu.ownerDocument &&
            menu.contains(target) &&
            menu.contains(menu.ownerDocument.activeElement) &&
            !!topPopupElement()?.contains(menu)
          );
        },
        reservesKey: (event) => reservesShortcutKey(event),
        match: (exact, prefixes) => matchShortcut(exact, prefixes),
        dismiss: () => dismissAfterShortcut(),
      }),
    [],
  );

  const applyHover = (i: number, immediate = false) => {
    cancelHover();
    if (i !== active) {
      pointerHover.current = true;
      focusItem(i);
    }
    // A row marked ⋯ opens its submenu from the dots or the keyboard, not by hovering.
    const next = visible[i]?.submenu && visible[i]?.submenuIcon !== "more" ? i : null;
    if (immediate) setOpenSub(next);
    else hoverTimer.current = setTimeout(() => setOpenSub(next), next === null ? 200 : 120);
  };

  const recordPointer = (point: MenuPointer) => {
    if (pointer.current?.x === point.x && pointer.current.y === point.y) return false;
    previousPointer.current = pointer.current;
    pointer.current = point;
    return true;
  };

  const aiming = () => {
    const rect = submenuRef.current?.parentElement?.getBoundingClientRect();
    return !!rect && !!pointer.current && isSubmenuAim(previousPointer.current, pointer.current, rect);
  };

  const deferHover = (i: number) => {
    cancelHover();
    pendingAim.current = i;
    hoverTimer.current = setTimeout(() => applyHover(i, true), 300);
  };

  /** After a key, whether the pointer still rests where it was: rows scrolling under it are not hovered. */
  const resting = (point: MenuPointer) => {
    const rest = keyboard.current;
    if (!rest) return false;
    rest.at ??= point;
    // Mouse events report whole pixels where pointer events don't.
    if (Math.abs(rest.at.x - point.x) < 1 && Math.abs(rest.at.y - point.y) < 1) return true;
    keyboard.current = null;
    return false;
  };

  const hover = (i: number, point: MenuPointer) => {
    const item = visible[i];
    if (phone || !selectable(item) || hovered.current === i) return;
    if (resting(point)) {
      keyboard.current!.row = i;
      return;
    }
    hovered.current = i;
    recordPointer(point);
    if (openSub !== null && openSub !== i && aiming()) deferHover(i);
    else applyHover(i);
  };

  const pointerMove = (point: MenuPointer) => {
    const rest = keyboard.current;
    if (resting(point)) return;
    if (rest && rest.row >= 0) {
      hover(rest.row, point);
      return;
    }
    if (!recordPointer(point) || pendingAim.current === null) return;
    const i = pendingAim.current;
    if (aiming()) deferHover(i);
    else applyHover(i);
  };

  const enterSubmenu = () => {
    cancelHover();
    hovered.current = -1;
    pointer.current = previousPointer.current = null;
    if (openSub !== null && active !== openSub) {
      pointerHover.current = true;
      setActive(openSub);
    }
  };

  // Track movement across the gap too; submenu portals are outside this level's DOM.
  const onDocumentPointerMove = useEffectEvent((e: PointerEvent) => {
    if (submenuRef.current?.parentElement?.contains(e.target as Node)) enterSubmenu();
    else pointerMove({ x: e.clientX, y: e.clientY });
  });
  const submenuOpen = openSub !== null;
  useEffect(() => {
    if (!submenuOpen) return;
    const onMove = (e: PointerEvent) => onDocumentPointerMove(e);
    document.addEventListener("pointermove", onMove);
    return () => document.removeEventListener("pointermove", onMove);
  }, [submenuOpen, document]);

  const leave = (i: number) => {
    // A compatibility mouseleave can follow pointerenter on the next row.
    if (hovered.current === i) hovered.current = -1;
    if (keyboard.current?.row === i) keyboard.current.row = -1;
  };

  const onKeyDown = (e: ReactKeyboardEvent) => {
    cancelHover();
    const at = pointer.current;
    pointer.current = previousPointer.current = null;
    // Keys pressed in a submenu reach this level through the portal: they are that level's.
    if (!(e.target instanceof Node) || !e.currentTarget.contains(e.target)) {
      return;
    }
    keyboard.current ??= { at, row: hovered.current };
    hovered.current = -1;
    const plain = !e.metaKey && !e.ctrlKey && !e.altKey;
    const digit = plain && /^[1-9]$/.test(e.key);
    const mnemonic = digit ? numbersOf.indexOf(Number(e.key)) : -1;
    if (mnemonic >= 0) {
      e.preventDefault();
      e.stopPropagation();
      activate(mnemonic);
      return;
    }
    // ⌥ (macOS) and AltGr type letters too, e.g. `ą` on a Polish layout.
    const printable = e.key.length === 1 && (plain || isModifiedCharacter(e.nativeEvent));
    if (speedSearch && printable && !(e.key === " " && !query)) {
      changeQuery(query + e.key);
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    switch (e.key) {
      case "Escape":
        if (!query) {
          return;
        }
        changeQuery("");
        break;
      case "Backspace":
        if (!query) {
          return;
        }
        // ⌘⌫ erases the query, ⌥⌫ / Ctrl+⌫ its last word, as in a text field.
        changeQuery(
          e.metaKey
            ? ""
            : e.altKey || e.ctrlKey
              ? query.replace(/[\p{L}\p{N}_]*[^\p{L}\p{N}_]*$/u, "")
              : query.slice(0, -1),
        );
        break;
      case "ArrowDown":
        move(1);
        break;
      case "ArrowUp":
        move(-1, active < 0 ? 0 : active);
        break;
      case "Home":
        move(1, -1);
        break;
      case "End":
        move(-1, 0);
        break;
      case "ArrowRight":
        if (visible[active]?.submenu) setOpenSub(active);
        else return;
        break;
      case "ArrowLeft":
        if (onCloseLevel) onCloseLevel();
        else return;
        break;
      case "Enter":
      case " ":
        activate(active, e);
        break;
      default:
        if (e.key.length === 1 && plain) {
          // A digit that numbers no row is left alone.
          if (numbers && digit) {
            return;
          }
          const ch = e.key.toLowerCase();
          const n = visible.length;
          for (let s = 1; s <= n; s++) {
            const i = (active + s + n) % n;
            const r = visible[i]!;
            if (selectable(r) && r.label.toLowerCase().startsWith(ch)) {
              focusItem(i);
              break;
            }
          }
          break;
        }
        return;
    }
    e.preventDefault();
    e.stopPropagation();
  };

  return (
    <div
      ref={menuRef}
      role="menu"
      aria-label={title ?? aria["aria-label"]}
      className={styles.menu}
      style={searching && widthBeforeSearch ? { minWidth: widthBeforeSearch } : undefined}
      tabIndex={focusList ? -1 : undefined}
      onKeyDown={onKeyDown}
      // A right-click in an open menu does nothing; without this it reaches whatever is under the
      // menu in the component tree, e.g. the title bar's toolbar menu behind File › Open Recent.
      onContextMenu={(e) => e.preventDefault()}
      onPointerMove={(e) => {
        if (e.currentTarget.contains(e.target as Node)) pointerMove({ x: e.clientX, y: e.clientY });
      }}
    >
      {searching && !leadingHeading && <MenuSpeedSearch noMatch={noMatch} query={query} />}
      {visible.map((r, i) => {
        if (r.kind === "separator") return <div key={r.key} role="separator" className={styles.separator} />;
        if (r.kind === "header" || r.kind === "title")
          return (
            <Fragment key={r.key}>
              <div role="presentation" className={r.kind === "title" ? styles.title : styles.header}>
                {r.label}
              </div>
              {searching && leadingHeading && i === 0 && <MenuSpeedSearch noMatch={noMatch} query={query} />}
            </Fragment>
          );
        const hasSub = !!r.submenu;
        const more = hasSub && r.submenuIcon === "more";
        const characters = r.preserveLabelEnd ? Array.from(r.label) : [];
        const split = characters.length > 24 ? characters.length - 12 : 0;
        const labelMatches = matches.get(r.key);
        return (
          <Fragment key={r.key}>
            <button
              ref={(el) => {
                itemRefs.current[i] = el;
              }}
              type="button"
              role={r.checked !== undefined ? "menuitemcheckbox" : "menuitem"}
              aria-label={split ? r.label : undefined}
              aria-checked={r.checked}
              aria-current={r.current || undefined}
              aria-disabled={r.disabled || undefined}
              aria-haspopup={hasSub ? "menu" : undefined}
              aria-expanded={hasSub ? openSub === i : undefined}
              tabIndex={i === active ? 0 : -1}
              className={clsx(
                styles.item,
                i === active && styles.active,
                r.disabled && styles.disabled,
                r.danger && styles.danger,
              )}
              onPointerEnter={(e) => hover(i, { x: e.clientX, y: e.clientY })}
              onMouseEnter={(e) => hover(i, { x: e.clientX, y: e.clientY })}
              onPointerLeave={() => leave(i)}
              onMouseLeave={() => leave(i)}
              onClick={(e) => {
                const openChild = e.target instanceof Element && e.target.closest("[data-menu-submenu-arrow]") !== null;
                activate(i, e, openChild);
              }}
              // A native title over the dots would show beside their tooltip.
              title={more ? undefined : r.hint}
              {...(more ? tooltipAttrs(r.hint, undefined, true) : {})}
            >
              {numbers && (
                <span className={styles.mnemonic} data-menu-number={numbersOf[i]} aria-hidden={true}>
                  {numbersOf[i] ?? ""}
                </span>
              )}
              {iconColumn && (
                <span className={styles.icon} data-menu-icon={!r.checked && r.icon ? "" : undefined}>
                  {r.checked ? <Icon name="check" size={13} /> : r.icon ? <Icon name={r.icon} size={14} /> : null}
                </span>
              )}
              <span className={clsx(styles.label, split > 0 && styles.splitLabel)} title={r.hint ? undefined : r.label}>
                <MenuLabelText label={r.label} split={split} matches={labelMatches} />
              </span>
              {r.shortcut && (
                <span className={styles.shortcut} title={r.shortcut}>
                  {r.shortcut}
                </span>
              )}
              {(hasSub || (shortcutBesideArrow && r.shortcut)) && (
                <span
                  className={styles.subArrow}
                  aria-hidden="true"
                  data-menu-submenu-arrow={hasSub || undefined}
                  data-menu-submenu-more={more || undefined}
                  {...(more ? tooltipAttrs(tx("More Actions"), undefined, true) : {})}
                >
                  {hasSub && <Icon name={r.submenuIcon === "more" ? "more" : "chevron-right"} size={14} />}
                </span>
              )}
            </button>
            {hasSub && openSub === i && subAnchor && (
              <PickerPopup
                phoneView="actions"
                open
                aria-label={r.label}
                anchor={subAnchor}
                placement="right-start"
                offset={2}
                role="presentation"
                autoFocus={false}
                onClose={() => setOpenSub(null)}
                className={styles.popup}
              >
                <div ref={submenuRef} onPointerEnter={enterSubmenu}>
                  <MenuList
                    items={r.submenu!}
                    aria-label={phone ? r.label : undefined}
                    speedSearch={speedSearch}
                    onDone={onDone}
                    onCloseLevel={() => {
                      setOpenSub(null);
                      focusMenuItem(itemRefs.current[i]);
                    }}
                  />
                </div>
              </PickerPopup>
            )}
          </Fragment>
        );
      })}
    </div>
  );
}

export interface MenuProps {
  open: boolean;
  onClose: () => void;
  anchor: PopupAnchor;
  items: MenuItem[];
  title?: string;
  iconColumn?: boolean;
  placement?: Placement;
  maxWidthOverAnchor?: number;
  "aria-label"?: string;
  /** Numeric mnemonics on the first nine rows; see `MenuList`. */
  numbers?: boolean;
}

/** A dropdown menu anchored to an element or point. */
export function Menu({
  open,
  onClose,
  anchor,
  items,
  title,
  placement = "bottom-start",
  maxWidthOverAnchor,
  iconColumn,
  numbers,
  ...aria
}: MenuProps) {
  const heading = title ? tx(title) : undefined;
  const side = placement.startsWith("right") || placement.startsWith("left");
  const phone = useFormFactor((s) => s.formFactor === "phone");
  const Surface = side && phone ? PickerPopup : Popup;
  return (
    <Surface
      {...(side && phone && { phoneView: "actions" as const, "aria-label": aria["aria-label"] ?? heading })}
      open={open}
      onClose={onClose}
      anchor={anchor}
      placement={placement}
      role="presentation"
      autoFocus={false}
      maxWidthOverAnchor={maxWidthOverAnchor}
      className={clsx(
        styles.popup,
        heading && styles.titledPopup,
        maxWidthOverAnchor !== undefined && styles.anchorWidthPopup,
      )}
    >
      {heading && <div className={styles.menuHeading}>{heading}</div>}
      <MenuList
        items={items}
        onDone={onClose}
        onCloseLevel={side && phone ? onClose : undefined}
        iconColumn={iconColumn}
        numbers={numbers}
        aria-label={aria["aria-label"] ?? heading}
      />
    </Surface>
  );
}

// ---------------------------------------------------------------------------
// Context menus

type ContextMenuAnchor = { x: number; y: number } | "center";
type ContextMenuPosition = { x: number; y: number; centered?: false } | { centered: true };

interface ContextMenuState {
  menu:
    | (ContextMenuPosition & {
        items: MenuItem[];
        document: Document;
        title?: string;
        verbatimTitle?: boolean;
        numbers: boolean;
        id: number;
        /** The text selection the menu was opened on (see `restoreSelection`). */
        selection: Range[] | null;
        owner: Element | null;
        /** Where the right button went down when the press itself opened the menu (macOS). */
        press: { x: number; y: number } | null;
      })
    | null;
}

/**
 * The right button's press while it is held. macOS opens context menus on the press, and like
 * its native menus, releasing the button over a row after dragging there runs that row.
 */
let rightPress: { x: number; y: number } | null = null;
if (typeof window !== "undefined") {
  window.addEventListener(
    "mousedown",
    (e) => {
      if (e.button === 2) rightPress = { x: e.clientX, y: e.clientY };
    },
    true,
  );
  window.addEventListener(
    "mouseup",
    (e) => {
      if (e.button === 2) queueMicrotask(() => (rightPress = null));
    },
    true,
  );
}

/** A release farther than this from the press is a drag onto a row, not a plain right-click. */
const DRAG_RELEASE_DISTANCE = 4;

export const useContextMenuStore = create<ContextMenuState>(() => ({ menu: null }));
let menuSeq = 0;

export function showContextMenu(
  at: { clientX: number; clientY: number } | ContextMenuAnchor,
  items: MenuItem[],
  options?: { numbers?: boolean; owner?: Element | null; title?: string; verbatimTitle?: boolean },
) {
  const position: ContextMenuPosition =
    at === "center"
      ? { centered: true }
      : { x: "clientX" in at ? at.clientX : at.x, y: "clientY" in at ? at.clientY : at.y };
  const title = options?.title;
  const verbatimTitle = !!options?.verbatimTitle;
  const target = typeof at === "object" && "target" in at ? (at.target as Node | null) : null;
  const doc = options?.owner?.ownerDocument ?? target?.ownerDocument ?? focusedPopupDocument();
  useContextMenuStore.setState({
    menu: {
      ...position,
      document: doc,
      items: title ? [{ kind: "header", label: title, verbatim: verbatimTitle, persistent: true }, ...items] : items,
      title,
      verbatimTitle,
      numbers: !!options?.numbers,
      id: ++menuSeq,
      selection: textSelection(doc),
      owner: options?.owner ?? null,
      press: rightPress,
    },
  });
}

/** The page's text selection, unless it is in an editable element (editors keep their own). */
function textSelection(document: Document): Range[] | null {
  const sel = document.getSelection();
  if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
  const node = sel.anchorNode;
  const el = node instanceof Element ? node : node?.parentElement;
  if (!el || isEditable(el)) return null;
  return Array.from({ length: sel.rangeCount }, (_, i) => sel.getRangeAt(i).cloneRange());
}

function isEditable(el: Element | null): boolean {
  return !!el?.closest("input, textarea, [contenteditable]:not([contenteditable='false'])");
}

/**
 * WebKit drops a page's text selection when focus moves to another element, as when the menu
 * focuses its first row and when it gives focus back: put the selection the menu was opened on
 * back, so it stays highlighted while its Copy / Quote apply to it.
 */
function restoreSelection(doc: Document, ranges: readonly Range[]) {
  const sel = doc.getSelection();
  if (!sel || !sel.isCollapsed) return;
  // The chosen item moved focus into a field (Quote focuses the composer): its caret wins.
  if (isEditable(doc.activeElement)) return;
  if (!ranges.every((r) => r.startContainer.isConnected && r.endContainer.isConnected)) return;
  sel.removeAllRanges();
  for (const r of ranges) sel.addRange(r);
}

export function hideContextMenu() {
  useContextMenuStore.setState({ menu: null });
}

/** Renders the active context menu; mount once (the workbench does). */
export function ContextMenuHost() {
  const menu = useContextMenuStore((s) => s.menu);
  const phone = useFormFactor((s) => s.formFactor === "phone");
  const selection = menu?.selection ?? null;
  // The document the menu opened in: a detached tool window has a selection of its own.
  const menuDocument = menu?.document ?? document;
  const owner = menu?.owner ?? null;
  useLayoutEffect(() => {
    if (!owner) return;
    owner.setAttribute("data-context-menu-open", "");
    return () => owner.removeAttribute("data-context-menu-open");
  }, [owner]);
  // After the rows' layout effects: the first row has taken focus.
  useLayoutEffect(() => {
    if (!selection) return;
    restoreSelection(menuDocument, selection);
    // After the popup has given focus back; a click elsewhere selects afresh after this.
    return () => queueMicrotask(() => restoreSelection(menuDocument, selection));
  }, [selection, menuDocument]);
  const press = menu?.press ?? null;
  useEffect(() => {
    if (!press) return;
    const onUp = (e: MouseEvent) => {
      if (e.button !== 2) return;
      window.removeEventListener("mouseup", onUp, true);
      if (Math.hypot(e.clientX - press.x, e.clientY - press.y) <= DRAG_RELEASE_DISTANCE) return;
      const target = e.target instanceof Element ? e.target : null;
      const row = target?.closest<HTMLElement>('[role="menuitem"], [role="menuitemcheckbox"]');
      if (row) {
        if (row.getAttribute("aria-disabled") !== "true" && !row.hasAttribute("aria-haspopup")) row.click();
      } else if (!target?.closest('[role="menu"]')) hideContextMenu();
    };
    window.addEventListener("mouseup", onUp, true);
    return () => window.removeEventListener("mouseup", onUp, true);
  }, [press]);
  if (!menu) return null;
  // A shortcut can replace this menu in the store before React unmounts it.
  const close = () => {
    if (useContextMenuStore.getState().menu?.id === menu.id) hideContextMenu();
  };
  const label = menu.title ? (menu.verbatimTitle ? menu.title : tx(menu.title)) : tx("Actions");
  const items = phone && menu.title ? menu.items.slice(1) : menu.items;
  return (
    <PopupDocument.Provider value={menu.document}>
      <PickerPopup
        key={menu.id}
        phoneView="actions"
        phoneBack={false}
        verbatimTitle={menu.verbatimTitle}
        open
        aria-label={phone ? label : undefined}
        anchor={menu.centered ? "center" : { x: menu.x, y: menu.y }}
        placement="bottom-start"
        offset={2}
        role="presentation"
        autoFocus={false}
        onClose={close}
        className={styles.popup}
      >
        <MenuList
          items={items}
          numbers={menu.numbers}
          // As in IDEA, typing filters only choosers (titled or numbered); a plain context menu jumps by letter.
          speedSearch={menu.numbers || !!menu.title}
          onDone={close}
          aria-label={menu.title ? label : "Context menu"}
        />
      </PickerPopup>
    </PopupDocument.Provider>
  );
}
