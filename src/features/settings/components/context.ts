/** Page context for the form components: which page / scope they edit and the search query. */
import { createContext, useCallback, useContext, useMemo, type ReactNode } from "react";
import type { SettingsForm } from "@/workbench/contributions";
import {
  applySettings,
  baseFor,
  externalKey,
  stage,
  stageMapEntry,
  stageExternal,
  stagedValue,
  useSettingsDialog,
  type Scope,
  type SettingsLayer,
} from "../model/staging";
import { labelMatches } from "../model/pages";

export interface PageContextValue {
  pageId: string;
  scope: Scope;
  searchQuery?: string;
}

export const PageContext = createContext<PageContextValue>({ pageId: "", scope: "global" });

export function usePageContext(): PageContextValue {
  return useContext(PageContext);
}

/** Staged value of a settings key plus a setter that stages edits for this page's scope. */
export function useSetting<T>(key: string, scopeOverride?: SettingsLayer): [T, (value: T) => void] {
  const { pageId, scope: pageScope } = usePageContext();
  const scope = scopeOverride ?? pageScope;
  const value = useStagedValue(scope, key) as T;
  const set = useCallback((v: T) => stage(pageId, scope, key, v), [pageId, scope, key]);
  return [value, set];
}

/** The hint and state of an option that does nothing while background network requests are blocked. */
export function useBackgroundOption(hint: ReactNode): { hint: ReactNode; disabled: boolean } {
  const [blocked] = useSetting<boolean>("general.blockBackgroundRequests", "global");
  return blocked
    ? { hint: "Paused while background network requests are blocked in System Settings.", disabled: true }
    : { hint, disabled: false };
}

/** The value of a settings key as last applied, without this dialog's staged edits. */
export function useAppliedSetting<T>(key: string, scopeOverride?: Scope): T {
  const { scope: pageScope } = usePageContext();
  const scope = scopeOverride ?? pageScope;
  const base = useSettingsDialog((s) => s.base);
  const globalBase = useSettingsDialog((s) => s.globalBase);
  return useMemo(() => stagedValue({ base, globalBase, staged: {} }, scope, key), [base, globalBase, scope, key]) as T;
}

/** `stagedValue` for components; recomputed only when the base or the staged edits change. */
export function useStagedValue(scope: SettingsLayer, key: string): unknown {
  const base = useSettingsDialog((s) => baseFor(s, scope));
  const staged = useSettingsDialog((s) => s.staged);
  return useMemo(
    () => base && stagedValue({ base, globalBase: base, desktopBase: base, staged }, scope, key),
    [base, staged, scope, key],
  );
}

/** The form contributed pages edit through (`useSettingsForm`). */
export function useSettingsFormFor(pageId: string, scope: Scope): SettingsForm {
  return useMemo(
    () => ({
      scope,
      apply: () => applySettings(),
      useValue: (key: string) => useStagedValue(scope, key),
      set: (key: string, value: unknown) => stage(pageId, scope, key, value),
      setMapEntry: (key: string, path: string[], value: unknown) => stageMapEntry(pageId, scope, key, path, value),
      useExternal: <T>(key: string, base: T, apply: (value: T) => Promise<T>, ownerPage = pageId) =>
        useExternalValue(ownerPage, key, base, apply),
    }),
    [pageId, scope],
  );
}

function useExternalValue<T>(page: string, key: string, base: T, apply: (value: T) => Promise<T>, preferBase = false) {
  const id = externalKey(page, key);
  const staged = useSettingsDialog((s) => s.stagedExternal[id]);
  const current = useSettingsDialog((s) =>
    preferBase || !(id in s.externalApplied) ? base : (s.externalApplied[id] as T),
  );
  const saving = useSettingsDialog((s) => s.saving);
  return {
    value: staged ? (staged.value as T) : current,
    current,
    set: (value: T) => stageExternal(page, key, value, current, apply),
    saving,
  };
}

/**
 * An external setting whose base store is live (Apply writes it at once and other windows
 * sync it): the live base wins over the last applied value, so it never goes stale.
 */
export function useLiveExternal<T>(page: string, key: string, base: T, apply: (value: T) => Promise<T>) {
  return useExternalValue(page, key, base, apply, true);
}

export function useSearchQuery(): string {
  const { searchQuery } = usePageContext();
  return useSettingsDialog((s) => searchQuery ?? s.query);
}

/** Whether `label` should be highlighted for the current search. */
export function useLabelMatch(label: string | undefined): boolean {
  const q = useSearchQuery();
  return !!label && labelMatches(label, q);
}
