import { ContributedToolbar } from "@/workbench/ContributedToolbar";
import { useFormFactor } from "@/platform/formFactor";
import { setTouchEditing, useTouchEditing } from "../cm/touchReadMode";
import { useFilePresentations } from "@/ui/filePresentation";
/**
 * The editor area: split layout of panes, each with IDEA-style tabs (preview
 * tab in italics, pinned tabs, modified dot, file icons coloured by file
 * decorations, middle-click close, Alt+click close others, double-click to
 * keep a preview / maximize the editor, context menu) and the active editor.
 */
import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FocusEvent,
  type ReactNode,
} from "react";
import clsx from "clsx";
import type { GroupImperativeHandle } from "react-resizable-panels";
import { useShallow } from "zustand/react/shallow";
import { executeAction } from "@/platform/actions";
import { setContext } from "@/platform/context";
import { useEditorPrefs } from "@/platform/editorSettings";
import { basename, dirname } from "@/platform/project";
import {
  isJavaAnalyzerCachePath,
  isMaterializedJavaCandidate,
  requestLibrarySourceOrigin,
  sourceOriginContainer,
  useLibrarySourceOrigins,
} from "@/platform/libraryOrigin";
import { gitRevisionOf } from "@/platform/virtualDocs";
import { isLibraryPath } from "@/editor/api";
import {
  EDITOR_TAB_MIME,
  acceptsEditorDrop,
  clearProjectViewLead,
  dropOnEditor,
  editorDropAllowsSplit,
  leaveEditorDrop,
  overEditorDrop,
  getFileDecoration,
  prepareMenuGroups,
  textEditorWrapperFor,
  EditorShownProvider,
  EditorTabIdProvider,
  editorTabViewTitle,
  useContributions,
  useEditorGroupPanels,
  useFileDecorations,
  useEditorDocumentRevision,
  useEditorTabTints,
  useEditorTabTitles,
  useTextEditorWrappers,
  type EditorInput,
  type EditorKindContribution,
  usePaneShown,
  type TextEditorWrapperContribution,
} from "@/workbench/contributions";
import { useDistractionFree } from "@/workbench/distractionFree";
import { useFileColors } from "@/workbench/fileColors";
import { EmptyEditor } from "@/workbench/EditorArea";
import { EDITOR_AREA_SELECTOR, onFocusElement } from "@/workbench/focus";
import {
  acquirePopup,
  EmptyState,
  fileIconName,
  Icon,
  IconButton,
  Menu,
  SplitGroup,
  SplitHandle,
  SplitPanel,
  Tabs,
  showContextMenu,
  registerDropTarget,
  useSelectionVisibility,
  FILES_DRAG,
  type MenuItem,
  type TabItem,
  type TabsDnd,
} from "@/ui";
import {
  editorController,
  isTextInput,
  tabIcon,
  tabTitle,
  tabTint,
  tabTrailing,
  useTabRename,
  useTabs,
  type VirtualInputData,
} from "../controller";
import { useDocMeta } from "../model/document";
import { pinnedModuleInfoTabIcon } from "./moduleInfoTabIcon";
import { MIN_SPLIT_SIZE, registerSplit } from "../splitSizes";
import { inputDirty } from "../model/customDocuments";
import { layoutPaneIds, nodeId, type LayoutNode, type SplitEdge, type Tab } from "../model/tabs";
import { dropZoneAt } from "@/ui/pointerDrag";
import { disambiguateTitles } from "../model/tabTitles";
import { TextEditorHost } from "./TextEditorHost";
import { FindBar } from "./FindBar";
import { EditorBanners, VirtualBanner } from "./Banner";
import { CodeBreadcrumbs } from "./StatusItems";
import { SideTabsResizer, useSideTabsStyle } from "./SideTabsResizer";
import { groupsTabs, tabGroupColor, useTabGroups } from "../tabGroups";
import styles from "./EditorArea.module.css";
import { tx } from "@/platform/i18n";

/** The documents of a project-files drag: folders (trailing `/`) are not opened as editors. */
function droppedFiles(payload: string): string[] {
  return payload.split("\n").filter((p) => !!p && !p.endsWith("/"));
}

export function EditorAreaView() {
  const layout = useTabs((s) => s.layout);
  const empty = useTabs((s) => Object.values(s.panes).every((p) => p.tabs.length === 0));
  const orderedPaneIds = useMemo(() => layoutPaneIds(layout), [layout]);
  const isSplit = layout.kind === "split";
  const areaRef = useRef<HTMLDivElement>(null);
  const frameRefs = useRef(new Map<string, HTMLDivElement>());
  const slotRefs = useRef(new Map<string, HTMLDivElement>());
  const slotObserverRef = useRef<ResizeObserver | null>(null);

  const syncPaneRects = useCallback(() => {
    const area = areaRef.current;
    if (!area) return;
    if (useTabs.getState().layout.kind !== "split") {
      for (const frame of frameRefs.current.values()) {
        frame.style.left = "";
        frame.style.top = "";
        frame.style.width = "";
        frame.style.height = "";
        frame.style.display = "";
      }
      return;
    }
    const areaRect = area.getBoundingClientRect();
    if (areaRect.width === 0 && areaRect.height === 0) return;
    const measurements: Array<{ frame: HTMLDivElement; rect: DOMRect }> = [];
    for (const [paneId, frame] of frameRefs.current) {
      const slot = slotRefs.current.get(paneId);
      if (slot) measurements.push({ frame, rect: slot.getBoundingClientRect() });
    }
    for (const { frame, rect } of measurements) {
      if (rect.width === 0 && rect.height === 0) {
        if (frame.style.display !== "none") frame.style.display = "none";
        continue;
      }
      if (frame.style.display) frame.style.display = "";
      const left = `${rect.left - areaRect.left}px`;
      const top = `${rect.top - areaRect.top}px`;
      const width = `${rect.width}px`;
      const height = `${rect.height}px`;
      if (frame.style.left !== left) frame.style.left = left;
      if (frame.style.top !== top) frame.style.top = top;
      if (frame.style.width !== width) frame.style.width = width;
      if (frame.style.height !== height) frame.style.height = height;
    }
  }, []);

  const registerFrame = useCallback((paneId: string, el: HTMLDivElement) => {
    frameRefs.current.set(paneId, el);
    return () => {
      if (frameRefs.current.get(paneId) === el) frameRefs.current.delete(paneId);
    };
  }, []);

  const registerSlot = useCallback((paneId: string, el: HTMLDivElement) => {
    slotRefs.current.set(paneId, el);
    slotObserverRef.current?.observe(el);
    return () => {
      slotObserverRef.current?.unobserve(el);
      if (slotRefs.current.get(paneId) === el) slotRefs.current.delete(paneId);
    };
  }, []);

  useLayoutEffect(() => {
    if (!isSplit || typeof ResizeObserver === "undefined") return;
    const area = areaRef.current;
    if (!area) return;
    const observer = new ResizeObserver(() => syncPaneRects());
    slotObserverRef.current = observer;
    observer.observe(area);
    for (const slot of slotRefs.current.values()) observer.observe(slot);
    return () => {
      observer.disconnect();
      if (slotObserverRef.current === observer) slotObserverRef.current = null;
    };
  }, [isSplit, empty, syncPaneRects]);

  useLayoutEffect(() => {
    syncPaneRects();
  }, [layout, empty, syncPaneRects]);

  // Sandboxed plugin iframes do not bubble `focusin` to their parent `<section data-pane-id>`,
  // so subscribe to explicit focus reports to keep `activePane` and `editorFocus` in sync.
  useEffect(
    () =>
      onFocusElement((el) => {
        const paneId = el?.closest?.("[data-pane-id]")?.getAttribute("data-pane-id");
        const ctrl = editorController();
        if (!paneId || !useTabs.getState().panes[paneId]) {
          if (el && !el.closest?.(EDITOR_AREA_SELECTOR)) setContext("editorFocus", false);
          return;
        }
        setContext("editorFocus", true);
        clearProjectViewLead();
        if (useTabs.getState().activePane !== paneId) ctrl.focusPane(paneId);
        ctrl.publishContext();
      }),
    [],
  );

  if (empty && layout.kind === "pane") return <EmptyEditorArea />;
  return (
    <div ref={areaRef} className={styles.area}>
      {/* Keep panes in a flat list so splitting, collapsing or nesting never unmounts existing tabs. */}
      {orderedPaneIds.map((paneId) => (
        <PaneFrame key={paneId} paneId={paneId} single={!isSplit} registerFrame={registerFrame} />
      ))}
      {layout.kind === "split" && (
        <div className={styles.splitLayer}>
          <SplitView node={layout} registerSlot={registerSlot} onLayoutChange={syncPaneRects} />
        </div>
      )}
    </div>
  );
}

/** The empty editor still accepts drops: reopening tabs, opening files, feature drags (agent tasks). */
function EmptyEditorArea() {
  const ref = useRef<HTMLDivElement>(null);
  const [over, setOver] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    return registerDropTarget(el, {
      accepts: (type, data) => type === EDITOR_TAB_MIME || type === FILES_DRAG || acceptsEditorDrop(type, data),
      over: (data) => setOver(data.type !== FILES_DRAG || droppedFiles(data.payload).length > 0),
      leave: () => setOver(false),
      drop: (data, x, y) => {
        setOver(false);
        const paneId = Object.keys(useTabs.getState().panes)[0];
        if (!paneId) return;
        if (data.type === FILES_DRAG) {
          void editorController().openFilesIn(droppedFiles(data.payload), paneId, "center");
          return;
        }
        if (data.type !== EDITOR_TAB_MIME) {
          dropOnEditor(data, { paneId, zone: "center", index: 0, x, y });
          return;
        }
        const p = parseTabPayload(data.payload);
        if (p) editorController().moveTab(p.paneId, p.tabId, paneId, 0);
      },
    });
  }, []);
  return (
    <div ref={ref} className={styles.area}>
      <EmptyEditor />
      {over && <div className={styles.dropZone} aria-hidden="true" />}
    </div>
  );
}

const PaneFrame = memo(function PaneFrame({
  paneId,
  single,
  registerFrame,
}: {
  paneId: string;
  single: boolean;
  registerFrame: (paneId: string, el: HTMLDivElement) => () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el) return registerFrame(paneId, el);
  }, [paneId, registerFrame]);
  return (
    <div ref={ref} className={clsx(styles.paneFrame, single && styles.paneFrameSingle)} data-pane-frame={paneId}>
      <PaneView paneId={paneId} />
    </div>
  );
});

function PaneSlot({
  paneId,
  registerSlot,
}: {
  paneId: string;
  registerSlot: (paneId: string, el: HTMLDivElement) => () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el) return registerSlot(paneId, el);
  }, [paneId, registerSlot]);
  return <div ref={ref} className={styles.paneSlot} data-pane-slot={paneId} />;
}

function SplitView({
  node,
  registerSlot,
  onLayoutChange,
}: {
  node: Extract<LayoutNode, { kind: "split" }>;
  registerSlot: (paneId: string, el: HTMLDivElement) => () => void;
  onLayoutChange: () => void;
}) {
  const group = useRef<GroupImperativeHandle | null>(null);
  const element = useRef<HTMLDivElement | null>(null);
  const { id, dir } = node;
  // A layout effect, so Maximize Editor run right after a split finds it.
  useLayoutEffect(
    () =>
      registerSplit(id, {
        getLayout: () => group.current?.getLayout() ?? {},
        setLayout: (layout) => group.current?.setLayout(layout),
        // The offset size, as react-resizable-panels measures panels against `minSize` (also under zoom).
        size: (childId) => {
          const panel = [...(element.current?.children ?? [])].find((c) => c.id === childId);
          return panel instanceof HTMLElement ? (dir === "row" ? panel.offsetWidth : panel.offsetHeight) : 0;
        },
      }),
    [id, dir],
  );
  return (
    <SplitGroup
      orientation={dir === "row" ? "horizontal" : "vertical"}
      className={styles.group}
      id={id}
      groupRef={group}
      elementRef={element}
      onLayoutChange={onLayoutChange}
    >
      {node.children.map((child, i) => (
        <Fragment key={nodeId(child)}>
          {i > 0 && <SplitHandle />}
          <SplitPanel id={nodeId(child)} minSize={MIN_SPLIT_SIZE}>
            {child.kind === "pane" ? (
              <PaneSlot paneId={child.paneId} registerSlot={registerSlot} />
            ) : (
              <SplitView node={child} registerSlot={registerSlot} onLayoutChange={onLayoutChange} />
            )}
          </SplitPanel>
        </Fragment>
      ))}
    </SplitGroup>
  );
}

type DropZone = SplitEdge | "center";

function parseTabPayload(raw: string): { paneId: string; tabId: string } | null {
  try {
    const v = JSON.parse(raw) as { paneId?: unknown; tabId?: unknown };
    return typeof v.paneId === "string" && typeof v.tabId === "string" ? { paneId: v.paneId, tabId: v.tabId } : null;
  } catch {
    return null;
  }
}

/** Directory hints for open files sharing a name, across all panes. */
function useTitleHints(): Map<string, string> {
  const paths = useTabs(
    useShallow((s) => {
      const out: string[] = [];
      for (const p of Object.values(s.panes))
        for (const t of p.tabs) if (t.input.kind === "file" && t.input.path) out.push(t.input.path);
      return out.sort();
    }),
  );
  const labels = useFileDecorations(
    useShallow(() =>
      paths.map((p) => {
        const decoration = getFileDecoration(p);
        return decoration?.tabTitle ?? decoration?.pluginTabTitle ?? basename(p);
      }),
    ),
  );
  return useMemo(() => {
    const byPath = new Map(paths.map((p, i) => [p, labels[i]!]));
    return disambiguateTitles(paths, (p) => byPath.get(p) ?? basename(p));
  }, [paths, labels]);
}

const virtualData = (input: EditorInput) => input.data as VirtualInputData | undefined;

/** In-place name of a renamable tab. Enter commits, Escape cancels, a blank name restores the automatic title. */
function TabRenameField({
  initial,
  onCommit,
  onCancel,
}: {
  initial: string;
  onCommit: (title: string) => void;
  onCancel: () => void;
}) {
  const [value, setValue] = useState(initial);
  const ref = useRef<HTMLInputElement>(null);
  const done = useRef(false);
  useLayoutEffect(() => {
    const input = ref.current;
    if (!input) return;
    input.focus();
    input.select();
  }, []);
  // Global Escape (focus the editor) stands down while the field owns the keyboard.
  useEffect(() => acquirePopup(), []);
  const finish = (commit: boolean) => {
    if (done.current) return;
    done.current = true;
    const next = value.trim();
    // An unchanged name is a cancel, so opening the field and clicking away does not lock the automatic title.
    if (commit && next !== initial.trim()) onCommit(next);
    else onCancel();
  };
  return (
    <input
      ref={ref}
      className={styles.tabRename}
      aria-label="New name"
      spellCheck={false}
      autoComplete="off"
      autoCorrect="off"
      autoCapitalize="off"
      value={value}
      onChange={(e) => setValue(e.target.value)}
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Enter") {
          e.preventDefault();
          finish(true);
        } else if (e.key === "Escape") {
          e.preventDefault();
          finish(false);
        }
      }}
      onBlur={() => finish(true)}
    />
  );
}

const PaneView = memo(function PaneView({ paneId }: { paneId: string }) {
  const ctrl = editorController();
  const pane = useTabs((s) => s.panes[paneId]);
  const isActivePane = useTabs((s) => s.activePane === paneId);
  const multiPane = useTabs((s) => s.layout.kind === "split");
  const kinds = useContributions((s) => s.editorKinds);
  const wrappers = useTextEditorWrappers((s) => s.wrappers);
  const wrapperOverrides = useTextEditorWrappers((s) => s.overrides);
  const titleRevision = useEditorTabTitles((s) => s.revision);
  const tintRevision = useEditorTabTints((s) => s.revision);
  const tabs = useMemo(() => pane?.tabs ?? [], [pane]);
  const paths = tabs.map((t) => t.input.path ?? "");
  const textDirty = useDocMeta(useShallow((s) => paths.map((p) => !!s[p]?.dirty)));
  const readOnlyTabs = useDocMeta(useShallow((s) => paths.map((p) => !!p && !!s[p]?.readOnly)));
  useEditorDocumentRevision();
  const dirty = tabs.map((tab, i) => inputDirty(tab.input, kinds) ?? textDirty[i] ?? false);
  const colors = useFileDecorations(useShallow(() => paths.map((p) => (p ? (getFileDecoration(p)?.color ?? "") : ""))));
  const tints = useFileDecorations(useShallow(() => paths.map((p) => (p ? (getFileDecoration(p)?.tint ?? "") : ""))));
  const tabLabels = useFileDecorations(
    useShallow(() =>
      paths.map((p) => {
        const decoration = getFileDecoration(p);
        return decoration?.tabTitle ?? decoration?.pluginTabTitle;
      }),
    ),
  );
  const pluginTabTooltips = useFileDecorations(
    useShallow(() => paths.map((p) => getFileDecoration(p)?.pluginTabTooltip)),
  );
  const tabIcons = useFileDecorations(useShallow(() => paths.map((p) => getFileDecoration(p)?.tabIcon)));
  const errors = useFileDecorations(useShallow(() => paths.map((p) => !!p && !!getFileDecoration(p)?.error)));
  const fileColors = useFileColors("editorTabs");
  const origins = useLibrarySourceOrigins(useShallow((s) => paths.map((p) => (p ? (s.byPath[p] ?? null) : null))));
  const originVersion = useLibrarySourceOrigins((s) => s.version);

  useEffect(() => {
    for (const t of tabs) {
      if (t.input.kind === "file" && isMaterializedJavaCandidate(t.input.path)) {
        void requestLibrarySourceOrigin(t.input.path);
      }
    }
  }, [tabs, originVersion]);

  const hints = useTitleHints();
  const [dropZone, setDropZone] = useState<DropZone | null>(null);
  const renameTarget = useTabRename((s) => (s.target?.paneId === paneId ? s.target : null));
  // The nonce of a rename the user already committed or cancelled. A later request has a new nonce.
  const [closedNonce, setClosedNonce] = useState<number | null>(null);
  const editing =
    renameTarget && closedNonce !== renameTarget.nonce && tabs.some((t) => t.id === renameTarget.tabId)
      ? renameTarget
      : null;
  const commitRename = useCallback(
    (tabId: string, title: string) => {
      const request = useTabRename.getState().target;
      if (request?.paneId === paneId && request.tabId === tabId) setClosedNonce(request.nonce);
      const tab = useTabs.getState().panes[paneId]?.tabs.find((t) => t.id === tabId);
      const rename = tab && useContributions.getState().editorKinds.get(tab.input.kind)?.rename;
      if (tab && rename) void Promise.resolve(rename(tab.input, title));
    },
    [paneId],
  );
  const cancelRename = useCallback(
    (tabId: string) => {
      const request = useTabRename.getState().target;
      if (request?.paneId === paneId && request.tabId === tabId) setClosedNonce(request.nonce);
    },
    [paneId],
  );
  const tabPrefs = useEditorPrefs().tabs;
  const groups = useTabGroups(tabs, groupsTabs(tabPrefs));
  const distractionFree = useDistractionFree((s) => s.active);
  const { showExtension, markModified, showCloseButton, showFileIcon, showDirectoryForNonUnique, showFullPathOnHover } =
    tabPrefs;

  const files = useFilePresentations(
    tabs.flatMap((t) => (t.input.kind === "file" && t.input.path ? [t.input.path] : [])),
  );
  const items: TabItem[] = useMemo(() => {
    // A kind's title may change without the tab state (a renamed agent task).
    void titleRevision;
    // A kind's tab tint comes from its own store (a data source's colour), which the tab
    // state knows nothing about: `tintRevision` says it moved.
    void tintRevision;
    const names = tabs.map((t) => editorTabViewTitle(t.id, t.input) ?? tabTitle(t.input, kinds));
    return tabs.map((t, i) => {
      const origin = t.input.kind === "file" ? origins[i] : null;
      const rawName = names[i]!;
      const isLibrary = !!origin || (t.input.kind === "file" && !!t.input.path && isLibraryPath(t.input.path));
      // Match IDEA: attached sources (a `-sources.jar` or the JDK `src.zip`) are genuine `.java`
      // files and keep their `.java` tab title. Only a decompiled class with no source is `.class`.
      const full = origin?.decompiled ? rawName.replace(/\.java$/i, ".class") : rawName;
      const dot = full.lastIndexOf(".");
      const kindTint = tabTint(t.input, kinds);
      const tint =
        tints[i] ||
        kindTint ||
        (fileColors && t.input.kind === "file" && t.input.path ? fileColors(t.input.path) : undefined);
      const name = tabLabels[i] ?? (t.input.kind === "file" && !showExtension && dot > 0 ? full.slice(0, dot) : full);
      const dupe = !showDirectoryForNonUnique
        ? null
        : t.input.kind === "file" && t.input.path
          ? (hints.get(t.input.path) ?? null)
          : names.filter((n) => n === name).length > 1 && t.input.path
            ? (gitRevisionOf(t.input.path)?.revision.slice(0, 8) ?? basename(dirname(t.input.path)))
            : null;
      const group = groups?.[i];
      const kindMark = tabTrailing(t.input, kinds);
      const libraryReadOnly = readOnlyTabs[i] && isLibrary;
      const file = t.input.kind === "file" && t.input.path ? files.get(t.input.path) : undefined;
      const title = markModified && dirty[i] ? `*${name}` : name;
      const prefix = t.input.kind === "file" && dupe ? (dupe.endsWith("/") ? dupe : `${dupe}/`) : null;
      const originTooltip = origin
        ? showFullPathOnHover
          ? `${sourceOriginContainer(origin)}\n${t.input.path ?? name}`
          : sourceOriginContainer(origin)
        : null;
      return {
        id: t.id,
        label: prefix ? (
          <span className={styles.tabPath}>
            <span className={styles.tabDirectory}>
              <span>{prefix}</span>
            </span>
            <span className={clsx(styles.tabFilename, file?.deprecated && styles.deprecated)}>{title}</span>
          </span>
        ) : (
          <>
            {file?.deprecated ? <span className={styles.deprecated}>{title}</span> : title}
            {dupe && <span className={styles.dupe}>{dupe}</span>}
          </>
        ),
        text: prefix ? `${prefix}${name}` : dupe ? `${name} — ${dupe}` : name,
        verbatim: true,
        icon: showFileIcon
          ? t.input.kind === "file" && t.input.path
            ? (tabIcons[i] ??
              pinnedModuleInfoTabIcon(t.input.path, isLibrary || isJavaAnalyzerCachePath(t.input.path)) ??
              (origin?.decompiled ? fileIconName(full) : file?.icon))
            : tabIcon(t.input, kinds)
          : undefined,
        italic: t.preview,
        pinned: t.pinned,
        error: t.input.kind === "file" && errors[i],
        modified: dirty[i],
        // IDEA: hiding the close button is visual only. Keep close gestures
        // (middle click, Shift+click, Delete) alive when its position is None.
        showCloseButton,
        color: colors[i] || undefined,
        tint,
        // A decoration-tinted tab keeps the full `--tint-strength`; only the softer file
        // colour drops to `--file-tint-strength`, so a table matches its console.
        tintStrength: tints[i] || kindTint ? undefined : "var(--file-tint-strength)",
        // Pinned tabs stay at the top, outside the groups.
        group: group && !t.pinned ? { key: group.key, label: group.name ?? tx("Other") } : undefined,
        stripe: group && tabGroupColor(group),
        tooltip:
          originTooltip ??
          virtualTooltip(t.input) ??
          pluginTabTooltips[i] ??
          (showFullPathOnHover ? (t.input.path ?? name) : undefined),
        trailing: (
          <>
            {libraryReadOnly && <Icon name="lock" size={10} className={styles.readOnlyLock} label={tx("Read-only")} />}
            {kindMark}
          </>
        ),
        editor:
          editing?.tabId === t.id ? (
            <TabRenameField
              key={editing.nonce}
              initial={kinds.get(t.input.kind)?.renameInitial?.(t.input) ?? name}
              onCommit={(title) => commitRename(t.id, title)}
              onCancel={() => cancelRename(t.id)}
            />
          ) : undefined,
      };
    });
  }, [
    files,
    tabs,
    kinds,
    titleRevision,
    tintRevision,
    dirty,
    colors,
    errors,
    tints,
    tabLabels,
    pluginTabTooltips,
    tabIcons,
    origins,
    readOnlyTabs,
    fileColors,
    groups,
    hints,
    showExtension,
    markModified,
    showCloseButton,
    showFileIcon,
    showDirectoryForNonUnique,
    showFullPathOnHover,
    editing,
    commitRename,
    cancelRename,
  ]);

  const pinnedCount = tabs.filter((t) => t.pinned).length;
  // Settings › Editor Tabs › Tab placement Left / Right: a vertical, scrolling column.
  const vertical = tabPrefs.placement === "left" || tabPrefs.placement === "right";
  const sideTabsStyle = useSideTabsStyle();
  const pinnedRow = tabPrefs.pinnedSeparateRow && pinnedCount > 0 && pinnedCount < tabs.length;
  const dnd = useMemo(() => {
    // A tab released outside the window detaches into a forced new window.
    const dropOutside = (raw: string) => {
      const p = parseTabPayload(raw);
      if (p) void ctrl.detachTab(p.paneId, p.tabId);
    };
    const strip = (offset: number, pin?: boolean): TabsDnd => ({
      type: EDITOR_TAB_MIME,
      payload: (tabId) => JSON.stringify({ paneId, tabId }),
      accepts: (data) => acceptsEditorDrop(data.type, data),
      onDrop: (raw, index) => {
        const p = parseTabPayload(raw);
        if (p) ctrl.moveTab(p.paneId, p.tabId, paneId, index + offset, pin);
      },
      onExternalDrop: (data, index, x, y) => {
        dropOnEditor(data, { paneId, zone: "center", index: index + offset, pinned: pin, x, y });
      },
      onDropOutside: dropOutside,
    });
    return { all: strip(0), pinned: strip(0, true), rest: strip(pinnedCount, false) };
  }, [ctrl, paneId, pinnedCount]);

  // Dropping a tab or project files on the editor: an edge splits, the middle opens / moves here.
  const contentRef = useRef<HTMLDivElement>(null);
  const hasPane = !!pane;
  useEffect(() => {
    const el = contentRef.current;
    if (!el) return;
    const zoneAt = (x: number, y: number) => dropZoneAt(x, y, el.getBoundingClientRect());
    return registerDropTarget(el, {
      accepts: (type, data) => type === EDITOR_TAB_MIME || type === FILES_DRAG || acceptsEditorDrop(type, data),
      over: (data, x, y) => {
        if (data.type === FILES_DRAG) setDropZone(droppedFiles(data.payload).length ? zoneAt(x, y) : null);
        else
          setDropZone(
            data.type === EDITOR_TAB_MIME || editorDropAllowsSplit(data.type, data) ? zoneAt(x, y) : "center",
          );
        overEditorDrop(data, { paneId, zone: zoneAt(x, y), x, y });
      },
      leave: () => {
        setDropZone(null);
        leaveEditorDrop();
      },
      drop: (data, x, y) => {
        const zone = zoneAt(x, y);
        setDropZone(null);
        if (data.type === FILES_DRAG) {
          void ctrl.openFilesIn(droppedFiles(data.payload), paneId, zone);
          return;
        }
        if (data.type !== EDITOR_TAB_MIME) {
          const target = useTabs.getState().panes[paneId];
          dropOnEditor(data, {
            paneId,
            zone,
            x,
            y,
            ...(zone === "center" ? { index: target?.tabs.length ?? 0 } : {}),
          });
          return;
        }
        const p = parseTabPayload(data.payload);
        if (!p) return;
        const target = useTabs.getState().panes[paneId];
        if (zone === "center") ctrl.moveTab(p.paneId, p.tabId, paneId, target?.tabs.length ?? 0);
        else ctrl.moveTabToSplit(p.paneId, p.tabId, paneId, zone);
      },
    });
  }, [ctrl, paneId, hasPane]);

  if (!pane) return null;
  const active = pane.tabs.find((t) => t.id === pane.active) ?? null;
  const kept = keptTabs(pane.tabs, pane.mru, kinds, wrappers, wrapperOverrides);

  const onFocus = () => {
    setContext("editorFocus", true);
    clearProjectViewLead();
    if (!isActivePane) ctrl.focusPane(paneId);
    ctrl.publishContext();
  };
  const onBlur = (e: FocusEvent) => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setContext("editorFocus", false);
    // CodeMirror reports a blur only for a focus it has registered: focus a menu gives back and
    // another field takes at once would otherwise leave `editorTextFocus` set.
    ctrl.publishContext();
  };

  const hidden = tabPrefs.placement === "none" || distractionFree;
  const strip = (stripItems: TabItem[], stripDnd: TabsDnd, trailing: ReactNode) => (
    <Tabs
      className={clsx(
        styles.tabs,
        tabPrefs.smallLabels && styles.smallLabels,
        !pinnedRow && hidden && styles.tabsHidden,
      )}
      variant="editor"
      orientation={vertical ? "vertical" : "horizontal"}
      aria-label="Editor tabs"
      items={stripItems}
      activeId={pane.active}
      panelIdPrefix={`editor-${paneId}`}
      dnd={stripDnd}
      layout={tabPrefs.multipleRows ? "wrap" : tabPrefs.oneRowOverflow === "squeeze" ? "squeeze" : "scroll"}
      hiddenTabsOnly
      closePosition={tabPrefs.closeButtonPosition === "left" ? "left" : "right"}
      onSelect={(id) => ctrl.activate(paneId, id)}
      onClose={(id) => void ctrl.closeTab(paneId, id)}
      onCloseOthers={(id) => void ctrl.closeOthers(paneId, id)}
      onTogglePin={(id) => ctrl.togglePin(paneId, id)}
      closeOnShiftClick
      // IDEA: a double click on the strip's empty part maximizes the editor, as on a tab.
      onBlankDoubleClick={() => void executeAction("toolwindow.hideAll")}
      onDoubleClick={(id) => {
        // IDEA: a preview tab becomes a regular one; any other tab maximizes the editor.
        if (pane.tabs.find((t) => t.id === id)?.preview) ctrl.keepTab(paneId, id);
        else void executeAction("toolwindow.hideAll");
      }}
      onContextMenu={(id, e) => {
        const tab = pane.tabs.find((t) => t.id === id);
        if (!tab) return;
        e.preventDefault();
        // Contributed groups (Run '…') may read a background tab's file first (bounded wait).
        const at = { x: e.clientX, y: e.clientY };
        const path = tab.input.kind === "file" ? tab.input.path : undefined;
        if (!path) return showContextMenu(at, ctrl.tabMenu(paneId, tab));
        void prepareMenuGroups("editorTab", { paths: [path] }).then(() =>
          showContextMenu(at, ctrl.tabMenu(paneId, tab)),
        );
      }}
      trailing={trailing}
    />
  );
  const actions = active && !hidden ? <EditorTabActions paneId={paneId} tab={active} /> : undefined;

  return (
    <section
      className={clsx(
        styles.pane,
        multiPane && !isActivePane && styles.inactivePane,
        tabPrefs.placement === "bottom" && styles.tabsBottom,
        vertical && styles.tabsVertical,
        tabPrefs.placement === "right" && styles.tabsRight,
      )}
      style={vertical ? sideTabsStyle : undefined}
      data-pane-id={paneId}
      data-focus-scope=""
      aria-label={tx("Editor")}
      onFocus={onFocus}
      onBlur={onBlur}
    >
      {pinnedRow ? (
        // Settings › Editor Tabs › Show pinned tabs in a separate row.
        <div className={clsx(styles.tabRows, hidden && styles.tabsHidden)}>
          {strip(items.slice(0, pinnedCount), dnd.pinned, vertical ? actions : undefined)}
          {strip(items.slice(pinnedCount), dnd.rest, vertical ? undefined : actions)}
        </div>
      ) : (
        strip(items, dnd.all, actions)
      )}
      {vertical && !hidden && <SideTabsResizer side={tabPrefs.placement === "left" ? "left" : "right"} />}
      <div className={styles.body}>
        <div
          className={styles.content}
          role="tabpanel"
          id={active ? `editor-${paneId}-panel-${active.id}` : undefined}
          aria-labelledby={active ? `editor-${paneId}-tab-${active.id}` : undefined}
          ref={contentRef}
        >
          {kept.map((tab) => (
            <EditorSurface key={tab.id} tab={tab} shown={tab === active} kept>
              {isTextInput(tab.input) ? (
                <PaneContent paneId={paneId} tab={tab} tabsVisible={!hidden} />
              ) : (
                <KindEditor input={tab.input} />
              )}
            </EditorSurface>
          ))}
          {!active ? (
            <EmptyEditor />
          ) : (
            !kept.includes(active) && <PaneContent paneId={paneId} tab={active} tabsVisible={!hidden} />
          )}
          {dropZone && <div className={clsx(styles.dropZone, styles[`drop-${dropZone}`])} aria-hidden="true" />}
        </div>
        <GroupPanels paneId={paneId} tabId={active && isTextInput(active.input) ? active.id : null} />
      </div>
    </section>
  );
});

/**
 * The group's contributed panels (plugin minimaps) at its right edge. Mounted once per group,
 * kept while it switches tabs; hidden while the group shows something other than a text editor.
 */
function GroupPanels({ paneId, tabId }: { paneId: string; tabId: string | null }) {
  const panels = useEditorGroupPanels((s) => s.panels);
  if (!panels.size) return null;
  return (
    <div className={styles.groupPanels} hidden={!tabId}>
      {[...panels.values()].map((p) => (
        <div key={p.id} className={styles.groupPanel} style={{ width: p.width }}>
          <p.component paneId={paneId} tabId={tabId} />
        </div>
      ))}
    </div>
  );
}

/** Tab tooltip of a library class: where it comes from, then its URI. */
function virtualTooltip(input: EditorInput): string | null {
  if (input.kind !== "virtual") return null;
  const d = virtualData(input);
  return [d?.description, input.path].filter(Boolean).join("\n");
}

const sourceShown = () => false;

/** Code breadcrumbs of a text editor, unless its wrapper hides the source (Markdown Preview Only). */
function PaneBreadcrumbs({
  wrapper,
  path,
  tabId,
  position,
}: {
  wrapper: TextEditorWrapperContribution | undefined;
  path: string;
  tabId: string;
  position: "top" | "bottom";
}) {
  // Keyed by the wrapper id, so the hook stays the same for the component's life.
  const useSourceHidden = wrapper?.useSourceHidden ?? sourceShown;
  if (useSourceHidden(tabId)) return null;
  return <CodeBreadcrumbs path={path} tabId={tabId} position={position} />;
}

const PaneContent = memo(function PaneContent({
  paneId,
  tab,
  tabsVisible,
}: {
  paneId: string;
  tab: Tab;
  tabsVisible: boolean;
}) {
  const shown = usePaneShown();
  const crumbs = !useDistractionFree((s) => s.active) && shown;
  const wrappers = useTextEditorWrappers((s) => s.wrappers);
  const wrapperOverrides = useTextEditorWrappers((s) => s.overrides);
  if (isTextInput(tab.input)) {
    const virtual = tab.input.kind === "virtual" ? virtualData(tab.input) : undefined;
    const wrapper = wrapperForInput(wrappers, wrapperOverrides, tab.input);
    const host = shown && <TextEditorHost key={tab.id} tabId={tab.id} />;
    const findBar = shown && <FindBar paneId={paneId} />;
    return (
      <>
        {shown &&
          (virtual ? (
            <VirtualBanner path={tab.input.path!} decompiled={virtual.decompiled} description={virtual.description} />
          ) : (
            <EditorBanners path={tab.input.path} tabId={tab.id} />
          ))}
        {!wrapper?.findBarInSource && findBar}
        {crumbs && (
          <PaneBreadcrumbs
            key={`top:${wrapper?.id}`}
            wrapper={wrapper}
            path={tab.input.path!}
            tabId={tab.id}
            position="top"
          />
        )}
        {wrapper ? (
          <wrapper.component
            key={`${tab.id}:${wrapper.id}`}
            path={tab.input.path}
            tabId={tab.id}
            actionsInTabs={tabsVisible && !!wrapper.tabActions}
          >
            {wrapper.findBarInSource && findBar}
            {host}
          </wrapper.component>
        ) : (
          host
        )}
        {crumbs && (
          <PaneBreadcrumbs
            key={`bottom:${wrapper?.id}`}
            wrapper={wrapper}
            path={tab.input.path!}
            tabId={tab.id}
            position="bottom"
          />
        )}
      </>
    );
  }
  return (
    <EditorSurface key={tab.id} tab={tab} shown>
      <KindEditor input={tab.input} />
    </EditorSurface>
  );
});

/** Tabs of a pane kept mounted while hidden: the most recently used ones of `keepAlive` kinds. */
const KEPT_TABS = 5;

function keptTabs(
  tabs: Tab[],
  mru: string[],
  kinds: Map<string, EditorKindContribution>,
  wrappers: ReadonlyMap<string, TextEditorWrapperContribution>,
  overrides: Readonly<Record<string, string>>,
): Tab[] {
  const recent = mru
    .map((id) => tabs.find((t) => t.id === id))
    .filter(
      (t): t is Tab =>
        !!t && (!!kinds.get(t.input.kind)?.keepAlive || !!wrapperForInput(wrappers, overrides, t.input)?.keepAlive),
    )
    .slice(0, KEPT_TABS);
  // In tab order, so switching tabs doesn't move their DOM (which would lose scroll offsets).
  return tabs.filter((t) => recent.includes(t));
}

/**
 * `shown`: the pane's visible tab, which focusing the editor area reaches. A hidden `kept` tab
 * keeps its layout (content-visibility), so showing it again needn't lay it out from scratch;
 * its content can't be focused or hit while skipped.
 */
function EditorSurface({
  tab,
  shown,
  kept = false,
  children,
}: {
  tab: Tab;
  shown: boolean;
  kept?: boolean;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useSelectionVisibility(ref, kept);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!kept || shown || !el) return;
    const sel = el.ownerDocument.getSelection();
    if (sel && !sel.isCollapsed && sel.rangeCount > 0 && sel.getRangeAt(0).intersectsNode(el)) {
      el.setAttribute("data-selection", "");
      sel.removeAllRanges();
    }
  }, [kept, shown]);
  return (
    <div
      ref={ref}
      className={clsx(
        styles.kind,
        kept && styles.kept,
        kept && isTextInput(tab.input) && styles.keptText,
        !shown && styles.keptHidden,
      )}
      data-editor-focus={shown && !isTextInput(tab.input) ? "" : undefined}
      tabIndex={-1}
      aria-hidden={shown ? undefined : true}
      data-kept-hidden={shown ? undefined : ""}
    >
      <EditorTabIdProvider value={tab.id}>
        <EditorShownProvider value={shown}>{children}</EditorShownProvider>
      </EditorTabIdProvider>
    </div>
  );
}

const KindEditor = memo(function KindEditor({ input }: { input: EditorInput }) {
  const kinds = useContributions((s) => s.editorKinds);
  const kind = kinds.get(input.kind);
  if (!kind) return <EmptyState icon="file" title={tx`No editor for “${input.kind}”`} />;
  const Component = kind.component;
  return <Component input={input} />;
});

/** Actions at the right end of the tab row (IDEA: split, tab actions ⋮). */
function EditorTabActions({ paneId, tab }: { paneId: string; tab: Tab }) {
  const ctrl = editorController();
  const wrappers = useTextEditorWrappers((s) => s.wrappers);
  const wrapperOverrides = useTextEditorWrappers((s) => s.overrides);
  const LayoutActions = wrapperForInput(wrappers, wrapperOverrides, tab.input)?.tabActions;
  const [open, setOpen] = useState(false);
  const moreRef = useRef<HTMLButtonElement>(null);
  const phone = useFormFactor((s) => s.formFactor === "phone");
  const touch = useFormFactor((s) => s.touch);
  const editing = useTouchEditing((s) => s.editing);
  const text = isTextInput(tab.input);
  const items: MenuItem[] = [];
  if (open) {
    if (phone && text) {
      if (editing) {
        const history = (action: string) => {
          ctrl.focus();
          void executeAction(action);
        };
        items.push(
          { label: "Undo", run: () => history("edit.undo") },
          { label: "Redo", run: () => history("edit.redo") },
        );
      }
      items.push(
        { kind: "action", action: "find.inFile" },
        { kind: "action", action: "find.replaceInFile" },
        { kind: "action", action: "find.inPath" },
        { kind: "action", action: "find.replaceInPath" },
        { kind: "separator" },
      );
    }
    items.push(...ctrl.tabMenu(paneId, tab));
  }
  return (
    <div className={styles.tabActions}>
      <ContributedToolbar slot="editor.title" />
      {LayoutActions && <LayoutActions path={tab.input.path!} tabId={tab.id} />}
      {phone && text && !LayoutActions && <IconButton icon="search" action="find.inFile" title="Find" size="small" />}
      {touch && (!phone || text) && (
        // A touch screen's editors open for reading (`touchReadMode`).
        <IconButton
          icon={editing ? "check" : "edit"}
          title={editing ? "Done" : "Edit"}
          size="small"
          pressed={editing}
          onClick={() => {
            setTouchEditing(!editing);
            const content = document.querySelector<HTMLElement>(`[data-pane-id="${CSS.escape(paneId)}"] .cm-content`);
            // Focused in the tap itself, or iOS keeps the keyboard down.
            if (!editing) content?.focus();
            else content?.blur();
          }}
        />
      )}
      {/* A phone has no room for splits. */}
      {!phone && (
        <IconButton
          icon="split"
          title="Split Right"
          size="small"
          onClick={() => {
            ctrl.activate(paneId, tab.id, false);
            ctrl.split(paneId, "row");
          }}
        />
      )}
      <IconButton
        ref={moreRef}
        icon="more"
        title="Tab Actions"
        size="small"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      />
      <Menu
        open={open}
        onClose={() => setOpen(false)}
        anchor={moreRef}
        placement="bottom-end"
        aria-label="Tab actions"
        items={items}
      />
    </div>
  );
}

function wrapperForInput(
  wrappers: ReadonlyMap<string, TextEditorWrapperContribution>,
  overrides: Readonly<Record<string, string>>,
  input: EditorInput,
) {
  if (input.path && (input.kind === "file" || input.kind === "virtual")) {
    return textEditorWrapperFor(wrappers, input.path, input.kind === "virtual", overrides);
  }
}
