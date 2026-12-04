/**
 * ⌥⌘F7 Show Usages: popup list at the caret with speed search (typing
 * filters), an optional code preview and "Open in Find Window", which moves
 * the found usages to the Find Usages tool window.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import { create } from "zustand";
import clsx from "clsx";
import { EditorState, StateEffect, StateField } from "@codemirror/state";
import { Decoration, EditorView } from "@codemirror/view";
import { codePreviewExtensions } from "@/editor/api";
import { disambiguateTitles } from "@/editor/core/model/tabTitles";
import { basename } from "@/platform/project";
import { shortcutLabel } from "@/platform/keymap";
import { Icon, IconButton, List, Popup, Select, Spinner, fileIconName, listNavigate } from "@/ui";
import { useRowHeight } from "@/ui/density";
import { openLocation, readFileLines } from "./ipc";
import {
  dismissUsagesPopup,
  setUsagesPopupScope,
  showUsageResults,
  usageCount,
  useUsagesPopup,
  type Usage,
  type UsageGroup,
  type UsageScope,
} from "./usages";
import { UsagePreview } from "./UsagesView";
import styles from "./UsagesPopup.module.css";
import { tx } from "@/platform/i18n";

import { UsageAccessFilter, filterUsageAccess, useUsageAccessOptions } from "./UsageAccessFilter";

const close = dismissUsagesPopup;

const PREVIEW_KEY = "openidea.usages.popupPreview.v1";

function loadPreviewOption(): boolean {
  try {
    return localStorage.getItem(PREVIEW_KEY) === "true";
  } catch {
    return false;
  }
}

/** The preview pane toggle (remembered). */
export const useUsagesPopupPreview = create<{ preview: boolean }>(() => ({ preview: loadPreviewOption() }));

export function setUsagesPopupPreview(preview: boolean) {
  useUsagesPopupPreview.setState({ preview });
  try {
    localStorage.setItem(PREVIEW_KEY, String(preview));
  } catch {
    // storage unavailable: the toggle lasts for the session
  }
}

const SIZE_KEY = "openidea.usages.popupSize.v1";
const MIN_WIDTH = 360;
const MIN_HEIGHT = 160;

/** The size the popup was last resized to, if any (IDEA remembers Show Usages' size). */
function loadUsagesPopupSize(): { w: number; h: number } | null {
  try {
    const saved = JSON.parse(localStorage.getItem(SIZE_KEY) ?? "null") as { w?: unknown; h?: unknown } | null;
    return typeof saved?.w === "number" && typeof saved.h === "number" && Number.isFinite(saved.w + saved.h)
      ? { w: Math.max(MIN_WIDTH, saved.w), h: Math.max(MIN_HEIGHT, saved.h) }
      : null;
  } catch {
    return null;
  }
}

function saveUsagesPopupSize(size: { w: number; h: number }) {
  try {
    localStorage.setItem(SIZE_KEY, JSON.stringify(size));
  } catch {
    // storage unavailable: the size lasts while the popup is open
  }
}

/** Usages whose file name or line text contains the typed text (case-insensitive). */
export function filterUsages(items: readonly Usage[], filter: string): Usage[] {
  const q = filter.trim().toLowerCase();
  if (!q) return items as Usage[];
  return items.filter((u) => u.text.toLowerCase().includes(q) || basename(u.path).toLowerCase().includes(q));
}

/** The popup's groups as locations for the Find Usages tool window. */
export function usageLocations(groups: readonly UsageGroup[]) {
  return groups.flatMap((g) =>
    g.usages.map(
      (u) =>
        u.sourceLocation ?? {
          path: u.path,
          range: { start: { line: u.line, col: u.col }, end: { line: u.line, col: u.endCol } },
        },
    ),
  );
}

export function UsagesPopup() {
  const open = useUsagesPopup((s) => s.open);
  return open ? <UsagesPopupInner /> : null;
}

const ROW = 24;

function UsagesPopupInner() {
  const { anchor, symbol, groups, note, loading, scope } = useUsagesPopup();
  const preview = useUsagesPopupPreview((s) => s.preview);
  const rowHeight = useRowHeight(ROW);
  const all = useMemo<Usage[]>(() => groups.flatMap((g) => g.usages), [groups]);
  const filePaths = useMemo(() => [...new Set(groups.map((group) => group.path))], [groups]);
  const directories = useMemo(
    () =>
      disambiguateTitles(
        groups.map((g) => g.path),
        basename,
      ),
    [groups],
  );
  const content = useRef<HTMLDivElement>(null);
  const fileSizer = useRef<HTMLDivElement>(null);
  // Measure all filenames: virtualized rows and speed search must keep the columns aligned.
  useLayoutEffect(() => {
    const host = content.current;
    const sizer = fileSizer.current;
    if (!host || !sizer) return;
    const measure = () => {
      host.style.setProperty("--usages-file-width", `${Math.ceil(sizer.getBoundingClientRect().width)}px`);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(sizer);
    return () => {
      observer.disconnect();
      host.style.removeProperty("--usages-file-width");
    };
  }, [filePaths, directories]);
  const [filter, setFilter] = useState("");
  const accessOptions = useUsageAccessOptions();
  const items = useMemo(
    () => filterUsages(filterUsageAccess(all, accessOptions), filter),
    [all, filter, accessOptions],
  );
  const [active, setActive] = useState(0);
  const [initialSize] = useState(loadUsagesPopupSize);
  const current = Math.min(active, items.length - 1);
  const total = usageCount(groups);
  const rowCount = Math.max(1, Math.min(14, items.length));
  const pick = (u: Usage | undefined) => {
    if (!u) return;
    close();
    void openLocation(u.path, u.line, u.col);
  };
  const openInFindWindow = () => {
    close();
    void showUsageResults({
      symbol,
      note,
      locations: usageLocations(groups),
      classified: groups.flatMap((g) =>
        g.usages.map((u) => ({
          location: usageLocations([{ path: g.path, usages: [u] }])[0]!,
          kind: u.kind ?? "unknown",
          access: u.access,
        })),
      ),
    });
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== "Escape" && e.target instanceof Element && e.target.closest("button")) return;
    const next = listNavigate(e.key, { items, active: current, wrap: true, pageSize: 10 });
    if (next !== null) {
      e.preventDefault();
      setActive(next);
      return;
    }
    const plain = !e.metaKey && !e.ctrlKey && !e.altKey;
    if (e.key === "Enter") {
      e.preventDefault();
      pick(items[current]);
    } else if (e.key === "Escape" && filter) {
      // The first Esc clears the speed search, the next one closes.
      e.preventDefault();
      e.stopPropagation();
      setFilter("");
      setActive(0);
    } else if (e.key === "Backspace" && filter) {
      e.preventDefault();
      setFilter((f) => f.slice(0, -1));
      setActive(0);
    } else if (plain && e.key.length === 1 && (filter || e.key !== " ")) {
      e.preventDefault();
      setFilter((f) => f + e.key);
      setActive(0);
    }
  };

  const keys = shortcutLabel("find.usages");
  return (
    <Popup
      open
      anchor={anchor}
      onClose={close}
      aria-label="Usages"
      className={styles.popup}
      draggable
      resizable="both"
      minWidth={MIN_WIDTH}
      minHeight={MIN_HEIGHT}
      initialSize={initialSize}
      onResized={saveUsagesPopupSize}
    >
      <div
        ref={content}
        className={styles.focus}
        tabIndex={0}
        data-autofocus
        data-testid="usages-popup"
        data-loading={loading}
        data-total={total}
        data-scope={scope ?? undefined}
        onKeyDown={onKeyDown}
      >
        <div className={styles.header} data-popup-drag>
          <span className={styles.title}>
            <span className={styles.titleLabel}>{symbol ? tx`Usages of ${symbol}` : tx("Usages")}</span>{" "}
            {(total > 0 || !loading) && (
              <span className={styles.count}>
                {filter || items.length !== total ? tx`${items.length} of ${total} found` : tx`${total} found`}
              </span>
            )}
          </span>
          <div className={styles.actions}>
            <UsageAccessFilter items={all} />
            {scope && (
              <Select<UsageScope>
                variant="ghost"
                aria-label={tx("Scope")}
                className={styles.scope}
                value={scope}
                options={[
                  { value: "project", label: tx("Project Files") },
                  { value: "libraries", label: tx("Project and Libraries") },
                ]}
                onChange={setUsagesPopupScope}
              />
            )}
            {loading && (
              <span className={styles.searching} role="status" aria-label={tx("Searching for more usages")}>
                <Spinner size={16} variant="spokes" />
              </span>
            )}
            {filter && (
              <span className={clsx(styles.filter, !items.length && styles.noMatch)} role="status">
                {filter}
              </span>
            )}
            <IconButton
              icon="preview-details"
              size="small"
              title="Show Preview"
              pressed={preview}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => setUsagesPopupPreview(!preview)}
            />
            <button type="button" className={styles.link} onClick={openInFindWindow}>
              {tx("Open in Find Window")}
              {keys ? ` ${keys}` : ""}
            </button>
          </div>
        </div>
        {note && (
          <div className={styles.note} data-testid="usages-note">
            {note}
          </div>
        )}
        <div ref={fileSizer} className={styles.fileSizer} aria-hidden="true">
          {filePaths.map((path) => (
            <span key={path} className={clsx(styles.file, styles.fileMeasure)}>
              <span className={styles.fileName}>{basename(path)}</span>
              {directories.has(path) && <span className={styles.directory}>{directories.get(path)}</span>}
            </span>
          ))}
        </div>
        <div
          className={styles.body}
          style={
            {
              "--usages-height": `${rowCount * rowHeight}px`,
              "--usages-min-height": `min(${Math.min(rowCount, 3) * rowHeight}px, 18vh)`,
            } as CSSProperties
          }
        >
          <List
            items={items}
            getKey={(u) =>
              `${u.path}:${u.line}:${u.col}:${u.sourceLocation?.range.end.line ?? u.line}:${u.sourceLocation?.range.end.col ?? u.endCol}`
            }
            activeIndex={current}
            onActiveChange={setActive}
            focusable={false}
            hoverSelects
            rowHeight={rowHeight}
            aria-label="Usages"
            onActivate={pick}
            empty={
              <div className={styles.empty}>
                {filter
                  ? tx`Nothing matches '${filter}'`
                  : total
                    ? tx("No usages match the access filters")
                    : loading
                      ? tx("Searching for usages…")
                      : tx("No usages found")}
              </div>
            }
            renderItem={(u) => (
              <div className={styles.row} data-testid="usage-row" data-path={u.path} data-line={u.line}>
                <span className={styles.file} title={u.path}>
                  <Icon name={fileIconName(basename(u.path), u.path)} size={16} className={styles.icon} />
                  <span className={styles.fileName}>{basename(u.path)}</span>
                  {directories.has(u.path) && <span className={styles.directory}>{directories.get(u.path)}</span>}
                </span>
                <span className={styles.line}>{u.line + 1}</span>
                <UsagePreview usage={u} />
              </div>
            )}
          />
        </div>
        {preview && <UsageCodePreview usage={items[current] ?? null} />}
      </div>
    </Popup>
  );
}

const setMark = StateEffect.define<{ from: number; to: number } | null>();
const usageMark = Decoration.mark({ class: styles.previewMatch });
const usageLine = Decoration.line({ class: styles.previewLine });
const marks = StateField.define({
  create: () => Decoration.none,
  update(value, tr) {
    for (const e of tr.effects) {
      if (!e.is(setMark)) continue;
      if (!e.value) return Decoration.none;
      const line = tr.state.doc.lineAt(e.value.from);
      const ranges = [usageLine.range(line.from)];
      if (e.value.to > e.value.from) ranges.push(usageMark.range(e.value.from, e.value.to));
      return Decoration.set(ranges);
    }
    return value.map(tr.changes);
  },
  provide: (f) => EditorView.decorations.from(f),
});

/** Read-only view of the usage's file around its line, the usage marked. */
function UsageCodePreview({ usage }: { usage: Usage | null }) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);
  const [loaded, setLoaded] = useState<string | null>(null);

  useEffect(() => {
    if (!host.current) return;
    const v = new EditorView({ parent: host.current, state: EditorState.create({ extensions: marks }) });
    view.current = v;
    return () => {
      v.destroy();
      view.current = null;
    };
  }, []);

  const path = usage?.path ?? null;
  useEffect(() => {
    if (!path) return;
    let alive = true;
    // Debounced so arrowing through the list doesn't load every file.
    const t = setTimeout(() => {
      void Promise.all([readFileLines(path), codePreviewExtensions(path)]).then(([lines, extensions]) => {
        if (!alive || !view.current) return;
        view.current.setState(EditorState.create({ doc: (lines ?? []).join("\n"), extensions: [extensions, marks] }));
        setLoaded(path);
      });
    }, 60);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [path]);

  useEffect(() => {
    const v = view.current;
    if (!v || !usage || loaded !== usage.path) return;
    const doc = v.state.doc;
    if (usage.line >= doc.lines) return;
    const line = doc.line(usage.line + 1);
    const from = line.from + Math.min(usage.col, line.length);
    const to = line.from + Math.min(usage.endCol, line.length);
    v.dispatch({ effects: [setMark.of({ from, to }), EditorView.scrollIntoView(from, { y: "center" })] });
  }, [usage, loaded]);

  return (
    <div className={styles.preview} role="region" aria-label={tx("Preview")}>
      <div ref={host} className={clsx(styles.previewEditor, loaded !== path && styles.previewHidden)} />
    </div>
  );
}
