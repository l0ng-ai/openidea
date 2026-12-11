/**
 * Update Info of a Subversion update, as IntelliJ's `UpdateInfoTree`: the files svn changed,
 * grouped as IntelliJ's `UpdatedFiles` groups them (Updated from server › Updated / Created /
 * Deleted / Restored, Skipped, Merged with conflicts…), under "Update Project (N items)". The
 * toolbar at the left groups by folder or by changelist, expands, collapses, shows the diff
 * (the file before and after the update) and closes the tab.
 */
import { useEffect, useMemo, useState } from "react";
import { create } from "zustand";
import type { SvnIncomingRevision } from "@/bindings";
import { executeAction } from "@/platform/actions";
import { tx, useI18n } from "@/platform/i18n";
import { call, commands, nextRequestId } from "@/platform/ipc";
import { fileIconName, IconButton, showContextMenu, T, Tree } from "@/ui";
import { editorService, notifications } from "@/workbench/contributions";
import { openVcsDiff, withChain, type DiffData } from "./diffInput";
import { selectGitTab } from "./logStore";
import { errorMessage } from "./ops";
import commonStyles from "./common.module.css";
import styles from "./svnToolWindow.module.css";

// ---------------------------------------------------------------------------
// Groups (IntelliJ's UpdatedFiles, and svn4idea's UpdateEventHandler)

export type UpdateGroupId =
  | "updated"
  | "created"
  | "deleted"
  | "restored"
  | "skipped"
  | "conflicts"
  | "treeConflicts"
  | "propertyConflicts"
  | "merged"
  | "notInRepository"
  | "replaced";

/**
 * The groups of a file svn printed with `action` (its status columns, `restored`, `skipped`), as
 * svn4idea's `UpdateEventHandler` files it: each conflict its own group (a file with conflicting
 * text and properties is in both), then Created, Deleted, Merged before Updated (`GU` merged the
 * text and took new properties), and `R` under Not in repository. `E` is in none.
 */
export function updateGroupsOf(action: string): UpdateGroupId[] {
  if (action === "restored") return ["restored"];
  if (action === "skipped") return ["skipped"];
  const [text = " ", props = " ", , tree = " "] = action;
  if (text === "A" && props === "C") return ["conflicts"];
  const conflicts: UpdateGroupId[] = [];
  if (tree === "C") conflicts.push("treeConflicts");
  if (text === "C") conflicts.push("conflicts");
  if (props === "C") conflicts.push("propertyConflicts");
  if (conflicts.length) return conflicts;
  if (text === "A") return ["created"];
  if (text === "D") return ["deleted"];
  if (text === "G" || props === "G") return ["merged"];
  if (text === "U" || props === "U") return ["updated"];
  if (text === "R") return ["notInRepository"];
  return [];
}

/**
 * IntelliJ's group names (`update.group.name.*`) with their size, in its order; the first four are
 * under "Updated from server". Whole templates, so each name gets its own translation.
 */
const GROUP_LABELS: Record<UpdateGroupId, (count: string) => string> = {
  updated: (count) => tx`Updated (${count})`,
  created: (count) => tx`Created (${count})`,
  deleted: (count) => tx`Deleted (${count})`,
  restored: (count) => tx`Restored (${count})`,
  skipped: (count) => tx`Skipped (${count})`,
  conflicts: (count) => tx`Merged with conflicts (${count})`,
  treeConflicts: (count) => tx`Merged with tree conflicts (${count})`,
  propertyConflicts: (count) => tx`Merged with property conflicts (${count})`,
  merged: (count) => tx`Merged (${count})`,
  notInRepository: (count) => tx`Not in repository (${count})`,
  replaced: (count) => tx`Replaced (${count})`,
};
const FROM_SERVER: UpdateGroupId[] = ["updated", "created", "deleted", "restored"];
const TOP_GROUPS: UpdateGroupId[] = [
  "skipped",
  "conflicts",
  "treeConflicts",
  "propertyConflicts",
  "merged",
  "notInRepository",
  "replaced",
];

export interface UpdatedFile {
  path: string;
  action: string;
  /** The working copy it belongs to. */
  root: string;
  /** Its path in the repository (`/trunk/a.txt`): its diff reads there. */
  repoPath?: string | null;
  /** Its own revision before the update, when not the working copy's (a mixed-revision copy). */
  fromRevision?: string | null;
}

const rootLabel = (count: string) => tx`Update Project (${count})`;
const fromServerLabel = (count: string) => tx`Updated from server (${count})`;

/** "3 items", as IntelliJ's `update.tree.node.size.statistics`. */
export function itemCount(n: number): string {
  return n === 0 ? tx("no items") : n === 1 ? tx("1 item") : tx`${n} items`;
}

export interface UpdateNode {
  key: string;
  label: string;
  file?: UpdatedFile;
  /** A file's group (a replaced file was both deleted and created). */
  group?: UpdateGroupId;
  /** A folder (Group by Packages): its path. */
  folder?: string;
  revision?: SvnIncomingRevision;
  children?: UpdateNode[];
}

const byPath = (a: UpdatedFile, b: UpdatedFile) => a.path.toLowerCase().localeCompare(b.path.toLowerCase());
const dirOf = (path: string) => path.slice(0, Math.max(0, path.replace(/\\/g, "/").lastIndexOf("/"))) || "/";
const nameOf = (path: string) => path.replace(/\\/g, "/").split("/").pop() ?? path;

function fileNodes(
  files: readonly UpdatedFile[],
  byFolder: boolean,
  scope: string,
  group?: UpdateGroupId,
): UpdateNode[] {
  // A path svn printed twice is one row.
  const sorted = [...new Map(files.map((f) => [f.path, f])).values()].sort(byPath);
  const leaf = (f: UpdatedFile): UpdateNode => ({
    key: `${scope}:file:${f.path}`,
    label: byFolder ? nameOf(f.path) : f.path,
    file: f,
    group,
  });
  if (!byFolder) return sorted.map(leaf);
  const folders = new Map<string, UpdateNode>();
  for (const f of sorted) {
    const dir = dirOf(f.path);
    let folder = folders.get(dir);
    if (!folder) {
      folder = { key: `${scope}:dir:${dir}`, label: dir, folder: dir, children: [] };
      folders.set(dir, folder);
    }
    folder.children!.push(leaf(f));
  }
  return [...folders.values()].sort((a, b) => a.label.toLowerCase().localeCompare(b.label.toLowerCase()));
}

/**
 * The tree of an update's files: "Update Project (N items)", then IntelliJ's groups in its order,
 * empty ones left out. A file added where one was deleted is Replaced, as svn4idea files it.
 */
export function updateTree(files: readonly UpdatedFile[], byFolder = false): UpdateNode {
  const groups = new Map<UpdateGroupId, UpdatedFile[]>();
  for (const f of files) {
    for (const id of updateGroupsOf(f.action)) {
      const own = groups.get(id);
      if (own) own.push(f);
      else groups.set(id, [f]);
    }
  }
  const deleted = new Set((groups.get("deleted") ?? []).map((f) => f.path));
  const replaced = new Set((groups.get("created") ?? []).filter((f) => deleted.has(f.path)).map((f) => f.path));
  if (replaced.size) {
    const created = groups.get("created") ?? [];
    groups.set(
      "replaced",
      created.filter((f) => replaced.has(f.path)),
    );
    groups.set(
      "created",
      created.filter((f) => !replaced.has(f.path)),
    );
    groups.set(
      "deleted",
      (groups.get("deleted") ?? []).filter((f) => !replaced.has(f.path)),
    );
  }
  const group = (id: UpdateGroupId): UpdateNode | null => {
    const own = groups.get(id) ?? [];
    return own.length
      ? {
          key: `group:${id}`,
          label: GROUP_LABELS[id](itemCount(new Set(own.map((f) => f.path)).size)),
          children: fileNodes(own, byFolder, id, id),
        }
      : null;
  };
  const fromServer = FROM_SERVER.map(group).filter((g): g is UpdateNode => !!g);
  const serverCount = new Set(FROM_SERVER.flatMap((id) => (groups.get(id) ?? []).map((f) => f.path))).size;
  const children = [
    ...(fromServer.length
      ? [{ key: "group:fromServer", label: fromServerLabel(itemCount(serverCount)), children: fromServer }]
      : []),
    ...TOP_GROUPS.map(group).filter((g): g is UpdateNode => !!g),
  ];
  return { key: "root", label: rootLabel(itemCount(shownCount(files))), children };
}

/** How many files and folders Update Info lists for `files`: each once, `E` left out. */
export function shownCount(files: readonly { path: string; action: string }[]): number {
  return new Set(files.filter((f) => updateGroupsOf(f.action).length).map((f) => f.path)).size;
}

/** The same path, whichever separators a platform's svn printed (`C:\\wc\\a.txt`, `C:/wc/a.txt`). */
const samePath = (path: string) => path.replace(/\\/g, "/");

/**
 * Group by Changelist: each revision of the update with the files it changed, newest first. The
 * files no revision has (restored, skipped, or of a revision that could not be read) are listed
 * after them, so the tree still holds every file its root counts.
 */
export function changelistTree(files: readonly UpdatedFile[], revisions: readonly SvnIncomingRevision[]): UpdateNode {
  const byLocal = new Map(files.map((f) => [samePath(f.path), f]));
  const matched = new Set<string>();
  const children = revisions
    .map((r): UpdateNode => {
      const own = r.paths.flatMap((p) => {
        const f = p.local ? byLocal.get(samePath(p.local)) : undefined;
        if (f) matched.add(f.path);
        return f ? [f] : [];
      });
      const message = r.message.trim().split(/\r?\n/)[0] ?? "";
      const scope = `rev:${r.root}:${r.revision}`;
      return { key: scope, label: `#${r.revision} ${message}`, revision: r, children: fileNodes(own, false, scope) };
    })
    .filter((n) => n.children!.length);
  const others = files.filter((f) => !matched.has(f.path) && updateGroupsOf(f.action).length);
  if (others.length) {
    const count = itemCount(new Set(others.map((f) => f.path)).size);
    children.push({
      key: "group:otherFiles",
      label: otherFilesLabel(count),
      children: fileNodes(others, false, "other"),
    });
  }
  return { key: "root", label: rootLabel(itemCount(shownCount(files))), children };
}

const otherFilesLabel = (count: string) => tx`Other files (${count})`;

// ---------------------------------------------------------------------------
// Tabs

export interface SvnUpdate {
  id: string;
  /** When it ran: the tab says "Update Info: <time>". */
  time: string;
  files: UpdatedFile[];
  /** Per working copy, its revision before and after the update. */
  ranges: Record<string, { from: string | null; to: string | null }>;
}

export const useSvnUpdates = create<{ updates: SvnUpdate[] }>(() => ({ updates: [] }));
let updateSeq = 0;

/** Keeps an update's files as an Update Info tab (not selected, as IntelliJ adds it). */
export function addSvnUpdate(
  reports: readonly {
    root: string;
    files: { path: string; action: string; repoPath?: string | null; fromRevision?: string | null }[];
    from: string | null;
    to: string | null;
  }[],
): string | null {
  const files = reports.flatMap((r) => r.files.map((f) => ({ ...f, root: r.root })));
  if (!files.length) return null;
  const id = `svnUpdate:${++updateSeq}`;
  const time = new Date().toLocaleString([], { dateStyle: "short", timeStyle: "short" });
  const ranges = Object.fromEntries(reports.map((r) => [r.root, { from: r.from, to: r.to }]));
  useSvnUpdates.setState((s) => ({ updates: [...s.updates, { id, time, files, ranges }] }));
  return id;
}

/** Forgets every Update Info tab: they belong to the project that was open. */
export function clearSvnUpdates() {
  useSvnUpdates.setState({ updates: [] });
}

export function closeSvnUpdate(id: string) {
  useSvnUpdates.setState((s) => ({ updates: s.updates.filter((u) => u.id !== id) }));
}

export const isSvnUpdateTab = (id: string) => id.startsWith("svnUpdate:");

// ---------------------------------------------------------------------------
// The tab's view

/**
 * The diff of `file` between before and after the update, as IntelliJ's labels name them. Both
 * sides are read from the repository at its path there, which still has a deleted or replaced
 * file's old content. An external's file has no "before" revision (svn does not print it).
 */
export function updatedFileDiff(
  file: UpdatedFile,
  group: UpdateGroupId | undefined,
  range: { from: string | null; to: string | null },
): DiffData | null {
  const from = file.fromRevision ?? range.from;
  if (!from || !range.to || !group || group === "skipped" || group === "restored") return null;
  const absent = (label: string) => ({ type: "text" as const, text: "", label, absent: true });
  const svn = file.repoPath ? { svn: { repo: file.root, path: file.repoPath } } : {};
  const side = (rev: string, label: string) => ({ type: "rev" as const, rev, label, ...svn });
  return {
    path: file.path,
    left: group === "created" ? absent(tx("Before update")) : side(from, tx("Before update")),
    right: group === "deleted" ? absent(tx("After update")) : side(range.to, tx("After update")),
  };
}

/** The file rows under `node`, each with the group it is in. */
function leavesOf(node: UpdateNode): UpdateNode[] {
  return node.file ? [node] : (node.children ?? []).flatMap(leavesOf);
}

export function SvnUpdateInfo({ id }: { id: string }) {
  useI18n((s) => s.locale);
  const update = useSvnUpdates((s) => s.updates.find((u) => u.id === id));
  const [byFolder, setByFolder] = useState(false);
  const [byChangelist, setByChangelist] = useState(false);
  const [revisions, setRevisions] = useState<SvnIncomingRevision[] | null>(null);
  const [revisionsError, setRevisionsError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<ReadonlySet<string> | null>(null);
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());

  // Group by Changelist reads the revisions of the update once ("Loading changelists…").
  useEffect(() => {
    if (!byChangelist || revisions || !update) return;
    let alive = true;
    const ranges = Object.entries(update.ranges).filter(([, r]) => r.from && r.to && Number(r.from) < Number(r.to));
    const requests = ranges.map(() => nextRequestId());
    void Promise.all(
      ranges.map(([root, r], i) =>
        call(commands.svnRevisionsBetween(requests[i]!, root, Number(r.from) + 1, Number(r.to))),
      ),
    )
      .then((lists) => alive && setRevisions(lists.flat().sort((a, b) => b.revision - a.revision)))
      .catch((e) => alive && setRevisionsError(errorMessage(e)))
      .finally(() => {
        alive = false;
      });
    return () => {
      if (alive) for (const request of requests) void commands.cancelRequest(request).catch(() => undefined);
      alive = false;
    };
  }, [byChangelist, revisions, update]);

  const root = useMemo(() => {
    if (!update) return null;
    return byChangelist && revisions ? changelistTree(update.files, revisions) : updateTree(update.files, byFolder);
  }, [update, byChangelist, revisions, byFolder]);
  const { allKeys, nodeByKey, leaves } = useMemo(() => {
    const allKeys: string[] = [];
    const nodeByKey = new Map<string, UpdateNode>();
    const walk = (n: UpdateNode) => {
      nodeByKey.set(n.key, n);
      if (n.children) allKeys.push(n.key);
      n.children?.forEach(walk);
    };
    if (root) walk(root);
    return { allKeys, nodeByKey, leaves: root ? leavesOf(root) : [] };
  }, [root]);
  // The root open, and a single group under it, as IntelliJ's `expandRootChildren`.
  const initial = useMemo(
    () => new Set(root ? [root.key, ...(root.children?.length === 1 ? [root.children[0]!.key] : [])] : []),
    [root],
  );
  const open = expanded ?? initial;
  if (!update || !root) return null;

  const selectedLeaves = (keys: ReadonlySet<string>) =>
    [...keys].flatMap((k) => {
      const n = nodeByKey.get(k);
      return n ? leavesOf(n) : [];
    });

  /** Show Diff of a file row, the other rows of the tree as its chain. */
  const showDiff = (at: UpdateNode | undefined) => {
    if (!at) return;
    const diffs = leaves.flatMap((leaf) => {
      const range = update.ranges[leaf.file!.root];
      const d = range ? updatedFileDiff(leaf.file!, leaf.group ?? updateGroupsOf(leaf.file!.action)[0], range) : null;
      return d ? [{ key: leaf.key, d }] : [];
    });
    const i = diffs.findIndex((x) => x.key === at.key);
    if (i < 0) return;
    void openVcsDiff(
      withChain(
        diffs.map((x) => x.d),
        i,
      ),
      { preview: true },
    );
  };
  const jumpToSource = async (file: UpdatedFile) => {
    const kind = await call(commands.fsEntryKind(file.path)).catch(() => null);
    if (kind === "dir") return;
    if (kind) void editorService().openFile(file.path, { focus: true });
    else notifications().notify({ group: "vcs", level: "warning", title: tx`${file.path} no longer exists` });
  };
  const menu = (e: { clientX: number; clientY: number }, keys: ReadonlySet<string>) => {
    const rows = selectedLeaves(keys);
    const first = rows[0];
    // Delete takes the files still there: not a deleted file, each path once.
    const existing = [...new Set(rows.filter((r) => r.group !== "deleted").map((r) => r.file!.path))];
    showContextMenu({ x: e.clientX, y: e.clientY }, [
      { label: "Jump to Source", icon: "edit", disabled: !first, run: () => first && void jumpToSource(first.file!) },
      {
        label: "Delete",
        icon: "trash",
        disabled: !existing.length,
        run: () => void executeAction("project.deletePaths", existing),
      },
      { label: "Show Diff", icon: "diff", disabled: !first, run: () => showDiff(first) },
    ]);
  };

  return (
    <div className={styles.withSideToolbar}>
      <div className={styles.sideToolbar} role="toolbar" aria-orientation="vertical" aria-label={tx("Update Info")}>
        <IconButton
          icon="package"
          title="Group by Packages"
          size="small"
          pressed={byFolder}
          // IntelliJ's UpdateInfoTree: the changelists are their own grouping.
          disabled={byChangelist}
          onClick={() => setByFolder((v) => !v)}
        />
        <IconButton
          icon="changelist"
          title="Group by Changelist"
          size="small"
          pressed={byChangelist}
          onClick={() => setByChangelist((v) => !v)}
        />
        <IconButton icon="filter" title="Scope Filter" size="small" disabled pressed={false} onClick={() => {}} />
        <IconButton icon="expand-all" title="Expand All" size="small" onClick={() => setExpanded(new Set(allKeys))} />
        <IconButton icon="collapse-all" title="Collapse All" size="small" onClick={() => setExpanded(new Set())} />
        <IconButton
          icon="diff"
          title="Show Diff"
          size="small"
          disabled={!selectedLeaves(selected).length}
          onClick={() => showDiff(selectedLeaves(selected)[0])}
        />
        <IconButton
          icon="close"
          title="Close"
          size="small"
          onClick={() => {
            closeSvnUpdate(id);
            selectGitTab("log");
          }}
        />
      </div>
      <div
        className={styles.column}
        onKeyDown={(e) => {
          if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "d") {
            e.preventDefault();
            showDiff(selectedLeaves(selected)[0]);
          }
        }}
      >
        <Tree<UpdateNode>
          className={styles.revisionTree}
          aria-label={tx("Update Info")}
          roots={[root]}
          getKey={(n) => n.key}
          getLabel={(n) => n.label}
          getChildren={(n) => n.children}
          isExpandable={(n) => !!n.children}
          getIcon={(n, isOpen) =>
            n.file
              ? fileIconName(nameOf(n.file.path), n.file.path)
              : n.folder !== undefined
                ? isOpen
                  ? "folder-open"
                  : "folder"
                : undefined
          }
          expanded={open}
          onExpandedChange={(next) => setExpanded(next)}
          selected={selected}
          onSelectionChange={(next) => setSelected(next)}
          multiSelect
          speedSearch
          onActivate={(n) => n.file && void jumpToSource(n.file)}
          onContextMenu={(_node, sel, e) => {
            setSelected(sel);
            menu(e, sel);
          }}
        />
        {byChangelist && !revisions && !revisionsError && (
          <div className={styles.treeStatus}>
            <T>Loading changelists…</T>
          </div>
        )}
        {revisionsError && <div className={commonStyles.error}>{revisionsError}</div>}
      </div>
    </div>
  );
}
