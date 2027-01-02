/** Diff editor inputs and helpers to open them. */
import type { AgentChangesView, ChangedFile, FileStatus, RevisionChange } from "@/bindings";
import { COMBINED_DIFF_KIND, combinedOf, type CombinedDiffData } from "./allInOneDiff";
import { auxiliaryWindow } from "@/platform/auxWindow";
import { call, commands, isErrorKind, isTauri, type LineEnding } from "@/platform/ipc";
import { isClassFile } from "@/platform/classFiles";
import { virtualDocument } from "@/platform/virtualDocs";
import { tx } from "@/platform/i18n";
import { DIFF_REVIEW_KIND } from "@/workbench/review/diffSession";
import { PROPOSED_EDIT_KIND, proposedEditId, proposedEditKey } from "@/workbench/review/proposedEdit";
import { workflowSettings } from "@/platform/workflowSettings";
import { editorService, type EditorInput } from "@/workbench/contributions";
import { baseName, effectiveKind } from "./model";
import type { FragmentRange } from "./fragmentSide";
import { errorMessage, readWorkingText } from "./ops";
import {
  changeFileNodes,
  changeGroupPaths,
  groupFileNodes,
  renamedFromPath,
  stagingSide,
  type ChainTag,
  type ChangeNode,
} from "./changes";
import { currentRepoRoot, repoOf, statusOf, vcsKindOf } from "./store";
import { repositoryPath } from "./repositoryPaths";
import { stagingAreaOn } from "./staging";
import { stagingVersions } from "./stagingVersions";
import type { StagingRange } from "./stagingRange";

type GitDiffSide =
  /** File content at a git revision (`HEAD`, `:0` = index, a commit id, `<id>^`). */
  | { type: "rev"; rev: string; path?: string; label?: string; svn?: { repo: string; path: string } }
  /** The working file (unsaved editor buffer included). */
  | { type: "worktree"; label?: string; labelDetail?: string };

export type DiffSide =
  | GitDiffSide
  /** Another file (Compare With…, Compare Files); editable like the working file. */
  | { type: "file"; path: string; label?: string }
  /**
   * `absent`: the file doesn't exist on this side (added / deleted), as IDEA's EmptyContent.
   * `editable`: a scratch text the user edits in the diff (Open Blank Diff Window).
   * `error`: why the text of an agent snapshot couldn't be read, shown in place of the diff.
   */
  | {
      type: "text";
      text: string;
      label: string;
      labelDetail?: string;
      absent?: boolean;
      editable?: boolean;
      error?: string;
      gitlinkSource?: GitDiffSide;
    }
  /** The file at the start of an agent task, or as `view` compares it, read when this diff is displayed. */
  | { type: "agentBase"; task: string; label: string; beforeTask?: boolean; view?: AgentChangesView }
  /** A Local History revision. */
  | { type: "history"; id: string; label: string };

/** A note attached below a line of one side (pull request review comments). */
export interface DiffAnnotation {
  side: "left" | "right";
  /** 0-based line of that side. */
  line: number;
  author: string;
  body: string;
  /** ISO date. */
  date?: string;
}

export interface DiffData {
  /** Absolute path of the file (the right side's path). */
  path: string;
  left: DiffSide;
  /** The index side of a three-version staging area diff. */
  middle?: DiffSide;
  /** The editor's selected change and its coordinates in the three Git versions. */
  stagingRange?: StagingRange;
  right: DiffSide;
  /** Reveal this 0-based line (of the right side, unless `lineSide` says otherwise). */
  line?: number;
  /** The side `line` is on. */
  lineSide?: "left" | "middle" | "right";
  /** UTF-16 column on `line` for the caret (the line start when absent). */
  col?: number;
  /** Tab title instead of the default "name (left ↔ right)". */
  title?: string;
  /** Notes shown under lines (unified mode shows the right side's only). */
  annotations?: DiffAnnotation[];
  /**
   * The files of the change this diff belongs to (IDEA's diff request chain): F7 / Shift+F7
   * past the last / first difference move to the next / previous one. Entries carry no chain.
   */
  chain?: DiffData[];
  /** The change-tree group the file was listed under, which the chain's files popup groups by. */
  tag?: ChainTag;
  /** Select the first or last difference once shown (moving along the chain). */
  reveal?: "first" | "last";
  /**
   * What the diff shows, for diff viewer providers (`registerDiffViewerProvider`), e.g. a
   * pull request's file: `{ kind: "github.pullRequest", number: 12, path: "src/a.ts" }`. Plain JSON.
   */
  context?: { kind: string; [key: string]: unknown };
  /** Shown inside another view (deployment comparison), not as an editor tab: no tab controls. */
  embedded?: boolean;
  /** Annotate the left (previous) side with Git Blame when the diff opens. */
  annotateLeft?: boolean;
  /** Show the sides this way at first instead of the saved mode, which it leaves unchanged. */
  mode?: "split" | "unified";
  /** The user picked both sides (Compare Files, with Clipboard, blank diff): they can be swapped. */
  swappable?: boolean;
  /** The right side is this part of `path`, and is edited there (Compare with Clipboard on a selection). */
  selection?: FragmentRange;
}

export const DIFF_KIND = "diff";

/**
 * Whether only one side exists (an added or deleted file): IDEA shows that side alone
 * (SimpleOnesideDiffViewer) instead of a side-by-side diff with an empty half.
 */
export function oneSided(data: Pick<DiffData, "left" | "right">): boolean {
  const absent = (s: DiffSide) => s.type === "text" && !!s.absent;
  return absent(data.left) !== absent(data.right);
}

export function sideKey(s: DiffSide): string {
  switch (s.type) {
    case "rev":
      return s.svn ? `svn:${s.rev}:${s.svn.repo}:${s.svn.path}` : `rev:${s.rev}:${s.path ?? ""}`;
    case "worktree":
      return "wt";
    case "file":
      return `file:${s.path}`;
    case "text":
      return `text:${s.label}:${textHash(s.text)}`;
    case "agentBase":
      return s.beforeTask ? `agentBefore:${s.task}` : `agentBase:${s.task}${s.view ? `:${s.view}` : ""}`;
    case "history":
      return `hist:${s.id}`;
  }
}

/** Short content hash so different texts under one label get their own tab. */
function textHash(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(36);
}

export function sideLabel(s: DiffSide): string {
  switch (s.type) {
    case "rev":
      if (s.label) return s.label;
      if (s.rev === "HEAD") return "HEAD";
      if (s.rev === ":0" || s.rev === ":") return "Staged (index)";
      return s.rev.length >= 40 ? s.rev.slice(0, 8) : s.rev;
    case "worktree":
      return s.label ?? "Your version";
    case "file":
      return s.label ?? s.path;
    case "text":
    case "agentBase":
    case "history":
      return s.label;
  }
}

const diffKey = (data: DiffData) => {
  const proposed = proposedEditId(data.context);
  if (proposed !== null) return proposedEditKey(proposed);
  const key = (side: DiffSide) => sideKey(diffSideSource(side));
  const ends = `diff:${data.path}:${key(data.left)}:${key(data.right)}`;
  const part = data.selection;
  if (part) return `${ends}:selection:${part.from}:${part.to}:${textHash(part.document)}`;
  return data.middle ? `${ends}:middle:${key(data.middle)}` : ends;
};

export const diffSideSource = (side: DiffSide): DiffSide => (side.type === "text" && side.gitlinkSource) || side;

export function hasGitlink(data: DiffData): boolean {
  return [data.left, data.middle, data.right].some((side) => side?.type === "text" && !!side.gitlinkSource);
}

/** Each diff's caret by tab key, most recent last, so Back returns to it there. */
const carets = new Map<string, { line: number; col: number; side: "left" | "right" }>();

export function rememberDiffCaret(key: string, line: number, col: number, side: "left" | "right") {
  carets.delete(key);
  carets.set(key, { line, col, side });
  if (carets.size > 100) carets.delete(carets.keys().next().value!);
}

/** `input` reopening at its diff's last caret. */
export function diffInputAtCaret(input: EditorInput): EditorInput {
  const caret = carets.get(input.key);
  if (!caret) return input;
  const { reveal: _reveal, ...data } = input.data as DiffData;
  return { ...input, data: { ...data, line: caret.line, col: caret.col, lineSide: caret.side } };
}

// Review sessions are bound to the opening window and released on last close.
export function isReviewDiff(data: DiffData) {
  const kind = data.context?.kind;
  return kind === DIFF_REVIEW_KIND || kind === PROPOSED_EDIT_KIND;
}

export const isClipboardDiff = (data: DiffData) => data.context?.kind === "vcs.clipboard";

/** A native DiffLaunch doesn't carry the review session, clipboard context or tracked selection. */
export const canOpenDiffWindow = (data: DiffData) => !isReviewDiff(data) && !isClipboardDiff(data);

export function diffInput(data: DiffData): EditorInput {
  return {
    kind: DIFF_KIND,
    key: diffKey(data),
    path: data.path,
    data,
    ...((isReviewDiff(data) || data.selection) && { skipReopen: true }),
  };
}

const diffWindowListeners = new Set<(input: EditorInput) => void>();

/**
 * Calls `fn` with each diff this project window's diff windows show (on opening, and as F7 moves
 * along the chain), so a changes tree follows a diff there as it follows the active editor tab.
 */
export function onDiffWindowInput(fn: (input: EditorInput) => void): () => void {
  diffWindowListeners.add(fn);
  return () => void diffWindowListeners.delete(fn);
}

/** A diff window of this project window now shows `data`. */
export function diffWindowShows(data: DiffData) {
  const input = diffInput(data);
  for (const fn of diffWindowListeners) fn(input);
}

/** `items` as a chain: each entry knows its siblings. */
export function withChain(items: readonly DiffData[], index: number): DiffData {
  const chain = items.length > 1 ? items.map(({ chain: _c, reveal: _r, ...d }) => d) : undefined;
  return { ...items[index]!, chain };
}

/** The position of `data` in its chain, shown in the Go to Changed File tooltip. */
export function chainPosition(data: DiffData): { index: number; count: number } | null {
  const chain = data.chain;
  if (!chain) return null;
  const index = chain.findIndex((d) => diffKey(d) === diffKey(data));
  return index < 0 ? null : { index, count: chain.length };
}

/** `entry` of `data`'s chain, to show in its place. */
export function chainEntry(data: DiffData, entry: DiffData): DiffData {
  return { ...entry, chain: data.chain, reveal: "first" };
}

/** The neighbour of `data` in its chain (`dir` 1: next, -1: previous), revealing the nearest difference. */
export function chainNeighbour(data: DiffData, dir: 1 | -1): DiffData | null {
  const chain = data.chain;
  if (!chain) return null;
  const index = chain.findIndex((d) => diffKey(d) === diffKey(data));
  const next = index < 0 ? undefined : chain[index + dir];
  return next ? { ...next, chain, reveal: dir === 1 ? "first" : "last" } : null;
}

export function diffTitle(data: DiffData): string {
  if (data.title) return data.title;
  if (data.stagingRange) return tx("Show Diff for Lines");
  if (data.middle)
    return `${baseName(data.path)} (${sideLabel(data.left)} ↔ ${sideLabel(data.middle)} ↔ ${sideLabel(data.right)})`;
  if (data.left.type === "file") return `${baseName(data.left.path)} ↔ ${baseName(data.path)}`;
  if (data.left.type === "worktree" && data.right.type === "file")
    return `${baseName(data.path)} ↔ ${baseName(data.right.path)}`;
  return `${baseName(data.path)} (${sideLabel(data.left)} ↔ ${sideLabel(data.right)})`;
}

/** All-in-one diffs asked for at one of their files and not shown there yet. */
const openedCombined = new WeakSet<CombinedDiffData>();

/**
 * Whether `data` comes from opening a file and wasn't shown yet: true once per opening. The same
 * tab also gets data from Back / Forward or a restored session, which leave the view where it is.
 */
export const takeOpenedCombined = (data: CombinedDiffData) => openedCombined.delete(data);

export async function openDiff(data: DiffData, opts: { preview?: boolean; focus?: boolean } = {}) {
  const combined = auxiliaryWindow()?.kind === "diff" ? null : combinedOf(data);
  const input = combined ? combinedDiffInput({ ...combined, revealKey: diffKey(data) }) : diffInput(data);
  if (combined) openedCombined.add(input.data as CombinedDiffData);
  await editorService().openInput(input, { preview: opts.preview, focus: opts.focus ?? true });
}

/** An all-in-one diff tab: one per change (the same files with the same sides). */
export function combinedDiffInput(data: CombinedDiffData): EditorInput {
  const items = data.items.map(({ chain: _chain, reveal: _reveal, line: _line, lineSide: _side, ...item }) => item);
  return {
    kind: COMBINED_DIFF_KIND,
    key: `combined-diff:${items.map(diffKey).join("\n")}`,
    path: data.reveal ?? items[0]?.path ?? "",
    data: { ...data, items },
  };
}

/**
 * Whether openVcsDiff shows diffs in the front window: the modal commit interface
 * (Settings › Version Control › Commit). Same test as commitUi.isModalCommit, which
 * this module cannot import (commitUi → remoteUi → … → diffInput is a cycle).
 */
export const vcsDiffInFront = () => !workflowSettings().vcs.commit.nonModal;

/**
 * Double-click / Enter on a change: IDEA's "Show on Double-Click" — the Commit tool
 * window opens the diff, Local Changes and the Commit dialog the source file. An
 * explicit Diff / Source in the changes view's View Options overrides both.
 */
export const opensDiffOnActivate = () => {
  const commit = workflowSettings().vcs.commit;
  return commit.doubleClickOpensDiff ?? commit.nonModal;
};

/**
 * Diffs the user opens (changed files, a log entry's file, Show Diff, Shelf, compare
 * with a revision, Compare actions). The non-modal commit interface keeps editor tabs or
 * the diff window (Settings › Version Control › Confirmation). The modal one shows them in
 * front of the IDE and its Commit dialog (#1863): in the diff window, as IDEA does, or in a
 * diff dialog when the window can't show the diff (a combined diff, no desktop shell).
 * Passive previews, diffs embedded in dedicated surfaces (the comparison window, merge
 * editors) and pull request files (`vcs.openDiff`, with review comments) call openDiff directly.
 */
export async function openVcsDiff(data: DiffData, opts: { preview?: boolean; focus?: boolean } = {}) {
  if (!vcsDiffInFront()) {
    // Settings › Version Control › Confirmation: "Open diff as editor tab" off.
    if (workflowSettings().vcs.diffAsEditorTab || combinedOf(data)) return openDiff(data, opts);
    if (isClipboardDiff(data) && isTauri()) return openDiffOverEditor(data);
    const { showDiffWindow } = await import("./DiffWindow");
    await showDiffWindow(data, () => void openDiff(data, opts));
    return;
  }
  await openDiffOverEditor(data);
}

/**
 * A diff shown over the editor without replacing it: a diff window, else a dialog, never an editor
 * tab. The merge tool's comparisons need it, since leaving its tab would drop the result being
 * resolved.
 */
export async function openDiffOverEditor(data: DiffData) {
  const { openDiffDialog } = await import("./diffDialog");
  if (combinedOf(data) || isClipboardDiff(data) || !isTauri()) {
    openDiffDialog(data);
    return;
  }
  const { showDiffWindow } = await import("./DiffWindow");
  if (!(await showDiffWindow(data, () => void openDiffDialog(data)))) openDiffDialog(data);
}

/** A changes-tree file's working diff, on its side of the index under a "by staging state" group. */
export function changeNodeDiff(node: ChangeNode, line?: number): DiffData {
  if (node.historicalDiff) return { ...node.historicalDiff, line };
  const file = node.files[0]!;
  const side =
    stagingAreaOn() && (node.group === "staged" || node.group === "unstaged")
      ? node.group
      : stagingSide(node.group, file);
  const data = workingDiffData(node.path!, line, side, file);
  // The staged and the unstaged diff of a file keep the titles that tell them apart.
  if (side || !workflowSettings().vcs.commit.nonModal) return data;
  const name = baseName(data.path);
  return { ...data, title: tx`Commit: ${name}` };
}

export function stagingGutterDiffData(path: string, line?: number, range?: StagingRange): DiffData {
  const status = statusOf(path);
  const versions = status && stagingVersions(status);
  return {
    ...(versions || {
      path,
      left: { type: "rev", rev: "HEAD", label: "HEAD" },
      middle: { type: "rev", rev: ":0" },
      right: { type: "worktree", label: "Local Version" },
    }),
    line,
    stagingRange: range,
  };
}

/** A changes-tree file's diff, with the files of its group (in tree order) as the F7 chain. */
export function changeNodeDiffData(roots: readonly ChangeNode[], node: ChangeNode): DiffData {
  const nodes = groupFileNodes(roots, node);
  return withChain(
    nodes.map((n) => taggedDiff(roots, n)),
    Math.max(0, nodes.indexOf(node)),
  );
}

/** A changed file's working diff, with the other files of its group (in tree order) as the F7 chain. */
export function groupDiffData(tree: readonly ChangeNode[], path: string): DiffData {
  const siblings = changeGroupPaths(tree, path);
  return withChain(
    siblings.map((p) => workingDiffData(p)),
    Math.max(0, siblings.indexOf(path)),
  );
}

/**
 * One diff of Show Diff's `targets`: several as one chain; one with the other files of its
 * group (IntelliJ's chain of the change's changelist), as the diff window shows them.
 */
export function targetsDiffData(tree: readonly ChangeNode[], targets: readonly (ChangeNode | string)[]): DiffData {
  const [first] = targets;
  if (targets.length > 1)
    return withChain(
      targets.map((t) => (typeof t === "string" ? workingDiffData(t) : taggedDiff(tree, t))),
      0,
    );
  return typeof first === "string" ? groupDiffData(tree, first) : changeNodeDiffData(tree, first!);
}

/**
 * The Commit window's diff of a file: every file of the tree (in tree order) as the F7 chain,
 * so past the last change it goes on into the unversioned files, as IDEA's Commit diff
 * preview does (`ChangesViewDiffPreviewProcessor.iterateAllChanges`).
 */
export function changeTreeDiffData(roots: readonly ChangeNode[], node: ChangeNode): DiffData {
  const all = changeFileNodes(roots);
  const nodes = all.includes(node) ? all : [node];
  return withChain(
    nodes.map((n) => taggedDiff(roots, n)),
    nodes.indexOf(node),
  );
}

/** A changes-tree file's diff, tagged with the group it is listed under. */
export function taggedDiff(roots: readonly ChangeNode[], node: ChangeNode): DiffData {
  const data = changeNodeDiff(node);
  // A partially staged file is under both Staged and Unstaged, so its own group decides.
  const group = roots.find(
    (root) => root.group === node.group && (node.changelist === undefined || root.changelist === node.changelist),
  );
  if (!group) return data;
  const named = group.changelist !== undefined || group.group === "amend";
  return { ...data, tag: named ? { group: group.group, list: group.label } : { group: group.group } };
}

/** Default local-changes diff for a working file: HEAD (or empty) vs the working copy. */
export function workingDiffData(
  path: string,
  line?: number,
  side?: "staged" | "unstaged" | null,
  st: FileStatus | undefined = statusOf(path),
): DiffData {
  const versions = side && st ? stagingVersions(st) : undefined;
  if (side === "staged") {
    if (versions) return { path, left: versions.left, right: versions.middle, line };
    return { path, left: { type: "rev", rev: "HEAD" }, right: { type: "rev", rev: ":0", label: "Index" }, line };
  }
  if (side === "unstaged") {
    if (versions) return { path, left: versions.middle, right: versions.right, line };
    return { path, left: { type: "rev", rev: ":0", label: "Index" }, right: { type: "worktree" }, line };
  }
  const kind = st ? effectiveKind(st) : null;
  const left: DiffSide =
    kind === "untracked" || kind === "added"
      ? { type: "text", text: "", label: "(does not exist)", absent: true }
      : st?.renamedFrom
        ? { type: "rev", rev: "HEAD", path: renamedFromPath(st) ?? undefined, label: `HEAD (${st.renamedFrom})` }
        : { type: "rev", rev: "HEAD" };
  const right: DiffSide =
    kind === "deleted" ? { type: "text", text: "", label: "(deleted)", absent: true } : { type: "worktree" };
  return { path, left, right, line };
}

/** A path of the selected repository's log (repository-relative) made absolute. */
function joinRoot(rel: string, root = currentRepoRoot()): string {
  return repositoryPath(root, rel);
}

/** Diff of one file changed by `commit` (first parent ↔ commit). */
export function commitFileDiffData(
  commit: { id: string; shortId: string; parents: string[]; repo?: string | null },
  file: ChangedFile,
): DiffData {
  const path = joinRoot(file.path, commit.repo ?? currentRepoRoot());
  const parent = commit.parents[0];
  const left: DiffSide =
    !parent || file.kind === "added"
      ? { type: "text", text: "", label: "(does not exist)", absent: true }
      : {
          type: "rev",
          rev: parent,
          path: file.oldPath ? joinRoot(file.oldPath, commit.repo ?? currentRepoRoot()) : undefined,
          label: parent.slice(0, 8),
        };
  const right: DiffSide =
    file.kind === "deleted"
      ? { type: "text", text: "", label: "(deleted)", absent: true }
      : { type: "rev", rev: commit.id, label: commit.shortId };
  return { path, left, right };
}

/** Diff of one file of several commits' combined changes (`before` ↔ `after`). */
export function revisionChangeDiffData(change: RevisionChange, root = currentRepoRoot()): DiffData {
  const path = joinRoot(change.path, root);
  const { before, after } = change;
  const svnPath = (path: string) =>
    root && path.startsWith("/") && vcsKindOf(root) === "subversion" ? { svn: { repo: root, path } } : {};
  const left: DiffSide = before
    ? {
        type: "rev",
        rev: before,
        path: change.oldPath ? joinRoot(change.oldPath, root) : undefined,
        label: before.slice(0, 8),
        ...svnPath(change.oldPath ?? change.path),
      }
    : { type: "text", text: "", label: "(does not exist)", absent: true };
  const right: DiffSide = after
    ? { type: "rev", rev: after, label: after.slice(0, 8), ...svnPath(change.path) }
    : { type: "text", text: "", label: "(deleted)", absent: true };
  return { path, left, right };
}

// The editor may mount twice, and F7 probes a file before displaying it. Share the
// immutable snapshot only for the lifetime of this side of the diff.
const agentBases = new WeakMap<DiffSide, { path: string; text: Promise<string | null> }>();

const startUnavailable = (message: string) => new Error(tx`Cannot show how this file was at the start: ${message}`);

/** The read-only `git-revision:` document URI of `path` at `revision` in `repo`. */
export function gitRevisionUri(repo: string, revision: string, path: string): string {
  const bytes = new TextEncoder().encode(JSON.stringify({ repo, revision, path }));
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `git-revision:${hex}/${encodeURIComponent(path.split("/").at(-1)!)}`;
}

/** A full Git object id names one blob forever, so its decompiled document can stay cached. */
const fixedRevision = (rev: string) => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(rev);

/** The revision `revision_class_document` reads the working file from disk for. */
const WORKING_COPY_REVISION = "WT";

/**
 * A `.class` file's decompiled Java at `revision`, on the same backend path as any other
 * revision side (`WT` reads the working file). `null` when the class is absent there.
 */
async function readDecompiledClass(path: string, revision: string): Promise<string | null> {
  const repo = repoOf(path);
  if (!repo) throw new Error(tx`Cannot show ${path} at ${revision}: it is not in an open repository`);
  const uri = gitRevisionUri(repo, revision, path);
  try {
    // Moving revisions (HEAD, the index, the working copy) are read again: their URI names no
    // fixed blob.
    const doc = fixedRevision(revision) ? await virtualDocument(uri) : await call(commands.lspVirtualDocument(uri));
    return doc.text;
  } catch (error) {
    // Absent at the revision (an added or deleted class): the diff shows an empty side.
    if (isErrorKind(error, "notFound")) return null;
    throw error;
  }
}

export async function readDiffSide(path: string, side: DiffSide): Promise<string | null> {
  switch (side.type) {
    case "rev": {
      if (side.svn) return call(commands.svnRepositoryFileAt(side.svn.repo, side.svn.path, side.rev));
      const target = side.path ?? path;
      // A class is compared as the Java its revision decompiles to, not as blob bytes.
      if (isClassFile(target)) return readDecompiledClass(target, side.rev);
      return call(commands.vcsFileAt(target, side.rev));
    }
    case "worktree": {
      if (isClassFile(path)) return readDecompiledClass(path, WORKING_COPY_REVISION);
      const text = await readWorkingText(path);
      // A working copy's folder (a row for its properties) has no text on disk: its side is
      // its properties, as the working copy reads them.
      if (text === null && vcsKindOf(repoOf(path)) !== "git") {
        return call(commands.vcsFileAt(path, "WT")).catch(() => null);
      }
      return text;
    }
    case "file":
      if (isClassFile(side.path)) return readDecompiledClass(side.path, WORKING_COPY_REVISION);
      return readWorkingText(side.path);
    case "text":
      if (side.error) throw startUnavailable(side.error);
      return side.absent ? null : side.text;
    case "agentBase": {
      const cached = agentBases.get(side);
      if (cached?.path === path) return cached.text;
      const req = side.beforeTask
        ? typeof commands.agentBeforeText === "function"
          ? call(commands.agentBeforeText(side.task, path))
          : Promise.resolve(null)
        : call(commands.agentBaseText(side.task, path, side.view ?? null));
      const text = req.catch((error) => {
        agentBases.delete(side);
        // Recorded edits say with `hasBefore` whether there is an older version.
        if (side.beforeTask) return null;
        throw startUnavailable(errorMessage(error));
      });
      agentBases.set(side, { path, text });
      return text;
    }
    case "history":
      return call(commands.historyContent(side.id));
  }
}

export async function loadSide(path: string, side: DiffSide): Promise<string> {
  return (await readDiffSide(path, side)) ?? "";
}

/**
 * The file's git mode on `side` (`100644`, `100755`, `120000`…), `null` when the
 * side has no repository mode — non-git sides and absent files. When the texts
 * compare equal but the modes differ, the diff reports a mode-only change.
 */
export async function loadSideMode(path: string, side: DiffSide): Promise<string | null> {
  switch (side.type) {
    case "rev":
      if (side.svn) return null;
      return call(commands.vcsFileMode(side.path ?? path, side.rev)).catch(() => null);
    case "worktree":
      return call(commands.vcsFileMode(path, "WT")).catch(() => null);
    default:
      return null;
  }
}

export const isWorktree = (s: DiffSide) => s.type === "worktree";
/** Path of a side backed by a file on disk (editable in the diff), else null. */
export const sideFile = (s: DiffSide, path: string): string | null =>
  s.type === "worktree" ? path : s.type === "file" ? s.path : null;
export const isIndex = (s: DiffSide): s is Extract<DiffSide, { type: "rev" }> & { rev: ":0" | ":" } =>
  s.type === "rev" && (s.rev === ":0" || s.rev === ":");

/** The dominant line ending of `text` (`lf` for ties and no breaks), like the backend's detection. */
export function detectLineEnding(text: string): LineEnding {
  let lf = 0;
  let crlf = 0;
  let cr = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    if (ch === 10) lf++;
    else if (ch === 13) {
      if (text.charCodeAt(i + 1) === 10) {
        crlf++;
        i++;
      } else cr++;
    }
  }
  return lf >= crlf && lf >= cr ? "lf" : crlf >= cr ? "crLf" : "cr";
}

const EOL_BADGE: Record<LineEnding, string> = { lf: "LF", crLf: "CRLF", cr: "CR" };

const EOL_SEPARATOR: Record<LineEnding, string> = { lf: "\n", crLf: "\r\n", cr: "\r" };

/** Reconstruct a normalized document using its configured save separator. */
export function liveSideText(text: string, ending: LineEnding): string {
  return text.replace(/\n/g, EOL_SEPARATOR[ending]);
}

export function lineEndingBadge(text: string): string {
  const separators = new Set(text.match(/\r\n|\r|\n/g));
  return (
    Object.entries(EOL_SEPARATOR)
      .filter(([, separator]) => separators.has(separator))
      .map(([ending]) => EOL_BADGE[ending as LineEnding])
      .join(" / ") || "LF"
  );
}
