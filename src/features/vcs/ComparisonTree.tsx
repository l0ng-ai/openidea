import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { HighlightedText, Icon, Tree, lazyComponent, showContextMenu, type MenuItem, type TreeHandle } from "@/ui";
import { ChangedFileIcon } from "@/ui/ChangedFileIcon";
import { diffInput, openVcsDiff, withChain, type DiffData } from "./diffInput";
import { useDiffSource } from "./diffSource";
import { dirKeys, type FileTreeNode } from "./fileTree";
import { filesUnder } from "./logChanges";
import styles from "./common.module.css";

const DiffEditor = lazyComponent(() => import("./DiffEditor").then((m) => m.DiffEditor));
const defaultOpenDiff = (diff: DiffData) => void openVcsDiff(diff);

/** `file`'s diff with the tree's other files as its chain, in display order: F7 goes on to the next file (IDEA). */
export function chainedDiff<F>(
  tree: readonly FileTreeNode<F>[],
  file: F,
  diffFor: (entry: F) => DiffData | null,
): DiffData | null {
  const files = filesUnder(tree).filter((f) => diffFor(f));
  const index = files.indexOf(file);
  return index < 0
    ? diffFor(file)
    : withChain(
        files.map((f) => diffFor(f)!),
        index,
      );
}

/** `file`'s node in `nodes`: its key and the keys of the directories above it. */
function fileNodeOf<F>(
  nodes: readonly FileTreeNode<F>[],
  file: F,
  ancestors: string[] = [],
): { key: string; ancestors: string[] } | null {
  for (const node of nodes) {
    if (node.file === file) return { key: node.key, ancestors };
    const found = fileNodeOf(node.children, file, [...ancestors, node.key]);
    if (found) return found;
  }
  return null;
}

/** Shared changes tree and on-demand diff surface for revisions and disk folders. */
export function ComparisonTree<F>({
  tree,
  current,
  onSelect,
  followCurrent = false,
  diffFor,
  filePath,
  fileMenu,
  selectionMenu,
  onSelectFiles,
  renderDetails,
  ariaLabel,
  autoFocus,
  openOnActivate = false,
  getColor,
  onOpen,
  inlineDiff = true,
  openDiff = defaultOpenDiff,
  onShowDiff,
  diffRoot,
}: {
  tree: FileTreeNode<F>[];
  current: F | null;
  onSelect: (entry: F | null) => void;
  /** Select and reveal `current` when it changes outside the tree (the Compare tool window follows the active diff tab). */
  followCurrent?: boolean;
  diffFor: (entry: F) => DiffData | null;
  /** `selection`: the files of the rows the menu acts on, the clicked file included. */
  fileMenu?: (file: F, diff: () => DiffData, selection: F[]) => MenuItem[];
  /** The context menu of a directory row, given the files under the rows it acts on. */
  selectionMenu?: (selection: F[]) => MenuItem[];
  /** Reports the files of the selected rows, those under selected directories included. */
  onSelectFiles?: (selection: F[]) => void;
  /** Where the file is in the working tree, for its icon; null when it isn't there. */
  filePath?: (file: F) => string | null;
  renderDetails: (node: FileTreeNode<F>) => ReactNode;
  ariaLabel: string;
  /** The comparison window's initial focus. */
  autoFocus?: boolean;
  openOnActivate?: boolean;
  getColor?: (entry: F) => string | undefined;
  onOpen?: () => void;
  /** Show the selected file's diff beside the tree; off where there is no room (a sidebar). */
  inlineDiff?: boolean;
  /** With `openOnActivate`: where a double-clicked file's diff opens (default: an editor tab). */
  openDiff?: (diff: DiffData) => void;
  /**
   * Show Diff on the tree's selection, as the owner's Show Diff button does. Without it the
   * file's diff, with the tree's files as its chain, goes to `openDiff`. Show Diff in New
   * Window opens that diff in a diff window either way (the tree is a {@link useDiffSource}).
   */
  onShowDiff?: (file: F) => void;
  /** Include the surrounding tool window's toolbar in the tree's Show Diff context. */
  diffRoot?: RefObject<Element | null>;
}) {
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [expanded, setExpanded] = useState<ReadonlySet<string> | null>(null);
  const [reveal, setReveal] = useState<{ key: string } | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const treeRef = useRef<TreeHandle>(null);
  // The tree already selected this row: revealing it would scroll it to the center, and
  // narrow a multi-selection (Get on several files) to it.
  const isSelected = useEffectEvent((key: string) => selected.has(key));
  useEffect(() => {
    if (!followCurrent || !current) return;
    const follow = (file: F | null) => {
      if (!file) return;
      const found = fileNodeOf(tree, file);
      if (!found || isSelected(found.key)) return;
      setExpanded((prev) => {
        if (prev === null || found.ancestors.every((key) => prev.has(key))) return prev;
        return new Set([...prev, ...found.ancestors]);
      });
      setReveal({ key: found.key });
    };
    follow(current);
  }, [current, tree, followCurrent]);
  // Tree.reveal needs the expanded rows to have rendered.
  useLayoutEffect(() => {
    if (reveal) treeRef.current?.reveal(reveal.key);
  }, [reveal]);
  // The lead file, else the first file under the selected rows, else the tree's first file.
  const pick = (): F | undefined => {
    const all = filesUnder(tree);
    return (current !== null && all.includes(current) ? current : undefined) ?? filesUnder(tree, selected)[0] ?? all[0];
  };
  useDiffSource(diffRoot ?? root, {
    diff: () => {
      const file = pick();
      return file === undefined ? null : chainedDiff(tree, file, diffFor);
    },
    show: () => {
      const file = pick();
      if (file === undefined) return;
      if (onShowDiff) return onShowDiff(file);
      const diff = chainedDiff(tree, file, diffFor);
      if (!diff) return;
      openDiff(diff);
      onOpen?.();
    },
  });
  const data = inlineDiff && current && diffFor(current);
  const input = data ? diffInput(data) : null;
  return (
    <div ref={root} className={`${styles.comparison} ${input ? styles.comparisonWithDiff : ""}`}>
      <Tree<FileTreeNode<F>>
        handleRef={treeRef}
        roots={tree}
        getKey={(n) => n.key}
        getLabel={(n) => n.name}
        getChildren={(n) => (n.file ? undefined : n.children)}
        isExpandable={(n) => !n.file}
        expanded={expanded ?? new Set(dirKeys(tree))}
        onExpandedChange={setExpanded}
        selected={selected}
        onSelectionChange={(sel, lead) => {
          setSelected(sel);
          onSelect(lead?.file ?? lead?.directory ?? null);
          onSelectFiles?.(filesUnder(tree, sel));
        }}
        onContextMenu={
          (fileMenu || selectionMenu) &&
          ((node, sel, event) => {
            // The empty area acts on the tree's selection, like the toolbar.
            const files = filesUnder(tree, node ? sel : selected);
            if (node && !node.file) {
              if (selectionMenu && files.length) showContextMenu(event, selectionMenu(files));
              return;
            }
            const file = node?.file ?? (!node && event.target === event.currentTarget ? current : null);
            if (!file || !fileMenu) return;
            const diff = diffFor(file);
            if (!diff) return;
            showContextMenu(
              event,
              fileMenu(file, () => chainedDiff(tree, file, diffFor) ?? diff, files.length ? files : [file]),
            );
          })
        }
        onActivate={(n) => {
          const entry = n.file ?? n.directory;
          if (!entry) return;
          onSelect(entry);
          const diff = n.file ? chainedDiff(tree, n.file, diffFor) : diffFor(entry);
          if (openOnActivate && diff) {
            openDiff(diff);
            onOpen?.();
          }
        }}
        aria-label={ariaLabel}
        autoFocus={autoFocus}
        className={styles.comparisonTree}
        renderNode={(n, st) => (
          <span className={styles.fileRow} style={{ flex: 1, padding: 0 }}>
            {n.file ? (
              <ChangedFileIcon path={filePath?.(n.file) ?? null} name={n.name} size={14} />
            ) : (
              <Icon name="folder" size={14} />
            )}
            {/* Speed-search matches light up as you type (IDEA's speed search);
                without a query the plain span keeps the row's original DOM. */}
            {st.matches?.length ? (
              <HighlightedText
                className={styles.fileName}
                style={{ color: n.file ? getColor?.(n.file) : undefined }}
                text={n.name}
                indices={st.matches}
                tone="accent"
              />
            ) : (
              <span className={styles.fileName} style={{ color: n.file ? getColor?.(n.file) : undefined }}>
                {n.name}
              </span>
            )}
            {renderDetails(n)}
          </span>
        )}
      />
      {input && (
        <div className={styles.comparisonDiff}>
          <DiffEditor key={input.key} input={input} />
        </div>
      )}
    </div>
  );
}
