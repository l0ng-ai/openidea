import { EditorState } from "@codemirror/state";
import { expect, it, vi } from "vitest";
import { inlineReview, ReviewInlays, toggleThreads } from "./inlineReview";
import { setLineInlays } from "./lineInlays";
import { commentRange, setReviewGutterState } from "./reviewGutter";

it("keeps hidden threads reachable while a draft on the same line stays open", () => {
  const hidden = new Set(["one"]);
  const ids = ["one", "two"];
  const effects = () => {
    const review = new ReviewInlays(hidden);
    for (const key of ids) review.thread({ key, line: 2, content: key });
    review.draft(
      { key: "draft", line: 2, content: "edit" },
      {
        range: { start: 1, end: 2 },
        adjustable: true,
        tooltip: "adjust",
      },
    );
    review.draft({ key: "across", line: 3, content: "edit" }, null);
    return review.effects([]);
  };
  toggleThreads(hidden, ids);
  const closed = effects();
  const gutter = closed.find((e) => e.is(setReviewGutterState))?.value;
  expect(gutter).toEqual({
    commentable: [],
    linesWithComments: new Set([2]),
    linesWithNewComments: new Set([2, 3]),
    linesWithInlays: new Set([2, 3]),
    outlines: [{ key: "draft", range: { start: 1, end: 2 }, adjustable: true, tooltip: "adjust" }],
  });
  expect(closed.find((e) => e.is(setLineInlays))?.value).toHaveLength(2);
  toggleThreads(hidden, ids);
  expect(effects().find((e) => e.is(setLineInlays))?.value).toHaveLength(4);
});

it("keeps dispatched inlays and gutter state independent of subsequent edits", () => {
  const review = new ReviewInlays(new Set());
  const thread = { key: "thread", line: 0, content: "comment" };
  const range = { start: 0, end: 1 };
  const commentable = { start: 0, end: 2 };
  review.thread(thread);
  review.draft({ key: "draft", line: 1, content: "edit" }, { range, adjustable: true, tooltip: "adjust" });
  const effects = review.effects([commentable]);

  thread.line = 2;
  range.start = 1;
  commentable.end = 3;
  review.thread({ key: "another", line: 2, content: "next" });
  review.draft({ key: "next", line: 3, content: "new" }, { range, adjustable: false, tooltip: "fixed" });

  expect(effects.find((e) => e.is(setLineInlays))?.value).toEqual([
    { key: "thread", line: 0, content: "comment" },
    { key: "draft", line: 1, content: "edit" },
  ]);
  expect(effects.find((e) => e.is(setReviewGutterState))?.value).toEqual({
    linesWithComments: new Set([0]),
    linesWithNewComments: new Set([1]),
    linesWithInlays: new Set([0, 1]),
    commentable: [{ start: 0, end: 2 }],
    outlines: [{ key: "draft", range: { start: 0, end: 1 }, adjustable: true, tooltip: "adjust" }],
  });
});

it("uses each editor's current gutter for selection, caret and context-menu comments", () => {
  const state = EditorState.create({
    doc: "a\nb\nc",
    selection: { anchor: 0, head: 2 },
    extensions: inlineReview({ requestNewComment: vi.fn(), cancelNewComment: vi.fn(), toggleComments: vi.fn() }),
  });
  const pane = state.update({ effects: new ReviewInlays(new Set()).effects([{ start: 0, end: 2 }]) }).state;
  expect(commentRange(pane, true)).toEqual({ start: 0, end: 1 });
  expect(commentRange(pane, false)).toEqual({ start: 1, end: 1 });
  expect(commentRange(pane, false, 2)).toBeNull();
  expect(commentRange(state, true)).toBeNull();
  const revoked = pane.update({ effects: new ReviewInlays(new Set()).effects([]) }).state;
  expect(commentRange(revoked, false)).toBeNull();
  expect(commentRange(revoked, true)).toBeNull();
});
