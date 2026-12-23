import { useEffect, useMemo, type KeyboardEvent } from "react";
import clsx from "clsx";
import { executeAction } from "@/platform/actions";
import { dirname } from "@/platform/project";
import { shortcutLabel } from "@/platform/keymap";
import { confirm } from "@/workbench/messages";
import { usePaneShown } from "@/workbench/contributions";
import type { BreakpointEntry } from "@/features/debugger/breakpoints/model";
import { removeBreakpoint, updateBreakpoint, useBreakpoints } from "@/features/debugger/breakpoints/store";
import { useToolWindowPanelAnchor } from "@/workbench/toolwindows/store";
import { tx, useT, useTx } from "@/platform/i18n";
import {
  EmptyState,
  Icon,
  IconButton,
  SplitGroup,
  SplitHandle,
  SplitPanel,
  Tree,
  fileIconName,
  showContextMenu,
  type MenuItem,
} from "@/ui";
import { basename, openLocation, relPath, saveJson } from "../common/open";
import { CodePreview } from "../find/parts";
import {
  BOOKMARK_PREVIEW_KEY,
  bookmarkLabel,
  checkBookmarkFiles,
  deleteList,
  isBookmarkMissing,
  isSameMark,
  moveBookmarks,
  openBookmark,
  setDefaultList,
  targetKey,
  updateBookmarkData,
  useBookmarkPopups,
  useBookmarkTreeState,
  useBookmarks,
  type Bookmark,
  type BookmarkData,
  type BookmarkList,
  type BookmarkTarget,
  type PathBookmark,
} from "./store";
import styles from "./BookmarksView.module.css";

type BreakpointNode = { kind: "breakpoint"; key: string; path: string; breakpoint: BreakpointEntry };

type Node =
  | { kind: "list"; key: string; list: BookmarkList; isDefault: boolean; count: number; children: Node[] }
  | {
      kind: "file";
      key: string;
      list: string;
      path: string;
      name: string;
      dir: string;
      /** The file itself is bookmarked (not only lines in it). */
      bookmarked: boolean;
      children: Node[];
    }
  | { kind: "folder"; key: string; list: string; path: string; name: string; dir: string }
  | { kind: "mark"; key: string; bookmark: Bookmark }
  | { kind: "breakpoints"; key: string; count: number; children: Node[] }
  | { kind: "bpFile"; key: string; path: string; name: string; dir: string; children: Node[] }
  | BreakpointNode;

const markKey = (b: Bookmark) => `b:${b.path}:${b.line}:${b.created}`;

/** The condition or log text shown beside a breakpoint's line. */
export function breakpointText(bp: BreakpointEntry): string {
  return bp.condition?.trim() || bp.logExpression?.trim() || bp.logMessage?.trim() || bp.hitCondition?.trim() || "";
}

/** The bookmark tree, its nodes by key, and the keys of the nodes that expand. */
function useBookmarkNodes() {
  const items = useBookmarks((s) => s.items);
  const paths = useBookmarks((s) => s.paths);
  const lists = useBookmarks((s) => s.lists);
  const defaultList = useBookmarks((s) => s.defaultList);
  const byFile = useBreakpoints((s) => s.byFile);
  const roots = useMemo(() => {
    const bookmarks = buildBookmarkTree({ items, paths, lists, defaultList });
    const breakpoints = buildBreakpointsTree(byFile);
    return breakpoints ? [...bookmarks, breakpoints] : bookmarks;
  }, [items, paths, lists, defaultList, byFile]);
  const byKey = useMemo(() => {
    const m = new Map<string, Node>();
    const walk = (ns: readonly Node[]) =>
      ns.forEach((n) => {
        m.set(n.key, n);
        if (n.kind === "list" || n.kind === "file" || n.kind === "breakpoints" || n.kind === "bpFile") walk(n.children);
      });
    walk(roots);
    return m;
  }, [roots]);
  const allKeys = useMemo(
    () =>
      [...byKey.values()]
        .filter((n) => n.kind === "list" || n.kind === "file" || n.kind === "breakpoints" || n.kind === "bpFile")
        .map((n) => n.key),
    [byKey],
  );
  return { roots, byKey, allKeys };
}

function location(path: string): { name: string; dir: string } {
  const rel = relPath(path);
  const name = basename(rel);
  return { name, dir: rel.slice(0, Math.max(0, rel.length - name.length - 1)) };
}

/** One list's nodes: folders, then files (bookmarked files and files with line bookmarks), by path. */
export function groupBookmarks(
  items: readonly Bookmark[],
  paths: readonly PathBookmark[] = [],
  listId?: string,
): Node[] {
  const list = listId ?? "";
  const files = new Map<string, Node & { kind: "file" }>();
  const folders: Array<Node & { kind: "folder" }> = [];
  const file = (path: string) => {
    let f = files.get(path);
    if (!f) {
      f = { kind: "file", key: `f:${list}:${path}`, list, path, ...location(path), bookmarked: false, children: [] };
      files.set(path, f);
    }
    return f;
  };
  for (const p of paths) {
    if (p.dir) folders.push({ kind: "folder", key: `d:${list}:${p.path}`, list, path: p.path, ...location(p.path) });
    else file(p.path).bookmarked = true;
  }
  for (const b of items) file(b.path).children.push({ kind: "mark", key: markKey(b), bookmark: b });
  const byPath = (a: { path: string }, b: { path: string }) => a.path.localeCompare(b.path);
  return [...folders.sort(byPath), ...[...files.values()].sort(byPath)];
}

export function buildBookmarkTree(data: BookmarkData): Node[] {
  return data.lists.map((list) => {
    const items = data.items.filter((b) => b.list === list.id);
    const paths = data.paths.filter((b) => b.list === list.id);
    return {
      kind: "list",
      key: `l:${list.id}`,
      list,
      isDefault: list.id === data.defaultList,
      count: items.length + paths.length,
      children: groupBookmarks(items, paths, list.id),
    };
  });
}

/** Line breakpoints grouped by file, sorted by path and line, like the bookmark files. */
export function groupBreakpoints(byFile: Readonly<Record<string, readonly BreakpointEntry[]>>): Node[] {
  const files: Node[] = [];
  for (const path of Object.keys(byFile).sort((a, b) => a.localeCompare(b))) {
    const list = byFile[path] ?? [];
    if (!list.length) continue;
    const children: Node[] = [...list]
      .sort((a, b) => a.line - b.line)
      .map((breakpoint) => ({
        kind: "breakpoint" as const,
        key: `bp:${path}:${breakpoint.id}`,
        path,
        breakpoint,
      }));
    files.push({ kind: "bpFile", key: `bf:${path}`, path, ...location(path), children });
  }
  return files;
}

/** The top-level Breakpoints node, or null when the project has none. */
export function buildBreakpointsTree(byFile: Readonly<Record<string, readonly BreakpointEntry[]>>): Node | null {
  const children = groupBreakpoints(byFile);
  if (!children.length) return null;
  const count = children.reduce((n, f) => n + (f.kind === "bpFile" ? f.children.length : 0), 0);
  return { kind: "breakpoints", key: "breakpoints", count, children };
}

const refsOf = (n: Node): BookmarkTarget[] => {
  switch (n.kind) {
    case "list":
    case "breakpoints":
    case "bpFile":
    case "breakpoint":
      return [];
    case "mark":
      return [n.bookmark];
    case "folder":
      return [{ path: n.path, dir: true }];
    case "file":
      return [
        ...(n.bookmarked ? [{ path: n.path }] : []),
        ...n.children.flatMap((c) => (c.kind === "mark" ? [c.bookmark] : [])),
      ];
  }
};

function removeRefs(data: BookmarkData, refs: readonly BookmarkTarget[]): BookmarkData {
  const paths = new Set(refs.filter((r) => r.line === undefined).map(targetKey));
  return {
    ...data,
    items: data.items.filter((b) => !refs.some((r) => isSameMark(r, b))),
    paths: data.paths.filter((b) => !paths.has(targetKey(b))),
  };
}

async function removeList(list: BookmarkList, count: number) {
  if (
    count &&
    !(await confirm({
      title: "Delete Bookmark List",
      message:
        count === 1
          ? tx`Delete the list '${list.name}' with its ${count} bookmark?`
          : tx`Delete the list '${list.name}' with its ${count} bookmarks?`,
      ok: "Delete",
    }))
  )
    return;
  const scope = useBookmarks.getState().scope;
  updateBookmarkData((d) => deleteList(d, list.id, scope ? basename(scope) : "Bookmarks"));
}

function removeNodes(nodes: Node[]) {
  const list = nodes.find((n) => n.kind === "list");
  if (list?.kind === "list") return void removeList(list.list, list.count);
  updateBookmarkData((d) => removeRefs(d, nodes.flatMap(refsOf)));
}

async function removeAllBookmarks() {
  const confirmed = await confirm({
    title: "Remove All Bookmarks",
    message: tx("All bookmarks will be removed. This cannot be undone."),
    ok: "Remove",
    icon: "warning",
  });
  if (!confirmed) return;
  updateBookmarkData((d) => ({ ...d, items: [], paths: [] }));
}

/** The file or folder a node stands for in the Project view; none for lists, groups and commits. */
function projectPath(node: Node): string | null {
  if (node.kind === "mark") return node.bookmark.path.startsWith("git-log:") ? null : node.bookmark.path;
  return node.kind === "file" || node.kind === "folder" || node.kind === "bpFile" || node.kind === "breakpoint"
    ? node.path
    : null;
}

/** What a node opens; none for lists and the breakpoints group. */
const targetOf = (node: Node) =>
  node.kind === "mark"
    ? node.bookmark
    : node.kind === "file" || node.kind === "folder"
      ? { path: node.path, dir: node.kind === "folder" }
      : null;

const isNodeMissing = (missing: ReadonlySet<string>, node: Node) => {
  const target = targetOf(node);
  return !!target && isBookmarkMissing(missing, target);
};

/** Its file is missing, or a reload took its line away. */
const isNodeGone = (missing: ReadonlySet<string>, node: Node) =>
  isNodeMissing(missing, node) || (node.kind === "mark" && !!node.bookmark.lost);

const newList = (then?: (id: string) => void) => useBookmarkPopups.setState({ naming: { then } });

/** A bookmark node that belongs to a list: a bookmark or a file or folder holding some. */
type ListedNode = Extract<Node, { kind: "mark" | "file" | "folder" }>;

function moveMenu(targets: ListedNode[], lists: readonly BookmarkList[]): MenuItem[] {
  const refs = targets.flatMap(refsOf);
  const from = new Set(targets.map((n) => (n.kind === "mark" ? n.bookmark.list : n.list)));
  const move = (to: string) => updateBookmarkData((d) => moveBookmarks(d, refs, to));
  return [
    ...lists.map((l) => ({
      label: l.name,
      verbatim: true,
      disabled: from.size === 1 && from.has(l.id),
      run: () => move(l.id),
    })),
    { kind: "separator" as const },
    { label: "New List…", run: () => newList(move) },
  ];
}

const toggleBreakpoints = (nodes: readonly BreakpointNode[]) => {
  for (const n of nodes) updateBreakpoint(n.path, n.breakpoint.id, { enabled: !n.breakpoint.enabled });
};

const deleteBreakpoints = (nodes: readonly BreakpointNode[]) => {
  for (const n of nodes) removeBreakpoint(n.path, n.breakpoint.id);
};

export function BookmarksView() {
  const t = useT();
  const tx = useTx();
  const items = useBookmarks((s) => s.items);
  const paths = useBookmarks((s) => s.paths);
  const lists = useBookmarks((s) => s.lists);
  const missing = useBookmarks((s) => s.missing);
  const muted = useBreakpoints((s) => s.muted);
  const hasBreakpoints = useBreakpoints((s) => Object.values(s.byFile).some((list) => list.length > 0));
  // Files outside the project's folders change without an event.
  const shown = usePaneShown();
  useEffect(() => {
    if (shown) void checkBookmarkFiles();
  }, [shown]);
  const { roots, byKey } = useBookmarkNodes();
  const expanded = useBookmarkTreeState((s) => s.expanded);
  const selected = useBookmarkTreeState((s) => s.selected);
  const showPreview = useBookmarkTreeState((s) => s.showPreview);
  const previewTarget = useMemo(() => {
    if (selected.size !== 1) return null;
    const node = byKey.get([...selected][0]!);
    if (node && isNodeGone(missing, node)) return null;
    if (node?.kind === "mark" && !node.bookmark.path.startsWith("git-log:"))
      return { path: node.bookmark.path, line: node.bookmark.line };
    if (node?.kind === "file" || node?.kind === "bpFile") return { path: node.path, line: 0 };
    if (node?.kind === "breakpoint") return { path: node.path, line: node.breakpoint.line };
    return null;
  }, [byKey, selected, missing]);
  const showPreviewPanel = showPreview && previewTarget !== null;
  // Docked at a side the preview goes below the tree; at the bottom, beside it.
  const anchor = useToolWindowPanelAnchor("bookmarks", "left");
  const orientation = anchor === "bottom" ? "horizontal" : "vertical";

  if (!items.length && !paths.length && lists.length === 1 && !hasBreakpoints) {
    return (
      <EmptyState>
        {tx`No bookmarks yet. Toggle a line bookmark with ${shortcutLabel("navigate.toggleBookmark") ?? "F3"}`}
      </EmptyState>
    );
  }

  const open = (n: Node, focus = true) => {
    if (n.kind === "breakpoints") return;
    if (n.kind === "breakpoint" || n.kind === "bpFile") {
      const options = focus ? undefined : { focus: false, preview: true };
      void openLocation(n.path, n.kind === "breakpoint" ? { line: n.breakpoint.line, col: 0 } : null, options);
      return;
    }
    const target = targetOf(n);
    if (!target || (!focus && isNodeGone(missing, n))) return;
    const options = focus ? undefined : { focus: false, preview: true };
    openBookmark(target, () => {
      if (n.kind === "mark") return openLocation(n.bookmark.path, { line: n.bookmark.line, col: 0 }, options);
      if (n.kind === "file") return openLocation(n.path, null, options);
      return executeAction("navigate.selectInProjectView", target.path);
    });
  };

  const rename = (b: Bookmark) => useBookmarkPopups.setState({ editing: b });
  const renameList = (l: BookmarkList) => useBookmarkPopups.setState({ naming: { listId: l.id } });

  const onKeyDown = (e: KeyboardEvent) => {
    const nodes = [...useBookmarkTreeState.getState().selected].map((k) => byKey.get(k)).filter((n): n is Node => !!n);
    if (e.key === "F2" && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
      const only = nodes.length === 1 ? nodes[0]! : null;
      if (only?.kind === "mark") rename(only.bookmark);
      else if (only?.kind === "list") renameList(only.list);
      else return;
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    if (e.key !== "Delete" && e.key !== "Backspace") return;
    if (!nodes.length) return;
    e.preventDefault();
    e.stopPropagation();
    const bookmarks = nodes.filter(
      (n) => n.kind === "list" || n.kind === "mark" || n.kind === "file" || n.kind === "folder",
    );
    if (bookmarks.length) removeNodes(bookmarks);
    deleteBreakpoints(nodes.filter((n): n is BreakpointNode => n.kind === "breakpoint"));
  };

  const listMenu = (n: Node & { kind: "list" }): MenuItem[] => [
    { label: "New List…", icon: "plus", run: () => newList() },
    { label: "Rename List…", shortcut: "F2", run: () => renameList(n.list) },
    {
      label: "Make Default",
      disabled: n.isDefault,
      run: () => updateBookmarkData((d) => setDefaultList(d, n.list.id)),
    },
    { kind: "separator" },
    { label: "Delete List", danger: true, run: () => void removeList(n.list, n.count) },
  ];

  return (
    <div className={styles.root} onKeyDownCapture={onKeyDown}>
      <SplitGroup
        orientation={orientation}
        className={styles.split}
        id="bookmarks-split"
        storageKey={showPreviewPanel ? `openidea.bookmarks.preview-split.${orientation}` : undefined}
      >
        <SplitPanel id="bookmarks-tree" minSize={showPreviewPanel ? "20%" : undefined} className={styles.treePanel}>
          <Tree<Node>
            className={styles.tree}
            aria-label="Bookmarks"
            roots={roots}
            getKey={(n) => n.key}
            getDirectory={(n) =>
              n.kind === "list" || n.kind === "breakpoints"
                ? null
                : n.kind === "folder"
                  ? n.path
                  : dirname(n.kind === "mark" ? n.bookmark.path : n.path)
            }
            getLabel={(n) =>
              n.kind === "mark"
                ? bookmarkLabel(n.bookmark)
                : n.kind === "list"
                  ? n.list.name
                  : n.kind === "breakpoints"
                    ? tx("Breakpoints")
                    : n.kind === "breakpoint"
                      ? breakpointText(n.breakpoint)
                      : n.name
            }
            getChildren={(n) =>
              n.kind === "list" || n.kind === "file" || n.kind === "breakpoints" || n.kind === "bpFile"
                ? n.children
                : undefined
            }
            isExpandable={(n) =>
              n.kind === "list" ||
              n.kind === "breakpoints" ||
              ((n.kind === "file" || n.kind === "bpFile") && n.children.length > 0)
            }
            expanded={expanded}
            selected={selected}
            onExpandedChange={(next) => useBookmarkTreeState.setState({ expanded: new Set(next) })}
            onSelectionChange={(next, _lead, reason) => {
              const previous = useBookmarkTreeState.getState().selected;
              useBookmarkTreeState.setState({ selected: new Set(next) });
              // Autoscroll to Source (off by default, as in IDEA): show the bookmark without leaving the tree.
              // Folders and commit bookmarks are left out: they open in the Project and Git tool windows.
              const key = next.size === 1 && !reason ? [...next][0]! : null;
              const node = key !== null && !(previous.size === 1 && previous.has(key)) ? byKey.get(key) : undefined;
              const path =
                node?.kind === "mark"
                  ? node.bookmark.path
                  : node?.kind === "file" || node?.kind === "bpFile" || node?.kind === "breakpoint"
                    ? node.path
                    : null;
              if (node && path && !path.startsWith("git-log:") && useBookmarkTreeState.getState().autoscroll)
                open(node, false);
            }}
            onActivate={(n) => open(n)}
            onContextMenu={(node, sel, e) => {
              const targets = sel.size
                ? [...sel].map((k) => byKey.get(k)).filter((n): n is Node => !!n)
                : node
                  ? [node]
                  : [];
              if (!targets.length || !node) return;
              e.preventDefault();
              if (node.kind === "list" && targets.length === 1) return showContextMenu(e, listMenu(node));
              if (node.kind === "breakpoints") return;
              if (node.kind === "breakpoint" || node.kind === "bpFile") {
                const breakpoints = targets.filter((n): n is BreakpointNode => n.kind === "breakpoint");
                showContextMenu(e, [
                  { label: "Jump to Source", run: () => open(node) },
                  ...(breakpoints.length
                    ? [
                        { kind: "separator" as const },
                        { label: "Toggle Breakpoint Enabled", run: () => toggleBreakpoints(breakpoints) },
                        {
                          label:
                            breakpoints.length > 1 ? tx`Delete ${breakpoints.length} Breakpoints` : "Delete Breakpoint",
                          danger: true,
                          run: () => deleteBreakpoints(breakpoints),
                        },
                      ]
                    : []),
                ]);
                return;
              }
              const bookmarkNodes = targets.filter(
                (target): target is ListedNode =>
                  target.kind === "mark" || target.kind === "file" || target.kind === "folder",
              );
              const bookmarkTargets = targets.filter(
                (target) =>
                  target.kind === "list" ||
                  target.kind === "mark" ||
                  target.kind === "file" ||
                  target.kind === "folder",
              );
              showContextMenu(e, [
                ...(node.kind !== "list" && node.kind !== "folder"
                  ? [{ label: "Jump to Source", disabled: isNodeMissing(missing, node), run: () => open(node) }]
                  : []),
                ...(node.kind === "mark" && targets.length === 1
                  ? [{ label: "Rename…", shortcut: "F2", run: () => rename(node.bookmark) }]
                  : []),
                ...(bookmarkNodes.length
                  ? [{ label: "Move to Another List", submenu: moveMenu(bookmarkNodes, lists) }]
                  : []),
                { kind: "separator" as const },
                {
                  label:
                    bookmarkTargets.length > 1 ? tx`Delete ${bookmarkTargets.length} Bookmarks` : "Delete Bookmark",
                  danger: true,
                  run: () => removeNodes(bookmarkTargets),
                },
              ]);
            }}
            renderNode={(n) => {
              const gone = isNodeGone(missing, n);
              const node = clsx(styles.node, gone && styles.missing);
              const titled = (title: string) => (gone ? `${title} · ${tx("unavailable")}` : title);
              const unavailable = gone && <span className={styles.srOnly}>{tx("unavailable")}</span>;
              switch (n.kind) {
                case "list":
                  return (
                    <span className={styles.node}>
                      <Icon name="toolwindow-bookmarks" size={16} className={styles.icon} />
                      <span className={clsx(styles.label, n.isDefault && styles.defaultList)} title={n.list.name}>
                        {n.list.name}
                      </span>
                      <span className={styles.meta}>
                        {t("search.bookmarks.count", { count: n.count })}
                        {n.isDefault ? tx(" · default") : ""}
                      </span>
                    </span>
                  );
                case "breakpoints":
                  return (
                    <span className={styles.node}>
                      <Icon name="breakpoint" size={16} className={styles.icon} />
                      <span className={styles.label} title={tx("Breakpoints")}>
                        {tx("Breakpoints")}
                      </span>
                      <span className={styles.meta}>
                        {n.count === 1 ? tx("1 breakpoint") : tx`${n.count} breakpoints`}
                      </span>
                    </span>
                  );
                case "bpFile":
                  return (
                    <span className={styles.node}>
                      <Icon name={fileIconName(n.name)} size={16} className={styles.icon} />
                      <span className={styles.label} title={n.path}>
                        {n.name}
                      </span>
                      <span className={styles.meta}>{n.dir}</span>
                    </span>
                  );
                case "breakpoint": {
                  const { breakpoint: bp } = n;
                  const line = bp.line + 1;
                  const text = breakpointText(bp);
                  const look = !bp.enabled ? "disabled" : muted ? "muted" : "enabled";
                  const state = look === "disabled" ? tx("Disabled") : look === "muted" ? tx("Muted") : tx("Enabled");
                  return (
                    <span className={clsx(styles.node, look !== "enabled" && styles.inactive)}>
                      <Icon
                        name={
                          look === "disabled"
                            ? "breakpoint-disabled"
                            : look === "muted"
                              ? "breakpoint-muted"
                              : "breakpoint"
                        }
                        size={16}
                        className={styles.icon}
                        label={state}
                      />
                      <span className={styles.lineNumber} title={`${n.path}:${line}`}>
                        {line}:
                      </span>
                      {text && (
                        <span className={styles.label} title={text}>
                          {text}
                        </span>
                      )}
                    </span>
                  );
                }
                case "folder":
                  return (
                    <span className={node}>
                      <Icon name="folder" size={16} className={styles.icon} />
                      <span className={styles.label} title={titled(n.path)}>
                        {n.name}
                      </span>
                      {unavailable}
                      <span className={styles.meta}>{n.dir}</span>
                    </span>
                  );
                case "file":
                  return (
                    <span className={node}>
                      <Icon name={fileIconName(n.name)} size={16} className={styles.icon} />
                      <span className={styles.label} title={titled(n.path)}>
                        {n.name}
                      </span>
                      {n.bookmarked && (
                        <Icon name="bookmark" size={12} className={styles.icon} label="Bookmarked file" />
                      )}
                      {unavailable}
                      <span className={styles.meta}>{n.dir}</span>
                    </span>
                  );
                case "mark": {
                  const { bookmark } = n;
                  const line = bookmark.line + 1;
                  const label = bookmarkLabel(bookmark) || tx("(empty line)");
                  const isCommit = bookmark.path.startsWith("git-log:");
                  const fileAndLine = `${basename(bookmark.path)}:${line}`;
                  return (
                    <span className={node}>
                      {bookmark.mnemonic ? (
                        <span className={styles.mnemonic} aria-label={`Mnemonic ${bookmark.mnemonic}`}>
                          {bookmark.mnemonic}
                        </span>
                      ) : (
                        <Icon name="bookmark" size={16} className={styles.icon} />
                      )}
                      {isCommit && !bookmark.description ? (
                        <>
                          <span className={styles.label}>{fileAndLine}</span>
                          <span className={styles.code}>{label}</span>
                        </>
                      ) : (
                        <>
                          {!isCommit && (
                            <span className={styles.lineNumber} title={titled(`${bookmark.path}:${line}`)}>
                              {line}:
                            </span>
                          )}
                          <span className={styles.label} title={titled(label)}>
                            {label}
                          </span>
                          {isCommit && <span className={styles.meta}>{fileAndLine}</span>}
                        </>
                      )}
                      {unavailable}
                    </span>
                  );
                }
              }
            }}
          />
        </SplitPanel>
        {showPreviewPanel && (
          <>
            <SplitHandle aria-label={tx("Resize Bookmarks preview")} />
            <SplitPanel id="bookmarks-preview" minSize="20%" defaultSize="50%" className={styles.previewPanel}>
              <CodePreview
                path={previewTarget?.path ?? null}
                line={previewTarget?.line ?? 0}
                highlights={[]}
                showBookmarkGutter
              />
            </SplitPanel>
          </>
        )}
      </SplitGroup>
    </div>
  );
}

export function BookmarksActions() {
  const count = useBookmarks((s) => s.items.length + s.paths.length);
  const selected = useBookmarkTreeState((s) => s.selected);
  const showPreview = useBookmarkTreeState((s) => s.showPreview);
  const { byKey, allKeys } = useBookmarkNodes();
  const targets = [...selected].map((key) => byKey.get(key)).filter((n): n is Node => !!n);
  const only = targets.length === 1 ? targets[0] : null;
  const missing = useBookmarks((s) => s.missing);
  const canRename = only?.kind === "mark" || only?.kind === "list";
  const path = only && !isNodeMissing(missing, only) ? projectPath(only) : null;
  const rename = () => {
    if (only?.kind === "mark") useBookmarkPopups.setState({ editing: only.bookmark });
    else if (only?.kind === "list") useBookmarkPopups.setState({ naming: { listId: only.list.id } });
  };
  return (
    <>
      <IconButton icon="plus" title="New Bookmark List…" size="small" onClick={() => newList()} />
      <IconButton icon="edit" title="Rename" shortcut="F2" size="small" disabled={!canRename} onClick={rename} />
      <IconButton
        icon="locate"
        title="Select in Project View"
        size="small"
        disabled={!path}
        onClick={() => path && void executeAction("navigate.selectInProjectView", path)}
      />
      <IconButton
        icon="expand-all"
        title="Expand All"
        size="small"
        onClick={() => useBookmarkTreeState.setState({ expanded: new Set(allKeys) })}
      />
      <IconButton
        icon="collapse-all"
        title="Collapse All"
        size="small"
        onClick={() => useBookmarkTreeState.setState({ expanded: new Set() })}
      />
      <IconButton
        icon="editor-preview"
        title="Editor Preview"
        size="small"
        pressed={showPreview}
        onClick={() => {
          const enabled = !showPreview;
          useBookmarkTreeState.setState({ showPreview: enabled });
          saveJson(BOOKMARK_PREVIEW_KEY, enabled);
        }}
      />
      {count > 0 && (
        <IconButton icon="trash" title="Remove All Bookmarks" size="small" onClick={() => void removeAllBookmarks()} />
      )}
    </>
  );
}
