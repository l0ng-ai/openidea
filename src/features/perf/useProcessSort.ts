/** Persisted column sort state and hover/focus row-order freeze for live-polled process lists. */
import { useCallback, useEffect, useRef, useState, type FocusEvent } from "react";
import { readProcessSort, toggleProcessSort, writeProcessSort, type ProcessSort, type ProcessSortKey } from "./memory";

export function useProcessSort(
  storageKey: string,
  defaultSort: ProcessSort,
  allowedKeys?: readonly ProcessSortKey[],
): [ProcessSort, (key: ProcessSortKey) => void] {
  const [sort, setSort] = useState<ProcessSort>(() => readProcessSort(storageKey, defaultSort, allowedKeys));
  const onSort = useCallback(
    (key: ProcessSortKey) => {
      setSort((prev) => {
        const next = toggleProcessSort(prev, key);
        writeProcessSort(storageKey, next);
        return next;
      });
    },
    [storageKey],
  );
  return [sort, onSort];
}

interface PinnedSnapshot {
  sort: ProcessSort;
  groups: Record<string, readonly string[]>;
}

/**
 * Freezes row ordering while the pointer hovers or keyboard focus sits inside the process list,
 * so live metric updates refresh values in place without moving `End Process` buttons under the cursor.
 */
export function usePinnedProcessOrder(sort: ProcessSort, currentGroups: Record<string, readonly string[]>) {
  const listRef = useRef<HTMLDivElement>(null);
  const hoveredRef = useRef(false);
  const focusedRef = useRef(false);
  const [pinned, setPinned] = useState<PinnedSnapshot | null>(null);

  const pin = useCallback(() => {
    setPinned((prev) =>
      prev && prev.sort.key === sort.key && prev.sort.direction === sort.direction
        ? prev
        : { sort, groups: currentGroups },
    );
  }, [sort, currentGroups]);

  const releaseIfIdle = useCallback(() => {
    if (!hoveredRef.current && !focusedRef.current) setPinned(null);
  }, []);

  // Ending a focused process removes its button without always firing `onBlur`; drop stale focus pinning then.
  useEffect(() => {
    if (!focusedRef.current) return;
    const node = listRef.current;
    if (!node || !node.contains(document.activeElement)) {
      focusedRef.current = false;
      releaseIfIdle();
    }
  }, [currentGroups, releaseIfIdle]);

  const onMouseEnter = useCallback(() => {
    hoveredRef.current = true;
    pin();
  }, [pin]);

  const onMouseLeave = useCallback(() => {
    hoveredRef.current = false;
    releaseIfIdle();
  }, [releaseIfIdle]);

  const onFocus = useCallback(() => {
    focusedRef.current = true;
    pin();
  }, [pin]);

  const onBlur = useCallback(
    (e: FocusEvent<HTMLElement>) => {
      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
        focusedRef.current = false;
        releaseIfIdle();
      }
    },
    [releaseIfIdle],
  );

  const pinnedGroups =
    pinned && pinned.sort.key === sort.key && pinned.sort.direction === sort.direction ? pinned.groups : null;

  return {
    pinnedGroups,
    listHandlers: { ref: listRef, onMouseEnter, onMouseLeave, onFocus, onBlur },
  };
}
