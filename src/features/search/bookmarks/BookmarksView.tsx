import { useMemo, useRef, type KeyboardEvent } from "react";
import clsx from "clsx";
import { create } from "zustand";
import { executeAction } from "@/platform/actions";
import { dirname } from "@/platform/project";
import { shortcutLabel } from "@/platform/keymap";
import { confirm } from "@/workbench/messages";
import { useToolWindowLayout } from "@/workbench/toolwindows/store";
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
import { basename, loadJson, openLocation, relPath, saveJson } from "../common/open";
import { CodePreview } from "../find/parts";
import {
  bookmarkLabel,
  deleteList,
  moveBookmarks,
  setDefaultList,
  updateBookmarkData,
  useBookmarkPopups,
  useBookmarks,
  type Bookmark,
  type BookmarkData,
  type BookmarkList,
  type BookmarkRef,
  type PathBookmark,
} from "./store";
import styles from "./BookmarksView.module.css";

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
  | { kind: "mark"; key: string; bookmark: Bookmark };

const PREVIEW_KEY = "openidea.bookmarks.previewEnabled.v1";

/** The tree's selection and expansion, shared with the toolbar; Editor Preview is remembered. */
const useBookmarksViewState = create<{
  selected: ReadonlySet<string>;
  expanded: ReadonlySet<string>;
  showPreview: boolean;
}>(() => ({ selected: new Set(), expanded: new Set(), showPreview: loadJson(PREVIEW_KEY, false) }));

// A bookmark added after the project loaded is revealed; loading or switching scope leaves the tree as is.
useBookmarks.subscribe((s, prev) => {
  if (s.scope !== prev.scope) return;
  const keys: string[] = [];
  for (const b of s.items) {
    if (!prev.items.includes(b)) keys.push(`l:${b.list}`, `f:${b.list}:${b.path}`);
  }
  for (const p of s.paths) {
    if (prev.paths.includes(p)) continue;
    keys.push(`l:${p.list}`);
    if (!p.dir) keys.push(`f:${p.list}:${p.path}`);
  }
  if (!keys.length) return;
  const { expanded } = useBookmarksViewState.getState();
  if (keys.every((k) => expanded.has(k))) return;
  useBookmarksViewState.setState({ expanded: new Set([...expanded, ...keys]) });
});

/** The bookmark tree, its nodes by key, and the keys of the nodes that expand. */
function useBookmarkNodes() {
  const items = useBookmarks((s) => s.items);
  const paths = useBookmarks((s) => s.paths);
  const lists = useBookmarks((s) => s.lists);
  const defaultList = useBookmarks((s) => s.defaultList);
  const roots = useMemo(
    () => buildBookmarkTree({ items, paths, lists, defaultList }),
    [items, paths, lists, defaultList],
  );
  const byKey = useMemo(() => {
    const m = new Map<string, Node>();
    const walk = (ns: readonly Node[]) =>
      ns.forEach((n) => {
        m.set(n.key, n);
        if (n.kind === "list" || n.kind === "file") walk(n.children);
      });
    walk(roots);
    return m;
  }, [roots]);
  const allKeys = useMemo(
    () => [...byKey.values()].filter((n) => n.kind === "list" || n.kind === "file").map((n) => n.key),
    [byKey],
  );
  return { roots, byKey, allKeys };
}

const markKey = (b: Bookmark) => `b:${b.path}:${b.line}`;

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

const refsOf = (n: Node): BookmarkRef[] => {
  switch (n.kind) {
    case "list":
      return [];
    case "mark":
      return [{ path: n.bookmark.path, line: n.bookmark.line }];
    case "folder":
      return [{ path: n.path }];
    case "file":
      return [
        ...(n.bookmarked ? [{ path: n.path }] : []),
        ...n.children.flatMap((c) => (c.kind === "mark" ? [{ path: c.bookmark.path, line: c.bookmark.line }] : [])),
      ];
  }
};

function removeRefs(data: BookmarkData, refs: readonly BookmarkRef[]): BookmarkData {
  const lines = new Set(refs.filter((r) => r.line !== undefined).map((r) => `${r.path}:${r.line}`));
  const paths = new Set(refs.filter((r) => r.line === undefined).map((r) => r.path));
  return {
    ...data,
    items: data.items.filter((b) => !lines.has(`${b.path}:${b.line}`)),
    paths: data.paths.filter((b) => !paths.has(b.path)),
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

/** The file or folder a node stands for in the Project view; none for lists and commits. */
function projectPath(node: Node): string | null {
  if (node.kind === "mark") return node.bookmark.path.startsWith("git-log:") ? null : node.bookmark.path;
  return node.kind === "file" || node.kind === "folder" ? node.path : null;
}

const newList = (then?: (id: string) => void) => useBookmarkPopups.setState({ naming: { then } });

function moveMenu(targets: Node[], lists: readonly BookmarkList[]): MenuItem[] {
  const refs = targets.flatMap(refsOf);
  const from = new Set(targets.map((n) => (n.kind === "mark" ? n.bookmark.list : n.kind === "list" ? "" : n.list)));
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

export function BookmarksView() {
  const t = useT();
  const tx = useTx();
  const items = useBookmarks((s) => s.items);
  const paths = useBookmarks((s) => s.paths);
  const lists = useBookmarks((s) => s.lists);
  const { roots, byKey } = useBookmarkNodes();
  const expanded = useBookmarksViewState((s) => s.expanded);
  const selected = useBookmarksViewState((s) => s.selected);
  const showPreview = useBookmarksViewState((s) => s.showPreview);
  const selection = useRef<Set<string>>(new Set());
  const previewTarget = useMemo(() => {
    if (selected.size !== 1) return null;
    const node = byKey.get([...selected][0]!);
    if (node?.kind === "mark" && !node.bookmark.path.startsWith("git-log:"))
      return { path: node.bookmark.path, line: node.bookmark.line };
    if (node?.kind === "file") return { path: node.path, line: 0 };
    return null;
  }, [byKey, selected]);
  const showPreviewPanel = showPreview && previewTarget !== null;
  // Docked at a side the preview goes below the tree; at the bottom, beside it.
  const anchor = useToolWindowLayout((s) => s.placements.bookmarks?.anchor ?? "left");
  const orientation = anchor === "bottom" ? "horizontal" : "vertical";

  if (!items.length && !paths.length && lists.length === 1) {
    return (
      <EmptyState>
        {tx`No bookmarks yet. Toggle a line bookmark with ${shortcutLabel("navigate.toggleBookmark") ?? "F3"}`}
      </EmptyState>
    );
  }

  const open = (n: Node) => {
    if (n.kind === "mark") void openLocation(n.bookmark.path, { line: n.bookmark.line, col: 0 });
    else if (n.kind === "file") void openLocation(n.path);
    else if (n.kind === "folder") void executeAction("navigate.selectInProjectView", n.path);
  };

  const rename = (b: Bookmark) => useBookmarkPopups.setState({ editing: { path: b.path, line: b.line } });
  const renameList = (l: BookmarkList) => useBookmarkPopups.setState({ naming: { listId: l.id } });

  const onKeyDown = (e: KeyboardEvent) => {
    const nodes = [...selection.current].map((k) => byKey.get(k)).filter((n): n is Node => !!n);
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
    removeNodes(nodes);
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
              n.kind === "list"
                ? null
                : n.kind === "folder"
                  ? n.path
                  : dirname(n.kind === "mark" ? n.bookmark.path : n.path)
            }
            getLabel={(n) => (n.kind === "mark" ? bookmarkLabel(n.bookmark) : n.kind === "list" ? n.list.name : n.name)}
            getChildren={(n) => (n.kind === "list" || n.kind === "file" ? n.children : undefined)}
            isExpandable={(n) => n.kind === "list" || (n.kind === "file" && n.children.length > 0)}
            expanded={expanded}
            selected={selected}
            onExpandedChange={(next) => useBookmarksViewState.setState({ expanded: new Set(next) })}
            onSelectionChange={(next) => {
              selection.current = next;
              useBookmarksViewState.setState({ selected: new Set(next) });
            }}
            onActivate={open}
            onContextMenu={(node, sel, e) => {
              const targets = sel.size
                ? [...sel].map((k) => byKey.get(k)).filter((n): n is Node => !!n)
                : node
                  ? [node]
                  : [];
              if (!targets.length || !node) return;
              e.preventDefault();
              if (node.kind === "list" && targets.length === 1) return showContextMenu(e, listMenu(node));
              const bookmarks = targets.filter((target) => target.kind !== "list");
              showContextMenu(e, [
                ...(node.kind !== "list" && node.kind !== "folder"
                  ? [{ label: "Jump to Source", run: () => open(node) }]
                  : []),
                ...(node.kind === "mark" && targets.length === 1
                  ? [{ label: "Rename…", shortcut: "F2", run: () => rename(node.bookmark) }]
                  : []),
                ...(bookmarks.length ? [{ label: "Move to Another List", submenu: moveMenu(bookmarks, lists) }] : []),
                { kind: "separator" as const },
                {
                  label: targets.length > 1 ? tx`Delete ${targets.length} Bookmarks` : "Delete Bookmark",
                  danger: true,
                  run: () => removeNodes(targets),
                },
              ]);
            }}
            renderNode={(n) => {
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
                case "folder":
                  return (
                    <span className={styles.node}>
                      <Icon name="folder" size={16} className={styles.icon} />
                      <span className={styles.label} title={n.path}>
                        {n.name}
                      </span>
                      <span className={styles.meta}>{n.dir}</span>
                    </span>
                  );
                case "file":
                  return (
                    <span className={styles.node}>
                      <Icon name={fileIconName(n.name)} size={16} className={styles.icon} />
                      <span className={styles.label} title={n.path}>
                        {n.name}
                      </span>
                      {n.bookmarked && (
                        <Icon name="bookmark" size={12} className={styles.icon} label="Bookmarked file" />
                      )}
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
                    <span className={styles.node}>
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
                            <span className={styles.lineNumber} title={`${bookmark.path}:${line}`}>
                              {line}:
                            </span>
                          )}
                          <span className={styles.label} title={label}>
                            {label}
                          </span>
                          {isCommit && <span className={styles.meta}>{fileAndLine}</span>}
                        </>
                      )}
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
  const selected = useBookmarksViewState((s) => s.selected);
  const showPreview = useBookmarksViewState((s) => s.showPreview);
  const { byKey, allKeys } = useBookmarkNodes();
  const targets = [...selected].map((key) => byKey.get(key)).filter((n): n is Node => !!n);
  const only = targets.length === 1 ? targets[0] : null;
  const canRename = only?.kind === "mark" || only?.kind === "list";
  const path = only ? projectPath(only) : null;
  const rename = () => {
    if (only?.kind === "mark")
      useBookmarkPopups.setState({ editing: { path: only.bookmark.path, line: only.bookmark.line } });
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
        onClick={() => useBookmarksViewState.setState({ expanded: new Set(allKeys) })}
      />
      <IconButton
        icon="collapse-all"
        title="Collapse All"
        size="small"
        onClick={() => useBookmarksViewState.setState({ expanded: new Set() })}
      />
      <IconButton
        icon="editor-preview"
        title="Editor Preview"
        size="small"
        pressed={showPreview}
        onClick={() => {
          const enabled = !showPreview;
          useBookmarksViewState.setState({ showPreview: enabled });
          saveJson(PREVIEW_KEY, enabled);
        }}
      />
      {count > 0 && (
        <IconButton icon="trash" title="Remove All Bookmarks" size="small" onClick={() => void removeAllBookmarks()} />
      )}
    </>
  );
}
