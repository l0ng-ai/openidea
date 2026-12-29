import { createElement } from "react";
import { fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerAction } from "@/platform/actions";
import { _resetI18nForTests, setLocale } from "@/platform/i18n";
import { useKeymap } from "@/platform/keymap";
import * as ipc from "@/platform/ipc";
import { setMachineRoute } from "@/platform/tauriCore";
import { resetDistractionFree, setDistractionFree } from "@/workbench/distractionFree";
import { usePresentationMode } from "@/workbench/presentationMode";
import { useFullscreen } from "@/workbench/zenMode";
import { registerMenuSlotItem, registerStatusItem, registerToolWindow } from "@/workbench/contributions";
import { setOtherVcsRoots } from "@/platform/gitEnabled";
import { useProject } from "@/platform/project";
import { _reloadLayouts, saveLayout } from "@/workbench/toolwindows/layouts";
import { clearContext, setContext } from "@/platform/context";
import {
  buildMenuConfig,
  disabledMenuActions,
  dynamicMenuItems,
  installMenuBridge,
  menuAccelerator,
  menuActionIds,
  returnFocusAfterMenu,
  routeMenuEvent,
} from "../menuBridge";
import { Dialog } from "@/ui/Dialog";
import { acquirePopup } from "@/ui/popupState";

vi.mock("@tauri-apps/api/webviewWindow", () => ({
  getCurrentWebviewWindow: () => ({ listen: async () => () => {} }),
}));

describe("menu state from the frontend", () => {
  it("preserves the plugin's Tools submenu order and uses the localized actions", () => {
    const slot = "pluginTools/plugin.notes.menu";
    const offs = ["Write", "Find"].flatMap((title) => {
      const action = `plugin.notes.${title.toLowerCase()}`;
      return [
        registerAction({ id: action, title, run: () => {} }),
        registerMenuSlotItem(slot, { action, label: action }),
      ];
    });
    try {
      expect(dynamicMenuItems()[slot]?.map((i) => i.label)).toEqual(["Write", "Find"]);
    } finally {
      offs.forEach((off) => off());
    }
  });

  it("does not configure the native window menu on a phone paired with the desktop", async () => {
    vi.useFakeTimers();
    vi.spyOn(ipc, "isTauri").mockReturnValue(true);
    const configure = vi.spyOn(ipc.commands, "menuConfigure").mockResolvedValue();
    setMachineRoute(() => null);
    const dispose = installMenuBridge();
    try {
      await vi.advanceTimersByTimeAsync(120);
      expect(configure).not.toHaveBeenCalled();
    } finally {
      dispose();
      setMachineRoute(null);
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });

  it("refreshes the focused window's enablement even if context changes during the debounce", async () => {
    vi.useFakeTimers();
    vi.spyOn(ipc, "isTauri").mockReturnValue(true);
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    vi.spyOn(ipc.commands, "appBuildInfo").mockRejectedValue(new Error("No build info in tests"));
    vi.spyOn(ipc.commands, "menuConfigure").mockResolvedValue();
    vi.spyOn(ipc.commands, "menuModel").mockResolvedValue([
      { kind: "action", id: "test.menuFocus", label: "Test", hint: null, arg: null, checked: null },
    ]);
    const pushDisabled = vi.spyOn(ipc.commands, "menuSetDisabled").mockResolvedValue();
    const offAction = registerAction({ id: "test.menuFocus", title: "Test", run: () => {} });
    const dispose = installMenuBridge();
    try {
      await vi.advanceTimersByTimeAsync(120);
      expect(pushDisabled).toHaveBeenCalledWith([]);
      pushDisabled.mockClear();

      window.dispatchEvent(new Event("focus"));
      setContext("testMenuFocusNoise", true);
      await vi.advanceTimersByTimeAsync(120);

      expect(pushDisabled).toHaveBeenCalledExactlyOnceWith([]);
    } finally {
      dispose();
      offAction();
      clearContext("testMenuFocusNoise");
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });

  it("pushes enablement once when the window loses focus, for its Settings window (#3625)", async () => {
    vi.useFakeTimers();
    vi.spyOn(ipc, "isTauri").mockReturnValue(true);
    const hasFocus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    vi.spyOn(ipc.commands, "appBuildInfo").mockRejectedValue(new Error("No build info in tests"));
    vi.spyOn(ipc.commands, "menuConfigure").mockResolvedValue();
    vi.spyOn(ipc.commands, "menuModel").mockResolvedValue([
      { kind: "action", id: "test.menuBlur", label: "Test", hint: null, arg: null, checked: null },
    ]);
    const pushDisabled = vi.spyOn(ipc.commands, "menuSetDisabled").mockResolvedValue();
    const offAction = registerAction({ id: "test.menuBlur", title: "Test", when: "testMenuBlurEditor", run: () => {} });
    setContext("testMenuBlurEditor", true);
    const dispose = installMenuBridge();
    try {
      await vi.advanceTimersByTimeAsync(120);
      expect(pushDisabled).toHaveBeenCalledExactlyOnceWith([]);
      pushDisabled.mockClear();

      // Focus moves to the Settings window: the editor loses focus, then the window blurs.
      hasFocus.mockReturnValue(false);
      setContext("testMenuBlurEditor", false);
      window.dispatchEvent(new Event("blur"));
      await vi.advanceTimersByTimeAsync(120);
      expect(pushDisabled).toHaveBeenCalledExactlyOnceWith(["test.menuBlur"]);
      pushDisabled.mockClear();

      // Later changes in a background window are not pushed.
      setContext("testMenuBlurEditor", true);
      await vi.advanceTimersByTimeAsync(120);
      expect(pushDisabled).not.toHaveBeenCalled();
    } finally {
      dispose();
      offAction();
      clearContext("testMenuBlurEditor");
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });

  it("brings Settings back once the dialog opened from its menu closes (#3625)", async () => {
    vi.useFakeTimers();
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const focusSettings = vi.fn(async () => {});
    try {
      // About opens a dialog: Settings waits under it.
      const about = returnFocusAfterMenu(
        Promise.resolve(true)
          .then(() => setContext("popupOpen", true))
          .then(() => true),
        focusSettings,
      );
      await vi.advanceTimersByTimeAsync(1000);
      expect(focusSettings).not.toHaveBeenCalled();
      setContext("popupOpen", false);
      await about;
      expect(focusSettings).toHaveBeenCalledOnce();

      // An action that opens nothing: Settings comes back right away.
      focusSettings.mockClear();
      const saveAll = returnFocusAfterMenu(Promise.resolve(true), focusSettings);
      await vi.advanceTimersByTimeAsync(300);
      await saveAll;
      expect(focusSettings).toHaveBeenCalledOnce();

      // Focus moved on (a new window or a native dialog): Settings stays where it is.
      focusSettings.mockClear();
      vi.mocked(document.hasFocus).mockReturnValue(false);
      const open = returnFocusAfterMenu(Promise.resolve(true), focusSettings);
      await vi.advanceTimersByTimeAsync(300);
      await open;
      expect(focusSettings).not.toHaveBeenCalled();
    } finally {
      clearContext("popupOpen");
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });

  it.each([
    ["the focus never left it", () => {}, true],
    ["nothing can take the focus back", () => document.querySelector("button")!.remove(), true],
    ["the user clicked beside it", () => fireEvent.pointerDown(document.querySelector("button")!), false],
    [
      "the user clicked in a menu of its own",
      () => {
        const menu = document.body.appendChild(document.createElement("div"));
        menu.dataset.popup = "";
        fireEvent.pointerDown(menu);
        menu.remove();
      },
      true,
    ],
    ["the user focused something beside it", () => document.querySelector("button")!.focus(), false],
  ])("brings Settings back after a dialog beside the workbench closes: %s", async (_, meanwhile, returns) => {
    vi.useFakeTimers();
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const focusSettings = vi.fn(async () => {});
    const ui = (open: boolean) =>
      createElement(Dialog, { open, title: "Evaluate", modeless: "window", onClose: () => {}, children: "x" });
    const opener = document.body.appendChild(document.createElement("button"));
    opener.focus();
    const { rerender } = render(ui(true));
    try {
      const evaluate = returnFocusAfterMenu(Promise.resolve(true), focusSettings);
      await vi.advanceTimersByTimeAsync(1000);
      expect(focusSettings).not.toHaveBeenCalled();
      meanwhile();
      rerender(ui(false));
      await evaluate;
      expect(focusSettings).toHaveBeenCalledTimes(returns ? 1 : 0);
    } finally {
      opener.remove();
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });

  it("waits for a popup that is still open when the dialog closes", async () => {
    vi.useFakeTimers();
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const focusSettings = vi.fn(async () => {});
    const { unmount } = render(
      createElement(Dialog, { open: true, title: "Evaluate", modeless: "window", onClose: () => {}, children: "x" }),
    );
    try {
      const evaluate = returnFocusAfterMenu(Promise.resolve(true), focusSettings);
      await vi.advanceTimersByTimeAsync(300);
      const close = acquirePopup();
      unmount();
      await vi.advanceTimersByTimeAsync(0);
      expect(focusSettings).not.toHaveBeenCalled();
      close();
      await evaluate;
      expect(focusSettings).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });

  it("leaves Settings behind when the dialog closes while another app is in front", async () => {
    vi.useFakeTimers();
    const hasFocus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const noFocusEvents = (e: Event) => e.stopImmediatePropagation();
    const focusSettings = vi.fn(async () => {});
    const ui = (open: boolean) =>
      createElement(Dialog, { open, title: "Evaluate", modeless: "window", onClose: () => {}, children: "x" });
    const opener = document.body.appendChild(document.createElement("button"));
    opener.focus();
    const { rerender } = render(ui(true));
    try {
      const evaluate = returnFocusAfterMenu(Promise.resolve(true), focusSettings);
      await vi.advanceTimersByTimeAsync(300);
      hasFocus.mockReturnValue(false);
      window.addEventListener("focusin", noFocusEvents, true);
      rerender(ui(false));
      await vi.advanceTimersByTimeAsync(0);
      window.removeEventListener("focusin", noFocusEvents, true);
      // Back in this app.
      hasFocus.mockReturnValue(true);
      fireEvent.focusIn(opener);
      await evaluate;
      expect(focusSettings).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("focusin", noFocusEvents, true);
      opener.remove();
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });

  it("lists registered tool windows by title and saved layouts", () => {
    localStorage.clear();
    _reloadLayouts();
    const offs = [
      registerToolWindow({ id: "zeta", title: "Terminal", icon: "terminal", anchor: "bottom", component: () => null }),
      registerToolWindow({ id: "alpha", title: "Problems", icon: "problems", anchor: "bottom", component: () => null }),
    ];
    saveLayout("Focus");
    saveLayout("Review");
    const dyn = dynamicMenuItems();
    expect(dyn.toolWindows!.map((i) => [i.action, i.label])).toEqual([
      ["toolwindow.alpha", "Problems"],
      ["toolwindow.zeta", "Terminal"],
    ]);
    expect(dyn.toolWindowLayouts).toEqual([
      { action: "layout.restore", arg: "Focus", label: "Focus", checked: false },
      { action: "layout.restore", arg: "Review", label: "Review", checked: true },
    ]);
    expect(buildMenuConfig("macos").dynamic).toEqual(dyn);
    offs.forEach((d) => d());
    localStorage.clear();
    _reloadLayouts();
  });

  it("disables the registered actions that cannot run now", () => {
    const offs = [
      registerAction({ id: "test.menu.always", title: "A", run: () => {} }),
      registerAction({ id: "test.menu.whenEditor", title: "B", when: "testMenuEditor", run: () => {} }),
    ];
    const ids = menuActionIds([
      {
        kind: "submenu",
        id: "x",
        label: "X",
        children: [
          { kind: "action", id: "test.menu.whenEditor", label: "B", hint: null, arg: null, checked: null },
          { kind: "action", id: "test.menu.always", label: "A", hint: null, arg: null, checked: null },
        ],
      },
      { kind: "action", id: "not.registered", label: "C", hint: null, arg: null, checked: null },
    ]);
    expect([...ids].sort()).toEqual(["not.registered", "test.menu.always", "test.menu.whenEditor"]);
    // Unregistered ids stay enabled: the action may register later (lazy features).
    expect(disabledMenuActions(ids)).toEqual(["test.menu.whenEditor"]);
    // An auxiliary window (a diff window) greys them out: chosen there, they would do nothing.
    expect(disabledMenuActions(ids, true)).toEqual(["not.registered", "test.menu.whenEditor"]);
    setContext("testMenuEditor", true);
    expect(disabledMenuActions(ids)).toEqual([]);
    setContext("testMenuEditor", false);
    offs.forEach((d) => d());
  });

  it("re-pushes menu config when switching Java files, and skips non-Java switches", async () => {
    vi.useFakeTimers();
    vi.spyOn(ipc, "isTauri").mockReturnValue(true);
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    vi.spyOn(ipc.commands, "appBuildInfo").mockRejectedValue(new Error("No build info in tests"));
    const configure = vi.spyOn(ipc.commands, "menuConfigure").mockResolvedValue();
    vi.spyOn(ipc.commands, "menuModel").mockResolvedValue([]);
    vi.spyOn(ipc.commands, "menuSetDisabled").mockResolvedValue();
    const dispose = installMenuBridge();
    try {
      await vi.advanceTimersByTimeAsync(120);
      configure.mockClear();

      setContext("editorPath", "/p/src/A.java");
      await vi.advanceTimersByTimeAsync(60);
      expect(configure).toHaveBeenCalledTimes(1);
      expect(configure.mock.calls.at(-1)![0].labels["menu.build.compileFile"]).toBe("Recompile 'A.java'");
      configure.mockClear();

      setContext("editorPath", "/p/src/B.java");
      await vi.advanceTimersByTimeAsync(60);
      expect(configure).toHaveBeenCalledTimes(1);
      expect(configure.mock.calls.at(-1)![0].labels["menu.build.compileFile"]).toBe("Recompile 'B.java'");
      configure.mockClear();

      setContext("editorPath", "/p/pom.xml");
      await vi.advanceTimersByTimeAsync(60);
      expect(configure).toHaveBeenCalledTimes(1);
      expect(configure.mock.calls.at(-1)![0].labels["menu.build.compileFile"]).toBe("Recompile");
      configure.mockClear();

      setContext("editorPath", "/p/README.md");
      await vi.advanceTimersByTimeAsync(60);
      expect(configure).not.toHaveBeenCalled();
    } finally {
      dispose();
      clearContext("editorPath");
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });

  it("skips duplicate menuConfigure IPC when the config is unchanged, but still pushes on focus", async () => {
    vi.useFakeTimers();
    vi.spyOn(ipc, "isTauri").mockReturnValue(true);
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    vi.spyOn(ipc.commands, "appBuildInfo").mockRejectedValue(new Error("No build info in tests"));
    const configure = vi.spyOn(ipc.commands, "menuConfigure").mockResolvedValue();
    vi.spyOn(ipc.commands, "menuModel").mockResolvedValue([]);
    vi.spyOn(ipc.commands, "menuSetDisabled").mockResolvedValue();
    const dispose = installMenuBridge();
    try {
      await vi.advanceTimersByTimeAsync(120);
      expect(configure).toHaveBeenCalledTimes(1);
      configure.mockClear();

      // A store update that produces the exact same MenuConfig does not resend IPC.
      useKeymap.setState({ overrides: {} });
      await vi.advanceTimersByTimeAsync(60);
      expect(configure).not.toHaveBeenCalled();

      // Window focus still forces a push for the shared macOS menu bar.
      window.dispatchEvent(new Event("focus"));
      await vi.advanceTimersByTimeAsync(60);
      expect(configure).toHaveBeenCalledTimes(1);
    } finally {
      dispose();
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });
});

afterEach(() => {
  _resetI18nForTests();
  useKeymap.setState({ overrides: {} });
});

describe("menu event routing", () => {
  it("runs the action named by the event, passing the argument", async () => {
    const run = vi.fn();
    const off = registerAction({ id: "test.menuRoute", title: "Test", run });
    await expect(routeMenuEvent({ action: "test.menuRoute", arg: "/p/openidea" })).resolves.toBe(true);
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ arg: "/p/openidea" }));
    await routeMenuEvent({ action: "test.menuRoute", arg: null });
    expect(run).toHaveBeenLastCalledWith(expect.objectContaining({ arg: undefined }));
    off();
  });

  it("ignores malformed payloads and unknown actions", async () => {
    const run = vi.fn(async () => true);
    await expect(routeMenuEvent(null, run)).resolves.toBe(false);
    await expect(routeMenuEvent({ id: "x" }, run)).resolves.toBe(false);
    await expect(routeMenuEvent({ action: "" }, run)).resolves.toBe(false);
    expect(run).not.toHaveBeenCalled();
    await expect(routeMenuEvent({ action: "no.such.action" })).resolves.toBe(false);
  });

  it("does not run disabled actions", async () => {
    const run = vi.fn();
    const off = registerAction({ id: "test.gatedMenu", title: "T", when: "neverTrueKey", run });
    await expect(routeMenuEvent({ action: "test.gatedMenu" })).resolves.toBe(false);
    expect(run).not.toHaveBeenCalled();
    off();
  });
});

describe("menu config", () => {
  it("carries keymap shortcuts as native accelerators", () => {
    const mac = buildMenuConfig("macos");
    expect(mac.accelerators["file.save"]).toBe("Meta+S");
    expect(mac.accelerators["file.saveAs"]).toBe("Shift+Meta+S");
    expect(mac.accelerators["navigate.gotoFile"]).toBe("Shift+Meta+O");
    expect(mac.accelerators["build.compileFile"]).toBe("Shift+Meta+F9");
    expect(mac.accelerators["navigate.searchEverywhere"]).toBeUndefined();
  });

  it("follows user keymap overrides", () => {
    useKeymap.setState({ overrides: { "file.save": ["Ctrl+Alt+S"] } });
    expect(buildMenuConfig("macos").accelerators["file.save"]).toBe("Ctrl+Alt+S");
  });

  it("sends localised labels with platform-specific variants", async () => {
    expect(buildMenuConfig("macos").labels["menu.app.quit"]).toBe("Quit OpenIDEA");
    expect(buildMenuConfig("windows").labels["menu.app.quit"]).toBe("Exit");
    expect(buildMenuConfig("windows").labels["menu.help.showLog"]).toBe("Show Log in Explorer");
    await setLocale("zh");
    const zh = buildMenuConfig("macos");
    expect(zh.locale).toBe("zh");
    expect(zh.labels["menu.file"]).toBe("文件");
    expect(zh.labels["menu.file.save"]).toBe("全部保存");
  });

  it("gives keys a native menu can show as they are", () => {
    for (const binding of [
      "Meta+[",
      "Shift+Meta+Backspace",
      "Meta+Delete",
      "Meta+F12",
      "Alt+F1",
      "Ctrl+Shift+Down",
      "Alt+Enter",
      "Escape",
      "Meta+,",
      "Alt+Meta+PageDown",
      "Meta+NumpadAdd",
      "Meta+NumpadMultiply",
      "F13",
      "Shift+F24",
      "Meta+`",
      "Meta+\\",
      "Meta+'",
      "Meta+;",
    ])
      expect(menuAccelerator(binding)).toBe(binding);
    expect(menuAccelerator("shift+meta+o")).toBe("Shift+Meta+O");
  });

  it("leaves out bindings a native menu cannot show", () => {
    for (const binding of [
      "Shift Shift",
      "Ctrl Ctrl",
      "Alt Alt+Up",
      "Meta+Alt+N Meta+Alt+N",
      "Meta+NumpadMultiply 1",
      "Meta+Button1",
      "SwipeLeft",
    ])
      expect(menuAccelerator(binding)).toBeUndefined();
  });
});

describe("window-scoped menu labels", () => {
  // Issue #7433: a Subversion project's menu bar said Git. IDEA names the menu after the
  // project's one system, and VCS for several.
  it("names the version control menu after the project's systems", () => {
    const label = () => buildMenuConfig("macos").labels["menu.git"];
    expect(label()).toBe("Git");
    setOtherVcsRoots(true, "svn");
    expect(label()).toBe("SVN");
    setOtherVcsRoots(true, "vcs");
    expect(label()).toBe("VCS");
    setOtherVcsRoots(false);
    expect(label()).toBe("Git");
  });

  it("flips Enter / Exit Distraction Free Mode with the window's mode", () => {
    expect(buildMenuConfig("macos").labels["menu.editor.toggleZen"]).toBe("Enter Distraction Free Mode");
    expect(buildMenuConfig("macos").accelerators["editor.toggleZen"]).toBeUndefined();
    setDistractionFree(true);
    expect(buildMenuConfig("macos").labels["menu.editor.toggleZen"]).toBe("Exit Distraction Free Mode");
    resetDistractionFree();
  });

  it("flips Enter / Exit Presentation Mode with the window's mode", () => {
    const label = () => buildMenuConfig("macos").labels["menu.view.togglePresentationMode"];
    expect(label()).toBe("Enter Presentation Mode");
    usePresentationMode.setState({ active: true });
    expect(label()).toBe("Exit Presentation Mode");
    usePresentationMode.setState({ active: false });
  });

  it("flips Enter / Exit Zen Mode only while Distraction Free Mode and full screen are both on", () => {
    const label = () => buildMenuConfig("macos").labels["menu.view.toggleZenMode"];
    expect(label()).toBe("Enter Zen Mode");
    setDistractionFree(true);
    expect(label()).toBe("Enter Zen Mode");
    useFullscreen.setState({ on: true });
    expect(label()).toBe("Exit Zen Mode");
    setDistractionFree(false);
    expect(label()).toBe("Enter Zen Mode");
    useFullscreen.setState({ on: false });
    resetDistractionFree();
  });

  it("formats Recompile with the active local Java filename across locales", async () => {
    try {
      expect(buildMenuConfig("macos").labels["menu.build.compileFile"]).toBe("Recompile");
      setContext("editorPath", "/p/src/Main.java");
      expect(buildMenuConfig("macos").labels["menu.build.compileFile"]).toBe("Recompile 'Main.java'");
      setContext("editorPath", "/p/pom.xml");
      expect(buildMenuConfig("macos").labels["menu.build.compileFile"]).toBe("Recompile");
      setContext("editorPath", "jdt://contents/rt.jar/java/lang/String.java");
      expect(buildMenuConfig("macos").labels["menu.build.compileFile"]).toBe("Recompile");
      setContext("editorPath", "untitled:Untitled-1.java");
      expect(buildMenuConfig("macos").labels["menu.build.compileFile"]).toBe("Recompile");

      await setLocale("zh");
      setContext("editorPath", null);
      expect(buildMenuConfig("macos").labels["menu.build.compileFile"]).toBe("重新编译");
      setContext("editorPath", "/p/src/Main.java");
      expect(buildMenuConfig("macos").labels["menu.build.compileFile"]).toBe("重新编译 'Main.java'");
    } finally {
      clearContext("editorPath");
    }
  });
});

describe("View › Appearance check marks", () => {
  it("sends the toggle actions that are on", () => {
    let on = true;
    const offs = [
      registerAction({ id: "test.menu.toggleOn", title: "On", toggled: () => on, run: () => {} }),
      registerAction({ id: "test.menu.toggleOff", title: "Off", toggled: () => false, run: () => {} }),
    ];
    const checked = () => buildMenuConfig("macos").checked!.filter((id) => id.startsWith("test.menu."));
    expect(checked()).toEqual(["test.menu.toggleOn"]);
    on = false;
    expect(checked()).toEqual([]);
    offs.forEach((d) => d());
  });

  it("lists titled status bar widgets in bar order with their visibility", () => {
    const widget = (id: string, align: "left" | "right", priority: number, title?: string, defaultVisible?: boolean) =>
      registerStatusItem({ id, align, priority, title, defaultVisible, component: () => null });
    const offs = [
      widget("w.encoding", "right", 2, "File Encoding"),
      widget("w.caret", "right", 1, "Line:Column Number"),
      widget("w.tasks", "left", 0),
      widget("w.memory", "right", 3, "Memory Indicator", false),
      widget("plugin.demo.w", "left", 1, "Demo Widget"),
    ];
    useProject.setState({ settings: { appearance: { statusBarWidgets: { "w.caret": false } } } as never });
    expect(dynamicMenuItems().statusBarWidgets).toEqual([
      { action: "view.toggleStatusBarWidget", arg: "plugin.demo.w", label: "Demo Widget", checked: true },
      { action: "view.toggleStatusBarWidget", arg: "w.caret", label: "Line:Column Number", checked: false },
      { action: "view.toggleStatusBarWidget", arg: "w.encoding", label: "File Encoding", checked: true },
      { action: "view.toggleStatusBarWidget", arg: "w.memory", label: "Memory Indicator", checked: false },
    ]);
    useProject.setState({ settings: null });
    offs.forEach((d) => d());
  });

  it("pushes a new menu config when Power Save Mode changes", async () => {
    vi.useFakeTimers();
    vi.spyOn(ipc, "isTauri").mockReturnValue(true);
    vi.spyOn(ipc.commands, "appBuildInfo").mockRejectedValue(new Error("No build info in tests"));
    vi.spyOn(ipc.commands, "menuModel").mockResolvedValue([]);
    vi.spyOn(ipc.commands, "menuSetDisabled").mockResolvedValue();
    const configure = vi.spyOn(ipc.commands, "menuConfigure").mockResolvedValue();
    const offAction = registerAction({
      id: "file.togglePowerSave",
      title: "Power Save Mode",
      toggled: () => useProject.getState().settings?.general?.powerSaveMode === true,
      run: () => {},
    });
    const dispose = installMenuBridge();
    try {
      await vi.advanceTimersByTimeAsync(120);
      expect(configure).toHaveBeenCalledTimes(1);
      expect(configure.mock.lastCall?.[0].checked).not.toContain("file.togglePowerSave");
      configure.mockClear();

      useProject.setState({ settings: { general: { powerSaveMode: true } } as never });
      await vi.advanceTimersByTimeAsync(60);
      expect(configure).toHaveBeenCalledTimes(1);
      expect(configure.mock.lastCall?.[0].checked).toContain("file.togglePowerSave");
      configure.mockClear();

      useProject.setState({ settings: { general: { powerSaveMode: false } } as never });
      await vi.advanceTimersByTimeAsync(60);
      expect(configure).toHaveBeenCalledTimes(1);
      expect(configure.mock.lastCall?.[0].checked).not.toContain("file.togglePowerSave");
    } finally {
      dispose();
      offAction();
      useProject.setState({ settings: null });
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });

  it("lists only the widgets a LightEdit window's status bar has", () => {
    const offs = [
      registerStatusItem({
        id: "w.caret",
        align: "right",
        priority: 1,
        title: "Line:Column Number",
        lightEdit: true,
        component: () => null,
      }),
      registerStatusItem({ id: "w.branch", align: "right", priority: 2, title: "Git Branch", component: () => null }),
    ];
    useProject.setState({ project: null, lightEdit: true });
    expect(dynamicMenuItems().statusBarWidgets!.map((i) => i.arg)).toEqual(["w.caret"]);
    useProject.setState({ lightEdit: false });
    expect(dynamicMenuItems().statusBarWidgets!.map((i) => i.arg)).toEqual(["w.caret", "w.branch"]);
    offs.forEach((d) => d());
  });
});
