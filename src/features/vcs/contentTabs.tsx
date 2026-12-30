/** The content tabs of the Commit and Git tool windows; their panels load when one is selected. */
import { useEffect, useState } from "react";
import { call, commands } from "@/platform/ipc";
import type { TabItem } from "@/ui";
import styles from "./CommitView.module.css";
import type { ContentTab } from "./gitTabs";
import { syncShelves } from "./shelfLoading";
import { useShelf } from "./shelfState";
import { useVcs } from "./store";

/** Content tabs as `Tabs` items, with their counts. */
export function tabItems(tabs: readonly ContentTab[]): TabItem[] {
  return tabs.map((t) => ({
    id: t.id,
    label: t.label,
    // `Tabs` treats a missing flag as closable once it has `onClose`.
    closable: !!t.closable,
    trailing: t.count ? <span className={styles.count}>{t.count}</span> : undefined,
  }));
}

/** Shelf and stash counts for the tabs (loads the shelves once VCS is available). */
export function useStashTabCounts(available: boolean) {
  const roots = useVcs((s) => s.roots);
  const version = useVcs((s) => s.version);
  const [stashCount, setStashCount] = useState(0);
  useEffect(() => {
    let live = true;
    if (available)
      void Promise.all(roots.map((r) => call(commands.vcsStashes(r))))
        .then((lists) => live && setStashCount(lists.reduce((n, list) => n + list.length, 0)))
        .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [available, roots, version]);
  const shelfCount = useShelf((s) => s.shelves.length);
  // An update or checkout can shelve the local changes: the Shelf tab shows up with them.
  useEffect(() => {
    if (available) void syncShelves().catch(() => undefined);
  }, [available, version]);
  return { stashCount: available ? stashCount : 0, shelfCount };
}
