import type { AgentEntry, MobileConversation } from "@/bindings";
import { tx } from "@/platform/i18n";

/** A loaded suffix keeps its absolute indices as live events append or replace entries. */
type HistoryPage = Pick<MobileConversation, "start" | "earlier"> & { loading?: Promise<void> };
const pages = new WeakMap<AgentEntry[], HistoryPage>();

export function historyPage(entries: AgentEntry[] | null | undefined) {
  return entries ? pages.get(entries) : undefined;
}

export function withPage(entries: AgentEntry[], page: HistoryPage | undefined) {
  if (page?.start) pages.set(entries, page);
  return entries;
}

export function firstEntry(entries: AgentEntry[] | null | undefined) {
  return historyPage(entries)?.start ?? 0;
}

export function firstTurn(entries: AgentEntry[] | null | undefined) {
  return historyPage(entries)?.earlier.length ?? 0;
}

/** A stalled remote read must not permanently occupy a page or thumbnail request slot. */
export async function withHistoryTimeout<T>(request: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      request,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(tx("Loading the conversation timed out. Try again."))), 35_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
