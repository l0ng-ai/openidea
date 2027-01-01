import { useEffect, useRef, useState, type FocusEvent, type KeyboardEvent } from "react";
import { isImeKey } from "@/platform/ime";
import { registerKeyClaim } from "@/platform/keymap";
import { listNavigate } from "./List";
import { createFuzzyMatcher } from "./match";
import { acquirePopup } from "./popupState";
import { SpeedSearchQuery } from "./SpeedSearchQuery";
import styles from "./TableSpeedSearch.module.css";

export function useTableSpeedSearch(labels: readonly string[]) {
  const [query, setQuery] = useState("");
  const target = useRef<HTMLElement | null>(null);
  const searching = query.length > 0;
  useEffect(() => {
    if (!searching) return;
    const release = acquirePopup();
    const unclaim = registerKeyClaim((e) => e.target === target.current && e.key === "Backspace");
    return () => {
      unclaim();
      release();
    };
  }, [searching]);

  function matchLabels(text: string) {
    const match = createFuzzyMatcher(text);
    return labels.map((label) => match(label));
  }

  const matches = matchLabels(query);
  function onKeyDown(e: KeyboardEvent<HTMLElement>, active: number, select: (index: number, extend: boolean) => void) {
    if (e.target !== e.currentTarget || e.defaultPrevented || isImeKey(e.nativeEvent) || !labels.length) return;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    target.current = e.currentTarget;
    if (query && (e.key === "Escape" || e.key === "Enter")) {
      e.preventDefault();
      e.stopPropagation();
      setQuery("");
      return;
    }
    const typing = e.key.length === 1 && (e.key !== " " || !!query);
    if (typing || (query && e.key === "Backspace")) {
      e.preventDefault();
      const next = typing ? query + e.key : query.slice(0, -1);
      setQuery(next);
      if (!next) return;
      const hits = matchLabels(next);
      const index = hits.findIndex((hit, i) => i >= active && hit !== null);
      const first = index >= 0 ? index : hits.findIndex((hit) => hit !== null);
      if (first >= 0) select(first, false);
      return;
    }
    const index = listNavigate(e.key, {
      items: matches,
      active,
      isSection: (hit) => hit === null,
      wrap: !!query,
    });
    if (index === null) return;
    e.preventDefault();
    if (index >= 0) select(index, e.shiftKey && !query);
  }

  return { query, matches, onKeyDown, target, clear: () => setQuery("") };
}

export function useRowSpeedSearch(
  labels: readonly string[],
  selection?: { index: number; select: (index: number) => void },
) {
  const search = useTableSpeedSearch(labels);
  const rows = useRef(new Map<number, HTMLElement>());
  const [focused, setFocused] = useState(0);
  const active = selection?.index ?? focused;
  const tabStop = active >= 0 && active < labels.length ? active : 0;

  function focusRow(index: number) {
    rows.current.get(index)?.focus();
  }

  function rowProps(index: number, onUnhandledKey?: (e: KeyboardEvent<HTMLElement>) => void) {
    return {
      ref: (row: HTMLElement | null) => {
        if (row) rows.current.set(index, row);
        else rows.current.delete(index);
      },
      tabIndex: index === tabStop ? 0 : -1,
      "aria-selected": index === active,
      "data-search-row": true,
      "data-match": search.query && search.matches[index] ? true : undefined,
      onFocus: (e: FocusEvent<HTMLElement>) => {
        if (e.target !== e.currentTarget) return;
        search.target.current = e.currentTarget;
        if (selection) selection.select(index);
        else setFocused(index);
      },
      onBlur: (e: FocusEvent<HTMLElement>) => {
        if (!Array.from(rows.current.values()).some((row) => row === e.relatedTarget)) search.clear();
      },
      onKeyDown: (e: KeyboardEvent<HTMLElement>) => {
        search.onKeyDown(e, index, focusRow);
        if (!e.defaultPrevented) onUnhandledKey?.(e);
      },
    };
  }
  return { ...search, rowProps, focusRow: () => focusRow(tabStop) };
}

export function TableSpeedSearch({ search }: { search: ReturnType<typeof useTableSpeedSearch> }) {
  if (!search.query) return null;
  return (
    <span className={styles.tableSearch}>
      <SpeedSearchQuery caret query={search.query} noMatch={search.matches.every((hit) => !hit)} iconSize={14} />
    </span>
  );
}
