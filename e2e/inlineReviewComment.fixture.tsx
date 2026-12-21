import { StateEffect } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { NewCommentInlay } from "../src/features/github/diff/Inlays";
import { newCommentLocation } from "../src/features/github/diff/model";
import { requestNewComment } from "../src/features/github/diff/newComments";
import { lineInlays } from "../src/workbench/review/lineInlays";

export function openReviewComment(content: HTMLElement) {
  const view = EditorView.findFromDOM(content)!;
  const { id } = requestNewComment(1, "build.gradle.kts", null, newCommentLocation("right", 1, 1));
  view.dispatch({
    effects: StateEffect.appendConfig.of(lineInlays([{ key: id, line: 0, content: <NewCommentInlay id={id} /> }])),
  });
}
