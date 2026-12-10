import type { Action } from "@/platform/actions";
import { bindingsFor, keyboardDispatchSuspended, normalizeBinding, strokeOf } from "@/platform/keymap";
import { stepFocusedSurfaceFontZoom } from "@/workbench/contributions";

const INCREASE_PREVIEW_FONT = "markdown.preview.increaseFontSize";
const DECREASE_PREVIEW_FONT = "markdown.preview.decreaseFontSize";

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
    action(INCREASE_PREVIEW_FONT, "Increase Preview Font Size", 1),
    action(DECREASE_PREVIEW_FONT, "Decrease Preview Font Size", -1),
  ];
}

export function previewFontZoomStep(event: KeyboardEvent): number {
  if (event.defaultPrevented || event.isComposing || keyboardDispatchSuspended()) return 0;
  const stroke = strokeOf(event);
  if (!stroke) return 0;
  const bound = (action: string) => bindingsFor(action).some((binding) => normalizeBinding(binding) === stroke);
  if (bound(INCREASE_PREVIEW_FONT) || bound("editor.increaseFontSize")) return 1;
  if (bound(DECREASE_PREVIEW_FONT) || bound("editor.decreaseFontSize")) return -1;
  return 0;
}
