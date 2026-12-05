/**
 * Update Info of a Subversion update, as IntelliJ's `UpdateInfoTree`: the files svn changed,
 * grouped as IntelliJ's `UpdatedFiles` groups them (Updated from server › Updated / Created /
 * Deleted / Restored, Skipped, Merged with conflicts…), under "Update Project (N items)". The
 * toolbar at the left groups by folder or by changelist, expands, collapses, shows the diff
 * (the file before and after the update) and closes the tab.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { create } from "zustand";
import type { SvnIncomingRevision } from "@/bindings";
import { executeAction } from "@/platform/actions";
import { tx } from "@/platform/i18n";
import { call, commands, nextRequestId } from "@/platform/ipc";
import { fileIconName, IconButton, showContextMenu, T, Tree, type TreeHandle } from "@/ui";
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

/** The group of a file svn printed with `action` (its status columns, `restored`, `skipped`). */
export function updateGroupOf(action: string): UpdateGroupId | null {
  if (action === "restored") return "restored";
  if (action === "skipped") return "skipped";
  const [text = " ", props = " ", , tree = " "] = action;
  if (tree === "C") return "treeConflicts";
  if (text === "C" || (text === "A" && props === "C")) return "conflicts";
  if (text === "A") return "created";
  if (text === "D") return "deleted";
  if (props === "C") return "propertyConflicts";
  if (text === "U" || props === "U") return "updated";
  if (text === "G" || props === "G") return "merged";
  // IntelliJ files svn's `R` of an update under Not in repository, and shows no `E`.
  if (text === "R") return "notInRepository";
  return null;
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
  /** A folder (Group by Packages): its path. */
  folder?: string;
  revision?: SvnIncomingRevision;
  children?: UpdateNode[];
}

const byPath = (a: UpdatedFile, b: UpdatedFile) => a.path.toLowerCase().localeCompare(b.path.toLowerCase());
const dirOf = (path: string) => path.slice(0, Math.max(0, path.replace(/\\/g, "/").lastIndexOf("/")));
const nameOf = (path: string) => path.replace(/\\/g, "/").split("/").pop() ?? path;

function fileNodes(files: readonly UpdatedFile[], byFolder: boolean, scope: string): UpdateNode[] {
  const sorted = [...files].sort(byPath);
  const leaf = (f: UpdatedFile): UpdateNode => ({
    key: `${scope}:file:${f.path}`,
    label: byFolder ? nameOf(f.path) : f.path,
    file: f,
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
    const id = updateGroupOf(f.action);
    if (id) groups.set(id, [...(groups.get(id) ?? []), f]);
  }
  const deleted = new Set((groups.get("deleted") ?? []).map((f) => f.path));
  const created = groups.get("created") ?? [];
  const replaced = created.filter((f) => deleted.has(f.path));
  if (replaced.length) {
    groups.set(
      "created",
      created.filter((f) => !deleted.has(f.path)),
    );
    groups.set(
      "deleted",
      (groups.get("deleted") ?? []).filter((f) => !replaced.some((r) => r.path === f.path)),
    );
    groups.set("replaced", replaced);
  }
  const group = (id: UpdateGroupId): UpdateNode | null => {
    const own = groups.get(id) ?? [];
    return own.length
      ? { key: `group:${id}`, label: GROUP_LABELS[id](itemCount(own.length)), children: fileNodes(own, byFolder, id) }
      : null;
  };
  const fromServer = FROM_SERVER.map(group).filter((g): g is UpdateNode => !!g);
  const serverCount = FROM_SERVER.reduce((n, id) => n + (groups.get(id)?.length ?? 0), 0);
  const children = [
    ...(fromServer.length
      ? [{ key: "group:fromServer", label: fromServerLabel(itemCount(serverCount)), children: fromServer }]
      : []),
    ...TOP_GROUPS.map(group).filter((g): g is UpdateNode => !!g),
  ];
  const total = [...groups.values()].reduce((n, g) => n + g.length, 0);
  return { key: "root", label: rootLabel(itemCount(total)), children };
}

/** Group by Changelist: each revision of the update with the files it changed, newest first. */
export function changelistTree(files: readonly UpdatedFile[], revisions: readonly SvnIncomingRevision[]): UpdateNode {
  const byLocal = new Map(files.map((f) => [f.path, f]));
  const children = revisions
    .map((r): UpdateNode => {
      const own = r.paths.flatMap((p) => {
        const f = p.local ? byLocal.get(p.local) : undefined;
        return f ? [f] : [];
      });
      const message = r.message.trim().split(/\r?\n/)[0] ?? "";
      return {
        key: `rev:${r.root}:${r.revision}`,
        label: `#${r.revision} ${message}`,
        revision: r,
        children: fileNodes(own, false, `rev${r.revision}`),
      };
    })
    .filter((n) => n.children!.length);
  return { key: "root", label: rootLabel(itemCount(files.length)), children };
}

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
    files: { path: string; action: string }[];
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

export function closeSvnUpdate(id: string) {
  useSvnUpdates.setState((s) => ({ updates: s.updates.filter((u) => u.id !== id) }));
}

export const isSvnUpdateTab = (id: string) => id.startsWith("svnUpdate:");

// ---------------------------------------------------------------------------
// The tab's view

/** The diff of `file` between before and after the update, as IntelliJ's labels name them. */
export function updatedFileDiff(file: UpdatedFile, range: { from: string | null; to: string | null }): DiffData | null {
  const group = updateGroupOf(file.action);
  if (!range.from || !range.to || group === "skipped" || group === "restored") return null;
  const absent = (label: string) => ({ type: "text" as const, text: "", label, absent: true });
  return {
    path: file.path,
    left:
      group === "created" ? absent(tx("Before update")) : { type: "rev", rev: range.from, label: tx("Before update") },
    right: group === "deleted" ? absent(tx("After update")) : { type: "rev", rev: range.to, label: tx("After update") },
  };
}

function filesOf(node: UpdateNode): UpdatedFile[] {
  return node.file ? [node.file] : (node.children ?? []).flatMap(filesOf);
}

export function SvnUpdateInfo({ id }: { id: string }) {
  const update = useSvnUpdates((s) => s.updates.find((u) => u.id === id));
  const [byFolder, setByFolder] = useState(false);
  const [byChangelist, setByChangelist] = useState(false);
  const [revisions, setRevisions] = useState<SvnIncomingRevision[] | null>(null);
  const [revisionsError, setRevisionsError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<ReadonlySet<string> | null>(null);
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  const tree = useRef<TreeHandle>(null);

  // Group by Changelist reads the revisions of the update once ("Loading changelists…").
  useEffect(() => {
    if (!byChangelist || revisions || !update) return;
    let alive = true;
    const ranges = Object.entries(update.ranges).filter(([, r]) => r.from && r.to && Number(r.from) < Number(r.to));
    void Promise.all(
      ranges.map(([root, r]) =>
        call(commands.svnRevisionsBetween(nextRequestId(), root, Number(r.from) + 1, Number(r.to))),
      ),
    )
      .then((lists) => alive && setRevisions(lists.flat().sort((a, b) => b.revision - a.revision)))
      .catch((e) => alive && setRevisionsError(errorMessage(e)));
    return () => {
      alive = false;
    };
  }, [byChangelist, revisions, update]);

  const root = useMemo(() => {
    if (!update) return null;
    return byChangelist && revisions ? changelistTree(update.files, revisions) : updateTree(update.files, byFolder);
  }, [update, byChangelist, revisions, byFolder]);
  const allKeys = useMemo(() => {
    const keys: string[] = [];
    const walk = (n: UpdateNode) => {
      if (n.children) keys.push(n.key);
      n.children?.forEach(walk);
    };
    if (root) walk(root);
    return keys;
  }, [root]);
  // The root open, and a single group under it, as IntelliJ's `expandRootChildren`.
  const initial = useMemo(
    () => new Set(root ? [root.key, ...(root.children?.length === 1 ? [root.children[0]!.key] : [])] : []),
    [root],
  );
  const open = expanded ?? initial;
  if (!update || !root) return null;

  const files = filesOf(root);
  const nodeByKey = new Map<string, UpdateNode>();
  const index = (n: UpdateNode) => {
    nodeByKey.set(n.key, n);
    n.children?.forEach(index);
  };
  index(root);
  const selectedFiles = [...selected].flatMap((k) => {
    const n = nodeByKey.get(k);
    return n ? filesOf(n) : [];
  });

  const showDiff = (at?: UpdatedFile) => {
    const target = at ?? selectedFiles[0];
    if (!target) return;
    const diffs = files.flatMap((f) => {
      const range = update.ranges[f.root];
      const d = range ? updatedFileDiff(f, range) : null;
      return d ? [{ f, d }] : [];
    });
    const i = diffs.findIndex((x) => x.f === target);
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
    const exists = await call(commands.fsProbe(file.path)).then(
      () => true,
      () => false,
    );
    if (exists) void editorService().openFile(file.path, { focus: true });
    else notifications().notify({ group: "vcs", level: "warning", title: tx`${file.path} no longer exists` });
  };
  const menu = (e: { clientX: number; clientY: number }) => {
    const file = selectedFiles[0];
    showContextMenu({ x: e.clientX, y: e.clientY }, [
      { label: "Jump to Source", icon: "edit", disabled: !file, run: () => file && void jumpToSource(file) },
      {
        label: "Delete",
        icon: "trash",
        disabled: !selectedFiles.length,
        run: () =>
          void executeAction(
            "project.delete",
            selectedFiles.map((f) => f.path),
          ),
      },
      { label: "Show Diff", icon: "diff", disabled: !file, run: () => showDiff() },
    ]);
  };

  return (
    <div className={styles.withSideToolbar}>
      <div className={styles.sideToolbar} role="toolbar" aria-orientation="vertical" aria-label={tx("Update Info")}>
        <IconButton
          icon="folder"
          title="Group by Packages"
          size="small"
          pressed={byFolder}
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
          disabled={!selectedFiles.length}
          onClick={() => showDiff()}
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
      <div className={styles.column}>
        <Tree<UpdateNode>
          handleRef={tree}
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
          onContextMenu={(_n, _s, e) => menu(e)}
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
