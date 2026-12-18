import type { IconName } from "@/ui";

// A Java module descriptor has no JVM class kind, so the file presentation has no code icon and
// falls back to the generic Java file icon. Library module descriptors are shown as `.class` in
// the tab (matching decompiled sources), so pin them to the C icon regardless of whether the
// asynchronous `sourceOrigin` lookup has resolved yet.
const MODULE_INFO_RE = /(?:^|[\\/])module-info\.(?:java|class)$/i;

/**
 * The pinned icon for a library `module-info` editor tab, or `undefined` to keep the normal
 * file / decompiled-source icon resolution. Keeping this separate from the origin lookup makes
 * the tab icon stable while the origin request is still in flight (or fails).
 */
export function pinnedModuleInfoTabIcon(path: string | undefined, libraryLike: boolean): IconName | undefined {
  if (!libraryLike || !path || !MODULE_INFO_RE.test(path)) return undefined;
  return "class";
}
