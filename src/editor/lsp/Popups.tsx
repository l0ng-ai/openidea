/** React popups for LSP editor features, rendered as a workbench overlay. */
import { openCodeLocation } from "@/editor/api";
import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type KeyboardEvent,
} from "react";
import clsx from "clsx";
import {
  Checkbox,
  Dialog,
  HighlightedText,
  Icon,
  IconButton,
  Input,
  List,
  MenuList,
  PickerPopup,
  Popup,
  Radio,
  Select,
  Spinner,
  SymbolBadge,
  fileIconName,
  firstSelectable,
  fuzzyMatch,
  selectableText,
  T,
} from "@/ui";
import { basename, relativeDir, relativePath, useProject } from "@/platform/project";
import {
  closePopup,
  updatePopup,
  useLspPopup,
  type DefinitionTarget,
  type ListPopupItem,
  type ListPreview,
  type LspPopup,
  type PopupPoint,
} from "./popupStore";
import { DOC_MIN_HEIGHT, DOC_MIN_WIDTH, loadDocSize, saveDocSize, useDocWindow } from "./docs";
import { DocView, DomContent } from "./DocView";
import { renderCode } from "./markdown";
import { describeSummary, type WorkspaceEditFileSummary } from "./workspaceEdit";
import { searchInComments, setSearchInComments } from "./renameOptions";
import { useFileColors } from "@/workbench/fileColors";
import styles from "./Popups.module.css";
import fieldsetStyles from "@/ui/DialogFieldset.module.css";
import { tx } from "@/platform/i18n";
import { executeAction } from "@/platform/actions";
import { isImeKey } from "@/platform/ime";
import { useRowHeight } from "@/ui/density";
import { topPopupElement } from "@/ui/popupState";
import { screenInsets } from "@/ui/screenInsets";
import { FilePreviewPopup } from "./FilePreviewPopup";

export function BulbIcon({ fix }: { fix?: boolean }) {
  return <Icon name={fix ? "bulb-fix" : "bulb"} size={16} className={styles.bulb} />;
}

function ItemIcon({ item }: { item: ListPopupItem }) {
  if (item.symbol) return <SymbolBadge kind={item.symbol} />;
  if (item.icon === "bulb" || item.icon === "bulb-fix") return <BulbIcon fix={item.icon === "bulb-fix"} />;
  if (item.icon) return <Icon name={item.icon} size={14} className={styles.itemIcon} />;
  return <span className={styles.iconSpacer} />;
}

const NO_PREVIEW: ListPreview = { kind: "text", text: "Preview isn't available for this action" };
const PREVIEW_FAILED: ListPreview = { kind: "text", text: "Could not load the preview" };
const SLOW_PREVIEW_MS = 400;

// The preview source is read when the popup renders, e.g. as the selection moves; no need to follow it.
const neverChanges = () => () => {};
const noSource = () => undefined;

/**
 * A box of its own beside the list, so the list's size and place don't depend on it.
 * `busy`: `preview` is still the previous row's, until the selected row's is ready.
 */
function ListPreviewPanel({
  preview,
  busy,
  className,
  themeClasses,
  style,
}: {
  preview: ListPreview | null;
  busy: boolean;
  className?: string;
  themeClasses?: string;
  style: CSSProperties;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (ref.current) ref.current.scrollTop = 0;
  }, [preview]);
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (!busy) return;
    const timer = setTimeout(() => setSlow(true), SLOW_PREVIEW_MS);
    return () => {
      clearTimeout(timer);
      setSlow(false);
    };
  }, [busy]);
  // Nothing to show yet: no empty box.
  if (!preview && !slow) return null;
  return (
    <div
      ref={ref}
      className={clsx(styles.previewPanel, className)}
      style={style}
      role="region"
      aria-label={tx("Preview")}
      aria-busy={busy || undefined}
    >
      {slow && (
        <div className={clsx(styles.previewLoading, preview && styles.overPreview)}>
          <Spinner size={12} label={tx("Loading preview…")} />
        </div>
      )}
      {/* The editor theme sets `position`: not on the box placed beside the list. */}
      <div className={clsx(styles.previewContent, themeClasses)}>
        {!preview ? null : preview.kind === "text" ? (
          <div className={styles.previewText}>{tx(preview.text)}</div>
        ) : (
          <pre className={styles.diff}>
            {preview.lines.map((l, i) => (
              <div
                // oxlint-disable-next-line react/no-array-index-key -- diff lines repeat; position is the identity
                key={i}
                className={clsx(styles.diffLine, styles[`diff-${l.kind}`])}
              >
                {l.kind === "gap" ? "⋯" : l.text || " "}
              </div>
            ))}
            {preview.note && <div className={styles.previewText}>{preview.note}</div>}
          </pre>
        )}
      </div>
    </div>
  );
}

const PREVIEW_WIDTH = 420;
const PREVIEW_MIN_WIDTH = 300;
const PREVIEW_MAX_HEIGHT = 300;
/** `--space-1` */
const PREVIEW_GAP = 4;
const MIN_SIDE_BY_SIDE_WIDTH = 660;
const MAX_LIST_ROWS = 12;
/** The popup's header, the space under its rows and its border. */
const LIST_CHROME_HEIGHT = 34;
/** `Popup`'s distance from its anchor and from the window's edges. */
const ANCHOR_OFFSET = 4;
const WINDOW_EDGE = 6;
const TARGET_POPUP_SIZE_KEY = "openidea.lsp.targetPopupSize";
const TARGET_MIN_WIDTH = 280;
const TARGET_MIN_HEIGHT = 76;

function loadTargetPopupSize(key: string): { w: number; h: number } | null {
  try {
    const v = JSON.parse(localStorage.getItem(key) ?? "null") as {
      w?: unknown;
      h?: unknown;
    } | null;
    if (
      typeof v?.w === "number" &&
      typeof v.h === "number" &&
      Number.isFinite(v.w) &&
      Number.isFinite(v.h) &&
      v.w > 0 &&
      v.h > 0
    ) {
      if (typeof window === "undefined") {
        return { w: Math.max(TARGET_MIN_WIDTH, v.w), h: Math.max(TARGET_MIN_HEIGHT, v.h) };
      }
      const win = usableWindow();
      const maxW = Math.max(0, win.right - win.left);
      const maxH = Math.max(0, win.bottom - win.top);
      return {
        w: maxW > 0 ? Math.min(Math.max(TARGET_MIN_WIDTH, v.w), maxW) : Math.max(TARGET_MIN_WIDTH, v.w),
        h: maxH > 0 ? Math.min(Math.max(TARGET_MIN_HEIGHT, v.h), maxH) : Math.max(TARGET_MIN_HEIGHT, v.h),
      };
    }
  } catch {
    // Storage unavailable: the chooser opens at its default size.
  }
  return null;
}

function saveTargetPopupSize(key: string, size: { w: number; h: number }) {
  try {
    localStorage.setItem(key, JSON.stringify(size));
  } catch {
    // Storage unavailable: the next chooser opens at its default size.
  }
}

function usableWindow() {
  const insets = screenInsets();
  return {
    width: window.innerWidth,
    height: window.innerHeight,
    left: insets.left + WINDOW_EDGE,
    top: insets.top + WINDOW_EDGE,
    right: window.innerWidth - insets.right - WINDOW_EDGE,
    bottom: window.innerHeight - insets.bottom - WINDOW_EDGE,
  };
}

/**
 * Where a list popup and its preview go. Independent of the preview shown, so the list never moves:
 * the side of the caret is chosen by the largest sizes both can get.
 */
function previewLayout(
  win: ReturnType<typeof usableWindow>,
  point: PopupPoint,
  list: { width: number; height: number; maxHeight: number },
) {
  const x = Math.max(win.left, Math.min(point.x, win.right - list.width));
  const y = Math.max(win.top, Math.min(point.y, win.bottom));
  const roomRight = win.right - x - list.width - PREVIEW_GAP;
  const roomLeft = x - win.left - PREVIEW_GAP;
  const stacked = win.width <= MIN_SIDE_BY_SIDE_WIDTH || Math.max(roomRight, roomLeft) < PREVIEW_MIN_WIDTH;
  const right = roomRight >= PREVIEW_WIDTH || roomRight >= roomLeft;
  const previewHeight = stacked ? Math.min(PREVIEW_MAX_HEIGHT, 0.4 * win.height) : PREVIEW_MAX_HEIGHT;
  const needed = stacked ? list.maxHeight + PREVIEW_GAP + previewHeight : Math.max(list.maxHeight, previewHeight);
  const roomBelow = win.bottom - y - ANCHOR_OFFSET;
  const roomAbove = y - win.top - ANCHOR_OFFSET;
  const above = roomBelow < needed && roomAbove > roomBelow;
  const room = Math.max(120, above ? roomAbove : roomBelow);
  const listMaxHeight = stacked ? Math.max(room / 2, room - PREVIEW_GAP - 120) : room;
  return {
    above,
    side: stacked ? ("stacked" as const) : right ? ("right" as const) : ("left" as const),
    listMaxHeight,
    previewWidth: stacked ? list.width : Math.min(PREVIEW_WIDTH, right ? roomRight : roomLeft),
    // Whole pixels: a fractional list height must not push a stacked preview past the window edge.
    previewMaxHeight: Math.floor(
      Math.min(previewHeight, stacked ? room - PREVIEW_GAP - Math.ceil(Math.min(list.height, listMaxHeight)) : room),
    ),
  };
}

type ListPopupRow =
  | { kind: "action"; item: ListPopupItem; match: number[] | null }
  | { kind: "section"; key: string; label?: string };

const isListSection = (row: ListPopupRow) => row.kind === "section";
const dividerHeight = (row: ListPopupRow) => (row.kind === "section" && !row.label ? 9 : undefined);

function listPopupRows(items: ListPopupItem[], query: string): ListPopupRow[] {
  const rows: ListPopupRow[] = [];
  let previous: string | undefined;
  for (const item of items) {
    const match = query ? fuzzyMatch(item.label, query) : null;
    if (query && match === null) continue;
    const { section } = item;
    if (section?.id !== previous && (section?.label || rows.length)) {
      rows.push({ kind: "section", key: `section:${rows.length}`, label: section?.label });
    }
    rows.push({ kind: "action", item, match });
    previous = section?.id;
  }
  return rows;
}

function ListPopup({ popup }: { popup: Extract<LspPopup, { kind: "list" }> }) {
  const copyPath = popup.layout === "copyPath";
  const [query, setQuery] = useState("");
  const rows = useMemo(() => listPopupRows(popup.items, query), [popup.items, query]);
  const firstEnabled = rows.findIndex((row) => row.kind === "action" && !row.item.disabled);
  const [activeId, setActiveId] = useState<string | null>(null);
  const selected = rows.findIndex((row) => row.kind === "action" && row.item.id === activeId);
  const activeIndex =
    selected >= 0 ? selected : firstEnabled >= 0 ? firstEnabled : firstSelectable(rows, isListSection);
  const activeRow = rows[activeIndex];
  const activeItem = activeRow?.kind === "action" ? activeRow.item : undefined;
  const showIcons = !popup.compact || popup.items.some((item) => item.icon || item.symbol);
  const hasTargets = popup.items.some((item) => item.target);
  const targetChooser = hasTargets && !popup.preview && !copyPath;
  const sizeKey = `${TARGET_POPUP_SIZE_KEY}.${popup.targetKind ?? "declaration"}`;
  const [initialSize] = useState(() => (targetChooser ? loadTargetPopupSize(sizeKey) : null));
  const fileColors = useFileColors("navigation");

  // Choosers highlight what the selected row would act on.
  useEffect(() => activeItem?.onActive?.(), [activeItem]);

  const { preview: fetchPreview, previewSource } = popup;
  const previewable =
    !!fetchPreview && !!activeItem && !activeItem.disabled && (popup.hasPreview?.(activeItem) ?? true);
  const source = useSyncExternalStore(neverChanges, previewSource ?? noSource);
  // Keyed by the item, not its id: replaced items may reuse an id for another action.
  const [previews, setPreviews] = useState<ReadonlyMap<ListPopupItem, { data: ListPreview; source: unknown }>>(
    new Map(),
  );
  const cached = activeItem && previews.get(activeItem);
  const cachedPreview = cached && cached.source === source ? cached.data : undefined;
  // The preview panel and the row its content belongs to. Once open it stays until the popup closes.
  const [panel, setPanel] = useState<{ item?: ListPopupItem; data: ListPreview | null } | null>(null);
  if (!panel) {
    if (previewable) setPanel({ item: undefined, data: null });
  } else if (panel.item !== activeItem) {
    if (!activeItem) setPanel({ item: undefined, data: null });
    else if (!previewable) setPanel({ item: activeItem, data: NO_PREVIEW });
    else if (cachedPreview) setPanel({ item: activeItem, data: cachedPreview });
  }
  const [viewport, setViewport] = useState(usableWindow);
  useEffect(() => {
    if (!fetchPreview) return;
    const resize = () => setViewport(usableWindow());
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, [fetchPreview]);
  useEffect(() => {
    if (!fetchPreview || !activeItem || !previewable || cachedPreview) return;
    const ctrl = new AbortController();
    // Moving quickly through the list must not queue a resolve per row.
    const timer = setTimeout(() => {
      const show = (data: ListPreview | null) => {
        if (ctrl.signal.aborted) return;
        if (data) setPreviews((known) => new Map(known).set(activeItem, { data, source }));
        setPanel({ item: activeItem, data: data ?? NO_PREVIEW });
      };
      fetchPreview(activeItem, ctrl.signal).then(
        show,
        () => !ctrl.signal.aborted && setPanel({ item: activeItem, data: PREVIEW_FAILED }),
      );
    }, 120);
    return () => {
      clearTimeout(timer);
      ctrl.abort();
    };
  }, [activeItem, previewable, cachedPreview, fetchPreview, source]);

  const activate = (item: ListPopupItem) => {
    if (item.disabled) return;
    closePopup();
    void item.run();
  };

  // IDEA's right-arrow menu of a row (inspection options of a fix).
  const bodyRef = useRef<HTMLDivElement>(null);
  const [sub, setSub] = useState<{ item: ListPopupItem; anchor: Element } | null>(null);
  const openSub = (item: ListPopupItem, row?: Element | null) => {
    if (!item.submenu?.length || item.disabled || !bodyRef.current) return;
    const anchor = row ?? bodyRef.current.querySelector('[role="option"][aria-selected="true"]') ?? bodyRef.current;
    setSub({ item, anchor });
  };
  const closeSub = () => {
    setSub(null);
    bodyRef.current?.querySelector<HTMLElement>('[role="listbox"]')?.focus();
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.key === "ArrowRight" && activeItem?.submenu?.length) {
      e.preventDefault();
      openSub(activeItem);
    } else if (popup.numbered && !query && /^[1-9]$/.test(e.key)) {
      const item = popup.items[Number(e.key) - 1];
      e.preventDefault();
      if (item) activate(item);
    } else if (e.key === "Backspace" && query) {
      setQuery(query.slice(0, -1));
      setActiveId(null);
      e.preventDefault();
    } else if (e.key.length === 1 && !(e.key === " " && !query)) {
      setQuery(query + e.key);
      setActiveId(null);
      e.preventDefault();
    }
  };

  const rowHeight = useRowHeight();
  const height = Math.min(
    MAX_LIST_ROWS * rowHeight,
    rows.reduce((sum, row) => sum + (dividerHeight(row) ?? rowHeight), 0) || rowHeight,
  );
  // Rows are virtualized (absolutely positioned), so size the popup from the content.
  const width = useMemo(() => {
    const chars = Math.max(
      popup.title.length + (popup.pin ? 4 : 0),
      ...popup.items.map(
        (i) =>
          i.label.length +
          (i.leadingDetail?.length ?? 0) +
          (i.preview?.length ?? 0) +
          (i.detail?.length ?? 0) +
          (i.target ? i.target.path.length + (i.target.container?.length ?? 0) + 3 : 0) +
          (i.shortcut?.length ?? 0),
      ),
    );
    const padding = popup.compact ? 44 + (showIcons ? 20 : 0) : 90;
    return Math.min(720, Math.max(popup.compact ? 272 : 320, chars * 7 + padding + (popup.numbered ? 16 : 0)));
  }, [popup, showIcons]);
  // The stylesheet's minimum and maximum width of `.listPopup`.
  const boxWidth = Math.min(Math.max(width, popup.compact ? 0 : 360), 720, 0.9 * viewport.width);
  const layout =
    fetchPreview &&
    previewLayout(viewport, popup.anchor === "center" ? { x: (viewport.width - boxWidth) / 2, y: 0 } : popup.anchor, {
      width: boxWidth,
      height: height + LIST_CHROME_HEIGHT,
      maxHeight: MAX_LIST_ROWS * rowHeight + LIST_CHROME_HEIGHT,
    });
  const leadingDetailChars = Math.max(0, ...popup.items.map((item) => item.leadingDetail?.length ?? 0));
  const popupSize = {
    ...(!copyPath && !targetChooser && { width }),
    ...(targetChooser && { "--list-width": `${width}px` }),
    ...(layout && { maxHeight: layout.listMaxHeight }),
    "--list-leading-detail-width": `${leadingDetailChars + 1}ch`,
  } as CSSProperties;
  const indexOf = (item: ListPopupItem) => popup.items.indexOf(item);
  return (
    <Popup
      open
      anchor={copyPath && popup.anchor === "center" ? "top-center" : popup.anchor}
      placement={layout?.above ? "top-start" : undefined}
      onClose={closePopup}
      aria-label={popup.title}
      resizable={copyPath || targetChooser ? "both" : undefined}
      minWidth={targetChooser ? TARGET_MIN_WIDTH : undefined}
      minHeight={targetChooser ? TARGET_MIN_HEIGHT : undefined}
      initialSize={targetChooser ? initialSize : undefined}
      onResized={targetChooser ? (size) => saveTargetPopupSize(sizeKey, size) : undefined}
      className={clsx(
        styles.listPopup,
        hasTargets && styles.targetPopup,
        copyPath && styles.copyPathPopup,
        popup.compact && styles.compactListPopup,
        layout && styles.withPreview,
        popup.anchor === "center" && styles.centeredList,
      )}
      style={popupSize}
    >
      <div className={styles.listMain} data-testid="list-popup" aria-busy={popup.busy || undefined}>
        {/* A plugin's untitled gutter menu has no header until there is something to show. */}
        {(popup.title || popup.busy || query || popup.pin) && (
          <div className={styles.listHeader}>
            <span className={styles.listTitle}>{popup.title}</span>
            {popup.busy && <Spinner size={12} />}
            {query && <span className={styles.query}>{query}</span>}
            {popup.pin && (
              <IconButton
                icon="pin"
                size="small"
                title={popup.pin.label}
                onClick={() => {
                  const run = popup.pin!.run;
                  closePopup();
                  run();
                }}
              />
            )}
          </div>
        )}
        <div ref={bodyRef} onKeyDown={onKeyDown} className={styles.listBody} style={{ height }}>
          <List
            items={rows}
            getKey={(row) => (row.kind === "section" ? row.key : row.item.id)}
            isSection={isListSection}
            sectionHeightOf={dividerHeight}
            renderSection={(row) =>
              row.kind === "section" && row.label ? <T>{row.label}</T> : <span className={styles.listDivider} />
            }
            activeIndex={activeIndex}
            onActiveChange={(index) => {
              const row = rows[index];
              setActiveId(row?.kind === "action" ? row.item.id : null);
            }}
            hoverSelects
            autoFocus
            aria-label={popup.title}
            rowTint={(row) =>
              fileColors && row.kind === "action" && row.item.location ? fileColors(row.item.location.path) : undefined
            }
            onActivate={(row) => row.kind === "action" && activate(row.item)}
            empty={
              popup.busy ? (
                <span className={styles.empty}>
                  <T>Computing…</T>
                </span>
              ) : (
                <span className={styles.empty}>
                  <T>Nothing matches</T>
                </span>
              )
            }
            renderItem={(row) => {
              if (row.kind !== "action") return null;
              const { item, match } = row;
              const n = popup.numbered && !query ? indexOf(item) + 1 : 0;
              const name = <HighlightedText className={styles.label} text={item.label} indices={match} tone="accent" />;
              const shortcut = item.shortcut && <span className={styles.shortcut}>{item.shortcut}</span>;
              return (
                <div
                  className={clsx(styles.item, item.disabled && styles.disabled, item.emphasis && styles.emphasis)}
                  title={item.disabled ?? undefined}
                  data-testid="list-popup-item"
                  data-path={item.location?.path}
                  data-line={item.location?.line}
                >
                  {leadingDetailChars > 0 && (
                    <span className={styles.leadingDetail} title={item.leadingDetail}>
                      {item.leadingDetail}
                    </span>
                  )}
                  {popup.numbered && <span className={styles.mnemonic}>{n > 0 && n <= 9 ? n : ""}</span>}
                  {showIcons && <ItemIcon item={item} />}
                  {item.target ? (
                    <span className={styles.targetIdentity}>
                      {name}
                      {item.target.container && (
                        <span className={styles.targetContainer} title={item.target.container}>
                          ({item.target.container})
                        </span>
                      )}
                    </span>
                  ) : (
                    name
                  )}
                  {copyPath && shortcut}
                  {item.preview && (
                    <span className={styles.preview} title={item.preview}>
                      {copyPath ? <bdi>{item.preview}</bdi> : item.preview}
                    </span>
                  )}
                  {!item.target && !copyPath && <span className={styles.spacer} />}
                  {item.target && (
                    <span className={styles.targetPath} title={item.target.path}>
                      <bdi>{item.target.path}</bdi>
                    </span>
                  )}
                  {item.detail && <span className={styles.detail}>{item.detail}</span>}
                  {!copyPath && shortcut}
                  {item.submenu?.length ? (
                    <button
                      type="button"
                      tabIndex={-1}
                      className={styles.subArrow}
                      aria-label={`${item.label} options`}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={(e) => {
                        e.stopPropagation();
                        openSub(item, e.currentTarget.closest('[role="option"]'));
                      }}
                    >
                      <Icon name="chevron-right" size={14} />
                    </button>
                  ) : null}
                </div>
              );
            }}
          />
        </div>
      </div>
      {panel && layout && (
        <ListPreviewPanel
          preview={panel.data}
          busy={panel.item !== activeItem}
          className={clsx(styles[`preview-${layout.side}`], layout.above && styles.previewAbove)}
          themeClasses={popup.themeClasses}
          style={{ width: layout.previewWidth, maxHeight: layout.previewMaxHeight }}
        />
      )}
      {sub?.item.submenu && (
        <PickerPopup
          phoneView="actions"
          open
          aria-label={sub.item.label}
          anchor={sub.anchor}
          placement="right-start"
          offset={2}
          role="presentation"
          autoFocus={false}
          onClose={closeSub}
          className={styles.subMenu}
        >
          <MenuList items={sub.item.submenu} aria-label={sub.item.label} onDone={closePopup} onCloseLevel={closeSub} />
        </PickerPopup>
      )}
    </Popup>
  );
}

function RenamePopup({ popup }: { popup: Extract<LspPopup, { kind: "rename" }> }) {
  const [value, setValue] = useState(popup.initial);
  const ref = useRef<HTMLInputElement>(null);
  const suggestions = popup.suggestions ?? [];
  useEffect(() => {
    ref.current?.select();
  }, []);
  const submit = (name = value.trim()) => {
    closePopup();
    popup.onSubmit(name);
  };
  const pick = (delta: number) => {
    if (!suggestions.length) return false;
    const i = suggestions.indexOf(value.trim());
    const next = suggestions[(i + delta + suggestions.length) % suggestions.length]!;
    setValue(next);
    requestAnimationFrame(() => ref.current?.select());
    return true;
  };
  return (
    <Popup
      open
      anchor={popup.anchor}
      placement="bottom-start"
      onClose={closePopup}
      aria-label={popup.title}
      className={styles.renamePopup}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <label className={styles.renameLabel} htmlFor="lsp-rename-input">
          {popup.title}
        </label>
        <Input
          id="lsp-rename-input"
          ref={ref}
          mono
          data-autofocus
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onKeyDown={(e) => {
            if ((e.key === "ArrowDown" || e.key === "ArrowUp") && pick(e.key === "ArrowDown" ? 1 : -1))
              e.preventDefault();
          }}
          invalid={!popup.allowEmpty && !value.trim()}
          aria-label="New name"
        />
        {suggestions.length > 1 && (
          <ul className={styles.renameSuggestions} aria-label={tx("Suggested names")}>
            {suggestions.map((s) => (
              <li key={s}>
                <button
                  type="button"
                  className={clsx(styles.renameSuggestion, s === value.trim() && styles.renameSuggestionActive)}
                  onClick={() => submit(s)}
                >
                  {s}
                </button>
              </li>
            ))}
          </ul>
        )}
        {popup.note && <div className={styles.renameNote}>{popup.note}</div>}
        <div className={styles.renameHint}>{popup.hint ?? "↵ Rename · Esc Cancel"}</div>
      </form>
    </Popup>
  );
}

function SymbolRenameDialog({ popup }: { popup: Extract<LspPopup, { kind: "symbolRename" }> }) {
  const [value, setValue] = useState(popup.initial);
  const [comments, setComments] = useState(searchInComments);
  const field = useId();
  const name = value.trim();
  const [validation, setValidation] = useState<{ name: string; reason: string | null } | null>(null);
  const validate = popup.validate;
  const pending = !!validate && !!name && validation?.name !== name;
  const reason = validation?.name === name ? validation.reason : null;
  useEffect(() => {
    if (!validate || !name) return;
    let current = true;
    const timer = setTimeout(() => {
      void validate(name).then(
        (reason) => {
          if (current) setValidation({ name, reason });
        },
        (error: unknown) => {
          if (current) setValidation({ name, reason: error instanceof Error ? error.message : String(error) });
        },
      );
    }, 150);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [validate, name]);
  return (
    <Dialog
      open
      title="Rename"
      aria-label={popup.title}
      onClose={closePopup}
      blockWorkbenchShortcuts
      width={440}
      buttons={[
        {
          label: "Rename",
          role: "default",
          disabled: !name || pending || !!reason,
          onClick: () => {
            if (!name || pending || reason) return;
            closePopup();
            if (popup.commentsOption) setSearchInComments(comments);
            popup.onSubmit(name);
          },
        },
        { label: "Cancel", role: "cancel" },
      ]}
    >
      <div className={popup.themeClasses}>
        <div className={styles.symbolRename}>
          <div className={styles.renameContext}>{popup.title}</div>
          <label htmlFor={field}>
            <T>New name</T>
          </label>
          <Input
            id={field}
            className={styles.renameField}
            mono
            data-autofocus
            autoSelect
            value={value}
            onChange={(e) => {
              if (e.target.value.trim() !== name) setValidation(null);
              setValue(e.target.value);
            }}
            invalid={!name || !!reason}
            aria-describedby={validate ? `${field}-validation` : undefined}
          />
          {validate && (
            <div
              id={`${field}-validation`}
              className={clsx(styles.symbolRenameNote, reason && styles.symbolRenameError)}
              aria-live="polite"
            >
              {pending ? tx("Checking…") : reason}
            </div>
          )}
          {popup.commentsOption && (
            <div className={styles.symbolRenameOption}>
              <Checkbox checked={comments} onChange={setComments} label="Search in comments and strings" />
            </div>
          )}
          {popup.note && <div className={styles.symbolRenameNote}>{popup.note}</div>}
        </div>
      </div>
    </Dialog>
  );
}

function DocPopup({ popup }: { popup: Extract<LspPopup, { kind: "doc" }> }) {
  const focusSeq = useLspPopup((s) => s.focusSeq);
  const scope = useRef<HTMLDivElement>(null);
  const opened = useRef(focusSeq);
  // The captured caret can end up outside the viewport while the popup is open.
  const anchor = useMemo(
    () => ({
      getBoundingClientRect: () =>
        new DOMRect(
          Math.max(0, Math.min(popup.anchor.x, window.innerWidth)),
          Math.max(0, Math.min(popup.anchor.y, window.innerHeight)),
          0,
          0,
        ),
    }),
    [popup.anchor],
  );
  useEffect(() => {
    if (focusSeq !== opened.current)
      scope.current?.querySelector<HTMLElement>("[data-lsp-doc]")?.focus({ preventScroll: true });
  }, [focusSeq]);
  useEffect(() => {
    // Vim stops Escape at the editor when leaving Insert or Visual mode, before Popup's document listener.
    const doc = scope.current?.ownerDocument;
    if (!doc) return;
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== "Escape" || !e.cancelBubble || isImeKey(e)) return;
      if (topPopupElement()?.contains(scope.current)) closePopup();
    };
    let editor: HTMLElement | null = null;
    const syncEditor = () => {
      const next = doc.activeElement?.closest<HTMLElement>("[data-openidea-vim] .cm-content") ?? null;
      if (next === editor) return;
      editor?.removeEventListener("keydown", onKey);
      editor = next;
      editor?.addEventListener("keydown", onKey);
    };
    syncEditor();
    doc.addEventListener("focusin", syncEditor);
    return () => {
      doc.removeEventListener("focusin", syncEditor);
      editor?.removeEventListener("keydown", onKey);
    };
  }, []);
  const [initialSize] = useState(loadDocSize);
  return (
    <Popup
      open
      anchor={anchor}
      onClose={closePopup}
      aria-label="Documentation"
      className={styles.docPopup}
      // As in IDEA the popup leaves the keyboard to the editor until F1 focuses it.
      autoFocus={false}
      resizable="both"
      minWidth={DOC_MIN_WIDTH}
      minHeight={DOC_MIN_HEIGHT}
      initialSize={initialSize}
      onResized={saveDocSize}
    >
      <div ref={scope} data-testid="doc-popup" className={styles.docScope}>
        <DocView host="popup" history={popup} themeClasses={popup.themeClasses} />
      </div>
    </Popup>
  );
}

/** The Documentation tool window (F1 on a focused documentation popup). */
export function DocumentationWindow() {
  const history = useDocWindow();
  if (!history.entries.length) {
    return (
      <div className={styles.docWindowEmpty}>
        <T>No documentation</T>
      </div>
    );
  }
  return <DocView host="window" history={history} themeClasses={history.themeClasses} />;
}

function DefinitionPopup({ popup }: { popup: Extract<LspPopup, { kind: "definition" }> }) {
  const root = useProject((s) => s.project?.root ?? "");
  const target = popup.targets[popup.index]!;
  const { location } = target;
  const many = popup.targets.length > 1;
  const source = (loc: DefinitionTarget["location"]) => `${relativePath(root, loc.path)}:${loc.range.start.line + 1}`;
  const targetIcon = (path: string) => fileIconName(basename(path), path);
  const open = () => {
    closePopup();
    void openCodeLocation(location.path, { line: location.range.start.line, col: location.range.start.col });
  };
  const select = (index: number) =>
    updatePopup("definition", { index: (index + popup.targets.length) % popup.targets.length });
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
    if (many && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
      e.preventDefault();
      select(popup.index + (e.key === "ArrowLeft" ? -1 : 1));
    } else if (e.key === "F4") {
      e.preventDefault();
      open();
    }
  };
  return (
    <Popup
      open
      anchor={popup.anchor}
      onClose={closePopup}
      aria-label={tx("Definition")}
      className={styles.defPopup}
      resizable="both"
    >
      <div className={styles.defFrame} tabIndex={-1} data-autofocus onKeyDown={onKeyDown}>
        <div className={styles.defHeader}>
          {many ? (
            <Select
              variant="ghost"
              className={styles.defTarget}
              aria-label="Definition"
              value={String(popup.index)}
              options={popup.targets.map((t, i) => ({
                value: String(i),
                label: t.name,
                verbatim: true,
                icon: targetIcon(t.location.path),
                detail: source(t.location),
              }))}
              onChange={(v) => select(Number(v))}
            />
          ) : (
            <div className={styles.defTarget}>
              <Icon name={targetIcon(location.path)} size={14} />
              <span className={styles.defName} title={target.name}>
                {target.name}
              </span>
            </div>
          )}
          <span className={styles.defPath} title={source(location)}>
            {source(location)}
          </span>
          <div className={styles.defActions}>
            {many && (
              <>
                <IconButton
                  icon="chevron-left"
                  size="small"
                  title="Previous Definition"
                  onClick={() => select(popup.index - 1)}
                />
                <span className={styles.defCount} aria-live="polite">
                  {popup.index + 1}/{popup.targets.length}
                </span>
                <IconButton
                  icon="chevron-right"
                  size="small"
                  title="Next Definition"
                  onClick={() => select(popup.index + 1)}
                />
              </>
            )}
            <IconButton icon="edit" size="small" title="Edit Source" shortcut="F4" onClick={open} />
          </div>
        </div>
        <div
          className={clsx(popup.themeClasses, styles.defBody)}
          style={popup.codeStyle}
          tabIndex={0}
          role="region"
          aria-label={tx("Preview")}
        >
          <DomContent
            key={popup.index}
            className={selectableText}
            build={() => renderCode(target.text, target.language, styles.defCode)}
          />
        </div>
      </div>
    </Popup>
  );
}

const PREVIEW_SIZE_KEY = "openidea.refactor.previewSize";

function loadPreviewSize(): { w: number; h: number } | null {
  try {
    const v = JSON.parse(localStorage.getItem(PREVIEW_SIZE_KEY) ?? "null") as { w?: unknown; h?: unknown } | null;
    return typeof v?.w === "number" && typeof v.h === "number" ? { w: v.w, h: v.h } : null;
  } catch {
    return null;
  }
}

function savePreviewSize(size: { w: number; h: number }) {
  try {
    localStorage.setItem(PREVIEW_SIZE_KEY, JSON.stringify(size));
  } catch {
    // Private mode etc. — the size just isn't remembered.
  }
}

/** A preview row's file icon, name and directory: the label of its checkbox, or a plain row. */
function PreviewFileLabel({ root, entry }: { root: string; entry: WorkspaceEditFileSummary }) {
  const name = basename(entry.path);
  const directory = relativeDir(root, entry.path);
  return (
    <>
      <Icon name={fileIconName(name, entry.path)} size={14} className={styles.itemIcon} />
      <span className={styles.previewFile} title={relativePath(root, entry.path)}>
        <span className={styles.previewName}>{name}</span>
        {directory && (
          <span className={styles.previewDirectory}>
            <bdi>{directory}</bdi>
          </span>
        )}
      </span>
    </>
  );
}

function PreviewDialog({ popup }: { popup: Extract<LspPopup, { kind: "preview" }> }) {
  const rename = popup.renameThemeClasses !== undefined;
  const root = useProject((s) => s.project?.root ?? "");
  const { summary } = popup;
  const [initialSize] = useState(loadPreviewSize);
  const [excluded, setExcluded] = useState<ReadonlySet<number>>(new Set<number>());
  // Files the user unchecked: a refactoring may touch a file they don't want changed.
  const [excludedFiles, setExcludedFiles] = useState<ReadonlySet<string>>(new Set<string>());
  const toggleFile = (path: string, on: boolean) => {
    const next = new Set(excludedFiles);
    if (on) next.delete(path);
    else next.add(path);
    setExcludedFiles(next);
  };
  return (
    <Dialog
      open
      onClose={closePopup}
      title={rename ? "Rename" : popup.title}
      aria-label={popup.title}
      className={clsx(styles.previewDialog, rename && styles.renamePreview)}
      width={560}
      minWidth={400}
      minHeight={220}
      maxHeight={480}
      resizable="both"
      initialSize={initialSize}
      onResized={savePreviewSize}
      buttons={[
        {
          label: popup.confirmLabel,
          role: "default",
          autoFocus: true,
          disabled: popup.renameCheckPending,
          onClick: () => {
            if (popup.renameCheckPending) return;
            closePopup();
            popup.onConfirm(excluded, excludedFiles);
          },
        },
        { label: "Cancel", role: "cancel" },
      ]}
    >
      {rename && <div className={styles.previewContext}>{popup.title}</div>}
      {popup.warnings?.map((w) => (
        <div key={w} className={styles.previewWarning} role="note">
          <Icon name="warning" size={14} />
          <span>{w}</span>
        </div>
      ))}
      {popup.renameCheckPending && (
        <div className={styles.previewWarning} role="status">
          <Spinner size={12} />
          <span>
            <T>Checking for TypeScript errors…</T>
          </span>
        </div>
      )}
      {popup.renameCheckFailed && (
        <div className={styles.previewWarning} role="note">
          <Icon name="warning" size={14} />
          <span>
            <T>Couldn't check for TypeScript errors; the rename can still be applied</T>
          </span>
        </div>
      )}
      {!!popup.renameErrors?.length && (
        <>
          <div className={styles.previewSummary}>
            <T>This rename would add TypeScript errors</T>
          </div>
          <ul className={styles.previewErrors} aria-label={tx("TypeScript errors")}>
            {popup.renameErrors.map((e) => (
              <li key={`${e.path}:${e.line}:${e.message}`} className={styles.previewRow}>
                <span className={styles.previewLocation} title={relativePath(root, e.path)}>
                  {basename(e.path)}:{e.line + 1}
                </span>
                <span className={styles.previewCode}>{e.message}</span>
              </li>
            ))}
          </ul>
        </>
      )}
      <div className={styles.previewSummary}>{describeSummary(summary)}</div>
      {popup.occurrences ? (
        <ul
          className={clsx(styles.previewList, styles.previewOccurrences, popup.renameThemeClasses)}
          aria-label={tx("Occurrences")}
        >
          {popup.occurrences.map((o) => {
            const lead = o.text.length - o.text.trimStart().length;
            const text = o.text.trim();
            const from = Math.max(0, o.from - lead);
            const to = Math.max(from, Math.min(text.length, o.to - lead));
            return (
              <li key={`${o.line}:${o.from}:${o.to}`} className={styles.previewRow}>
                <span className={styles.previewLine}>{o.line + 1}</span>
                <span className={styles.previewCode}>
                  {text.slice(0, from)}
                  <mark className={styles.previewMatch}>{text.slice(from, to)}</mark>
                  {text.slice(to)}
                </span>
              </li>
            );
          })}
        </ul>
      ) : (
        <ul data-testid="refactor-preview" className={styles.previewList} aria-label={tx("Changes")}>
          {summary.entries.map((e) => {
            const name = basename(e.path);
            // Only a file whose share is text edits can be left out; a create/delete is all-or-nothing.
            const optional = e.operation === undefined;
            return (
              <li key={e.path} className={styles.previewRow}>
                {optional ? (
                  <Checkbox
                    className={styles.previewFileCheck}
                    checked={!excludedFiles.has(e.path)}
                    onChange={(on) => toggleFile(e.path, on)}
                    aria-label={tx`Include ${name}`}
                    label={<PreviewFileLabel root={root} entry={e} />}
                  />
                ) : (
                  <span className={styles.previewFileCheck}>
                    <PreviewFileLabel root={root} entry={e} />
                  </span>
                )}
                {e.operation === "rename" && e.to && (
                  <span className={styles.previewOp} title={relativePath(root, e.to)}>
                    → {basename(e.to)}
                  </span>
                )}
                {e.operation && e.operation !== "rename" && (
                  <span className={styles.previewOp}>{e.operation === "create" ? tx("create") : tx("delete")}</span>
                )}
                {e.edits > 0 && (
                  <span className={styles.previewCount}>
                    {e.edits === 1 ? tx("1 occurrence") : tx`${e.edits} occurrences`}
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {popup.textMatches && (
        <>
          <div className={styles.previewSummary}>
            <T>Non-code usages</T>
          </div>
          <ul className={clsx(styles.previewMatches, popup.renameThemeClasses)} aria-label={tx("Non-code usages")}>
            {popup.textMatches.map((m, i) => (
              <li key={`${m.path}:${m.line}:${m.from}`} className={styles.previewRow}>
                <Checkbox
                  className={styles.previewMatchRow}
                  checked={!excluded.has(i)}
                  onChange={(on) => {
                    const next = new Set(excluded);
                    if (on) next.delete(i);
                    else next.add(i);
                    setExcluded(next);
                  }}
                  label={
                    <>
                      <span className={styles.previewLocation} title={relativePath(root, m.path)}>
                        {basename(m.path)}:{m.line + 1}
                      </span>
                      <span className={styles.previewCode}>
                        {m.text.slice(0, m.from).trimStart()}
                        <mark className={styles.previewMatch}>{m.text.slice(m.from, m.to)}</mark>
                        {m.text.slice(m.to)}
                      </span>
                    </>
                  }
                />
              </li>
            ))}
          </ul>
        </>
      )}
    </Dialog>
  );
}

/** Reformat File… (⌥⇧⌘L): scope and options, then Reformat Code. */
function ReformatDialog({ popup }: { popup: Extract<LspPopup, { kind: "reformat" }> }) {
  type Scope = "changes" | "selection" | "file";
  const [scope, setScope] = useState<Scope>(() =>
    popup.hasSelection && popup.initial.selectionOnly
      ? "selection"
      : popup.hasVcsChanges && popup.initial.changedTextOnly
        ? "changes"
        : "file",
  );
  const selectionOnly = scope === "selection";
  const [optimizeImports, setOptimizeImports] = useState(popup.canOptimizeImports && popup.initial.optimizeImports);
  const [rearrange, setRearrange] = useState(popup.canRearrange && popup.initial.rearrange);
  return (
    <Dialog
      open
      onClose={closePopup}
      title={popup.title}
      width={400}
      buttons={[
        {
          label: "Run",
          role: "default",
          autoFocus: true,
          onClick: () => {
            closePopup();
            popup.onRun({ selectionOnly, changedTextOnly: scope === "changes", optimizeImports, rearrange });
          },
        },
        { label: "Cancel", role: "cancel" },
      ]}
    >
      <div className={fieldsetStyles.body}>
        <fieldset className={fieldsetStyles.group}>
          <legend className={fieldsetStyles.legend}>
            <T>Scope</T>
          </legend>
          <Radio
            name="reformat-scope"
            checked={scope === "changes"}
            disabled={!popup.hasVcsChanges}
            onChange={() => setScope("changes")}
            label="Only VCS changed text"
          />
          <Radio
            name="reformat-scope"
            checked={selectionOnly}
            disabled={!popup.hasSelection}
            onChange={() => setScope("selection")}
            label="Selected text"
          />
          <Radio
            name="reformat-scope"
            checked={scope === "file"}
            onChange={() => setScope("file")}
            label="Whole file"
          />
        </fieldset>
        <fieldset className={fieldsetStyles.group}>
          <legend className={fieldsetStyles.legend}>
            <T>Options</T>
          </legend>
          <Checkbox
            checked={optimizeImports}
            disabled={!popup.canOptimizeImports}
            onChange={setOptimizeImports}
            label="Optimize imports"
          />
          <Checkbox
            checked={rearrange && scope === "file"}
            disabled={!popup.canRearrange || scope !== "file"}
            onChange={setRearrange}
            label="Rearrange entries"
          />
        </fieldset>
      </div>
    </Dialog>
  );
}

function ImportsOnPasteDialog({ popup }: { popup: Extract<LspPopup, { kind: "importsOnPaste" }> }) {
  const [selected, setSelected] = useState(() => popup.imports.flatMap((item, i) => (item.choice === null ? [i] : [])));
  const toggle = (i: number, checked: boolean) => {
    const { choice } = popup.imports[i]!;
    setSelected((current) => {
      const others = current.filter((n) => n !== i && (choice === null || popup.imports[n]!.choice !== choice));
      return checked ? [...others, i] : current.filter((n) => n !== i);
    });
  };
  return (
    <Dialog
      open
      title={tx("Add Imports on Paste")}
      onClose={closePopup}
      width={460}
      buttons={[
        {
          label: "Add Imports",
          role: "default",
          disabled: !selected.length,
          onClick: () => void executeAction("code.applyPastedImports", selected),
        },
        { label: "Cancel", role: "cancel" },
      ]}
    >
      <div className={styles.pasteImports}>
        <div>
          <T>Select imports to add to the pasted code:</T>
        </div>
        <div className={styles.pasteImportList}>
          {popup.imports.map(({ title }, i) => (
            <Checkbox
              key={title}
              label={<span>{title}</span>}
              checked={selected.includes(i)}
              onChange={(checked) => toggle(i, checked)}
            />
          ))}
        </div>
      </div>
    </Dialog>
  );
}

/** Overlay host: renders the current LSP popup, if any. */
export function LspPopups() {
  const popup = useLspPopup((s) => s.popup);
  const seq = useLspPopup((s) => s.seq);
  if (!popup) return null;
  switch (popup.kind) {
    case "importsOnPaste":
      return <ImportsOnPasteDialog key={seq} popup={popup} />;
    case "list":
      return <ListPopup key={seq} popup={popup} />;
    case "rename":
      return <RenamePopup key={seq} popup={popup} />;
    case "symbolRename":
      return <SymbolRenameDialog key={seq} popup={popup} />;
    case "doc":
      return <DocPopup key={seq} popup={popup} />;
    case "definition":
      return <DefinitionPopup key={seq} popup={popup} />;
    case "filePreview":
      return <FilePreviewPopup key={seq} popup={popup} />;
    case "preview":
      return <PreviewDialog key={seq} popup={popup} />;
    case "reformat":
      return <ReformatDialog key={seq} popup={popup} />;
  }
}
