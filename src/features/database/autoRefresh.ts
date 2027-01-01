/** Auto-Refresh of a table tab (IDEA's GridAutoRefresher): reloads its page again and again while the tab is shown. */
import { useEffect, useEffectEvent } from "react";
import { create } from "zustand";
import { tx } from "@/platform/i18n";
import { isPopupOpen } from "@/ui";
import { usePaneShown } from "@/workbench/contributions";
import { useDatabase } from "./store";
import { confirmAutoRefresh } from "./unsubmittedEdits";

/** IDEA's update intervals, in seconds; 0 is off. */
export const AUTO_REFRESH_INTERVALS: readonly number[] = [0, 5, 10, 30, 60, 300];

/** A timer's delay is a signed 32-bit number of milliseconds: a longer one would fire at once. */
export const MAX_AUTO_REFRESH_SECONDS = Math.floor((2 ** 31 - 1) / 1000);

/** The custom interval typed as `text`: a whole number of seconds, at least 1; null when it is none. */
export function parseAutoRefreshSeconds(text: string): number | null {
  const seconds = /^\d+$/.test(text.trim()) ? Number(text) : 0;
  return seconds >= 1 && seconds <= MAX_AUTO_REFRESH_SECONDS ? seconds : null;
}

export function autoRefreshLabel(seconds: number): string {
  if (seconds === 0) return tx("Disabled");
  if (seconds === 1) return tx("1 second");
  if (seconds === 60) return tx("1 minute");
  const minutes = seconds / 60;
  return Number.isInteger(minutes) ? tx`${minutes} minutes` : tx`${seconds} seconds`;
}

interface AutoRefresh {
  /** Seconds between reloads, 0 while it is off. */
  seconds: number;
  /** By the user, or because a load failed or was cancelled, or the data source was disconnected. */
  paused: boolean;
}

const OFF: AutoRefresh = { seconds: 0, paused: false };

/** By editor tab id: a tab that is no longer kept alive mounts again with its interval. */
const useRefreshers = create<Record<string, AutoRefresh>>(() => ({}));

export const useAutoRefresh = (tabId: string) => useRefreshers((s) => s[tabId] ?? OFF);

/** Sets the tab's interval, which also resumes it; 0 turns it off, as closing the tab does. */
export function setAutoRefresh(tabId: string, seconds: number) {
  useRefreshers.setState(
    ({ [tabId]: _, ...rest }) => (seconds ? { ...rest, [tabId]: { seconds, paused: false } } : rest),
    true,
  );
}

export function pauseAutoRefresh(tabId: string, paused = true) {
  useRefreshers.setState((s) => (s[tabId] ? { [tabId]: { ...s[tabId], paused } } : s));
}

/** Runs the Auto-Refresh of the tab that shows a table of data source `source`. */
export function useAutoRefreshTimer(
  tabId: string,
  source: string,
  view: { loading: boolean; held: () => boolean; edited: boolean; reload: () => void },
) {
  const { loading, held, edited, reload } = view;
  const { seconds, paused } = useAutoRefresh(tabId);
  const paneShown = usePaneShown(seconds > 0);
  // A tick that waits is dropped, not made up for.
  const tick = useEffectEvent(async () => {
    // An open menu acts on the rows it was opened on, and a dialog may be the question below.
    if (document.hidden || isPopupOpen() || held()) return;
    if (!edited || (await confirmAutoRefresh())) reload();
    else pauseAutoRefresh(tabId);
  });
  useEffect(() => {
    // Off while loading: the next tick counts from the end of the load, so a slow query never stacks.
    if (!seconds || paused || loading || !paneShown) return;
    const timer = setInterval(() => void tick(), seconds * 1000);
    return () => clearInterval(timer);
  }, [seconds, paused, loading, paneShown]);
  // The next load would connect it again.
  useEffect(
    () =>
      useDatabase.subscribe((now, before) => {
        if (before.connected.has(source) && !now.connected.has(source)) pauseAutoRefresh(tabId);
      }),
    [source, tabId],
  );
}
