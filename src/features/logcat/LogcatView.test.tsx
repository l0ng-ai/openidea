import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { Channel } from "@tauri-apps/api/core";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AndroidDevice, IdeError, BootedSimulator, LogcatLine, RequestId } from "@/platform/ipc";
import { ContextMenuHost } from "@/ui";
import { provideToolWindowService } from "@/workbench/contributions";
import { showAppLog } from "./index";
import { LogcatView } from "./LogcatView";
import { resetLogcat, useLogcat } from "./store";
import { initAndroidModules, useAndroidModules } from "@/platform/android";
import { usePlatform } from "@/platform/platformInfo";
import { useProject } from "@/platform/project";
import styles from "./Logcat.module.css";

const android = vi.hoisted(() => ({ users: 0 }));
vi.mock("@/platform/android", async (original) => ({
  ...(await original<typeof import("@/platform/android")>()),
  // The real one listens for IDE events, which the IPC mock has no window for.
  initAndroidModules: vi.fn(() => {
    android.users++;
    return () => void android.users--;
  }),
}));
import type { AndroidModule } from "@/platform/ipc";

const devices: AndroidDevice[] = ["A", "B"].map((serial) => ({
  serial,
  state: "device",
  model: null,
  product: null,
  device: null,
  transportId: null,
}));

interface Stream {
  serial: string;
  request: RequestId;
  onLines: Channel<LogcatLine[]>;
  finish: () => void;
  fail: (error: IdeError) => void;
}

function append(stream: Stream, message: string) {
  stream.onLines.onmessage([
    { time: "11-04 12:52:39.123", pid: 1, tid: 1, level: "info", tag: "test", message, processName: null },
  ]);
}

const messages = () => useLogcat.getState().lines.map((line) => line.message);

describe("Logcat streams", () => {
  let streams: Stream[];
  let cancelled: RequestId[];
  let simulators: BootedSimulator[];

  beforeEach(() => {
    resetLogcat();
    streams = [];
    cancelled = [];
    simulators = [];
    mockIPC((cmd, args) => {
      if (cmd === "android_devices") return devices;
      if (cmd === "ios_booted_simulators") return simulators;
      if (cmd === "ios_simulator_log") {
        const { udid, ...rest } = args as { udid: string; request: RequestId; onLines: Channel<LogcatLine[]> };
        return new Promise<null>((resolve, reject) => {
          streams.push({ ...rest, serial: `ios:${udid}`, finish: () => resolve(null), fail: reject });
        });
      }
      if (cmd === "android_logcat") {
        return new Promise<null>((resolve, reject) => {
          streams.push({ ...(args as Omit<Stream, "finish" | "fail">), finish: () => resolve(null), fail: reject });
        });
      }
      if (cmd === "cancel_request") cancelled.push((args as { id: RequestId }).id);
    });
  });

  afterEach(async () => {
    cleanup();
    await act(async () => streams.forEach((stream) => stream.finish()));
    clearMocks();
    resetLogcat();
  });

  it("ignores the previous device's batches and cancellation, including while paused", async () => {
    await act(async () => void render(<LogcatView />));
    const first = streams[0]!;
    act(() => append(first, "Device A before switch"));
    expect(messages()).toEqual(["Device A before switch"]);

    fireEvent.click(screen.getByRole("button", { name: "Device" }));
    fireEvent.click(screen.getByRole("option", { name: "B" }));
    const second = streams[1]!;
    expect(second.serial).toBe("B");
    expect(cancelled).toEqual([first.request]);
    expect(messages()).toEqual([]);

    fireEvent.click(screen.getByRole("button", { name: "Pause" }));
    act(() => {
      append(second, "Current device B");
      append(first, "Late device A");
    });
    await act(async () => first.fail({ kind: "cancelled", message: "Cancelled", data: null }));
    expect(screen.getByText("Streaming")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Resume" }));
    expect(messages()).toEqual(["Current device B"]);
  });

  it.each(["completion", "error"])("ignores a closed stream's %s after reopening the same device", async (terminal) => {
    await act(async () => void render(<LogcatView />));
    const first = streams[0]!;
    act(() => append(first, "Existing buffer"));
    cleanup();
    await act(async () => void render(<LogcatView />));
    const second = streams[1]!;
    expect(second.serial).toBe(first.serial);
    expect(cancelled).toEqual([first.request]);

    await act(async () => {
      append(first, "Late from closed stream");
      if (terminal === "completion") first.finish();
      else first.fail({ kind: "internal", message: "Old connection failed", data: null });
      append(second, "Reopened stream");
    });
    expect(messages()).toEqual(["Existing buffer", "Reopened stream"]);
    expect(screen.getByText("Streaming")).toBeVisible();
    await act(async () => second.finish());
    expect(screen.getByText("Idle")).toBeVisible();
  });

  it("streams a booted simulator from the same picker and drops it once it shuts down", async () => {
    simulators = [{ udid: "SIM-1", name: "iPhone Air", runtime: "iOS 27.0" }];
    await act(async () => void render(<LogcatView />));
    const android = streams[0]!;
    fireEvent.click(screen.getByRole("button", { name: "Device" }));
    fireEvent.click(screen.getByRole("option", { name: /iPhone Air \(iOS 27.0 Simulator\)/ }));
    const sim = streams[1]!;
    expect(sim.serial).toBe("ios:SIM-1");
    expect(cancelled).toEqual([android.request]);
    act(() => append(sim, "from the simulator"));
    expect(messages()).toEqual(["from the simulator"]);

    simulators = [];
    await act(async () => sim.finish());
    expect(useLogcat.getState().serial).toBe("A");
  });
});

describe("age:", () => {
  const start = new Date(2026, 10, 4, 12, 0, 0).getTime();
  let stream: Channel<LogcatLine[]>;
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"], now: start });
    resetLogcat();
    useLogcat.setState({ query: "", history: [] });
    mockIPC((cmd, args) => {
      if (cmd === "android_devices") return devices;
      if (cmd === "ios_booted_simulators") return [];
      if (cmd !== "android_logcat") return;
      stream = (args as Pick<Stream, "onLines">).onLines;
      return new Promise(() => {});
    });
  });
  afterEach(() => {
    cleanup();
    clearMocks();
    resetLogcat();
    useLogcat.setState({ query: "", history: [], level: "verbose" });
    useAndroidModules.setState({ modules: [] });
    vi.useRealTimers();
  });
  const log = (time: string, processName: string | null = null) =>
    act(() => stream.onmessage([{ time, pid: 1, tid: 1, level: "info", tag: "test", message: time, processName }]));
  const input = () => screen.getByRole("textbox", { name: "Filter log lines" });

  it("counts from when the filter is applied, and again on Enter, from the history or on another device", async () => {
    await act(
      async () =>
        void render(
          <>
            <LogcatView />
            <ContextMenuHost />
          </>,
        ),
    );
    log("11-04 11:50:00.000");
    log("11-04 11:58:00.000");
    fireEvent.change(input(), { target: { value: "age:5m" } });
    expect(screen.getByText("1 / 2")).toBeVisible();

    // The line that was shown stays while more arrive, and when another filter or the modules change.
    vi.setSystemTime(start + 10 * 60_000);
    log("11-04 12:10:00.000");
    act(() => {
      useLogcat.setState({ level: "info" });
      useAndroidModules.setState({ modules: [] });
    });
    expect(screen.getByText("2 / 3")).toBeVisible();
    fireEvent.keyDown(input(), { key: "Enter" });
    expect(screen.getByText("1 / 3")).toBeVisible();

    vi.setSystemTime(start + 20 * 60_000);
    fireEvent.click(screen.getByRole("button", { name: "Filter history" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "age:5m" }));
    expect(screen.getByText("0 / 3")).toBeVisible();

    vi.setSystemTime(start + 60 * 60_000);
    fireEvent.click(screen.getByRole("button", { name: "Device" }));
    await act(async () => void fireEvent.click(screen.getByRole("option", { name: "B" })));
    log("11-04 12:30:00.000");
    expect(screen.getByText("0 / 1")).toBeVisible();
  });

  it("keeps counting from the same time when the device drops off and comes back", async () => {
    await act(async () => void render(<LogcatView />));
    fireEvent.change(input(), { target: { value: "age:5m" } });
    log("11-04 11:58:00.000");
    log("11-04 11:50:00.000");
    vi.setSystemTime(start + 10 * 60_000);
    await act(async () => useLogcat.setState({ serial: null }));
    await act(async () => useLogcat.setState({ serial: "A" }));
    expect(screen.getByText("1 / 2")).toBeVisible();
  });

  it("counts anew for Show Logcat after another run", async () => {
    provideToolWindowService({ show: vi.fn() } as never);
    useAndroidModules.setState({ modules: [{ applicationId: "com.example.app" } as AndroidModule] });
    useLogcat.setState({ query: "package:mine age:5m" });
    await act(async () => void render(<LogcatView />));
    log("11-04 11:58:00.000", "com.example.app");
    expect(screen.queryByText("0 / 1")).toBeNull();
    vi.setSystemTime(start + 60 * 60_000);
    act(() => showAppLog({ serial: "A" }));
    expect(useLogcat.getState().query).toBe("package:mine age:5m");
    expect(screen.getByText("0 / 1")).toBeVisible();
  });
});

describe("package:mine", () => {
  beforeEach(() => {
    resetLogcat();
    useLogcat.setState({ query: "" });
    mockIPC((cmd) => (cmd === "android_devices" ? [] : cmd === "ios_booted_simulators" ? [] : null));
  });
  afterEach(() => {
    cleanup();
    clearMocks();
    useAndroidModules.setState({ modules: [] });
  });
  const button = () => screen.getByRole("button", { name: "Show only the project's app (package:mine)" });

  it("filters to the project's app, keeping the rest of the query", async () => {
    useAndroidModules.setState({ modules: [{ applicationId: "com.example.app" } as AndroidModule] });
    useLogcat.setState({ query: "level:error" });
    await act(async () => void render(<LogcatView />));
    fireEvent.click(button());
    expect(useLogcat.getState().query).toBe("package:mine (level:error)");
    fireEvent.click(button());
    expect(useLogcat.getState().query).toBe("package:mine (level:error)");
  });

  it("keeps every alternative of an OR query inside the project's app", async () => {
    useAndroidModules.setState({ modules: [{ applicationId: "com.example.app" } as AndroidModule] });
    useLogcat.setState({ query: "tag:A | tag:B" });
    await act(async () => void render(<LogcatView />));
    expect(button()).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(button());
    expect(useLogcat.getState().query).toBe("package:mine (tag:A | tag:B)");
    expect(button()).toHaveAttribute("aria-pressed", "true");
  });

  it("replaces a query that excludes the project's app", async () => {
    useAndroidModules.setState({ modules: [{ applicationId: "com.example.app" } as AndroidModule] });
    useLogcat.setState({ query: "-package:mine" });
    await act(async () => void render(<LogcatView />));
    expect(button()).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(button());
    expect(useLogcat.getState().query).toBe("package:mine");
  });

  it("says why package:mine shows nothing without an Android app module", async () => {
    useLogcat.setState({ query: "package:mine" });
    await act(async () => void render(<LogcatView />));
    expect(button()).toBeDisabled();
    expect(screen.getByText(/package:mine matches nothing/)).toBeVisible();
  });
});

it("loads the Android modules while open, without the Project tool window", async () => {
  mockIPC((cmd) => (cmd === "android_devices" || cmd === "ios_booted_simulators" ? [] : null));
  await act(async () => void render(<LogcatView />));
  expect(initAndroidModules).toHaveBeenCalled();
  expect(android.users).toBe(1);
  cleanup();
  expect(android.users).toBe(0);
  clearMocks();
});

describe("Soft-Wrap", () => {
  let writes: [string, string, string][];
  beforeEach(() => {
    resetLogcat();
    writes = [];
    useProject.setState({ settings: null });
    mockIPC((cmd, args) => {
      if (cmd === "android_devices") return devices;
      if (cmd === "ios_booted_simulators") return [];
      if (cmd === "android_logcat") return new Promise(() => {});
      if (cmd === "settings_set") {
        // The host writes the dotted key and answers with the new settings.
        const { scope, key, value } = args as { scope: string; key: string; value: string };
        writes.push([scope, key, value]);
        return { console: { softWrap: JSON.parse(value) as boolean } };
      }
    });
  });
  afterEach(() => {
    cleanup();
    clearMocks();
    resetLogcat();
    useProject.setState({ settings: null });
  });
  const toggle = () => screen.getByRole("button", { name: "Soft-Wrap" });

  it("keeps long lines on one row by default, as the consoles do", async () => {
    await act(async () => void render(<LogcatView />));
    expect(toggle()).toHaveAttribute("aria-pressed", "false");
    expect(screen.getByRole("log", { name: "Device log" })).toHaveClass(styles.noWrap!);
  });

  it("follows and writes the shared console setting", async () => {
    useProject.setState({ settings: { console: { softWrap: true } } as never });
    await act(async () => void render(<LogcatView />));
    const log = screen.getByRole("log", { name: "Device log" });
    expect(toggle()).toHaveAttribute("aria-pressed", "true");
    expect(log).not.toHaveClass(styles.noWrap!);

    await act(async () => void fireEvent.click(toggle()));
    expect(writes).toEqual([["global", "console.softWrap", "false"]]);
    expect(toggle()).toHaveAttribute("aria-pressed", "false");
    expect(log).toHaveClass(styles.noWrap!);

    await act(async () => void fireEvent.click(toggle()));
    expect(writes.at(-1)).toEqual(["global", "console.softWrap", "true"]);
    expect(log).not.toHaveClass(styles.noWrap!);
  });
});

describe("Logcat selection, copy and filter completion (#14269)", () => {
  let stream: Channel<LogcatLine[]> | null;
  let copiedTexts: string[];

  beforeEach(() => {
    resetLogcat();
    stream = null;
    copiedTexts = [];
    useAndroidModules.setState({ modules: [{ applicationId: "com.example.app" } as AndroidModule] });
    mockIPC((cmd, args) => {
      if (cmd === "android_devices") return devices;
      if (cmd === "ios_booted_simulators") return [];
      if (cmd === "clipboard_write_text") {
        copiedTexts.push((args as { text: string }).text);
        return null;
      }
      if (cmd === "android_logcat") {
        stream = (args as { onLines: Channel<LogcatLine[]> }).onLines;
        return new Promise(() => {});
      }
      return null;
    });
  });

  afterEach(() => {
    cleanup();
    clearMocks();
    resetLogcat();
    useAndroidModules.setState({ modules: [] });
    vi.restoreAllMocks();
  });

  it("selects only log rows on Ctrl+A (leaving the filter input untouched) and copies all filtered lines", async () => {
    const previousOs = usePlatform.getState().os;
    usePlatform.setState({ os: "windows" });
    try {
      await act(async () => void render(<LogcatView />));
      act(() => {
        stream!.onmessage([
          {
            time: "11-04 12:52:39.123",
            pid: 101,
            tid: 101,
            level: "info",
            tag: "Glide",
            message: "loaded image",
            processName: "com.example.app",
          },
          {
            time: "11-04 12:52:40.456",
            pid: 102,
            tid: 102,
            level: "error",
            tag: "Net",
            message: "timeout",
            processName: "com.example.app",
          },
        ]);
      });

      const filterInput = screen.getByRole("textbox", { name: "Filter log lines" }) as HTMLInputElement;
      const log = screen.getByRole("log", { name: "Device log" });
      log.focus();

      fireEvent.keyDown(log, { key: "a", ctrlKey: true });
      const selection = document.getSelection()!;
      expect(selection.isCollapsed).toBe(false);
      expect(log.contains(selection.anchorNode)).toBe(true);
      expect(log.contains(selection.focusNode)).toBe(true);
      expect(selection.containsNode(filterInput, false)).toBe(false);
      expect(filterInput.selectionStart).toBe(filterInput.selectionEnd);

      const setData = vi.fn();
      fireEvent.copy(log, { clipboardData: { setData } });
      expect(setData).toHaveBeenCalledWith(
        "text/plain",
        "12:52:39.123 101 Glide com.example.app loaded image\n12:52:40.456 102 Net com.example.app timeout",
      );

      fireEvent.keyDown(log, { key: "c", ctrlKey: true });
      await vi.waitFor(() =>
        expect(copiedTexts).toEqual([
          "12:52:39.123 101 Glide com.example.app loaded image\n12:52:40.456 102 Net com.example.app timeout",
        ]),
      );
    } finally {
      usePlatform.setState({ os: previousOs });
    }
  });

  it("offers and accepts filter key and tag value completions in the filter input", async () => {
    await act(async () => void render(<LogcatView />));
    act(() => {
      stream!.onmessage([
        {
          time: "11-04 12:52:39.123",
          pid: 101,
          tid: 101,
          level: "info",
          tag: "GlideLoader",
          message: "loaded image",
          processName: "com.example.app",
        },
      ]);
    });

    const filterInput = screen.getByRole("textbox", { name: "Filter log lines" }) as HTMLInputElement;
    filterInput.focus();
    fireEvent.change(filterInput, { target: { value: "ta", selectionStart: 2 } });

    expect(screen.getByRole("option", { name: /^tag:/ })).toBeVisible();
    fireEvent.keyDown(filterInput, { key: "Tab" });
    expect(useLogcat.getState().query).toBe("tag:");

    // Value suggestions for `tag:` appear immediately after accepting the key.
    expect(screen.getByRole("option", { name: /GlideLoader/ })).toBeVisible();
    fireEvent.keyDown(filterInput, { key: "Enter" });
    expect(useLogcat.getState().query).toBe("tag:GlideLoader ");
  });

  it("keeps the popup list stable while logs stream and highlights the matched text", async () => {
    await act(async () => void render(<LogcatView />));
    const line = (tag: string) => ({
      time: "11-04 12:52:39.123",
      pid: 101,
      tid: 101,
      level: "info" as const,
      tag,
      message: "ok",
      processName: "com.example.app",
    });
    act(() => stream!.onmessage([line("GlideLoader")]));

    const filterInput = screen.getByRole("textbox", { name: "Filter log lines" }) as HTMLInputElement;
    filterInput.focus();
    fireEvent.change(filterInput, { target: { value: "tag:", selectionStart: 4 } });
    expect(screen.getByRole("option", { name: /GlideLoader/ })).toBeVisible();

    // Lines arriving while the popup is open do not move the list.
    act(() => stream!.onmessage([line("NewTag")]));
    expect(screen.queryByRole("option", { name: /NewTag/ })).toBeNull();
    expect(screen.getByRole("option", { name: /GlideLoader/ })).toBeVisible();

    fireEvent.change(filterInput, { target: { value: "tag:Gl", selectionStart: 6 } });
    const option = screen.getByRole("option", { name: /GlideLoader/ });
    expect(option.querySelector(`.${styles.completionMatch}`)?.textContent).toBe("Gl");
  });
});
