/** Chooser state and the recently used scratch languages (per user, browser storage). */
import { create } from "zustand";
import { pushRecent, type ScratchLanguage } from "./model";
import type { ScratchFile } from "./scratchFiles";

const RECENT_KEY = "openidea.scratch.recentLanguages";

function readRecent(): string[] {
  try {
    const raw = localStorage.getItem(RECENT_KEY);
    const v: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

interface ScratchState {
  /** Languages of the open chooser; null when closed. */
  languages: ScratchLanguage[] | null;
  /** Files of the open Show Scratch Files list; null when closed. */
  files: ScratchFile[] | null;
  seq: number;
  recent: string[];
}

export const useScratch = create<ScratchState>(() => ({ languages: null, files: null, seq: 0, recent: readRecent() }));

export function openChooser(languages: ScratchLanguage[]) {
  useScratch.setState((s) => ({ languages, files: null, seq: s.seq + 1 }));
}

export function openScratchFiles(files: ScratchFile[]) {
  useScratch.setState((s) => ({ languages: null, files, seq: s.seq + 1 }));
}

export function closeChooser() {
  useScratch.setState({ languages: null, files: null });
}

export function rememberLanguage(id: string) {
  const recent = pushRecent(useScratch.getState().recent, id);
  useScratch.setState({ recent });
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(recent));
  } catch {
    /* not remembered */
  }
}
