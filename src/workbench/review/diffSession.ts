import { createCommentDraft, type CommentDraft } from "./commentDraft";
import type { LineRange } from "./reviewGutter";
import type { DiffReview, DiffReviewAction, ReviewSide } from "@/bindings";
import { setContext } from "@/platform/context";
import { tx } from "@/platform/i18n";

export const DIFF_REVIEW_KIND = "review.diff";

// Tabs and navigation history carry only an opaque handle. Split tabs share
// a snapshot until the last tab closes.
const sessions = new Map<string, DiffReviewSession>();

// The host hands out a session again when a plugin reopens the same review diff: its tabs
// show the new snapshot and keep their drafts.
export function registerDiffReview(
  session: string,
  initial: DiffReview,
  send: (action: DiffReviewAction) => Promise<DiffReview>,
  close: () => Promise<void>,
) {
  const open = sessions.get(session);
  if (open) open.update(initial);
  else sessions.set(session, new DiffReviewSession(session, initial, send, close));
  return { kind: DIFF_REVIEW_KIND, session };
}

type Context = { kind: string; session?: unknown } | undefined;

export function diffReviewSession(context: Context) {
  return context?.kind === DIFF_REVIEW_KIND && typeof context.session === "string"
    ? sessions.get(context.session)
    : undefined;
}

// The old project host releases its sessions on teardown. Never send a close
// or a pending comment to the successor backend, even at the same root.
export function clearDiffReviews() {
  for (const session of sessions.values()) session.dispose();
  sessions.clear();
  syncReviewDraftsContext();
}

export function closeDiffReview(context: Context) {
  const review = diffReviewSession(context);
  if (!review) return;
  review.dispose();
  sessions.delete(review.id);
  syncReviewDraftsContext();
  void review.close().catch(console.warn);
}

export interface LineDraft {
  key: string;
  side: ReviewSide;
  range: LineRange;
  field: CommentDraft;
}

export function hasReviewDrafts() {
  return [...sessions.values()].some((session) => session.hasDrafts());
}

function syncReviewDraftsContext() {
  setContext("unsavedReviewDrafts", hasReviewDrafts());
}

export class DiffReviewSession {
  readonly drafts = new Map<string, LineDraft>();
  private readonly replies = new Map<string, CommentDraft>();
  private readonly draftSubs = new Map<string, () => void>();
  private readonly replySubs = new Map<string, () => void>();
  private nextDraft = 0;

  hasReply(id: string) {
    return !!this.replies.get(id)?.getState().text.trim();
  }

  reply(id: string) {
    let field = this.replies.get(id);
    if (!field) {
      field = createCommentDraft();
      this.replies.set(id, field);
      this.replySubs.set(id, field.subscribe(syncReviewDraftsContext));
    }
    return field;
  }

  hasDrafts() {
    const dirty = (field: CommentDraft) => field.getState().busy || !!field.getState().text.trim();
    return [...this.drafts.values()].some((d) => dirty(d.field)) || [...this.replies.values()].some(dirty);
  }

  addDraft(side: ReviewSide, range: LineRange) {
    const key = "draft:" + this.nextDraft++;
    const field = createCommentDraft();
    this.drafts.set(key, { key, side, range, field });
    this.draftSubs.set(key, field.subscribe(syncReviewDraftsContext));
    syncReviewDraftsContext();
    this.refresh();
  }

  removeDraft(key: string) {
    this.draftSubs.get(key)?.();
    this.draftSubs.delete(key);
    this.drafts.delete(key);
    syncReviewDraftsContext();
    this.refresh();
  }

  dispose() {
    for (const off of this.draftSubs.values()) off();
    for (const off of this.replySubs.values()) off();
    this.draftSubs.clear();
    this.replySubs.clear();
  }

  private readonly listeners = new Set<() => void>();

  constructor(
    readonly id: string,
    private snapshot: DiffReview,
    private readonly send: (action: DiffReviewAction) => Promise<DiffReview>,
    readonly close: () => Promise<void>,
  ) {}

  current = () => this.snapshot;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private checkActive() {
    if (sessions.get(this.id) !== this) throw new Error(tx("The open project has changed"));
  }

  async submit(action: DiffReviewAction) {
    this.checkActive();
    const next = await this.send(action);
    this.checkActive();
    this.update(next);
  }

  update(next: DiffReview) {
    this.snapshot = next;
    const live = new Set(next.threads.map((thread) => thread.id));
    for (const id of this.replies.keys()) if (!live.has(id) && !this.hasReply(id)) this.replies.delete(id);
    this.refresh();
  }

  refresh() {
    for (const refresh of this.listeners) refresh();
  }
}
