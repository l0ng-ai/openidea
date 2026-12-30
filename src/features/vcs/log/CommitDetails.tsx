import type { ChangedFile, Commit, LinkTarget, VcsKind } from "@/bindings";
import { executeAction } from "@/platform/actions";
import { setContext } from "@/platform/context";
import { tx } from "@/platform/i18n";
import { call, commands } from "@/platform/ipc";
import { useWorkflowSettings } from "@/platform/workflowSettings";
import {
  EmptyState,
  Icon,
  IconButton,
  Spinner,
  SplitGroup,
  SplitHandle,
  SplitPanel,
  T,
  Tree,
  fileIconName,
  lazyComponent,
  showContextMenu,
  type MenuItem,
  type TreeHandle,
} from "@/ui";
import { useFilePresentation } from "@/ui/filePresentation";
import { maybeEditorService, menuGroupItems, type EditorInput } from "@/workbench/contributions";
import { useToolWindowLayout } from "@/workbench/toolwindows/store";
import clsx from "clsx";
import {
  useCallback,
  useContext,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from "react";
import { DIFF_KIND, diffInput, onDiffWindowInput } from "../diffInput";
import { useDiffSource } from "../diffSource";
import { buildFileTree, dirKeys, type FileTreeNode } from "../fileTree";
import styles from "../GitLog.module.css";
import {
  canApplySelectedChanges,
  canCreatePatchFromLogChanges,
  canOpenRepositoryVersion,
  absolutePath,
  changesArg,
  changesDiffData,
  filesUnder,
  flatFileNodes,
  historyUpToHere,
  showChangesDiff,
  toLogChanges,
  useLogChanges,
  withLineStats,
  type LogChange,
} from "../logChanges";
import { LogIdContext } from "../logContext";
import { logOptions, useLogOptions, type DiffLocation } from "../logOptions";
import { openLogTab, updateLogOptions, useGitLog } from "../logStore";
import { KIND_COLOR, dirName, fileCount, renameFrom, type EffectiveKind } from "../model";
import { commitKey, commitRepo, type RepoCommit } from "../multiRoot";
import { currentRepo, repoName, useVcsKind } from "../store";
import { CommitMessage } from "./CommitMessage";
import { useDropdownMenu, useReadOnlyLog } from "./logHooks";
import { PANE_STYLE, toggle } from "./shared";

const LogMergePreview = lazyComponent(() => import("../GitMergeDiff").then((m) => m.GitMergeDiff));

const LogDiffPreview = lazyComponent(() => import("../DiffEditor").then((m) => m.DiffEditor));

/** Keyboard moves through several files quickly: preview the one the selection settles on. */
const PREVIEW_DELAY = 120;

/** The last diff shown from a log's commit. Selecting another commit remounts the pane, which moves this diff on. */
let lastLogDiff: { scope: string | null; key: string } | null = null;

const previewedKey = () => maybeEditorService()?.activeInput?.({ previewOnly: true })?.key;

/** Key of the single root node wrapping every changed file (IDEA's changes browser root). */
const CHANGES_ROOT = "changes:root";

function fileNodeAt<F>(nodes: readonly FileTreeNode<F>[], key: string): FileTreeNode<F> | null {
  for (const n of nodes) {
    if (n.key === key) return n.file ? n : null;
    if (!n.file) {
      const hit = fileNodeAt(n.children, key);
      if (hit) return hit;
    }
  }
  return null;
}

/**
 * Copy in the changed files (IntelliJ's `ChangesBrowserNodeCopyProvider`): the text of each
 * selected row as the tree shows it, in the tree's order, one per line. A file is its name, a
 * folder its path below the folder above it.
 */
export function copiedRows<F>(nodes: readonly FileTreeNode<F>[], selected: ReadonlySet<string>): string {
  const lines: string[] = [];
  const walk = (list: readonly FileTreeNode<F>[]) => {
    for (const node of list) {
      if (selected.has(node.key)) lines.push(node.name);
      if (!node.file) walk(node.children);
    }
  };
  walk(nodes);
  return lines.join("\n");
}

/** `nodes` with `prefix` on every key: the same file under two parents of a merge stays two rows. */
function keyPrefixed<F>(nodes: readonly FileTreeNode<F>[], prefix: string): FileTreeNode<F>[] {
  return nodes.map((n) => ({ ...n, key: `${prefix}${n.key}`, children: keyPrefixed(n.children, prefix) }));
}

/** The changed files of the chosen commits, as the details pane lists them. */
export async function loadLogChanges(
  chosen: readonly RepoCommit[],
  opts: {
    kind: VcsKind;
    commitRoot: string | null | undefined;
    readOnly: boolean;
    fromParents: boolean;
    parentIndex: number;
  },
): Promise<LogChange[]> {
  const { kind, commitRoot, readOnly, fromParents, parentIndex } = opts;
  const many = chosen.length > 1;
  if (many || kind === "subversion") {
    const roots = [...new Set(chosen.map(commitRepo))];
    return (
      await Promise.all(
        roots.map(async (repo) => {
          const group = chosen.filter((c) => commitRepo(c) === repo);
          const files = await call(commands.vcsCommitsChanges(repo ?? currentRepo(), group.map((c) => c.id).reverse()));
          return toLogChanges(files, null, repo, readOnly);
        }),
      )
    ).flat();
  }
  const c = chosen[0]!;
  if (c.parents.length > 1) {
    const groups = await Promise.all(
      c.parents.map(async (id) => {
        const files = await call(commands.vcsDiffRevisions(commitRoot ?? currentRepo(), id, c.id));
        return toLogChanges(files, { ...c, parents: [id] }, commitRoot, readOnly);
      }),
    );
    // A merge's combined changes are files changed against every parent.
    const merged = groups[0]!
      .filter((f) => groups.every((group) => group.some((x) => x.path === f.path)))
      .map((f) => ({
        ...f,
        mergeParents: c.parents
          .slice(0, 2)
          .map((rev, i) => ({ rev, path: groups[i]!.find((x) => x.path === f.path)?.oldPath ?? f.path })),
      }));
    if (!fromParents) return merged;
    // IDEA's Show Changes to Parents: the merge's own changes, then "Changes to <parent>" for each parent.
    return [
      ...merged,
      ...groups.flatMap((files, index) =>
        parentIndex < 0 || parentIndex === index ? files.map((f) => ({ ...f, group: c.parents[index]! })) : [],
      ),
    ];
  }
  const files = await call(commands.vcsCommitFiles(commitRoot ?? currentRepo(), c.id));
  return toLogChanges(files, c, commitRoot, readOnly);
}

/** Where the diff preview shows. The modal commit interface keeps diffs out of editor tabs (#1863): the "Editor" preview shows beside the changes instead. */
export function useDiffLocation(fileHistory = false): DiffLocation {
  const saved = useLogOptions((s) => (fileHistory ? s.historyDiffLocation : s.diffLocation));
  const modal = useWorkflowSettings((s) => !s.vcs.commit.nonModal);
  return modal && saved === "editor" ? "right" : saved;
}

/** The diff of one changed file, as the embedded preview shows it. */
export function ChangePreview({ change }: { change: LogChange | undefined }) {
  if (!change)
    return (
      <EmptyState>
        <T>Select a file to preview its changes</T>
      </EmptyState>
    );
  if (change.mergeParents?.length === 2 && change.after)
    return (
      <LogMergePreview
        input={{
          kind: "git-merge-diff",
          key: `git-merge-diff:${change.repo}:${change.after}:${change.path}`,
          data: { repo: change.repo, revision: change.after, path: change.path, parents: change.mergeParents },
        }}
      />
    );
  return <LogDiffPreview key={diffInput(change.diff).key} input={diffInput(change.diff)} />;
}

/**
 * The selected commits' changes: one commit's files against its first parent, or, for several
 * (IDEA), their combined changes with every selected commit listed below.
 */
export function CommitDetails({ commits, fileHistory = false }: { commits: Commit[]; fileHistory?: boolean }) {
  const scope = useContext(LogIdContext);
  const [menuBelow, dropdown] = useDropdownMenu();
  const shown = useGitLog((s) => s.shownLog);
  const active = !scope || scope === shown;
  const readOnly = useReadOnlyLog();
  const selected = useGitLog((s) => s.selected);
  const selection = useGitLog((s) => s.selection);
  // Newest first (log order).
  const chosen = useMemo(() => {
    const ids = new Set(selection);
    return commits.filter((c) => ids.has(commitKey(c)));
  }, [commits, selection]);
  const commit = selected ? commits.find((c) => commitKey(c) === selected) : undefined;
  const many = chosen.length > 1;
  const idsKey = chosen.map(commitKey).join(" ");
  const commitRoot = commit ? commitRepo(commit) : null;
  const kind = useVcsKind(commitRoot);
  const [result, setResult] = useState<{
    key: string;
    files: LogChange[] | null;
    error: string | null;
  } | null>(null);
  const [expanded, setExpanded] = useState<Set<string> | null>(null);
  const [parentIndex, setParentIndex] = useState(-1);
  const fromParents = useLogOptions((s) => s.changesFromParents);
  const onlyAffected = useLogOptions((s) => s.showOnlyAffected);
  const preview = useLogOptions((s) => s.diffPreview);
  const locationKey = fileHistory ? "historyDiffLocation" : "diffLocation";
  const savedLocation = useLogOptions((s) => s[locationKey]);
  const diffLocation = useDiffLocation(fileHistory);
  const showLineStats = useLogOptions((s) => s.showLineStats);
  const filters = useGitLog((s) => s.filters);
  const filesKey = JSON.stringify([idsKey, fromParents, parentIndex, commitRoot, kind, showLineStats]);
  const files = result?.key === filesKey ? result.files : null;
  const error = result?.key === filesKey ? result.error : null;

  useEffect(() => {
    if (!idsKey) return;
    let alive = true;
    const load = loadLogChanges(chosen, { kind, commitRoot, readOnly, fromParents, parentIndex });
    load
      .then((files) => (showLineStats ? withLineStats(files).catch(() => files) : files))
      .then((files) => alive && setResult({ key: filesKey, files, error: null }))
      .catch(
        (e) => alive && setResult({ key: filesKey, files: null, error: e instanceof Error ? e.message : String(e) }),
      );
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [idsKey, fromParents, parentIndex, commitRoot, filesKey, kind, many, readOnly, showLineStats]);

  const groupByDirectory = useLogOptions((s) => s.groupByDirectory);
  const [selectedKeys, setSelectedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const treeRef = useRef<TreeHandle>(null);
  const [diffToReveal, setDiffToReveal] = useState<{ key: string } | null>(null);
  const syncingDiff = useRef(false);
  const affectedPaths = filters.paths?.length ? filters.paths : filters.path;
  const changes = useMemo(() => {
    const changes = files ?? [];
    if (!onlyAffected || !affectedPaths) return changes;
    const paths = typeof affectedPaths === "string" ? [affectedPaths] : affectedPaths;
    // A selection entirely before a rename can contain only the file's earlier name.
    const historyPaths = new Set<string>();
    for (const revision of chosen) {
      if (revision.historyPath) historyPaths.add(absolutePath(revision.historyPath, commitRepo(revision)));
    }
    return changes.filter((c) => {
      const matches = (rel: string) => {
        const abs = absolutePath(rel, c.repo);
        return historyPaths.has(abs) || paths.some((p) => abs === p || abs.startsWith(`${p}/`));
      };
      return matches(c.path) || (c.oldPath != null && matches(c.oldPath));
    });
  }, [files, chosen, affectedPaths, onlyAffected]);
  const lineTotals = useMemo(() => {
    if (!showLineStats || !changes.length) return null;
    if (changes.some((f) => f.added === undefined || f.removed === undefined)) return null;
    return changes.reduce((sum, f) => ({ added: sum.added + f.added!, removed: sum.removed + f.removed! }), {
      added: 0,
      removed: 0,
    });
  }, [changes, showLineStats]);
  const multipleRoots = new Set(chosen.map(commitRepo)).size > 1;
  const changeTreePath = useCallback(
    (f: LogChange) => `${multipleRoots ? `${repoName(f.repo ?? "")}/` : ""}${f.path}`,
    [multipleRoots],
  );
  const tree = useMemo(() => {
    const build = (files: readonly LogChange[]) =>
      groupByDirectory ? buildFileTree(files, changeTreePath) : flatFileNodes(files, changeTreePath);
    const parents = [...new Set(changes.flatMap((f) => (f.group ? [f.group] : [])))];
    // A merge with Show Changes to Parents (IDEA): its own changes, then a node per parent.
    const own = changes.filter((f) => !f.group);
    const ownNodes: FileTreeNode<LogChange>[] = own.length
      ? build(own)
      : parents.length
        ? [{ key: "merge:none", name: tx("No merge conflicts"), file: null, children: [], count: 0 }]
        : [];
    const built: FileTreeNode<LogChange>[] = [
      ...ownNodes,
      ...parents.map((id): FileTreeNode<LogChange> => {
        const children = keyPrefixed(build(changes.filter((f) => f.group === id)), `parent:${id}:`);
        const summary = commit && commits.find((p) => p.id === id && commitRepo(p) === commitRoot)?.summary;
        const parent = summary ? `${id.slice(0, 8)} ${summary}` : id.slice(0, 8);
        return {
          key: `parent:${id}`,
          name: tx`Changes to ${parent}`,
          file: null,
          children,
          count: children.reduce((n, c) => n + c.count, 0),
        };
      }),
    ];
    const total = built.reduce((n, c) => n + c.count, 0);
    const stats = nodeLineCount({ key: CHANGES_ROOT, name: "", file: null, children: built, count: total });
    // One root node carries the total (IDEA's changes browser): selecting it selects everything.
    return [{ key: CHANGES_ROOT, name: fileCount(total), file: null, children: built, count: total, stats }];
  }, [changes, groupByDirectory, changeTreePath, commits, commit, commitRoot]);
  const allDirs = useMemo(() => dirKeys(tree), [tree]);
  const ordered = useMemo(() => filesUnder(tree), [tree]);
  const chosenChanges = useMemo(() => filesUnder(tree, selectedKeys), [tree, selectedKeys]);

  // Selection updates an open preview. Double-click, Enter and Show Diff open it.
  const previewTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(previewTimer.current), [active, diffLocation, ordered, preview]);
  const previewSelection = (sel: ReadonlySet<string>) => {
    clearTimeout(previewTimer.current);
    if (!active || !preview || diffLocation !== "editor" || syncingDiff.current || sel.size !== 1) return;
    const editor = maybeEditorService();
    const shown = editor?.activeInput?.({ previewOnly: true });
    if (shown?.kind !== DIFF_KIND || !ordered.some((c) => diffInput(c.diff).key === shown.key)) return;
    const file = fileNodeAt(tree, [...sel][0]!)?.file;
    if (!file || diffInput(file.diff).key === shown.key) return;
    previewInstead(shown.key, file);
  };
  const previewInstead = (shownKey: string, file: LogChange) => {
    previewTimer.current = setTimeout(() => {
      if (useToolWindowLayout.getState().maximized || previewedKey() !== shownKey) return;
      void showChangesDiff([file], true, ordered).then(
        () => {
          // A merge's diff is not a DIFF_KIND input: note it here for the next commit.
          const key = previewedKey();
          if (key && key !== shownKey) lastLogDiff = { scope, key };
        },
        () => undefined,
      );
    }, PREVIEW_DELAY);
  };

  // Follow only this pane's exact diff (path AND revisions), in an editor tab or a diff window;
  // another commit or Compare with Local must not move its selection. Never take focus from F7.
  const isOnlySelected = useEffectEvent((key: string) => selectedKeys.size === 1 && selectedKeys.has(key));
  useEffect(() => {
    if (!active) return;
    const editor = maybeEditorService();
    const followDiff = (input: EditorInput | null) => {
      if (input?.kind !== DIFF_KIND) return;
      const change = ordered.find((c) => diffInput(c.diff).key === input.key);
      if (!change) return;
      lastLogDiff = { scope, key: input.key };
      clearTimeout(previewTimer.current);
      const rel = changeTreePath(change);
      const key = `f:${rel}`;
      // The tree already selected this row. Revealing it would scroll it to the center.
      if (isOnlySelected(key)) return;
      setExpanded((current) => {
        const next = new Set(current ?? allDirs);
        for (const key of allDirs) if (rel.startsWith(key.slice(2) + "/")) next.add(key);
        return next;
      });
      setDiffToReveal({ key });
    };
    followDiff(editor?.activeInput?.() ?? null);
    const offWindow = onDiffWindowInput(followDiff);
    const offEditor = editor?.onActiveInputChange?.(followDiff);
    return () => {
      offWindow();
      offEditor?.();
    };
  }, [active, ordered, allDirs, changeTreePath, scope]);

  const revealFile = useGitLog((s) => s.revealFile);
  // The preview tab still shows the previous selection's diff: move it on to the first file of this
  // one, or close it when there is none.
  const followCommit = useEffectEvent(() => {
    if (!files || !active || !preview || fileHistory || diffLocation !== "editor") return;
    const shownKey = previewedKey();
    if (!shownKey || lastLogDiff?.scope !== scope || lastLogDiff.key !== shownKey) return;
    const first = ordered[0];
    if (!first) {
      previewTimer.current = setTimeout(() => {
        if (previewedKey() === shownKey) void maybeEditorService()?.closeInput?.(shownKey);
      }, PREVIEW_DELAY);
    } else if (!revealFile && !ordered.some((c) => diffInput(c.diff).key === shownKey)) previewInstead(shownKey, first);
  });
  useEffect(() => followCommit(), [ordered]);

  // Tree.reveal needs the expanded rows to have rendered. Suppress the reverse
  // preview update so it cannot reopen the diff and lose its requested chunk.
  useLayoutEffect(() => {
    if (!diffToReveal) return;
    syncingDiff.current = true;
    treeRef.current?.reveal(diffToReveal.key);
    syncingDiff.current = false;
  }, [diffToReveal]);

  // A blame click navigates to the commit and preselects the annotated file, as IDEA's
  // changes browser does. Consume the request once this commit's files are in.
  const consumeRevealFile = useEffectEvent((path: string) => {
    const hit = (files ?? []).find(
      (f) =>
        absolutePath(f.path, f.repo ?? commitRoot ?? undefined) === path ||
        (f.oldPath != null && absolutePath(f.oldPath, f.repo ?? commitRoot ?? undefined) === path),
    );
    useGitLog.setState({ revealFile: null });
    if (!hit) return;
    const rel = changeTreePath(hit);
    const key = `f:${rel}`;
    const sel = new Set([key]);
    setSelectedKeys(sel);
    // Mirror a user click: selection previews the file (and reveals it below).
    previewSelection(sel);
    setExpanded((current) => {
      const next = new Set(current ?? allDirs);
      for (const dir of allDirs) if (rel.startsWith(dir.slice(2) + "/")) next.add(dir);
      return next;
    });
    setDiffToReveal({ key });
  });
  useEffect(() => {
    if (!active || !files || !revealFile || revealFile.id !== selected) return;
    consumeRevealFile(revealFile.path);
  }, [active, files, revealFile, selected]);

  useEffect(() => {
    if (!active) return;
    useLogChanges.setState({ commits: chosen, all: ordered, selected: chosenChanges });
  }, [chosen, ordered, chosenChanges, active]);
  useEffect(
    () => () => {
      if (!scope || useGitLog.getState().shownLog === scope)
        useLogChanges.setState({ commits: [], all: [], selected: [] });
    },
    [scope],
  );
  useEffect(() => () => setContext("vcsLogChangesFocus", false), []);
  // Show Diff in New Window (and Show Diff, whatever key runs it) diffs the selected changes.
  const filesPane = useRef<HTMLDivElement>(null);
  useDiffSource(filesPane, {
    diff: () => changesDiffData(changesArg(undefined)),
    show: () => void executeAction("vcs.log.changes.showDiff"),
  });

  if (!commit)
    return (
      <div className={styles.details}>
        <EmptyState>
          <T>Select a commit to view changes</T>
        </EmptyState>
      </div>
    );

  const openViewOptions = (e: ReactMouseEvent<HTMLElement>) =>
    menuBelow(e, [
      { kind: "header", label: "Group By" },
      { kind: "action", action: "vcs.log.changes.groupByDirectory" },
      { kind: "separator" },
      { kind: "header", label: "Show" },
      toggle("Show lines added and deleted", logOptions(), "showLineStats"),
      toggle("Show Changes from Parents", logOptions(), "changesFromParents"),
      { kind: "separator" },
      { kind: "header", label: "Layout" },
      { kind: "action", action: "vcs.log.changes.diffPreview" },
      {
        label: "Diff Preview Location",
        submenu: (["editor", "right", "bottom"] as const).map((location) => ({
          label: location === "editor" ? "Editor" : location === "right" ? "Right" : "Bottom",
          checked: savedLocation === location,
          run: () => updateLogOptions({ [locationKey]: location }),
        })),
      },
    ]);

  const onFileMenu = (node: FileTreeNode<LogChange> | null, sel: ReadonlySet<string>, e: ReactMouseEvent) => {
    if (!node) return;
    const target = sel.has(node.key) ? filesUnder(tree, sel) : filesUnder([node]);
    if (!target.length) return;
    e.preventDefault();
    const source =
      !readOnly && chosen.length === 1 && commit.parents.length <= 1 && files
        ? { commit, total: files.length }
        : undefined;
    showContextMenu(e, changesMenu(target, source));
  };

  const messagePanel = (
    <SplitPanel id="message" style={PANE_STYLE} minSize={fileHistory ? "30%" : "60px"}>
      <div
        className={clsx(styles.messageBox, fileHistory && styles.historyMessageBox)}
        role={fileHistory ? "region" : undefined}
        aria-label={fileHistory ? tx("Commit message") : undefined}
      >
        {many ? (
          chosen.map((c) => <CommitMessage key={commitKey(c)} commit={c} compact />)
        ) : (
          <CommitMessage commit={commit} />
        )}
      </div>
    </SplitPanel>
  );
  const details = (
    <SplitGroup
      orientation={fileHistory ? "horizontal" : "vertical"}
      id={fileHistory ? "git-file-history-details" : "git-log-details"}
      storageKey={fileHistory ? "openidea.vcs.fileHistoryDetailsSplit" : "openidea.vcs.logDetailsSplit"}
    >
      {fileHistory && (
        <>
          {messagePanel}
          <SplitHandle />
        </>
      )}
      <SplitPanel
        id="files"
        style={PANE_STYLE}
        defaultSize={fileHistory ? "32%" : "60%"}
        minSize={fileHistory ? "25%" : "60px"}
      >
        <div
          ref={filesPane}
          className={styles.filesPane}
          onFocusCapture={() => setContext("vcsLogChangesFocus", true)}
          onBlurCapture={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setContext("vcsLogChangesFocus", false);
          }}
          onCopy={(e) => {
            // Ctrl/⌘C in the tree; text selected elsewhere in the pane copies as text.
            if (!(e.target instanceof Element) || !e.target.closest('[role="tree"]')) return;
            const text = copiedRows(tree, selectedKeys);
            if (!text) return;
            e.preventDefault();
            e.clipboardData.setData("text/plain", text);
          }}
        >
          <div className={styles.detailsBar} role="toolbar" aria-label={tx("Changed files")}>
            <IconButton
              icon="diff"
              size="small"
              title="Show Diff"
              action="vcs.log.changes.showDiff"
              actionArg={chosenChanges}
              disabled={!chosenChanges.length}
            />
            <IconButton
              icon="patch"
              size="small"
              title="Create Patch…"
              action="vcs.log.changes.createPatch"
              actionArg={chosenChanges}
              disabled={!canCreatePatchFromLogChanges(chosenChanges)}
            />
            <IconButton
              icon="copy"
              size="small"
              title="Copy as Patch to Clipboard"
              action="vcs.log.changes.copyPatch"
              actionArg={chosenChanges}
              disabled={!canCreatePatchFromLogChanges(chosenChanges)}
            />
            <IconButton
              icon="revert"
              size="small"
              title="Revert Selected Changes"
              action="vcs.log.changes.revert"
              actionArg={chosenChanges}
              disabled={readOnly || !chosenChanges.length || new Set(chosenChanges.map((c) => c.repo)).size > 1}
            />
            {affectedPaths && (
              <IconButton icon="folder" action="vcs.log.changes.showOnlyAffected" size="small" pressed={onlyAffected} />
            )}
            <IconButton icon="eye" title="View Options" size="small" aria-haspopup="menu" onClick={openViewOptions} />
            {!many && fromParents && commit.parents.length > 1 && (
              <button
                type="button"
                className={styles.filterMain}
                onClick={(e) =>
                  menuBelow(e, [
                    { label: tx("All Parents"), checked: parentIndex < 0, run: () => setParentIndex(-1) },
                    ...commit.parents.map((id, index) => ({
                      label: `${tx("Parent")} ${index + 1}: ${id.slice(0, 8)}`,
                      checked: index === parentIndex,
                      run: () => setParentIndex(index),
                    })),
                  ])
                }
              >
                {parentIndex < 0 ? tx("All Parents") : `${tx("Parent")} ${parentIndex + 1}`}
              </button>
            )}
            {many && <span className={styles.detailsCount}>{tx`in ${chosen.length} commits`}</span>}
            {lineTotals && <LineStats added={lineTotals.added} removed={lineTotals.removed} />}
            <span className={styles.grow} />
            <IconButton
              icon="maximize"
              title="Maximize Commit Message"
              size="small"
              action="vcs.log.maximizeCommitMessage"
              actionArg={chosen}
              disabled={!chosen.length}
            />
            <IconButton
              icon="expand-all"
              title="Expand All"
              size="small"
              disabled={!allDirs.length}
              onClick={() => setExpanded(new Set(allDirs))}
            />
            <IconButton
              icon="collapse-all"
              title="Collapse All"
              size="small"
              disabled={!allDirs.length}
              onClick={() => setExpanded(new Set())}
            />
          </div>
          {error && <div className={styles.message}>{error}</div>}
          {!files && !error && (
            <div className={styles.message}>
              <Spinner size={12} />
            </div>
          )}
          {files && (
            <Tree<FileTreeNode<LogChange>>
              handleRef={treeRef}
              roots={tree}
              getKey={(n) => n.key}
              getLabel={(n) => n.name}
              getChildren={(n) => (n.file ? undefined : n.children)}
              isExpandable={(n) => !n.file}
              expanded={expanded ?? new Set(allDirs)}
              onExpandedChange={(next) => setExpanded(next)}
              selected={selectedKeys}
              onSelectionChange={(sel) => {
                setSelectedKeys(sel);
                previewSelection(sel);
              }}
              renderNode={(n) => <ChangedFileRow node={n} flat={!groupByDirectory} />}
              onActivate={(n) => {
                clearTimeout(previewTimer.current);
                if (n.file) void showChangesDiff([n.file]);
              }}
              onJumpToSource={(n, sel) => {
                const files = sel.has(n.key) ? filesUnder(tree, sel) : filesUnder([n]);
                void executeAction("vcs.log.changes.jumpToSource", files);
              }}
              onContextMenu={onFileMenu}
              aria-label="Changed files"
              className={styles.fileTree}
            />
          )}
        </div>
      </SplitPanel>
      {!fileHistory && (
        <>
          <SplitHandle />
          {messagePanel}
        </>
      )}
    </SplitGroup>
  );
  // File history shows its file's diff beside the whole history instead (FileHistoryDiffPreview).
  const embedded = preview && diffLocation !== "editor" && !fileHistory;
  const selectedChange = chosenChanges.length === 1 ? chosenChanges[0] : undefined;
  return (
    <div className={styles.details}>
      {dropdown}
      {embedded ? (
        <SplitGroup
          orientation={diffLocation === "right" ? "horizontal" : "vertical"}
          id={`git-${fileHistory ? "file-history" : "log"}-preview-${diffLocation}`}
          storageKey={`openidea.vcs.${fileHistory ? "fileHistory" : "log"}PreviewSplit.${diffLocation}`}
        >
          <SplitPanel id="changes" style={PANE_STYLE} defaultSize="55%" minSize="20%">
            {details}
          </SplitPanel>
          <SplitHandle />
          <SplitPanel id="preview" style={PANE_STYLE} minSize="20%">
            <ChangePreview change={selectedChange} />
          </SplitPanel>
        </SplitGroup>
      ) : (
        details
      )}
    </div>
  );
}

/** IDEA's changes browser context menu in the Git Log; `changes` = the files it acts on. */
export function changesMenu(changes: LogChange[], source?: { commit: Commit; total: number }): MenuItem[] {
  const one = changes.length === 1 ? changes[0]! : null;
  const edit = source ? { arg: { commit: source.commit, changes }, disabled: changes.length >= source.total } : null;
  // A file listed more than once (against each parent of a merge) is offered once.
  const byPath = new Map<string, string | null>();
  for (const change of changes) {
    const path = absolutePath(change.path, change.repo ?? undefined);
    if (!byPath.has(path)) byPath.set(path, change.after);
  }
  const revisions = [...byPath].map(([path, revision]) => ({ path, revision }));
  const paths = revisions.filter((file) => file.revision !== null).map((file) => file.path);
  const contributed = paths.length ? menuGroupItems("gitLogChanges", { paths, revisions }) : [];
  return [
    { kind: "action", action: "vcs.log.changes.showDiff", arg: changes },
    { kind: "action", action: "vcs.log.changes.compareWithLocal", arg: changes, disabled: !one?.after || one.readOnly },
    {
      kind: "action",
      action: "vcs.log.changes.compareBeforeWithLocal",
      arg: changes,
      disabled: !one?.before || one.readOnly,
    },
    { kind: "separator" },
    {
      kind: "action",
      action: "vcs.log.changes.jumpToSource",
      arg: changes,
      disabled: !changes.some((c) => c.after && !c.readOnly),
    },
    {
      kind: "action",
      action: "vcs.log.changes.openRepositoryVersion",
      arg: changes,
      disabled: !canOpenRepositoryVersion(changes),
    },
    { kind: "separator" },
    {
      kind: "action",
      action: "vcs.log.changes.createPatch",
      arg: changes,
      disabled: !canCreatePatchFromLogChanges(changes),
    },
    {
      kind: "action",
      action: "vcs.log.changes.copyPatch",
      arg: changes,
      disabled: !canCreatePatchFromLogChanges(changes),
    },
    { kind: "separator" },
    {
      kind: "action",
      action: "vcs.log.changes.apply",
      arg: changes,
      disabled: !canApplySelectedChanges(changes),
    },
    {
      kind: "action",
      action: "vcs.log.changes.revert",
      arg: changes,
      disabled: changes.some((c) => c.readOnly) || new Set(changes.map((c) => c.repo)).size > 1,
    },
    {
      kind: "action",
      action: "vcs.log.changes.getFromRevision",
      arg: changes,
      disabled: changes.some((c) => c.readOnly),
    },
    ...(edit
      ? ([
          { kind: "action", action: "vcs.log.changes.extract", ...edit },
          { kind: "action", action: "vcs.log.changes.drop", ...edit },
        ] satisfies MenuItem[])
      : []),
    { kind: "separator" },
    ...(one?.readOnly
      ? [{ label: "Show History for File", run: () => openLogTab("history", absolutePath(one.path, one.repo)) }]
      : [
          {
            kind: "action",
            action: "vcs.showHistory",
            arg: one ? absolutePath(one.path, one.repo) : undefined,
            disabled: !one?.after,
          } satisfies MenuItem,
        ]),
    {
      kind: "action",
      action: "vcs.log.changes.showHistoryUpToHere",
      arg: changes,
      disabled: !historyUpToHere(changes),
    },
    ...(contributed.length ? [{ kind: "separator" as const }, ...contributed] : []),
  ];
}

function lineCount(file: ChangedFile | LogChange): { added: number; removed: number } | null {
  if (!("added" in file) || typeof file.added !== "number" || typeof file.removed !== "number") return null;
  return { added: file.added, removed: file.removed };
}

/** Sum of a directory once every file under it has counts; otherwise the row stays without them. */
function nodeLineCount(node: FileTreeNode<ChangedFile | LogChange>): { added: number; removed: number } | null {
  if (node.file) return lineCount(node.file);
  let added = 0;
  let removed = 0;
  for (const child of node.children) {
    const count = nodeLineCount(child);
    if (!count) return null;
    added += count.added;
    removed += count.removed;
  }
  return node.children.length ? { added, removed } : null;
}

function LineStats({ added, removed }: { added: number; removed: number }) {
  return (
    <span className={styles.lineStats}>
      <span className={styles.lineAdded} aria-label={added === 1 ? tx`${added} line added` : tx`${added} lines added`}>
        +{added}
      </span>
      <span
        className={styles.lineRemoved}
        aria-label={removed === 1 ? tx`${removed} line deleted` : tx`${removed} lines deleted`}
      >
        −{removed}
      </span>
    </span>
  );
}

function ChangedFileRow({ node, flat = false }: { node: FileTreeNode<ChangedFile | LogChange>; flat?: boolean }) {
  const stats = nodeLineCount(node);
  // The changes root: IDEA's root node with the total (its own line stats come pre-aggregated).
  if (node.key === CHANGES_ROOT)
    return (
      <span className={styles.fileRow}>
        <span className={styles.fileName}>{node.name}</span>
        {node.stats && <LineStats added={node.stats.added} removed={node.stats.removed} />}
      </span>
    );
  // A merge's "No merge conflicts" and "Changes to <parent>" nodes are labels, not folders (IDEA's tag nodes).
  if (node.key === "merge:none") return <span className={clsx(styles.fileRow, styles.fileDir)}>{node.name}</span>;
  if (!node.file && node.key.startsWith("parent:") && !node.key.slice("parent:".length).includes(":"))
    return (
      <span className={styles.fileRow}>
        <span className={styles.fileName}>{node.name}</span>
        <span className={styles.fileDir}>{fileCount(node.count)}</span>
        {stats && <LineStats added={stats.added} removed={stats.removed} />}
      </span>
    );
  if (!node.file)
    return (
      <span className={styles.fileRow}>
        <Icon name="folder" size={16} className={styles.fileIcon} />
        <span className={styles.fileName}>{node.name}</span>
        <span className={styles.fileDir}>{fileCount(node.count)}</span>
        {stats && <LineStats added={stats.added} removed={stats.removed} />}
      </span>
    );
  const f = node.file;
  const kind: EffectiveKind = f.kind === "untracked" ? "added" : f.kind;
  const repo = "repo" in f ? f.repo : null;
  return (
    <span className={styles.fileRow} title={f.oldPath ? `${f.oldPath} → ${f.path}` : f.path}>
      <ChangedFileIcon
        name={node.name}
        path={f.kind === "deleted" ? null : absolutePath(f.path, repo ?? undefined)}
        link={f.link}
      />
      <span className={styles.fileName} style={{ color: KIND_COLOR[kind] }}>
        {node.name}
      </span>
      {flat && dirName(f.path) && <span className={styles.fileDir}>{dirName(f.path)}</span>}
      {f.oldPath && <span className={styles.fileDir}>{renameFrom(f.path, f.oldPath)}</span>}
      {stats && <LineStats added={stats.added} removed={stats.removed} />}
    </span>
  );
}

/**
 * A file still in the working tree gets its declaration icon, like the Commit
 * tool window; files gone from disk (and unmounted paths) fall back to the
 * file-type icon inside `presentationIcon`.
 */
function ChangedFileIcon({ name, path, link }: { name: string; path: string | null; link?: LinkTarget | null }) {
  const { icon: presentation } = useFilePresentation(path ?? "");
  const icon = path ? presentation : fileIconName(name);
  if (!link) return <Icon name={icon} size={16} className={styles.fileIcon} />;
  const linkIcon = link === "dir" ? "folder" : link === "file" ? fileIconName(name) : "file-unknown";
  const label = link === "unresolved" ? tx("Symbolic link, target not found in this revision") : tx("Symbolic link");
  return (
    <span className={styles.iconStack} data-link={link}>
      <Icon name={linkIcon} size={16} />
      <Icon name="symlink-mark" size={16} className={styles.iconOverlay} label={label} />
    </span>
  );
}
