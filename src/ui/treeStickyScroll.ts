import { create } from "zustand";

/**
 * Settings › Appearance › Sticky folders, as the trees in `src/ui` read them.
 */
export interface TreeStickyScrollPrefs {
  /**
   * Trees that opt in pin the folders containing the top row while scrolling.
   */
  enabled: boolean;
  /**
   * Most folders the pinned stack holds.
   */
  maxRows: number;
}

/**
 * Pushed from `applyAppearanceOptions`, like `useCompactMode`.
 */
export const useTreeStickyScroll = create<TreeStickyScrollPrefs>(() => ({ enabled: false, maxRows: 5 }));

/**
 * Replaces the sticky scroll preferences.
 *
 * @param prefs - The validated setting values.
 */
export function setTreeStickyScroll(prefs: TreeStickyScrollPrefs): void {
  useTreeStickyScroll.setState(prefs, true);
}
