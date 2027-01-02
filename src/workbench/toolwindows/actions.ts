import { registerAction, registerActions, retitleAction, type Action } from "@/platform/actions";
import { setContext } from "@/platform/context";
import { formatMessage, tx } from "@/platform/i18n";
import { occurrenceNavigator, showStatusInfo, useContributions } from "../contributions";
import { scrollFocusedTreeToCenter } from "@/ui/Tree";
import { isDistractionFree, setDistractionFree } from "../distractionFree";
import { setPresentationMode } from "../presentationMode";
import { focusEditor } from "../focus";
import { chooseItem, promptInput } from "../inputDialogs";
import { toggleMaximizeActiveView } from "../maximizeActiveView";
import { confirm } from "../messages";
import {
  deleteLayout,
  layoutNames,
  renameLayout,
  restoreCurrentLayout,
  restoreDefaultLayout,
  restoreLayout,
  saveCurrentLayout,
  saveLayout,
  useToolWindowLayouts,
} from "./layouts";
import { closeSelectedContent } from "./content";
import { toggleMoreToolWindowsSide } from "./stripes";
import {
  activateToolWindow,
  hideActiveToolWindow,
  hideAllToolWindows,
  hideSideToolWindows,
  hideToolWindow,
  jumpToLastToolWindow,
  toggleAnchorToolWindows,
  lastUsedToolWindow,
  openInActionId,
  openInEnabled,
  resizeActiveToolWindow,
  setToolWindowOpenIn,
  setToolWindowViewMode,
  TOGGLE_TOOL_WINDOW,
  toolWindowsRestorable,
  useToolWindowLayout,
  toggleMaximizeToolWindow,
  toggleToolWindow,
  viewModeOf,
  type ToolWindowSlot,
} from "./store";

/**
 * Next / Previous Occurrence: steps through the results of the focused tool
 * window, else of the last active one, else of a shown one, so it also works
 * from the editor. The editor gets the focus only when the action ran outside
 * the tool window.
 */
export function goToOccurrence(dir: 1 | -1): boolean {
  const s = useToolWindowLayout.getState();
  for (const id of new Set([s.focused, s.lastActive, lastUsedToolWindow(), ...Object.values(s.visible)])) {
    const nav = id ? occurrenceNavigator(id) : null;
    if (!nav) continue;
    const step = nav.go(dir, s.focused !== id);
    if (step) showStatusInfo(formatMessage(tx("{index} of {total}"), { index: step.index, total: step.total }));
    return !!step;
  }
  return false;
}

/** Window › Tool Window Layouts. */
function layoutActions(): Action[] {
  const exitDistractionFree = () => {
    void setPresentationMode(false);
    if (isDistractionFree()) setDistractionFree(false);
  };
  const pick = (title: string) =>
    chooseItem({ title, items: layoutNames(), empty: "No saved layouts. Use Save Current Layout as… first." });
  const free = (current?: string) => (v: string) =>
    !v.trim()
      ? "Enter a layout name"
      : v.trim() !== current && layoutNames().includes(v.trim())
        ? "A layout with this name exists"
        : null;
  return [
    {
      id: "layout.save",
      title: "Save Current Layout as…",
      category: "Window",
      keywords: ["tool window layout", "store layout"],
      when: "projectOpen",
      run: async () => {
        const active = useToolWindowLayouts.getState().active;
        const name = await promptInput({
          title: "Save Current Layout as",
          label: "Layout name:",
          initial: active ?? "",
          okLabel: "Save",
          validate: (v) => (v.trim() ? null : "Enter a layout name"),
        });
        if (name) saveLayout(name);
      },
    },
    {
      id: "layout.restore",
      title: "Restore Tool Window Layout",
      description: "Restores the saved layout named `arg`, or asks which one.",
      category: "Window",
      keywords: ["tool window layout"],
      when: "projectOpen",
      run: async ({ arg }) => {
        exitDistractionFree();
        const name = typeof arg === "string" ? arg : await pick("Restore Layout");
        if (name) restoreLayout(name);
      },
    },
    {
      id: "layout.restoreCurrent",
      title: "Restore Current Layout",
      description: "Restores the active saved layout, or the default layout when none is active.",
      category: "Window",
      keywords: ["tool window layout", "reset"],
      when: "projectOpen",
      run: () => {
        exitDistractionFree();
        restoreCurrentLayout();
      },
    },
    {
      id: "layout.saveCurrent",
      title: "Save Changes in Current Layout",
      category: "Window",
      keywords: ["tool window layout", "store layout"],
      when: "projectOpen && toolWindowLayoutActive",
      run: ({ arg }) => {
        if (typeof arg === "string" && arg !== useToolWindowLayouts.getState().active) return;
        saveCurrentLayout();
      },
    },
    {
      id: "layout.restoreDefault",
      title: "Restore Default Layout",
      category: "Window",
      keywords: ["tool window layout", "reset"],
      when: "projectOpen",
      toggled: () => useToolWindowLayouts.getState().active === null,
      run: () => {
        exitDistractionFree();
        restoreDefaultLayout();
      },
    },
    {
      id: "layout.rename",
      title: "Rename Tool Window Layout…",
      category: "Window",
      when: "toolWindowLayoutsSaved",
      run: async ({ arg }) => {
        const from = typeof arg === "string" ? arg : await pick("Rename Layout");
        if (!from || !layoutNames().includes(from)) return;
        const to = await promptInput({
          title: "Rename Layout",
          label: "New name:",
          initial: from,
          okLabel: "Rename",
          validate: free(from),
        });
        if (to) renameLayout(from, to);
      },
    },
    {
      id: "layout.delete",
      title: "Delete Tool Window Layout…",
      category: "Window",
      when: "toolWindowLayoutsSaved",
      run: async ({ arg }) => {
        const name = typeof arg === "string" ? arg : await pick("Delete Layout");
        if (
          name &&
          layoutNames().includes(name) &&
          (await confirm({
            title: "Delete Layout",
            message: tx`Delete the layout '${name}'?`,
            ok: "Delete",
            icon: "warning",
          }))
        )
          deleteLayout(name);
      },
    },
  ];
}

/** Registers `toolwindow.<id>` for every tool window plus the generic tool window actions. */
export function installToolWindowActions(): () => void {
  const perWindow = new Map<string, { title: string; icon: string; dispose: () => void }>();

  const sync = () => {
    const windows = useContributions.getState().toolWindows;
    for (const [id, entry] of perWindow) {
      const tw = windows.get(id);
      if (!tw || tw.title !== entry.title || tw.icon !== entry.icon) {
        entry.dispose();
        perWindow.delete(id);
      }
    }
    for (const [id, tw] of windows) {
      if (perWindow.has(id)) continue;
      const dispose = registerAction({
        id: `toolwindow.${id}`,
        title: tw.title,
        verbatim: tw.verbatim,
        category: "Tool Windows",
        icon: tw.icon,
        keywords: ["tool window", "show", "hide"],
        run: ({ arg }) => (arg === TOGGLE_TOOL_WINDOW ? toggleToolWindow(id) : activateToolWindow(id)),
      });
      perWindow.set(id, { title: tw.title, icon: tw.icon, dispose });
    }
  };
  sync();
  const unsubscribe = useContributions.subscribe((s, prev) => {
    if (s.toolWindows !== prev.toolWindows) sync();
  });
  const publishLayouts = () => {
    const { layouts, active } = useToolWindowLayouts.getState();
    setContext("toolWindowLayoutsSaved", layouts.length > 0);
    setContext("toolWindowLayoutActive", !!active);
  };
  publishLayouts();
  const unsubscribeLayouts = useToolWindowLayouts.subscribe(publishLayouts);
  /** The window an Options menu names, else the active one. */
  const viewModeTarget = (arg?: unknown) => {
    const s = useToolWindowLayout.getState();
    return typeof arg === "string" ? arg : (s.focused ?? s.lastActive);
  };

  const disposeStatic = registerActions([
    {
      id: "toolwindow.moveMore",
      title: "Move More Tool Windows Button",
      category: "Window",
      run: toggleMoreToolWindowsSide,
    },
    {
      id: "toolwindow.hideAll",
      title: "Hide All Tool Windows",
      category: "Window",
      keywords: ["restore tool windows"],
      run: hideAllToolWindows,
    },
    {
      id: "toolwindow.jumpToLast",
      title: "Jump to Last Tool Window",
      category: "Window",
      keywords: ["tool window", "focus"],
      when: "projectOpen",
      run: jumpToLastToolWindow,
    },
    {
      // IDEA: also from the editor, hiding the last active window if it is still shown.
      id: "toolwindow.hideActive",
      title: "Hide Active Tool Window",
      category: "Window",
      when: "projectOpen && !popupOpen",
      run: hideActiveToolWindow,
    },
    {
      // IDEA's HideSideWindows: every window on the active window's side.
      id: "toolwindow.hideSide",
      title: "Hide Side Tool Windows",
      category: "Window",
      keywords: ["tool window"],
      when: "projectOpen && !popupOpen",
      run: hideSideToolWindows,
    },
    {
      id: "toolwindow.toggleLeft",
      title: "Toggle Left Tool Windows",
      category: "Window",
      keywords: ["tool window", "left", "sidebar"],
      when: "projectOpen && !popupOpen",
      run: () => toggleAnchorToolWindows("left"),
    },
    {
      id: "toolwindow.toggleRight",
      title: "Toggle Right Tool Windows",
      category: "Window",
      keywords: ["tool window", "right", "sidebar"],
      when: "projectOpen && !popupOpen",
      run: () => toggleAnchorToolWindows("right"),
    },
    {
      id: "toolwindow.toggleBottom",
      title: "Toggle Bottom Tool Windows",
      category: "Window",
      keywords: ["tool window", "bottom", "panel"],
      when: "projectOpen && !popupOpen",
      run: () => toggleAnchorToolWindows("bottom"),
    },
    {
      // Close Content, as IDEA (⌘W / Ctrl+F4 in a tool window): the selected closable tab, else the window.
      id: "toolwindow.closeContent",
      title: "Close Tool Window Tab",
      category: "Window",
      when: "toolWindowFocus && !popupOpen",
      run: () => {
        const s = useToolWindowLayout.getState();
        const id = s.focused ?? s.lastActive;
        if (id && !closeSelectedContent(id)) hideToolWindow(id);
      },
    },
    {
      id: "toolwindow.focusEditor",
      title: "Focus Editor",
      category: "Window",
      when: "toolWindowFocus && !popupOpen",
      run: () => focusEditor(),
    },
    {
      id: "tree.scrollToCenter",
      title: "Scroll Tree to Center",
      category: "Navigate",
      keywords: ["tree", "selection", "scroll to center"],
      when: "treeFocus && !popupOpen",
      run: () => scrollFocusedTreeToCenter(),
    },
    {
      id: "navigate.nextOccurrence",
      title: "Next Occurrence",
      category: "Navigate",
      icon: "arrow-down",
      keywords: ["usage", "result", "find"],
      when: "projectOpen",
      run: () => void goToOccurrence(1),
    },
    {
      id: "navigate.prevOccurrence",
      title: "Previous Occurrence",
      category: "Navigate",
      icon: "arrow-up",
      keywords: ["usage", "result", "find"],
      when: "projectOpen",
      run: () => void goToOccurrence(-1),
    },
    ...layoutActions(),
    {
      id: "toolwindow.maximize",
      title: "Maximize Tool Window",
      category: "Window",
      when: "toolWindowFocus",
      run: () => {
        const s = useToolWindowLayout.getState();
        const id = s.focused ?? s.lastActive;
        if (id) toggleMaximizeToolWindow(id);
      },
    },
    {
      id: "window.maximizeActiveView",
      title: "Maximize Active View",
      description:
        "Maximizes or restores the focused tool window, or hides all tool windows and squeezes other split editors to maximize the active editor tab.",
      category: "Window",
      keywords: ["maximize", "restore", "editor", "tool window", "split", "toggle", "squeeze", "pane"],
      run: toggleMaximizeActiveView,
    },
    ...(
      [
        ["dockPinned", "Dock Pinned"],
        ["dockUnpinned", "Dock Unpinned"],
        ["undock", "Undock"],
        ["float", "Float"],
        ["window", "Window"],
      ] as const
    ).map(([mode, title]): Action => ({
      id: `toolwindow.viewMode.${mode}`,
      title,
      category: "Window",
      keywords: ["tool window", "view mode"],
      toggled: () => {
        const id = viewModeTarget();
        return !!id && viewModeOf(id) === mode;
      },
      run: ({ arg }) => {
        const id = viewModeTarget(arg);
        if (id) setToolWindowViewMode(id, mode);
      },
    })),
    // Stripe button › Open In (Settings › Appearance › Choose where tool windows open).
    ...(
      [
        [null, "Open Tool Window Where Its Button Is"],
        ["left", "Open Tool Window in Left Top"],
        ["left-split", "Open Tool Window in Left Bottom"],
        ["bottom", "Open Tool Window in Bottom Left"],
        ["bottom-split", "Open Tool Window in Bottom Right"],
        ["right-split", "Open Tool Window in Right Bottom"],
        ["right", "Open Tool Window in Right Top"],
      ] as const satisfies ReadonlyArray<readonly [ToolWindowSlot | null, string]>
    ).map(([slot, title]): Action => ({
      id: openInActionId(slot),
      title,
      category: "Window",
      keywords: ["tool window", "open in", "area"],
      enabled: () => openInEnabled(),
      toggled: () => {
        const id = viewModeTarget();
        return !!id && (useToolWindowLayout.getState().placements[id]?.openIn ?? null) === slot;
      },
      run: ({ arg }) => {
        const id = viewModeTarget(arg);
        if (id) setToolWindowOpenIn(id, slot);
      },
    })),
    ...(["left", "right", "up", "down"] as const).map((dir): Action => ({
      id: `toolwindow.resize${dir[0]!.toUpperCase()}${dir.slice(1)}`,
      title: { left: "Stretch to Left", right: "Stretch to Right", up: "Stretch to Top", down: "Stretch to Bottom" }[
        dir
      ],
      category: "Window",
      keywords: ["resize tool window", "tool window size"],
      when: "toolWindowFocus",
      run: () => resizeActiveToolWindow(dir),
    })),
  ]);

  // Pressed again with every window hidden, Hide All restores them: its title says so.
  const retitleHideAll = () =>
    retitleAction("toolwindow.hideAll", toolWindowsRestorable() ? "Restore Tool Windows" : undefined);
  retitleHideAll();
  const unsubscribeHideAll = useToolWindowLayout.subscribe(retitleHideAll);

  return () => {
    unsubscribe();
    unsubscribeLayouts();
    unsubscribeHideAll();
    retitleAction("toolwindow.hideAll", undefined);
    disposeStatic();
    perWindow.forEach((e) => e.dispose());
    perWindow.clear();
  };
}
