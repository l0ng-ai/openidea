/**
 * Jump to Navigation Bar (⌘↑): IDEA's floating navigation bar over the
 * editor. ←/→ move between segments, ↓ / Enter open the segment's children
 * (folder contents, file / symbol members); Enter on a child opens it (a
 * folder becomes the next segment), Escape closes the list, then the bar.
 */
import { memo, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import clsx from "clsx";
import { defaultRangeExtractor, useVirtualizer, type Range } from "@tanstack/react-virtual";
import { create } from "zustand";
import { executeAction } from "@/platform/actions";
import { call, commands, isTauri, type OutlineItem } from "@/platform/ipc";
import { isMacHost } from "@/platform/keymap";
import { projectFolder, useProject } from "@/platform/project";
import { useProjectViewLead } from "@/workbench/contributions";
import {
  HighlightedText,
  Icon,
  listNavigate,
  pointerRests,
  Popup,
  revealHorizontally,
  revealVertically,
  T,
} from "@/ui";
import { useWidestItems, type TextWidth } from "@/ui/useWidestItems";
import { editorController, useEditorStatus } from "../controller";
import { useOutline } from "../model/document";
import { symbolChain } from "./outline";
import {
  dirChildren,
  filterNavChildren,
  iconOf,
  navSegments,
  stepSegment,
  symbolChildren,
  type NavChild,
  type NavChildMatch,
  type NavSegment,
} from "./navBar";
import styles from "./NavBarPopup.module.css";
import { tx } from "@/platform/i18n";

export const useNavBarPopup = create<{ open: boolean; seq: number }>(() => ({ open: false, seq: 0 }));

export function openNavBarPopup() {
  useNavBarPopup.setState((s) => ({ open: true, seq: s.seq + 1 }));
}

const close = () => useNavBarPopup.setState({ open: false });

export function revealNavFolder(path: string, closePopup: () => void) {
  closePopup();
  // Let the popup restore focus before the Project view takes it.
  setTimeout(() => void executeAction("navigate.selectInProjectView", path), 0);
}

export function NavBarPopup() {
  const open = useNavBarPopup((s) => s.open);
  // Closed nearly always: no subscription to the caret, which moves on every keystroke.
  return open ? <OpenNavBar /> : null;
}

function OpenNavBar() {
  const seq = useNavBarPopup((s) => s.seq);
  const status = useEditorStatus((s) => s.status);
  const project = useProject((s) => s.project);
  const lead = useProjectViewLead((s) => s.lead);
  const path = lead?.path ?? status?.path ?? project?.root;
  if (!path) return null;
  return (
    <NavBar key={seq} path={path} line={status?.line ?? 0} col={status?.col ?? 0} directory={lead?.dir ?? !status} />
  );
}

async function childrenOf(seg: NavSegment, outline: readonly OutlineItem[] | undefined): Promise<NavChild[]> {
  if (seg.kind === "dir") return isTauri() ? dirChildren(await call(commands.fsReadDir(seg.path))) : [];
  if (seg.kind === "file") return symbolChildren(seg.path, outline ?? []);
  return symbolChildren(seg.path, seg.item.children);
}

function anchorPoint(): { x: number; y: number } {
  const ed = editorController().activeSlot?.view?.dom;
  const r = (ed ?? document.querySelector("[data-editor-area]"))?.getBoundingClientRect();
  return r ? { x: r.left + 8, y: r.top + 4 } : { x: 80, y: 80 };
}

function isPrintableKey(e: KeyboardEvent): boolean {
  return e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey;
}

/** Delete, and ⌫ on macOS where that key is the one labelled delete. Speed search keeps ⌫ while it has text. */
function isDeleteKey(e: KeyboardEvent): boolean {
  return !e.ctrlKey && !e.metaKey && !e.altKey && (e.key === "Delete" || (e.key === "Backspace" && isMacHost()));
}

/** Runs the Project view's Delete… on the folders and files among `children` (symbols have no file to delete). */
async function deleteChildren(children: readonly NavChild[]): Promise<void> {
  const paths = children.filter((c) => c.kind !== "symbol").map((c) => c.path);
  if (paths.length) await executeAction("project.deletePaths", paths);
}

/** Rows from the anchor to the active row, which ⇧↑ / ⇧↓ extend; none without an anchor. */
function markedRows(anchor: number | null, active: number, count: number): ReadonlySet<number> {
  if (anchor === null) return new Set();
  const from = Math.max(0, Math.min(anchor, active));
  const to = Math.min(count - 1, Math.max(anchor, active));
  return new Set(Array.from({ length: Math.max(0, to - from + 1) }, (_, i) => from + i));
}

/** The anchor after a navigation key: ⇧↑ / ⇧↓ keep or start one, any other move drops it. */
function nextAnchor(e: KeyboardEvent, anchor: number | null, active: number): number | null {
  return e.shiftKey && (e.key === "ArrowUp" || e.key === "ArrowDown") ? (anchor ?? active) : null;
}

/** What Delete acts on: the marked rows, else the active one. */
function deleteTargets(matches: readonly NavChildMatch[], marked: ReadonlySet<number>, active: number): NavChild[] {
  const rows = marked.size ? [...marked].sort((a, b) => a - b) : [active];
  return rows.flatMap((i) => (matches[i] ? [matches[i].child] : []));
}

const DOUBLE_CLICK_MS = 500;

/**
 * Runs `reveal` when the press after a click on a folder makes it a double-click. The folder's
 * children already replaced its row by then, so that press may land on any of them or outside the popup.
 */
function onDoublePress(reveal: () => void): void {
  const stop = () => {
    clearTimeout(timer);
    window.removeEventListener("mousedown", press, true);
  };
  const press = (e: MouseEvent) => {
    stop();
    if (e.button !== 0 || e.detail !== 2) return;
    e.preventDefault();
    e.stopPropagation();
    reveal();
  };
  const timer = setTimeout(stop, DOUBLE_CLICK_MS);
  window.addEventListener("mousedown", press, true);
}

/** A longer list renders only the rows in view; up to here, scrolling rows in costs more than rendering them all. */
const RENDER_ALL = 200;
/** Height of a row at the default font size, until a long list measures its own. */
const ROW_HEIGHT = 18;
/** Rows the list shows without scrolling, as `max-height` in `NavBarPopup.module.css`. */
const PAGE = 20;

function widestRows(items: readonly NavChildMatch[], textWidth: TextWidth): NavChildMatch[] {
  return items
    .map((item) => {
      // Rows collapse spaces, which the canvas keeps; a folder's row also has the chevron.
      const label = item.child.label.replace(/[ \t\r\n]+/g, " ").replace(/^ | $/g, "");
      return { item, width: textWidth(label) + (item.child.kind === "dir" ? 16 : 0) };
    })
    .sort((a, b) => b.width - a.width)
    .slice(0, 16)
    .map(({ item }) => item);
}

/** Memoized: every key press and scroll renders the list again. */
const NavChildRow = memo(function NavChildRow({ child, indices }: NavChildMatch) {
  return (
    <>
      <Icon name={iconOf(child)} size={16} className={styles.rowIcon} />
      <span className={styles.rowLabel} title={child.label}>
        <HighlightedText text={child.label} indices={indices} />
      </span>
      {child.kind === "dir" && <Icon name="chevron-right" size={12} className={styles.rowChevron} />}
    </>
  );
});

function NavChildList({
  label,
  id,
  items,
  active,
  onSelect,
  onChoose,
  onRevealFolder,
  onKeyDown,
  query = "",
  marked,
}: {
  label: string;
  id: string;
  items: readonly NavChildMatch[] | null;
  /** The speed-search text, shown above the rows while the user types. */
  query?: string;
  active: number;
  onSelect: (index: number) => void;
  onChoose: (child: NavChild) => void;
  onRevealFolder: (path: string) => void;
  onKeyDown?: (e: KeyboardEvent) => void;
  /** Rows selected for Delete with ⇧↑ / ⇧↓. */
  marked?: ReadonlySet<number>;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const sizer = useRef<HTMLDivElement>(null);
  const rowHeight = useRef(ROW_HEIGHT);
  const long = !!items && items.length > RENDER_ALL;
  const fontProbe = useRef<HTMLSpanElement>(null);
  const widest = useWidestItems(fontProbe, long ? items : null, widestRows);
  const virtualizer = useVirtualizer({
    enabled: long,
    count: items?.length ?? 0,
    getScrollElement: () => ref.current,
    estimateSize: () => rowHeight.current,
    overscan: 8,
    initialRect: { width: 0, height: PAGE * ROW_HEIGHT },
    // Both ends stay rendered, so Home and End only scroll, and so does the active row, which
    // `aria-activedescendant` names.
    rangeExtractor: (range: Range) => {
      const rows = new Set([...defaultRangeExtractor(range), active]);
      for (let i = 0; i < PAGE + range.overscan; i++) rows.add(i).add(range.count - 1 - i);
      return [...rows].sort((a, b) => a - b);
    },
  });
  const totalSize = virtualizer.getTotalSize();
  // Rows grow with the UI font.
  useLayoutEffect(() => {
    const row = widest.length > 0 ? sizer.current?.lastElementChild : null;
    if (!row) return;
    const measure = () => {
      const height = parseFloat(getComputedStyle(row).height);
      if (!height || height === rowHeight.current) return;
      rowHeight.current = height;
      virtualizer.measure();
    };
    measure();
    const resize = new ResizeObserver(measure);
    resize.observe(row);
    return () => resize.disconnect();
  }, [widest, virtualizer]);
  // Another folder or search starts at the top; the effect below then reveals the active row.
  useLayoutEffect(() => {
    if (long && ref.current) ref.current.scrollTop = 0;
  }, [items, long]);
  useLayoutEffect(() => {
    const scroller = ref.current;
    const row = scroller?.querySelector<HTMLElement>(`[id="${id}-${active}"]`);
    if (!scroller || !row) return;
    const reveal = () => revealVertically(scroller, row);
    reveal();
    if (typeof ResizeObserver === "undefined") return;
    const resize = new ResizeObserver(reveal);
    resize.observe(scroller);
    return () => resize.disconnect();
  }, [active, items, id, totalSize]);

  const renderRow = (item: NavChildMatch, i: number, top?: number) => {
    const { child } = item;
    return (
      <div
        // Overloaded methods share their label.
        key={`${i}:${child.path}:${child.label}`}
        id={`${id}-${i}`}
        role="option"
        aria-selected={i === active || !!marked?.has(i)}
        aria-posinset={i + 1}
        aria-setsize={items?.length}
        className={clsx(styles.row, (i === active || marked?.has(i)) && styles.rowActive)}
        style={{ top }}
        onMouseEnter={(e) => !pointerRests(e) && onSelect(i)}
        onMouseMove={(e) => i !== active && !pointerRests(e) && onSelect(i)}
        onClick={(e) => {
          if (child.kind === "dir" && e.detail === 1) onDoublePress(() => onRevealFolder(child.path));
          onChoose(child);
        }}
      >
        <NavChildRow {...item} />
      </div>
    );
  };

  return (
    <>
      {query && (
        <div className={clsx(styles.query, items?.length === 0 && styles.noMatch)} role="status" aria-live="polite">
          <Icon name="search" size={14} />
          <span className={styles.queryText}>{query}</span>
        </div>
      )}
      <div
        ref={ref}
        id={id}
        className={styles.list}
        role="listbox"
        aria-label={label}
        aria-multiselectable={marked ? true : undefined}
        aria-activedescendant={items?.[active] ? `${id}-${active}` : undefined}
        tabIndex={0}
        data-autofocus
        onKeyDown={onKeyDown}
      >
        {items?.length === 0 && (
          <div className={styles.empty}>
            <T>Nothing here</T>
          </div>
        )}
        {long ? (
          <>
            {/* The rows in view don't size the popup: the widest ones do, hidden. */}
            <div ref={sizer} aria-hidden className={styles.sizer}>
              <span ref={fontProbe} className={styles.fontProbe} />
              {widest.map((item, i) => (
                // oxlint-disable-next-line react/no-array-index-key -- overloaded methods share path and label
                <div key={`${i}:${item.child.path}`} className={styles.row}>
                  <NavChildRow {...item} />
                </div>
              ))}
            </div>
            <div className={styles.rows} style={{ height: totalSize }}>
              {virtualizer.getVirtualItems().map(({ index, start }) => renderRow(items[index]!, index, start))}
            </div>
          </>
        ) : (
          items?.map((item, i) => renderRow(item, i))
        )}
      </div>
    </>
  );
}

function NavBar({ path, line, col, directory }: { path: string; line: number; col: number; directory: boolean }) {
  const project = useProject((s) => s.project);
  const outline = useOutline((s) => s[path]);
  const initial = useMemo(
    () => navSegments(projectFolder(project, path), path, outline ? symbolChain(outline, line, col) : [], directory),
    // The bar is a snapshot of where ⌘↑ was pressed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );
  const [segments, setSegments] = useState<NavSegment[]>(initial);
  const [active, setActive] = useState(() =>
    Math.max(0, directory ? initial.length - 1 : initial.findIndex((s) => s.kind === "file")),
  );
  const [list, setList] = useState<{
    seg: number;
    items: NavChild[];
    active: number;
    query: string;
    anchor: number | null;
  } | null>(null);
  const [childAnchor, setChildAnchor] = useState<HTMLButtonElement | null>(null);
  const listId = useId();
  const [anchor] = useState(anchorPoint);
  const strip = useRef<HTMLDivElement>(null);
  const buttons = useRef<Array<HTMLButtonElement | null>>([]);
  const request = useRef(0);
  const listSegment = list?.seg;
  const listItems = list?.items;
  const query = list?.query ?? "";
  const matches = useMemo(() => filterNavChildren(listItems ?? [], query), [listItems, query]);
  const listActive = list ? Math.min(list.active, Math.max(0, matches.length - 1)) : 0;

  const editQuery = (edit: (query: string) => string) => {
    setList((current) => (current ? { ...current, query: edit(current.query), active: 0, anchor: null } : current));
  };

  const closeList = () => {
    request.current++;
    setList(null);
  };

  const openList = async (index: number, segs = segments) => {
    const seg = segs[index];
    if (!seg) return;
    const id = ++request.current;
    setList((current) => (current ? { ...current, query: "", active: 0, anchor: null } : current));
    const items = await childrenOf(seg, outline).catch((): NavChild[] => []);
    if (id !== request.current) return;
    // Start on the child that leads to the next segment, like IDEA.
    const next = segs[index + 1];
    const at = next ? items.findIndex((c) => c.path === next.path && c.label === next.label) : -1;
    setList({ seg: index, items, active: Math.max(0, at), query: "", anchor: null });
  };

  const marked = useMemo(
    () => (list ? markedRows(list.anchor, listActive, matches.length) : new Set<number>()),
    [list, listActive, matches.length],
  );

  const remove = async (children: readonly NavChild[]) => {
    if (!list) return;
    await deleteChildren(children);
    void openList(list.seg);
  };

  const choose = (child: NavChild) => {
    if (!list) return;
    if (child.kind === "dir") {
      const segs: NavSegment[] = [
        ...segments.slice(0, list.seg + 1),
        { kind: "dir", path: child.path, label: child.label },
      ];
      setSegments(segs);
      setActive(segs.length - 1);
      void openList(segs.length - 1, segs);
      return;
    }
    close();
    if (child.kind === "file") void editorController().openFile(child.path, { focus: true });
    else {
      const p = child.item.selection_range.start;
      void editorController().openFile(child.path, { selection: { line: p.line, col: p.col }, focus: true });
    }
  };

  const move = (delta: number) => {
    const next = stepSegment(active, segments.length, delta);
    setActive(next);
    if (list) void openList(next);
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return;
    let handled = true;
    if (e.key === "ArrowLeft") move(-1);
    else if (e.key === "ArrowRight") move(1);
    else if (list) {
      if (e.key === "Escape" && list.query) editQuery(() => "");
      else if (isDeleteKey(e) && !list.query) {
        void remove(deleteTargets(matches, marked, listActive));
      } else if (e.key === "Backspace" && !e.ctrlKey && !e.metaKey && !e.altKey)
        editQuery((query) => query.slice(0, -1));
      else if (isPrintableKey(e)) editQuery((query) => query + e.key);
      else {
        const next = listNavigate(e.key, { items: matches, active: listActive });
        if (next !== null) setList({ ...list, active: next, anchor: nextAnchor(e, list.anchor, listActive) });
        else if (e.key === "Enter") {
          const child = matches[listActive];
          if (child) choose(child.child);
        } else handled = false;
      }
    } else if (e.key === "ArrowDown" || e.key === "Enter") void openList(active);
    else handled = false;
    if (handled) {
      e.preventDefault();
      e.stopPropagation();
    }
  };

  useLayoutEffect(() => {
    const row = strip.current;
    const current = buttons.current[active];
    if (!row || !current) return;
    const reveal = () => revealHorizontally(row, current);
    reveal();
    if (typeof ResizeObserver === "undefined") return;
    const resize = new ResizeObserver(reveal);
    resize.observe(row);
    return () => resize.disconnect();
  }, [active, segments]);
  useLayoutEffect(() => {
    setChildAnchor(listSegment === undefined ? null : (buttons.current[listSegment] ?? null));
  }, [listSegment, segments]);

  return (
    <Popup
      open
      anchor={anchor}
      placement="bottom-start"
      offset={0}
      onClose={close}
      aria-label="Navigation bar"
      className={styles.barPopup}
    >
      <div
        className={styles.root}
        tabIndex={0}
        data-autofocus
        onKeyDown={onKeyDown}
        role="toolbar"
        aria-label={tx("Navigation bar")}
      >
        <div className={styles.bar} ref={strip}>
          {segments.map((s, i) => (
            <span key={`${s.kind}:${s.path}:${s.label}`} className={styles.segmentWrap}>
              {i > 0 && <Icon name="chevron-right" size={12} className={styles.sep} />}
              <button
                ref={(el) => void (buttons.current[i] = el)}
                type="button"
                tabIndex={-1}
                className={clsx(styles.segment, i === active && styles.active)}
                aria-current={i === active ? "location" : undefined}
                aria-haspopup="listbox"
                aria-expanded={i === listSegment}
                aria-controls={i === listSegment ? listId : undefined}
                title={s.label}
                onClick={(e) => {
                  if (s.kind === "dir" && e.detail > 1) return;
                  setActive(i);
                  void openList(i);
                }}
                onDoubleClick={s.kind === "dir" ? () => revealNavFolder(s.path, close) : undefined}
              >
                <Icon name={iconOf(s)} size={14} className={styles.rowIcon} />
                <span className={styles.rowLabel}>{s.label}</span>
              </button>
            </span>
          ))}
        </div>
        {list && childAnchor && (
          <Popup
            open
            anchor={childAnchor}
            placement="bottom-start"
            onClose={closeList}
            aria-label={tx("Children")}
            className={styles.childPopup}
          >
            <NavChildList
              id={listId}
              label={tx("Children")}
              items={matches}
              query={list.query}
              active={listActive}
              marked={marked}
              onSelect={(i) => setList((current) => (current ? { ...current, active: i, anchor: null } : current))}
              onChoose={choose}
              onRevealFolder={(path) => revealNavFolder(path, close)}
            />
          </Popup>
        )}
      </div>
    </Popup>
  );
}

/**
 * The status bar navigation bar's popup (as IDEA's navigation bar): clicking
 * a segment lists its children; a folder lists its own (← goes back), a file
 * or symbol opens.
 */
export function NavChildrenPopup({
  segment,
  anchor,
  openAbove = true,
  label,
  onClose,
}: {
  segment: NavSegment;
  anchor: HTMLElement;
  openAbove?: boolean;
  label?: string;
  onClose: () => void;
}) {
  const [stack, setStack] = useState<NavSegment[]>([segment]);
  const top = stack[stack.length - 1]!;
  const outline = useOutline((s) => s[top.path]);
  const [loaded, setLoaded] = useState<{ top: NavSegment; items: NavChild[] } | null>(null);
  const [active, setActive] = useState(0);
  const [reload, setReload] = useState(0);
  const [rangeFrom, setRangeFrom] = useState<number | null>(null);
  const [queryState, setQueryState] = useState({ top, query: "" });
  const listId = useId();
  const items = loaded?.top === top ? loaded.items : null;
  const query = queryState.top === top ? queryState.query : "";
  const matches = useMemo(() => filterNavChildren(items ?? [], query), [items, query]);
  const activeIndex = Math.min(active, Math.max(0, matches.length - 1));
  const marked = useMemo(
    () => markedRows(rangeFrom, activeIndex, matches.length),
    [rangeFrom, activeIndex, matches.length],
  );

  const editQuery = (edit: (query: string) => string) => {
    setQueryState({ top, query: edit(query) });
    setActive(0);
    setRangeFrom(null);
  };

  useEffect(() => {
    let alive = true;
    void childrenOf(top, outline)
      .catch((): NavChild[] => [])
      .then((list) => {
        if (!alive) return;
        setLoaded({ top, items: list });
        setActive(0);
      });
    return () => {
      alive = false;
    };
  }, [top, outline, reload]);
  const choose = (child: NavChild) => {
    if (child.kind === "dir") {
      setQueryState({ top, query: "" });
      return setStack((s) => [...s, { kind: "dir", path: child.path, label: child.label }]);
    }
    onClose();
    if (child.kind === "file") void editorController().openFile(child.path, { focus: true });
    else {
      const p = child.item.selection_range.start;
      void editorController().openFile(child.path, { selection: { line: p.line, col: p.col }, focus: true });
    }
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return;
    let handled = true;
    if (e.key === "Escape" && query) editQuery(() => "");
    else if (isDeleteKey(e) && !query) {
      setRangeFrom(null);
      void deleteChildren(deleteTargets(matches, marked, activeIndex)).then(() => setReload((n) => n + 1));
    } else if (e.key === "Backspace" && !e.ctrlKey && !e.metaKey && !e.altKey) editQuery((value) => value.slice(0, -1));
    else if (isPrintableKey(e)) editQuery((value) => value + e.key);
    else {
      const next = listNavigate(e.key, { items: matches, active: activeIndex, wrap: !e.shiftKey });
      if (next !== null) {
        setRangeFrom(nextAnchor(e, rangeFrom, activeIndex));
        setActive(next);
      } else if (e.key === "Enter" || (e.key === "ArrowRight" && matches[activeIndex]?.child.kind === "dir")) {
        const child = matches[activeIndex]?.child;
        if (child) choose(child);
      } else if (e.key === "ArrowLeft" && stack.length > 1) {
        setQueryState({ top, query: "" });
        setStack((s) => s.slice(0, -1));
      } else handled = false;
    }
    if (handled) {
      e.preventDefault();
      e.stopPropagation();
    }
  };

  return (
    <Popup
      open
      anchor={anchor}
      placement={openAbove ? "top-start" : "bottom-start"}
      onClose={onClose}
      aria-label={label ?? top.label}
      className={styles.childPopup}
    >
      {stack.length > 1 && (
        <div className={styles.childHeader}>
          <Icon name={iconOf(top)} size={16} className={styles.rowIcon} />
          <span className={styles.rowLabel} title={top.label}>
            {top.label}
          </span>
        </div>
      )}
      <NavChildList
        id={listId}
        label={top.label}
        items={items ? matches : null}
        query={query}
        active={activeIndex}
        marked={marked}
        onSelect={(i) => {
          setRangeFrom(null);
          setActive(i);
        }}
        onChoose={choose}
        onRevealFolder={(path) => revealNavFolder(path, onClose)}
        onKeyDown={onKeyDown}
      />
    </Popup>
  );
}
