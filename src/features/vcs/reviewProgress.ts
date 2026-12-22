import { useEffect, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import type { ReviewFileDetail } from "@/bindings";
import { useDocMeta } from "@/editor/core/model/document";
import type { ReviewEntry } from "./reviewFiles";
import { refreshReview, reviewStorageKey } from "./reviewStore";

const MAX_VIEWED = 10000;

function readViewed(repo: string, fallback?: Set<string>, pending?: Map<string, boolean>): Set<string> {
  let marks = new Set<string>();
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(reviewStorageKey(repo, "Viewed")) ?? "[]");
    if (Array.isArray(saved))
      marks = new Set(
        saved.slice(-MAX_VIEWED).filter((value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value)),
      );
  } catch {
    // Storage may be inaccessible or contain a damaged record.
    marks = new Set(fallback);
  }
  for (const [id, checked] of pending ?? []) {
    if (checked) marks.add(id);
    else marks.delete(id);
  }
  while (marks.size > MAX_VIEWED) marks.delete(marks.values().next().value!);
  return marks;
}

/** A manual expansion changes the presentation only, never the viewed patch. */
export function useReviewProgress(entries: ReviewEntry[], details?: Map<string, ReviewFileDetail>) {
  const [saved, setSaved] = useState(new Map<string, Set<string>>());
  const pending = useRef(new Map<string, Map<string, boolean>>());
  const [folds, setFolds] = useState(new Map<string, boolean>());
  const dirty = useDocMeta(useShallow((docs) => new Set(Object.keys(docs).filter((path) => docs[path]?.dirty))));
  // Saving clears the editor's dirty bit before Git can report the new contents.
  const [blocked, setBlocked] = useState(new Map<string, ReviewEntry>());
  useEffect(() => {
    const working = new Map(entries.filter((e) => !e.summary.endpoints.to).map((e) => [e.data.path, e]));
    return useDocMeta.subscribe((docs, prev) => {
      for (const path of Object.keys(prev)) {
        if (!prev[path]?.dirty || docs[path]?.dirty) continue;
        const entry = working.get(path);
        if (!entry) continue;
        setBlocked((old) =>
          new Map([...old].filter(([, e]) => working.get(e.data.path)?.summary === e.summary)).set(entry.key, entry),
        );
        refreshReview(entry.repo);
      }
    });
  }, [entries]);
  const repos = useMemo(() => new Set(entries.map((entry) => entry.repo)), [entries]);
  useEffect(() => {
    const sync = (event: StorageEvent) => {
      for (const repo of saved.keys())
        if (!event.key || event.key === reviewStorageKey(repo, "Viewed"))
          setSaved((prev) => new Map(prev).set(repo, readViewed(repo, prev.get(repo), pending.current.get(repo))));
    };
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, [saved]);
  if ([...repos].some((repo) => !saved.has(repo))) {
    const next = new Map(saved);
    for (const repo of repos) if (!next.has(repo)) next.set(repo, readViewed(repo));
    setSaved(next);
  }
  const { viewed, available, collapsed } = useMemo(() => {
    const viewed = new Set<string>();
    const available = new Map<string, string>();
    const collapsed = new Set<string>();
    for (const { key, repo, data, summary } of entries) {
      const id = details?.get(key)?.viewed;
      if (id && (summary.endpoints.to || (!dirty.has(data.path) && blocked.get(key)?.summary !== summary))) {
        available.set(key, id);
        if (saved.get(repo)?.has(id)) viewed.add(key);
      }
      if (folds.get(key) ?? viewed.has(key)) collapsed.add(key);
    }
    return { viewed, available, collapsed };
  }, [entries, details, dirty, blocked, saved, folds]);
  const mark = (entry: ReviewEntry, checked: boolean) => {
    const { key, repo } = entry;
    const id = available.get(key);
    if (!id) return;
    // A second window can write before its storage event reaches this one.
    const changes = pending.current.get(repo) ?? new Map<string, boolean>();
    changes.delete(id);
    changes.set(id, checked);
    if (changes.size > MAX_VIEWED) changes.delete(changes.keys().next().value!);
    const next = readViewed(repo, saved.get(repo), changes);
    try {
      localStorage.setItem(reviewStorageKey(repo, "Viewed"), JSON.stringify([...next]));
      pending.current.delete(repo);
    } catch {
      // Replay only unsaved changes over other windows' writes.
      pending.current.set(repo, changes);
    }
    setSaved(new Map(saved).set(repo, next));
    const manual = new Map(folds);
    manual.delete(key);
    setFolds(manual);
  };
  const changeFolds = (keys: ReadonlySet<string>) => {
    const next = new Map(folds);
    for (const { key } of entries) if (collapsed.has(key) !== keys.has(key)) next.set(key, keys.has(key));
    setFolds(next);
  };
  return { viewed, available, collapsed, mark, changeFolds, reset: () => setFolds(new Map()) };
}
