/** A gutter commit has its own message and selection, independent of the Commit tool window. */
import type { CommitOptions, HunkRange, LineHunk } from "@/bindings";
import { tx } from "@/platform/i18n";
import { call, commands, isCancelled } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { isVirtualUri } from "@/platform/virtualDocs";
import { notifications, type CommitChanges } from "@/workbench/contributions";
import { commitWithRequest, withCommitOperation } from "./changeOps";
import { firstLine } from "./changeTargets";
import { ensureCommitIdentity } from "./commitIdentity";
import { rememberMessage, useCommit, type ExcludedHunkLines } from "./commitStore";
import { closeCommittedDiffs } from "./committedDiffs";
import { currentHunkText, hunkKeys, lineStarts, resolveHunkExclusions } from "./hunks";
import { mergeChanges } from "./mergeDiff3";
import { effectiveKind } from "./model";
import { errorMessage, runOp, saveAll } from "./ops";
import { hasIndex, stagingAreaOn } from "./staging";
import { staleDiff } from "./stagingDiffEdits";
import { hasNoCommits, refreshNow, repoOf, useVcs } from "./store";

export interface ShownHunk extends HunkRange {
  path: string;
  repo: string;
  oldText: string;
  newText: string;
}

export function hunkRepository(path: string, state = useVcs.getState()) {
  const repo = repoOf(path, state.roots);
  const file = state.byPath.get(path);
  if (!repo || !state.available || !hasIndex(path, state) || isVirtualUri(path)) return null;
  if (
    hasNoCommits(file) ||
    file?.dir ||
    file?.renamedFrom ||
    file?.staged === "renamed" ||
    file?.unstaged === "renamed"
  )
    return null;
  return repo;
}

function checkRepository({ path, repo }: ShownHunk) {
  const { status, error, statusLoaded, operations } = useVcs.getState();
  if (error) throw new Error(error);
  if (!statusLoaded || stagingAreaOn() || hunkRepository(path) !== repo) throw staleDiff();
  const files = status.filter((file) => repoOf(file.path) === repo);
  if (files.some((file) => effectiveKind(file) === "conflicted"))
    throw new Error(tx("Resolve merge conflicts before committing"));
  if (operations[repo]) throw new Error(tx("Finish the Git operation before committing a single change."));
}

const normalize = (text: string) => text.replace(/\r\n?/g, "\n");

async function prepareHunk(shown: ShownHunk, commit: boolean) {
  const { path, repo, start, lines, oldStart, oldLines, oldText, newText } = shown;
  const { project } = useProject.getState();
  const current = () => !!project && project === useProject.getState().project;
  if (!current() || stagingAreaOn() || hunkRepository(path) !== repo) throw staleDiff();
  await saveAll();
  await refreshNow();
  if (!current()) throw staleDiff();
  const [base, disk] = await Promise.all([call(commands.vcsFileAt(path, "HEAD")), call(commands.fsReadText(path))]);
  if (base === null) throw staleDiff();
  const head = normalize(base);
  const text = normalize(disk);
  const hunks = await commands.vcsDiffHunks(head, text);
  const index = hunks.findIndex(
    (h) =>
      h.start === start &&
      h.lines === lines &&
      h.oldStart === oldStart &&
      h.oldLines === oldLines &&
      h.oldText === oldText &&
      currentHunkText(text, h) === newText,
  );
  if (index < 0 || !current()) throw staleDiff();

  const starts = lineStarts(head);
  const selected = head.slice(0, starts[oldStart]) + newText + head.slice(starts[oldStart + oldLines]);
  const file = useVcs.getState().byPath.get(path);
  if (!file) throw staleDiff();
  let restore: string | null = null;
  if (commit) {
    checkRepository(shown);
    if (!(await ensureCommitIdentity([repo], false))) return null;
    if (!current()) throw staleDiff();
    if (file.staged) restore = await remainingStaged(path, head, selected);
  }
  if (!current() || useVcs.getState().byPath.get(path)?.staged !== file.staged) throw staleDiff();
  checkRepository(shown);
  const { signOff, runHooks } = useCommit.getState();
  // A range alone would also match a different edit on the same lines between the diff and Git.
  // The backend verifies the selected text again when writing the temporary index.
  const options: CommitOptions = {
    amend: false,
    author: null,
    signOff,
    runHooks,
    partial: [{ path, hunks: [{ start, lines, oldStart, oldLines }], prepared: { before: selected, text: selected } }],
    stage: [],
    // The whole root, not the listed files: staged files hidden from the status must stay out too.
    exclude: [repo],
  };
  return { current, options, text, selected, hunks, index, restore };
}

export async function hunkChanges(shown: ShownHunk, revision: number): Promise<CommitChanges | null> {
  const selection = await prepareHunk(shown, false);
  if (!selection) return null;
  const patch = await call(commands.vcsPendingPatch(shown.repo, selection.options));
  if (!selection.current()) return null;
  return { revision, roots: [shown.repo], patch };
}

/** A partial commit resets this path's index to the new HEAD. Keep independent staged edits on top. */
async function remainingStaged(path: string, head: string, selected: string) {
  const [index, before, after] = await Promise.all([
    call(commands.vcsStagedText(path)),
    call(commands.vcsFileMode(path, "HEAD")),
    call(commands.vcsFileMode(path, ":0")),
  ]);
  if (index?.text === selected && before === after) return null;
  const changes = index && before === after && mergeChanges(index.text, head, selected);
  if (!index || !changes || changes.some((change) => change.kind === "conflict"))
    throw new Error(tx("Cannot preserve the staged changes in this file. Review them before committing."));
  let result = index.text;
  for (const change of changes.reverse()) {
    if (change.kind === "right") result = result.slice(0, change.leftFrom) + change.right + result.slice(change.leftTo);
  }
  return result === selected ? null : result;
}

/** A gutter commit shifts subsequent HEAD ranges and may remove a duplicate block. */
function keepInclusion(path: string, text: string, hunks: LineHunk[], index: number) {
  const state = useCommit.getState();
  const blocks = state.excludedHunks.get(path) ?? state.excludedHunks.get(`${path}/`);
  const lines = state.excludedHunkLines.get(path) ?? state.excludedHunkLines.get(`${path}/`);
  const check = state.checks.get(path) ?? state.checks.get(`${path}/`) ?? (blocks || lines ? "hunks" : null);
  if (!check) return;
  const checks = new Map(state.checks);
  const excludedHunks = new Map(state.excludedHunks);
  const excludedHunkLines = new Map(state.excludedHunkLines);
  for (const key of [path, `${path}/`]) {
    checks.delete(key);
    excludedHunks.delete(key);
    excludedHunkLines.delete(key);
  }
  if (hunks.length > 1 && check !== "hunks") checks.set(path, check);
  if (hunks.length > 1 && check === "hunks") {
    const oldKeys = hunkKeys(text, hunks);
    const resolved = resolveHunkExclusions(oldKeys, blocks, lines);
    const known = new Set(oldKeys);
    const stale = [...(resolved.excluded ?? []), ...(resolved.lines?.keys() ?? [])].some((key) => !known.has(key));
    oldKeys.splice(index, 1);
    const delta = hunks[index]!.lines - hunks[index]!.oldLines;
    const newKeys = hunkKeys(
      text,
      hunks.filter((_, i) => i !== index).map((h, i) => (i < index ? h : { ...h, oldStart: h.oldStart + delta })),
    );
    const remaining = new Set<string>();
    const partial = new Map<string, ExcludedHunkLines>();
    oldKeys.forEach((key, i) => {
      if (resolved.excluded?.has(key)) remaining.add(newKeys[i]!);
      const offsets = resolved.lines?.get(key);
      if (offsets) partial.set(newKeys[i]!, offsets);
    });
    // Unknown exclusions cannot safely be treated as included after a save changed another block.
    if (stale || remaining.size === newKeys.length) checks.set(path, "none");
    else if (remaining.size || partial.size) {
      checks.set(path, "hunks");
      if (remaining.size) excludedHunks.set(path, remaining);
      if (partial.size) excludedHunkLines.set(path, partial);
    }
  }
  useCommit.setState({ checks, excludedHunks, excludedHunkLines });
}

export function commitHunk(shown: ShownHunk, message: string) {
  return withCommitOperation("hunk", async () => {
    const { path, repo } = shown;
    const selection = await prepareHunk(shown, true);
    if (!selection) return false;
    const { current, options, text, hunks, index, selected, restore } = selection;
    if (!current()) throw staleDiff();
    const root = useVcs.getState().root;
    const id = await runOp("Commit", () => commitWithRequest(repo, message, options), {
      onError: (_, error) => isCancelled(error),
      success: `${tx("1 file committed")}: ${firstLine(message)}`,
      refresh: false,
    });
    if (id !== undefined) {
      rememberMessage(message, root);
      if (restore !== null) {
        try {
          if (!current()) throw staleDiff();
          const entry = await call(commands.vcsStagedText(path));
          if (entry?.text !== selected || !current()) throw staleDiff();
          await call(commands.vcsSaveStagedText(path, entry.version, restore));
        } catch (error) {
          notifications().notify({
            group: "vcs",
            level: "error",
            title: "Change committed, but could not restore staged changes",
            body: errorMessage(error),
          });
        }
      }
      if (current()) keepInclusion(path, text, hunks, index);
    }
    await refreshNow();
    if (id !== undefined && current()) void closeCommittedDiffs([path]);
    return id !== undefined;
  });
}
