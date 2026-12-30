import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { Channel } from "@tauri-apps/api/core";
import type {
  DirectoryCompareEntry,
  DirectoryCompareMode,
  DirectoryCompareProgress,
  DirectoryCompareStatus,
  DirectorySyncAction,
  DirectorySyncOperation,
  DirectorySyncProgress,
} from "@/bindings";
import { call, commands, emitLocalIdeEvent, isCancelled, nextRequestId } from "@/platform/ipc";
import { notifyFileOperation } from "@/platform/fileOps";
import { prepareDeletionNotification } from "./cocosMetadata";
import { tx, useTx } from "@/platform/i18n";
import { writeClipboardText } from "@/platform/clipboard";
import { setContext } from "@/platform/context";
import { hasPrimaryModifier, shortcutLabel } from "@/platform/keymap";
import {
  Button,
  Icon,
  IconButton,
  Input,
  List,
  Select,
  SplitGroup,
  SplitHandle,
  SplitPanel,
  Spinner,
  T,
  fileIconName,
  lazyComponent,
  rowSelectionMode,
  selectRow,
  showContextMenu,
  type IconName,
  type MenuItem,
} from "@/ui";
import { editorService, type EditorInput } from "@/workbench/contributions";
import { choosePath } from "@/platform/choosePath";
import { upsertTask } from "@/workbench/tasks";
import { confirmDialog } from "./dialogs";
import { diffInput, openVcsDiff, type DiffData, type DiffSide } from "./diffInput";
import { compareFilesData } from "./compareData";
import {
  directoryCompareInput,
  handOverOperations,
  isArchiveComparisonPath,
  setFocusedDirectoryCompare,
  setWarnWhenDelete,
  focusedDirectoryCompare,
  takeHandedOverOperations,
  warnWhenDelete,
  type DirectoryCompareController,
  type DirectoryCompareData,
  type DirectoryOperationSetter,
} from "./directoryCompareKind";
import { formatSize, formatTime } from "./model";
import styles from "./DirectoryCompare.module.css";
import { useRowHeight } from "@/ui/density";

const DiffEditor = lazyComponent(() => import("./DiffEditor").then((m) => m.DiffEditor));

const STATUS: Record<DirectoryCompareStatus, string> = {
  leftOnly: "Only on left",
  rightOnly: "Only on right",
  different: "Contents differ",
  equal: "Identical",
};
/** Status filter toggles, in the order of the toolbar. */
const FILTERS: { status: DirectoryCompareStatus; title: string; icon: IconName }[] = [
  { status: "leftOnly", title: "Show files only on left", icon: "diff-arrow-right" },
  { status: "different", title: "Show different files", icon: "diff" },
  { status: "equal", title: "Show identical files", icon: "check" },
  { status: "rightOnly", title: "Show files only on right", icon: "diff-arrow-left" },
];
/** IDEA's "Compare by" choices; the last one picked is kept for the next comparison. */
export const COMPARE_MODES: ReadonlyArray<{ value: DirectoryCompareMode; label: string }> = [
  { value: "content", label: "Binary content" },
  { value: "text", label: "Text" },
  { value: "size", label: "Size" },
  { value: "sizeAndTimestamp", label: "Size and timestamp" },
];
const MODE_KEY = "openidea.directoryCompare.mode";
function loadMode(): DirectoryCompareMode {
  try {
    const saved = localStorage.getItem(MODE_KEY);
    return COMPARE_MODES.find((m) => m.value === saved)?.value ?? "content";
  } catch {
    return "content";
  }
}
function saveMode(mode: DirectoryCompareMode) {
  try {
    localStorage.setItem(MODE_KEY, mode);
  } catch {
    // ignore
  }
}
/** A row's synchronisation (IDEA's "*" column); `none` leaves the entry alone. */
export type SyncAction = DirectorySyncAction | "none";
const SYNC_ICON: Record<DirectorySyncAction, IconName> = {
  copyToRight: "diff-arrow-right",
  copyToLeft: "diff-arrow-left",
  deleteLeft: "trash",
  deleteRight: "trash",
};
const SYNC_LABEL: Record<SyncAction, string> = {
  copyToRight: "Copy to Right",
  copyToLeft: "Copy to Left",
  deleteLeft: "Delete",
  deleteRight: "Delete",
  none: "Do nothing",
};

/** The operations a row cycles through with Space or a click, its default first. */
export function syncChoices(e: DirectoryCompareEntry): SyncAction[] {
  if (!e.rightKind) return ["copyToRight", "deleteLeft", "none"];
  if (!e.leftKind) return ["copyToLeft", "deleteRight", "none"];
  return ["none", "copyToRight", "copyToLeft"];
}

/**
 * The operation IDEA's "Set …" context menu items give a row, or `null` where it does not apply
 * (nothing to copy, or Delete on an entry present on both sides). Mirror makes the other side
 * the same as this one: copies what differs or is missing there and deletes what is only there.
 */
export function operationFor(e: DirectoryCompareEntry, setter: DirectoryOperationSetter): SyncAction | null {
  const [left, right] = [!!e.leftKind, !!e.rightKind];
  // As in IDEA, identical entries take no operation.
  if (e.status === "equal" && (setter === "copyToRight" || setter === "copyToLeft")) return null;
  switch (setter) {
    case "copyToRight":
      return left ? "copyToRight" : null;
    case "copyToLeft":
      return right ? "copyToLeft" : null;
    case "delete":
      return left && right ? null : left ? "deleteLeft" : "deleteRight";
    case "none":
      return "none";
    case "default":
      return syncChoices(e)[0]!;
    case "mirrorToRight":
      return !left ? "deleteRight" : e.status === "equal" ? "none" : "copyToRight";
    case "mirrorToLeft":
      return !right ? "deleteLeft" : e.status === "equal" ? "none" : "copyToLeft";
  }
}

/** The batch for these rows, skipping `none`; a copy onto an existing entry overwrites it. */
export function syncOperations(
  entries: readonly DirectoryCompareEntry[],
  actionOf: (e: DirectoryCompareEntry) => SyncAction,
): DirectorySyncOperation[] {
  const ops: DirectorySyncOperation[] = [];
  const seen = new Set<string>();
  for (const e of entries) {
    const action = actionOf(e);
    if (action === "none" || seen.has(e.path)) continue;
    seen.add(e.path);
    const target = action === "copyToRight" ? e.rightKind : action === "copyToLeft" ? e.leftKind : null;
    ops.push({ path: e.path, action, overwrite: !!target });
  }
  return ops;
}

/**
 * The comparison after these operations succeeded, without scanning again (IDEA's
 * DirDiffTableModel updates its rows the same way): a copied entry, with what was below a copied
 * folder, becomes identical; a deleted one goes; a folder on both sides is identical once nothing
 * below it differs. Copied entries take their source's size and date until the next scan.
 */
export function applySynchronized(
  entries: readonly DirectoryCompareEntry[],
  ops: readonly DirectorySyncOperation[],
): DirectoryCompareEntry[] {
  const byPath = new Map(entries.map((e) => [e.path, e]));
  const within = (root: string, path: string) => path === root || path.startsWith(`${root}/`);
  const side = (e: DirectoryCompareEntry, s: "left" | "right") =>
    s === "left"
      ? { kind: e.leftKind, size: e.leftSize, modified: e.leftModified, link: e.leftLink }
      : { kind: e.rightKind, size: e.rightSize, modified: e.rightModified, link: e.rightLink };
  const withSide = (e: DirectoryCompareEntry, s: "left" | "right", v: ReturnType<typeof side>) =>
    s === "left"
      ? { ...e, leftKind: v.kind, leftSize: v.size, leftModified: v.modified, leftLink: v.link }
      : { ...e, rightKind: v.kind, rightSize: v.size, rightModified: v.modified, rightLink: v.link };
  const none = { kind: null, size: null, modified: null, link: null };
  for (const op of ops) {
    const root = byPath.get(op.path);
    if (!root) continue;
    const affected = [...byPath.values()].filter((e) => within(op.path, e.path));
    if (op.action === "deleteLeft" || op.action === "deleteRight") {
      const gone = op.action === "deleteLeft" ? "left" : "right";
      for (const e of affected) {
        if (!side(e, gone === "left" ? "right" : "left").kind) byPath.delete(e.path);
        else byPath.set(e.path, { ...withSide(e, gone, none), status: gone === "left" ? "rightOnly" : "leftOnly" });
      }
      continue;
    }
    const [from, to] = op.action === "copyToRight" ? (["left", "right"] as const) : (["right", "left"] as const);
    // A copied file replaces a folder: what was only below that folder goes with it.
    const replaced = side(root, from).kind !== "dir";
    for (const e of affected) {
      const source = side(e, from);
      if (source.kind) byPath.set(e.path, { ...withSide(e, to, source), status: "equal" });
      else if (replaced) byPath.delete(e.path);
    }
  }
  const different = new Set<string>();
  for (const e of byPath.values())
    if (!bothFolders(e) && e.status !== "equal") for (let p = parentOf(e.path); p; p = parentOf(p)) different.add(p);
  return entries
    .filter((e) => byPath.has(e.path))
    .map((e) => {
      const next = byPath.get(e.path)!;
      if (next.leftKind !== "dir" || next.rightKind !== "dir") return next;
      const status = different.has(next.path) ? "different" : "equal";
      return next.status === status ? next : { ...next, status };
    });
}

const DEFAULT_SHOWN: ReadonlySet<DirectoryCompareStatus> = new Set(["leftOnly", "rightOnly", "different"]);
const ALL_SHOWN: ReadonlySet<DirectoryCompareStatus> = new Set(["leftOnly", "rightOnly", "different", "equal"]);

const join = (root: string, path: string) => `${root.replace(/\/$/, "")}/${path}`;
const directory = (e: DirectoryCompareEntry) => e.leftKind === "dir" || e.rightKind === "dir";
const bothFolders = (e: DirectoryCompareEntry) => e.leftKind === "dir" && e.rightKind === "dir";
const parentOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")));
const nameOf = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const extensionOf = (name: string) => (name.lastIndexOf(".") > 0 ? name.slice(name.lastIndexOf(".")) : "");

/**
 * IDEA's filter: a path matches text it contains (case-insensitively), or a pattern where `*`
 * stands for any text and `?` for one character, anchored at a path segment (`build/*`,
 * `*.java`). `!` excludes what follows; `&` requires several terms and `|` accepts either side.
 */
export function compileFilter(query: string): (path: string) => boolean {
  const alternatives = query
    .split("|")
    .map((group) =>
      group
        .split("&")
        .map((term) => term.trim())
        .filter((term) => term && term !== "!")
        .map((term) => {
          const negate = term.startsWith("!");
          const text = (negate ? term.slice(1) : term).trim().toLocaleLowerCase();
          let test: (path: string) => boolean;
          if (/[*?]/.test(text)) {
            const source = text
              .split("")
              .map((c) => (c === "*" ? ".*" : c === "?" ? "." : c.replace(/[.+^${}()|[\]\\/]/g, "\\$&")))
              .join("");
            const pattern = new RegExp(`^(?:.*/)?${source}$`);
            test = (path) => pattern.test(path);
          } else test = (path) => path.includes(text);
          return (path: string) => test(path) !== negate;
        }),
    )
    .filter((terms) => terms.length);
  if (!alternatives.length) return () => true;
  return (path) => {
    const p = path.toLocaleLowerCase();
    return alternatives.some((terms) => terms.every((term) => term(p)));
  };
}

export function directoryDiff(left: string, right: string, entry: DirectoryCompareEntry): DiffData | null {
  if (directory(entry)) return null;
  const data = compareFilesData(join(left, entry.path), join(right, entry.path));
  const missing = (): DiffSide => ({ type: "text", text: "", label: tx("(does not exist)"), absent: true });
  return {
    ...data,
    title: entry.path,
    left:
      entry.leftKind === "symlink"
        ? { type: "text", text: entry.leftLink ?? "", label: data.left.label ?? join(left, entry.path) }
        : entry.leftKind
          ? data.left
          : missing(),
    right:
      entry.rightKind === "symlink"
        ? { type: "text", text: entry.rightLink ?? "", label: data.right.label ?? join(right, entry.path) }
        : entry.rightKind
          ? data.right
          : missing(),
  };
}

/** A separator naming a folder (one present on both sides heads its group as a selectable `folder` row). */
export type DirectoryRow = { section: string } | { entry: DirectoryCompareEntry; folder?: boolean };

/**
 * The table's rows: entries grouped under a row per folder (files at the top level first). A
 * folder present on both sides heads its group and can be copied as a whole; a folder on one
 * side only is one row, its contents going with it. `shown` filters by status, `query` by path
 * (see {@link compileFilter}; a one-sided folder matches by its contents too).
 */
export function directoryRows(
  entries: readonly DirectoryCompareEntry[],
  shown: ReadonlySet<DirectoryCompareStatus>,
  query: string,
): DirectoryRow[] {
  const filtering = !!query.trim();
  const matches = compileFilter(query);
  const byPath = new Map(entries.map((e) => [e.path, e]));
  const oneSided = new Set(entries.filter((e) => directory(e) && (!e.leftKind || !e.rightKind)).map((e) => e.path));
  // The outermost one-sided folder: the only row shown for its whole subtree.
  const owner = (path: string) => {
    let found: string | null = null;
    for (let p = parentOf(path); p; p = parentOf(p)) if (oneSided.has(p)) found = p;
    return found;
  };
  const matched = new Set<string>();
  if (filtering) for (const e of entries) if (matches(e.path)) matched.add(owner(e.path) ?? e.path);
  const groups = new Map<string, DirectoryCompareEntry[]>();
  for (const e of entries) {
    if (bothFolders(e) || owner(e.path) || !shown.has(e.status) || (filtering && !matched.has(e.path))) continue;
    const parent = parentOf(e.path);
    groups.set(parent, [...(groups.get(parent) ?? []), e]);
  }
  const rows: DirectoryRow[] = [];
  for (const parent of [...groups.keys()].sort()) {
    const folder = byPath.get(parent);
    if (folder && bothFolders(folder)) rows.push({ entry: folder, folder: true });
    else if (parent) rows.push({ section: parent });
    const items = groups.get(parent)!;
    items.sort((a, b) => (nameOf(a.path) < nameOf(b.path) ? -1 : 1));
    for (const entry of items) rows.push({ entry });
  }
  return rows;
}

/** How many entries of each status the table can show (one row per one-sided folder, no folder headings). */
export function statusCounts(entries: readonly DirectoryCompareEntry[]): Record<DirectoryCompareStatus, number> {
  const counts = { leftOnly: 0, rightOnly: 0, different: 0, equal: 0 };
  for (const r of directoryRows(entries, ALL_SHOWN, "")) if ("entry" in r && !r.folder) counts[r.entry.status]++;
  return counts;
}

/**
 * The entries an operation on `selected` covers: each selected row, and for a folder present on
 * both sides the rows below it that are not identical (what a whole-folder operation changes).
 */
export function expandSelection(
  selected: readonly DirectoryCompareEntry[],
  entries: readonly DirectoryCompareEntry[],
): DirectoryCompareEntry[] {
  const rowLevel = directoryRows(entries, ALL_SHOWN, "").flatMap((r) => ("entry" in r && !r.folder ? [r.entry] : []));
  const out = new Map<string, DirectoryCompareEntry>();
  for (const e of selected) {
    out.set(e.path, e);
    if (!bothFolders(e)) continue;
    for (const child of rowLevel)
      if (child.path.startsWith(`${e.path}/`) && child.status !== "equal") out.set(child.path, child);
  }
  return [...out.values()];
}

/**
 * IDEA's "Compare New Files with Each Other": a file only on the left against one only on the
 * right. Two such selected rows are compared; for one, the other side's only new file in the
 * same folder, or the only one there with the same extension.
 */
export function newFilePair(
  selected: readonly DirectoryCompareEntry[],
  entries: readonly DirectoryCompareEntry[],
): { left: string; right: string } | null {
  const leftNew = (e: DirectoryCompareEntry) => e.leftKind === "file" && !e.rightKind;
  const rightNew = (e: DirectoryCompareEntry) => e.rightKind === "file" && !e.leftKind;
  if (selected.length === 2) {
    const l = selected.find(leftNew);
    const r = selected.find(rightNew);
    return l && r ? { left: l.path, right: r.path } : null;
  }
  if (selected.length !== 1) return null;
  const [only] = selected as [DirectoryCompareEntry];
  const fromLeft = leftNew(only);
  if (!fromLeft && !rightNew(only)) return null;
  const others = entries.filter(
    (e) => (fromLeft ? rightNew(e) : leftNew(e)) && parentOf(e.path) === parentOf(only.path),
  );
  const sameExtension = others.filter((e) => extensionOf(nameOf(e.path)) === extensionOf(nameOf(only.path)));
  const other = others.length === 1 ? others[0] : sameExtension.length === 1 ? sameExtension[0] : undefined;
  if (!other) return null;
  return fromLeft ? { left: only.path, right: other.path } : { left: other.path, right: only.path };
}

export function DirectoryCompareEditor({ input }: { input: EditorInput }) {
  const { left, right } = input.data as DirectoryCompareData;
  return (
    <DirectoryCompare
      left={left}
      right={right}
      onPathsChange={(l, r) => {
        // ponytail: reopens as a new tab and closes this one; an in-place input update would keep the tab's position.
        void editorService()
          .openInput(directoryCompareInput(l, r), { focus: true })
          .then(() => editorService().closeInput?.(input.key));
      }}
    />
  );
}

const COLUMNS = {
  left: ["name", "size", "date"],
  right: ["date", "size", "name"],
} as const;
const COLUMN_LABELS = { name: "Name", size: "Size", date: "Date" };

function SideHeaders({ side }: { side: "left" | "right" }) {
  return COLUMNS[side].map((column) => (
    <span key={column} role="columnheader" className={clsx(styles.cell, column !== "name" && styles[column])}>
      <T>{COLUMN_LABELS[column]}</T>
    </span>
  ));
}

function Side({ entry, side, folder }: { entry: DirectoryCompareEntry; side: "left" | "right"; folder?: boolean }) {
  const kind = side === "left" ? entry.leftKind : entry.rightKind;
  const size = side === "left" ? entry.leftSize : entry.rightSize;
  const modified = side === "left" ? entry.leftModified : entry.rightModified;
  const name = folder ? entry.path : nameOf(entry.path);
  const values = {
    name: kind && (
      <>
        <Icon name={kind === "dir" ? "folder" : fileIconName(name)} size={14} />
        <span className={styles.text}>{name}</span>
      </>
    ),
    size: size != null ? formatSize(size) : "",
    // Folders show their name only, as in IDEA: a folder's date says little about its contents.
    date: kind && kind !== "dir" && modified != null ? formatTime(modified) : "",
  };
  const details = kind ? [name, values.size, values.date].filter(Boolean).join(" · ") : undefined;
  return COLUMNS[side].map((column) => (
    <span
      key={column}
      role="gridcell"
      className={clsx(styles.cell, column !== "name" && styles[column])}
      title={column === "name" ? details : undefined}
    >
      {values[column]}
    </span>
  ));
}

/** The status marker, and a button that changes the row's operation (IDEA's "*" column). */
function SyncCell({
  entry,
  action,
  disabled,
  onCycle,
}: {
  entry: DirectoryCompareEntry;
  action: SyncAction;
  disabled: boolean;
  /** A click on the marker: it selects like a click on the row (⇧ extends), then changes the selection's operations. */
  onCycle: (e: PointerModifiers) => void;
}) {
  const t = useTx();
  // Rows left alone keep only the "differ" marker, so a skipped one-sided row shows no arrow.
  const icon = action !== "none" ? SYNC_ICON[action] : entry.status === "different" ? "diff" : null;
  const label = `${t(STATUS[entry.status])}: ${t(SYNC_LABEL[action])}`;
  return (
    <span role="gridcell" className={clsx(styles.cell, styles.marker)}>
      <button
        type="button"
        className={clsx(styles.sync, action !== "none" && styles.planned)}
        aria-label={label}
        title={label}
        tabIndex={-1}
        disabled={disabled}
        // Keep the focus in the table, so Space keeps cycling the selected rows.
        onMouseDown={(e) => {
          e.preventDefault();
          e.currentTarget.closest<HTMLElement>('[tabindex="0"]')?.focus();
        }}
        onClick={(e) => {
          e.stopPropagation();
          onCycle(e);
        }}
        onDoubleClick={(e) => e.stopPropagation()}
      >
        {icon && <Icon name={icon} size={14} />}
      </button>
    </span>
  );
}

/** An editable folder path with a chooser; Enter or leaving the field compares the typed folder. */
function PathField({
  side,
  path,
  disabled,
  onCommit,
}: {
  side: "left" | "right";
  path: string;
  disabled: boolean;
  onCommit: (path: string) => void;
}) {
  const [draft, setDraft] = useState(path);
  const label = side === "left" ? "Left folder" : "Right folder";
  const commit = (next: string) => {
    if (next.trim() && next.trim() !== path) onCommit(next.trim());
  };
  return (
    <span className={styles.path}>
      <Input
        className={styles.pathInput}
        aria-label={label}
        title={path}
        value={draft}
        disabled={disabled}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => commit(draft)}
        onKeyDown={(e) => {
          if (e.key === "Enter") commit(draft);
          else if (e.key === "Escape" && draft !== path) {
            e.stopPropagation();
            setDraft(path);
          }
        }}
      />
      <IconButton
        icon="folder"
        title="Browse…"
        aria-label={side === "left" ? "Choose left folder" : "Choose right folder"}
        size="small"
        disabled={disabled}
        onClick={async () => {
          const picked = await choosePath({ directory: true, title: label, defaultPath: path });
          if (picked) {
            setDraft(picked);
            commit(picked);
          }
        }}
      />
    </span>
  );
}

const rowKey = (r: DirectoryRow) => ("section" in r ? `/${r.section}` : r.entry.path);
const SETTERS: { setter: DirectoryOperationSetter; label: string; action: string }[] = [
  { setter: "copyToRight", label: "Set Copy to Right", action: "diff.dirs.setCopyToRight" },
  { setter: "copyToLeft", label: "Set Copy to Left", action: "diff.dirs.setCopyToLeft" },
  { setter: "delete", label: "Set Delete", action: "diff.dirs.setDelete" },
  { setter: "none", label: "Set Do Nothing", action: "diff.dirs.setDoNothing" },
  { setter: "mirrorToRight", label: "Set Mirror to Right", action: "diff.dirs.setMirrorToRight" },
  { setter: "mirrorToLeft", label: "Set Mirror to Left", action: "diff.dirs.setMirrorToLeft" },
  { setter: "default", label: "Set Default", action: "diff.dirs.setDefault" },
];

type PointerModifiers = { type: string; shiftKey: boolean; metaKey: boolean; ctrlKey: boolean };

interface Selection {
  lead: string | null;
  anchor: string | null;
  /** Keys of the selected rows; `null` when only the lead is selected. */
  keys: ReadonlySet<string> | null;
}

export function DirectoryCompare({
  left,
  right,
  onPathsChange,
}: {
  left: string;
  right: string;
  /** Compares other folders (the tab is replaced); without it the paths are read-only. */
  onPathsChange?: (left: string, right: string) => void;
}) {
  const rowHeight = useRowHeight(22);
  const t = useTx();
  const [entries, setEntries] = useState<DirectoryCompareEntry[]>([]);
  const [selection, setSelection] = useState<Selection>({ lead: null, anchor: null, keys: null });
  const [shown, setShown] = useState<ReadonlySet<DirectoryCompareStatus>>(DEFAULT_SHOWN);
  const [filter, setFilter] = useState("");
  const [mode, setMode] = useState(loadMode);
  const [actions, setActions] = useState<ReadonlyMap<string, SyncAction>>(new Map());
  const [history, setHistory] = useState<ReadonlyArray<ReadonlyMap<string, SyncAction>>>([]);
  const [generation, setGeneration] = useState(0);
  const [busy, setBusy] = useState(true);
  const [operating, setOperating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [operationError, setOperationError] = useState<string | null>(null);
  const [pathError, setPathError] = useState<string | null>(null);
  const [progress, setProgress] = useState<DirectoryCompareProgress | null>(null);
  const [cancelled, setCancelled] = useState(false);
  const cancel = useRef<() => void>(() => {});
  const mounted = useRef(true);
  /** The next scan runs in the background: no progress, and the table and preview stay as they are. */
  const quietScan = useRef(false);
  /** After a synchronisation, the row index to select when the selected row is gone. */
  const reselectAt = useRef<number | null>(null);
  /** Operations carried over from the comparison this one replaced (Swap Sides), applied once scanned. */
  const carried = useRef<ReadonlyArray<readonly [string, string]> | null>(null);
  if (carried.current === null) carried.current = takeHandedOverOperations(left, right);
  /** Archives are compared read-only, like IDEA's `jar://` folders. */
  const readOnly = isArchiveComparisonPath(left) || isArchiveComparisonPath(right);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  useEffect(() => {
    let alive = true;
    let pending = true;
    const quiet = quietScan.current;
    quietScan.current = false;
    const request = nextRequestId();
    const task = {
      id: `directory-compare-${request}`,
      title: tx("Comparing directories"),
      message: null as string | null,
      fraction: null as number | null,
      cancel: () => {
        void commands.cancelRequest(request);
      },
    };
    if (!quiet) {
      cancel.current = task.cancel;
      upsertTask({ ...task, done: false });
    }
    const channel = new Channel<DirectoryCompareProgress>();
    channel.onmessage = (p) => {
      if (!alive || quiet) return;
      setProgress(p);
      task.message = p.path;
      task.fraction = p.total ? p.compared / p.total : null;
      upsertTask({ ...task, done: false });
    };
    void call(commands.fsCompareDirectories(left, right, mode, request, channel))
      .then((rows) => {
        if (!alive) return;
        setEntries(rows);
        if (!quiet) {
          const byPath = new Map(rows.map((e) => [e.path, e]));
          const kept = new Map<string, SyncAction>();
          for (const [path, action] of carried.current ?? []) {
            const e = byPath.get(path);
            if (e && syncChoices(e).includes(action as SyncAction)) kept.set(path, action as SyncAction);
          }
          carried.current = [];
          setActions(kept);
          setHistory([]);
          return;
        }
        // A background scan keeps the operations still set on rows that remain.
        const byPath = new Map(rows.map((e) => [e.path, e]));
        setActions((current) => {
          const kept = new Map<string, SyncAction>();
          for (const [path, action] of current) {
            const e = byPath.get(path);
            if (e && syncChoices(e).includes(action)) kept.set(path, action);
          }
          return kept;
        });
      })
      .catch((e) => {
        if (!alive) return;
        if (isCancelled(e)) setCancelled(true);
        else setError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        pending = false;
        if (!quiet) upsertTask({ ...task, done: true });
        if (alive) setBusy(false);
      });
    return () => {
      alive = false;
      if (pending) task.cancel();
      if (!quiet) upsertTask({ ...task, done: true });
    };
  }, [left, right, mode, generation]);

  const rows = useMemo(() => directoryRows(entries, shown, filter), [entries, shown, filter]);
  const counts = useMemo(() => statusCounts(entries), [entries]);
  const keyed = useMemo(() => rows.map((row) => ({ key: rowKey(row), row })), [rows]);
  const activeIndex = keyed.findIndex((k) => k.key === selection.lead && "entry" in k.row);
  const failed = cancelled || !!error;
  const lead = failed || activeIndex < 0 ? null : (rows[activeIndex] as { entry: DirectoryCompareEntry }).entry;
  const visible = rows.flatMap((r) => ("entry" in r ? [r.entry] : []));
  const selectedEntries = failed
    ? []
    : selection.keys
      ? visible.filter((e) => selection.keys!.has(e.path))
      : lead
        ? [lead]
        : [];
  const idle = !busy && !operating;
  // The preview stays while a synchronisation runs.
  const diff = lead && !busy ? directoryDiff(left, right, lead) : null;
  const preview = diff && diffInput(diff);
  useEffect(() => {
    const at = reselectAt.current;
    if (at === null) return;
    reselectAt.current = null;
    // The synchronised row became identical (hidden) or was deleted: select the row now in its place.
    if (keyed.some((k) => k.key === selection.lead)) return;
    const next = keyed.slice(at).find((k) => "entry" in k.row) ?? keyed.findLast((k) => "entry" in k.row);
    setSelection({ lead: next?.key ?? null, anchor: next?.key ?? null, keys: null });
  }, [keyed, selection.lead]);

  const refresh = (quiet = false) => {
    if (quiet) {
      quietScan.current = true;
      setGeneration((g) => g + 1);
      return;
    }
    setBusy(true);
    setCancelled(false);
    setError(null);
    setProgress(null);
    setGeneration((g) => g + 1);
  };
  const toggle = (status: DirectoryCompareStatus) =>
    setShown((s) => {
      const next = new Set(s);
      if (!next.delete(status)) next.add(status);
      return next;
    });
  const open = (entry: DirectoryCompareEntry) => {
    const data = idle && directoryDiff(left, right, entry);
    if (data) void openVcsDiff(data);
  };
  const nextSelection = (index: number, e: PointerModifiers): Selection => {
    const indexOf = (key: string | null) => keyed.findIndex((k) => k.key === key);
    const next = selectRow(
      keyed,
      { lead: indexOf(selection.lead), anchor: Math.max(0, indexOf(selection.anchor)), keys: selection.keys },
      index,
      rowSelectionMode(e),
      (k) => "section" in k.row,
    );
    return { lead: keyed[next.lead]?.key ?? null, anchor: keyed[next.anchor]?.key ?? null, keys: next.keys };
  };
  const select = (index: number, e: PointerModifiers) => setSelection(nextSelection(index, e));
  const entriesOf = (sel: Selection) =>
    sel.keys ? visible.filter((e) => sel.keys!.has(e.path)) : visible.filter((e) => e.path === sel.lead);

  const changePath = async (side: "left" | "right", path: string) => {
    setPathError(null);
    const next = side === "left" ? { left: path, right } : { left, right: path };
    try {
      // An archive (or a folder inside one) is compared as a folder.
      const archive = isArchiveComparisonPath(path);
      const kind = await call(commands.fsEntryKind(archive ? path.split("!")[0]! : path));
      if (kind !== (archive ? "file" : "dir")) throw new Error(tx`${path} is not a folder`);
      if (next.left === next.right) throw new Error(tx("Choose two different folders"));
      onPathsChange?.(next.left, next.right);
    } catch (e) {
      if (mounted.current) setPathError(e instanceof Error ? e.message : String(e));
    }
  };

  const actionOf = (e: DirectoryCompareEntry) => actions.get(e.path) ?? syncChoices(e)[0]!;
  /** Records a change of operations, undone in turn by Ctrl+Z. */
  const changeActions = (change: (next: Map<string, SyncAction>) => void) => {
    const next = new Map(actions);
    change(next);
    setHistory((h) => [...h.slice(-99), actions]);
    setActions(next);
  };
  /**
   * IDEA's changeOperationForSelection (Space, or a click in the "*" column): every selected row
   * steps to its own next operation; identical rows have none to change.
   */
  const cycle = (targets: readonly DirectoryCompareEntry[]) => {
    if (!idle || readOnly) return;
    const changing = targets.filter((e) => e.status !== "equal");
    if (!changing.length) return;
    changeActions((m) => {
      for (const e of changing) {
        const choices = syncChoices(e);
        m.set(e.path, choices[(choices.indexOf(actionOf(e)) + 1) % choices.length]!);
      }
    });
  };
  /** A click on a row's marker selects as a click on the row would (⇧ / ⌘ / Ctrl too), then cycles the selection. */
  const clickMarker = (index: number, e: PointerModifiers) => {
    if (!idle || readOnly) return;
    const next = nextSelection(index, e);
    setSelection(next);
    cycle(entriesOf(next));
  };
  const setOperation = (setter: DirectoryOperationSetter) => {
    if (!idle || readOnly) return;
    const covered = expandSelection(selectedEntries, entries);
    changeActions((m) => {
      for (const e of covered) {
        // A whole-folder operation goes to the rows below the folder, which keeps its own.
        const target = bothFolders(e) && covered.length > 1 && setter !== "none" && setter !== "default" ? null : e;
        const action = target && operationFor(target, setter);
        if (action) m.set(e.path, action);
      }
    });
  };
  const canSetOperation = (setter: DirectoryOperationSetter) =>
    idle &&
    !readOnly &&
    expandSelection(selectedEntries, entries).some((e) => {
      const action = operationFor(e, setter);
      return action !== null && action !== actionOf(e);
    });
  const undoOperation = () => {
    if (!history.length) return;
    setActions(history[history.length - 1]!);
    setHistory((h) => h.slice(0, -1));
  };

  /** Rows the filters hide that have an operation: Synchronize All, like IDEA's, leaves them alone. */
  const hiddenPending = () => {
    const shownPaths = new Set(visible.map((e) => e.path));
    return directoryRows(entries, ALL_SHOWN, "").filter(
      (r) => "entry" in r && !r.folder && !shownPaths.has(r.entry.path) && actionOf(r.entry) !== "none",
    ).length;
  };
  const synchronize = async (targets: readonly DirectoryCompareEntry[], scope: "selected" | "all" = "selected") => {
    const ops = syncOperations(targets, actionOf);
    if (!ops.length || !idle || readOnly) return;
    const deletes = ops.filter((o) => o.action === "deleteLeft" || o.action === "deleteRight").length;
    const overwrites = ops.filter((o) => o.overwrite).length;
    const count = ops.length;
    const hidden = scope === "all" ? hiddenPending() : 0;
    const risky = warnWhenDelete() && (deletes || overwrites);
    const message = [
      risky
        ? tx`Synchronize ${count} entries? ${deletes} will be deleted and ${overwrites} overwritten.`
        : tx`Synchronize ${count} shown entries?`,
      hidden ? tx`${hidden} entries hidden by the filters keep their operations and are not synchronized.` : "",
    ]
      .filter(Boolean)
      .join(" ");
    if (
      (risky || hidden) &&
      !(await confirmDialog({ title: "Synchronize", message, okLabel: "Synchronize", danger: !!risky }))
    )
      return;
    setOperating(true);
    setOperationError(null);
    const request = nextRequestId();
    const task = {
      id: `directory-sync-${request}`,
      title: tx("Synchronizing directories"),
      message: null as string | null,
      fraction: null as number | null,
      cancel: () => {
        void commands.cancelRequest(request);
      },
    };
    upsertTask({ ...task, done: false });
    const channel = new Channel<DirectorySyncProgress>();
    channel.onmessage = (p) => {
      task.message = p.path;
      task.fraction = p.total ? p.done / p.total : null;
      upsertTask({ ...task, done: false });
    };
    try {
      const notifyDeleted = prepareDeletionNotification();
      const failures = await call(commands.fsSynchronizeDirectories(left, right, ops, request, channel));
      const failed = new Set(failures.map((f) => f.path));
      const created: string[] = [];
      const removed: string[] = [];
      for (const o of ops) {
        if (failed.has(o.path)) continue;
        if (o.action === "copyToLeft") created.push(join(left, o.path));
        else if (o.action === "copyToRight") created.push(join(right, o.path));
        else removed.push(join(o.action === "deleteLeft" ? left : right, o.path));
      }
      if (created.length) notifyFileOperation({ kind: "created", paths: created });
      if (removed.length) notifyDeleted(removed);
      if (created.length || removed.length)
        emitLocalIdeEvent({ type: "fsChanged", created, modified: created, removed });
      if (failures.length && mounted.current)
        setOperationError(failures.map((f) => `${f.path}: ${tx(f.message)}`).join("\n"));
      // Update the rows in place, as IDEA does, rather than scanning again in front of the user.
      const done = ops.filter((o) => !failed.has(o.path));
      if (done.length && mounted.current) {
        const within = (root: string, path: string) => path === root || path.startsWith(`${root}/`);
        reselectAt.current = activeIndex;
        setEntries((current) => applySynchronized(current, done));
        setActions((current) => {
          const kept = new Map(current);
          for (const path of current.keys()) if (done.some((o) => within(o.path, path))) kept.delete(path);
          return kept;
        });
        setHistory([]);
      }
    } catch (e) {
      if (mounted.current && !isCancelled(e)) setOperationError(e instanceof Error ? e.message : String(e));
    } finally {
      upsertTask({ ...task, done: true });
      if (mounted.current) {
        setOperating(false);
        // Sizes and dates of the copies come from disk without disturbing the table.
        refresh(true);
      }
    }
  };
  const selectedTargets = () => expandSelection(selectedEntries, entries);
  const canSynchronize = (scope: "selected" | "all") =>
    idle && !readOnly && (scope === "all" ? visible : selectedTargets()).some((e) => actionOf(e) !== "none");

  /** The file Jump to Source opens: the left one when it exists, else the right one. */
  const sourcePath = (e: DirectoryCompareEntry | null) =>
    !e || directory(e) ? null : e.leftKind ? join(left, e.path) : e.rightKind ? join(right, e.path) : null;
  const jumpToSource = () => {
    const path = sourcePath(lead);
    if (path) void editorService().openFile(path, { focus: true });
  };
  const newFiles = newFilePair(selectedEntries, entries);
  const compareNewFiles = () => {
    if (!newFiles) return;
    const data = compareFilesData(join(left, newFiles.left), join(right, newFiles.right));
    void openVcsDiff({ ...data, title: `${newFiles.left} ↔ ${newFiles.right}` });
  };
  const swapSides = () => {
    if (!onPathsChange || !idle) return;
    // The planned operations follow their rows to the other side.
    const mirrored: Record<SyncAction, SyncAction> = {
      copyToRight: "copyToLeft",
      copyToLeft: "copyToRight",
      deleteLeft: "deleteRight",
      deleteRight: "deleteLeft",
      none: "none",
    };
    handOverOperations(
      right,
      left,
      [...actions].map(([path, action]) => [path, mirrored[action]] as const),
    );
    onPathsChange(right, left);
  };

  // Actions and shortcuts reach the comparison that has (or last had) the focus.
  const latest: DirectoryCompareController = {
    showDiff: () => {
      if (lead) open(lead);
    },
    canShowDiff: () => idle && !!lead && !!directoryDiff(left, right, lead),
    swapSides,
    jumpToSource,
    canJumpToSource: () => !!sourcePath(lead),
    compareNewFiles,
    canCompareNewFiles: () => idle && !!newFiles,
    synchronize: (scope) => void synchronize(scope === "all" ? visible : selectedTargets(), scope),
    canSynchronize,
    setOperation,
    canSetOperation,
    undoOperation,
    canUndoOperation: () => history.length > 0,
  };
  const api = useRef(latest);
  useLayoutEffect(() => {
    api.current = latest;
  });
  const controller = useMemo<DirectoryCompareController>(
    () => ({
      showDiff: () => api.current.showDiff(),
      canShowDiff: () => api.current.canShowDiff(),
      swapSides: () => api.current.swapSides(),
      jumpToSource: () => api.current.jumpToSource(),
      canJumpToSource: () => api.current.canJumpToSource(),
      compareNewFiles: () => api.current.compareNewFiles(),
      canCompareNewFiles: () => api.current.canCompareNewFiles(),
      synchronize: (scope) => api.current.synchronize(scope),
      canSynchronize: (scope) => api.current.canSynchronize(scope),
      setOperation: (setter) => api.current.setOperation(setter),
      canSetOperation: (setter) => api.current.canSetOperation(setter),
      undoOperation: () => api.current.undoOperation(),
      canUndoOperation: () => api.current.canUndoOperation(),
    }),
    [],
  );
  useEffect(
    () => () => {
      if (focusedDirectoryCompare() === controller) {
        setFocusedDirectoryCompare(null);
        setContext("directoryCompareFocus", false);
        setContext("directoryCompareTableFocus", false);
      }
    },
    [controller],
  );

  const contextMenu = (at: { clientX: number; clientY: number }, owner: Element | null) => {
    const items: MenuItem[] = [
      {
        label: "Show Diff",
        icon: "diff",
        shortcut: shortcutLabel("diff.dirs.showDiff"),
        disabled: !latest.canShowDiff(),
        run: latest.showDiff,
      },
      {
        label: "Jump to Source",
        icon: "edit-source",
        shortcut: shortcutLabel("diff.jumpToSource"),
        disabled: !sourcePath(lead),
        run: jumpToSource,
      },
      {
        label: "Compare New Files with Each Other",
        icon: "diff",
        disabled: !newFiles || !idle,
        run: compareNewFiles,
      },
      { kind: "separator" },
      ...SETTERS.map(({ setter, label, action }): MenuItem => ({
        label,
        shortcut: shortcutLabel(action),
        disabled: !canSetOperation(setter),
        run: () => setOperation(setter),
      })),
      { kind: "separator" },
      {
        label: "Synchronize Selected",
        shortcut: shortcutLabel("diff.dirs.synchronizeSelected"),
        disabled: !canSynchronize("selected"),
        run: () => void synchronize(selectedTargets()),
      },
      {
        label: "Warn When Delete",
        checked: warnWhenDelete(),
        run: () => setWarnWhenDelete(!warnWhenDelete()),
      },
      { kind: "separator" },
      {
        label: "Copy Path",
        icon: "copy",
        disabled: !selectedEntries.length,
        run: () =>
          void writeClipboardText(
            selectedEntries.map((s) => (s.leftKind ? join(left, s.path) : join(right, s.path))).join("\n"),
          ),
      },
    ];
    showContextMenu(at, items, { owner });
  };
  const contextMenuRef = useRef(contextMenu);
  useLayoutEffect(() => {
    contextMenuRef.current = contextMenu;
  });

  const table = (
    <div
      className={styles.table}
      role="grid"
      aria-label={t("Compared files")}
      aria-rowcount={rows.length + 1}
      aria-multiselectable
      onFocus={() => setContext("directoryCompareTableFocus", true)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setContext("directoryCompareTableFocus", false);
      }}
      onKeyDown={(e) => {
        // Undo in the table takes back the last change of the operations, as in IDEA.
        if (e.key.toLowerCase() === "z" && hasPrimaryModifier(e) && !e.shiftKey && !e.altKey) {
          if (!history.length) return;
          e.preventDefault();
          undoOperation();
          return;
        }
        if (e.key !== " " || !lead) return;
        e.preventDefault();
        cycle(selectedEntries);
      }}
    >
      <div role="rowgroup">
        <div className={styles.head} role="row" aria-rowindex={1}>
          <SideHeaders side="left" />
          <span role="columnheader" aria-label={t("Status")} />
          <SideHeaders side="right" />
        </div>
      </div>
      <List<DirectoryRow>
        className={styles.list}
        items={rows}
        getKey={rowKey}
        isSection={(r) => "section" in r}
        renderSection={(r) =>
          "section" in r && (
            <span className={styles.section}>
              <Icon name="folder" size={14} />
              <span className={styles.text}>{r.section}</span>
            </span>
          )
        }
        activeIndex={activeIndex}
        onSelect={(i, e) => select(i, e)}
        isSelected={(r) => !!selection.keys?.has(rowKey(r))}
        onActivate={(r, _i, e) => {
          if ("entry" in r && e.type === "keydown") open(r.entry);
        }}
        onContextMenu={(r, i, e) => {
          e.preventDefault();
          // A right-click outside the selection selects that row alone, as in IDEA's tables.
          if (!selection.keys?.has(rowKey(r)) && selection.lead !== rowKey(r))
            select(i, { type: "click", shiftKey: false, metaKey: false, ctrlKey: false });
          // The menu reads the selection of the next render.
          const at = { clientX: e.clientX, clientY: e.clientY };
          const owner = e.currentTarget as Element | null;
          setTimeout(() => contextMenuRef.current(at, owner));
        }}
        rowHeight={rowHeight}
        tableBody={{ headerRows: 1 }}
        empty={
          !busy && !cancelled && !error ? (
            <span className={styles.message} role="status">
              <T>No matching differences</T>
            </span>
          ) : undefined
        }
        renderItem={(r, { index }) =>
          "entry" in r && (
            <div
              role="none"
              className={clsx(styles.row, styles[r.entry.status], r.folder && styles.folder)}
              onDoubleClick={() => open(r.entry)}
            >
              <Side entry={r.entry} side="left" folder={r.folder} />
              <SyncCell
                entry={r.entry}
                action={actionOf(r.entry)}
                disabled={!idle || readOnly}
                onCycle={(e) => clickMarker(index, e)}
              />
              <Side entry={r.entry} side="right" folder={r.folder} />
            </div>
          )
        }
      />
    </div>
  );
  return (
    <div
      className={styles.root}
      onFocusCapture={() => {
        setFocusedDirectoryCompare(controller);
        setContext("directoryCompareFocus", true);
      }}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setContext("directoryCompareFocus", false);
      }}
    >
      <div className={styles.toolbar}>
        <div className={styles.toolbarGroup}>
          <IconButton icon="refresh" title="Refresh" size="small" disabled={!idle} onClick={() => refresh()} />
          <IconButton
            icon="swap-panels"
            title="Swap Sides"
            shortcut={shortcutLabel("diff.swapSides")}
            size="small"
            disabled={!idle || !onPathsChange}
            onClick={swapSides}
          />
          <IconButton
            icon="edit"
            title="Jump to Source"
            shortcut={shortcutLabel("diff.jumpToSource")}
            size="small"
            disabled={!sourcePath(lead)}
            onClick={jumpToSource}
          />
          <IconButton
            icon="diff"
            title="Compare New Files with Each Other"
            shortcut={shortcutLabel("diff.dirs.compareNewFiles")}
            size="small"
            disabled={!idle || !newFiles}
            onClick={compareNewFiles}
          />
          <Select<DirectoryCompareMode>
            className={styles.select}
            value={mode}
            options={COMPARE_MODES}
            disabled={operating}
            title="Compare by"
            aria-label="Compare by"
            onChange={(next) => {
              saveMode(next);
              setMode(next);
              refresh();
            }}
          />
          {FILTERS.map((f) => (
            <IconButton
              key={f.status}
              icon={f.icon}
              title={f.title}
              size="small"
              pressed={shown.has(f.status)}
              onClick={() => toggle(f.status)}
            />
          ))}
        </div>
        <div className={styles.toolbarGroup}>
          <Button
            size="small"
            title={shortcutLabel("diff.dirs.synchronizeSelected")}
            disabled={!canSynchronize("selected")}
            onClick={() => void synchronize(selectedTargets())}
          >
            Synchronize Selected
          </Button>
          <Button
            size="small"
            title={[tx("Runs the operations of every row the filters show"), shortcutLabel("diff.dirs.synchronizeAll")]
              .filter(Boolean)
              .join(" · ")}
            disabled={!canSynchronize("all")}
            onClick={() => void synchronize(visible, "all")}
          >
            Synchronize All
          </Button>
        </div>
        <Input
          className={styles.filter}
          aria-label="Filter by name"
          placeholder="Filter by name"
          title={tx("Text or a pattern such as *.java; ! excludes, & and | combine")}
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />
        {operating && <Spinner size={14} />}
        {busy && (
          <span className={styles.progress} role="status">
            <Spinner size={14} />
            <span className={styles.text}>
              {progress?.total != null
                ? tx`Compared ${progress.compared} of ${progress.total} entries`
                : tx`Scanned ${progress?.scanned ?? 0} entries`}
            </span>
            <Button size="small" onClick={() => cancel.current()}>
              Cancel
            </Button>
          </span>
        )}
      </div>
      <div className={styles.paths}>
        {(["left", "right"] as const).map((side) => (
          <PathField
            key={`${side}:${side === "left" ? left : right}`}
            side={side}
            path={side === "left" ? left : right}
            disabled={!onPathsChange || operating}
            onCommit={(path) => void changePath(side, path)}
          />
        ))}
      </div>
      {pathError && (
        <div className={styles.error} role="alert">
          {tx(pathError)}
        </div>
      )}
      {error && (
        <div className={styles.error} role="alert">
          {tx(error)}
        </div>
      )}
      {operationError && (
        <div className={styles.error} role="alert">
          {tx(operationError)}
        </div>
      )}
      {cancelled && (
        <div className={styles.notice} role="status">
          <T>Comparison cancelled</T>
        </div>
      )}
      {readOnly && (
        <div className={styles.notice}>
          <T>Archives are compared read-only and cannot be synchronized</T>
        </div>
      )}
      <div className={styles.body}>
        <SplitGroup
          orientation="vertical"
          storageKey="openidea.directoryCompare.layout"
          defaultLayout={{ files: 40, preview: 60 }}
        >
          <SplitPanel id="files" minSize="15%" className={styles.panel}>
            {table}
            {!busy && !failed && (
              <div className={styles.summary} role="status">
                {tx`${counts.different} different, ${counts.leftOnly} only on left, ${counts.rightOnly} only on right, ${counts.equal} identical`}
                {selectedEntries.length > 1 && ` · ${tx`${selectedEntries.length} selected`}`}
                {!readOnly && ` · ${tx("Space or a click in the middle column changes the selected rows' operations")}`}
              </div>
            )}
          </SplitPanel>
          <SplitHandle aria-label={t("Preview")} />
          <SplitPanel id="preview" minSize="15%" className={styles.panel}>
            {preview ? (
              <DiffEditor key={preview.key} input={preview} />
            ) : (
              <div className={styles.message}>
                <T>Select a file to compare its contents</T>
              </div>
            )}
          </SplitPanel>
        </SplitGroup>
      </div>
    </div>
  );
}
