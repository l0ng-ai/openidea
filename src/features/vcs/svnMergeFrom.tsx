/**
 * Merge From…, IntelliJ's Quick Merge: the branch popup, the merge variant, the revisions to merge,
 * the check against local changes, `svn merge`, and the Commit dialog with the generated message.
 */
import { Channel } from "@tauri-apps/api/core";
import clsx from "clsx";
import { useEffect, useState } from "react";
import type { SvnBranchLayout, SvnEligibleRevisionsPage, SvnIncomingRevision } from "@/bindings";
import { openPopup, type ListPopupItem } from "@/editor/lsp/popupStore";
import { executeAction } from "@/platform/actions";
import { tx } from "@/platform/i18n";
import { call, commands, nextRequestId } from "@/platform/ipc";
import { projectSession } from "@/platform/projectSession";
import { Button, Checkbox, Dialog, Spinner, T } from "@/ui";
import { notifications } from "@/workbench/contributions";
import { groupOf } from "./changes";
import commonStyles from "./common.module.css";
import { confirmDialog, openDialog } from "./dialogs";
import { rootOf } from "./model";
import { errorMessage, logConsole, runOp, saveAll } from "./ops";
import { shelveSilently } from "./shelf";
import { refreshNow, useVcs } from "./store";
import {
  branchesIn,
  intersectingChanges,
  mergeCommitMessage,
  mergesFromSelf,
  sameLocalPath,
  sourceUrlIn,
  urlTail,
} from "./svnMergeFromModel";
import styles from "./svn.module.css";
import { formatVersion, olderFormat } from "./svnFormat";

type MergeVariant = "all" | "showLatest" | "select";
type LocalChangesChoice = "shelve" | "inspect" | "continue" | "cancel";
type MergePick = { kind: "all" } | { kind: "select"; revisions: MergeRevision[] };

interface MergeRevision {
  revision: number;
  author: string;
  timeMs: number | null;
  message: string;
  /** Known to be merged already (Quick Manual Select lists those as well). */
  merged: boolean;
}

/** Quick Manual Select lists this many revisions at first; Load +100 / +500 add more. */
const RECENT_BUNCH = 100;
const ELIGIBLE_PAGE = 200;

const notify = (level: "info" | "warning" | "error", title: string, body?: string) =>
  notifications().notify({ group: "vcs", level, title, body });

/** Working Copies Information › Merge From…: the branch popup, then the merge. */
export async function startSvnMergeFrom(root: string) {
  const session = projectSession();
  const layout = await loadLayout();
  if (layout && session === projectSession())
    showBranchPopup(layout, root, (branchUrl) => {
      if (session === projectSession()) void mergeFrom(root, layout, branchUrl);
    });

  async function loadLayout(): Promise<SvnBranchLayout | null> {
    try {
      return await call(commands.svnBranchLayout(nextRequestId(), root));
    } catch (e) {
      if (session === projectSession()) notify("error", tx("Merge From failed"), errorMessage(e));
      return null;
    }
  }
}

/** `SelectBranchPopup`: trunk, each branch location (`branches…`, `tags…`), then Configure Branches…. */
function showBranchPopup(layout: SvnBranchLayout, root: string, onPick: (branchUrl: string) => void) {
  const items: ListPopupItem[] = [];
  if (layout.trunkUrl) {
    const trunk = layout.trunkUrl;
    items.push({
      id: "trunk", // The name is the URL's, "trunk" is IntelliJ's own constant: neither is translated.
      label: urlTail(trunk) + " (trunk)",
      run: () => onPick(trunk),
    });
  }
  for (const location of layout.branchLocations) {
    items.push({
      id: `location:${location}`,
      label: `${urlTail(location)}…`,
      run: () => showLocationPopup(layout, root, location, onPick),
    });
  }
  items.push({
    id: "configure",
    label: tx("Configure Branches…"),
    section: { id: "configure" },
    run: () => void import("./svnPanels").then((m) => m.openSvnConfigureBranchesDialog(root)),
  });
  openPopup({ kind: "list", anchor: "center", title: tx("Select Branch"), items });
}

/** The branches of one location, with Refresh to read the repository again. */
function showLocationPopup(layout: SvnBranchLayout, root: string, location: string, onPick: (url: string) => void) {
  const items: ListPopupItem[] = branchesIn(layout, location).map((b) => ({
    id: b.url,
    label: urlTail(b.url),
    detail: b.revision === null ? undefined : `r${b.revision}`,
    run: () => onPick(b.url),
  }));
  items.push({
    id: "refresh",
    label: tx("Refresh"),
    section: { id: "refresh" },
    run: async () => {
      const session = projectSession();
      try {
        const fresh = await call(commands.svnBranchLayout(nextRequestId(), root));
        if (session === projectSession()) showLocationPopup(fresh, root, location, onPick);
      } catch (e) {
        if (session === projectSession()) notify("error", tx("Loading branches failed"), errorMessage(e));
      }
    },
  });
  openPopup({ kind: "list", anchor: "center", title: urlTail(location), items });
}

async function mergeFrom(root: string, layout: SvnBranchLayout, branchUrl: string) {
  const branch = urlTail(branchUrl);
  const title = tx`Merge from ${branch}`;
  const source = sourceUrlIn(layout, branchUrl);
  if (mergesFromSelf(source, layout.currentUrl)) {
    notify("error", tx("Cannot merge from self"));
    return;
  }
  const session = projectSession();
  await saveAll();
  const copies = await call(commands.svnWorkingCopyInfo(nextRequestId(), root)).catch(() => []);
  if (session !== projectSession()) return;
  const inside = (path: string) => path !== root && (path.startsWith(`${root}/`) || path.startsWith(`${root}\\`));
  if (
    copies.some((c) => c.isSwitched && inside(c.root)) &&
    !(await confirmDialog({
      title,
      message: tx("There are some switched paths in the working copy. Do you want to continue?"),
    }))
  )
    return;
  if (session !== projectSession()) return;
  const version = formatVersion(copies.find((c) => c.root === root)?.format ?? null);
  // Before 1.5 a working copy records no mergeinfo: there is nothing to choose revisions from.
  const variant: MergeVariant | null = version && olderFormat(version, "1.5") ? "all" : await askVariant();
  if (!variant || session !== projectSession()) return;
  const pick = variant === "all" ? ({ kind: "all" } as const) : await askRevisions(root, source, title, variant);
  if (pick && session === projectSession()) await mergeAndCommit(root, source, branch, title, pick);
}

/** `selectMergeVariant`: Merge All, Quick Manual Select or Select With Pre-Filter. */
function askVariant(): Promise<MergeVariant | null> {
  return new Promise((resolve) => {
    const finish = (variant: MergeVariant | null) => {
      close();
      resolve(variant);
    };
    const close = openDialog(() => (
      <Dialog
        open
        title={tx("Select Merge Variant")}
        onClose={() => finish(null)}
        buttons={[{ label: "Cancel", role: "cancel", onClick: () => finish(null) }]}
        width={460}
      >
        <div className={styles.variants}>
          {(
            [
              [
                "all",
                "Merge All",
                "All not merged revisions will be merged.\nSubversion will find not merged revisions using svn:mergeinfo property recorded in local copy.",
              ],
              [
                "showLatest",
                "Quick Manual Select",
                "Shows all revisions from target branch, merged and not merged.\nFor manual selection. Very quick.",
              ],
              [
                "select",
                "Select With Pre-Filter",
                "Finds where one of involved branches was copied from another.\nLoads only not yet merged revisions for selection. Can take long time for execution.",
              ],
            ] as const
          ).map(([variant, label, explanation]) => (
            <div key={variant} className={styles.variant}>
              <Button onClick={() => finish(variant)}>
                <T>{label}</T>
              </Button>
              <span className={styles.variantText}>
                <T>{explanation}</T>
              </span>
            </div>
          ))}
        </div>
      </Dialog>
    ));
  });
}

/** Every revision `svn mergeinfo` reports as not merged, newest first (a page at a time). */
async function eligibleRevisions(root: string, source: string, before: number | null = null): Promise<MergeRevision[]> {
  const page: SvnEligibleRevisionsPage = await call(
    commands.svnEligibleRevisions(root, source, ELIGIBLE_PAGE, before, nextRequestId()),
  );
  const items = page.items.map((i) => ({ ...i, timeMs: i.timeMs || null, merged: false }));
  const oldest = page.items[page.items.length - 1];
  if (!page.hasMore || !oldest) return items;
  return [...items, ...(await eligibleRevisions(root, source, oldest.revision))];
}

/** `ToBeMergedDialog`: the revisions to merge; null when cancelled. */
function askRevisions(
  root: string,
  source: string,
  title: string,
  variant: Exclude<MergeVariant, "all">,
): Promise<MergePick | null> {
  return new Promise((resolve) => {
    const finish = (pick: MergePick | null) => {
      close();
      resolve(pick);
    };
    const close = openDialog(() => (
      <ToBeMergedDialog root={root} source={source} title={title} preFilter={variant === "select"} onDone={finish} />
    ));
  });
}

function ToBeMergedDialog({
  root,
  source,
  title,
  preFilter,
  onDone,
}: {
  root: string;
  source: string;
  title: string;
  /** Select With Pre-Filter: only the not merged revisions, all ticked, and Merge All offered. */
  preFilter: boolean;
  onDone: (pick: MergePick | null) => void;
}) {
  const [items, setItems] = useState<MergeRevision[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [ticked, setTicked] = useState<ReadonlySet<number>>(new Set());
  const [allLoaded, setAllLoaded] = useState(preFilter);
  const [loadingMore, setLoadingMore] = useState(false);
  const [focused, setFocused] = useState<number | null>(null);
  const [files, setFiles] = useState<{ revision: number; paths: SvnIncomingRevision["paths"] | null } | null>(null);
  /** Quick Manual Select: the revisions not merged yet, to tell the merged ones. */
  const [eligible, setEligible] = useState<ReadonlySet<number> | null>(null);

  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        if (preFilter) {
          const list = await eligibleRevisions(root, source);
          if (!alive) return;
          setItems(list);
          setTicked(new Set(list.map((r) => r.revision)));
          return;
        }
        const log = await call(commands.svnRemoteLog(nextRequestId(), source, null, RECENT_BUNCH));
        if (!alive) return;
        setItems(log.map(revisionOf));
        setAllLoaded(log.length < RECENT_BUNCH);
        // The list is there; the merged ones are marked when `svn mergeinfo` has read them all, and
        // are left unmarked when it cannot.
        eligibleRevisions(root, source).then(
          (notMerged) => alive && setEligible(new Set(notMerged.map((r) => r.revision))),
          () => {},
        );
      } catch (e) {
        if (alive) setError(errorMessage(e));
      }
    })();
    return () => {
      alive = false;
    };
  }, [root, source, preFilter]);

  const shown = (items ?? []).map((r) => ({ ...r, merged: !!eligible && !eligible.has(r.revision) }));

  useEffect(() => {
    if (focused === null) return;
    let alive = true;
    void call(commands.svnSourceRevisions(nextRequestId(), root, source, [focused])).then(
      (found) => alive && setFiles({ revision: focused, paths: found[0]?.paths ?? [] }),
      () => alive && setFiles({ revision: focused, paths: [] }),
    );
    return () => {
      alive = false;
    };
  }, [focused, root, source]);

  const loadMore = async (count: number) => {
    const oldest = items?.[items.length - 1];
    if (!oldest || loadingMore) return;
    setLoadingMore(true);
    try {
      const more = await call(commands.svnRemoteLog(nextRequestId(), source, String(oldest.revision - 1), count));
      setItems((prev) => [...(prev ?? []), ...more.map(revisionOf)]);
      setAllLoaded(more.length < count || (more[more.length - 1]?.id ?? "2") === "1");
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setLoadingMore(false);
    }
  };

  const toggle = (revision: number) =>
    setTicked((prev) => {
      const next = new Set(prev);
      if (!next.delete(revision)) next.add(revision);
      return next;
    });
  const chosen = shown.filter((r) => ticked.has(r.revision));

  return (
    <Dialog
      open
      title={title}
      onClose={() => onDone(null)}
      buttons={[
        { label: "Cancel", role: "cancel", onClick: () => onDone(null) },
        ...(preFilter ? [{ label: "Merge All", role: "extra" as const, onClick: () => onDone({ kind: "all" }) }] : []),
        {
          label: "Merge Selected",
          role: "default",
          disabled: chosen.length === 0,
          onClick: () => onDone({ kind: "select", revisions: chosen }),
        },
      ]}
      width={680}
    >
      <div className={commonStyles.form}>
        <div className={styles.inlineRow}>
          <Button onClick={() => setTicked(new Set(shown.map((r) => r.revision)))}>
            <T>Select All</T>
          </Button>
          <Button onClick={() => setTicked(new Set())}>
            <T>Unselect All</T>
          </Button>
          {!allLoaded && (
            <>
              <Button onClick={() => void loadMore(100)} disabled={loadingMore}>
                <T>Load +100</T>
              </Button>
              <Button onClick={() => void loadMore(500)} disabled={loadingMore}>
                <T>Load +500</T>
              </Button>
            </>
          )}
          {loadingMore && <Spinner />}
        </div>
        <div className={styles.eligibleList} role="list">
          {error ? (
            <div className={commonStyles.error}>{error}</div>
          ) : items === null ? (
            <div className={styles.emptyBox}>
              <Spinner />
            </div>
          ) : shown.length === 0 ? (
            <div className={styles.emptyBox}>
              <T>No revisions to merge</T>
            </div>
          ) : (
            shown.map((r) => (
              <div
                key={r.revision}
                role="listitem"
                className={styles.eligibleRow}
                data-focused={focused === r.revision || undefined}
                onClick={() => setFocused(r.revision)}
              >
                <Checkbox
                  checked={ticked.has(r.revision)}
                  onChange={() => toggle(r.revision)}
                  aria-label={`r${r.revision}`}
                />
                <span className={styles.badge}>r{r.revision}</span>
                <span className={styles.metaCell}>{r.author}</span>
                <span className={styles.path} title={r.message}>
                  {r.message.trim().split("\n")[0] || tx("(no comment)")}
                </span>
                {r.merged && (
                  <span className={styles.mergedTag}>
                    <T>already merged</T>
                  </span>
                )}
              </div>
            ))
          )}
        </div>
        {focused !== null && (
          <div className={styles.mergeFiles} aria-label={tx("Changed files")}>
            {files?.revision !== focused || files.paths === null ? (
              <Spinner />
            ) : (
              files.paths.map((p) => (
                <div key={p.path} className={styles.mergeFile}>
                  <span className={styles.badge}>{p.action}</span>
                  <span className={styles.path} title={p.path}>
                    {p.path}
                  </span>
                </div>
              ))
            )}
          </div>
        )}
      </div>
    </Dialog>
  );
}

function revisionOf(c: { id: string; author: string; timeMs: number | null; message: string }): MergeRevision {
  return { revision: Number(c.id), author: c.author, timeMs: c.timeMs, message: c.message, merged: false };
}

/** `selectLocalChangesAction`: what to do with local changes the merge can touch. */
function askLocalChanges(title: string, mergeAll: boolean): Promise<LocalChangesChoice> {
  const message = mergeAll
    ? "There are local changes that can potentially intersect with merge changes.\nDo you want to continue?"
    : "There are local changes that will intersect with merge changes.\nDo you want to continue?";
  return new Promise((resolve) => {
    const finish = (choice: LocalChangesChoice) => {
      close();
      resolve(choice);
    };
    const labels: Record<LocalChangesChoice, string> = {
      shelve: "Shelve Changes",
      inspect: "Inspect Changes",
      continue: "Continue Merge",
      cancel: "Cancel",
    };
    const choices: LocalChangesChoice[] = mergeAll
      ? ["shelve", "continue", "cancel"]
      : ["shelve", "inspect", "continue", "cancel"];
    const close = openDialog(() => (
      <Dialog
        open
        title={title}
        onClose={() => finish("cancel")}
        buttons={choices.map((choice) => ({
          label: labels[choice],
          role:
            choice === "cancel" ? ("cancel" as const) : choice === "shelve" ? ("default" as const) : ("extra" as const),
          onClick: () => finish(choice),
        }))}
        width={520}
      >
        <p className={styles.promptText}>
          <T>{message}</T>
        </p>
      </Dialog>
    ));
  });
}

/** `showIntersectedLocalPaths`: the files whose local changes the merge would touch. */
function showIntersection(title: string, paths: readonly string[]) {
  const close = openDialog(() => (
    <Dialog
      open
      title={tx`${title}, Local Changes Intersection`}
      onClose={() => close()}
      buttons={[{ label: "Close", role: "cancel", onClick: () => close() }]}
      width={620}
    >
      <p className={styles.promptText}>
        <T>The following file(s) have local changes that will intersect with merge changes:</T>
      </p>
      <div className={clsx(styles.mergeFiles, styles.intersectionFiles)}>
        {paths.map((p) => (
          <div key={p} className={styles.mergeFile}>
            <span className={styles.path} title={p}>
              {p}
            </span>
          </div>
        ))}
      </div>
    </Dialog>
  ));
}

async function mergeAndCommit(root: string, source: string, branch: string, title: string, pick: MergePick) {
  const session = projectSession();
  const project = useVcs.getState().root;
  await saveAll();
  await refreshNow();
  if (session !== projectSession()) return;
  const { status, roots } = useVcs.getState();
  const local = status.filter((f) => groupOf(f) === "changes" && rootOf(f.path, roots) === root).map((f) => f.path);
  const revisions = pick.kind === "select" ? pick.revisions : [];
  let mergedPaths: string[] | null = null;
  if (pick.kind === "select" && local.length) {
    const found = await call(
      commands.svnSourceRevisions(
        nextRequestId(),
        root,
        source,
        revisions.map((r) => r.revision),
      ),
    ).catch(() => []);
    mergedPaths = found.flatMap((r) => r.paths.flatMap((p) => (p.local ? [p.local] : [])));
    if (session !== projectSession()) return;
  }
  const intersection = intersectingChanges(local, mergedPaths);
  if (intersection.length) {
    const choice = await askLocalChanges(title, pick.kind === "all");
    if (choice === "cancel" || session !== projectSession()) return;
    if (choice === "inspect") return showIntersection(title, [...intersection].sort());
    if (choice === "shelve") await shelveSilently(intersection);
    if (session !== projectSession()) return;
  }

  const revisionList = revisions
    .map((r) => r.revision)
    .sort((a, b) => a - b)
    .join(",");
  const description =
    pick.kind === "all" ? tx`Merging all from ${branch}` : tx`Merging r${revisionList} from ${branch}`;
  const channel = new Channel<string>();
  channel.onmessage = (line) => {
    const text = line.trimEnd();
    if (text) logConsole("out", text);
  };
  const result = await runOp(
    description,
    () =>
      call(
        commands.svnMerge(
          root,
          nextRequestId(),
          { sourceUrl: source, revisions: pick.kind === "select" ? revisionList : null },
          channel,
        ),
      ),
    { refresh: false },
  );
  if (session === projectSession()) await refreshNow();
  if (!result) return;
  const { useCommit, rememberMessage } = await import("./commitStore");
  const { showCommitDialog } = await import("./CommitDialog");
  // The message IntelliJ proposes: where it was merged from, then each merged revision's own.
  const message = mergeCommitMessage(branch, pick.kind === "select" ? revisions : []);
  if (result.conflicted > 0) notify("warning", tx`Merge finished with ${result.conflicted} conflicts`);
  if (session !== projectSession()) {
    // The merged files wait in their own project, and so does the message to commit them with. Without
    // that project's status, a merge that only recorded mergeinfo looks like one with nothing to merge.
    if (!result.conflicted && project) rememberMessage(message, project);
    return;
  }
  if (result.conflicted > 0) {
    void executeAction("vcs.resolveConflicts", { repositories: [root] });
    return;
  }
  const after = useVcs.getState();
  // IntelliJ: files the merge changed, or the folder that records the mergeinfo now has a changed
  // property (a merge of revisions that touch nothing here still records them).
  const mergeInfoChanged = after.status.some((f) => f.dir && sameLocalPath(f.path, root) && groupOf(f) === "changes");
  if (result.updated + result.added + result.deleted === 0 && !mergeInfoChanged) {
    notify("info", tx("Everything is up to date"));
    return;
  }
  // Opened first: the dialog shows its changelist's own message, which this one replaces.
  showCommitDialog();
  // It takes the place of a draft already in the field, as in IntelliJ; the draft stays in the
  // message history.
  const draft = useCommit.getState().message;
  if (draft.trim()) rememberMessage(draft);
  useCommit.setState({ message });
}
