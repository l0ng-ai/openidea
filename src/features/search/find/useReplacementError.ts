import { useEffect, useState } from "react";
import type { SearchQuery } from "@/platform/ipc";
import { validateReplacement } from "./replaceFlow";

const DEBOUNCE_MS = 100;

/** The backend's complaint about a regex replacement (debounced), or null; no check without a `query`. */
export function useReplacementError(query: SearchQuery | null, replacement: string): string | null {
  const [checked, setChecked] = useState<{ key: string; error: string | null } | null>(null);
  const key = query?.isRegex && query.pattern ? JSON.stringify([query, replacement]) : null;
  useEffect(() => {
    if (!query || !key) return;
    let alive = true;
    const setError = (error: string | null) => alive && setChecked({ key, error });
    const t = setTimeout(() => {
      validateReplacement(query, replacement).then(
        () => setError(null),
        (e: unknown) => setError(String((e as Error)?.message ?? e)),
      );
    }, DEBOUNCE_MS);
    return () => {
      alive = false;
      clearTimeout(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `key` stands for the query and the replacement
  }, [key]);
  return checked && checked.key === key ? checked.error : null;
}
