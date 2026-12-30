import { create } from "zustand";
import type { EditorExtras } from "@/platform/editorSettings";

export const useBreadcrumbOverrides = create<Record<string, boolean>>(() => ({}));

export function breadcrumbsShown(
  tabId: string,
  prefs: EditorExtras["breadcrumbs"],
  language: string | undefined,
): boolean {
  const forced = useBreadcrumbOverrides.getState()[tabId];
  return forced ?? (prefs.show && (!language || !prefs.disabledLanguages.includes(language)));
}

export function toggleBreadcrumbs(
  tabId: string,
  prefs: EditorExtras["breadcrumbs"],
  language: string | undefined,
): void {
  const shown = !breadcrumbsShown(tabId, prefs, language);
  useBreadcrumbOverrides.setState((state) => ({ ...state, [tabId]: shown }));
}

export function pruneBreadcrumbOverrides(live: ReadonlySet<string>): void {
  const state = useBreadcrumbOverrides.getState();
  const closed = Object.keys(state).filter((id) => !live.has(id));
  if (!closed.length) return;
  const next = { ...state };
  for (const id of closed) delete next[id];
  useBreadcrumbOverrides.setState(next, true);
}

export function clearBreadcrumbOverride(tabId: string): void {
  const state = useBreadcrumbOverrides.getState();
  if (!(tabId in state)) return;
  const next = { ...state };
  delete next[tabId];
  useBreadcrumbOverrides.setState(next, true);
}

export function clearBreadcrumbOverrides(): void {
  useBreadcrumbOverrides.setState({}, true);
}
