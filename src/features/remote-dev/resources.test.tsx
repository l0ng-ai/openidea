import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { afterEach, describe, expect, it } from "vitest";
import type { HostMetrics, RemoteSession } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { disableRemote, enableRemote, useRemote } from "@/platform/remote";
import { closeChangeLimitsDialog, DevContainerLimitsDialogHost } from "./ChangeLimitsDialog";
import { RemoteResources, RemoteResourcesDashboard } from "./RemoteResources";
import { RemoteStatus } from "./RemoteStatus";
import {
  compactResourceText,
  diskUsedBytes,
  diskUsedPercent,
  formatRate,
  memoryPercent,
  refreshRemoteResources,
  resourceTooltip,
  sparklineGeometry,
  summarizePressure,
  syncRemoteResourcesSession,
  useRemoteResources,
} from "./resources";

const MB = 1024 * 1024;
const GB = 1024 * MB;

const sampleMetrics: HostMetrics = {
  cpuPercent: 34.2,
  cpuCores: 16,
  loadAverage: [1.42, 1.18, 0.95],
  memoryUsedBytes: 6 * GB,
  memoryTotalBytes: 16 * GB,
  netRxBytesPerSec: 1.5 * MB,
  netTxBytesPerSec: 256 * 1024,
  diskReadBytesPerSec: 4 * MB,
  diskWriteBytesPerSec: 12 * MB,
  diskAvailableBytes: 84 * GB,
  diskTotalBytes: 200 * GB,
  uptimeMs: 7_620_000,
  processes: [
    { category: "app", label: "Backend", detail: null, pid: 100, processes: 1, bytes: 52 * MB, cpuPercent: 1.8 },
    {
      category: "languageServer",
      label: "rust-analyzer",
      detail: "openidea",
      pid: 200,
      processes: 2,
      bytes: 1400 * MB,
      cpuPercent: 42,
    },
    {
      category: "process",
      label: "pnpm run dev",
      detail: "Run",
      pid: 300,
      processes: 4,
      bytes: 380 * MB,
      cpuPercent: 15,
    },
  ],
  externalProcesses: [{ pid: 900, name: "dockerd", cpuPercent: 6.4, memoryBytes: 820 * MB }],
};

const sshSession = (host = "me@devbox", commands = ["host_metrics", "host_end_process"]): RemoteSession => ({
  target: { kind: "ssh", config: host },
  root: "/home/me/openidea",
  host,
  os: "linux",
  commands,
  idlePolicy: null,
  takenOver: false,
});

afterEach(() => {
  localStorage.removeItem("openidea.remote.processSort");
  closeChangeLimitsDialog();
  disableRemote();
  useRemote.setState({ session: null, lost: null, takenOver: false, reconnecting: false });
  syncRemoteResourcesSession(null);
  clearMocks();
});

describe("remote resource calculations", () => {
  it("keeps network and disk badges hidden when healthy and surfaces them on saturation", () => {
    const calm = summarizePressure(sampleMetrics, 18);
    expect(calm.level).toBe("normal");
    expect(calm.netSaturated).toBe(false);
    expect(calm.diskSaturated).toBe(false);

    const highRtt = summarizePressure(sampleMetrics, 320);
    expect(highRtt.level).toBe("warn");
    expect(highRtt.netSaturated).toBe(true);

    const lowDisk = summarizePressure({ ...sampleMetrics, diskAvailableBytes: 800 * MB, diskTotalBytes: 100 * GB }, 18);
    expect(lowDisk.diskLevel).toBe("danger");
    expect(lowDisk.diskSaturated).toBe(true);
  });

  it("formats compact pill text, percentages and transfer rates", () => {
    expect(compactResourceText(sampleMetrics)).toBe("34% · 6G");
    expect(memoryPercent(sampleMetrics)).toBe(37.5);
    expect(diskUsedBytes(sampleMetrics)).toBe(116 * GB);
    expect(diskUsedPercent(sampleMetrics)).toBeCloseTo(58);
    expect(resourceTooltip(sampleMetrics, 18)).toContain("Disk 116 GB / 200 GB (84 GB free)");
    expect(formatRate(0)).toBe("0 B/s");
    expect(formatRate(512 * 1024)).toBe("512 KB/s");
    expect(formatRate(null)).toBe("–");
  });

  it("builds bounded sparkline SVG paths and keeps idle noise flat under minCeiling", () => {
    expect(sparklineGeometry([null, null], 100, 24)).toBeNull();
    const single = sparklineGeometry([50], 100, 23, { fixedMax: 100 });
    expect(single?.line).toBe("M0,11.5 L100,11.5");

    // 100 B/s idle traffic against a 256 KB/s ceiling stays near the bottom edge (y ≈ 21.5 of 23).
    const idle = sparklineGeometry([100, 120], 100, 23, { minCeiling: 256 * 1024 });
    expect(idle?.line).toBe("M0,21.5 L100,21.5");
  });
});

describe("remote resources widget and dashboard", () => {
  it("stays inactive for local windows and legacy servers without host_metrics", async () => {
    let metricCalls = 0;
    mockIPC((cmd) => {
      if (cmd === "host_metrics") metricCalls += 1;
      return sampleMetrics;
    });

    const { container, rerender } = render(<RemoteResources />);
    expect(container.textContent).toBe("");

    act(() => enableRemote(sshSession("me@legacy", ["doc_close"])));
    rerender(<RemoteResources />);
    await act(async () => refreshRemoteResources(false));
    expect(container.textContent).toBe("");
    expect(metricCalls).toBe(0);
  });

  it("polls via remote_invoke, opens the dashboard and ends only OpenIDEA child processes", async () => {
    const remoteCalls: Array<{ cmd: string; args: Record<string, unknown> }> = [];
    useProject.setState((s) => ({
      project: s.project
        ? { ...s.project, trusted: true }
        : ({ name: "openidea", displayName: "openidea", root: "/home/me/openidea", trusted: true } as never),
    }));
    mockIPC((cmd, payload) => {
      if (cmd === "remote_invoke") {
        const p = payload as { cmd: string; args: string };
        const parsed = JSON.parse(p.args) as Record<string, unknown>;
        remoteCalls.push({ cmd: p.cmd, args: parsed });
        if (p.cmd === "host_metrics") return JSON.stringify(sampleMetrics);
        if (p.cmd === "host_end_process") return JSON.stringify(true);
      }
      return null;
    });

    act(() => enableRemote(sshSession("deng@thinkpad")));
    render(<RemoteResources />);

    await act(async () => {
      await refreshRemoteResources(false);
    });
    expect(remoteCalls[0]).toEqual({ cmd: "host_metrics", args: { includeProcesses: false } });
    const pill = screen.getByRole("button", { name: /Remote host resources:/ });
    expect(pill.textContent).toContain("34% · 6G");
    expect(pill.textContent).not.toContain("Net");
    expect(pill.textContent).not.toContain("Disk");

    await act(async () => {
      fireEvent.click(pill);
      await refreshRemoteResources(true);
    });

    expect(screen.getByText("SSH: deng@thinkpad")).toBeTruthy();
    expect(screen.getByText("16 cores · load 1.42 · 1.18 · 0.95")).toBeTruthy();
    expect(screen.getByText("6G / 16G")).toBeTruthy();
    expect(screen.getByText("116G / 200G")).toBeTruthy();
    expect(screen.getByText("84G free · R 4M/s · W 12M/s")).toBeTruthy();
    expect(screen.getByRole("group", { name: "Language servers" }).textContent).toContain("rust-analyzer");
    expect(screen.getByRole("group", { name: "Other host processes" }).textContent).toContain("dockerd");

    // Backend and external host processes are never endable; child processes confirm before ending.
    expect(screen.queryByRole("button", { name: "End Process Backend" })).toBeNull();
    expect(screen.queryByRole("button", { name: "End Process dockerd" })).toBeNull();
    const endLsp = screen.getByRole("button", { name: "End Process rust-analyzer" });
    await act(async () => {
      fireEvent.click(endLsp);
    });
    const confirmDialog = screen.getByRole("dialog", { name: "End Remote Process" });
    expect(confirmDialog.textContent).toContain("End 'rust-analyzer' (PID 200) and its child processes");

    // Cancelling does not end the process.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    });
    expect(remoteCalls.some((c) => c.cmd === "host_end_process")).toBe(false);

    // Confirming ends the process via host_end_process.
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "End Process rust-analyzer" }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "End Process" }));
    });
    expect(remoteCalls).toContainEqual({ cmd: "host_end_process", args: { pid: 200 } });
  });

  it("hides End Process buttons in Restricted Mode and drops stale metrics on host switch", async () => {
    useProject.setState((s) => ({
      project: s.project
        ? { ...s.project, trusted: false }
        : ({ name: "openidea", displayName: "openidea", root: "/home/me/openidea", trusted: false } as never),
    }));
    render(
      <RemoteResourcesDashboard
        hostLabel="SSH: untrusted"
        metrics={{ ...sampleMetrics, diskReadBytesPerSec: null, diskWriteBytesPerSec: null }}
        rttMs={24}
        history={[{ cpuPercent: 34, memoryPercent: 37.5, netBytesPerSec: 1000, diskBytesPerSec: null, rttMs: 24 }]}
      />,
    );
    expect(screen.getByText("116G / 200G")).toBeTruthy();
    expect(screen.getByText("58% · 84 GB free")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /End Process/ })).toBeNull();

    let resolveSlow!: (v: string) => void;
    mockIPC((cmd) => {
      if (cmd === "remote_invoke") {
        return new Promise<string>((r) => {
          resolveSlow = r;
        });
      }
      return null;
    });
    act(() => enableRemote(sshSession("host-a")));
    const inflight = refreshRemoteResources(false);
    act(() => enableRemote(sshSession("host-b")));
    resolveSlow(JSON.stringify(sampleMetrics));
    await act(async () => inflight);
    expect(useRemoteResources.getState().metrics).toBeNull();
  });

  it("renders a server icon on the Remote Host status bar label and highlights disconnected text in warning tone", () => {
    act(() => enableRemote(sshSession("deng@thinkpad")));
    const { rerender } = render(<RemoteStatus />);
    const connected = screen.getByRole("button", { name: "SSH: deng@thinkpad" });
    expect(connected.querySelector("svg")).not.toBeNull();
    expect(connected.querySelector('[class*="lost"]')).toBeNull();

    act(() => useRemote.setState({ lost: "deng@thinkpad" }));
    rerender(<RemoteStatus />);
    const disconnected = screen.getByRole("button", { name: "SSH: deng@thinkpad (disconnected)" });
    expect(disconnected.querySelector('[class*="lost"]')).not.toBeNull();
  });

  it("shows dev container CPU and memory limits next to live usage in status bar pill and popover", async () => {
    const devStatus = {
      configPath: "/Users/me/app/.devcontainer/devcontainer.json",
      container: { id: "abcdef123456", name: "app-dev", state: "running", status: "Up 5 minutes", running: true },
      limits: { cpus: 2, memoryBytes: 4 * GB, memorySwapBytes: null },
      configuredLimits: {
        cpus: 2,
        memoryBytes: 4 * GB,
        source: "devcontainerRunArgs" as const,
        configPath: "/Users/me/app/.devcontainer/devcontainer.json",
      },
      localOverride: null,
      pendingLimitRemoval: null,
      usage: {
        cpuPerc: "25.00%",
        memUsage: "1.2GiB / 4GiB",
        memPerc: "30.00%",
        netIo: "1MB / 500kB",
        blockIo: "0B / 0B",
        pids: "12",
      },
      oom: null,
      hostRequirements: {
        met: true,
        configPath: "/Users/me/app/.devcontainer/devcontainer.json",
        requirements: { cpus: 2, memoryBytes: 4 * GB, storageBytes: null },
        environment: {
          hostCpus: 12,
          hostMemoryBytes: 32 * GB,
          hostStorageAvailableBytes: 100 * GB,
          dockerCpus: 8,
          dockerMemoryBytes: 8 * GB,
          dockerOs: "OrbStack",
        },
        shortfalls: [],
      },
    };

    const devMetrics: HostMetrics = {
      ...sampleMetrics,
      cpuPercent: 25,
      cpuCores: 2,
      memoryUsedBytes: 1.5 * GB,
      memoryTotalBytes: 4 * GB,
    };

    expect(compactResourceText(devMetrics, devStatus)).toBe("25% / 2 CPU · 1.5G / 4G");
    expect(resourceTooltip(devMetrics, 12, devStatus)).toContain("CPU 25% (limit 2 CPUs)");
    expect(resourceTooltip(devMetrics, 12, devStatus)).toContain("devcontainer.json");

    render(
      <RemoteResourcesDashboard
        hostLabel="Dev Container: app"
        metrics={devMetrics}
        devContainerResources={devStatus}
        localFolder="/Users/me/app"
        rttMs={12}
        history={[{ cpuPercent: 25, memoryPercent: 37.5, netBytesPerSec: 1000, diskBytesPerSec: null, rttMs: 12 }]}
      />,
    );
    expect(screen.getByText("Dev Container: app")).toBeTruthy();
    expect(screen.getByText(/Limit 2 CPUs/)).toBeTruthy();
    expect(screen.getByRole("group", { name: "Dev Container Limits" }).textContent).toContain("CPU: 2 CPUs");
    expect(screen.getByRole("group", { name: "Dev Container Limits" }).textContent).toContain("Memory: 4 GB");
    expect(screen.getByRole("button", { name: "Open Configuration" })).toBeTruthy();
  });

  it("opens Change Limits… from the dev container status bar popover and updates limits live", async () => {
    const devSession: RemoteSession = {
      target: { kind: "devContainer", folder: "/Users/me/app", config: "" },
      root: "/workspaces/app",
      host: "app-dev",
      os: "linux",
      commands: ["host_metrics"],
      idlePolicy: null,
      takenOver: false,
    };
    const initialStatus = {
      configPath: "/Users/me/app/.devcontainer/devcontainer.json",
      container: { id: "abcdef123456", name: "app-dev", state: "running", status: "Up 5 minutes", running: true },
      limits: { cpus: 2, memoryBytes: 4 * GB, memorySwapBytes: 4 * GB },
      configuredLimits: {
        cpus: 2,
        memoryBytes: 4 * GB,
        source: "devcontainerRunArgs" as const,
        configPath: "/Users/me/app/.devcontainer/devcontainer.json",
      },
      localOverride: null,
      pendingLimitRemoval: null,
      usage: {
        cpuPerc: "25.00%",
        memUsage: "1.2GiB / 4GiB",
        memPerc: "30.00%",
        netIo: "1MB / 500kB",
        blockIo: "0B / 0B",
        pids: "12",
      },
      oom: null,
      hostRequirements: {
        met: true,
        configPath: "/Users/me/app/.devcontainer/devcontainer.json",
        requirements: null,
        environment: {
          hostCpus: 12,
          hostMemoryBytes: 32 * GB,
          hostStorageAvailableBytes: 100 * GB,
          dockerCpus: 8,
          dockerMemoryBytes: 16 * GB,
          dockerOs: "OrbStack",
        },
        shortfalls: [],
      },
    };
    const updatedStatus = {
      ...initialStatus,
      limits: { cpus: 4, memoryBytes: 8 * GB, memorySwapBytes: 8 * GB },
      localOverride: { cpus: 4, memoryBytes: 8 * GB },
    };

    const setLimitCalls: Array<{ cpus: number | null; memoryBytes: number | null }> = [];
    mockIPC((cmd, payload) => {
      if (cmd === "remote_invoke") {
        const p = payload as { cmd: string };
        if (p.cmd === "host_metrics") return JSON.stringify({ ...sampleMetrics, memoryUsedBytes: 1.5 * GB });
      }
      if (cmd === "remote_devcontainer_resources") return setLimitCalls.length ? updatedStatus : initialStatus;
      if (cmd === "remote_devcontainer_set_limits") {
        const p = payload as { cpus: number | null; memoryBytes: number | null };
        setLimitCalls.push(p);
        return updatedStatus;
      }
      return null;
    });

    act(() => enableRemote(devSession));
    render(
      <>
        <RemoteResources />
        <DevContainerLimitsDialogHost />
      </>,
    );

    await act(async () => {
      await refreshRemoteResources(false);
    });
    const pill = screen.getByRole("button", { name: /Remote host resources:/ });
    await act(async () => {
      fireEvent.click(pill);
    });

    const changeBtn = screen.getByRole("button", { name: "Change Limits…" });
    await act(async () => {
      fireEvent.click(changeBtn);
    });

    expect(screen.getByRole("dialog", { name: "Change Limits — app-dev" })).toBeTruthy();
    fireEvent.change(screen.getByLabelText("CPUs"), { target: { value: "4" } });
    fireEvent.change(screen.getByLabelText("Memory"), { target: { value: "8 GB" } });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    });

    expect(setLimitCalls).toEqual([{ cpus: 4, memoryBytes: 8 * GB }]);
    expect(useRemoteResources.getState().devContainerResources?.localOverride).toEqual({
      cpus: 4,
      memoryBytes: 8 * GB,
    });
  });

  it("sorts processes within each group, persists sort choice, and freezes row order while hovered", () => {
    const busyMetrics: HostMetrics = {
      ...sampleMetrics,
      processes: [
        { category: "app", label: "Backend", detail: null, pid: 100, processes: 1, bytes: 699 * MB, cpuPercent: 3 },
        {
          category: "process",
          label: "bash",
          detail: "Terminal",
          pid: 301,
          processes: 1,
          bytes: 2 * MB,
          cpuPercent: 0,
        },
        {
          category: "process",
          label: "bash",
          detail: "Terminal",
          pid: 302,
          processes: 1,
          bytes: 4 * MB,
          cpuPercent: 0,
        },
        {
          category: "process",
          label: "cargo build",
          detail: "Run",
          pid: 303,
          processes: 3,
          bytes: 52 * MB,
          cpuPercent: 300,
        },
        {
          category: "process",
          label: "vitest",
          detail: "Run",
          pid: 304,
          processes: 2,
          bytes: 180 * MB,
          cpuPercent: 12,
        },
      ],
      externalProcesses: [
        { pid: 901, name: "systemd", cpuPercent: 0.5, memoryBytes: 40 * MB },
        { pid: 902, name: "dockerd", cpuPercent: 8.2, memoryBytes: 320 * MB },
        { pid: 903, name: "postgres", cpuPercent: 2.1, memoryBytes: 960 * MB },
      ],
    };

    const pidsIn = (groupName: string) =>
      Array.from(screen.getByRole("group", { name: groupName }).querySelectorAll("[data-tooltip^='PID']")).map((el) =>
        el.getAttribute("data-tooltip"),
      );

    const { rerender, unmount } = render(
      <RemoteResourcesDashboard hostLabel="P2P: deng-dell" metrics={busyMetrics} rttMs={29} history={[]} />,
    );

    // Defaults to CPU desc: 300% cargo build sits above vitest and idle bash terminals (tie-broken by Memory desc).
    expect(screen.getByRole("columnheader", { name: "CPU" }).getAttribute("aria-sort")).toBe("descending");
    expect(screen.getByRole("columnheader", { name: "Memory" }).getAttribute("aria-sort")).toBe("none");
    expect(screen.getByRole("columnheader", { name: "Processes" }).getAttribute("aria-sort")).toBe("none");
    expect(pidsIn("Debug adapters & processes")).toEqual([
      "PID 303 · 3 processes",
      "PID 304 · 2 processes",
      "PID 302",
      "PID 301",
    ]);
    expect(pidsIn("Other host processes")).toEqual(["PID 902", "PID 903", "PID 901"]);

    // Clicking Memory sorts descending across all groups.
    fireEvent.click(screen.getByRole("button", { name: "Memory" }));
    expect(screen.getByRole("columnheader", { name: "Memory" }).getAttribute("aria-sort")).toBe("descending");
    expect(pidsIn("Debug adapters & processes")).toEqual([
      "PID 304 · 2 processes",
      "PID 303 · 3 processes",
      "PID 302",
      "PID 301",
    ]);
    expect(pidsIn("Other host processes")).toEqual(["PID 903", "PID 902", "PID 901"]);

    // Clicking Memory again toggles ascending.
    fireEvent.click(screen.getByRole("button", { name: "Memory" }));
    expect(screen.getByRole("columnheader", { name: "Memory" }).getAttribute("aria-sort")).toBe("ascending");
    expect(pidsIn("Debug adapters & processes")).toEqual([
      "PID 301",
      "PID 302",
      "PID 303 · 3 processes",
      "PID 304 · 2 processes",
    ]);

    // Clicking Processes sorts ascending (A→Z), then descending.
    fireEvent.click(screen.getByRole("button", { name: "Processes" }));
    expect(screen.getByRole("columnheader", { name: "Processes" }).getAttribute("aria-sort")).toBe("ascending");
    expect(pidsIn("Debug adapters & processes")).toEqual([
      "PID 302",
      "PID 301",
      "PID 303 · 3 processes",
      "PID 304 · 2 processes",
    ]);
    expect(pidsIn("Other host processes")).toEqual(["PID 902", "PID 903", "PID 901"]);

    // Switch back to CPU desc and verify hover freezes row order during live polling.
    fireEvent.click(screen.getByRole("button", { name: "CPU" }));
    const processList = screen.getByRole("group", { name: "Debug adapters & processes" }).parentElement!;
    fireEvent.mouseEnter(processList);

    const nextTick: HostMetrics = {
      ...busyMetrics,
      processes: busyMetrics.processes.map((p) =>
        p.pid === 303 ? { ...p, cpuPercent: 5 } : p.pid === 304 ? { ...p, cpuPercent: 250 } : p,
      ),
    };
    rerender(<RemoteResourcesDashboard hostLabel="P2P: deng-dell" metrics={nextTick} rttMs={29} history={[]} />);
    // Row order stays pinned while hovered, while displayed numbers update in place.
    expect(pidsIn("Debug adapters & processes")).toEqual([
      "PID 303 · 3 processes",
      "PID 304 · 2 processes",
      "PID 302",
      "PID 301",
    ]);
    expect(within(screen.getByRole("group", { name: "Debug adapters & processes" })).getByText("250%")).toBeTruthy();

    // Leaving hover releases the freeze and snaps to the live sorted order.
    fireEvent.mouseLeave(processList);
    expect(pidsIn("Debug adapters & processes")).toEqual([
      "PID 304 · 2 processes",
      "PID 303 · 3 processes",
      "PID 302",
      "PID 301",
    ]);

    // Persisted sort survives closing and reopening the popover.
    fireEvent.click(screen.getByRole("button", { name: "Memory" }));
    unmount();
    render(<RemoteResourcesDashboard hostLabel="P2P: deng-dell" metrics={busyMetrics} rttMs={29} history={[]} />);
    expect(screen.getByRole("columnheader", { name: "Memory" }).getAttribute("aria-sort")).toBe("descending");
    expect(pidsIn("Debug adapters & processes")[0]).toBe("PID 304 · 2 processes");
  });

  it("expands multi-process agent rows and confirms ending an individual child process", async () => {
    const remoteCalls: Array<{ cmd: string; args: Record<string, unknown> }> = [];
    useProject.setState((s) => ({
      project: s.project
        ? { ...s.project, trusted: true }
        : ({ name: "checkout-api", displayName: "checkout-api", root: "/work/checkout-api", trusted: true } as never),
    }));
    const withAgent: HostMetrics = {
      ...sampleMetrics,
      processes: [
        ...sampleMetrics.processes,
        {
          category: "agent",
          label: "GitHub Copilot",
          detail: "Fix worker latency · checkout-api",
          pid: 500,
          processes: 3,
          bytes: 3400 * MB,
          cpuPercent: 129,
          children: [
            { pid: 502, label: "rustc", detail: "worker", bytes: 3200 * MB, cpuPercent: 128, isSelf: false },
            { pid: 500, label: "copilot", detail: null, bytes: 140 * MB, cpuPercent: 0, isSelf: true },
            { pid: 501, label: "openidea", detail: "MCP", bytes: 10 * MB, cpuPercent: 0, isSelf: false },
          ],
        },
      ],
    };
    mockIPC((cmd, payload) => {
      if (cmd === "remote_invoke") {
        const p = payload as { cmd: string; args: string };
        remoteCalls.push({ cmd: p.cmd, args: JSON.parse(p.args) as Record<string, unknown> });
        if (p.cmd === "host_end_process") return JSON.stringify(true);
        if (p.cmd === "host_metrics") return JSON.stringify(withAgent);
      }
      return null;
    });
    act(() => enableRemote(sshSession("dev@orbit-vm")));

    render(
      <RemoteResourcesDashboard
        hostLabel="SSH: dev@orbit-vm"
        metrics={withAgent}
        rttMs={18}
        history={[{ cpuPercent: 34, memoryPercent: 37.5, netBytesPerSec: 1000, diskBytesPerSec: null, rttMs: 18 }]}
      />,
    );

    const agentsGroup = screen.getByRole("group", { name: "Agents" });
    expect(agentsGroup.textContent).toContain("GitHub Copilot");
    expect(agentsGroup.textContent).toContain("+2");
    expect(screen.queryByText("rustc")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Expand GitHub Copilot" }));
    expect(agentsGroup.textContent).toContain("rustc");
    expect(agentsGroup.textContent).toContain("self");
    expect(screen.queryByRole("button", { name: "End Process copilot" })).toBeNull();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "End Process rustc" }));
    });
    const confirm = screen.getByRole("dialog", { name: "End Remote Process" });
    expect(confirm.textContent).toContain("End 'rustc' (PID 502) on the remote host?");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "End Process" }));
    });
    expect(remoteCalls).toContainEqual({ cmd: "host_end_process", args: { pid: 502 } });
  });
});
