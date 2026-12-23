import { createContext, createElement, use, useContext, type ReactNode } from "react";

const PaneShown = createContext(true);

/** Kept-alive contents can move between editor tabs and tool windows, or nest inside either. */
export function PaneShownProvider({ value, children }: { value: boolean; children?: ReactNode }) {
  const parentShown = useContext(PaneShown);
  return createElement(PaneShown.Provider, { value: parentShown && value }, children);
}

/**
 * Whether this pane is visible. Pass `false` when the caller has nothing to pause or resume
 * while hidden so switching kept-alive tabs skips re-rendering idle rows.
 */
export const usePaneShown = (subscribe = true) => (subscribe ? use(PaneShown) : true);
