/**
 * Settings › Version Control › Confirmation: files created in the IDE are
 * added to version control (ask / silently / never); tracked files deleted in the IDE have
 * the deletion staged (`git rm`), with the same three choices.
 */
import { assetMetadata, creatorProject } from "@/platform/assetMetadata";
import { onFileOperation, type FileOperation } from "@/platform/fileOps";
import { tx } from "@/platform/i18n";
import { call, commands, isTauri } from "@/platform/ipc";
import { ipcPath, isSameOrInside } from "@/platform/paths";
import { loadSettings, useProject } from "@/platform/project";
import { workflowSettings } from "@/platform/workflowSettings";
import { ask } from "@/workbench/messages";
import { createCocosMetadataStaging } from "./cocosMetadata";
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

async function handle(
  op: FileOperation,
  metadata: ReturnType<typeof createUnityMetadataStaging>,
  creator?: ReturnType<typeof createCocosMetadataStaging>,
) {
  const vcs = useVcs.getState();
  if (!vcs.available || !vcs.root || !isTauri()) return;
  const conf = workflowSettings().vcs.confirmation;
  const mode = op.kind === "created" ? conf.onCreate : conf.onDelete;
  if (mode === "never") return;
  const paths = op.paths
    .map((p) => stripSlash(ipcPath(p)))
    .filter((p) => rootOf(p, vcs.roots) || isSameOrInside(p, vcs.root!));
  if (!paths.length) return;
  const addition = creator?.begin(paths, op) ?? metadata.begin(op.kind === "created" ? paths : []);
  await refreshNow();
  if (!addition.current()) return;
  const files = matching(paths, op.kind === "created" ? "untracked" : "deleted");
  const confirmed = await addition.include(files);
  if (!confirmed.length || !addition.current()) return;
  const { roots, kinds } = useVcs.getState();
  const system = vcsNameOf(confirmed, roots, kinds);
  if (mode === "ask") {
    const { ok, remember } = await confirmFiles(op.kind, confirmed, system);
    if (!addition.current()) return;
    if (remember) {
      const key = op.kind === "created" ? "vcs.confirmation.onCreate" : "vcs.confirmation.onDelete";
      await rememberSetting(key, ok ? "silently" : "never");
    }
    if (!ok) return;
  }
  const title = (n: number) =>
    op.kind === "created"
      ? addFilesTitle(n, system)
      : system === "Git"
        ? n === 1
          ? tx("Remove 1 file from Git")
          : tx`Remove ${n} files from Git`
        : n === 1
          ? tx`Remove 1 file from ${system}`
          : tx`Remove ${n} files from ${system}`;
  if (creator) {
    // Another index write can leave either half of a Creator asset pair partially staged.
    const added = await stageInOrder(async () => {
      if (!addition.current()) return false;
      const latest = await addition.beforeStage(files);
      if (!addition.current() || !latest.length) return false;
      return runOp(title(latest.length), async () => {
        await call(commands.vcsStage(latest));
        return true;
      });
    });
    await addition.finished(!!added);
    return;
  }
  const stageFiles = await addition.beforeStage(files);
  if (!addition.current() || !stageFiles.length) return;
  const ok = await runOp(title(stageFiles.length), async () => {
    await stageInOrder(() => call(commands.vcsStage(stageFiles)));
    return true;
  });
  await addition.finished(!!ok);
}

export function installFileConfirmations(): () => void {
  const metadata = createUnityMetadataStaging();
  let creator: ReturnType<typeof createCocosMetadataStaging> | undefined;
  const external = createExternalAdditions();
  const stopFiles = onFileOperation((op) => {
    if (op.kind === "created") {
      const asset = assetMetadata(useProject.getState().project);
      external.ignore(
        op.paths.flatMap((path) => {
          const key = stripSlash(ipcPath(path));
          return asset &&
            key !== asset.assets &&
            isSameOrInside(key, asset.assets) &&
            !key.toLowerCase().endsWith(asset.suffix.toLowerCase())
            ? [path, key + asset.suffix]
            : [path];
        }),
      );
    }
    const cocos = creatorProject(useProject.getState().project);
    void handle(op, metadata, cocos ? (creator ??= createCocosMetadataStaging()) : undefined);
  });
  return () => {
    stopFiles();
    external.dispose();
    creator?.dispose();
    metadata.dispose();
  };
}
