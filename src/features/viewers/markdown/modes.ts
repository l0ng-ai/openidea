/** Markdown editor layout per editor tab: Editor only / Live Preview / Editor and Preview / Preview only. */
import { createLayoutModes, modeOf, type LayoutMode } from "../layoutModes";

export type MarkdownLayoutMode = LayoutMode | "live";

const MARKDOWN_MODES: readonly MarkdownLayoutMode[] = ["editor", "live", "split", "preview"];

export { modeOf };

const markdown = createLayoutModes<MarkdownLayoutMode>("openidea.markdown.defaultMode", MARKDOWN_MODES, "split");

export const useMarkdownModes = markdown.useModes;
export const useMarkdownSourceHidden = markdown.useSourceHidden;
export const pinMarkdownMode = markdown.pin;
export const setMarkdownMode = markdown.set;
