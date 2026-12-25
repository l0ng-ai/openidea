/** Persisted Find Usages settings (Edit › Find Usages › Find Usages Settings). */
import { create } from "zustand";
import type { ProjectFileSet } from "@/platform/projectRoots";

/** Project file sets, and Project and Libraries where the language server can widen the search. */
export type FindUsagesScope = ProjectFileSet | "libraries";

export interface FindUsagesOptionsState {
  /** Navigate to the only remaining usage instead of leaving a Find Usages tab behind. */
  skipSingle: boolean;
  /** Merge whole-word, case-sensitive project text matches with the server's references. */
  searchTextOccurrences: boolean;
  scope: FindUsagesScope;
}

export const DEFAULT_FIND_USAGES_OPTIONS: FindUsagesOptionsState = {
  skipSingle: false,
  searchTextOccurrences: false,
  scope: "all",
};

export const FIND_USAGES_OPTIONS_KEY = "openidea.findUsages.options.v1";

const isScope = (v: unknown): v is FindUsagesScope =>
  v === "all" || v === "production" || v === "test" || v === "libraries";

/** Reads the saved options, falling back to IDEA's defaults for missing or invalid values. */
export function loadFindUsagesOptions(): FindUsagesOptionsState {
  try {
    const saved = JSON.parse(
      globalThis.localStorage?.getItem(FIND_USAGES_OPTIONS_KEY) ?? "null",
    ) as Partial<FindUsagesOptionsState> | null;
    if (saved && typeof saved === "object") {
      return {
        skipSingle: saved.skipSingle === true,
        searchTextOccurrences: saved.searchTextOccurrences === true,
        scope: isScope(saved.scope) ? saved.scope : DEFAULT_FIND_USAGES_OPTIONS.scope,
      };
    }
  } catch {
    /* unavailable or invalid storage */
  }
  return { ...DEFAULT_FIND_USAGES_OPTIONS };
}

export const useFindUsagesOptions = create<FindUsagesOptionsState>(() => loadFindUsagesOptions());

useFindUsagesOptions.subscribe((s) => {
  try {
    globalThis.localStorage?.setItem(FIND_USAGES_OPTIONS_KEY, JSON.stringify(s));
  } catch {
    /* storage unavailable */
  }
});

/** Persists and applies Find Usages options (only from the dialog's OK). */
export function saveFindUsagesOptions(options: FindUsagesOptionsState) {
  useFindUsagesOptions.setState(options, true);
  try {
    globalThis.localStorage?.setItem(FIND_USAGES_OPTIONS_KEY, JSON.stringify(options));
  } catch {
    /* session-only */
  }
}
