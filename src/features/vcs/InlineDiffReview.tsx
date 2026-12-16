import { useState, useSyncExternalStore } from "react";
import type { ReviewThread as Thread } from "@/bindings";
import { tx, useTx } from "@/platform/i18n";
import { IconButton, type MenuItem } from "@/ui";
import { CommentEditor, submitShortcut } from "@/workbench/review/CommentEditor";
import { confirmDiscard } from "@/workbench/review/confirmDiscard";
import type { DiffReviewSession, LineDraft } from "@/workbench/review/diffSession";
import { inlineReview, ReviewInlays, toggleThreads } from "@/workbench/review/inlineReview";
import { commentRange, type LineRange } from "@/workbench/review/reviewGutter";
import { ReviewThread } from "@/workbench/review/ReviewThread";
import styles from "@/workbench/review/review.module.css";
import type { DiffPaneInfo, DiffPaneSide, DiffViewerContribution, DiffViewerHost } from "./diffViewerProviders";

const threadKey = (thread: Thread) => "thread:" + thread.id;

function Discussion({ session, thread }: { session: DiffReviewSession; thread: Thread }) {
  const t = useTx();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const toggle = async () => {
    setBusy(true);
    setError(undefined);
    try {
      await session.submit({ kind: "setResolved", thread: thread.id, resolved: !thread.resolved });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className={styles.inlay} data-thread-inlay={thread.id}>
      <ReviewThread
        id={thread.id}
        comments={thread.comments.map((c, i) => ({ ...c, id: String(i) }))}
        renderComment={(c, first) => (
          <div className={styles.comment}>
            <strong>{c.author}</strong> <span className={styles.secondary}>{c.date}</span>
            {first && thread.resolved && <span className={styles.secondary}> {t("Resolved")}</span>}
            <div className={styles.body}>{c.body}</div>
          </div>
        )}
        renderReply={
          thread.canReply || session.hasReply(thread.id)
            ? (cancel) => {
                const reply = session.reply(thread.id);
                return (
                  <CommentEditor
                    compact
                    autoFocus
                    path="openidea://diff-review-reply"
                    submitLabel="Reply"
                    submitHint={tx`${submitShortcut()} to reply`}
                    draft={reply}
                    submitDisabled={!thread.canReply}
                    clearOnSubmit
                    onCancel={async () => {
                      if (await confirmDiscard(reply.getState().text)) {
                        reply.setState({ text: "", error: null });
                        cancel();
                      }
                    }}
                    onSubmit={async (body) => {
                      await session.submit({ kind: "reply", thread: thread.id, body });
                      cancel();
                    }}
                  />
                );
              }
            : undefined
        }
        resolve={thread.canResolve ? { label: thread.resolved ? "Unresolve" : "Resolve", busy, toggle } : undefined}
        error={error}
      />
    </div>
  );
}

export class InlineDiffReview implements DiffViewerContribution {
  private host?: DiffViewerHost;
  private readonly hidden = new Set<string>();
  private readonly focusRequests = new Map<string, number>();
  private last?: string;

  constructor(private readonly session: DiffReviewSession) {}

  attach(host: DiffViewerHost) {
    this.host = host;
    this.refresh();
    const unsubscribe = this.session.subscribe(() => {
      const threads = this.session.current().threads;
      const live = new Set(threads.map(threadKey));
      for (const key of this.hidden) if (!live.has(key)) this.hidden.delete(key);
      for (const id of this.focusRequests.keys()) if (!this.session.drafts.has(id)) this.focusRequests.delete(id);
      this.refresh();
    });
    return () => {
      unsubscribe();
      this.host = undefined;
    };
  }

  extensions({ side }: DiffPaneInfo) {
    return inlineReview({
      requestNewComment: (range) => this.add(side, range),
      cancelNewComment: (line) => {
        const draft = [...this.session.drafts.values()].find((d) => {
          const at = this.host?.locate(d.side, d.range.end);
          return at?.pane.side === side && at.line === line;
        });
        if (draft) void this.discard(draft);
      },
      toggleComments: (line) => {
        const ids = this.session
          .current()
          .threads.filter((t) => {
            const at = this.host?.locate(t.side, t.end);
            return at?.pane.side === side && at.line === line;
          })
          .map(threadKey);
        toggleThreads(this.hidden, ids);
        this.refresh();
      },
      adjustRange: (key, range) => {
        const draft = this.session.drafts.get(key);
        if (!draft || draft.field.getState().busy || (this.at(side, range.end) && range.end !== draft.range.end))
          return;
        draft.range = range;
        this.session.refresh();
      },
    });
  }

  private at(side: DiffPaneSide, line: number) {
    return [...this.session.drafts.values()].find((d) => d.side === side && d.range.end === line);
  }

  private add(side: DiffPaneSide, range: LineRange) {
    if (!this.session.current().canComment) return;
    const existing = this.at(side, range.end);
    if (!existing) return this.session.addDraft(side, range);
    this.focusRequests.set(existing.key, (this.focusRequests.get(existing.key) ?? 0) + 1);
    this.refresh();
  }

  private async discard(d: LineDraft) {
    const { busy, text } = d.field.getState();
    if (busy || !(await confirmDiscard(text)) || d.field.getState().busy) return;
    this.session.removeDraft(d.key);
    this.host?.locate(d.side, d.range.end)?.pane.view.focus();
  }

  private editor(d: LineDraft) {
    return (
      <div className={styles.inlay} data-new-comment={d.key}>
        <div className={styles.newComment}>
          <CommentEditor
            compact
            autoFocus
            noCancelButton
            path="openidea://diff-review-comment"
            submitDisabled={!this.session.current().canComment}
            draft={d.field}
            focusRequest={this.focusRequests.get(d.key) ?? 0}
            submitLabel="Add Review Comment"
            submitHint={tx`${submitShortcut()} to comment`}
            onCancel={() => void this.discard(d)}
            onSubmit={async (body) => {
              await this.session.submit({ kind: "comment", side: d.side, ...d.range, body });
              this.session.removeDraft(d.key);
            }}
          />
        </div>
      </div>
    );
  }

  private refresh() {
    const host = this.host;
    if (!host) return;
    const { threads, canComment } = this.session.current();
    for (const pane of host.panes()) {
      const review = new ReviewInlays(this.hidden);
      for (const thread of threads) {
        const at = host.locate(thread.side, thread.end);
        if (at?.pane.side !== pane.side) continue;
        review.thread({
          key: threadKey(thread),
          line: at.line,
          content: <Discussion session={this.session} thread={thread} />,
        });
      }
      for (const draft of this.session.drafts.values()) {
        const at = host.locate(draft.side, draft.range.end);
        if (at?.pane.side !== pane.side) continue;
        // Unified mode projects left-side discussions onto right-side lines. Never
        // rewrite the original side or range when submitting an existing draft.
        review.draft(
          { key: draft.key, line: at.line, content: this.editor(draft) },
          draft.side === pane.side
            ? {
                range: draft.range,
                adjustable: true,
                tooltip: tx("Drag to select several lines for commenting"),
              }
            : null,
        );
      }
      pane.view.dispatch({ effects: review.effects(canComment ? [{ start: 0, end: pane.view.state.doc.lines }] : []) });
    }
  }

  contextMenuItems({ side, line }: { side: DiffPaneSide; line: number }): MenuItem[] {
    const pane = this.host?.panes().find((p) => p.side === side);
    if (!pane || !this.session.current().canComment) return [];
    return [false, true].map((multiline) => {
      const range = commentRange(pane.view.state, multiline, line);
      return {
        id: multiline ? "review.addRange" : "review.addComment",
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
    const position = (t: Thread) => host.locate(t.side, t.end)?.line ?? t.end;
    const threads = [...this.session.current().threads].sort((a, b) => position(a) - position(b));
    const last = threads.findIndex((t) => t.id === this.last);
    const index =
      last < 0 ? (direction === 1 ? 0 : threads.length - 1) : (last + direction + threads.length) % threads.length;
    const thread = threads[index];
    if (!thread) return;
    this.last = thread.id;
    if (this.hidden.delete(threadKey(thread))) this.refresh();
    host.reveal(thread.side, thread.end);
  }

  readonly Toolbar = () => (
    <ReviewNavigation session={this.session} navigate={(direction) => this.navigate(direction)} />
  );
}

function ReviewNavigation({
  session,
  navigate,
}: {
  session: DiffReviewSession;
  navigate: (direction: -1 | 1) => void;
}) {
  const { threads } = useSyncExternalStore(session.subscribe, session.current);
  return (
    <>
      <IconButton
        icon="arrow-up"
        title="Previous Comment"
        size="small"
        disabled={!threads.length}
        onClick={() => navigate(-1)}
      />
      <IconButton
        icon="arrow-down"
        title="Next Comment"
        size="small"
        disabled={!threads.length}
        onClick={() => navigate(1)}
      />
    </>
  );
}
