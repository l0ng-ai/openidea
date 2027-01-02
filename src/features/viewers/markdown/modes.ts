/** Markdown editor layout per editor tab: Editor only / Editor and Preview / Live Preview / Preview only. */
import type { MarkdownDefaultViewMode } from "@/bindings";
import { currentMarkdownDefaultViewMode, useMarkdownDefaultViewMode } from "@/platform/languageSettings";
import { isMdxPath } from "../fileKinds";
import { createLayoutModes, modeOf, type LayoutMode, type LayoutModesState } from "@/workbench/layoutModes";

export type MarkdownLayoutMode = LayoutMode | "live";

const MARKDOWN_MODES: readonly MarkdownLayoutMode[] = ["editor", "split", "live", "preview"];

const markdown = createLayoutModes<MarkdownLayoutMode>("openidea.markdown.defaultMode", MARKDOWN_MODES, "split");
const drafts = createLayoutModes<MarkdownLayoutMode>("openidea.markdown.draftMode", MARKDOWN_MODES, "live");
export const DRAFT_SCHEME = "markdown-draft:";

/** Tabs auto-pinned on mount rather than explicitly switched by the user. */
const autoPinnedTabs = new Set<string>();

/** MDX files use `MdxPreviewPane` rather than TipTap Live Preview; clamp `"live"` to `"split"`. */
export function effectiveMarkdownMode(mode: MarkdownLayoutMode, path: string): MarkdownLayoutMode {
  return mode === "live" && isMdxPath(path) ? "split" : mode;
}

/**
 * Resolves a Markdown tab's layout mode. When `defaultViewMode` is a fixed mode (e.g. `"preview"`),
 * newly opened or restored tabs always use that mode regardless of `localStorage`/last-used fallback,
 * while still allowing the user to switch modes on an already-open tab.
 */
export function resolveMarkdownMode(
  s: LayoutModesState<MarkdownLayoutMode>,
  tabId: string,
  defaultViewMode: MarkdownDefaultViewMode,
  path?: string,
): MarkdownLayoutMode {
  const explicit = tabId in s.byTab && (defaultViewMode === "remember" || !autoPinnedTabs.has(tabId));
  const raw = explicit ? s.byTab[tabId]! : defaultViewMode === "remember" ? s.fallback : defaultViewMode;
  return path ? effectiveMarkdownMode(raw, path) : raw;
}

export const useMarkdownModes = markdown.useModes;

export function useMarkdownMode(tabId: string, path: string): MarkdownLayoutMode {
  const defaultViewMode = useMarkdownDefaultViewMode();
  const draft = path.startsWith(DRAFT_SCHEME);
  const useModes = draft ? drafts.useModes : useMarkdownModes;
  return useModes((s) => (draft ? modeOf(s, tabId) : resolveMarkdownMode(s, tabId, defaultViewMode, path)));
}

export function useMarkdownSourceHidden(tabId: string): boolean {
  const defaultViewMode = useMarkdownDefaultViewMode();
  return useMarkdownModes((s) => resolveMarkdownMode(s, tabId, defaultViewMode) === "preview");
}

export function pinMarkdownMode(tabId: string, path?: string): void {
  if (path?.startsWith(DRAFT_SCHEME)) return drafts.pin(tabId);
  const defaultViewMode = currentMarkdownDefaultViewMode();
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
  if (defaultViewMode !== "remember") return;
  autoPinnedTabs.add(tabId);
  useMarkdownModes.setState((s) => ({
    byTab: { ...s.byTab, [tabId]: path ? effectiveMarkdownMode(s.fallback, path) : s.fallback },
  }));
}

export function setMarkdownMode(tabId: string, mode: MarkdownLayoutMode): void {
  if (drafts.useModes.getState().byTab[tabId]) return drafts.set(tabId, mode);
  autoPinnedTabs.delete(tabId);
  markdown.set(tabId, mode);
}

/** Drops per-tab overrides when a Markdown tab closes so reopening honors a fixed `defaultViewMode`. */
export function releaseMarkdownMode(tabId: string): void {
  autoPinnedTabs.delete(tabId);
  const draft = tabId in drafts.useModes.getState().byTab;
  if (!draft && currentMarkdownDefaultViewMode() === "remember") return;
  const modes = draft ? drafts.useModes : useMarkdownModes;
  if (!(tabId in modes.getState().byTab)) return;
  modes.setState((s) => {
    const next = { ...s.byTab };
    delete next[tabId];
    return { byTab: next };
  });
}
