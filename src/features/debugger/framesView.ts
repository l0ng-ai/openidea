/** What a row of the Frames list shows (IDEA's Customize Threads View), kept across sessions and restarts. */
import { create } from "zustand";

export interface FramesView {
  lineNumbers: boolean;
  fileNames: boolean;
  argumentTypes: boolean;
}

export const FRAMES_VIEW_KEY = "openidea.debugger.framesView.v1";

export function loadFramesView(): FramesView {
  let saved: Partial<Record<keyof FramesView, unknown>> | null = null;
  try {
    saved = JSON.parse(localStorage.getItem(FRAMES_VIEW_KEY) ?? "null");
  } catch {
    // storage unavailable or damaged: everything is shown
  }
  return {
    lineNumbers: saved?.lineNumbers !== false,
    fileNames: saved?.fileNames !== false,
    argumentTypes: saved?.argumentTypes !== false,
  };
}

export const useFramesView = create<FramesView>(loadFramesView);

export function toggleFramesView(part: keyof FramesView) {
  useFramesView.setState((s) => ({ [part]: !s[part] }));
  try {
    localStorage.setItem(FRAMES_VIEW_KEY, JSON.stringify(useFramesView.getState()));
  } catch {
    // storage unavailable: the choice lasts until the window closes
  }
}
