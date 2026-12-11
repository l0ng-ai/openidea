import { createContext, createElement, useContext, type ReactNode } from "react";

const PaneShown = createContext(true);

/** Kept-alive contents can move between editor tabs and tool windows, or nest inside either. */
export function PaneShownProvider({ value, children }: { value: boolean; children?: ReactNode }) {
  const parentShown = useContext(PaneShown);
  return createElement(PaneShown.Provider, { value: parentShown && value }, children);
}

export const usePaneShown = () => useContext(PaneShown);
