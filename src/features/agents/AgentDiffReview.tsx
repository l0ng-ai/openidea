/**
 * Inline diff commenting for agent change review (#8979): contributes the shared review gutter
 * ("+" on lines, drag/selection multiline comments, comment collapse/expand), inline comment
 * cards with Edit/Remove, context menu actions, and a standalone diff toolbar to send the
 * task's queued comments into its composer.
 */
import { useState } from "react";
import type { Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { DiffData } from "@/features/vcs/diffInput";
import {
  registerDiffViewerProvider,
  type DiffPaneInfo,
  type DiffPaneSide,
  type DiffViewerContribution,
  type DiffViewerHost,
} from "@/features/vcs/diffViewerProviders";
import { tx, useTx } from "@/platform/i18n";
import { Button, IconButton, type MenuItem } from "@/ui";
import { confirm } from "@/workbench/messages";
import { CommentEditor, submitShortcut } from "@/workbench/review/CommentEditor";
import { confirmDiscard } from "@/workbench/review/confirmDiscard";
import { inlineReview, ReviewInlays, toggleThreads } from "@/workbench/review/inlineReview";
import { commentRange, type LineRange } from "@/workbench/review/reviewGutter";
import reviewStyles from "@/workbench/review/review.module.css";
import sessionStyles from "./Session.module.css";
import {
  AGENT_CHANGE_REVIEW_CONTEXT,
  addAgentDiffComment,
  agentChangeReviewContext,
  clearAgentDiffComments,
  codeAt,
  consumeCommentFocus,
  fileDiffComments,
  fileDiffDrafts,
  findAgentDiffComments,
  mapAgentDiffCommentsForEdit,
  matchesDiffScope,
  openAgentDiffDraft,
  removeAgentDiffComment,
  removeAgentDiffDraft,
  startEditingAgentDiffComment,
  stopEditingAgentDiffComment,
  updateAgentDiffComment,
  updateAgentDiffDraftRange,
  useAgentDiffComments,
  type AgentChangeReviewContext,
  type AgentDiffBaseScope,
  type AgentDiffComment,
  type AgentDiffDraft,
} from "./diffReviewComments";
import { sendAgentDiffComments, useAgents } from "./store";

const commentKey = (comment: AgentDiffComment) => `agent-comment:${comment.id}`;

let nextReviewViewId = 1;

/** Active mounted views per `(taskId, path, side)` so live edits map store line ranges once. */
const activePaneViews = new Map<string, Set<EditorView>>();

function paneScopeKey(taskId: string, path: string, side: DiffPaneSide) {
  return `${taskId}\0${path}\0${side}`;
}

function registerPaneView(scopeKey: string, view: EditorView): () => void {
  let set = activePaneViews.get(scopeKey);
  if (!set) {
    set = new Set();
    activePaneViews.set(scopeKey, set);
  }
  set.add(view);
  return () => {
    const current = activePaneViews.get(scopeKey);
    if (!current) return;
    current.delete(view);
    if (current.size === 0) activePaneViews.delete(scopeKey);
  };
}

function isLeaderPaneView(scopeKey: string, view: EditorView): boolean {
  const first = activePaneViews.get(scopeKey)?.values().next().value;
  return first === view;
}

function formatLineLabel(comment: AgentDiffComment): string {
  const from = comment.start + 1;
  const to = comment.end + 1;
  const base = from === to ? tx`Line ${from}` : tx`Lines ${from}–${to}`;
  return comment.onBase ? `${base} (${tx("Before")})` : base;
}

/** Shared Send / Discard toolbar controls for queued diff comments on `taskId`. */
export function AgentDiffReviewActions({ taskId }: { taskId: string }) {
  const commentCount = useAgentDiffComments((s) => s.comments.get(taskId)?.length ?? 0);
  const taskArchived = useAgents((s) => s.tasks.get(taskId)?.status === "archived");
  if (commentCount === 0 || taskArchived) return null;
  const label =
    commentCount === 1 ? tx("Send 1 comment") : tx("Send {count} comments").replace("{count}", String(commentCount));
  const discard = async () => {
    const ok = await confirm({
      title: "Discard Comments",
      message:
        commentCount === 1
          ? tx("Discard the queued comment?")
          : tx("Discard all {count} queued comments?").replace("{count}", String(commentCount)),
      ok: "Discard",
      icon: "warning",
    });
    if (ok) clearAgentDiffComments(taskId, { keepDrafts: true });
  };
  return (
    <>
      <Button size="small" variant="primary" onClick={() => sendAgentDiffComments(taskId)}>
        {label}
      </Button>
      <IconButton size="small" icon="trash" title="Discard Comments" onClick={() => void discard()} />
    </>
  );
}

function CombinedDiffReviewToolbar({ items }: { items: readonly DiffData[] }) {
  let taskId: string | null = null;
  for (const item of items) {
    const ctx = agentChangeReviewContext(item);
    if (!ctx) return null;
    if (taskId === null) taskId = ctx.taskId;
    else if (taskId !== ctx.taskId) return null;
  }
  return taskId ? <AgentDiffReviewActions taskId={taskId} /> : null;
}

function QueuedCommentInlay({
  comment,
  viewId,
  onRestoreFocus,
}: {
  comment: AgentDiffComment;
  viewId: number;
  onRestoreFocus: () => void;
}) {
  const t = useTx();
  const editDraft = useAgentDiffComments((s) => s.editing.get(comment.taskId)?.get(comment.id) ?? null);
  const taskArchived = useAgents((s) => s.tasks.get(comment.taskId)?.status === "archived");
  const [focusRequest, setFocusRequest] = useState(0);

  if (editDraft) {
    return (
      <QueuedCommentEditInlay
        comment={comment}
        viewId={viewId}
        editDraft={editDraft}
        taskArchived={taskArchived}
        focusRequest={focusRequest}
        onRestoreFocus={onRestoreFocus}
      />
    );
  }

  return (
    <div className={reviewStyles.inlay} data-agent-comment-inlay={comment.id}>
      <div className={reviewStyles.thread} data-thread={comment.id}>
        <div className={reviewStyles.comment}>
          <strong>{formatLineLabel(comment)}</strong> <span className={reviewStyles.secondary}>{t("Pending")}</span>
          <div className={reviewStyles.body}>{comment.body}</div>
        </div>
        {!taskArchived && (
          <div className={sessionStyles.agentCommentFooter}>
            <button
              type="button"
              className={reviewStyles.link}
              onClick={() => {
                startEditingAgentDiffComment(comment.taskId, comment.id, viewId);
                setFocusRequest((n) => n + 1);
              }}
            >
              {t("Edit")}
            </button>
            <button
              type="button"
              className={reviewStyles.link}
              onClick={() => {
                removeAgentDiffComment(comment.taskId, comment.id);
                onRestoreFocus();
              }}
            >
              {t("Remove")}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

function QueuedCommentEditInlay({
  comment,
  viewId,
  editDraft,
  taskArchived,
  focusRequest,
  onRestoreFocus,
}: {
  comment: AgentDiffComment;
  viewId: number;
  editDraft: NonNullable<ReturnType<typeof startEditingAgentDiffComment>>;
  taskArchived: boolean;
  focusRequest: number;
  onRestoreFocus: () => void;
}) {
  const [initialFocus] = useState(() => consumeCommentFocus(`edit:${comment.id}`, viewId));
  return (
    <div className={reviewStyles.inlay} data-agent-comment-edit={comment.id}>
      <div className={reviewStyles.newComment}>
        <CommentEditor
          compact
          autoFocus={initialFocus || focusRequest > 0}
          path="openidea://agent-diff-comment-edit"
          draft={editDraft}
          focusRequest={focusRequest}
          submitDisabled={taskArchived}
          submitLabel="Save Changes"
          submitHint={tx`${submitShortcut()} to save changes`}
          onCancel={async () => {
            const currentText = editDraft.getState().text;
            if (currentText !== comment.body && !(await confirmDiscard(currentText))) return;
            stopEditingAgentDiffComment(comment.taskId, comment.id);
            onRestoreFocus();
          }}
          onSubmit={async (body) => {
            updateAgentDiffComment(comment.taskId, comment.id, body);
            onRestoreFocus();
          }}
        />
      </div>
    </div>
  );
}

function DraftCommentInlay({
  draft,
  viewId,
  canComment,
  focusRequest,
  onDiscard,
  onSubmitted,
}: {
  draft: AgentDiffDraft;
  viewId: number;
  canComment: boolean;
  focusRequest: number;
  onDiscard: () => void;
  onSubmitted: () => void;
}) {
  const [initialFocus] = useState(() => consumeCommentFocus(draft.key, viewId));
  return (
    <div className={reviewStyles.inlay} data-agent-new-comment={draft.key}>
      <div className={reviewStyles.newComment}>
        <CommentEditor
          compact
          autoFocus={initialFocus || focusRequest > 0}
          noCancelButton
          path="openidea://agent-diff-comment"
          placeholder="Write a comment for the agent…"
          submitDisabled={!canComment}
          draft={draft.field}
          focusRequest={focusRequest}
          submitLabel="Add Review Comment"
          submitHint={tx`${submitShortcut()} to comment`}
          onCancel={onDiscard}
          onSubmit={async (body) => {
            addAgentDiffComment({
              taskId: draft.taskId,
              path: draft.path,
              side: draft.side,
              start: draft.range.start,
              end: draft.range.end,
              code: draft.code,
              body,
              onBase: draft.onBase,
              commit: draft.commit,
              baseScope: draft.baseScope,
            });
            removeAgentDiffDraft(draft.taskId, draft.key);
            onSubmitted();
          }}
        />
      </div>
    </div>
  );
}

function StandaloneDiffReviewToolbar({
  taskId,
  path,
  commit,
  baseScope,
  navigate,
}: {
  taskId: string;
  path: string;
  commit: string | null;
  baseScope: AgentDiffBaseScope | null;
  navigate: (direction: -1 | 1) => void;
}) {
  const allComments = useAgentDiffComments((s) => s.comments.get(taskId));
  const totalCount = allComments?.length ?? 0;
  const fileCount = allComments?.filter((c) => matchesDiffScope(c, path, commit, baseScope)).length ?? 0;
  if (totalCount === 0) return null;
  return (
    <>
      {fileCount > 0 && (
        <>
          <IconButton icon="arrow-up" title="Previous Comment" size="small" onClick={() => navigate(-1)} />
          <IconButton icon="arrow-down" title="Next Comment" size="small" onClick={() => navigate(1)} />
        </>
      )}
      <AgentDiffReviewActions taskId={taskId} />
    </>
  );
}

export class AgentDiffReview implements DiffViewerContribution {
  private readonly viewId = nextReviewViewId++;
  private host?: DiffViewerHost;
  private readonly hidden = new Set<string>();
  private readonly focusRequests = new Map<string, number>();
  private lastNavigated?: string;
  private inEditorUpdate = false;
  private refreshScheduled = false;

  constructor(
    private readonly ctx: AgentChangeReviewContext,
    private readonly path: string,
  ) {}

  private scheduleRefresh() {
    if (this.refreshScheduled) return;
    this.refreshScheduled = true;
    queueMicrotask(() => {
      this.refreshScheduled = false;
      this.refresh();
    });
  }

  private commit(): string | null {
    return this.ctx.commit ?? null;
  }

  private baseScope(): AgentDiffBaseScope | null {
    return this.ctx.commit ? null : (this.ctx.baseScope ?? null);
  }

  private canComment(): boolean {
    const task = useAgents.getState().tasks.get(this.ctx.taskId);
    return !!task && task.status !== "archived";
  }

  private isOnBase(side: DiffPaneSide): boolean {
    return !!this.ctx.deleted || side === "left";
  }

  attach(host: DiffViewerHost) {
    this.host = host;
    const unregisterPanes: Array<() => void> = [];
    if (this.commit() === null) {
      for (const pane of host.panes()) {
        unregisterPanes.push(registerPaneView(paneScopeKey(this.ctx.taskId, this.path, pane.side), pane.view));
      }
      for (const side of ["left", "right"] as const) {
        findAgentDiffComments(this.ctx.taskId, this.path, side, host.doc(side), {
          onBase: this.isOnBase(side),
          baseScope: this.baseScope(),
        });
      }
    }
    this.refresh();
    const unsubComments = useAgentDiffComments.subscribe(() => {
      const liveComments = new Set(
        fileDiffComments(this.ctx.taskId, this.path, this.commit(), this.baseScope()).map(commentKey),
      );
      for (const key of this.hidden) if (!liveComments.has(key)) this.hidden.delete(key);
      const liveDrafts = new Set(
        fileDiffDrafts(this.ctx.taskId, this.path, this.commit(), this.baseScope()).map((d) => d.key),
      );
      for (const id of this.focusRequests.keys()) if (!liveDrafts.has(id)) this.focusRequests.delete(id);
      if (this.inEditorUpdate) this.scheduleRefresh();
      else this.refresh();
    });
    const unsubTask = useAgents.subscribe((s, prev) => {
      const nowArchived = s.tasks.get(this.ctx.taskId)?.status === "archived";
      const prevArchived = prev.tasks.get(this.ctx.taskId)?.status === "archived";
      const nowExists = s.tasks.has(this.ctx.taskId);
      const prevExists = prev.tasks.has(this.ctx.taskId);
      if (nowArchived !== prevArchived || nowExists !== prevExists) this.refresh();
    });
    return () => {
      unsubComments();
      unsubTask();
      for (const off of unregisterPanes) off();
      this.focusRequests.clear();
      this.host = undefined;
    };
  }

  extensions({ side, unified }: DiffPaneInfo): Extension {
    const reviewExt = inlineReview({
      requestNewComment: (range) => this.add(side, range),
      cancelNewComment: (line) => {
        const draft = fileDiffDrafts(this.ctx.taskId, this.path, this.commit(), this.baseScope()).find((d) => {
          const at = this.locateClamped(d.side, d.range.end);
          return at?.pane.side === side && at.line === line;
        });
        if (draft) void this.discard(draft);
      },
      toggleComments: (line) => {
        const ids = fileDiffComments(this.ctx.taskId, this.path, this.commit(), this.baseScope())
          .filter((c) => {
            const at = this.locateClamped(c.side, c.end);
            return at?.pane.side === side && at.line === line;
          })
          .map(commentKey);
        toggleThreads(this.hidden, ids);
        this.refresh();
      },
      adjustRange: (key, range) => {
        const draft = fileDiffDrafts(this.ctx.taskId, this.path, this.commit(), this.baseScope()).find(
          (d) => d.key === key,
        );
        if (!draft || draft.field.getState().busy) return;
        updateAgentDiffDraftRange(this.ctx.taskId, key, range, this.code(side, range));
      },
    });
    if (this.commit() !== null) return reviewExt;
    const scopeKey = paneScopeKey(this.ctx.taskId, this.path, side);
    const trackEdits = EditorView.updateListener.of((update) => {
      if (!update.docChanged) return;
      this.inEditorUpdate = true;
      let storeUpdated = false;
      try {
        if (isLeaderPaneView(scopeKey, update.view)) {
          storeUpdated = mapAgentDiffCommentsForEdit(
            this.ctx.taskId,
            this.path,
            side,
            update.startState.doc,
            update.state.doc,
            update.changes,
          );
        }
      } finally {
        this.inEditorUpdate = false;
      }
      // Keep reviewGutter's commentable line bounds and unified left-side gutter icons in sync
      // on every mounted view even when no stored comment range moved.
      const linesChanged = update.startState.doc.lines !== update.state.doc.lines;
      const unifiedWithLeft =
        unified &&
        (fileDiffComments(this.ctx.taskId, this.path, null, this.baseScope()).some((c) => c.side !== side) ||
          fileDiffDrafts(this.ctx.taskId, this.path, null, this.baseScope()).some((d) => d.side !== side));
      if (!storeUpdated && (linesChanged || unifiedWithLeft)) {
        this.scheduleRefresh();
      }
    });
    return [reviewExt, trackEdits];
  }

  private locateClamped(side: DiffPaneSide, line: number) {
    const host = this.host;
    if (!host) return null;
    const doc = host.doc(side);
    const maxLine = Math.max(0, doc.lines - 1);
    const clamped = Math.max(0, Math.min(line, maxLine));
    const at = host.locate(side, clamped);
    if (!at) return null;
    const paneMax = Math.max(0, at.pane.view.state.doc.lines - 1);
    return { pane: at.pane, line: Math.max(0, Math.min(at.line, paneMax)) };
  }

  private code(side: DiffPaneSide, range: LineRange): string | null {
    return this.host ? codeAt(this.host.doc(side), range) : null;
  }

  private add(side: DiffPaneSide, range: LineRange) {
    if (!this.canComment()) return;
    const { draft, created } = openAgentDiffDraft({
      taskId: this.ctx.taskId,
      path: this.path,
      side,
      range,
      code: this.code(side, range),
      onBase: this.isOnBase(side),
      commit: this.commit(),
      baseScope: this.baseScope(),
      focusViewId: this.viewId,
    });
    if (!created) {
      this.focusRequests.set(draft.key, (this.focusRequests.get(draft.key) ?? 0) + 1);
      this.refresh();
    }
  }

  private async discard(draft: AgentDiffDraft) {
    const { busy, text } = draft.field.getState();
    if (busy || !(await confirmDiscard(text)) || draft.field.getState().busy) return;
    removeAgentDiffDraft(this.ctx.taskId, draft.key);
    this.locateClamped(draft.side, draft.range.end)?.pane.view.focus();
  }

  private renderDraft(draft: AgentDiffDraft) {
    return (
      <DraftCommentInlay
        draft={draft}
        viewId={this.viewId}
        canComment={this.canComment()}
        focusRequest={this.focusRequests.get(draft.key) ?? 0}
        onDiscard={() => void this.discard(draft)}
        onSubmitted={() => this.locateClamped(draft.side, draft.range.end)?.pane.view.focus()}
      />
    );
  }

  private refresh() {
    const host = this.host;
    if (!host) return;
    const canComment = this.canComment();
    const comments = fileDiffComments(this.ctx.taskId, this.path, this.commit(), this.baseScope());
    const drafts = fileDiffDrafts(this.ctx.taskId, this.path, this.commit(), this.baseScope());
    for (const pane of host.panes()) {
      const review = new ReviewInlays(this.hidden);
      for (const comment of comments) {
        const at = this.locateClamped(comment.side, comment.end);
        if (at?.pane.side !== pane.side) continue;
        review.thread({
          key: commentKey(comment),
          line: at.line,
          content: (
            <QueuedCommentInlay
              comment={comment}
              viewId={this.viewId}
              onRestoreFocus={() => this.locateClamped(comment.side, comment.end)?.pane.view.focus()}
            />
          ),
        });
      }
      for (const draft of drafts) {
        const at = this.locateClamped(draft.side, draft.range.end);
        if (at?.pane.side !== pane.side) continue;
        const paneMax = Math.max(0, pane.view.state.doc.lines - 1);
        const clampedRange = {
          start: Math.max(0, Math.min(draft.range.start, paneMax)),
          end: Math.max(0, Math.min(draft.range.end, paneMax)),
        };
        review.draft(
          { key: draft.key, line: at.line, content: this.renderDraft(draft) },
          draft.side === pane.side
            ? {
                range: clampedRange,
                adjustable: true,
                tooltip: tx("Drag to select several lines for commenting"),
              }
            : null,
        );
      }
      pane.view.dispatch({
        effects: review.effects(canComment ? [{ start: 0, end: pane.view.state.doc.lines }] : []),
      });
    }
  }

  contextMenuItems({ side, line }: { side: DiffPaneSide; line: number }): MenuItem[] {
    const pane = this.host?.panes().find((p) => p.side === side);
    if (!pane || !this.canComment()) return [];
    return [false, true].map((multiline) => {
      const range = commentRange(pane.view.state, multiline, line);
      return {
        id: multiline ? "agents.review.addRange" : "agents.review.addComment",
        label: multiline ? "Add Multiline Review Comment" : "Add Review Comment",
        disabled: !range,
        run: () => {
          if (range) this.add(side, range);
        },
      };
    });
  }

  private navigate(direction: -1 | 1) {
    const host = this.host;
    if (!host) return;
    const position = (c: AgentDiffComment) => this.locateClamped(c.side, c.end)?.line ?? c.end;
    const comments = [...fileDiffComments(this.ctx.taskId, this.path, this.commit(), this.baseScope())].sort(
      (a, b) => position(a) - position(b) || a.createdMs - b.createdMs,
    );
    if (!comments.length) return;
    const last = comments.findIndex((c) => c.id === this.lastNavigated);
    const index =
      last < 0 ? (direction === 1 ? 0 : comments.length - 1) : (last + direction + comments.length) % comments.length;
    const target = comments[index];
    if (!target) return;
    this.lastNavigated = target.id;
    if (this.hidden.delete(commentKey(target))) this.refresh();
    const at = this.locateClamped(target.side, target.end);
    if (at) host.reveal(at.pane.side, at.line);
  }

  readonly Toolbar = () => (
    <StandaloneDiffReviewToolbar
      taskId={this.ctx.taskId}
      path={this.path}
      commit={this.commit()}
      baseScope={this.baseScope()}
      navigate={(dir) => this.navigate(dir)}
    />
  );
}

/** Registers the diff viewer provider that adds inline commenting to agent change review diffs. */
export function activateAgentDiffReview(): () => void {
  return registerDiffViewerProvider({
    id: AGENT_CHANGE_REVIEW_CONTEXT,
    create: (data) => {
      const ctx = agentChangeReviewContext(data);
      return ctx ? new AgentDiffReview(ctx, data.path) : null;
    },
    CombinedToolbar: CombinedDiffReviewToolbar,
  });
}
