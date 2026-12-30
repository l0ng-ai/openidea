/** Import Sessions view options, persisted across sessions. */
import { create } from "zustand";

/** Which sessions the list shows: the open project's, its repository's, or every project on the machine. */
export type SessionScope = "project" | "repository" | "all";
/** How the list is ordered. */
export type SessionSort = "newest" | "oldest" | "inUse";

export interface SessionListOptions {
  scope: SessionScope;
  sort: SessionSort;
}

const KEY = "openidea.agents.sessionList.v1";

function load(): SessionListOptions {
  try {
    const raw = localStorage.getItem(KEY);
    const o = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    return {
      scope: o.scope === "all" || o.scope === "repository" ? o.scope : "project",
      sort: o.sort === "oldest" || o.sort === "inUse" ? o.sort : "newest",
    };
  } catch {
    return { scope: "project", sort: "newest" };
  }
}

export const useSessionListOptions = create<SessionListOptions>(() => load());

/** Updates the options and persists them. */
export function setSessionListOptions(patch: Partial<SessionListOptions>) {
  useSessionListOptions.setState(patch);
  try {
    localStorage.setItem(KEY, JSON.stringify(useSessionListOptions.getState()));
  } catch {
    // Storage unavailable: the options last for this session.
  }
}
