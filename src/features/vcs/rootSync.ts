import type { BranchInfo, FileStatus } from "@/bindings";
import { call, commands, onIdeEvent } from "@/platform/ipc";
import { tx } from "@/platform/i18n";
import { onWorkflowSettingsChange, workflowSettings } from "@/platform/workflowSettings";
import { setFileDecorations, type DecorationSegment, type FileDecoration } from "@/workbench/contributions";
import { rootOf } from "./model";
import { unfetchedBranch, useVcs, vcsKindOf, type RepoHead } from "./store";
import { outgoingCount } from "./syncCommits";

const PROVIDER = "vcs-root-sync";
const GIT_CHANGE_DELAY_MS = 250;
const SUFFIX_COLOR = "var(--git-local-branch, var(--fg-muted))";

/** Whether a branch name is a default branch (master/main get their own colours). */
const defaultBranch = (name: string) => name === "master" || name === "main";

/** Font style / effect a scheme override puts on one Git attribute, e.g. bold tracking branches. */
const styled = (attr: string, extra: Pick<DecorationSegment, "text"> & DecorationSegment): DecorationSegment => ({
  fontWeight: `var(--git-${attr}-bold, inherit)`,
  fontStyle: `var(--git-${attr}-italic, inherit)`,
  textDecoration: `var(--git-${attr}-effect, none)`,
  textDecorationThickness: `var(--git-${attr}-effect-thickness, auto)`,
  ...extra,
});

const branchAttr = (info: BranchInfo, head: string) =>
  info.upstream
    ? defaultBranch(head)
      ? "master-with-remote"
      : "tracking-branch"
    : defaultBranch(head)
      ? "master-without-remote"
      : "local-branch";

/** Branch info plus the tag pointing exactly at a detached HEAD, when there is one (#15232). */
export type RootBranchInfo = BranchInfo & { detachedTag?: string };

/** A detached HEAD shows its exact tag, else its short commit, muted with a tooltip. */
function detachedSuffix(info: RootBranchInfo): DecorationSegment | null {
  const commit = info.headCommit;
  const text = info.detachedTag ?? commit?.slice(0, 7);
  if (!text) return null;
  return {
    text,
    color: "var(--fg-muted)",
    label: tx`Detached HEAD at ${commit ?? text}`,
  };
}

/** The branch name (or detached HEAD tag / short commit) shown beside a repository root. */
export function rootBranchSuffix(info: RootBranchInfo): DecorationSegment | null {
  if (!info.head) return detachedSuffix(info);
  const attr = branchAttr(info, info.head);
  return styled(attr, { text: info.head, color: `var(--git-${attr}, var(--fg-muted))` });
}

/** Tooltip of the working-tree marker. */
const changedLabel = (count: number) => tx`${count} changed files`;

/**
 * The detailed suffix shown beside a repository root when sync details are on: the branch,
 * outgoing and incoming commit counts or the fetch mark, a separator and the working-tree marker.
 */
export function rootSyncSuffix(info: RootBranchInfo, changed = 0, unfetched = false): DecorationSegment[] | null {
  const { head, upstream, behind } = info;
  const ahead = head ? outgoingCount(info) : 0;
  const attr = head ? branchAttr(info, head) : null;
  const branch = attr
    ? styled(attr, { text: head!, color: `var(--git-${attr}, var(--fg-muted))` })
    : detachedSuffix(info);
  if (!branch) return null;
  const counts: DecorationSegment[] = [];
  if (ahead > 0)
    counts.push(
      styled("branch-changed", {
        text: String(ahead),
        icon: "vcs-outgoing",
        label: tx`${ahead} outgoing commits`,
        color: "var(--git-branch-changed, var(--accent))",
      }),
    );
  if (upstream && (behind > 0 || unfetched))
    counts.push(
      styled("branch-changed", {
        text: behind > 0 ? String(behind) : "",
        icon: "vcs-incoming",
        label: behind > 0 ? tx`${behind} incoming commits` : tx("Remote changes available to fetch"),
        color: "var(--git-branch-changed, var(--accent))",
      }),
    );
  const tagsColor = "var(--git-head-tags, var(--accent))";
  const separator = styled("head-tags", {
    text: "/",
    color: tagsColor,
    ...(upstream && counts.length === 0 ? { label: tx`Up to date with ${upstream}` } : {}),
  });
  const workingTree: DecorationSegment =
    changed > 0
      ? { text: `${changed} Δ`, label: changedLabel(changed), color: "var(--vcs-modified)" }
      : styled("head-tags", { text: "∅", label: tx("No local changes"), color: tagsColor });
  return [branch, ...counts, separator, workingTree];
}

/**
 * Changed files per repository root (each file counted once, in its innermost repository).
 * With `includeUntracked` off, only untracked files (no staged change) are left out; a file
 * removed from the index with `git rm --cached` keeps its staged deletion and counts.
 */
export function changedByRoot(
  status: readonly FileStatus[],
  roots: readonly string[],
  includeUntracked = true,
): Map<string, number> {
  const out = new Map<string, number>();
  for (const f of status) {
    if (f.staged === "ignored" || f.unstaged === "ignored") continue;
    if (!includeUntracked && f.unstaged === "untracked" && f.staged === null) continue;
    const root = rootOf(f.path, roots);
    if (root) out.set(root, (out.get(root) ?? 0) + 1);
  }
  return out;
}

/** The tag whose peeled commit is `commit`, from the repo's ref decorations; none when unreadable. */
async function detachedTagOf(root: string, commit: string): Promise<string | undefined> {
  try {
    const refs = await call(commands.vcsCommitRefs(root, [commit]));
    const tag = refs[commit]?.find((label) => label.startsWith("tag: "));
    return tag?.slice("tag: ".length);
  } catch {
    return undefined;
  }
}

async function branchInfoOf(root: string): Promise<[string, RootBranchInfo] | null> {
  try {
    const info = await call(commands.vcsBranchInfo(root));
    if (!info.head && info.headCommit)
      return [root, { ...info, detachedTag: await detachedTagOf(root, info.headCommit) }];
    return [root, info];
  } catch {
    return null;
  }
}

/** Whether a repository's branch or HEAD commit differs between two refreshes. */
export function headsMoved(a: Readonly<Record<string, RepoHead>>, b: Readonly<Record<string, RepoHead>>): boolean {
  if (a === b) return false;
  const roots = new Set([...Object.keys(a), ...Object.keys(b)]);
  for (const root of roots) {
    const x = a[root];
    const y = b[root];
    if (x?.head !== y?.head || x?.headCommit !== y?.headCommit) return true;
  }
  return false;
}

function sameDecorations(a: ReadonlyMap<string, FileDecoration>, b: ReadonlyMap<string, FileDecoration>): boolean {
  if (a.size !== b.size) return false;
  for (const [root, d] of a) if (JSON.stringify(d) !== JSON.stringify(b.get(root))) return false;
  return true;
}

export function installRootSync(): () => void {
  let disposed = false;
  let running = false;
  let pending = false;
  let shown: ReadonlyMap<string, FileDecoration> = new Map();
  let branches = new Map<string, RootBranchInfo>();

  const publish = (next: ReadonlyMap<string, FileDecoration>) => {
    if (disposed || sameDecorations(next, shown)) return;
    shown = next;
    setFileDecorations(PROVIDER, new Map(next));
  };

  const visibleRoots = () => {
    const { available, roots } = useVcs.getState();
    if (!available || !workflowSettings().vcs.git.showBranchInProjectView) return [];
    const git = roots.filter((root) => vcsKindOf(root) === "git");
    return git.length > 1 ? git : [];
  };

  const update = async () => {
    const roots = visibleRoots();
    if (!roots.length) return publish(new Map());
    const infos = await Promise.all(roots.map(branchInfoOf));
    const next = new Map<string, RootBranchInfo>();
    roots.forEach((root, i) => {
      // A repository whose branch can't be read now keeps what it showed.
      const info = infos[i]?.[1] ?? branches.get(root);
      if (info) next.set(root, info);
    });
    branches = next;
    render();
  };

  const render = () => {
    const roots = visibleRoots();
    if (!roots.length) return publish(new Map());
    const s = useVcs.getState();
    const git = workflowSettings().vcs.git;
    const detailed = git.showSyncDetailsInProjectView;
    // A nested non-Git root still owns its files even though it has no Git decoration.
    const changed = detailed ? changedByRoot(s.status, s.roots, git.includeUntrackedInProjectView) : null;
    const next = new Map<string, FileDecoration>();
    for (const root of roots) {
      const info = branches.get(root);
      if (detailed) {
        const suffix = info
          ? rootSyncSuffix(
              info,
              changed?.get(root) ?? 0,
              !!unfetchedBranch(s.unfetched, root, info.head, info.trackedTip),
            )
          : null;
        if (suffix) next.set(root, { suffix, suffixColor: SUFFIX_COLOR });
      } else {
        const branch = info ? rootBranchSuffix(info) : null;
        if (branch) next.set(root, { suffix: [branch], suffixColor: SUFFIX_COLOR });
      }
    }
    publish(next);
  };

  const schedule = () => {
    if (running) {
      // The setting or the set of Git roots may have changed during the read.
      render();
      pending = true;
      return;
    }
    running = true;
    void (async () => {
      try {
        do {
          pending = false;
          // oxlint-disable-next-line no-await-in-loop -- a queued change is only observable after this refresh finishes
          await update();
        } while (pending && !disposed);
      } finally {
        running = false;
      }
    })();
  };

  let timer: ReturnType<typeof setTimeout> | undefined;
  const scheduleSoon = () => {
    clearTimeout(timer);
    timer = setTimeout(schedule, GIT_CHANGE_DELAY_MS);
  };

  const unsubVcs = useVcs.subscribe((s, prev) => {
    if (
      s.available !== prev.available ||
      s.kinds !== prev.kinds ||
      s.roots.join("\n") !== prev.roots.join("\n") ||
      // A commit, checkout or update moved a HEAD; a fetch or push finished.
      headsMoved(s.heads, prev.heads) ||
      (prev.remoteBusy && !s.remoteBusy)
    )
      schedule();
    // The changed-file counts follow the working tree as the status refreshes, without asking git.
    else if (s.status !== prev.status || s.unfetched !== prev.unfetched) render();
  });
  const offGit = onIdeEvent("vcsChanged", scheduleSoon);
  const offSettings = onWorkflowSettingsChange((s) => s.vcs.git.showBranchInProjectView, schedule);
  const offDetails = onWorkflowSettingsChange((s) => s.vcs.git.showSyncDetailsInProjectView, render);
  const offUntracked = onWorkflowSettingsChange((s) => s.vcs.git.includeUntrackedInProjectView, render);
  schedule();
  return () => {
    disposed = true;
    clearTimeout(timer);
    unsubVcs();
    offGit();
    offSettings();
    offDetails();
    offUntracked();
    setFileDecorations(PROVIDER, new Map());
  };
}
