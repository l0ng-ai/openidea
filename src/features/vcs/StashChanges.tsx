import { useEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import type { Stash } from "@/bindings";
import { executeAction } from "@/platform/actions";
import { tx } from "@/platform/i18n";
import { call, commands } from "@/platform/ipc";
import { dirname } from "@/platform/project";
import { useWorkflowSettings } from "@/platform/workflowSettings";
import { Dialog, IconButton, Tree, fileIconName, showContextMenu } from "@/ui";
import { useRowHeight } from "@/ui/density";
import { openDialog } from "./dialogs";
import { useCommit } from "./commitStore";
import { vcsDiffInFront } from "./diffInput";
import { moduleOf } from "./changes";
import { useChangeModules, type ChangeModule } from "./changeModules";
import { buildFileTree, dirKeys, type FileTreeNode } from "./fileTree";
import { canApplySelectedChanges, filesUnder, flatFileNodes, toLogChanges, type LogChange } from "./logChanges";
import { KIND_COLOR, stripSlash } from "./model";
import { showStashDiff, stashDiffData, type StashDiffRequest } from "./stashDiff";
import { useDiffSource } from "./diffSource";
import { useVcs } from "./store";
import toolbarStyles from "@/ui/Toolbar.module.css";
import styles from "./CommitView.module.css";

export type StashEntry = Stash & { repo: string | null };

export function showStashChanges(stash: StashEntry) {
  const ref = `stash@{${stash.index}}`;
  const review = new AbortController();
  openDialog((close) => (
    <Dialog
      open
      title={tx`Paths Affected by ${ref}`}
      onClose={() => {
        review.abort();
        close();
      }}
      resizable="both"
      initialSize={{ w: 680, h: 420 }}
      minWidth={360}
      minHeight={240}
      buttons={[{ label: "Close", role: "cancel" }]}
    >
      <StashChanges stash={stash} dialogLifetime={review.signal} />
    </Dialog>
  ));
}

type StashFileNode = FileTreeNode<LogChange> & { module?: boolean };

function prefixKeys<F>(nodes: readonly FileTreeNode<F>[], prefix: string): FileTreeNode<F>[] {
  return nodes.map((n) => ({ ...n, key: `${prefix}${n.key}`, children: prefixKeys(n.children, prefix) }));
}

/** Groups files under the project module that contains them; files outside every module stay at the top level. */
function moduleNodes(
  files: readonly LogChange[],
  base: string | null,
  modules: readonly ChangeModule[],
  leaves: (files: readonly LogChange[]) => StashFileNode[],
): StashFileNode[] {
  const byModule = new Map<string, { name: string; files: LogChange[] }>();
  const loose: LogChange[] = [];
  for (const file of files) {
    const rel = file.path.replaceAll("\\", "/");
    const mod = moduleOf(rel.startsWith("/") || !base ? rel : `${stripSlash(base)}/${rel}`, modules);
    if (!mod) loose.push(file);
    else
      (byModule.get(mod.path) ?? byModule.set(mod.path, { name: mod.name, files: [] }).get(mod.path)!).files.push(file);
  }
  const out: StashFileNode[] = [...byModule].map(([path, m]) => {
    const children = leaves(m.files);
    return {
      key: `m:${path}`,
      name: m.name,
      file: null,
      module: true,
      children,
      count: children.reduce((n, c) => n + c.count, 0),
    };
  });
  if (loose.length) out.push(...leaves(loose));
  return out;
}

type StashViewOption = "groupByDir" | "groupByModule";

function readStashViewOption(option: StashViewOption, fallback: boolean): boolean {
  try {
    const saved = localStorage.getItem(`openidea.vcs.stash.${option}`);
    return saved === null ? fallback : saved === "true";
  } catch {
    return fallback;
  }
}

function saveStashViewOption(option: StashViewOption, value: boolean) {
  try {
    localStorage.setItem(`openidea.vcs.stash.${option}`, String(value));
  } catch {
    // The view remains usable if browser storage is unavailable.
  }
}

/** A stash's tracked changes and its separate snapshot of untracked files. */
async function stashFiles(repo: string | null, id: string, base: string | null, untracked?: string | null) {
  const changes = async (revision: string, parents: string[]) => {
    const files = await call(commands.vcsCommitFiles(repo, revision));
    return toLogChanges(files, { id: revision, shortId: revision.slice(0, 8), parents }, repo);
  };
  const [tracked, added] = await Promise.all([
    changes(id, base ? [base] : []),
    untracked ? changes(untracked, []) : Promise.resolve([]),
  ]);
  return { tracked, added };
}

export function StashChanges({ stash, dialogLifetime }: { stash: StashEntry; dialogLifetime?: AbortSignal }) {
  const rowHeight = useRowHeight(22);
  const { repo, id, base, untracked } = stash;
  const target = useWorkflowSettings((settings) => settings.vcs.git.stashDiffTarget);
  const [files, setFiles] = useState<Awaited<ReturnType<typeof stashFiles>>>();
  const [error, setError] = useState<string>();
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [expanded, setExpanded] = useState<ReadonlySet<string> | null>(null);
  const [groupByDir, setGroupByDir] = useState(() => readStashViewOption("groupByDir", false));
  const [groupByModule, setGroupByModule] = useState(() => readStashViewOption("groupByModule", false));
  const root = useVcs((s) => s.root);
  const changeModules = useChangeModules();
  const viewRef = useRef<HTMLButtonElement>(null);
  const previewTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const previewRequest = useRef<AbortController | null>(null);
  const content = useRef<HTMLDivElement>(null);
  const toggleViewOption = (option: StashViewOption) => {
    const value = option === "groupByDir" ? !groupByDir : !groupByModule;
    if (option === "groupByDir") setGroupByDir(value);
    else setGroupByModule(value);
    saveStashViewOption(option, value);
    setSelected(new Set());
    setExpanded(null);
  };

  useEffect(() => {
    let live = true;
    void stashFiles(repo, id, base, untracked)
      .then((next) => {
        if (live) setFiles(next);
      })
      .catch((err) => {
        if (live) setError(String(err));
      });
    return () => {
      live = false;
    };
  }, [repo, id, base, untracked]);

  useEffect(
    () => () => {
      clearTimeout(previewTimer.current);
      previewRequest.current?.abort();
    },
    [repo, id, target],
  );

  const roots = useMemo(() => {
    if (!files) return [];
    const leaves = (list: readonly LogChange[]): StashFileNode[] =>
      groupByDir ? buildFileTree(list, (f) => f.path) : flatFileNodes(list, (f) => f.path);
    const moduleGrouped = groupByModule && changeModules.length > 0;
    const base = repo ?? root;
    const grouped = (list: readonly LogChange[], prefix = "") => {
      const nodes = moduleGrouped ? moduleNodes(list, base, changeModules, leaves) : leaves(list);
      return prefix ? prefixKeys(nodes, prefix) : nodes;
    };
    const nodes: StashFileNode[] = grouped(files.tracked);
    if (files.added.length) {
      const children = grouped(files.added, "untracked:") as StashFileNode[];
      nodes.push({
        key: "untracked",
        name: "Untracked Files",
        file: null,
        count: children.reduce((n, c) => n + c.count, 0),
        children,
      });
    }
    return nodes;
  }, [files, groupByDir, groupByModule, changeModules, repo, root]);
  const all = useMemo(() => filesUnder(roots), [roots]);
  const selection = useMemo(() => filesUnder(roots, selected), [roots, selected]);

  const request: StashDiffRequest = {
    index: stash.index,
    changes: selection.length ? selection : all,
    chain: selection.length > 1 ? selection : all,
    dialogLifetime,
  };
  useDiffSource(content, {
    // The modal stash review compares with local, as its Show Diff does.
    diff: () => stashDiffData(request, dialogLifetime ? "local" : target),
    show: () => void executeAction("vcs.stash.showDiff", request),
  });

  const diffSelection = (changes: LogChange[]): StashDiffRequest => ({
    index: stash.index,
    changes,
    chain: changes.length > 1 ? changes : all,
    dialogLifetime,
  });
  const showDiff = (changes: LogChange[]) => {
    clearTimeout(previewTimer.current);
    previewRequest.current?.abort();
    void executeAction("vcs.stash.showDiff", diffSelection(changes));
  };

  return (
    <div ref={content} className={styles.changes}>
      <div
        className={clsx(styles.toolbar, !dialogLifetime && toolbarStyles.toolWindowToolbar)}
        role="toolbar"
        aria-label={tx("Changed files")}
      >
        <IconButton
          icon="diff"
          title="Show Diff"
          size="small"
          disabled={!all.length}
          onClick={() => showDiff(selection.length ? selection : all)}
        />
        {!dialogLifetime && (
          <IconButton
            icon="check"
            title="Apply Selected Changes"
            size="small"
            disabled={!canApplySelectedChanges(selection)}
            onClick={() => void executeAction("vcs.log.changes.apply", selection)}
          />
        )}
        <span className={styles.sep} />
        <IconButton
          ref={viewRef}
          icon="eye"
          title="View Options"
          size="small"
          aria-haspopup="menu"
          onClick={() => {
            const rect = viewRef.current?.getBoundingClientRect();
            if (!rect) return;
            showContextMenu({ x: rect.left, y: rect.bottom + 2 }, [
              { kind: "header", label: "Group By" },
              { label: "Directory", checked: groupByDir, run: () => toggleViewOption("groupByDir") },
              ...(changeModules.length > 0
                ? [
                    {
                      label: "Module",
                      checked: groupByModule,
                      run: () => toggleViewOption("groupByModule"),
                    },
                  ]
                : []),
            ]);
          }}
        />
      </div>
      <Tree<StashFileNode>
        roots={roots}
        getKey={(n) => n.key}
        getLabel={(n) => (n.key === "untracked" ? tx("Untracked Files") : n.name)}
        getChildren={(n) => (n.file ? undefined : n.children)}
        isExpandable={(n) => !n.file}
        expanded={expanded ?? new Set(dirKeys(roots))}
        onExpandedChange={(next) => setExpanded(next)}
        getIcon={(n) => (n.file ? fileIconName(n.name, n.file.path) : n.module ? "module" : "folder")}
        getDetail={(n) => (!groupByDir && n.file && n.file.path.includes("/") ? dirname(n.file.path) : undefined)}
        getColor={(n) => (n.file ? KIND_COLOR[n.file.kind === "untracked" ? "added" : n.file.kind] : undefined)}
        aria-label="Changed files"
        rowHeight={rowHeight}
        className={styles.treeWrap}
        empty={<span className={styles.empty}>{error ?? (files ? tx("No changes") : tx("Loading…"))}</span>}
        selected={selected}
        onSelectionChange={(keys, lead) => {
          setSelected(keys);
          clearTimeout(previewTimer.current);
          previewRequest.current?.abort();
          const file = lead?.file;
          if (!dialogLifetime && keys.size === 1 && file && useCommit.getState().diffPreview && !vcsDiffInFront()) {
            const request = new AbortController();
            previewRequest.current = request;
            previewTimer.current = setTimeout(
              () => void showStashDiff(diffSelection([file]), target, request.signal).catch(() => undefined),
              120,
            );
          }
        }}
        onActivate={(node, event) => {
          if (node.file) showDiff(event.type === "keydown" && selection.length > 1 ? selection : [node.file]);
        }}
        onJumpToSource={
          dialogLifetime
            ? undefined
            : (node, keys) =>
                void executeAction(
                  "vcs.log.changes.jumpToSource",
                  keys.has(node.key) ? filesUnder(roots, keys) : filesUnder([node]),
                )
        }
        onContextMenu={(node, keys, event) => {
          if (!node) return;
          const changes = filesUnder(roots, keys);
          if (dialogLifetime) {
            showContextMenu(event, [{ kind: "action", action: "vcs.stash.showDiff", arg: diffSelection(changes) }]);
            return;
          }
          showContextMenu(event, [
            { kind: "action", action: "vcs.stash.showDiff", arg: diffSelection(changes) },
            ...(target === "parent"
              ? [{ kind: "action" as const, action: "vcs.stash.compareWithLocal", arg: diffSelection(changes) }]
              : []),
            {
              kind: "action",
              action: "vcs.log.changes.compareBeforeWithLocal",
              arg: changes,
              disabled: !changes.some((c) => c.before),
            },
            { kind: "separator" },
            {
              kind: "action",
              action: "vcs.log.changes.apply",
              arg: changes,
              disabled: !canApplySelectedChanges(changes),
            },
          ]);
        }}
      />
    </div>
  );
}
