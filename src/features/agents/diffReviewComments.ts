/**
 * Local inline review comments on an agent task's diff lines (#8979): queued per task across
 * files (surviving CombinedDiff virtualization, split/unified switches, and standalone diff tabs),
 * editable and removable until sent together to the task's composer using Send to Agent references.
 */
import type { ChangeDesc, Text } from "@codemirror/state";
import { create } from "zustand";
import type { DiffData } from "@/features/vcs/diffInput";
import type { DiffPaneSide } from "@/features/vcs/diffViewerProviders";
import { setContext } from "@/platform/context";
import { createCommentDraft, type CommentDraft } from "@/workbench/review/commentDraft";
import type { LineRange } from "@/workbench/review/reviewGutter";
import { mentionOf, referenceOf, type FileRef, type ReferenceRoots } from "./composerModel";

export const AGENT_CHANGE_REVIEW_CONTEXT = "agents.changeReview";

/** Which base snapshot the left pane shows for a non-commit agent diff. */
export type AgentDiffBaseScope = "sinceStart" | "lastTurn" | "head" | "beforeTask";

export type AgentChangeReviewContext = {
  kind: typeof AGENT_CHANGE_REVIEW_CONTEXT;
  taskId: string;
  /** Commit SHA when reviewing a single commit in grouped view; omitted for working-tree diffs. */
  commit?: string;
  /** Which base snapshot the left pane displays (keeps before-side comments bound to their base). */
  baseScope?: AgentDiffBaseScope;
  /** True when the diff is a deleted one-sided file whose single pane displays removed content. */
  deleted?: boolean;
};

export function agentChangeReviewContextData(
  taskId: string,
  opts?: { commit?: string | null; baseScope?: AgentDiffBaseScope; deleted?: boolean },
): AgentChangeReviewContext {
  return {
    kind: AGENT_CHANGE_REVIEW_CONTEXT,
    taskId,
    ...(opts?.commit ? { commit: opts.commit } : {}),
    ...(opts?.baseScope ? { baseScope: opts.baseScope } : {}),
    ...(opts?.deleted ? { deleted: true } : {}),
  };
}

function isBaseScope(v: unknown): v is AgentDiffBaseScope {
  return v === "sinceStart" || v === "lastTurn" || v === "head" || v === "beforeTask";
}

export function agentChangeReviewContext(data: DiffData): AgentChangeReviewContext | null {
  const c = data.context;
  if (c?.kind !== AGENT_CHANGE_REVIEW_CONTEXT || typeof c.taskId !== "string" || !c.taskId) return null;
  return {
    kind: AGENT_CHANGE_REVIEW_CONTEXT,
    taskId: c.taskId,
    commit: typeof c.commit === "string" && c.commit ? c.commit : undefined,
    baseScope: isBaseScope(c.baseScope) ? c.baseScope : undefined,
    deleted: c.deleted === true ? true : undefined,
  };
}

export interface AgentDiffComment {
  id: string;
  taskId: string;
  path: string;
  /** Pane side in DiffViewerHost ("left" = before/base, "right" = current/after or deleted-file pane). */
  side: DiffPaneSide;
  /** 0-based inclusive start line. */
  start: number;
  /** 0-based inclusive end line. */
  end: number;
  /** The text of the lines, which finds them again after the file changed. */
  code: string | null;
  body: string;
  /** True when placed on base/removed lines (left side of a two-sided diff, or a deleted file). */
  onBase: boolean;
  /** Commit SHA if placed on a commit diff in grouped view, else null. */
  commit: string | null;
  /** Base snapshot identity when `commit === null` (isolates `onBase` comments across base views). */
  baseScope: AgentDiffBaseScope | null;
  createdMs: number;
}

export interface AgentDiffDraft {
  key: string;
  taskId: string;
  path: string;
  side: DiffPaneSide;
  range: LineRange;
  code: string | null;
  onBase: boolean;
  commit: string | null;
  baseScope: AgentDiffBaseScope | null;
  field: CommentDraft;
}

interface AgentDiffCommentsState {
  /** Queued comments by taskId. */
  comments: Map<string, readonly AgentDiffComment[]>;
  /** Open new-comment inline drafts by taskId -> draft.key. */
  drafts: Map<string, Map<string, AgentDiffDraft>>;
  /** Active edit drafts for queued comments by taskId -> comment.id. */
  editing: Map<string, Map<string, CommentDraft>>;
  /** Monotonic counter bumped on in-place draft range updates so subscribers refresh. */
  revision: number;
}

const EMPTY_COMMENTS: readonly AgentDiffComment[] = [];

let nextId = 1;

/**
 * One-shot focus tokens scoped to the initiating `AgentDiffReview` view (`viewId`) so neither
 * virtualized block remounts nor sibling mounted views of the same file steal keyboard focus.
 */
const pendingFocus = new Map<string, number>();

export function markCommentFocus(key: string, viewId: number): void {
  pendingFocus.set(key, viewId);
}

export function consumeCommentFocus(key: string, viewId: number): boolean {
  if (pendingFocus.get(key) !== viewId) return false;
  pendingFocus.delete(key);
  return true;
}

export const useAgentDiffComments = create<AgentDiffCommentsState>(() => ({
  comments: new Map(),
  drafts: new Map(),
  editing: new Map(),
  revision: 0,
}));

const hasText = (field: CommentDraft) => field.getState().busy || !!field.getState().text.trim();

/** Closing the window asks first while there are comments it would lose. */
function syncUnsentContext() {
  const { comments, drafts } = useAgentDiffComments.getState();
  setContext(
    "unsentAgentComments",
    comments.size > 0 || [...drafts.values()].some((task) => [...task.values()].some((d) => hasText(d.field))),
  );
}

useAgentDiffComments.subscribe(syncUnsentContext);

export function taskDiffComments(taskId: string): readonly AgentDiffComment[] {
  return useAgentDiffComments.getState().comments.get(taskId) ?? EMPTY_COMMENTS;
}

/**
 * Whether a comment or draft belongs to the diff for `(path, commit, baseScope)`.
 * Working-tree right-side comments (`!onBase && commit === null`) remain visible across base views
 * (`sinceStart`, `lastTurn`, `head`, `beforeTask`), while `onBase` comments stay bound to their
 * exact base snapshot so they never anchor to unrelated lines of another base revision.
 */
export function matchesDiffScope(
  item: Pick<AgentDiffComment, "path" | "commit" | "onBase" | "baseScope">,
  path: string,
  commit: string | null = null,
  baseScope: AgentDiffBaseScope | null = null,
): boolean {
  if (item.path !== path || item.commit !== commit) return false;
  if (commit === null && item.onBase && baseScope !== null && item.baseScope !== null) {
    return item.baseScope === baseScope;
  }
  return true;
}

export function fileDiffComments(
  taskId: string,
  path: string,
  commit: string | null = null,
  baseScope: AgentDiffBaseScope | null = null,
): readonly AgentDiffComment[] {
  const list = taskDiffComments(taskId);
  return list.filter((c) => matchesDiffScope(c, path, commit, baseScope));
}

export function fileDiffDrafts(
  taskId: string,
  path: string,
  commit: string | null = null,
  baseScope: AgentDiffBaseScope | null = null,
): readonly AgentDiffDraft[] {
  const map = useAgentDiffComments.getState().drafts.get(taskId);
  if (!map || map.size === 0) return [];
  const out: AgentDiffDraft[] = [];
  for (const d of map.values()) {
    if (matchesDiffScope(d, path, commit, baseScope)) out.push(d);
  }
  return out;
}

export function addAgentDiffComment(input: {
  taskId: string;
  path: string;
  side: DiffPaneSide;
  start: number;
  end: number;
  code?: string | null;
  body: string;
  onBase: boolean;
  commit: string | null;
  baseScope?: AgentDiffBaseScope | null;
}): AgentDiffComment | null {
  const trimmed = input.body.trim();
  if (!trimmed) return null;
  const start = Math.max(0, Math.min(input.start, input.end));
  const end = Math.max(0, Math.max(input.start, input.end));
  const comment: AgentDiffComment = {
    id: `adc-${nextId++}`,
    taskId: input.taskId,
    path: input.path,
    side: input.side,
    start,
    end,
    code: input.code ?? null,
    body: trimmed,
    onBase: input.onBase,
    commit: input.commit,
    baseScope: input.commit ? null : (input.baseScope ?? null),
    createdMs: Date.now(),
  };
  useAgentDiffComments.setState((s) => {
    const comments = new Map(s.comments);
    comments.set(input.taskId, [...(comments.get(input.taskId) ?? EMPTY_COMMENTS), comment]);
    return { comments, revision: s.revision + 1 };
  });
  return comment;
}

export function updateAgentDiffComment(taskId: string, commentId: string, body: string): boolean {
  const trimmed = body.trim();
  if (!trimmed) return false;
  let updated = false;
  useAgentDiffComments.setState((s) => {
    const list = s.comments.get(taskId);
    if (!list?.some((c) => c.id === commentId)) return s;
    updated = true;
    const comments = new Map(s.comments);
    comments.set(
      taskId,
      list.map((c) => (c.id === commentId ? { ...c, body: trimmed } : c)),
    );
    const editing = new Map(s.editing);
    const taskEdits = editing.get(taskId);
    if (taskEdits?.has(commentId)) {
      const next = new Map(taskEdits);
      next.delete(commentId);
      if (next.size) editing.set(taskId, next);
      else editing.delete(taskId);
    }
    return { comments, editing, revision: s.revision + 1 };
  });
  return updated;
}

export function removeAgentDiffComment(taskId: string, commentId: string): void {
  useAgentDiffComments.setState((s) => {
    const list = s.comments.get(taskId);
    if (!list?.some((c) => c.id === commentId)) return s;
    const comments = new Map(s.comments);
    const next = list.filter((c) => c.id !== commentId);
    if (next.length) comments.set(taskId, next);
    else comments.delete(taskId);
    const editing = new Map(s.editing);
    const taskEdits = editing.get(taskId);
    if (taskEdits?.has(commentId)) {
      const nextEdits = new Map(taskEdits);
      nextEdits.delete(commentId);
      if (nextEdits.size) editing.set(taskId, nextEdits);
      else editing.delete(taskId);
    }
    return { comments, editing, revision: s.revision + 1 };
  });
}

export function clearAgentDiffComments(taskId: string, opts?: { keepDrafts?: boolean }): void {
  useAgentDiffComments.setState((s) => {
    const hasComments = s.comments.has(taskId);
    const hasDrafts = !opts?.keepDrafts && s.drafts.has(taskId);
    const hasEdits = s.editing.has(taskId);
    if (!hasComments && !hasDrafts && !hasEdits) return s;
    const comments = new Map(s.comments);
    comments.delete(taskId);
    const editing = new Map(s.editing);
    editing.delete(taskId);
    const drafts = opts?.keepDrafts ? s.drafts : new Map(s.drafts);
    if (!opts?.keepDrafts) drafts.delete(taskId);
    return { comments, drafts, editing, revision: s.revision + 1 };
  });
}

export function resetAgentDiffComments(): void {
  pendingFocus.clear();
  useAgentDiffComments.setState({
    comments: new Map(),
    drafts: new Map(),
    editing: new Map(),
    revision: 0,
  });
}

export function openAgentDiffDraft(input: {
  taskId: string;
  path: string;
  side: DiffPaneSide;
  range: LineRange;
  code?: string | null;
  onBase: boolean;
  commit: string | null;
  baseScope?: AgentDiffBaseScope | null;
  focusViewId?: number;
}): { draft: AgentDiffDraft; created: boolean } {
  const baseScope = input.commit ? null : (input.baseScope ?? null);
  const existing = fileDiffDrafts(input.taskId, input.path, input.commit, baseScope).find(
    (d) => d.side === input.side && d.range.end === input.range.end,
  );
  if (existing) return { draft: existing, created: false };
  const range = {
    start: Math.max(0, Math.min(input.range.start, input.range.end)),
    end: Math.max(0, Math.max(input.range.start, input.range.end)),
  };
  const draft: AgentDiffDraft = {
    key: `add:${nextId++}`,
    taskId: input.taskId,
    path: input.path,
    side: input.side,
    range,
    code: input.code ?? null,
    onBase: input.onBase,
    commit: input.commit,
    baseScope,
    field: createCommentDraft(),
  };
  draft.field.subscribe(syncUnsentContext);
  if (input.focusViewId !== undefined) markCommentFocus(draft.key, input.focusViewId);
  useAgentDiffComments.setState((s) => {
    const drafts = new Map(s.drafts);
    const taskDrafts = new Map(drafts.get(input.taskId));
    taskDrafts.set(draft.key, draft);
    drafts.set(input.taskId, taskDrafts);
    return { drafts, revision: s.revision + 1 };
  });
  return { draft, created: true };
}

export function removeAgentDiffDraft(taskId: string, key: string): void {
  pendingFocus.delete(key);
  useAgentDiffComments.setState((s) => {
    const taskDrafts = s.drafts.get(taskId);
    if (!taskDrafts?.has(key)) return s;
    const drafts = new Map(s.drafts);
    const next = new Map(taskDrafts);
    next.delete(key);
    if (next.size) drafts.set(taskId, next);
    else drafts.delete(taskId);
    return { drafts, revision: s.revision + 1 };
  });
}

export function updateAgentDiffDraftRange(
  taskId: string,
  key: string,
  range: LineRange,
  code: string | null = null,
): void {
  useAgentDiffComments.setState((s) => {
    const taskDrafts = s.drafts.get(taskId);
    const draft = taskDrafts?.get(key);
    if (!draft) return s;
    const start = Math.max(0, Math.min(range.start, range.end));
    const end = Math.max(0, Math.max(range.start, range.end));
    if (draft.range.start === start && draft.range.end === end) return s;
    const conflict = [...taskDrafts!.values()].some(
      (other) =>
        other.key !== key &&
        matchesDiffScope(other, draft.path, draft.commit, draft.baseScope) &&
        other.side === draft.side &&
        other.range.end === end,
    );
    if (conflict) return s;
    const drafts = new Map(s.drafts);
    const next = new Map(taskDrafts);
    next.set(key, { ...draft, range: { start, end }, code });
    drafts.set(taskId, next);
    return { drafts, revision: s.revision + 1 };
  });
}

export function startEditingAgentDiffComment(
  taskId: string,
  commentId: string,
  focusViewId?: number,
): CommentDraft | null {
  const comment = taskDiffComments(taskId).find((c) => c.id === commentId);
  if (!comment) return null;
  const existing = useAgentDiffComments.getState().editing.get(taskId)?.get(commentId);
  if (existing) return existing;
  const field = createCommentDraft(comment.body);
  if (focusViewId !== undefined) markCommentFocus(`edit:${commentId}`, focusViewId);
  useAgentDiffComments.setState((s) => {
    const editing = new Map(s.editing);
    const taskEdits = new Map(editing.get(taskId));
    taskEdits.set(commentId, field);
    editing.set(taskId, taskEdits);
    return { editing, revision: s.revision + 1 };
  });
  return field;
}

export function stopEditingAgentDiffComment(taskId: string, commentId: string): void {
  pendingFocus.delete(`edit:${commentId}`);
  useAgentDiffComments.setState((s) => {
    const taskEdits = s.editing.get(taskId);
    if (!taskEdits?.has(commentId)) return s;
    const editing = new Map(s.editing);
    const next = new Map(taskEdits);
    next.delete(commentId);
    if (next.size) editing.set(taskId, next);
    else editing.delete(taskId);
    return { editing, revision: s.revision + 1 };
  });
}

/**
 * Maps a 0-based inclusive line range across a CodeMirror document edit so inline comments
 * stay anchored when lines are inserted or deleted above/inside them.
 */
export function mapLineRange(oldDoc: Text, newDoc: Text, changes: ChangeDesc, range: LineRange): LineRange {
  if (oldDoc.lines === 0 || newDoc.lines === 0) return { start: 0, end: 0 };
  const clampedStart = Math.max(0, Math.min(range.start, oldDoc.lines - 1));
  const clampedEnd = Math.max(clampedStart, Math.min(range.end, oldDoc.lines - 1));
  const oldFrom = oldDoc.line(clampedStart + 1).from;
  const oldTo = oldDoc.line(clampedEnd + 1).to;
  const newFrom = Math.min(changes.mapPos(oldFrom, 1), newDoc.length);
  const newTo = Math.min(changes.mapPos(oldTo, -1), newDoc.length);
  if (newTo < newFrom) {
    const line = newDoc.lineAt(newFrom).number - 1;
    return { start: line, end: line };
  }
  const start = newDoc.lineAt(newFrom).number - 1;
  const end = Math.max(start, newDoc.lineAt(newTo).number - 1);
  return { start, end };
}

/** The text of `range`; null when `doc` is too short for it. */
export const codeAt = (doc: Text, { start, end }: LineRange) =>
  end < doc.lines ? doc.sliceString(doc.line(start + 1).from, doc.line(end + 1).to) : null;

/** The lines of `doc` nearest to `range` that read `code`, else `range`. */
export function findLines(doc: Text, range: LineRange, code: string): LineRange {
  if (codeAt(doc, range) === code) return range;
  const length = range.end - range.start;
  let nearest: number | null = null;
  for (let start = 0; start + length < doc.lines; start++) {
    if (nearest !== null && Math.abs(start - range.start) >= Math.abs(nearest - range.start)) continue;
    if (codeAt(doc, { start, end: start + length }) === code) nearest = start;
  }
  return nearest === null ? range : { start: nearest, end: nearest + length };
}

/**
 * Updates queued working-tree comments & drafts on `(taskId, path, side)` across a live doc edit.
 * Returns `true` when the store state changed (and subscribers were notified).
 */
export function mapAgentDiffCommentsForEdit(
  taskId: string,
  path: string,
  side: DiffPaneSide,
  oldDoc: Text,
  newDoc: Text,
  changes: ChangeDesc,
): boolean {
  return moveAgentDiffComments(taskId, path, side, (range) => {
    const next = mapLineRange(oldDoc, newDoc, changes, range);
    return { range: next, code: codeAt(newDoc, next) };
  });
}

/**
 * Finds the lines of working-tree comments & drafts again in `doc`, which may have changed while no
 * diff showed it. Rewritten lines keep their numbers.
 */
export function findAgentDiffComments(
  taskId: string,
  path: string,
  side: DiffPaneSide,
  doc: Text,
  { onBase, baseScope }: Pick<AgentDiffComment, "onBase" | "baseScope">,
): void {
  moveAgentDiffComments(taskId, path, side, (range, item) =>
    item.code && item.onBase === onBase && matchesDiffScope(item, path, null, baseScope)
      ? { range: findLines(doc, range, item.code), code: item.code }
      : { range, code: item.code },
  );
}

function moveAgentDiffComments(
  taskId: string,
  path: string,
  side: DiffPaneSide,
  move: (range: LineRange, item: AgentDiffComment | AgentDiffDraft) => { range: LineRange; code: string | null },
): boolean {
  let didChange = false;
  useAgentDiffComments.setState((s) => {
    const list = s.comments.get(taskId);
    const taskDrafts = s.drafts.get(taskId);
    let changed = false;

    let nextComments = s.comments;
    if (list?.length) {
      const mapped = list.map((c) => {
        if (c.path !== path || c.commit !== null || c.side !== side) return c;
        const { range: nextRange, code } = move({ start: c.start, end: c.end }, c);
        if (nextRange.start === c.start && nextRange.end === c.end && code === c.code) return c;
        changed = true;
        return { ...c, start: nextRange.start, end: nextRange.end, code };
      });
      if (changed) {
        nextComments = new Map(s.comments);
        nextComments.set(taskId, mapped);
      }
    }

    let nextDrafts = s.drafts;
    if (taskDrafts?.size) {
      let draftsChanged = false;
      const mappedDrafts = new Map(taskDrafts);
      for (const [k, d] of taskDrafts) {
        if (d.path !== path || d.commit !== null || d.side !== side) continue;
        const { range: nextRange, code } = move(d.range, d);
        if (nextRange.start === d.range.start && nextRange.end === d.range.end && code === d.code) continue;
        draftsChanged = true;
        mappedDrafts.set(k, { ...d, range: nextRange, code });
      }
      if (draftsChanged) {
        changed = true;
        nextDrafts = new Map(s.drafts);
        nextDrafts.set(taskId, mappedDrafts);
      }
    }

    didChange = changed;
    return changed ? { comments: nextComments, drafts: nextDrafts, revision: s.revision + 1 } : s;
  });
  return didChange;
}

/** Commits any non-empty open inline comment edits for `taskId` before sending. */
export function commitEditingAgentDiffComments(taskId: string): void {
  const edits = useAgentDiffComments.getState().editing.get(taskId);
  if (!edits || edits.size === 0) return;
  for (const [commentId, draft] of [...edits.entries()]) {
    const trimmed = draft.getState().text.trim();
    if (trimmed) updateAgentDiffComment(taskId, commentId, trimmed);
    else stopEditingAgentDiffComment(taskId, commentId);
  }
}

export interface FormattedReviewComments {
  text: string;
  files: FileRef[];
  count: number;
}

/**
 * Formats queued diff comments in the exact `@rel:lines` reference syntax used by Send to Agent
 * (`mentionOf` / `referenceOf`), sorted deterministically by file and line range.
 */
export function formatAgentDiffComments(
  comments: readonly AgentDiffComment[],
  roots: ReferenceRoots,
  fileOrder?: readonly string[],
): FormattedReviewComments {
  if (!comments.length) return { text: "", files: [], count: 0 };
  const order = fileOrder ? new Map<string, number>() : null;
  if (order && fileOrder) {
    fileOrder.forEach((p, i) => {
      if (!order.has(p)) order.set(p, i);
    });
  }
  const sorted = [...comments].sort((a, b) => {
    const oa = order?.get(a.path) ?? Number.MAX_SAFE_INTEGER;
    const ob = order?.get(b.path) ?? Number.MAX_SAFE_INTEGER;
    return oa - ob || a.path.localeCompare(b.path) || a.start - b.start || a.end - b.end || a.createdMs - b.createdMs;
  });

  const files: FileRef[] = [];
  const seenFiles = new Set<string>();
  const blocks: string[] = [];

  for (const comment of sorted) {
    const lines = { from: comment.start + 1, to: comment.end + 1 };
    const ref = roots.root ? referenceOf(roots, comment.path) : null;
    let header: string;
    if (ref) {
      if (!seenFiles.has(`${ref.path}\0${ref.rel}`)) {
        seenFiles.add(`${ref.path}\0${ref.rel}`);
        files.push({ path: ref.path, rel: ref.rel });
      }
      header = mentionOf(ref.rel, lines);
    } else {
      const range = lines.from === lines.to ? `${lines.from}` : `${lines.from}-${lines.to}`;
      header = `${comment.path}:${range}`;
    }
    const qualifiers: string[] = [];
    if (comment.onBase) qualifiers.push("before");
    if (comment.commit) qualifiers.push(`commit ${comment.commit.slice(0, 7)}`);
    if (qualifiers.length) header = `${header} (${qualifiers.join(", ")})`;

    const body = comment.body.trim();
    blocks.push(body.includes("\n") ? `${header}\n${body}` : `${header} ${body}`);
  }

  return { text: blocks.join("\n\n"), files, count: sorted.length };
}
