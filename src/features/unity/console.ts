/** Unity Editor Console output captured through com.unity.pipeline. */
import { create } from "zustand";
import { onIdeEvent, type UnityConsoleEntry } from "@/platform/ipc";
import { useProject } from "@/platform/project";

export const UNITY_CONSOLE = "unityConsole";
export const MAX_CONSOLE_ENTRIES = 5000;

interface State {
  entries: UnityConsoleEntry[];
  version: number;
}

const initial = (): State => ({ entries: [], version: 0 });
export const useUnityConsole = create<State>(initial);

/** Stable identity of an entry, so a repeated poll or event is listed once. */
export function consoleEntryKey(entry: UnityConsoleEntry): string {
  return `${entry.seq}\0${entry.timestamp ?? ""}\0${entry.level}\0${entry.message}`;
}

/** Appends captured entries, deduplicating repeated ones and keeping the latest buffer. */
export function appendConsoleEntries(entries: readonly UnityConsoleEntry[]) {
  if (!entries.length) return;
  useUnityConsole.setState((state) => {
    const seen = new Set(state.entries.map(consoleEntryKey));
    const next = [...state.entries];
    let changed = false;
    for (const entry of entries) {
      const key = consoleEntryKey(entry);
      if (seen.has(key)) continue;
      seen.add(key);
      next.push(entry);
      changed = true;
    }
    if (!changed) return state;
    const trimmed = next.length > MAX_CONSOLE_ENTRIES ? next.slice(next.length - MAX_CONSOLE_ENTRIES) : next;
    return { entries: trimmed, version: state.version + 1 };
  });
}

export function clearUnityConsole() {
  useUnityConsole.setState((state) => ({ entries: [], version: state.version + 1 }));
}

function resetUnityConsole() {
  useUnityConsole.setState(initial());
}

/** Follows Unity Editor Console updates for the open project until the returned function is called. */
export function watchUnityConsole(): () => void {
  const project = useProject.getState().project;
  let trusted = project?.trusted ?? false;
  const root = project?.root ?? null;
  const offEntries = onIdeEvent("unityConsole", (event) => {
    if (!trusted) return;
    appendConsoleEntries(event.entries);
  });
  const offTrust = onIdeEvent("projectTrustChanged", (event) => {
    if (event.root !== root) return;
    trusted = event.trusted;
    if (!trusted) resetUnityConsole();
  });
  return () => {
    offEntries();
    offTrust();
    resetUnityConsole();
  };
}
