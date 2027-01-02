import { useEffect, useMemo, type KeyboardEvent } from "react";
import clsx from "clsx";
import { create } from "zustand";
import { executeAction } from "@/platform/actions";
import { dirname } from "@/platform/project";
import { shortcutLabel } from "@/platform/keymap";
import { confirm, confirmChecked } from "@/workbench/messages";
import {
  bookmarkGroups,
  useBookmarkGroups,
  usePaneShown,
  type BookmarkGroupContribution,
  type BookmarkGroupNode,
  type BookmarkGroupState,
} from "@/workbench/contributions";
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
  markKey,
  moveBookmarks,
  openBookmark,
  setAskBeforeDelete,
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
      /** When it was bookmarked. */
      created?: number;
      children: Node[];
    }
  | { kind: "folder"; key: string; list: string; path: string; name: string; dir: string; created: number }
  /** `place`: where its file is, when it is not under a file node. */
  | { kind: "mark"; key: string; bookmark: Bookmark; place?: { name: string; dir: string } }
  | { kind: "group"; key: string; group: BookmarkGroupContribution; detail?: string; children: Node[] }
  | {
      kind: "groupNode";
      key: string;
      group: BookmarkGroupContribution;
      node: BookmarkGroupNode;
      children: Node[];
    };

/** Each group's reported state, keyed by group id. */
export const useBookmarkGroupTrees = create<{ trees: Record<string, BookmarkGroupState> }>(() => ({ trees: {} }));

function setBookmarkGroupTree(id: string, state: BookmarkGroupState) {
  useBookmarkGroupTrees.setState((s) => {
    const prev = s.trees[id];
    if (prev === state || (prev && prev.nodes === state.nodes && prev.detail === state.detail)) return s;
    return { trees: { ...s.trees, [id]: state } };
  });
}

function clearBookmarkGroupTree(id: string) {
  useBookmarkGroupTrees.setState((s) => {
    if (!(id in s.trees)) return s;
    const trees = { ...s.trees };
    delete trees[id];
    return { trees };
  });
}

/** Reports one group's hook value into the tree store (hooks can't run in a loop over groups). */
function BookmarkGroupReporter({ group }: { group: BookmarkGroupContribution }) {
  const state = group.useNodes();
  useEffect(() => setBookmarkGroupTree(group.id, state), [group.id, state]);
  useEffect(() => () => clearBookmarkGroupTree(group.id), [group.id]);
  return null;
}

function convertGroupNodes(group: BookmarkGroupContribution, nodes: readonly BookmarkGroupNode[]): Node[] {
  return nodes.map((node): Node => ({
    kind: "groupNode",
    key: node.key,
    group,
    node,
    children: node.children?.length ? convertGroupNodes(group, node.children) : [],
  }));
}

/** The bookmark tree, its nodes by key, and the keys of the nodes that expand. */
function useBookmarkNodes() {
  const items = useBookmarks((s) => s.items);
  const paths = useBookmarks((s) => s.paths);
  const lists = useBookmarks((s) => s.lists);
  const defaultList = useBookmarks((s) => s.defaultList);
  const groupLines = useBookmarkTreeState((s) => s.groupLines);
  const groupMap = useBookmarkGroups((s) => s.groups);
  const groupTrees = useBookmarkGroupTrees((s) => s.trees);
  const groups = useMemo(() => bookmarkGroups(groupMap), [groupMap]);
  const roots = useMemo(() => {
    const bookmarks = buildBookmarkTree({ items, paths, lists, defaultList }, groupLines);
    const groupRoots: Node[] = groups.flatMap((group): Node[] => {
      const state = groupTrees[group.id];
      if (!state?.nodes.length) return [];
      return [
        {
          kind: "group",
          key: `g:${group.id}`,
          group,
          detail: state.detail,
          children: convertGroupNodes(group, state.nodes),
        },
      ];
    });
    return groupRoots.length ? [...bookmarks, ...groupRoots] : bookmarks;
  }, [items, paths, lists, defaultList, groupLines, groups, groupTrees]);
  const byKey = useMemo(() => {
    const m = new Map<string, Node>();
    const walk = (ns: readonly Node[]) =>
      ns.forEach((n) => {
        m.set(n.key, n);
        if (n.kind === "list" || n.kind === "file" || n.kind === "group" || n.kind === "groupNode") walk(n.children);
      });
    walk(roots);
    return m;
  }, [roots]);
  const allKeys = useMemo(
    () =>
      [...byKey.values()]
        .filter(
          (n) =>
            n.kind === "list" ||
            n.kind === "file" ||
            n.kind === "group" ||
            (n.kind === "groupNode" && n.children.length > 0),
        )
        .map((n) => n.key),
    [byKey],
  );
  return { roots, byKey, allKeys, groups };
}

function location(path: string): { name: string; dir: string } {
  const rel = relPath(path);
  const name = basename(rel);
  return { name, dir: rel.slice(0, Math.max(0, rel.length - name.length - 1)) };
}

/**
 * One list's nodes: folders, then files (bookmarked files and files with line bookmarks), by path. Without
 * `groupLines` the line bookmarks take the place of their file, after it when it is bookmarked itself.
 */
export function groupBookmarks(
  items: readonly Bookmark[],
  paths: readonly PathBookmark[] = [],
  listId?: string,
  groupLines = true,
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
    const { path, created } = p;
    if (p.dir) folders.push({ kind: "folder", key: `d:${list}:${path}`, list, path, created, ...location(path) });
    else Object.assign(file(path), { bookmarked: true, created });
  }
  for (const b of items) file(b.path).children.push({ kind: "mark", key: markKey(b), bookmark: b });
  const byPath = (a: { path: string }, b: { path: string }) => a.path.localeCompare(b.path);
  const sorted = [...files.values()].sort(byPath);
  return [...folders.sort(byPath), ...(groupLines ? sorted : sorted.flatMap(ungrouped))];
}

function ungrouped(file: Node & { kind: "file" }): Node[] {
  // A commit's row names the commit itself.
  const place = file.path.startsWith("git-log:") ? undefined : { name: file.name, dir: file.dir };
  const marks = file.children.map((n) => (n.kind === "mark" ? { ...n, place } : n));
  return file.bookmarked ? [{ ...file, children: [] }, ...marks] : marks;
}

export function buildBookmarkTree(data: BookmarkData, groupLines = true): Node[] {
  return data.lists.map((list) => {
    const items = data.items.filter((b) => b.list === list.id);
    const paths = data.paths.filter((b) => b.list === list.id);
    return {
      kind: "list",
      key: `l:${list.id}`,
      list,
      isDefault: list.id === data.defaultList,
      count: items.length + paths.length,
      children: groupBookmarks(items, paths, list.id, groupLines),
    };
  });
}

const refsOf = (n: Node): BookmarkTarget[] => {
  switch (n.kind) {
    case "list":
    case "group":
    case "groupNode":
      return [];
    case "mark":
      return [n.bookmark];
    case "folder":
      return [{ path: n.path, dir: true, created: n.created }];
    case "file":
      return [
        ...(n.bookmarked ? [{ path: n.path, created: n.created }] : []),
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

type ListNode = Extract<Node, { kind: "list" }>;

type DeletableNode = Extract<Node, { kind: "list" | "mark" | "file" | "folder" }>;

const isDeletable = (n: Node): n is DeletableNode =>
  n.kind === "list" || n.kind === "mark" || n.kind === "file" || n.kind === "folder";

/** `refs` in `now`: bookmarks follow the edits and renames of their files that came since `before`. */
function followedRefs(before: BookmarkData, now: BookmarkData, refs: readonly BookmarkTarget[]): BookmarkTarget[] {
  const all = (d: BookmarkData): BookmarkTarget[] => [...d.items, ...d.paths];
  const keyOf = (b: BookmarkTarget) => `${targetKey(b)}\0${b.line ?? ""}\0${!!b.lost}\0${b.created}`;
  const old = new Set(all(before).map(keyOf));
  const current = new Set(all(now).map(keyOf));
  const moved = all(now).filter((b) => !old.has(keyOf(b)));
  const isSame = (a: BookmarkTarget, b: BookmarkTarget) =>
    a.created === b.created && !a.dir === !b.dir && (a.line === undefined) === (b.line === undefined);
  const gone = refs.filter((r) => !current.has(keyOf(r)));
  return [
    ...refs.filter((r) => current.has(keyOf(r))),
    // Bookmarks added together share their time: unless all of them were to go, which is which is unknown.
    ...moved.filter((b) => {
      const candidates = gone.filter((r) => isSame(r, b)).length;
      return candidates > 0 && candidates >= moved.filter((other) => isSame(other, b)).length;
    }),
  ];
}

/** The question before `nodes` are deleted. */
function deleteQuestion(
  nodes: readonly DeletableNode[],
  lists: readonly ListNode[],
  count: number,
  others: number,
): { title: string; message: string } {
  if (others) return { title: "Delete Bookmarks", message: tx("Delete all selected items?") };
  if (lists.length) {
    const [{ list, count: size }] = lists as [ListNode];
    if (nodes.length === 1)
      return {
        title: "Delete Bookmark List",
        message:
          size === 1
            ? tx`Delete the list '${list.name}' with its ${size} bookmark?`
            : tx`Delete the list '${list.name}' with its ${size} bookmarks?`,
      };
    return nodes.length === lists.length
      ? { title: "Delete Bookmark Lists", message: tx("Delete the selected lists and all their bookmarks?") }
      : { title: "Delete Bookmarks", message: tx("Delete the selected lists and bookmarks?") };
  }
  const [only] = nodes;
  return {
    title: "Delete Bookmarks",
    message:
      nodes.length === 1 && only?.kind === "file"
        ? tx`Delete the ${count} bookmarks of ${only.name}?`
        : tx`Delete ${count} bookmarks?`,
  };
}

/**
 * Deletes lists and bookmarks, asking first (unless turned off) when a list has bookmarks or several
 * bookmarks go. `others` nodes of other groups go with them. Resolves to false when that was cancelled.
 */
async function removeNodes(nodes: readonly DeletableNode[], others = 0): Promise<boolean> {
  const before = useBookmarks.getState();
  const { scope } = before;
  const lists = nodes.filter((n) => n.kind === "list");
  const refs = nodes.flatMap(refsOf);
  // A file's row stands for the bookmarks below it, which can be selected too.
  const count = new Set(refs.map((r) => `${targetKey(r)}:${r.line ?? ""}:${r.line === undefined ? "" : r.created}`))
    .size;
  const { askBeforeDelete } = useBookmarkTreeState.getState();
  if (askBeforeDelete && (count + others > 1 || lists.some((l) => l.count))) {
    const answer = await confirmChecked({
      ...deleteQuestion(nodes, lists, count, others),
      ok: "Delete",
      icon: "warning",
      checkbox: "Don't ask again",
    });
    // Another project may have been opened meanwhile.
    if (!answer || useBookmarks.getState().scope !== scope) return false;
    if (answer.checked) setAskBeforeDelete(false);
  }
  updateBookmarkData((d) =>
    lists.reduce(
      (data, { list }) => deleteList(data, list.id, scope ? basename(scope) : "Bookmarks"),
      removeRefs(d, followedRefs(before, d, refs)),
    ),
  );
  return true;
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
  if (node.kind === "groupNode") return node.node.path ?? null;
  return node.kind === "file" || node.kind === "folder" ? node.path : null;
}

/** What a node opens; none for lists and groups. */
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
  isNodeMissing(missing, node) ||
  (node.kind === "mark" && !!node.bookmark.lost) ||
  (node.kind === "groupNode" && !!node.node.gone);

/** The files of the lists' bookmarks, in tree order; folders and commits are not files to open. */
const filesOfLists = (lists: readonly ListNode[]): string[] => [
  ...new Set(
    lists.flatMap((l) =>
      l.children.flatMap((n) => {
        const path = n.kind === "file" ? n.path : n.kind === "mark" ? n.bookmark.path : null;
        return path === null || path.startsWith("git-log:") ? [] : [path];
      }),
    ),
  ),
];

/** IDEA's Open All Bookmarked Files: a tab for each file that is there, the last one focused. */
async function openAllFiles(files: readonly string[]) {
  const { scope } = useBookmarks.getState();
  const there = new Set<string>();
  await Promise.all(files.map((path) => openBookmark({ path }, () => there.add(path))));
  const found = files.filter((path) => there.has(path));
  for (const path of found) {
    // Another project may be opened meanwhile.
    if (useBookmarks.getState().scope !== scope) return;
    // oxlint-disable-next-line no-await-in-loop -- tabs open in list order
    await openLocation(path, null, { preview: false, focus: path === found.at(-1) });
  }
}

function openAllItem(lists: readonly ListNode[], missing: ReadonlySet<string>): MenuItem {
  const files = filesOfLists(lists);
  return {
    label: "Open All Bookmarked Files",
    shortcut: shortcutLabel("view.jumpToSource", "F4"),
    disabled: files.every((path) => isBookmarkMissing(missing, { path })),
    run: () => void openAllFiles(files),
  };
}

const newList = (then?: (id: string) => void) => useBookmarkPopups.setState({ naming: { then } });

/** A bookmark node that belongs to a list: a bookmark or a file or folder holding some. */
type ListedNode = Extract<Node, { kind: "mark" | "file" | "folder" }>;

type GroupNode = Extract<Node, { kind: "groupNode" }>;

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

export function BookmarksView() {
  const t = useT();
  const tx = useTx();
  const items = useBookmarks((s) => s.items);
  const paths = useBookmarks((s) => s.paths);
  const lists = useBookmarks((s) => s.lists);
  const missing = useBookmarks((s) => s.missing);
  // Files outside the project's folders change without an event.
  const shown = usePaneShown();
  useEffect(() => {
    if (shown) void checkBookmarkFiles();
  }, [shown]);
  const { roots, byKey, groups } = useBookmarkNodes();
  const groupReporters = groups.map((group) => <BookmarkGroupReporter key={group.id} group={group} />);
  const expanded = useBookmarkTreeState((s) => s.expanded);
  const selected = useBookmarkTreeState((s) => s.selected);
  const showPreview = useBookmarkTreeState((s) => s.showPreview);
  const previewTarget = useMemo(() => {
    if (selected.size !== 1) return null;
    const node = byKey.get([...selected][0]!);
    if (node && isNodeGone(missing, node)) return null;
    if (node?.kind === "mark" && !node.bookmark.path.startsWith("git-log:"))
      return { path: node.bookmark.path, line: node.bookmark.line };
    if (node?.kind === "file") return { path: node.path, line: 0 };
    if (node?.kind === "groupNode" && node.node.path) return { path: node.node.path, line: node.node.line ?? 0 };
    return null;
  }, [byKey, selected, missing]);
  const showPreviewPanel = showPreview && previewTarget !== null;
  // Docked at a side the preview goes below the tree; at the bottom, beside it.
  const anchor = useToolWindowPanelAnchor("bookmarks", "left");
  const orientation = anchor === "bottom" ? "horizontal" : "vertical";

  if (!items.length && !paths.length && lists.length === 1 && !roots.some((n) => n.kind === "group")) {
    return (
      <>
        {groupReporters}
        <EmptyState>
          {tx`No bookmarks yet. Toggle a line bookmark with ${shortcutLabel("navigate.toggleBookmark") ?? "F3"}`}
        </EmptyState>
      </>
    );
  }

  const open = (n: Node, focus = true) => {
    if (n.kind === "group" || (!focus && isNodeGone(missing, n))) return;
    if (n.kind === "groupNode") {
      if (n.node.path && n.group.open) n.group.open(n.node, focus ? undefined : { preview: true });
      return;
    }
    const target = targetOf(n);
    if (!target) return;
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
    const bookmarks = nodes.filter(isDeletable);
    const selectedGroups = new Map<BookmarkGroupContribution, BookmarkGroupNode[]>();
    for (const n of nodes) {
      if (n.kind !== "groupNode") continue;
      const selectedNodes = selectedGroups.get(n.group) ?? [];
      selectedNodes.push(n.node);
      selectedGroups.set(n.group, selectedNodes);
    }
    const removals = [...selectedGroups].flatMap(([group, groupNodes]) => {
      const action = group.remove?.(groupNodes);
      return action ? [{ action, count: groupNodes.length }] : [];
    });
    const removeGroupNodes = () => removals.forEach(({ action }) => action.run());
    if (!bookmarks.length) return removeGroupNodes();
    const others = removals.reduce((sum, r) => sum + r.count, 0);
    void removeNodes(bookmarks, others).then((removed) => removed && removeGroupNodes());
  };

  const listMenu = (n: ListNode): MenuItem[] => [
    { label: "New List…", icon: "plus", run: () => newList() },
    { label: "Rename List…", shortcut: "F2", run: () => renameList(n.list) },
    {
      label: "Make Default",
      disabled: n.isDefault,
      run: () => updateBookmarkData((d) => setDefaultList(d, n.list.id)),
    },
    openAllItem([n], missing),
    { kind: "separator" },
    { label: "Delete List", danger: true, run: () => void removeNodes([n]) },
  ];

  return (
    <div className={styles.root} onKeyDownCapture={onKeyDown}>
      {groupReporters}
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
              n.kind === "list" || n.kind === "group"
                ? null
                : n.kind === "folder"
                  ? n.path
                  : n.kind === "groupNode"
                    ? n.node.path
                      ? dirname(n.node.path)
                      : null
                    : dirname(n.kind === "mark" ? n.bookmark.path : n.path)
            }
            getLabel={(n) =>
              n.kind === "mark"
                ? [bookmarkLabel(n.bookmark), n.place?.name].filter(Boolean).join(" ")
                : n.kind === "list"
                  ? n.list.name
                  : n.kind === "group"
                    ? tx(n.group.label)
                    : n.kind === "groupNode"
                      ? n.node.label
                      : n.name
            }
            getChildren={(n) =>
              n.kind === "list" || n.kind === "file" || n.kind === "group" || n.kind === "groupNode"
                ? n.children
                : undefined
            }
            isExpandable={(n) =>
              n.kind === "list" ||
              n.kind === "group" ||
              ((n.kind === "file" || n.kind === "groupNode") && n.children.length > 0)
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
                  : node?.kind === "file"
                    ? node.path
                    : node?.kind === "groupNode" && node.group.open
                      ? node.node.path
                      : null;
              if (node && path && !path.startsWith("git-log:") && useBookmarkTreeState.getState().autoscroll)
                open(node, false);
            }}
            onActivate={(n) => open(n)}
            onJumpToSource={(_, sel) => {
              const nodes = [...sel].map((k) => byKey.get(k)).filter((n): n is Node => !!n);
              if (!nodes.length || !nodes.every((n) => n.kind === "list")) return false;
              void openAllFiles(filesOfLists(nodes));
            }}
            onContextMenu={(node, sel, e) => {
              const targets = sel.size
                ? [...sel].map((k) => byKey.get(k)).filter((n): n is Node => !!n)
                : node
                  ? [node]
                  : [];
              if (!targets.length || !node) return;
              e.preventDefault();
              if (node.kind === "list" && targets.length === 1) return showContextMenu(e, listMenu(node));
              if (node.kind === "group") return;
              if (node.kind === "groupNode") {
                const group = node.group;
                const groupTargets = targets
                  .filter((n): n is GroupNode => n.kind === "groupNode" && n.group.id === group.id)
                  .map((n) => n.node);
                const toggle = group.toggle?.(groupTargets) ?? null;
                const remove = group.remove?.(groupTargets) ?? null;
                const items: MenuItem[] = [];
                if (group.open && node.node.path) items.push({ label: "Jump to Source", run: () => open(node) });
                if (toggle || remove) {
                  if (items.length) items.push({ kind: "separator" });
                  if (toggle) items.push({ label: toggle.label, run: () => toggle.run() });
                  if (remove) items.push({ label: remove.label, danger: true, run: () => remove.run() });
                }
                if (items.length) showContextMenu(e, items);
                return;
              }
              const bookmarkNodes = targets.filter(
                (target): target is ListedNode =>
                  target.kind === "mark" || target.kind === "file" || target.kind === "folder",
              );
              const listNodes = targets.filter((target) => target.kind === "list");
              const bookmarkTargets = targets.filter(isDeletable);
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
                ...(listNodes.length === targets.length ? [openAllItem(listNodes, missing)] : []),
                { kind: "separator" as const },
                {
                  label: listNodes.length
                    ? bookmarkNodes.length
                      ? "Delete"
                      : "Delete Lists"
                    : bookmarkTargets.length > 1
                      ? tx`Delete ${bookmarkTargets.length} Bookmarks`
                      : "Delete Bookmark",
                  danger: true,
                  run: () => void removeNodes(bookmarkTargets),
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
                case "group": {
                  const label = tx(n.group.label);
                  return (
                    <span className={styles.node}>
                      <Icon name={n.group.icon} size={16} className={styles.icon} />
                      <span className={styles.label} title={label}>
                        {label}
                      </span>
                      {n.detail && <span className={styles.meta}>{n.detail}</span>}
                    </span>
                  );
                }
                case "groupNode": {
                  if (n.node.render) return n.node.render();
                  const label = n.node.title ?? n.node.label;
                  return (
                    <span className={styles.node}>
                      {n.node.icon && <Icon name={n.node.icon} size={16} className={styles.icon} />}
                      <span className={styles.label} title={label}>
                        {n.node.label}
                      </span>
                      {n.node.detail && <span className={styles.meta}>{n.node.detail}</span>}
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
                          {!isCommit && !n.place && (
                            <span className={styles.lineNumber} title={titled(`${bookmark.path}:${line}`)}>
                              {line}:
                            </span>
                          )}
                          <span className={styles.label} title={titled(label)}>
                            {label}
                          </span>
                          {isCommit && <span className={styles.meta}>{fileAndLine}</span>}
                          {n.place && (
                            <span
                              className={clsx(styles.meta, styles.place)}
                              title={titled(`${bookmark.path}:${line}`)}
                            >
                              {n.place.dir ? `${fileAndLine} ${n.place.dir}` : fileAndLine}
                            </span>
                          )}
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
