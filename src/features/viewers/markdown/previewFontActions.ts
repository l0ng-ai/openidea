import type { Action } from "@/platform/actions";
import { stepFocusedSurfaceFontZoom } from "@/workbench/contributions";

/**
 * Increase / Decrease Preview Font Size: the focused Markdown preview takes the zoom keys
 * (⌘/Ctrl+= and ⌘/Ctrl+-) that expand and collapse folds in the editor, as in IntelliJ IDEA.
 */
export function markdownPreviewFontActions(): Action[] {
  const action = (id: string, title: string, delta: number): Action => ({
    id,
    title,
    category: "Markdown",
    keywords: ["zoom", "font size"],
    when: "markdownPreviewFocus",
    keyWhen: "markdownPreviewFocus",
    run: () => void stepFocusedSurfaceFontZoom(delta),
  });
  return [
    action("markdown.preview.increaseFontSize", "Increase Preview Font Size", 1),
    action("markdown.preview.decreaseFontSize", "Decrease Preview Font Size", -1),
  ];
}
