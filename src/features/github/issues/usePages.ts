import { useEffect, useMemo } from "react";
import { createStore, useStore } from "zustand";
import { errorMessage } from "../api/client";

interface Page<T> {
  items: T[];
  next: string | null;
}

function mergeItems<T>(previous: T[], incoming: T[], keyOf?: (item: T) => string | number) {
  if (!keyOf) return [...previous, ...incoming];
  const seen = new Set(previous.map(keyOf));
  const out = [...previous];
  for (const item of incoming) {
    const key = keyOf(item);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

function pagesFor<T>(fetchPage: (cursor: string | null) => Promise<Page<T>>, keyOf?: (item: T) => string | number) {
  const store = createStore(() => ({
    items: [] as T[],
    next: null as string | null,
    loading: true,
    error: "",
    retryCursor: null as string | null,
  }));
  let sequence = 0;
  async function load(cursor: string | null) {
    const request = ++sequence;
    store.setState({ loading: true, error: "", retryCursor: cursor });
    try {
      const result = await fetchPage(cursor);
      if (request === sequence)
        store.setState((previous) => ({
          items: cursor ? mergeItems(previous.items, result.items, keyOf) : mergeItems([], result.items, keyOf),
          next: result.next,
          loading: false,
        }));
    } catch (e) {
      if (request === sequence) store.setState({ loading: false, error: errorMessage(e) });
    }
  }
  return {
    store,
    load,
    cancel: () => {
      sequence++;
    },
  };
}

export function usePages<T>(
  fetchPage: (cursor: string | null) => Promise<Page<T>>,
  keyOf?: (item: T) => string | number,
) {
  const pages = useMemo(() => pagesFor(fetchPage, keyOf), [fetchPage, keyOf]);
  const state = useStore(pages.store);
  useEffect(() => {
    void pages.load(null);
    return pages.cancel;
  }, [pages]);
  return {
    ...state,
    more: () => pages.load(state.error ? state.retryCursor : state.next),
    refresh: () => pages.load(null),
  };
}
