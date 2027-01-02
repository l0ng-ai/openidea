import { describe, expect, it, vi } from "vitest";
import { registerAction } from "@/platform/actions";
import { useProject } from "@/platform/project";
import { formatPattern, formatTimestamp } from "@/platform/dateFormat";
import { usePlatform } from "@/platform/platformInfo";
import { resolveThemeId } from "@/workbench/theme";
import { useCompactMode } from "@/ui/density";
import { useTreeStickyScroll } from "@/ui/treeStickyScroll";
import { applyAppearanceOptions, installIdleSave, nextZoom, SMALL_TREE_INDENT } from "../appearanceRuntime";
import { smoothScrollingHint } from "../pages/behavior";
import { validateSettings } from "../model/schema";
import { validateGeneralExtras, validateAppearanceExtras, validateNotifications } from "../model/behaviorSchema";

describe("appearance & behavior settings", () => {
  it("defaults automatic update checks to on and respects an explicit opt-out", () => {
    expect(validateSettings({}).general.autoCheckUpdates).toBe(true);
    expect(validateSettings({ general: { autoCheckUpdates: false } }).general.autoCheckUpdates).toBe(false);
    expect(validateSettings({ general: { autoCheckUpdates: "off" } }).general.autoCheckUpdates).toBe(true);
  });

  it("downloads updates of the IDE ahead only when switched on", () => {
    expect(validateSettings({ general: { autoCheckUpdates: true } }).general.autoDownloadUpdates).toBe(false);
    expect(validateSettings({ general: { autoDownloadUpdates: true } }).general.autoDownloadUpdates).toBe(true);
  });

  it("notes that Wayland with WebKitGTK 2.54 or newer ignores Smooth scrolling", () => {
    const base = smoothScrollingHint(false, "2.54.4");
    expect(base).toBe("Animates each mouse wheel step. Turn it off if scrolling stutters");
    expect(smoothScrollingHint(true, "2.54.4")).toContain("ignores this setting");
    expect(smoothScrollingHint(true, "2.54")).toContain("ignores this setting");
    expect(smoothScrollingHint(true, "2.60.0")).toContain("ignores this setting");
    expect(smoothScrollingHint(true, "2.50.4")).toBe(base);
    expect(smoothScrollingHint(true, null)).toBe(base);
    expect(smoothScrollingHint(false, "2.54.4")).toBe(base);
  });

  it("steps zoom within 50–300%", () => {
    expect(nextZoom(100, 1)).toBe(110);
    expect(nextZoom(100, -1)).toBe(90);
    expect(nextZoom(300, 1)).toBe(300);
    expect(nextZoom(50, -1)).toBe(50);
  });

  it("resolves Sync with OS to the preferred themes", () => {
    const a = {
      theme: "light",
      syncWithOs: true,
      preferredLightTheme: "light",
      preferredDarkTheme: "dark-hc",
    };
    expect(resolveThemeId(a, true)).toBe("light");
    expect(resolveThemeId(a, false)).toBe("dark-hc");
    expect(resolveThemeId({ theme: "system" }, false)).toBe("dark");
    expect(resolveThemeId({ theme: "dark" }, true)).toBe("dark");
    expect(validateAppearanceExtras({ theme: "system" }).syncWithOs).toBe(true);
  });

  it("keeps valid file icon theme options and drops or clamps the rest", () => {
    expect(validateAppearanceExtras({}).fileIconThemeOptions).toEqual({});
    const options = validateAppearanceExtras({
      fileIconThemeOptions: {
        "p/t": {
          groups: { tests: true, bad: "yes" },
          choices: { arrows: "plus", bad: 1 },
          hideFiles: true,
          hollowFolders: "x",
          hideUiIcons: true,
          hidePsiIcons: 1,
          fileIconsForCode: true,
          monochrome: "#546E7A",
          saturation: 50,
          opacity: 1,
          iconSize: 20.4,
          rowHeight: 100,
          accent: "red",
        },
        "not a key": { hideFiles: true },
        "p/u": 5,
      },
    }).fileIconThemeOptions;
    expect(options).toEqual({
      "p/t": {
        groups: { tests: true },
        choices: { arrows: "plus" },
        hideFiles: true,
        hideFolders: false,
        hollowFolders: false,
        hideUiIcons: true,
        hidePsiIcons: false,
        fileIconsForCode: true,
        monochrome: "#546E7A",
        saturation: 20,
        opacity: 10,
        iconSize: 20,
        rowHeight: 48,
        accent: null,
      },
    });
  });

  it("keeps Welcome and saved tabs unless the user turns the new close behaviour on", () => {
    const fresh = validateSettings({});
    expect(fresh.general.closeWithoutWelcome).toBe(false);
    expect(fresh.general.closeTabsWithWindow).toBe(false);
    const on = validateSettings({
      general: { closeWithoutWelcome: true, closeTabsWithWindow: true },
    });
    expect(on.general.closeWithoutWelcome).toBe(true);
    expect(on.general.closeTabsWithWindow).toBe(true);
    expect(
      validateSettings({
        general: { closeWithoutWelcome: "yes", closeTabsWithWindow: 1 },
      } as never).general,
    ).toMatchObject({
      closeWithoutWelcome: false,
      closeTabsWithWindow: false,
    });
  });

  it("defaults Show tool window badges to on and honours the stored value", () => {
    expect(validateAppearanceExtras({}).showToolWindowBadges).toBe(true);
    expect(validateAppearanceExtras({ showToolWindowBadges: false }).showToolWindowBadges).toBe(false);
    expect(validateAppearanceExtras({ showToolWindowBadges: 1 }).showToolWindowBadges).toBe(true);
  });

  it("defaults Show project window tabs to on and honours the stored value", () => {
    expect(validateAppearanceExtras({}).showProjectTabs).toBe(true);
    expect(validateAppearanceExtras({ showProjectTabs: false }).showProjectTabs).toBe(false);
    expect(validateAppearanceExtras({ showProjectTabs: "no" }).showProjectTabs).toBe(true);
  });

  it("defaults the sidebar project window switcher to off and honours the stored value", () => {
    expect(validateAppearanceExtras({}).showProjectWindowRail).toBe(false);
    expect(validateAppearanceExtras({ showProjectWindowRail: true }).showProjectWindowRail).toBe(true);
    expect(validateAppearanceExtras({ showProjectWindowRail: "no" }).showProjectWindowRail).toBe(false);
  });

  it("defaults Hide open tool windows on shortcut to off and honours the stored value", () => {
    expect(validateAppearanceExtras({}).toggleToolWindowsOnShortcut).toBe(false);
    expect(validateAppearanceExtras({ toggleToolWindowsOnShortcut: true }).toggleToolWindowsOnShortcut).toBe(true);
    expect(validateAppearanceExtras({ toggleToolWindowsOnShortcut: "yes" }).toggleToolWindowsOnShortcut).toBe(false);
  });

  it("defaults Choose where tool windows open to off and honours the stored value", () => {
    expect(validateAppearanceExtras({}).toolWindowOpenIn).toBe(false);
    expect(validateAppearanceExtras({ toolWindowOpenIn: true }).toolWindowOpenIn).toBe(true);
    expect(validateAppearanceExtras({ toolWindowOpenIn: "yes" }).toolWindowOpenIn).toBe(false);
  });

  it("defaults the Navigation Bar to the status bar and migrates the legacy boolean", () => {
    expect(validateAppearanceExtras({}).navigationBar).toBe("statusBar");
    expect(validateAppearanceExtras({ navigationBar: "top" }).navigationBar).toBe("top");
    expect(validateAppearanceExtras({ navigationBar: "hidden" }).navigationBar).toBe("hidden");
    // Older settings stored the choice as `showNavigationBar: bool`
    // (`true` meant shown, which was the status bar).
    expect(validateAppearanceExtras({ showNavigationBar: true }).navigationBar).toBe("statusBar");
    expect(validateAppearanceExtras({ showNavigationBar: false }).navigationBar).toBe("hidden");
    expect(
      validateAppearanceExtras({
        showNavigationBar: true,
        navigationBar: "top",
      }).navigationBar,
    ).toBe("top");
    expect(
      validateAppearanceExtras({
        showNavigationBar: false,
        navigationBar: "statusBar",
      }).navigationBar,
    ).toBe("statusBar");
    // Anything that is neither a position nor a boolean falls back to the default.
    expect(validateAppearanceExtras({ navigationBar: "everywhere" }).navigationBar).toBe("statusBar");
  });

  it("applies Compact mode to the root attribute and the JS density store", () => {
    const root = document.createElement("div");
    applyAppearanceOptions(validateSettings({ appearance: { compactMode: true } }), root);
    expect(root.dataset.compact).toBe("");
    expect(useCompactMode.getState()).toBe(true);
    applyAppearanceOptions(validateSettings({}), root);
    expect(root.dataset.compact).toBeUndefined();
    expect(useCompactMode.getState()).toBe(false);
  });

  it("sizes project tabs to their names only when asked", () => {
    const root = document.createElement("div");
    applyAppearanceOptions(validateSettings({}), root);
    expect(root.dataset.projectTabs).toBeUndefined();
    applyAppearanceOptions(validateSettings({ appearance: { projectTabsFitNames: true } }), root);
    expect(root.dataset.projectTabs).toBe("fit");
  });

  it("defaults Use smaller indents in trees to off and applies the indent variable", () => {
    expect(validateAppearanceExtras({}).smallTreeIndents).toBe(false);
    expect(validateAppearanceExtras({ smallTreeIndents: true }).smallTreeIndents).toBe(true);
    expect(validateAppearanceExtras({ smallTreeIndents: "on" }).smallTreeIndents).toBe(false);
    const root = document.createElement("div");
    applyAppearanceOptions(validateSettings({ appearance: { smallTreeIndents: true } }), root);
    expect(root.style.getPropertyValue("--tree-indent")).toBe(SMALL_TREE_INDENT);
    // Off (or a stored non-boolean) restores the default indents.
    applyAppearanceOptions(validateSettings({}), root);
    expect(root.style.getPropertyValue("--tree-indent")).toBe("");
    applyAppearanceOptions(validateSettings({ appearance: { smallTreeIndents: false } }), root);
    expect(root.style.getPropertyValue("--tree-indent")).toBe("");
  });

  it("defaults sticky folders to off with 5 rows, clamps the row count and pushes both to the tree store", () => {
    const rows = (value: unknown) =>
      validateAppearanceExtras({ treeStickyScrollMaxRows: value }).treeStickyScrollMaxRows;
    expect(validateAppearanceExtras({}).treeStickyScroll).toBe(false);
    expect(validateAppearanceExtras({}).treeStickyScrollMaxRows).toBe(5);
    expect(validateAppearanceExtras({ treeStickyScroll: true }).treeStickyScroll).toBe(true);
    expect(validateAppearanceExtras({ treeStickyScroll: "on" }).treeStickyScroll).toBe(false);
    expect(rows(0)).toBe(1);
    expect(rows(99)).toBe(20);
    expect(rows(3.6)).toBe(4);
    expect(rows("7")).toBe(5);
    const root = document.createElement("div");
    applyAppearanceOptions(
      validateSettings({ appearance: { treeStickyScroll: true, treeStickyScrollMaxRows: 8 } }),
      root,
    );
    expect(useTreeStickyScroll.getState()).toEqual({ enabled: true, maxRows: 8 });
    applyAppearanceOptions(validateSettings({}), root);
    expect(useTreeStickyScroll.getState()).toEqual({ enabled: false, maxRows: 5 });
  });

  it("defaults Smooth scrolling to on", () => {
    expect(validateAppearanceExtras({}).smoothScrolling).toBe(true);
    expect(validateAppearanceExtras({ smoothScrolling: false }).smoothScrolling).toBe(false);
    expect(validateAppearanceExtras({ smoothScrolling: "off" }).smoothScrolling).toBe(true);
  });

  it("keeps the mouse wheel speed at 100% by default and within 10–400%", () => {
    expect(validateAppearanceExtras({}).mouseWheelSpeed).toBe(100);
    expect(validateAppearanceExtras({ mouseWheelSpeed: 50 }).mouseWheelSpeed).toBe(50);
    expect(validateAppearanceExtras({ mouseWheelSpeed: 0 }).mouseWheelSpeed).toBe(10);
    expect(validateAppearanceExtras({ mouseWheelSpeed: 900 }).mouseWheelSpeed).toBe(400);
    expect(validateAppearanceExtras({ mouseWheelSpeed: "fast" }).mouseWheelSpeed).toBe(100);
  });

  it("opens Settings in a separate window unless turned off", () => {
    expect(validateAppearanceExtras({}).settingsInSeparateWindow).toBe(true);
    expect(validateAppearanceExtras({ settingsInSeparateWindow: false }).settingsInSeparateWindow).toBe(false);
    expect(validateAppearanceExtras({ settingsInSeparateWindow: "off" }).settingsInSeparateWindow).toBe(true);
  });

  it("keeps the UI fallback font empty by default and trims a stored one", () => {
    expect(validateAppearanceExtras({}).uiFontFallback).toBe("");
    expect(validateAppearanceExtras({ uiFontFallback: " 思源黑体 " }).uiFontFallback).toBe("思源黑体");
    expect(validateAppearanceExtras({ uiFontFallback: 5 }).uiFontFallback).toBe("");
  });

  it("applies and clears the UI fallback, and removes custom fonts when disabled", () => {
    const root = document.createElement("div");
    const settings = validateSettings({
      appearance: {
        useCustomFont: true,
        uiFontFamily: "Menlo",
        uiFontFallback: "Songti SC",
      },
    });
    applyAppearanceOptions(settings, root);
    expect(root.style.getPropertyValue("--font-message-dialog")).toBe(root.style.getPropertyValue("--font-ui"));
    expect(root.style.getPropertyValue("--font-ui")).toBe(
      '"Menlo", "Songti SC", var(--ui-platform-fonts, var(--ui-system-fonts)), var(--font-icons)',
    );
    settings.appearance.uiFontFallback = "";
    applyAppearanceOptions(settings, root);
    expect(root.style.getPropertyValue("--font-ui")).toBe(
      '"Menlo", var(--ui-platform-fonts, var(--ui-system-fonts)), var(--font-icons)',
    );
    settings.appearance.useCustomFont = false;
    applyAppearanceOptions(settings, root);
    expect(root.style.getPropertyValue("--font-ui")).toBe("");
    expect(root.style.getPropertyValue("--font-message-dialog")).toBe("");
  });

  it("formats dates with an override pattern and pretty dates", () => {
    const d = new Date(2026, 0, 5, 14, 7);
    expect(formatPattern(d, "dd.MM.yyyy")).toBe("05.01.2026");
    expect(formatPattern(d, "d MMM yy")).toBe("5 Jan 26");
    const o = {
      overrideSystem: true,
      pattern: "yyyy-MM-dd",
      use24Hour: false,
      pretty: false,
    };
    expect(formatTimestamp(d.getTime(), d.getTime() + 1000, o)).toBe("2026-01-05 2:07 PM");
    expect(
      formatTimestamp(d.getTime(), d.getTime() + 5 * 60_000, {
        ...o,
        pretty: true,
      }),
    ).toBe("5 min ago");
  });

  it("normalises notification groups", () => {
    expect(
      validateNotifications({
        groups: { vcs: { display: "weird", log: false } },
        sound: 1,
        agentSounds: { finished: "rising", input: "siren" },
      }),
    ).toEqual({
      balloons: true,
      sound: false,
      volume: 50,
      agentSounds: { finished: "rising", input: "none", failed: "none" },
      systemNotifications: true,
      flashTaskbarOnAgentRequest: true,
      showAgentTasksOnAppIcon: true,
      terminalCompletion: "longRunning",
      terminalThresholdSeconds: 10,
      groups: { vcs: { display: "balloon", log: false } },
      muted: [],
    });
    expect(
      validateNotifications({
        muted: [{ id: "k1", title: "Shown" }, { id: "" }, { id: "  " }, 42, "k2", { id: "k3", verbatim: true }],
      }).muted,
    ).toEqual([
      { id: "k1", title: "Shown", verbatim: false },
      { id: "k3", title: "k3", verbatim: true },
    ]);
    expect(validateNotifications({ systemNotifications: false }).systemNotifications).toBe(false);
    expect(
      validateNotifications({
        terminalCompletion: "sometimes",
        terminalThresholdSeconds: "10",
      }),
    ).toMatchObject({
      terminalCompletion: "longRunning",
      terminalThresholdSeconds: 10,
    });
    // Out-of-range numbers clamp, as every numeric setting does.
    expect(validateNotifications({ terminalThresholdSeconds: 0 }).terminalThresholdSeconds).toBe(1);
    expect(validateNotifications({ volume: -5 }).volume).toBe(0);
    expect(validateNotifications({ volume: 101 }).volume).toBe(100);
    expect(validateNotifications({ volume: 33.4 }).volume).toBe(33);
    expect(
      validateNotifications({
        terminalCompletion: "all",
        terminalThresholdSeconds: 5,
      }),
    ).toMatchObject({
      terminalCompletion: "all",
      terminalThresholdSeconds: 5,
    });
  });
});

it("loads an old attach setting as ask", () => {
  expect(validateGeneralExtras({ openProjectIn: "attach" }).openProjectIn).toBe("ask");
  expect(validateGeneralExtras({ openProjectIn: "tab" }).openProjectIn).toBe("tab");
});

it("keeps idle tab hibernation off by default and clamps its idle time to 1–1440 minutes", () => {
  expect(validateSettings({}).general.hibernateInactiveTabs).toBe(false);
  expect(validateSettings({ general: { hibernateInactiveTabs: true } }).general.hibernateInactiveTabs).toBe(true);
  expect(validateSettings({ general: { hibernateInactiveTabs: "on" } }).general.hibernateInactiveTabs).toBe(false);

  expect(validateSettings({}).general).toMatchObject({
    stopIdleLanguageServers: true,
    stopIdleLanguageServersMinutes: 30,
  });

  const minutes = (hibernateInactiveTabsMinutes: unknown) =>
    validateGeneralExtras({ hibernateInactiveTabsMinutes }).hibernateInactiveTabsMinutes;
  expect(minutes(undefined)).toBe(30);
  expect(minutes(0)).toBe(1);
  expect(minutes(9999)).toBe(1440);
  expect(minutes(45)).toBe(45);
  expect(minutes("soon")).toBe(30);
});

it("clamps projectColorStrength to 10–70% and scales the header wash only when it leaves the 22% default", () => {
  expect(validateAppearanceExtras({}).projectColorStrength).toBe(22);
  expect(validateAppearanceExtras({ projectColorStrength: 2 }).projectColorStrength).toBe(10);
  expect(validateAppearanceExtras({ projectColorStrength: 95 }).projectColorStrength).toBe(70);
  expect(validateAppearanceExtras({ projectColorStrength: "loud" }).projectColorStrength).toBe(22);

  const root = document.createElement("div");
  applyAppearanceOptions(validateSettings({}), root);
  expect(root.style.getPropertyValue("--project-gradient-strength")).toBe("");

  applyAppearanceOptions(validateSettings({ appearance: { projectColorStrength: 15 } }), root);
  expect(root.style.getPropertyValue("--project-gradient-strength")).toBe("15%");

  applyAppearanceOptions(validateSettings({ appearance: { projectColorStrength: 36 } }), root);
  expect(root.style.getPropertyValue("--project-gradient-strength")).toBe("36%");

  applyAppearanceOptions(validateSettings({}), root);
  expect(root.style.getPropertyValue("--project-gradient-strength")).toBe("");
});

it("defaults antialiasing to subpixel on Windows and greyscale elsewhere while honouring explicit overrides", () => {
  const prevOs = usePlatform.getState().os;
  try {
    usePlatform.setState({ os: "windows" });
    expect(validateAppearanceExtras({})).toMatchObject({
      ideAntialiasing: "subpixel",
      editorAntialiasing: "subpixel",
    });
    expect(validateAppearanceExtras({ ideAntialiasing: "greyscale", editorAntialiasing: "none" })).toMatchObject({
      ideAntialiasing: "greyscale",
      editorAntialiasing: "none",
    });
    const root = document.createElement("div");
    applyAppearanceOptions(validateSettings({}), root);
    expect(root.dataset.aaIde).toBe("subpixel");
    expect(root.dataset.aaEditor).toBe("subpixel");

    usePlatform.setState({ os: "macos" });
    expect(validateAppearanceExtras({})).toMatchObject({
      ideAntialiasing: "greyscale",
      editorAntialiasing: "greyscale",
    });
    applyAppearanceOptions(validateSettings({}), root);
    expect(root.dataset.aaIde).toBe("greyscale");
    expect(root.dataset.aaEditor).toBe("greyscale");
  } finally {
    usePlatform.setState({ os: prevOs });
  }
});

describe("update channel", () => {
  const channelOption = async () => {
    const { UPDATES_PAGE } = await import("../pages/updates");
    const options = (UPDATES_PAGE.sections ?? []).flatMap((s) => s.options);
    return { options, channel: options.find((o) => "key" in o && o.key === "general.updateChannel") };
  };

  it("keeps stable and nightly and falls back to the build's channel", async () => {
    const { BUILD_UPDATE_CHANNEL } = await import("../model/behaviorSchema");
    const { version } = await import("../../../../package.json");
    expect(BUILD_UPDATE_CHANNEL).toBe(version.includes("-nightly.") ? "nightly" : "stable");
    expect(validateGeneralExtras({ updateChannel: "stable" }).updateChannel).toBe("stable");
    expect(validateGeneralExtras({ updateChannel: "nightly" }).updateChannel).toBe("nightly");
    for (const raw of [undefined, "", "eap", "Nightly", 1]) {
      expect(validateGeneralExtras({ updateChannel: raw }).updateChannel).toBe(BUILD_UPDATE_CHANNEL);
    }
  });

  it("sits before the update source and says what switching does", async () => {
    const { CLIENT_SETTINGS_KEYS } = await import("@/platform/clientSettings");
    const { options, channel } = await channelOption();
    const keys = options.map((o) => ("key" in o ? o.key : o.label));
    expect(keys.indexOf("general.updateChannel")).toBe(keys.indexOf("general.updateSource") - 1);
    expect(channel).toMatchObject({
      kind: "select",
      label: "Update channel",
      options: [
        { value: "stable", label: "Stable" },
        { value: "nightly", label: "Nightly" },
      ],
    });
    const hint = (channel as { hint: string }).hint;
    // No downgrade when switching back, GitHub only, shared settings.
    expect(hint).toContain("keeps the nightly until the next stable release");
    expect(hint).toContain("from GitHub only");
    expect(hint).toContain("Settings are shared");
    expect(CLIENT_SETTINGS_KEYS).toContain("general.updateChannel");
  });

  it("is translated wherever the update source is", async () => {
    const { hint } = (await channelOption()).channel as { hint: string };
    const langs = ["zh", "zh-TW", "ru", "tr"];
    const texts = await Promise.all(langs.map((lang) => import(`@/platform/locales/text/${lang}.json`)));
    texts.forEach(({ default: text }: { default: Record<string, string> }, i) => {
      for (const key of ["Update channel", "Stable", "Nightly", hint])
        expect(text[key], `${langs[i]}: ${key}`).toBeTruthy();
    });
  });
});

describe("save files if the IDE is idle", () => {
  it("saves all but untitled buffers once input stops (#11305)", async () => {
    vi.useFakeTimers();
    const runs: unknown[] = [];
    const unregister = registerAction({ id: "file.save", title: "Save All", run: ({ arg }) => void runs.push(arg) });
    useProject.setState({ project: { root: "/p" } as never });
    const stop = installIdleSave(() => ({ enabled: true, seconds: 15 }));
    try {
      window.dispatchEvent(new KeyboardEvent("keydown"));
      await vi.advanceTimersByTimeAsync(15_000);
      expect(runs).toEqual([{ skipUntitled: true }]);
    } finally {
      stop();
      unregister();
      useProject.setState({ project: null } as never);
      vi.useRealTimers();
    }
  });
});
