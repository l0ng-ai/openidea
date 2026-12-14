import type { BranchInfo } from "@/bindings";
import { call, commands, onIdeEvent } from "@/platform/ipc";
import { onWorkflowSettingsChange, workflowSettings } from "@/platform/workflowSettings";
import { setFileDecorations, type DecorationSegment, type FileDecoration } from "@/workbench/contributions";
import { useVcs, vcsKindOf, type RepoHead } from "./store";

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

/** The branch name shown beside a repository root in the Project view. */
export function rootBranchSuffix(info: BranchInfo): DecorationSegment | null {
  if (!info.head) return null;
  const branchAttr = info.upstream
    ? defaultBranch(info.head)
      ? "master-with-remote"
      : "tracking-branch"
    : defaultBranch(info.head)
      ? "master-without-remote"
      : "local-branch";
  return styled(branchAttr, { text: info.head, color: `var(--git-${branchAttr}, var(--fg-muted))` });
}

async function branchInfoOf(root: string): Promise<[string, BranchInfo] | null> {
  try {
    return [root, await call(commands.vcsBranchInfo(root))];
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
  let branches = new Map<string, BranchInfo>();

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
    const next = new Map<string, BranchInfo>();
    roots.forEach((root, i) => {
      // A repository whose branch can't be read now keeps what it showed.
      const info = infos[i]?.[1] ?? branches.get(root);
      if (info) next.set(root, info);
    });
    branches = next;
    render();
  };

  const render = () => {
    const next = new Map<string, FileDecoration>();
    for (const root of visibleRoots()) {
      const info = branches.get(root);
      const branch = info ? rootBranchSuffix(info) : null;
      if (branch) next.set(root, { suffix: [branch], suffixColor: SUFFIX_COLOR });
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
  });
  const offGit = onIdeEvent("vcsChanged", scheduleSoon);
  const offSettings = onWorkflowSettingsChange((s) => s.vcs.git.showBranchInProjectView, schedule);
  schedule();
  return () => {
    disposed = true;
    clearTimeout(timer);
    unsubVcs();
    offGit();
    offSettings();
    setFileDecorations(PROVIDER, new Map());
  };
}
