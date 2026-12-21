import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NotificationService } from "@/workbench/contributions";

const ok = (data: string[]) => ({ status: "ok", data }) as const;
const systemProbeHotkeys = vi.fn(async (_combos: string[]) => ok([]));
const executeAction = vi.fn(async (_id: string, _arg?: unknown) => true);
const windowLabel = vi.fn(() => "main");

vi.mock("@/platform/ipc", async (orig) => {
  const actual = await orig<typeof import("@/platform/ipc")>();
  return { ...actual, isTauri: () => true, commands: { ...actual.commands, systemProbeHotkeys } };
});

vi.mock("@/platform/actions", async (orig) => {
  const actual = await orig<typeof import("@/platform/actions")>();
  return { ...actual, executeAction };
});

vi.mock("@/platform/auxWindow", async (orig) => {
  const actual = await orig<typeof import("@/platform/auxWindow")>();
  return { ...actual, windowLabel };
});

vi.mock("@/workbench/contributions", async (orig) => {
  const actual = await orig<typeof import("@/workbench/contributions")>();
  return {
    ...actual,
    notifications: (): Pick<NotificationService, "notify"> => ({ notify: (n) => void notes.push(n) }),
  };
});

type Note = Parameters<NotificationService["notify"]>[0];
let notes: Note[];

const {
  SYSTEM_HOTKEY_GROUP,
  SYSTEM_HOTKEY_KEY,
  _resetSystemHotkeyProbeForTests,
  maybeWarnSystemHotkeys,
  systemHotkeyCandidates,
} = await import("../keymap/systemHotkeys");
const { applyRuntimeSettings } = await import("../runtime");
const { effectiveBindings, useKeymap } = await import("@/platform/keymap");
const { useProject } = await import("@/platform/project");
const { usePlatform } = await import("@/platform/platformInfo");

beforeEach(() => {
  notes = [];
  localStorage.clear();
  systemProbeHotkeys.mockReset().mockResolvedValue(ok([]));
  executeAction.mockClear();
  windowLabel.mockReset().mockReturnValue("main");
  _resetSystemHotkeyProbeForTests();
  usePlatform.setState({ os: "windows" });
  useKeymap.setState({ preset: "intellij-windows", overrides: {}, extensions: {} });
});

describe("systemHotkeyCandidates", () => {
  it("keeps single-stroke Alt bindings and drops non-probed and Windows-reserved combos", () => {
    expect(
      systemHotkeyCandidates([
        ["Alt+Shift+R", "rename"],
        ["Shift+Alt+R", "other"],
        ["Alt+R Alt+S", "chord"],
        ["Shift Shift", "double"],
        ["Alt+Button4", "mouse"],
        ["Meta+R", "win"],
        ["Ctrl+S", "save"],
        ["Alt+F7", "find"],
        ["Alt+Tab", "nextSplitter"],
        ["Alt+Shift+Tab", "prevSplitter"],
        ["Shift+Alt+Tab", "prevSplitterAlias"],
        ["Ctrl+Alt+Tab", "ctrlAltTab"],
        ["Ctrl+Alt+Shift+Tab", "ctrlAltShiftTab"],
        ["Alt+F4", "close"],
        ["Ctrl+Alt+Delete", "cad"],
        ["Ctrl+Alt+Del", "cadShort"],
        ["Alt+PrintScreen", "prtSc"],
        ["Alt+Delete", "safeDelete"],
        ["Ctrl+Alt+M", "extractMethod"],
      ]),
    ).toEqual(["Alt+Shift+R", "Alt+F7", "Alt+Delete", "Ctrl+Alt+M"]);
  });

  it("does not include Windows-reserved Alt+Tab bindings from the default intellij-windows keymap", () => {
    const candidates = systemHotkeyCandidates(effectiveBindings());
    expect(candidates).not.toContain("Alt+Tab");
    expect(candidates).not.toContain("Alt+Shift+Tab");
  });
});

describe("maybeWarnSystemHotkeys", () => {
  it("warns once per session in its own group, with Open Keymap routing through file.settings", async () => {
    useKeymap.setState({ overrides: { "t.probe": ["Alt+Shift+R"] } });
    systemProbeHotkeys.mockResolvedValue(ok(["Alt+Shift+R"]));
    await maybeWarnSystemHotkeys();
    expect(systemProbeHotkeys).toHaveBeenCalledTimes(1);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({
      level: "warning",
      key: SYSTEM_HOTKEY_KEY,
      group: SYSTEM_HOTKEY_GROUP,
      title: "Some shortcuts are already used by another app",
    });
    expect(notes[0]).not.toHaveProperty("suppressGroupAction");
    expect(String(notes[0]!.body)).toContain("Alt+Shift+R");
    expect(notes[0]!.actions?.map((a) => a.label)).toEqual(["Open Keymap"]);

    notes[0]!.actions![0]!.run();
    expect(executeAction).toHaveBeenCalledWith("file.settings", "keymap");

    await maybeWarnSystemHotkeys();
    expect(systemProbeHotkeys).toHaveBeenCalledTimes(1);
  });

  it("doesn't probe once Don't Show Again turned its group off", async () => {
    useKeymap.setState({ overrides: { "t.probe": ["Alt+Shift+R"] } });
    systemProbeHotkeys.mockResolvedValue(ok(["Alt+Shift+R"]));
    const settings = useProject.getState().settings;
    useProject.setState({
      settings: { ...settings, notifications: { groups: { [SYSTEM_HOTKEY_GROUP]: { display: "none" } } } },
    } as never);
    try {
      await maybeWarnSystemHotkeys();
      expect(systemProbeHotkeys).not.toHaveBeenCalled();
      expect(notes).toEqual([]);
    } finally {
      useProject.setState({ settings } as never);
    }
  });

  it("doesn't probe once Don't Show Again muted its notification", async () => {
    useKeymap.setState({ overrides: { "t.probe": ["Alt+Shift+R"] } });
    systemProbeHotkeys.mockResolvedValue(ok(["Alt+Shift+R"]));
    const settings = useProject.getState().settings;
    useProject.setState({
      settings: {
        ...settings,
        notifications: { muted: [{ id: SYSTEM_HOTKEY_KEY, title: "Some shortcuts are already used by another app" }] },
      },
    } as never);
    try {
      await maybeWarnSystemHotkeys();
      expect(systemProbeHotkeys).not.toHaveBeenCalled();
      expect(notes).toEqual([]);
    } finally {
      useProject.setState({ settings } as never);
    }
  });

  it("skips probing in secondary project windows and auxiliary windows", async () => {
    useKeymap.setState({ overrides: { "t.probe": ["Alt+Shift+R"] } });
    systemProbeHotkeys.mockResolvedValue(ok(["Alt+Shift+R"]));

    windowLabel.mockReturnValue("project-1");
    await maybeWarnSystemHotkeys();
    expect(systemProbeHotkeys).not.toHaveBeenCalled();
    expect(notes).toEqual([]);

    windowLabel.mockReturnValue("settings-main");
    await maybeWarnSystemHotkeys();
    expect(systemProbeHotkeys).not.toHaveBeenCalled();
    expect(notes).toEqual([]);

    windowLabel.mockReturnValue("main");
    await maybeWarnSystemHotkeys();
    expect(systemProbeHotkeys).toHaveBeenCalledTimes(1);
    expect(notes).toHaveLength(1);
  });

  it("stays quiet when nothing is grabbed or not on Windows", async () => {
    useKeymap.setState({ overrides: { "t.probe": ["Alt+Shift+R"] } });
    await maybeWarnSystemHotkeys();
    expect(notes).toEqual([]);
    _resetSystemHotkeyProbeForTests();
    systemProbeHotkeys.mockClear();
    usePlatform.setState({ os: "linux" });
    systemProbeHotkeys.mockResolvedValue(ok(["Alt+Shift+R"]));
    await maybeWarnSystemHotkeys();
    expect(systemProbeHotkeys).not.toHaveBeenCalled();
    expect(notes).toEqual([]);
  });

  it("only probes from applyRuntimeSettings when probeSystemHotkeys is enabled", async () => {
    systemProbeHotkeys.mockResolvedValue(ok(["Alt+Shift+R"]));
    applyRuntimeSettings({ keymap: "intellij-windows", keymapOverrides: { "t.probe": ["Alt+Shift+R"] } });
    await Promise.resolve();
    expect(systemProbeHotkeys).not.toHaveBeenCalled();

    applyRuntimeSettings(
      { keymap: "intellij-windows", keymapOverrides: { "t.probe": ["Alt+Shift+R"] } },
      document.documentElement,
      { probeSystemHotkeys: true },
    );
    await vi.waitFor(() => expect(systemProbeHotkeys).toHaveBeenCalledTimes(1));
  });
});
