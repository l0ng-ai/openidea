import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DockerContainer, DockerContainerStatsSample, DockerSnapshot } from "@/platform/ipc";
import { ToolWindowShownProvider } from "@/workbench/contributions";

const streamMock = vi.hoisted(() => ({
  onMessage: null as ((sample: DockerContainerStatsSample) => void) | null,
  startCalls: 0,
  cancelCalls: 0,
}));

vi.mock("@tauri-apps/api/core", async (original) => {
  const actual = await original<typeof import("@tauri-apps/api/core")>();
  class MockChannel<T> {
    onmessage: ((message: T) => void) | null = null;
  }
  return { ...actual, Channel: MockChannel };
});

vi.mock("@/platform/ipc", async (original) => {
  const actual = await original<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    isTauri: () => true,
    commands: {
      ...actual.commands,
      dockerContainerStatsStream: vi.fn(
        (_req, _ep, _id, channel: { onmessage: ((s: DockerContainerStatsSample) => void) | null }) => {
          streamMock.startCalls += 1;
          streamMock.onMessage = (sample) => channel.onmessage?.(sample);
          return new Promise(() => {
            // Keeps stream open until cancelled.
          });
        },
      ),
      cancelRequest: vi.fn(async () => {
        streamMock.cancelCalls += 1;
        return { status: "ok" as const, data: null };
      }),
      dockerVolumeSizes: vi.fn(async () => ({ status: "ok" as const, data: {} })),
      dockerDevcontainerStatus: vi.fn(async () => ({
        status: "error" as const,
        error: { kind: "notFound", message: "none" },
      })),
    },
  };
});

import { ContainerDashboard } from "./dashboard";
import { resetContainerStatsStore } from "./containerStats";

const runningContainer: DockerContainer = {
  id: "bench-arm64",
  name: "openidea-bench-arm64",
  image: "rust:1.99.1-bookworm",
  command: "tail -f /dev/null",
  state: "running",
  status: "Up 3 minutes",
  ports: "",
  createdAt: "2026-12-04T18:12:06Z",
  composeProject: null,
  composeService: null,
  composeWorkingDir: null,
  composeFiles: [],
  mounts: [],
  networks: [],
  labels: {},
};

const snapshot: DockerSnapshot = {
  availability: { kind: "ready", clientVersion: "28.0.1", serverVersion: "28.0.1", context: "desktop-linux" },
  executable: "/usr/local/bin/docker",
  containers: [runningContainer],
  images: [],
  volumes: [],
  networks: [],
  errors: [],
};

const GiB = 1024 ** 3;
const MiB = 1024 ** 2;

function emitSample(overrides: Partial<DockerContainerStatsSample> = {}) {
  act(() => {
    streamMock.onMessage?.({
      timestampMs: 1_796_407_926_000,
      cpuPercent: 25.0,
      onlineCpus: 16,
      memUsedBytes: Math.round(891.8 * MiB),
      memLimitBytes: Math.round(114.3 * GiB),
      memPercent: 0.76,
      netRxBytes: 281_000_000,
      netTxBytes: 1_200_000,
      diskReadBytes: 274_000_000,
      diskWriteBytes: 11_400_000_000,
      pids: 17,
      approximateIo: false,
      ...overrides,
    });
  });
}

beforeEach(() => {
  resetContainerStatsStore();
  streamMock.onMessage = null;
  streamMock.startCalls = 0;
  streamMock.cancelCalls = 0;
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("ContainerDashboard live 2x2 metrics charts", () => {
  it("streams exact metrics into 4 synchronized charts with Rate/Total, Auto/Limit, Pause, Clear, and keyboard scrubbing", () => {
    render(
      <ToolWindowShownProvider value={true}>
        <ContainerDashboard conn="default" container={runningContainer} snapshot={snapshot} inspectText={null} />
      </ToolWindowShownProvider>,
    );

    expect(streamMock.startCalls).toBe(1);
    emitSample({
      timestampMs: 1_796_407_926_000,
      cpuPercent: 12.5,
      diskReadBytes: 274_000_000,
      diskWriteBytes: 11_400_000_000,
      netRxBytes: 281_000_000,
      netTxBytes: 1_200_000,
      pids: 17,
    });
    emitSample({
      timestampMs: 1_796_407_927_000,
      cpuPercent: 35.0,
      diskReadBytes: 275_000_000,
      diskWriteBytes: 11_450_000_000,
      netRxBytes: 283_000_000,
      netTxBytes: 1_300_000,
      pids: 19,
    });

    expect(screen.getByText("Live")).toBeInTheDocument();
    expect(screen.getByText("PIDs 19")).toBeInTheDocument();

    const cpuCard = screen.getByRole("group", { name: "CPU" });
    expect(within(cpuCard).getByText("35.0%")).toBeInTheDocument();

    // Auto memory scale zooms to ~1 GiB rather than flatlining at 114.3 GiB.
    const memCard = screen.getByRole("group", { name: "Memory" });
    expect(within(memCard).getByText(/891\.8 MiB \/ 114\.3 GiB/)).toBeInTheDocument();
    expect(within(memCard).queryByText("114.3 GiB")).not.toBeInTheDocument();

    // Switching Memory scale to Limit zooms Y-axis out to cover 114.3 GiB.
    const memScale = screen.getByRole("radiogroup", { name: "Memory scale" });
    fireEvent.click(within(memScale).getByRole("radio", { name: "Limit" }));
    expect(within(memCard).getByText("Limit")).toBeInTheDocument();

    // Disk & Network default to Rate (B/s) with cumulative totals in sub-text.
    const diskCard = screen.getByRole("group", { name: "Disk I/O" });
    expect(within(diskCard).getByText("R 1 MB/s · W 50 MB/s")).toBeInTheDocument();
    expect(within(diskCard).getByText("Total 275 MB / 11.4 GB")).toBeInTheDocument();
    // X-axis labels never repeat the same timestamp on short spans.
    const diskAxisTexts = Array.from(diskCard.querySelectorAll("svg text")).map((el) => el.textContent);
    const clockTicks = diskAxisTexts.filter((t) => /^\d{2}:\d{2}:\d{2}$/.test(t ?? ""));
    expect(new Set(clockTicks).size).toBe(clockTicks.length);

    const netCard = screen.getByRole("group", { name: "Network I/O" });
    expect(within(netCard).getByText("↓ 2 MB/s · ↑ 100 kB/s")).toBeInTheDocument();

    // Toggle I/O mode to Total switches Disk & Network primary readouts to cumulative totals.
    const ioMode = screen.getByRole("radiogroup", { name: "I/O chart mode" });
    fireEvent.click(within(ioMode).getByRole("radio", { name: "Total" }));
    expect(within(diskCard).getByText("275 MB / 11.4 GB")).toBeInTheDocument();
    expect(within(netCard).getByText("283 MB / 1.3 MB")).toBeInTheDocument();

    // Keyboard scrubbing navigates back to sample 0 (12.5% CPU) and Escape clears scrub.
    const region = screen.getByRole("region", { name: "Container resource metrics" });
    fireEvent.keyDown(region, { key: "Home" });
    expect(within(cpuCard).getByText("12.5%")).toBeInTheDocument();
    fireEvent.keyDown(region, { key: "Escape" });
    expect(within(cpuCard).getByText("35.0%")).toBeInTheDocument();

    // Pause stops the stream and switches badge to Paused; Resume restarts it.
    fireEvent.click(screen.getByRole("button", { name: "Pause metrics" }));
    expect(screen.getByText("Paused")).toBeInTheDocument();
    expect(streamMock.cancelCalls).toBe(1);
    fireEvent.click(screen.getByRole("button", { name: "Resume metrics" }));
    expect(screen.getByText("Live")).toBeInTheDocument();
    expect(streamMock.startCalls).toBe(2);

    // Clear resets history.
    fireEvent.click(screen.getByRole("button", { name: "Clear metrics history" }));
    expect(screen.queryByRole("group", { name: "CPU" })).not.toBeInTheDocument();
  });

  it("preserves recorded charts with a Last session badge when a running container stops", () => {
    const { rerender } = render(
      <ToolWindowShownProvider value={true}>
        <ContainerDashboard conn="default" container={runningContainer} snapshot={snapshot} inspectText={null} />
      </ToolWindowShownProvider>,
    );

    emitSample({ timestampMs: 1_796_407_926_000, cpuPercent: 88.0 });
    emitSample({ timestampMs: 1_796_407_927_000, cpuPercent: 99.0 });

    const stoppedContainer: DockerContainer = {
      ...runningContainer,
      state: "exited",
      status: "Exited (137) Just now",
    };
    const oomInspect = JSON.stringify([
      {
        Created: "2026-12-04T18:12:06Z",
        State: { Status: "exited", Running: false, OOMKilled: true, ExitCode: 137 },
        HostConfig: { Memory: 4 * GiB, RestartPolicy: { Name: "no", MaximumRetryCount: 0 } },
        Config: { Entrypoint: [], Cmd: [], Env: [], Labels: {} },
        Mounts: [],
        NetworkSettings: { Ports: {}, Networks: {} },
      },
    ]);

    rerender(
      <ToolWindowShownProvider value={true}>
        <ContainerDashboard conn="default" container={stoppedContainer} snapshot={snapshot} inspectText={oomInspect} />
      </ToolWindowShownProvider>,
    );

    expect(screen.getByText("Last session")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(within(screen.getByRole("group", { name: "CPU" })).getByText("99.0%")).toBeInTheDocument();
  });
});
