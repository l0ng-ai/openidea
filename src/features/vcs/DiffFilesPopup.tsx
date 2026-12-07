/**
 * The files counter's popup of a diff chain ("2/5 files"), as IntelliJ's `GoToChangePopupUtil`:
 * the chain's files grouped by folder, with Expand All / Collapse All and speed search. Picking
 * one shows it in place of the current diff.
 */
import { useMemo, useRef, useState } from "react";
import { tx } from "@/platform/i18n";
import { fileIconName, IconButton, Popup, Tree, type PopupAnchor, type TreeHandle } from "@/ui";
import { diffTitle, type DiffData } from "./diffInput";
import styles from "./DiffEditor.module.css";

export interface ChainNode {
  key: string;
  label: string;
  /** A file of the chain; folders have `children`. */
  data?: DiffData;
  children?: ChainNode[];
}

const dirOf = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")));
const nameOf = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/** The folders the chain's files share: the common parent of all of them. */
function commonDir(paths: readonly string[]): string {
  const dirs = paths.map(dirOf);
  let common = dirs[0] ?? "";
  for (const dir of dirs) while (common && dir !== common && !dir.startsWith(`${common}/`)) common = dirOf(common);
  return common;
}

/**
 * `chain` as IntelliJ's go-to-change tree with directory grouping: one node per folder (its path
 * from the folder all files share, the shared one itself as "."), its files in chain order.
 */
export function chainTree(chain: readonly DiffData[]): ChainNode[] {
  const base = commonDir(chain.map((d) => d.path.replace(/\\/g, "/")));
  const folders = new Map<string, ChainNode>();
  chain.forEach((data, i) => {
    const path = data.path.replace(/\\/g, "/");
    const dir = dirOf(path);
    const label = dir === base ? "." : dir.slice(base ? base.length + 1 : 0);
    let folder = folders.get(dir);
    if (!folder) {
      folder = { key: `dir:${dir}`, label, children: [] };
      folders.set(dir, folder);
    }
    folder.children!.push({ key: `file:${i}`, label: nameOf(path), data });
  });
  return [...folders.values()];
}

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
  const roots = useMemo(() => chainTree(chain), [chain]);
  const folderKeys = useMemo(() => roots.map((r) => r.key), [roots]);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set(folderKeys));
  const tree = useRef<TreeHandle>(null);
  const pick = (node: ChainNode) => {
    if (!node.data) return;
    onClose();
    onPick(node.data);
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
        <IconButton
          icon="expand-all"
          title="Expand All"
          size="small"
          onClick={() => setExpanded(new Set(folderKeys))}
        />
        <IconButton icon="collapse-all" title="Collapse All" size="small" onClick={() => setExpanded(new Set())} />
      </div>
      <Tree<ChainNode>
        handleRef={tree}
        className={styles.filesPopupTree}
        aria-label={tx("Changed files")}
        roots={roots}
        getKey={(n) => n.key}
        getLabel={(n) => n.label}
        getChildren={(n) => n.children}
        isExpandable={(n) => !!n.children}
        getIcon={(n, open) => (n.children ? (open ? "folder-open" : "folder") : fileIconName(n.label, n.data?.path))}
        getTooltip={(n) => (n.data ? diffTitle(n.data) : n.label)}
        expanded={expanded}
        onExpandedChange={(next) => setExpanded(next)}
        defaultSelected={[`file:${current}`]}
        onActivate={(n) => pick(n)}
        speedSearch
        speedSearchMode="filter"
        autoFocus
      />
    </Popup>
  );
}
