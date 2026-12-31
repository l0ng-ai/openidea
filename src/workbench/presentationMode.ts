/**
 * Presentation Mode (View › Appearance), IDEA's TogglePresentationMode: full
 * screen, file text at least `PRESENTATION_FONT_SIZE` px, and no toolbar, tool
 * windows, stripes or status bar. Unlike Distraction Free Mode the editor keeps
 * its tabs, gutter and breadcrumbs. Leaving restores the tool windows, and full
 * screen when the mode turned it on. The mode ends with the window.
 */
import { create } from "zustand";
import { registerAction, type Action } from "@/platform/actions";
import { setContext } from "@/platform/context";
import { useProject } from "@/platform/project";
import { isDistractionFree } from "./distractionFree";
import { enterDistractionFreeLayout, exitDistractionFreeLayout, useToolWindowLayout } from "./toolwindows/store";
import { changeFullscreen, presentationFullscreen, readFullscreen, setFullscreen } from "./zenMode";

export const PRESENTATION_MODE_ACTION = "view.togglePresentationMode";
/** IDEA's default presentation mode font size. */
const PRESENTATION_FONT_SIZE = 24;

export const usePresentationMode = create<{ active: boolean }>(() => ({ active: false }));

export function isPresentationMode(): boolean {
  return usePresentationMode.getState().active;
}

/** The editor font of the mode: never smaller than the configured one, with its line spacing kept. */
export function presentationFont(editor: { fontSize?: number | null; lineHeight?: number | null } | undefined): {
  fontSize: number;
  lineHeight: number;
} {
  // The fallbacks are `--fs-code` and `--lh-code`.
  const size = editor?.fontSize || 13;
  const fontSize = Math.max(PRESENTATION_FONT_SIZE, size);
  return { fontSize, lineHeight: Math.round(((editor?.lineHeight || 22) * fontSize) / size) };
}

/** The configured editor font size, enlarged while the mode is on. */
export function useEditorFontSize(): number | undefined {
  const fontSize = useProject((s) => s.settings?.editor?.fontSize);
  const active = usePresentationMode((s) => s.active);
  return (active ? presentationFont({ fontSize }).fontSize : fontSize) ?? undefined;
}

export function setPresentationMode(active: boolean): Promise<void> {
  if (active === isPresentationMode()) return Promise.resolve();
  usePresentationMode.setState({ active });
  setContext("presentationMode", active);
  if (active) enterDistractionFreeLayout();
  else if (!isDistractionFree()) exitDistractionFreeLayout();
  return changeFullscreen(async () => {
    const own = presentationFullscreen;
    if (active) {
      own.owned = !(await readFullscreen());
      own.zen = false;
      if (own.owned) await setFullscreen(true);
    } else if (own.owned && !(own.zen && isDistractionFree())) await setFullscreen(false);
  });
}

/** The toggle in progress: full screen only flips, so a second run must not read the state before it lands. */
let pending: Promise<void> | null = null;

export function togglePresentationMode(): Promise<void> {
  pending ??= setPresentationMode(!isPresentationMode()).finally(() => (pending = null));
  return pending;
}

function action(active: boolean): Action {
  return {
    id: PRESENTATION_MODE_ACTION,
    title: active ? "Exit Presentation Mode" : "Enter Presentation Mode",
    category: "View",
    keywords: ["presentation", "full screen", "large font", "toggle presentation mode"],
    run: togglePresentationMode,
  };
}

/** Registers the action; its title follows the mode. Hides the tool windows of a project opened in the mode. */
export function installPresentationMode(): () => void {
  let dispose = registerAction(action(isPresentationMode()));
  const unsubMode = usePresentationMode.subscribe((s) => {
    const previous = dispose;
    dispose = registerAction(action(s.active));
    previous();
  });
  const unsubLayout = useToolWindowLayout.subscribe((s, prev) => {
    if (s.layoutLoads !== prev.layoutLoads && isPresentationMode()) enterDistractionFreeLayout();
  });
  setContext("presentationMode", isPresentationMode());
  return () => {
    unsubMode();
    unsubLayout();
    dispose();
  };
}
