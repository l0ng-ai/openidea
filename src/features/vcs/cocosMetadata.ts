import type { FileStatus } from "@/bindings";
import { notifyFileOperation, type FileOperation } from "@/platform/fileOps";
import { assetMetadata, creatorProject } from "@/platform/assetMetadata";
import { call, commands } from "@/platform/ipc";
import { ipcPath, isSameOrInside } from "@/platform/paths";
import { useProject } from "@/platform/project";
import { addFilesTitle, rootOf, stripSlash } from "./model";
import { runOp, stageInOrder } from "./ops";
import { refreshNow, useVcs, type VcsState } from "./store";

const key = (path: string) => stripSlash(ipcPath(path));
const untracked = (file?: FileStatus) => file?.unstaged === "untracked" && !file.staged && !file.path.endsWith("/");
const ready = (s: VcsState) => s.available && s.statusLoaded && !s.loading && !s.error;
const status = () => new Map(useVcs.getState().status.map((file) => [key(file.path), file]));

async function emptyDirectory(path: string) {
  try {
    return (await call(commands.fsReadDir(path))).length === 0;
  } catch {
    return false;
  }
}

function sameGitRepo(vcs: VcsState, repo: string, asset: string, sidecar: string) {
  return (
    (vcs.kinds[repo] ?? "git") === "git" && rootOf(asset, vcs.roots) === repo && rootOf(sidecar, vcs.roots) === repo
  );
}

/** Changes and Directory Compare have no Undo snapshot. Capture missing sidecars
 * before deleting, since the file watcher can refresh Git before the notification. */
export function prepareDeletionNotification() {
  const project = useProject.getState().project;
  const metadata = creatorProject(project) && assetMetadata(project);
  const before = metadata && status();
  return (paths: string[]) => {
    if (!metadata || !before) {
      notifyFileOperation({ kind: "deleted", paths });
      return;
    }
    const deletedSidecars = paths
      .map((path) => key(path) + metadata.suffix)
      .filter((path) => before.get(path)?.unstaged !== "deleted");
    notifyFileOperation({ kind: "deleted", paths, deletedSidecars });
  };
}

/** Creator may import the asset after Git has already added its source. */
export function createCocosMetadataStaging() {
  type Pending = { sidecar: string; repo: string; confirmed: boolean; added: boolean; queued?: boolean };
  const pending = new Map<string, Pending>();
  let generation = 0;
  const clear = () => {
    generation++;
    pending.clear();
  };
  const drain = () => {
    const vcs = useVcs.getState();
    if (!pending.size || !ready(vcs)) return;
    const files = status();
    const additions = new Map<string, Pending>();
    for (const [asset, entry] of pending) {
      const source = files.get(asset);
      const meta = files.get(entry.sidecar);
      if (source?.staged === "added") entry.added = true;
      if (
        ((entry.confirmed || entry.added) && source?.staged !== "added") ||
        source?.unstaged === "deleted" ||
        !sameGitRepo(vcs, entry.repo, asset, entry.sidecar) ||
        (meta && !untracked(meta))
      ) {
        pending.delete(asset);
      } else if (entry.confirmed && meta && !entry.queued) {
        entry.queued = true;
        additions.set(asset, entry);
      }
    }
    if (!additions.size) return;
    const started = generation;
    void runOp(addFilesTitle(additions.size, "Git"), () =>
      stageInOrder(async () => {
        if (started !== generation) return;
        // Keep observing cancellations while waiting behind other index writes.
        await refreshNow();
        const current = useVcs.getState();
        const tracked = status();
        const paths: string[] = [];
        for (const [asset, entry] of additions) {
          if (pending.get(asset) !== entry) continue;
          pending.delete(asset);
          const source = tracked.get(asset);
          const meta = tracked.get(entry.sidecar);
          if (
            ready(current) &&
            source?.staged === "added" &&
            source.unstaged !== "deleted" &&
            meta &&
            untracked(meta) &&
            sameGitRepo(current, entry.repo, asset, entry.sidecar)
          )
            paths.push(meta.path);
        }
        if (paths.length) await call(commands.vcsStage(paths));
      }),
    );
  };
  const stopVcs = useVcs.subscribe((s, prev) => {
    const before = prev.repo ?? prev.roots[0];
    if (s.root !== prev.root || !s.available || (before && (s.repo ?? s.roots[0]) !== before)) clear();
    else drain();
  });
  const stopProject = useProject.subscribe((s, prev) => {
    const before = creatorProject(prev.project);
    const after = creatorProject(s.project);
    if (
      s.opening ||
      s.project?.root !== prev.project?.root ||
      before?.assetRoot !== after?.assetRoot ||
      before?.metaSuffix !== after?.metaSuffix
    )
      clear();
  });

  return {
    begin(paths: readonly string[], op: FileOperation) {
      const started = generation;
      const current = () => started === generation && !useProject.getState().opening;
      const metadata = assetMetadata(useProject.getState().project);
      const created = op.kind === "created";
      const removed = op.deletedSidecars && new Set(op.deletedSidecars);
      const eligible = (file?: FileStatus): file is FileStatus =>
        file?.unstaged === (created ? "untracked" : "deleted") && !file.staged;
      const pairs = new Map<string, { repo: string; sources: string[]; paired: boolean; delayed: boolean }>();
      const waiting = new Map<string, Pending>();
      const include = async (files: readonly string[]) => {
        const out = new Set(files);
        if (!paths.length || !metadata) return [...out];
        const { assets, suffix } = metadata;
        const vcs = useVcs.getState();
        const tracked = status();
        for (const asset of paths) {
          if (asset === assets || !isSameOrInside(asset, assets) || asset.toLowerCase().endsWith(suffix.toLowerCase()))
            continue;
          const repo = rootOf(asset, vcs.roots);
          const sidecar = asset + suffix;
          if (!repo || vcs.roots.includes(asset) || !sameGitRepo(vcs, repo, asset, sidecar)) continue;
          // Git can report a copied directory as one "dir/" entry or as its individual children.
          const sources = files.filter((path) => isSameOrInside(path, asset));
          if (sources.some((path) => !eligible(tracked.get(path)) || rootOf(path, vcs.roots) !== repo)) continue;
          const meta = tracked.get(sidecar);
          const paired = eligible(meta) && !meta.path.endsWith("/") && (created || !removed || removed.has(sidecar));
          if (!sources.length) {
            // Git has no row for an empty directory. Never infer one from a lone orphaned sidecar.
            if (!paired || tracked.has(asset)) continue;
            if (created) {
              // oxlint-disable-next-line no-await-in-loop -- check only ambiguous directory copies, without flooding IPC
              if (!(await emptyDirectory(asset)) || !current()) continue;
            } else if (!op.deletedSidecars) continue;
          }
          const delayed = created && untracked(tracked.get(asset)) && !meta;
          pairs.set(asset, { repo, sources, paired, delayed });
          if (paired) out.add(sidecar);
        }
        return [...out];
      };
      return {
        current,
        include,
        async beforeStage(files: readonly string[]) {
          if (!metadata || !pairs.size) return [...files];
          // Empty directories have no Git status to recheck if removed during the prompt.
          const missing = new Set<string>();
          for (const [asset, { sources }] of pairs) {
            // oxlint-disable-next-line no-await-in-loop -- check only confirmed empty directories
            if (created && !sources.length && !(await emptyDirectory(asset))) missing.add(asset);
          }
          await refreshNow();
          if (!current() || !ready(useVcs.getState())) return [];
          const tracked = status();
          const vcs = useVcs.getState();
          const out = new Set(files);
          for (const [asset, { repo, sources, paired, delayed }] of pairs) {
            const sidecar = asset + metadata.suffix;
            // A batch may explicitly list both paths. Re-add only a still eligible sidecar.
            out.delete(sidecar);
            const sameRepo = !vcs.roots.includes(asset) && sameGitRepo(vcs, repo, asset, sidecar);
            for (const path of sources) {
              if (!sameRepo || rootOf(path, vcs.roots) !== repo || !eligible(tracked.get(path))) out.delete(path);
            }
            if (!sameRepo || missing.has(asset)) continue;
            if (sources.length ? !sources.some((path) => out.has(path)) : tracked.has(asset)) continue;
            const meta = tracked.get(sidecar);
            if ((paired || delayed) && eligible(meta) && !meta.path.endsWith("/")) out.add(sidecar);
            else if (delayed && !meta) {
              const entry = { sidecar, repo, confirmed: false, added: false };
              pending.set(asset, entry);
              waiting.set(asset, entry);
            }
          }
          return [...out];
        },
        async finished(ok: boolean) {
          if (!current() || !waiting.size) return;
          for (const [asset, entry] of waiting) {
            if (pending.get(asset) !== entry) continue;
            if (ok) entry.confirmed = true;
            else pending.delete(asset);
          }
          if (ok) {
            await refreshNow();
            if (current()) drain();
          }
        },
      };
    },
    dispose() {
      clear();
      stopVcs();
      stopProject();
    },
  };
}
