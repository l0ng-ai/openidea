/**
 * Vim's `number` / `relativenumber` over Settings › Editor › General › Appearance ›
 * Show line numbers, as IdeaVim maps them onto every editor: an option the rc file
 * (or `:set`) leaves alone keeps following Settings, and nothing is written back to
 * Settings. Vim mode publishes the options it set here; null while it is off.
 */
import { create } from "zustand";

export interface LineNumberOptions {
  number?: boolean;
  relativenumber?: boolean;
}

export const useLineNumberOptions = create<{ options: LineNumberOptions | null }>(() => ({ options: null }));

export function setLineNumberOptions(options: LineNumberOptions | null) {
  const empty = !options || (options.number === undefined && options.relativenumber === undefined);
  useLineNumberOptions.setState({ options: empty ? null : { ...options } });
}

interface ShownLineNumbers {
  lineNumbers: boolean;
  lineNumberMode: string;
}

/** Vim's view of Settings: `number` is on for absolute and hybrid numbers, `relativenumber` for relative and hybrid. */
export function lineNumberOption(name: keyof LineNumberOptions, settings: ShownLineNumbers): boolean {
  const set = useLineNumberOptions.getState().options?.[name];
  if (set !== undefined) return set;
  return settings.lineNumbers && settings.lineNumberMode !== (name === "number" ? "relative" : "absolute");
}

/** The line numbers editors show: Settings, unless Vim set `number` or `relativenumber` (both on: hybrid, as in Vim). */
export function shownLineNumbers(settings: ShownLineNumbers): ShownLineNumbers {
  if (!useLineNumberOptions.getState().options) return settings;
  const number = lineNumberOption("number", settings);
  const relative = lineNumberOption("relativenumber", settings);
  return {
    lineNumbers: number || relative,
    lineNumberMode: number && relative ? "hybrid" : relative ? "relative" : "absolute",
  };
}
