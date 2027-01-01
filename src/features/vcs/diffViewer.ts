import { confirmDiscardComments } from "@/workbench/review/confirmDiscard";
import { closeDiffReview, DIFF_REVIEW_KIND, diffReviewSession } from "@/workbench/review/diffSession";
import { PROPOSED_EDIT_KIND, proposedEditId, proposedEditTabClosed } from "@/workbench/review/proposedEdit";
import { registerDiffViewerProvider } from "./diffViewerProviders";
import { InlineDiffReview } from "./InlineDiffReview";
import { ProposedEditToolbar } from "./ProposedEditToolbar";
import { tx } from "@/platform/i18n";
import { lazyComponent } from "@/ui";
import { createElement } from "react";
import { registerEditorKind } from "@/workbench/contributions";
import { COMBINED_DIFF_KIND, combinedDiffDocumentOwner, type CombinedDiffData } from "./allInOneDiff";
import { DIFF_KIND, diffInput, diffInputAtCaret, diffTitle, isReviewDiff, type DiffData } from "./diffInput";
import { stagedDiffPath, stagedDocumentLifecycle } from "./stagedDocument";

/** The diff viewer (editor kind `diff`), also for windows that show diffs without Git (deployment). */
export function activateDiffViewer(): () => void {
  const staged = stagedDocumentLifecycle(true);
  const combinedStaged = stagedDocumentLifecycle(true, ({ key, data }) =>
    (data as CombinedDiffData).items
      .filter(stagedDiffPath)
      .map((item) => combinedDiffDocumentOwner(key, diffInput(item).key)),
  );
  const review = registerDiffViewerProvider({
    id: DIFF_REVIEW_KIND,
    create: ({ context }) => {
      const session = diffReviewSession(context);
      return session ? new InlineDiffReview(session) : null;
    },
  });
  const proposed = registerDiffViewerProvider({
    id: PROPOSED_EDIT_KIND,
    create: ({ context }) => {
      const id = proposedEditId(context);
      return id === null ? null : { Toolbar: () => createElement(ProposedEditToolbar, { id }) };
    },
  });
  const single = registerEditorKind({
    kind: DIFF_KIND,
    standalone: true,
    reusesPreviewTab: true,
    // Switching back shows the diff where it was left (scroll, caret, expanded lines),
    // without reloading the revisions.
    keepAlive: true,
    component: lazyComponent(() => import("./diff-editor-tab").then((m) => m.DiffEditorTab)),
    title: (input) => diffTitle(input.data as DiffData),
    icon: () => "diff",
    navigationInput: diffInputAtCaret,
    isBusy: (input) => diffReviewSession((input.data as DiffData).context)?.hasDrafts() ?? false,
    confirmBusyClose: confirmDiscardComments,
    onClose: (input) => {
      const { context } = input.data as DiffData;
      closeDiffReview(context);
      const edit = proposedEditId(context);
      if (edit !== null) proposedEditTabClosed(edit);
    },
    canNavigate: (input, open) => open || !isReviewDiff(input.data as DiffData),
    document: (input) => (stagedDiffPath(input.data as DiffData) ? staged : undefined),
  });
  const combined = registerEditorKind({
    kind: COMBINED_DIFF_KIND,
    standalone: true,
    reusesPreviewTab: true,
    keepAlive: true,
    component: lazyComponent(() => import("./CombinedDiff").then((m) => m.CombinedDiffTab)),
    title: (input) => (input.data as CombinedDiffData).title ?? tx("Combined Changes Diff"),
    document: (input) => ((input.data as CombinedDiffData).items.some(stagedDiffPath) ? combinedStaged : undefined),
    icon: () => "diff",
  });
  return () => {
    review();
    proposed();
    single();
    combined();
  };
}
