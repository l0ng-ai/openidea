import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { act, renderHook } from "@testing-library/react";
import { fontZoom, setFontZoom } from "@/editor/core/cm/prefs";
import { installColorScheme } from "@/editor/core/colorSchemeRuntime";
import { executeAction, getAction } from "@/platform/actions";
import { getContext, setContext } from "@/platform/context";
import type { Settings } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { registerToolWindow } from "./contributions";
import { installDistractionFree, resetDistractionFree, setDistractionFree } from "./distractionFree";
import {
  PRESENTATION_MODE_ACTION,
  installPresentationMode,
  isPresentationMode,
  presentationFont,
  setPresentationMode,
  togglePresentationMode,
  useEditorFontSize,
  usePresentationMode,
} from "./presentationMode";
import { isZenMode, toggleZenMode } from "./zenMode";
import { installToolWindowActions } from "./toolwindows/actions";
import { isToolWindowVisible, loadToolWindowLayout, resetToolWindowLayout, showToolWindow } from "./toolwindows/store";

const win = vi.hoisted(() => ({ fullscreen: false }));
const { windowIsFullscreen, windowToggleFullscreen } = vi.hoisted(() => ({
  windowIsFullscreen: vi.fn(async () => win.fullscreen),
  windowToggleFullscreen: vi.fn(async () => {
    win.fullscreen = !win.fullscreen;
    return { status: "ok", data: win.fullscreen };
  }),
}));

vi.mock("@/platform/ipc", async (orig) => {
  const actual = await orig<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    isTauri: () => true,
    commands: { ...actual.commands, windowIsFullscreen, windowToggleFullscreen },
    onIdeEvent: () => () => {},
  };
});

const Empty = () => null;
const settings = useProject.getState().settings;
const title = () => getAction(PRESENTATION_MODE_ACTION)?.title;
const rootVar = (name: string) => document.documentElement.style.getPropertyValue(name);
const setEditor = (editor: object) => useProject.setState({ settings: { editor } as unknown as Settings });
let disposers: Array<() => void> = [];

beforeEach(() => {
  localStorage.clear();
  resetToolWindowLayout();
  resetDistractionFree();
  win.fullscreen = false;
  windowToggleFullscreen.mockClear();
  disposers = [
    registerToolWindow({ id: "project", title: "Project", icon: "folder", anchor: "left", component: Empty }),
    registerToolWindow({ id: "terminal", title: "Terminal", icon: "terminal", anchor: "bottom", component: Empty }),
    installDistractionFree(),
    installPresentationMode(),
  ];
  loadToolWindowLayout("/work/talk");
  showToolWindow("terminal");
});

afterEach(async () => {
  await setPresentationMode(false);
  disposers.reverse().forEach((d) => d());
  resetDistractionFree();
  useProject.setState({ settings });
});

describe("presentation mode", () => {
  it("enters full screen without tool windows, and restores both on exit", async () => {
    expect(title()).toBe("Enter Presentation Mode");
    await executeAction(PRESENTATION_MODE_ACTION);
    expect(title()).toBe("Exit Presentation Mode");
    expect(getContext().presentationMode).toBe(true);
    expect(win.fullscreen).toBe(true);
    expect(isToolWindowVisible("terminal")).toBe(false);
    await executeAction(PRESENTATION_MODE_ACTION);
    expect(title()).toBe("Enter Presentation Mode");
    expect(getContext().presentationMode).toBe(false);
    expect(win.fullscreen).toBe(false);
    expect(isToolWindowVisible("terminal")).toBe(true);
  });

  it("keeps full screen on exit when the window already had it", async () => {
    win.fullscreen = true;
    await togglePresentationMode();
    await togglePresentationMode();
    expect(windowToggleFullscreen).not.toHaveBeenCalled();
    expect(win.fullscreen).toBe(true);
  });

  it("does not turn full screen back on when it was left another way", async () => {
    await togglePresentationMode();
    win.fullscreen = false;
    expect(title()).toBe("Exit Presentation Mode");
    await togglePresentationMode();
    expect(win.fullscreen).toBe(false);
    expect(isPresentationMode()).toBe(false);
  });

  it("enters once when run again before full screen has switched", async () => {
    await Promise.all([togglePresentationMode(), togglePresentationMode()]);
    expect(windowToggleFullscreen).toHaveBeenCalledTimes(1);
    expect(isPresentationMode()).toBe(true);
  });

  it("leaves tool windows hidden until Distraction Free Mode is off too, in either order", async () => {
    setDistractionFree(true);
    await togglePresentationMode();
    await togglePresentationMode();
    expect(isToolWindowVisible("terminal")).toBe(false);
    await togglePresentationMode();
    setDistractionFree(false);
    expect(isToolWindowVisible("terminal")).toBe(false);
    await togglePresentationMode();
    expect(isToolWindowVisible("terminal")).toBe(true);
  });

  it("hides the tool windows of a project opened in the mode, also the same one again", async () => {
    await togglePresentationMode();
    loadToolWindowLayout("/work/other");
    expect(isToolWindowVisible("project")).toBe(false);
    loadToolWindowLayout("/work/other");
    expect(isToolWindowVisible("project")).toBe(false);
  });

  it("leaves full screen when it ends before full screen was reached", async () => {
    const entering = setPresentationMode(true);
    await setPresentationMode(false);
    await entering;
    expect(win.fullscreen).toBe(false);
    expect(isPresentationMode()).toBe(false);
  });

  it("leaves full screen to a Zen Mode entered meanwhile", async () => {
    await togglePresentationMode();
    await toggleZenMode();
    await togglePresentationMode();
    expect(win.fullscreen).toBe(true);
    expect(isZenMode()).toBe(true);
    await toggleZenMode();
    expect(win.fullscreen).toBe(false);
  });

  it("keeps full screen when Zen Mode is left first, then leaves it", async () => {
    await toggleZenMode();
    await togglePresentationMode();
    await toggleZenMode();
    expect(win.fullscreen).toBe(true);
    expect(isToolWindowVisible("terminal")).toBe(false);
    await togglePresentationMode();
    expect(win.fullscreen).toBe(false);
    expect(isToolWindowVisible("terminal")).toBe(true);
  });

  it("leaves full screen when the Zen Mode entered meanwhile ended with Distraction Free Mode", async () => {
    await togglePresentationMode();
    await toggleZenMode();
    setDistractionFree(false);
    await togglePresentationMode();
    expect(win.fullscreen).toBe(false);
  });

  it("does not flip full screen back when Zen Mode is entered at the same time", async () => {
    await Promise.all([togglePresentationMode(), toggleZenMode()]);
    expect(win.fullscreen).toBe(true);
    await Promise.all([togglePresentationMode(), toggleZenMode()]);
    expect(win.fullscreen).toBe(false);
  });

  it("hides a tool window opened in Distraction Free Mode, and restores the first layout", async () => {
    setDistractionFree(true);
    showToolWindow("project");
    await togglePresentationMode();
    expect(isToolWindowVisible("project")).toBe(false);
    setDistractionFree(false);
    await togglePresentationMode();
    expect(isToolWindowVisible("terminal")).toBe(true);
  });

  it("ends when a tool window layout is restored", async () => {
    setContext("projectOpen", true);
    disposers.push(installToolWindowActions(), () => setContext("projectOpen", false));
    await togglePresentationMode();
    await executeAction("layout.restoreDefault");
    await vi.waitFor(() => expect(win.fullscreen).toBe(false));
    expect(isPresentationMode()).toBe(false);
    expect(isToolWindowVisible("project")).toBe(true);
  });
});

describe("presentation mode font", () => {
  it("enlarges a smaller font with its line spacing, and never shrinks a larger one", () => {
    expect(presentationFont({ fontSize: 12, lineHeight: 18 })).toEqual({ fontSize: 24, lineHeight: 36 });
    expect(presentationFont({ fontSize: 30, lineHeight: 40 })).toEqual({ fontSize: 30, lineHeight: 40 });
    expect(presentationFont(undefined)).toEqual({ fontSize: 24, lineHeight: 41 });
  });

  it("applies to every view of file text, follows settings, and goes away on exit", () => {
    disposers.push(installColorScheme());
    setEditor({ fontSize: 12, lineHeight: 18 });
    usePresentationMode.setState({ active: true });
    expect(rootVar("--openidea-editor-font-size")).toBe("24px");
    expect(rootVar("--openidea-editor-line-height")).toBe("36px");
    setEditor({ fontSize: 28, lineHeight: 42 });
    expect(rootVar("--openidea-editor-font-size")).toBe("28px");
    setEditor({ fontSize: 12, lineHeight: 18 });
    usePresentationMode.setState({ active: false });
    expect(rootVar("--openidea-editor-font-size")).toBe("12px");
    expect(rootVar("--openidea-editor-line-height")).toBe("18px");
    expect(rootVar("--openidea-presentation-size")).toBe("");
  });

  it("is the size components that lay out by it read", () => {
    setEditor({ fontSize: 12 });
    const { result } = renderHook(() => useEditorFontSize());
    expect(result.current).toBe(12);
    act(() => usePresentationMode.setState({ active: true }));
    expect(result.current).toBe(24);
    act(() => usePresentationMode.setState({ active: false }));
    expect(result.current).toBe(12);
  });

  it("makes views outside the editor tabs read their line height again, on entering and leaving", () => {
    disposers.push(installColorScheme());
    const view = new EditorView({ parent: document.body });
    const themes = [true, false, true].map((active) => {
      usePresentationMode.setState({ active });
      return view.themeClasses;
    });
    expect(themes[0]).not.toBe(themes[1]);
    expect(themes[2]).toBe(themes[0]);
    view.destroy();
  });

  it("is what a zoomed editor adds its zoom to", () => {
    const view = new EditorView({ state: EditorState.create({ extensions: [fontZoom] }) });
    view.dispatch({ effects: setFontZoom.of(3) });
    expect(view.dom.style.getPropertyValue("--openidea-editor-font-size")).toBe(
      "calc(var(--openidea-presentation-size, var(--openidea-editor-base-size, var(--fs-code))) + 3px)",
    );
    view.destroy();
  });
});
