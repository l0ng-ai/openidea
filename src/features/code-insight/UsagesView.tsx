/**
 * "usages" tool window: Find Usages results grouped by file with line
 * previews, one tab per search (pinnable, as the Find tool window's tabs).
 */
import { openCodeLocation } from "@/editor/api";
import { useCallback, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import clsx from "clsx";
import { create } from "zustand";
import { useFileTabSize } from "@/editor/core/fileTabSize";
import { previewColors, tokenSpans, useLineTokens } from "@/editor/lineTokens";
import { ResultLine, currentRange, resultEdits } from "@/editor/resultPositions";
import { save } from "@/platform/dialog";
import { writeDesktopText } from "@/platform/desktopFiles";
import { formatMessage, tx, useTx } from "@/platform/i18n";
import { useEditorPrefs } from "@/platform/editorSettings";
import { BUNDLED_MONO_FAMILY, monoFontFamily } from "@/platform/fonts";
import { formatBinding, shortcutLabel } from "@/platform/keymap";
import { basename, relativeDir, useProject } from "@/platform/project";
import type { RootFolder } from "@/platform/languageSettings";
import { currentRoots, useEffectiveRoots, type ProjectFileSet } from "@/platform/projectRoots";
import { notifications, useOccurrenceNavigator } from "@/workbench/contributions";
import {
  EmptyState,
  Icon,
  IconButton,
  SourcePreview,
  SplitGroup,
  SplitHandle,
  SplitPanel,
  Spinner,
  Tabs,
  Tree,
  fileIconName,
  showContextMenu,
  type MenuItem,
  type TreeHandle,
  type TreeRowState,
  T,
} from "@/ui";
import { previewText } from "./ipc";
import {
  activeUsageSearch,
  closeUsageTab,
  pinUsageTab,
  trimPreview,
  usageCount,
  useUsages,
  useUsagesOptions,
  type Usage,
  type UsageGroup,
  type UsageSearch,
} from "./usages";
import styles from "./UsagesView.module.css";

import {
  UsageAccessFilter,
  UsageScopeSelect,
  filterUsageAccess,
  supportsUsageAccess,
  useUsageAccessOptions,
  currentUsageFileSet,
  useUsageFileSet,
  type UsageAccessOptions,
} from "./UsageAccessFilter";

type Node =
  | { kind: "summary"; key: string }
  | { kind: "file"; key: string; group: UsageGroup }
  | { kind: "usage"; key: string; usage: Usage };

export function UsagePreview({ usage }: { usage: Usage }) {
  const { text, textCol, from, to } = trimPreview(usage);
  const tokens = useLineTokens({ path: usage.path, line: usage.line, col: textCol }, text);
  return (
    <span className={styles.preview}>
      {tokenSpans(text, 0, from, tokens, "b:")}
      <mark className={styles.match}>{text.slice(from, to)}</mark>
      {tokenSpans(text, to, text.length, tokens, "a:")}
    </span>
  );
}

function usageTabLabel(t: UsageSearch, tx: (text: string) => string): string {
  if (!t.symbol) return tx("Usages");
  const text =
    t.scope === "project"
      ? tx("Usages of '{symbol}' in Project Files")
      : t.scope === "libraries"
        ? tx("Usages of '{symbol}' in Project and Libraries")
        : tx("Usages of '{symbol}'");
  return formatMessage(text, { symbol: t.symbol });
}

/** Tool window header: one content tab per search (`Usages of 'foo'`). */
export function UsagesTabs() {
  const tx = useTx();
  const tabs = useUsages((s) => s.tabs);
  const search = useUsages(activeUsageSearch);
  if (!search) return null;
  const label = (t: (typeof tabs)[number]) => usageTabLabel(t, tx);
  return (
    <Tabs
      variant="compact"
      className={styles.tabs}
      aria-label="Usage searches"
      items={tabs.map((t) => ({
        id: String(t.id),
        label: label(t),
        verbatim: true,
        closable: true,
        pinned: t.pinned,
      }))}
      activeId={String(search.id)}
      onSelect={(id) => useUsages.setState({ active: Number(id) })}
      onClose={(id) => closeUsageTab(Number(id))}
      onTogglePin={(id) => {
        const t = tabs.find((x) => x.id === Number(id));
        if (t) pinUsageTab(t.id, !t.pinned);
      }}
      onContextMenu={(id, e) => {
        const t = tabs.find((x) => x.id === Number(id));
        if (!t) return;
        // IDEA's content tab menu.
        showContextMenu(e, [
          { id: "close", label: "Close Tab", run: () => closeUsageTab(t.id) },
          { id: "closeAll", label: "Close All Tabs", run: () => tabs.forEach((o) => closeUsageTab(o.id)) },
          {
            id: "closeOthers",
            label: "Close Other Tabs",
            disabled: tabs.length < 2,
            run: () => tabs.forEach((o) => o.id !== t.id && closeUsageTab(o.id)),
          },
          { kind: "separator" },
          { id: "pin", label: t.pinned ? "Unpin Tab" : "Pin Tab", run: () => pinUsageTab(t.id, !t.pinned) },
        ]);
      }}
    />
  );
}

const SUMMARY_KEY = "\u0000summary";

const usageKey = (u: Usage) =>
  `${u.path}:${u.line}:${u.col}:${u.sourceLocation?.range.end.line ?? u.line}:${u.sourceLocation?.range.end.col ?? u.endCol}`;

/** Excluded (⌫) usages per search. */
const useExcluded = create<{ byTab: Record<number, ReadonlySet<string>> }>(() => ({ byTab: {} }));
const NONE: ReadonlySet<string> = new Set();

/** Usages under a node (itself for a usage). */
function nodeUsages(n: Node, files: readonly Node[]): Usage[] {
  if (n.kind === "usage") return [n.usage];
  if (n.kind === "file") return n.group.usages;
  return files.flatMap((f) => (f.kind === "file" ? f.group.usages : []));
}

/** Toggles exclusion of `usages`: all excluded already → include them, else exclude them all. */
export function toggleExcludedUsages(excluded: ReadonlySet<string>, usages: readonly Usage[]): Set<string> {
  const keys = usages.map(usageKey);
  const next = new Set(excluded);
  if (keys.every((k) => excluded.has(k))) keys.forEach((k) => next.delete(k));
  else keys.forEach((k) => next.add(k));
  return next;
}

/** The search's file groups as the tree shows them (access filter applied, files left empty dropped). */
function shownGroups(
  groups: readonly UsageGroup[],
  options: UsageAccessOptions,
  fileSet: ProjectFileSet,
  roots: readonly RootFolder[],
): UsageGroup[] {
  return groups
    .map((g) => ({ ...g, usages: filterUsageAccess(g.usages, options, fileSet, roots) }))
    .filter((g) => g.usages.length > 0);
}

function exportedGroups(
  groups: readonly UsageGroup[],
  options: UsageAccessOptions,
  fileSet: ProjectFileSet,
  roots: readonly RootFolder[],
  excluded: ReadonlySet<string>,
): UsageGroup[] {
  return shownGroups(groups, options, fileSet, roots)
    .map((g) => ({ ...g, usages: g.usages.filter((u) => !excluded.has(usageKey(u))) }))
    .filter((g) => g.usages.length > 0);
}

/** The file set a search is limited to; result-only searches (Safe Delete's usages) have none. */
const setOf = (search: UsageSearch) => (search.rerun === null ? "all" : currentUsageFileSet(search.scope));

/** Export to Text File: the tree as shown (access filter applied), indented four spaces a level, without excluded usages. */
export function usagesReportText(
  search: UsageSearch,
  root: string,
  options: UsageAccessOptions,
  excluded: ReadonlySet<string>,
  fileSet: ProjectFileSet = setOf(search),
  roots: readonly RootFolder[] = currentRoots(),
): string {
  const files = exportedGroups(search.groups, options, fileSet, roots, excluded);
  const total = usageCount(files);
  const note = search.note ? `  ${search.note}` : "";
  const lines = [
    usageTabLabel(search, tx),
    `${tx("Found usages")}  (${total} ${tx(total === 1 ? "result" : "results")})${note}`,
  ];
  for (const g of files) {
    const dir = relativeDir(root, g.path);
    const n = g.usages.length;
    lines.push(`    ${basename(g.path)}${dir ? `  ${dir}` : ""}  (${n} ${tx(n === 1 ? "usage" : "usages")})`);
    for (const u of g.usages) lines.push(`        ${currentRange(u).line + 1}  ${u.text.trim()}`);
  }
  return `${lines.join("\n")}\n`;
}

const excludedIn = (search: UsageSearch) => useExcluded.getState().byTab[search.id] ?? NONE;

/** Whether the active search has usages to export (shown and not excluded). */
export function canExportUsages(): boolean {
  const search = activeUsageSearch(useUsages.getState());
  return (
    !!search &&
    !search.loading &&
    exportedGroups(search.groups, useUsageAccessOptions.getState(), setOf(search), currentRoots(), excludedIn(search))
      .length > 0
  );
}

/** Saves the active search's results as text, to a file picked in the save dialog. */
export async function exportUsagesToTextFile(): Promise<void> {
  const search = activeUsageSearch(useUsages.getState());
  if (!search || !canExportUsages()) return;
  const text = usagesReportText(
    search,
    useProject.getState().project?.root ?? "",
    useUsageAccessOptions.getState(),
    excludedIn(search),
  );
  const path = await save({
    title: tx("Export to Text File"),
    defaultPath: `${usageTabLabel(search, tx).replace(/[/\\:*?"<>|]/g, "_")}.txt`,
    filters: [{ name: tx("Text file"), extensions: ["txt"] }],
  });
  if (!path) return;
  try {
    await writeDesktopText(path, text);
  } catch (e) {
    notifications().notify({
      level: "error",
      title: tx("Cannot export the usages"),
      body: e instanceof Error ? e.message : String(e),
      key: "usages.export",
    });
  }
}

/** `lead` among the results shown: a rerun can find another usage where this one was. */
function shownUsage(files: readonly Node[], lead: Node & { kind: "usage" }): Node | null {
  const file = files.find((f) => f.key === lead.usage.path);
  const usage = file?.kind === "file" ? file.group.usages.find((u) => usageKey(u) === lead.key) : undefined;
  return usage ? { ...lead, usage } : null;
}

function openUsage(u: Usage, focus: boolean) {
  const { line, col } = currentRange(u);
  void openCodeLocation(u.path, { line, col }, { focus });
}

export function UsagesView() {
  const tx = useTx();
  const search = useUsages(activeUsageSearch);
  const root = useProject((s) => s.project?.root ?? "");
  const [collapsed, setCollapsed] = useState<{ id: number | null; keys: ReadonlySet<string> }>({
    id: null,
    keys: new Set(),
  });
  const accessOptions = useUsageAccessOptions();
  const storedSet = useUsageFileSet(search?.scope);
  const fileSet = search?.rerun === null ? "all" : storedSet;
  const effectiveRoots = useEffectiveRoots();
  const allUsages = useMemo(() => search?.groups.flatMap((g) => g.usages) ?? [], [search?.groups]);
  const files = useMemo<Node[]>(
    () =>
      shownGroups(search?.groups ?? [], accessOptions, fileSet, effectiveRoots).map((g) => ({
        kind: "file",
        key: g.path,
        group: g,
      })),
    [search?.groups, accessOptions, fileSet, effectiveRoots],
  );
  const roots = useMemo<Node[]>(() => (files.length ? [{ kind: "summary", key: SUMMARY_KEY }] : []), [files.length]);
  const searchId = search?.id ?? null;
  const expanded = useMemo(() => {
    const hidden = collapsed.id === searchId ? collapsed.keys : new Set<string>();
    return new Set([SUMMARY_KEY, ...files.map((r) => r.key)].filter((k) => !hidden.has(k)));
  }, [files, collapsed, searchId]);
  const getChildren = useCallback(
    (n: Node): Node[] | undefined =>
      n.kind === "summary"
        ? files
        : n.kind === "file"
          ? n.group.usages.map((u) => ({ kind: "usage", key: usageKey(u), usage: u }) as Node)
          : undefined,
    [files],
  );
  const tree = useRef<TreeHandle>(null);
  const [lead, setLead] = useState<Node | null>(null);
  const excluded = useExcluded((s) => (searchId != null ? s.byTab[searchId] : undefined)) ?? NONE;

  useOccurrenceNavigator("usages", (dir, focus) => {
    const step = tree.current?.selectOccurrence(dir);
    const n = step?.node as Node | undefined;
    if (!step || n?.kind !== "usage") return null;
    openUsage(n.usage, focus);
    return step;
  });

  if (!search)
    return (
      <EmptyState>
        {tx`Use Find Usages (${shortcutLabel("find.usages") ?? formatBinding("Alt+F7")}) on a symbol to see its usages here`}
      </EmptyState>
    );
  const total = usageCount(search.groups);
  const visibleLead =
    lead?.kind === "usage"
      ? shownUsage(files, lead)
      : lead?.kind === "file"
        ? (files.find((f) => f.key === lead.key) ?? null)
        : roots.length
          ? lead
          : null;
  const setAll = (collapse: boolean) =>
    setCollapsed({ id: search.id, keys: collapse ? new Set(files.map((f) => f.key)) : new Set() });

  const exclude = () => {
    if (!visibleLead) return;
    const next = toggleExcludedUsages(excluded, nodeUsages(visibleLead, files));
    useExcluded.setState((s) => ({ byTab: { ...s.byTab, [search.id]: next } }));
    // Excluding moves on to the next usage, as in IDEA.
    if (next.size > excluded.size) tree.current?.selectOccurrence(1, { skipSubtree: true });
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if ((e.key === "Backspace" || e.key === "Delete") && !e.metaKey && !e.altKey && !e.ctrlKey) {
      e.preventDefault();
      exclude();
    }
  };
  const isExcluded = (n: Node) => nodeUsages(n, files).every((u) => excluded.has(usageKey(u)));
  // Jump to Source (F4, row menu): a file opens its first usage still in the results; the summary has no source.
  const jumpTarget = (n: Node): Usage | undefined =>
    n.kind === "usage"
      ? n.usage
      : n.kind === "file"
        ? (n.group.usages.find((u) => !excluded.has(usageKey(u))) ?? n.group.usages[0])
        : undefined;

  const renderNode = (n: Node, _state: TreeRowState) => {
    if (n.kind === "summary")
      return (
        <span className={styles.row}>
          <span className={styles.groupLabel}>
            <T>Found usages</T>
          </span>
          <span className={styles.count}>
            {fileSet === "all" && (!supportsUsageAccess(allUsages) || (accessOptions.read && accessOptions.write))
              ? total
              : `${files.reduce((n, f) => n + (f.kind === "file" ? f.group.usages.length : 0), 0)} / ${total}`}{" "}
            {tx(total === 1 ? "result" : "results")}
          </span>
          {search.note && <span className={styles.note}>{search.note}</span>}
        </span>
      );
    if (n.kind === "file") {
      const path = n.group.path;
      return (
        <span className={clsx(styles.row, isExcluded(n) && styles.excluded)}>
          <Icon name={fileIconName(basename(path), path)} size={16} className={styles.icon} />
          <span className={styles.file} title={path}>
            {basename(path)}
          </span>
          <span className={styles.directory} title={path}>
            {relativeDir(root, path)}
          </span>
          <span className={styles.count}>
            {n.group.usages.length} {tx(n.group.usages.length === 1 ? "usage" : "usages")}
          </span>
        </span>
      );
    }
    return (
      <span className={clsx(styles.row, styles.occurrence, excluded.has(n.key) && styles.excluded)}>
        <span className={styles.line}>
          <ResultLine path={n.usage.path} result={n.usage} />
        </span>
        <UsagePreview usage={n.usage} />
      </span>
    );
  };

  return (
    <div className={styles.view}>
      <div className={styles.toolbar} role="toolbar" aria-orientation="vertical" aria-label={tx("Usages actions")}>
        <IconButton
          icon="refresh"
          title={tx("Rerun Find Usages")}
          size="small"
          iconSize={16}
          shortcut={shortcutLabel("usages.rerun")}
          disabled={!search.rerun}
          onClick={() => search.rerun?.()}
        />
        <span className={styles.toolbarSep} />
        <IconButton icon="arrow-up" action="navigate.prevOccurrence" size="small" iconSize={16} />
        <IconButton icon="arrow-down" action="navigate.nextOccurrence" size="small" iconSize={16} />
        <span className={styles.toolbarSep} />
        <UsageAccessFilter items={allUsages} vertical />
        <IconButton icon="expand-all" title="Expand All" size="small" iconSize={16} onClick={() => setAll(false)} />
        <IconButton icon="collapse-all" title="Collapse All" size="small" iconSize={16} onClick={() => setAll(true)} />
        <span className={styles.toolbarSep} />
        <IconButton
          icon="export"
          title="Export to Text File…"
          action="usages.exportToTextFile"
          size="small"
          iconSize={16}
          disabled={search.loading || files.every(isExcluded)}
        />
      </div>
      <div className={styles.body} onKeyDown={onKeyDown}>
        {!search.error && search.rerun !== null && (
          <div className={styles.summary}>
            <label htmlFor="usages-scope">
              <T>Scope</T>
            </label>
            <UsageScopeSelect
              id="usages-scope"
              scope={search.scope}
              onScope={(scope) => (scope === "libraries" ? search.searchLibraries : search.searchProject)?.()}
            />
          </div>
        )}
        {(search.loading || search.error) && (
          <div className={styles.summary} role="status" aria-live="polite">
            {search.loading ? (
              <>
                <Spinner size={16} variant="spokes" />{" "}
                {search.symbol
                  ? formatMessage(tx("Searching for usages of '{symbol}'"), { symbol: search.symbol })
                  : tx("Searching for usages")}
                …
              </>
            ) : (
              <span className={styles.error}>{search.error}</span>
            )}
          </div>
        )}
        <UsagesSplit preview={<UsagesPreview node={visibleLead} files={files} />}>
          <Tree<Node>
            key={`${search.id}:${accessOptions.read}:${accessOptions.write}:${fileSet}`}
            aria-label="Usages"
            handleRef={tree}
            roots={roots}
            getKey={(n) => n.key}
            getLabel={(n) =>
              n.kind === "summary"
                ? tx("Found usages")
                : n.kind === "file"
                  ? basename(n.group.path)
                  : n.usage.text.trim()
            }
            getChildren={getChildren}
            isExpandable={(n) => n.kind !== "usage"}
            isOccurrence={(n) => n.kind === "usage" && !excluded.has(n.key)}
            expanded={expanded}
            onExpandedChange={(next) =>
              setCollapsed({
                id: search.id,
                keys: new Set([SUMMARY_KEY, ...files.map((f) => f.key)].filter((k) => !next.has(k))),
              })
            }
            renderNode={renderNode}
            multiSelect={false}
            onSelectionChange={(_sel, node) => {
              setLead(node);
              // Autoscroll to Source (off by default, as in IDEA): show the usage without leaving the list.
              if (node?.kind === "usage" && useUsagesOptions.getState().autoscroll) openUsage(node.usage, false);
            }}
            onContextMenu={(n, _sel, e) => {
              if (!n) return;
              const jumpTo = jumpTarget(n);
              showContextMenu(e, [
                ...(jumpTo
                  ? [
                      {
                        id: "jumpToSource",
                        label: "Jump to Source",
                        icon: "edit-source",
                        shortcut: "F4",
                        run: () => openUsage(jumpTo, true),
                      },
                      { kind: "separator" as const },
                    ]
                  : []),
                {
                  id: "exclude",
                  label: isExcluded(n) ? "Include" : "Exclude",
                  shortcut: "⌫",
                  run: () => {
                    setLead(n);
                    const next = toggleExcludedUsages(excluded, nodeUsages(n, files));
                    useExcluded.setState((s) => ({ byTab: { ...s.byTab, [search.id]: next } }));
                  },
                },
              ]);
            }}
            onActivate={(n) => {
              const u = n.kind === "usage" ? n.usage : n.kind === "file" ? n.group.usages[0] : undefined;
              if (u) openUsage(u, true);
            }}
            onJumpToSource={(n) => {
              const u = jumpTarget(n);
              if (u) openUsage(u, true);
            }}
            empty={
              !search.loading && !search.error ? (
                <EmptyState>{total ? tx("No usages match the filters") : <T>No usages found</T>}</EmptyState>
              ) : undefined
            }
          />
        </UsagesSplit>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// ⋮ menu entries (options live with the tab model in ./usages).

/** The Find Usages tool window's ⋮ menu entries. */
export function useUsagesHeaderMenu(): MenuItem[] {
  const preview = useUsagesOptions((s) => s.preview);
  const autoscroll = useUsagesOptions((s) => s.autoscroll);
  const openInNewTab = useUsagesOptions((s) => s.openInNewTab);
  return [
    {
      id: "preview",
      label: "Preview Source",
      checked: preview,
      run: () => useUsagesOptions.setState({ preview: !preview }),
    },
    {
      id: "autoscroll",
      label: "Autoscroll to Source",
      checked: autoscroll,
      run: () => useUsagesOptions.setState({ autoscroll: !autoscroll }),
    },
    {
      id: "openInNewTab",
      label: "Open Results in New Tab",
      checked: openInNewTab,
      run: () => useUsagesOptions.setState({ openInNewTab: !openInNewTab }),
    },
  ];
}

const DEFAULT_PREVIEW_LAYOUT = { usages: 50, preview: 50 };

function UsagesSplit({ preview, children }: { preview: ReactNode; children: ReactNode }) {
  const show = useUsagesOptions((s) => s.preview);
  const frame = useRef<HTMLDivElement>(null);
  const [stacked, setStacked] = useState(false);
  useLayoutEffect(() => {
    const el = frame.current;
    if (!show || !el) return;
    const measure = () => setStacked(el.clientWidth < 580);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [show]);
  if (!show) return children;
  return (
    <div ref={frame} className={styles.splitFrame}>
      <SplitGroup
        orientation={stacked ? "vertical" : "horizontal"}
        id="usages-preview-split"
        storageKey={stacked ? "openidea.usages.previewSplit.vertical" : "openidea.usages.previewSplit"}
        defaultLayout={DEFAULT_PREVIEW_LAYOUT}
      >
        <SplitPanel id="usages" minSize={stacked ? "30%" : 160} className={styles.panel}>
          {children}
        </SplitPanel>
        <SplitHandle />
        <SplitPanel id="preview" minSize={stacked ? "30%" : 160} className={styles.panel}>
          {preview}
        </SplitPanel>
      </SplitGroup>
    </div>
  );
}

function UsagesPreview({ node, files }: { node: Node | null; files: readonly Node[] }) {
  const usage = node?.kind === "usage" ? node.usage : node?.kind === "file" ? (node.group.usages[0] ?? null) : null;
  const settings = useProject((s) => s.settings?.editor);
  const { fallbackFont } = useEditorPrefs();
  const family = settings?.fontFamily;
  const fontFamily =
    (family && family !== BUNDLED_MONO_FAMILY) || fallbackFont.trim()
      ? monoFontFamily(family, fallbackFont, "var(--font-mono)")
      : undefined;
  const [loaded, setLoaded] = useState<{ path: string; edits: number } | null>(null);
  const latestLoad = useRef(0);
  const load = useCallback(async (path: string) => {
    const id = ++latestLoad.current;
    const edits = resultEdits(path);
    const text = await previewText(path);
    // `SourcePreview` drops the text of an earlier load that ends late.
    if (id === latestLoad.current) setLoaded({ path, edits });
    return text;
  }, []);
  // Loaded again when a usage is selected, or the filters change, after its file was edited.
  // eslint-disable-next-line react-hooks/exhaustive-deps -- as of the selection
  const version = useMemo(() => (usage ? resultEdits(usage.path) : 0), [usage, files]);
  // Where the usages are in the text shown: as of its load, or of the selection when it was loaded before.
  const places = useMemo(() => {
    const file = usage && files.find((f) => f.key === usage.path);
    return {
      line: usage ? currentRange(usage).line : 0,
      highlights: (file ? nodeUsages(file, files) : []).map(currentRange).map((u) => ({
        line: u.line,
        ranges: [[u.col, u.endCol] as const],
      })),
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- as of the load
  }, [usage, files, loaded]);
  // The text from before the edit keeps its marks until the edited one is there.
  const [shown, setShown] = useState(places);
  const outdated = loaded !== null && loaded.path === usage?.path && loaded.edits < version;
  if (!outdated && shown !== places) setShown(places);
  const { line, highlights } = outdated ? shown : places;
  const tabSize = useFileTabSize(usage?.path ?? null);
  return (
    <div
      className={styles.sourcePreview}
      style={{
        fontFamily,
        fontSize: settings?.fontSize ?? undefined,
        lineHeight: settings?.lineHeight != null ? `${settings.lineHeight}px` : undefined,
      }}
    >
      <SourcePreview
        path={usage?.path ?? null}
        line={line}
        version={version}
        highlights={highlights}
        load={load}
        colorize={previewColors}
        editorLayout
        tabSize={tabSize}
        className={styles.sourceText}
      />
    </div>
  );
}
