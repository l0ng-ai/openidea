import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useKeymap } from "@/platform/keymap";
import type { DockerContainer, DockerContainerStats, DockerSnapshot, DockerVolume } from "@/platform/ipc";
import { closeChangeLimitsDialog, DevContainerLimitsDialogHost } from "@/features/remote-dev/ChangeLimitsDialog";
import { ToolWindowShownProvider } from "@/workbench/contributions";

const backend = vi.hoisted(() => ({
  stats: vi.fn(),
  volumeSizes: vi.fn(),
  devcontainerStatus: vi.fn(),
  devcontainerSetLimits: vi.fn(),
}));

vi.mock("@/platform/ipc", async (original) => {
  const actual = await original<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    isTauri: () => true,
    commands: {
      ...actual.commands,
      dockerContainerStats: backend.stats,
      dockerVolumeSizes: backend.volumeSizes,
      dockerDevcontainerStatus: backend.devcontainerStatus,
      dockerDevcontainerSetLimits: backend.devcontainerSetLimits,
    },
  };
});

import {
  bytesToDecimalUnits,
  ComposeProjectDashboard,
  CONTAINER_STATS_POLL_MS,
  ContainerDashboard,
  VOLUME_SIZES_POLL_MS,
  VolumeDashboard,
} from "./dashboard";
import { nodeMenu } from "./ops";
import { resetContainerStatsStore } from "./containerStats";
import { resetComposeStatsStore } from "./composeStats";

const ok = <T,>(data: T) => ({ status: "ok" as const, data });

function makeStats(cpuPerc: string): DockerContainerStats {
  return {
    cpuPerc,
    memUsage: "128MiB / 2GiB",
    memPerc: "6.25%",
    netIo: "2.4MB / 980kB",
    blockIo: "12MB / 4.1MB",
    pids: "17",
  };
}

const runningContainer: DockerContainer = {
  id: "db-1",
  name: "shop-db-1",
  image: "postgres:16",
  command: "postgres",
  state: "running",
  status: "Up 15 minutes",
  ports: "",
  createdAt: "2026-04-20T05:00:00Z",
  composeProject: "shop",
  composeService: "db",
  composeWorkingDir: "/work/shop",
  composeFiles: ["/work/shop/docker-compose.yml"],
  mounts: [],
  networks: [],
};

const stoppedContainer: DockerContainer = {
  ...runningContainer,
  id: "api-1",
  name: "shop-api-1",
  state: "exited",
  status: "Exited (0) 2 minutes ago",
  composeService: "api",
};

const snapshot: DockerSnapshot = {
  availability: { kind: "ready", clientVersion: "28.0.1", serverVersion: "28.0.1", context: null },
  executable: "/usr/bin/docker",
  containers: [runningContainer, stoppedContainer],
  images: [],
  volumes: [],
  networks: [],
  errors: [],
};

beforeEach(() => {
  vi.useFakeTimers();
  resetContainerStatsStore();
  resetComposeStatsStore();
  backend.stats.mockReset();
  backend.volumeSizes.mockReset();
  backend.volumeSizes.mockResolvedValue(ok({}));
  backend.devcontainerStatus.mockReset();
  backend.devcontainerSetLimits.mockReset();
  vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
});

afterEach(() => {
  closeChangeLimitsDialog();
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("labels both Compose menus with the local F4 fallback or the active shortcut override", () => {
  const initial = useKeymap.getState();
  const parent = "view.jumpToSource";
  const child = "docker.jumpToSource";
  const shortcuts = () =>
    [
      nodeMenu({ conn: "default", node: { kind: "container", key: "db", container: runningContainer } }),
      nodeMenu({
        conn: "default",
        node: { kind: "compose", key: "shop", project: "shop", containers: [runningContainer] },
      }),
    ].map((items) => {
      const item = items.find((i) => "label" in i && i.label === "Jump to Source");
      expect(item).toBeDefined();
      return item && "shortcut" in item ? item.shortcut : undefined;
    });
  try {
    useKeymap.setState({ preset: "eclipse-windows", overrides: {} });
    expect(shortcuts()).toEqual(["F4", "F4"]);
    useKeymap.setState({ overrides: { [parent]: ["F9"] } });
    expect(shortcuts()).toEqual(["F9", "F9"]);
    useKeymap.setState({ overrides: { [parent]: ["F9"], [child]: ["F10"] } });
    expect(shortcuts()).toEqual(["F10", "F10"]);
    useKeymap.setState({ overrides: { [parent]: [] } });
    expect(shortcuts()).toEqual([undefined, undefined]);
    useKeymap.setState({ overrides: { [parent]: ["F9"], [child]: [] } });
    expect(shortcuts()).toEqual([undefined, undefined]);
  } finally {
    useKeymap.setState(initial);
  }
});

describe("live container stats polling", () => {
  it("auto-refreshes Compose running services every 3s while visible and pauses when hidden", async () => {
    let sample = 0;
    backend.stats.mockImplementation(async (_ep, id: string) => {
      sample += 1;
      return ok(makeStats(`${sample * 5}.00%:${id}`));
    });

    const { rerender } = render(
      <ToolWindowShownProvider value={true}>
        <ComposeProjectDashboard
          conn="default"
          project="shop"
          containers={[runningContainer, stoppedContainer]}
          snapshot={snapshot}
        />
      </ToolWindowShownProvider>,
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(backend.stats).toHaveBeenCalledTimes(1);
    expect(backend.stats).toHaveBeenLastCalledWith({ kind: "default" }, "db-1");
    expect(screen.getByText("5.00%:db-1")).toBeInTheDocument();

    // Advances 3s (`top` default interval) and refreshes automatically without clicking Refresh.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CONTAINER_STATS_POLL_MS);
    });
    expect(backend.stats).toHaveBeenCalledTimes(2);
    expect(screen.getByText("10.00%:db-1")).toBeInTheDocument();

    // Pauses while the document is hidden and resumes immediately when visible again.
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CONTAINER_STATS_POLL_MS * 3);
    });
    expect(backend.stats).toHaveBeenCalledTimes(2);

    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      await Promise.resolve();
    });
    expect(backend.stats).toHaveBeenCalledTimes(3);
    expect(screen.getByText("15.00%:db-1")).toBeInTheDocument();

    // Stops polling when the Services tool window is hidden.
    rerender(
      <ToolWindowShownProvider value={false}>
        <ComposeProjectDashboard
          conn="default"
          project="shop"
          containers={[runningContainer, stoppedContainer]}
          snapshot={snapshot}
        />
      </ToolWindowShownProvider>,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CONTAINER_STATS_POLL_MS * 3);
    });
    expect(backend.stats).toHaveBeenCalledTimes(3);
  });

  it("auto-refreshes ContainerDashboard without overlapping slow stats calls", async () => {
    let resolvePending: ((v: ReturnType<typeof ok<DockerContainerStats>>) => void) | undefined;
    backend.stats
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolvePending = resolve;
          }),
      )
      .mockImplementationOnce(async () => ok(makeStats("22.50%")));

    render(<ContainerDashboard conn="default" container={runningContainer} snapshot={snapshot} inspectText={null} />);

    expect(backend.stats).toHaveBeenCalledTimes(1);
    // Container without volume mounts does not poll dockerVolumeSizes.
    expect(backend.volumeSizes).not.toHaveBeenCalled();
    // Slow first sample (4.5s > 3s): no overlapping second call starts while in flight.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4500);
    });
    expect(backend.stats).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolvePending!(ok(makeStats("9.00%")));
      await Promise.resolve();
    });
    expect(screen.getByText("9.00%")).toBeInTheDocument();

    // Next sample runs 3s after the previous sample completed.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CONTAINER_STATS_POLL_MS);
    });
    expect(backend.stats).toHaveBeenCalledTimes(2);
    expect(screen.getByText("22.50%")).toBeInTheDocument();
  });
});

describe("live volume disk usage polling", () => {
  const pgVolume: DockerVolume = {
    name: "shop_pgdata",
    driver: "local",
    mountpoint: "/var/lib/docker/volumes/shop_pgdata/_data",
    composeProject: "shop",
    scope: "local",
    labels: {
      "com.docker.compose.project": "shop",
      "com.docker.compose.volume": "pgdata",
    },
  };

  const cacheVolume: DockerVolume = {
    name: "shop_redis",
    driver: "local",
    mountpoint: "/var/lib/docker/volumes/shop_redis/_data",
    composeProject: "shop",
    scope: "local",
    labels: {
      "com.docker.compose.project": "shop",
      "com.docker.compose.volume": "redis",
    },
  };

  const snapshotWithVolumes: DockerSnapshot = {
    ...snapshot,
    volumes: [pgVolume, cacheVolume],
  };

  it("formats decimal byte totals like Docker CLI output", () => {
    expect(bytesToDecimalUnits(0)).toBe("0B");
    expect(bytesToDecimalUnits(512)).toBe("512B");
    expect(bytesToDecimalUnits(145_400)).toBe("145.4kB");
    expect(bytesToDecimalUnits(1_500_000_000)).toBe("1.5GB");
  });

  it("auto-refreshes VolumeDashboard disk usage every 30s while visible and pauses when hidden", async () => {
    let sample = 0;
    backend.volumeSizes.mockImplementation(async () => {
      sample += 1;
      return ok({ shop_pgdata: `${sample * 100}kB` });
    });

    const { rerender } = render(
      <ToolWindowShownProvider value={true}>
        <VolumeDashboard conn="default" volume={pgVolume} snapshot={snapshotWithVolumes} />
      </ToolWindowShownProvider>,
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(backend.volumeSizes).toHaveBeenCalledTimes(1);
    expect(backend.volumeSizes).toHaveBeenLastCalledWith({ kind: "default" });
    expect(screen.getByText("100kB")).toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(VOLUME_SIZES_POLL_MS);
    });
    expect(backend.volumeSizes).toHaveBeenCalledTimes(2);
    expect(screen.getByText("200kB")).toBeInTheDocument();

    // Pauses while hidden and resumes when visible again.
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(VOLUME_SIZES_POLL_MS * 3);
    });
    expect(backend.volumeSizes).toHaveBeenCalledTimes(2);

    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      await Promise.resolve();
    });
    expect(backend.volumeSizes).toHaveBeenCalledTimes(3);
    expect(screen.getByText("300kB")).toBeInTheDocument();

    // Stops polling when the Services tool window is closed.
    rerender(
      <ToolWindowShownProvider value={false}>
        <VolumeDashboard conn="default" volume={pgVolume} snapshot={snapshotWithVolumes} />
      </ToolWindowShownProvider>,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(VOLUME_SIZES_POLL_MS * 3);
    });
    expect(backend.volumeSizes).toHaveBeenCalledTimes(3);
  });

  it("refreshes ComposeProjectDashboard per-volume chips and summed banner disk usage every 30s", async () => {
    backend.stats.mockResolvedValue(ok(makeStats("1.00%")));
    backend.volumeSizes
      .mockResolvedValueOnce(ok({ shop_pgdata: "1.2GB", shop_redis: "300MB" }))
      .mockResolvedValueOnce(ok({ shop_pgdata: "1.5GB", shop_redis: "500MB" }));

    render(
      <ToolWindowShownProvider value={true}>
        <ComposeProjectDashboard
          conn="default"
          project="shop"
          containers={[runningContainer, stoppedContainer]}
          snapshot={snapshotWithVolumes}
        />
      </ToolWindowShownProvider>,
    );

    await act(async () => {
      await Promise.resolve();
    });
    expect(backend.volumeSizes).toHaveBeenCalledTimes(1);
    expect(screen.getByText("pgdata · local · 1.2GB")).toBeInTheDocument();
    expect(screen.getByText("redis · local · 300MB")).toBeInTheDocument();
    expect(screen.getByText("1.5GB")).toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(VOLUME_SIZES_POLL_MS);
    });
    expect(backend.volumeSizes).toHaveBeenCalledTimes(2);
    expect(screen.getByText("pgdata · local · 1.5GB")).toBeInTheDocument();
    expect(screen.getByText("redis · local · 500MB")).toBeInTheDocument();
    expect(screen.getByText("2GB")).toBeInTheDocument();
  });

  it("refreshes ContainerDashboard mounted volume sizes every 30s without overlapping slow calls", async () => {
    backend.stats.mockResolvedValue(ok(makeStats("1.00%")));
    let resolveSlow: ((v: ReturnType<typeof ok<Record<string, string>>>) => void) | undefined;
    backend.volumeSizes
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSlow = resolve;
          }),
      )
      .mockResolvedValueOnce(ok({ shop_pgdata: "256.8kB" }));

    const inspectJson = JSON.stringify([
      {
        Created: "2026-04-20T05:00:00Z",
        State: { Status: "running", Pid: 100, StartedAt: "2026-04-20T05:00:01Z" },
        HostConfig: { RestartPolicy: { Name: "no", MaximumRetryCount: 0 } },
        Config: { Entrypoint: [], Cmd: ["postgres"], Env: [], Labels: {} },
        Mounts: [
          {
            Type: "volume",
            Name: "shop_pgdata",
            Source: "/var/lib/docker/volumes/shop_pgdata/_data",
            Destination: "/var/lib/postgresql/data",
            Mode: "z",
            RW: true,
          },
          {
            Type: "bind",
            Source: "/work/shop/init.sql",
            Destination: "/docker-entrypoint-initdb.d/init.sql",
            Mode: "ro",
            RW: false,
          },
        ],
        NetworkSettings: { Ports: {}, Networks: {} },
      },
    ]);

    render(
      <ToolWindowShownProvider value={true}>
        <ContainerDashboard
          conn="default"
          container={{ ...runningContainer, mounts: ["shop_pgdata"] }}
          snapshot={snapshotWithVolumes}
          inspectText={inspectJson}
        />
      </ToolWindowShownProvider>,
    );

    expect(backend.volumeSizes).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(VOLUME_SIZES_POLL_MS * 1.5);
    });
    expect(backend.volumeSizes).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveSlow!(ok({ shop_pgdata: "145.4kB" }));
      await Promise.resolve();
    });
    expect(screen.getByText("145.4kB")).toBeInTheDocument();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(VOLUME_SIZES_POLL_MS);
    });
    expect(backend.volumeSizes).toHaveBeenCalledTimes(2);
    expect(screen.getByText("256.8kB")).toBeInTheDocument();
  });
});

describe("dev container resource limits and OOM reporting in Services", () => {
  const GB = 1024 ** 3;
  const devContainer: DockerContainer = {
    id: "dev-123456789abc",
    name: "app-devcontainer",
    image: "mcr.microsoft.com/devcontainers/base:ubuntu",
    command: "sleep infinity",
    state: "running",
    status: "Up 10 minutes",
    ports: "",
    createdAt: "2026-12-02T09:00:00Z",
    composeProject: null,
    composeService: null,
    composeWorkingDir: null,
    composeFiles: [],
    mounts: [],
    networks: [],
    labels: {
      "devcontainer.local_folder": "/Users/me/app",
      "devcontainer.config_file": "/Users/me/app/.devcontainer/devcontainer.json",
    },
  };

  it("shows CPU and memory limits next to live docker stats for a running dev container", async () => {
    backend.stats.mockResolvedValue(
      ok({
        cpuPerc: "40.00%",
        memUsage: "1.5GiB / 4GiB",
        memPerc: "37.50%",
        netIo: "1MB / 500kB",
        blockIo: "0B / 0B",
        pids: "24",
      }),
    );
    backend.devcontainerStatus.mockResolvedValue(
      ok({
        configPath: "/Users/me/app/.devcontainer/devcontainer.json",
        container: {
          id: devContainer.id,
          name: devContainer.name,
          state: "running",
          status: "Up 10 minutes",
          running: true,
        },
        limits: { cpus: 2, memoryBytes: 4 * GB, memorySwapBytes: null },
        configuredLimits: {
          cpus: 2,
          memoryBytes: 4 * GB,
          source: "devcontainerRunArgs",
          configPath: "/Users/me/app/.devcontainer/devcontainer.json",
        },
        localOverride: null,
        pendingLimitRemoval: null,
        usage: null,
        oom: null,
        hostRequirements: {
          met: true,
          configPath: "/Users/me/app/.devcontainer/devcontainer.json",
          requirements: { cpus: 2, memoryBytes: 4 * GB, storageBytes: 32 * GB },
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
      }),
    );

    const inspectJson = JSON.stringify([
      {
        Created: "2026-12-02T09:00:00Z",
        State: { Status: "running", Running: true, Pid: 42, OOMKilled: false, ExitCode: 0 },
        HostConfig: { NanoCpus: 2_000_000_000, Memory: 4 * GB, RestartPolicy: { Name: "no", MaximumRetryCount: 0 } },
        Config: { Entrypoint: [], Cmd: ["sleep", "infinity"], Env: [], Labels: devContainer.labels },
        Mounts: [],
        NetworkSettings: { Ports: {}, Networks: {} },
      },
    ]);

    render(
      <ToolWindowShownProvider value={true}>
        <ContainerDashboard
          conn="default"
          container={devContainer}
          snapshot={{ ...snapshot, containers: [devContainer] }}
          inspectText={inspectJson}
        />
      </ToolWindowShownProvider>,
    );

    await act(async () => {
      await Promise.resolve();
    });

    expect(screen.getByText("40.00%")).toBeInTheDocument();
    expect(screen.getByText("Limit: 2 CPUs")).toBeInTheDocument();
    expect(screen.getByText("1.5GiB / 4GiB (37.50%)")).toBeInTheDocument();
    expect(screen.getByText("Limit: 4 GB · devcontainer.json")).toBeInTheDocument();
    expect(screen.getByText("2 CPUs · 4 GB RAM · 32 GB storage")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Open Configuration" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Change Limits…" })).toBeInTheDocument();

    // Clicking Change Limits… opens the dialog, submits via dockerDevcontainerSetLimits, and updates the dashboard.
    const updatedStatus = {
      configPath: "/Users/me/app/.devcontainer/devcontainer.json",
      container: {
        id: devContainer.id,
        name: devContainer.name,
        state: "running",
        status: "Up 10 minutes",
        running: true,
      },
      limits: { cpus: 4, memoryBytes: 6 * GB, memorySwapBytes: 6 * GB },
      configuredLimits: {
        cpus: 2,
        memoryBytes: 4 * GB,
        source: "devcontainerRunArgs" as const,
        configPath: "/Users/me/app/.devcontainer/devcontainer.json",
      },
      localOverride: { cpus: 4, memoryBytes: 6 * GB },
      pendingLimitRemoval: null,
      usage: null,
      oom: null,
      hostRequirements: {
        met: true,
        configPath: "/Users/me/app/.devcontainer/devcontainer.json",
        requirements: { cpus: 2, memoryBytes: 4 * GB, storageBytes: 32 * GB },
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
    backend.devcontainerSetLimits.mockResolvedValue(ok(updatedStatus));
    backend.devcontainerStatus.mockResolvedValue(ok(updatedStatus));

    render(<DevContainerLimitsDialogHost />);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Change Limits…" }));
    });
    const dialog = screen.getByRole("dialog", { name: "Change Limits — app-devcontainer" });
    expect(dialog).toBeInTheDocument();
    fireEvent.change(within(dialog).getByLabelText("CPUs"), { target: { value: "4" } });
    fireEvent.change(within(dialog).getByLabelText("Memory"), { target: { value: "6 GB" } });
    await act(async () => {
      fireEvent.click(within(dialog).getByRole("button", { name: "Apply" }));
      await Promise.resolve();
    });

    expect(backend.devcontainerSetLimits).toHaveBeenCalledWith(
      { kind: "default" },
      "/Users/me/app",
      "/Users/me/app/.devcontainer/devcontainer.json",
      devContainer.id,
      4,
      6 * GB,
    );
    expect(screen.getByText("Limit: 4 CPUs")).toBeInTheDocument();
    expect(screen.getByText("Limit: 6 GB · Local override")).toBeInTheDocument();
  });

  it("exposes Change Limits… in the Services tree context menu only while the dev container is running", () => {
    const runningMenu = nodeMenu({
      conn: "default",
      node: { kind: "container", key: `container:${devContainer.id}`, container: devContainer },
    });
    const runningItem = runningMenu.find((m) => "label" in m && m.label === "Change Limits…");
    expect(runningItem).toBeDefined();
    expect(runningItem && "disabled" in runningItem ? runningItem.disabled : undefined).toBe(false);

    const stoppedMenu = nodeMenu({
      conn: "default",
      node: {
        kind: "container",
        key: `container:${devContainer.id}`,
        container: { ...devContainer, state: "exited" },
      },
    });
    const stoppedItem = stoppedMenu.find((m) => "label" in m && m.label === "Change Limits…");
    expect(stoppedItem).toBeDefined();
    expect(stoppedItem && "disabled" in stoppedItem ? stoppedItem.disabled : undefined).toBe(true);
  });

  it("reports an OOM-killed dev container in plain words with an Open Configuration button", async () => {
    const oomContainer: DockerContainer = {
      ...devContainer,
      state: "exited",
      status: "Exited (137) 1 minute ago",
    };
    backend.devcontainerStatus.mockResolvedValue(
      ok({
        configPath: "/Users/me/app/.devcontainer/devcontainer.json",
        container: {
          id: oomContainer.id,
          name: oomContainer.name,
          state: "exited",
          status: oomContainer.status,
          running: false,
        },
        limits: { cpus: 2, memoryBytes: 4 * GB, memorySwapBytes: null },
        configuredLimits: {
          cpus: 2,
          memoryBytes: 4 * GB,
          source: "devcontainerRunArgs",
          configPath: "/Users/me/app/.devcontainer/devcontainer.json",
        },
        localOverride: null,
        pendingLimitRemoval: null,
        usage: null,
        oom: {
          oomKilled: true,
          exitCode: 137,
          memoryLimitBytes: 4 * GB,
          message: "The dev container ran out of its 4 GB memory limit.",
          limitSource: "devcontainerRunArgs",
          configPath: "/Users/me/app/.devcontainer/devcontainer.json",
        },
        hostRequirements: {
          met: true,
          configPath: "/Users/me/app/.devcontainer/devcontainer.json",
          requirements: null,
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
      }),
    );

    const inspectJson = JSON.stringify([
      {
        Created: "2026-12-02T09:00:00Z",
        State: { Status: "exited", Running: false, OOMKilled: true, ExitCode: 137 },
        HostConfig: { NanoCpus: 2_000_000_000, Memory: 4 * GB, RestartPolicy: { Name: "no", MaximumRetryCount: 0 } },
        Config: { Entrypoint: [], Cmd: ["sleep", "infinity"], Env: [], Labels: devContainer.labels },
        Mounts: [],
        NetworkSettings: { Ports: {}, Networks: {} },
      },
    ]);

    render(
      <ToolWindowShownProvider value={true}>
        <ContainerDashboard
          conn="default"
          container={oomContainer}
          snapshot={{ ...snapshot, containers: [oomContainer] }}
          inspectText={inspectJson}
        />
      </ToolWindowShownProvider>,
    );

    await act(async () => {
      await Promise.resolve();
    });

    const alert = screen.getByRole("alert");
    expect(alert.textContent).toContain("The dev container ran out of its 4 GB memory limit.");
    expect(screen.getByText("OOM killed")).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Open Configuration" }).length).toBeGreaterThanOrEqual(1);
  });
});

describe("Compose Project Resource Usage 2x2 charts and synchronized table scrubbing", () => {
  it("sums running service metrics, scrubs the Services table on keyboard navigation, pauses polling, and preserves Last session", async () => {
    const apiRunning: DockerContainer = {
      ...stoppedContainer,
      state: "running",
      status: "Up 15 minutes",
    };
    const bothRunning = [runningContainer, apiRunning];
    const perIdRound: Record<string, number> = {};
    backend.stats.mockImplementation(async (_ep, id: string) => {
      const n = (perIdRound[id] ?? 0) + 1;
      perIdRound[id] = n;
      if (n === 1) {
        return ok(
          id === "db-1"
            ? {
                cpuPerc: "80.00%",
                memUsage: "200MiB / 114.3GiB",
                memPerc: "0.17%",
                netIo: "2MB / 1MB",
                blockIo: "10MB / 20MB",
                pids: "10",
              }
            : {
                cpuPerc: "20.00%",
                memUsage: "100MiB / 114.3GiB",
                memPerc: "0.09%",
                netIo: "1MB / 500kB",
                blockIo: "5MB / 10MB",
                pids: "8",
              },
        );
      }
      return ok(
        id === "db-1"
          ? {
              cpuPerc: "5.00%",
              memUsage: "210MiB / 114.3GiB",
              memPerc: "0.18%",
              netIo: "5MB / 2MB",
              blockIo: "16MB / 26MB",
              pids: "11",
            }
          : {
              cpuPerc: "15.00%",
              memUsage: "110MiB / 114.3GiB",
              memPerc: "0.09%",
              netIo: "4MB / 1.5MB",
              blockIo: "8MB / 13MB",
              pids: "9",
            },
      );
    });

    const { rerender } = render(
      <ToolWindowShownProvider value={true}>
        <ComposeProjectDashboard conn="default" project="shop" containers={bothRunning} snapshot={snapshot} />
      </ToolWindowShownProvider>,
    );

    await act(async () => {
      await Promise.resolve();
    });
    // Services table column names and order match the 2x2 Project Resource Usage charts below.
    const headers = screen.getAllByRole("columnheader").map((th) => th.textContent);
    expect(headers).toEqual(["Service", "Status", "CPU", "Memory", "Disk I/O", "Network I/O", "PIDs"]);
    const dbCells = within(screen.getByText("shop-db-1").closest("tr")!).getAllByRole("cell");
    expect(dbCells[4]!.textContent).toBe("10MB / 20MB");
    expect(dbCells[5]!.textContent).toBe("2MB / 1MB");

    expect(screen.getByText("Project Resource Usage")).toBeInTheDocument();
    expect(screen.getByText("2 running")).toBeInTheDocument();
    expect(screen.getByText("PIDs 18")).toBeInTheDocument();
    const cpuCard = screen.getByRole("group", { name: "CPU" });
    expect(within(cpuCard).getByRole("img", { name: "CPU: 100%" })).toBeInTheDocument();

    // Second tick (3s later): CPU drops to 20.0% summed (5% + 15%), PIDs rises to 20.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CONTAINER_STATS_POLL_MS);
    });
    expect(within(cpuCard).getByRole("img", { name: "CPU: 20.0%" })).toBeInTheDocument();
    expect(screen.getByText("PIDs 20")).toBeInTheDocument();
    expect(screen.getByText("5.00%")).toBeInTheDocument();

    // Scrubbing back to tick 0 (`Home`) shows the Snapshot badge and attributes 80.00% to db-1 in the Services table.
    const region = screen.getByRole("region", { name: "Container resource metrics" });
    fireEvent.keyDown(region, { key: "Home" });
    expect(screen.getByText(/^Snapshot /)).toBeInTheDocument();
    expect(screen.getByText("80.00%")).toBeInTheDocument();
    expect(within(cpuCard).getByRole("img", { name: "CPU: 100%" })).toBeInTheDocument();

    // Escape returns Services table to live stats.
    fireEvent.keyDown(region, { key: "Escape" });
    expect(screen.queryByText(/^Snapshot /)).not.toBeInTheDocument();
    expect(screen.getByText("5.00%")).toBeInTheDocument();

    // Pausing metrics stops further 3s polling.
    const callsBeforePause = backend.stats.mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "Pause metrics" }));
    expect(screen.getByText("Paused")).toBeInTheDocument();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CONTAINER_STATS_POLL_MS * 3);
    });
    expect(backend.stats).toHaveBeenCalledTimes(callsBeforePause);

    // Stopping all services preserves recorded charts with Last session badge.
    rerender(
      <ToolWindowShownProvider value={true}>
        <ComposeProjectDashboard
          conn="default"
          project="shop"
          containers={[stoppedContainer, { ...runningContainer, state: "exited", status: "Exited (0) Just now" }]}
          snapshot={snapshot}
        />
      </ToolWindowShownProvider>,
    );
    expect(screen.getByText("Last session")).toBeInTheDocument();
    expect(screen.getByRole("group", { name: "CPU" })).toBeInTheDocument();
  });
});
