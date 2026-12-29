/**
 * Settings › Version Control › Confirmation: files created in the IDE are
 * added to version control (ask / silently / never); tracked files deleted in the IDE have
 * the deletion staged (`git rm`), with the same three choices.
 */
import { onFileOperation, type FileOperation } from "@/platform/fileOps";
import { tx } from "@/platform/i18n";
import { call, commands, isTauri } from "@/platform/ipc";
import { ipcPath, isSameOrInside } from "@/platform/paths";
import { loadSettings, useProject } from "@/platform/project";
import { workflowSettings } from "@/platform/workflowSettings";
import { ask } from "@/workbench/messages";
import { createExternalAdditions } from "./externalAdditions";
import { addFilesTitle, effectiveKind, relTo, rootOf, stripSlash, vcsNameOf } from "./model";
import { runOp, stageInOrder } from "./ops";
import { refreshNow, useVcs } from "./store";
import { createUnityMetadataStaging } from "./unityMetadata";

/** Status paths affected by `paths` (a deleted folder covers its content). */
function matching(paths: readonly string[], kind: "untracked" | "deleted"): string[] {
  const out = new Set<string>();
  for (const f of useVcs.getState().status) {
    const p = stripSlash(ipcPath(f.path));
    if (effectiveKind(f) !== kind || f.staged) continue;
    for (const q of paths) {
      if (p === q || p.startsWith(q + "/")) out.add(p);
      // Inside an untracked folder git reports only the folder: add just the new path.
      else if (q.startsWith(p + "/")) out.add(q);
    }
  }
  return [...out];
}

/** Saves a "Don't ask again" answer to the global settings. */
export async function rememberSetting(key: string, value: unknown) {
  try {
    await call(commands.settingsSet("global", key, JSON.stringify(value)));
    await loadSettings();
  } catch {
    // keep asking
  }
}

async function confirmFiles(
  op: FileOperation["kind"],
  files: string[],
  system: string,
): Promise<{ ok: boolean; remember: boolean }> {
  const { root, roots } = useVcs.getState();
  const add = op === "created";
  const n = files.length;
  const list = files
    .slice(0, 10)
    .map((f) => relTo(rootOf(f, roots) ?? root ?? "", f))
    .join("\n");
  const git = system === "Git";
  const question = add
    ? git
      ? n === 1
        ? tx("Do you want to add the following file to Git?")
        : tx`Do you want to add the following ${n} files to Git?`
      : n === 1
        ? tx`Do you want to add the following file to ${system}?`
        : tx`Do you want to add the following ${n} files to ${system}?`
    : git
      ? n === 1
        ? tx("Do you want to remove the following file from Git?")
        : tx`Do you want to remove the following ${n} files from Git?`
      : n === 1
        ? tx`Do you want to remove the following file from ${system}?`
        : tx`Do you want to remove the following ${n} files from ${system}?`;
  const title = add
    ? git
      ? "Add File to Git"
      : tx`Add File to ${system}`
    : git
      ? "Remove File from Git"
      : tx`Remove File from ${system}`;
  const r = await ask({
    title,
    body: `${question}\n${list}${n > 10 ? "\n…" : ""}`,
    checkbox: "Don't ask again",
    width: 480,
    buttons: [{ id: "ok", label: add ? "Add" : "Remove", primary: true }],
  });
  return { ok: r.button === "ok", remember: r.checked };
}

/**
 * Files deleted in the IDE are scheduled for deletion in a Subversion working copy before anyone is
 * asked. The user keeps them there: take the schedule back, which leaves them missing on disk.
 */
async function keepInSubversion(files: readonly string[]): Promise<void> {
  const { roots, kinds } = useVcs.getState();
  const svn = files.filter((p) => kinds[rootOf(p, roots) ?? ""] === "subversion");
  if (svn.length) await call(commands.vcsUnstage(svn));
}

async function handle(op: FileOperation, metadata: ReturnType<typeof createUnityMetadataStaging>) {
  const vcs = useVcs.getState();
  if (!vcs.available || !vcs.root || !isTauri()) return;
  const conf = workflowSettings().vcs.confirmation;
  const mode = op.kind === "created" ? conf.onCreate : conf.onDelete;
  const never = mode === "never";
  if (never && (op.kind === "created" || !Object.values(vcs.kinds).includes("subversion"))) return;
  const paths = op.paths
    .map((p) => stripSlash(ipcPath(p)))
    .filter((p) => rootOf(p, vcs.roots) || isSameOrInside(p, vcs.root!));
  if (!paths.length) return;
  const addition = metadata.begin(op.kind === "created" ? paths : []);
  await refreshNow();
  if (!addition.current()) return;
  const files = matching(paths, op.kind === "created" ? "untracked" : "deleted");
  if (!files.length) return;
  if (never) return keepInSubversion(files);
  const confirmed = addition.include(files);
  const { roots, kinds } = useVcs.getState();
  const system = vcsNameOf(confirmed, roots, kinds);
  if (mode === "ask") {
    const { ok, remember } = await confirmFiles(op.kind, confirmed, system);
    if (!addition.current()) return;
    if (remember) {
      const key = op.kind === "created" ? "vcs.confirmation.onCreate" : "vcs.confirmation.onDelete";
      await rememberSetting(key, ok ? "silently" : "never");
    }
    if (!ok) {
      if (op.kind === "deleted") await keepInSubversion(confirmed);
      return;
    }
  }
  const stageFiles = await addition.beforeStage(files);
  if (!addition.current() || !stageFiles.length) return;
  const n = stageFiles.length;
  const ok = await runOp(
    op.kind === "created"
      ? addFilesTitle(n, system)
      : system === "Git"
        ? n === 1
          ? tx("Remove 1 file from Git")
          : tx`Remove ${n} files from Git`
        : n === 1
          ? tx`Remove 1 file from ${system}`
          : tx`Remove ${n} files from ${system}`,
    async () => {
      await stageInOrder(() => call(commands.vcsStage(stageFiles)));
      return true;
    },
  );
  await addition.finished(!!ok);
}

export function installFileConfirmations(): () => void {
  const metadata = createUnityMetadataStaging();
  const external = createExternalAdditions();
  const stopFiles = onFileOperation((op) => {
    if (op.kind === "created") {
      const project = useProject.getState().project;
      const assets = project?.unity ? `${ipcPath(project.root).replace(/\/+$/, "")}/Assets` : null;
      external.ignore(
        op.paths.flatMap((path) => {
          const key = stripSlash(ipcPath(path));
          return assets && key !== assets && isSameOrInside(key, assets) && !key.toLowerCase().endsWith(".meta")
            ? [path, `${key}.meta`]
            : [path];
        }),
      );
    }
    void handle(op, metadata);
  });
  return () => {
    stopFiles();
    external.dispose();
    metadata.dispose();
  };
}
