/**
 * The files counter's popup of a diff chain ("2/5 files"), as IntelliJ's `GoToChangePopupUtil`:
 * the chain's files under the change-tree group each came from (Staged / Unstaged, a change
 * list), grouped like the Commit tree by repository, module and directory, with its own Group
 * By options, Expand All / Collapse All and speed search. Picking one shows it in place of the
 * current diff.
 */
import { useFileColors } from "@/workbench/fileColors";
import { useMemo, useRef, useState } from "react";
import { create } from "zustand";
import type { FileStatus } from "@/bindings";
import { tx } from "@/platform/i18n";
import { useProject } from "@/platform/project";
import { fileIconName, Icon, IconButton, Popup, Tree, showContextMenu, type PopupAnchor, type TreeHandle } from "@/ui";
import { DEFAULT_LIST_NAME } from "./changelists";
import { chainChangeTree, type ChainFile, type ChangeNode } from "./changes";
import { useChangeModules } from "./changeModules";
import { diffTitle, type DiffData } from "./diffInput";
import { fileCount, KIND_COLOR, rootOf } from "./model";
import { RepoColor } from "./RepoColor";
import { statusOf, useVcs } from "./store";
import styles from "./DiffEditor.module.css";

interface Grouping {
  byDir: boolean;
  byRepo: boolean;
  byModule: boolean;
}

const GROUPING_KEY = "openidea.vcs.diffFilesGrouping";

function readGrouping(): Grouping {
  const fallback = { byDir: true, byRepo: true, byModule: false };
  try {
    const stored = JSON.parse(localStorage.getItem(GROUPING_KEY) ?? "{}") as Record<string, unknown>;
    const flag = (key: keyof Grouping) =>
      typeof stored?.[key] === "boolean" ? (stored[key] as boolean) : fallback[key];
    return { byDir: flag("byDir"), byRepo: flag("byRepo"), byModule: flag("byModule") };
  } catch {
    return fallback;
  }
}

/** The popup's Group By options, kept apart from the Commit tree's as IntelliJ keeps its own. */
const useGrouping = create<Grouping>(readGrouping);

function setGrouping(change: Partial<Grouping>) {
  useGrouping.setState(change);
  try {
    localStorage.setItem(GROUPING_KEY, JSON.stringify(useGrouping.getState()));
  } catch {
    // ignore
  }
}

/** The status a chain file is drawn with: the working status, else read from the diff's sides. */
function chainStatus(data: DiffData): FileStatus {
  // An amended commit's file keeps that commit's change, not the working copy's.
  const known = data.tag && data.tag.group !== "amend" && statusOf(data.path);
  if (known) return { ...known };
  const absent = (side: DiffData["left"]) => side.type === "text" && !!side.absent;
  const kind = absent(data.left) ? "added" : absent(data.right) ? "deleted" : "modified";
  const path = data.path.replace(/\\/g, "/");
  return { path, relPath: path, staged: null, unstaged: kind, renamedFrom: null };
}

const dirOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")));

function commonDir(paths: readonly string[]): string {
  const dirs = paths.map(dirOf);
  let common = dirs[0] ?? "";
  for (const dir of dirs) while (common && dir !== common && !dir.startsWith(`${common}/`)) common = dirOf(common);
  return common;
}

/** `chain` as the popup's tree, and each file node's index in `chain`. */
export function chainTree(
  chain: readonly DiffData[],
  root: string,
  grouping: Grouping,
  repos: readonly string[] = [],
  heads: Parameters<typeof chainChangeTree>[4] = {},
  modules: Parameters<typeof chainChangeTree>[6] = [],
): { roots: ChangeNode[]; indexOf: Map<FileStatus, number> } {
  const files: ChainFile[] = chain.map((data) => ({ status: chainStatus(data), tag: data.tag }));
  const indexOf = new Map(files.map((file, i) => [file.status, i]));
  // Outside the project (or in a window without one) the files hang from the folder they share.
  const paths = chain.map((data) => data.path.replace(/\\/g, "/"));
  const base = root && paths.every((p) => p.startsWith(`${root}/`)) ? root : commonDir(paths);
  // Repository and module rows only when every file is in a repository: a file outside them would
  // get a row named after the project folder.
  const inRepos = paths.every((p) => !!rootOf(p, repos));
  const roots = inRepos
    ? chainChangeTree(files, base, grouping.byDir, repos, heads, grouping.byRepo, modules, grouping.byModule)
    : chainChangeTree(files, base, grouping.byDir);
  // A chain can list one path twice under the same group (a multi-selection of both staging
  // sides): its rows are keyed by their place in the chain.
  const rekey = (nodes: readonly ChangeNode[]) => {
    for (const n of nodes) {
      if (n.type === "file") n.key = `file:${indexOf.get(n.files[0]!)}`;
      else rekey(n.children ?? []);
    }
  };
  rekey(roots);
  return { roots, indexOf };
}

const nodeLabel = (n: ChangeNode) =>
  n.type === "group" && (n.changelist === undefined || n.label === DEFAULT_LIST_NAME) ? tx(n.label) : n.label;

export function DiffFilesPopup({
  chain,
  current,
  anchor,
  onPick,
  onClose,
}: {
  chain: readonly DiffData[];
  current: number;
  anchor: PopupAnchor;
  onPick: (data: DiffData) => void;
  onClose: () => void;
}) {
  const fileColors = useFileColors("navigation");
  const root = useVcs((s) => s.root) ?? useProject.getState().project?.root ?? "";
  const repos = useVcs((s) => s.roots);
  const heads = useVcs((s) => s.heads);
  const modules = useChangeModules();
  const grouping = useGrouping();
  const { roots, indexOf } = useMemo(
    () => chainTree(chain, root, grouping, repos, heads, modules),
    [chain, root, grouping, repos, heads, modules],
  );
  const folderKeys = useMemo(() => {
    const keys: string[] = [];
    const walk = (nodes: readonly ChangeNode[]) => {
      for (const n of nodes) {
        if (n.type === "file") continue;
        keys.push(n.key);
        walk(n.children ?? []);
      }
    };
    walk(roots);
    return keys;
  }, [roots]);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const expanded = useMemo(() => new Set(folderKeys.filter((k) => !collapsed.has(k))), [folderKeys, collapsed]);
  const currentKey = useMemo(() => {
    let key: string | undefined;
    const walk = (nodes: readonly ChangeNode[]) => {
      for (const n of nodes) {
        if (n.type === "file" && n.files[0] && indexOf.get(n.files[0]) === current) key = n.key;
        else walk(n.children ?? []);
      }
    };
    walk(roots);
    return key;
  }, [roots, indexOf, current]);
  const tree = useRef<TreeHandle>(null);
  const pick = (node: ChangeNode) => {
    const index = node.type === "file" && node.files[0] ? indexOf.get(node.files[0]) : undefined;
    const data = index === undefined ? undefined : chain[index];
    if (!data) return;
    onClose();
    onPick(data);
  };
  const viewOptions = (e: React.MouseEvent<HTMLButtonElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    showContextMenu({ x: rect.left, y: rect.bottom + 2 }, [
      { kind: "header", label: "Group By" },
      { label: "Directory", checked: grouping.byDir, run: () => setGrouping({ byDir: !grouping.byDir }) },
      ...(repos.length > 1
        ? [{ label: "Repository", checked: grouping.byRepo, run: () => setGrouping({ byRepo: !grouping.byRepo }) }]
        : []),
      ...(modules.length > 0
        ? [{ label: "Module", checked: grouping.byModule, run: () => setGrouping({ byModule: !grouping.byModule }) }]
        : []),
    ]);
  };
  return (
    <Popup
      open
      anchor={anchor}
      placement="bottom-start"
      onClose={onClose}
      className={styles.filesPopup}
      role="dialog"
      aria-label={tx("Changed files")}
      resizable="both"
      minWidth={280}
      minHeight={160}
    >
      <div className={styles.filesPopupToolbar} role="toolbar" aria-label={tx("Changed files")}>
        <IconButton icon="eye" title="View Options" size="small" aria-haspopup="menu" onClick={viewOptions} />
        <IconButton icon="expand-all" title="Expand All" size="small" onClick={() => setCollapsed(new Set())} />
        <IconButton
          icon="collapse-all"
          title="Collapse All"
          size="small"
          onClick={() => setCollapsed(new Set(folderKeys))}
        />
      </div>
      <Tree<ChangeNode>
        handleRef={tree}
        className={styles.filesPopupTree}
        aria-label={tx("Changed files")}
        roots={roots}
        rowTint={(n) => (n.type !== "group" && n.path ? fileColors?.(n.path, n.type === "dir") : undefined)}
        getKey={(n) => n.key}
        getLabel={nodeLabel}
        getChildren={(n) => (n.type === "file" ? undefined : n.children)}
        isExpandable={(n) => n.type !== "file"}
        renderIcon={(n) =>
          n.repository ? (
            <RepoColor root={n.repository} fallback={<Icon name="folder" size={16} />} />
          ) : n.module ? (
            <Icon name="module" size={16} />
          ) : n.type === "group" ? null : (
            <Icon name={n.type === "dir" ? "folder" : fileIconName(n.label, n.path ?? null)} size={16} />
          )
        }
        getColor={(n) => (n.type === "file" && n.kind ? KIND_COLOR[n.kind] : undefined)}
        getDetail={(n) => (
          <span className={styles.filesPopupDetail}>
            {n.type === "file"
              ? n.detail
              : n.module && n.detail
                ? `${fileCount(n.files.length)} ${n.detail}`
                : fileCount(n.files.length)}
          </span>
        )}
        getTooltip={(n) => {
          const index = n.type === "file" && n.files[0] ? indexOf.get(n.files[0]) : undefined;
          const data = index === undefined ? undefined : chain[index];
          return data ? diffTitle(data) : (n.path ?? nodeLabel(n));
        }}
        expanded={expanded}
        onExpandedChange={(_next, node, isExpanded) =>
          setCollapsed((prev) => {
            const next = new Set(prev);
            if (isExpanded) next.delete(node.key);
            else next.add(node.key);
            return next;
          })
        }
        defaultSelected={currentKey ? [currentKey] : []}
        onActivate={(n) => pick(n)}
        speedSearch
        speedSearchMode="filter"
        autoFocus
      />
    </Popup>
  );
}
