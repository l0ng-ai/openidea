import type { Extension } from "@codemirror/state";
import { lineInlays, setLineInlays, type LineInlay } from "./lineInlays";
import {
  reviewGutter,
  setReviewGutterState,
  type ReviewGutterHandlers,
  type ReviewGutterState,
  type ReviewOutline,
} from "./reviewGutter";

export function inlineReview(handlers: ReviewGutterHandlers): Extension {
  return [lineInlays(), reviewGutter(handlers)];
}

/** A click hides the entire group if any thread is open, otherwise it opens the group. */
export function toggleThreads(hidden: Set<string>, ids: readonly string[]) {
  const hide = ids.some((id) => !hidden.has(id));
  for (const id of ids) {
    if (hide) hidden.add(id);
    else hidden.delete(id);
  }
}

/** One pane's review, in document coordinates. A draft can span panes and have no local outline. */
export class ReviewInlays {
  private readonly inlays: LineInlay[] = [];
  private readonly linesWithComments = new Set<number>();
  private readonly linesWithNewComments = new Set<number>();
  private readonly linesWithInlays = new Set<number>();
  private readonly outlines: ReviewOutline[] = [];

  constructor(private readonly hidden: ReadonlySet<string>) {}

  thread(inlay: LineInlay) {
    this.linesWithComments.add(inlay.line);
    if (!this.hidden.has(inlay.key)) this.show(inlay);
  }

  draft(inlay: LineInlay, outline: Omit<ReviewOutline, "key"> | null) {
    this.linesWithNewComments.add(inlay.line);
    this.show(inlay);
    if (outline) this.outlines.push({ key: inlay.key, ...outline });
  }

  private show(inlay: LineInlay) {
    this.linesWithInlays.add(inlay.line);
    this.inlays.push(inlay);
  }

  /** CodeMirror retains the gutter state across transactions. Later edits must not change a dispatched review. */
  effects(commentable: ReviewGutterState["commentable"]) {
    return [
      setLineInlays.of(this.inlays.map((inlay) => ({ ...inlay }))),
      setReviewGutterState.of({
        linesWithComments: new Set(this.linesWithComments),
        linesWithNewComments: new Set(this.linesWithNewComments),
        linesWithInlays: new Set(this.linesWithInlays),
        commentable: commentable.map((range) => ({ ...range })),
        outlines: this.outlines.map((outline) => ({ ...outline, range: { ...outline.range } })),
      }),
    ];
  }
}
