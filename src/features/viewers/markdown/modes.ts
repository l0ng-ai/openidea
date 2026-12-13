/** Markdown editor layout per editor tab: Editor only / Live Preview / Editor and Preview / Preview only. */
import { isMdxPath } from "../fileKinds";
import { createLayoutModes, modeOf, type LayoutMode } from "../layoutModes";

export type MarkdownLayoutMode = LayoutMode | "live";

const MARKDOWN_MODES: readonly MarkdownLayoutMode[] = ["editor", "live", "split", "preview"];

export { modeOf };

const markdown = createLayoutModes<MarkdownLayoutMode>("openidea.markdown.defaultMode", MARKDOWN_MODES, "split");

/** MDX files use `MdxPreviewPane` rather than TipTap Live Preview; clamp `"live"` to `"split"`. */
export function effectiveMarkdownMode(mode: MarkdownLayoutMode, path: string): MarkdownLayoutMode {
  return mode === "live" && isMdxPath(path) ? "split" : mode;
}

export const useMarkdownModes = markdown.useModes;
export const useMarkdownSourceHidden = markdown.useSourceHidden;
export function pinMarkdownMode(tabId: string, path?: string): void {
  const cur = useMarkdownModes.getState().byTab[tabId];
  if (cur) {
    if (path) {
      const clamped = effectiveMarkdownMode(cur, path);
      if (clamped !== cur) {
        useMarkdownModes.setState((s) => ({ byTab: { ...s.byTab, [tabId]: clamped } }));
      }
    }
    return;
  }
  useMarkdownModes.setState((s) => ({
    byTab: { ...s.byTab, [tabId]: path ? effectiveMarkdownMode(s.fallback, path) : s.fallback },
  }));
}
export const setMarkdownMode = markdown.set;
