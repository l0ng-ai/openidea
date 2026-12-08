import { tx } from "@/platform/i18n";
import { lazyComponent } from "@/ui";
import { registerEditorKind } from "@/workbench/contributions";
import { COMBINED_DIFF_KIND, combinedDiffDocumentOwner, type CombinedDiffData } from "./allInOneDiff";
import { clearDiffTabFontZoom } from "./diffFontZoom";
import { DIFF_KIND, diffInput, diffInputAtCaret, diffTitle, type DiffData } from "./diffInput";
import { stagedDiffPath, stagedDocumentLifecycle } from "./stagedDocument";

/** The diff viewer (editor kind `diff`), also for windows that show diffs without Git (deployment). */
export function activateDiffViewer(): () => void {
  const staged = stagedDocumentLifecycle(true);
  const combinedStaged = stagedDocumentLifecycle(true, ({ key, data }) =>
    (data as CombinedDiffData).items
      .filter(stagedDiffPath)
      .map((item) => combinedDiffDocumentOwner(key, diffInput(item).key)),
  );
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
    document: (input) => (stagedDiffPath(input.data as DiffData) ? staged : undefined),
    onTabClose: clearDiffTabFontZoom,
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
    onTabClose: clearDiffTabFontZoom,
  });
  return () => {
    single();
    combined();
  };
}
