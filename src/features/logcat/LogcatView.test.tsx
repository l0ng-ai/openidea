import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { Channel } from "@tauri-apps/api/core";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AndroidDevice, IdeError, BootedSimulator, LogcatLine, RequestId } from "@/platform/ipc";
import { LogcatView } from "./LogcatView";
import { resetLogcat, useLogcat } from "./store";
import { initAndroidModules, useAndroidModules } from "@/platform/android";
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
