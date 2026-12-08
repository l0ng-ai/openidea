import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DevContainerResourceStatus } from "@/platform/ipc";
import { provideNotificationService } from "@/workbench/contributions";
import {
  formatPendingLimitRemoval,
  parseCpuInput,
  parseMemoryInput,
  parseUsageMemoryBytes,
  resolveDevContainerLimits,
  validateLimitsDraft,
} from "@/workbench/devcontainerResources";
import {
  ChangeLimitsDialog,
  closeChangeLimitsDialog,
  DevContainerLimitsDialogHost,
  openChangeLimitsDialog,
} from "./ChangeLimitsDialog";

const MB = 1024 * 1024;
const GB = 1024 * MB;

function makeStatus(overrides: Partial<DevContainerResourceStatus> = {}): DevContainerResourceStatus {
  return {
    configPath: "/Users/me/app/.devcontainer/devcontainer.json",
    container: {
      id: "abc123def456",
      name: "app-dev",
      state: "running",
      status: "Up 10 minutes",
      running: true,
    },
    limits: { cpus: 2, memoryBytes: 4 * GB, memorySwapBytes: 4 * GB },
    configuredLimits: {
      cpus: 2,
      memoryBytes: 4 * GB,
      source: "devcontainerRunArgs",
      configPath: "/Users/me/app/.devcontainer/devcontainer.json",
    },
    localOverride: null,
    pendingLimitRemoval: null,
    usage: {
      cpuPerc: "25.00%",
      memUsage: "1.5GiB / 4GiB",
      memPerc: "37.50%",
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
        dockerOs: "Docker Desktop",
      },
      shortfalls: [],
    },
    ...overrides,
  };
}

afterEach(() => {
  closeChangeLimitsDialog();
  cleanup();
  vi.restoreAllMocks();
});

describe("dev container limit parsing and validation", () => {
  it("parses CPU, memory, and docker stats usage inputs", () => {
    expect(parseCpuInput("")).toEqual({ value: null, error: null });
    expect(parseCpuInput("2.5")).toEqual({ value: 2.5, error: null });
    expect(parseCpuInput("0").error).toContain("greater than 0");
    expect(parseCpuInput("0.001").error).toContain("at least 0.01");
    expect(parseCpuInput("abc").error).toContain("positive number");

    expect(parseMemoryInput("")).toEqual({ value: null, error: null });
    expect(parseMemoryInput("4 GB")).toEqual({ value: 4 * GB, error: null });
    expect(parseMemoryInput("512m")).toEqual({ value: 512 * MB, error: null });
    expect(parseMemoryInput("1.5 GiB")).toEqual({ value: Math.round(1.5 * GB), error: null });
    expect(parseMemoryInput("4").error).toContain("Include a memory unit");
    expect(parseMemoryInput("4 MB").error).toContain("at least 6 MB");

    expect(parseUsageMemoryBytes("512MiB / 4GiB")).toBe(512 * MB);
    expect(parseUsageMemoryBytes("1.5GiB / 8GiB")).toBe(Math.round(1.5 * GB));
    expect(parseUsageMemoryBytes("250MB / 2GB")).toBe(250_000_000);
  });

  it("refuses limits exceeding the Docker VM or below current memory usage", () => {
    const ok = validateLimitsDraft({
      cpuInput: "4",
      memoryInput: "8 GB",
      dockerVmCpus: 8,
      dockerVmMemoryBytes: 16 * GB,
      currentMemoryUsageBytes: 2 * GB,
    });
    expect(ok.valid).toBe(true);
    expect(ok.cpus).toBe(4);
    expect(ok.memoryBytes).toBe(8 * GB);

    const tooManyCpus = validateLimitsDraft({
      cpuInput: "10",
      memoryInput: "8 GB",
      dockerVmCpus: 8,
      dockerVmMemoryBytes: 16 * GB,
      currentMemoryUsageBytes: 2 * GB,
    });
    expect(tooManyCpus.valid).toBe(false);
    expect(tooManyCpus.cpuError).toContain("exceeds what the Docker VM has (8 CPUs)");

    const tooMuchMem = validateLimitsDraft({
      cpuInput: "4",
      memoryInput: "24 GB",
      dockerVmCpus: 8,
      dockerVmMemoryBytes: 16 * GB,
      currentMemoryUsageBytes: 2 * GB,
    });
    expect(tooMuchMem.valid).toBe(false);
    expect(tooMuchMem.memoryError).toContain("exceeds what the Docker VM has (16 GB)");

    const belowUsage = validateLimitsDraft({
      cpuInput: "4",
      memoryInput: "1 GB",
      dockerVmCpus: 8,
      dockerVmMemoryBytes: 16 * GB,
      currentMemoryUsageBytes: 2 * GB,
    });
    expect(belowUsage.valid).toBe(false);
    expect(belowUsage.memoryError).toContain("below the container's current usage (2 GB)");
  });

  it("reports localOverride and pendingLimitRemoval accurately", () => {
    const status = makeStatus({
      limits: { cpus: 4, memoryBytes: 8 * GB, memorySwapBytes: 8 * GB },
      localOverride: { cpus: 4, memoryBytes: 8 * GB },
      pendingLimitRemoval: null,
    });
    const resolved = resolveDevContainerLimits(status);
    expect(resolved?.hasLocalOverride).toBe(true);
    expect(resolved?.source).toBe("localOverride");
    expect(resolved?.configuredSource).toBe("devcontainerRunArgs");
    expect(resolved?.cpus).toBe(4);
    expect(resolved?.memoryBytes).toBe(8 * GB);
    expect(resolved?.configuredCpus).toBe(2);
    expect(resolved?.configuredMemoryBytes).toBe(4 * GB);

    expect(formatPendingLimitRemoval({ cpus: true, memory: true })).toContain("next Rebuild Container");
    expect(formatPendingLimitRemoval({ cpus: true, memory: false })).toContain("CPU limit removal");
    expect(formatPendingLimitRemoval({ cpus: false, memory: true })).toContain("Memory limit removal");
    expect(formatPendingLimitRemoval({ cpus: false, memory: false })).toBeNull();
  });
});

describe("ChangeLimitsDialog", () => {
  it("prefills current limits, shows Docker VM bounds, validates inline, and applies via callback", async () => {
    const onApply = vi.fn().mockResolvedValue(
      makeStatus({
        limits: { cpus: 4, memoryBytes: 8 * GB, memorySwapBytes: 8 * GB },
        localOverride: { cpus: 4, memoryBytes: 8 * GB },
      }),
    );
    const onClose = vi.fn();

    render(<ChangeLimitsDialog containerName="app-dev" status={makeStatus()} onApply={onApply} onClose={onClose} />);

    const cpuInput = screen.getByLabelText("CPUs") as HTMLInputElement;
    const memInput = screen.getByLabelText("Memory") as HTMLInputElement;
    expect(cpuInput.value).toBe("2");
    expect(memInput.value).toBe("4 GB");
    expect(screen.getByText(/Docker VM: 8 CPUs max/)).toBeInTheDocument();
    expect(screen.getByText(/Using 1\.5 GB/)).toBeInTheDocument();

    // Entering memory below current usage disables Apply and shows inline error.
    fireEvent.change(memInput, { target: { value: "1 GB" } });
    expect(screen.getByRole("alert").textContent).toContain("below the container's current usage (1.5 GB)");
    expect(screen.getByRole("button", { name: "Apply" })).toBeDisabled();

    // Entering valid values enables Apply and submits parsed numbers.
    fireEvent.change(cpuInput, { target: { value: "4" } });
    fireEvent.change(memInput, { target: { value: "8 GB" } });
    const applyBtn = screen.getByRole("button", { name: "Apply" });
    expect(applyBtn).not.toBeDisabled();

    await act(async () => {
      fireEvent.click(applyBtn);
    });

    expect(onApply).toHaveBeenCalledWith(4, 8 * GB);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("shows local override banner and lets Remove Limits revert to config defaults", async () => {
    const status = makeStatus({
      limits: { cpus: 4, memoryBytes: 8 * GB, memorySwapBytes: 8 * GB },
      localOverride: { cpus: 4, memoryBytes: 8 * GB },
    });
    const reverted = makeStatus();
    const onApply = vi.fn().mockResolvedValue(reverted);
    const onClose = vi.fn();

    render(<ChangeLimitsDialog containerName="app-dev" status={status} onApply={onApply} onClose={onClose} />);

    expect(screen.getByText("Local override")).toBeInTheDocument();
    expect(screen.getByText(/Configuration default \(devcontainer\.json\): 2 CPUs · 4 GB/)).toBeInTheDocument();

    const removeBtn = screen.getByRole("button", { name: "Remove Limits" });
    expect(removeBtn).not.toBeDisabled();

    await act(async () => {
      fireEvent.click(removeBtn);
    });

    expect(onApply).toHaveBeenCalledWith(null, null);
    expect(onClose).toHaveBeenCalledWith(reverted);
  });

  it("explains that removing a limit without config defaults takes effect on the next Rebuild Container", async () => {
    const notifySpy = vi.fn();
    provideNotificationService({ notify: notifySpy });
    const status = makeStatus({
      limits: { cpus: 2, memoryBytes: 4 * GB, memorySwapBytes: 6 * GB },
      configuredLimits: null,
      localOverride: { cpus: 2, memoryBytes: 4 * GB },
      pendingLimitRemoval: null,
    });
    const afterRemove = makeStatus({
      limits: { cpus: 2, memoryBytes: 4 * GB, memorySwapBytes: 6 * GB },
      configuredLimits: null,
      localOverride: null,
      pendingLimitRemoval: { cpus: true, memory: true },
    });
    const onApply = vi.fn().mockResolvedValue(afterRemove);
    const onClose = vi.fn();

    render(<ChangeLimitsDialog containerName="app-dev" status={status} onApply={onApply} onClose={onClose} />);

    // Clearing a field shows the rebuild notice before submitting.
    fireEvent.change(screen.getByLabelText("CPUs"), { target: { value: "" } });
    expect(screen.getByRole("status").textContent).toContain("Rebuild Container");

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Remove Limits" }));
    });

    expect(onApply).toHaveBeenCalledWith(null, null);
    expect(notifySpy).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Limit removal saved",
        body: expect.stringContaining("next Rebuild Container"),
      }),
    );
    expect(onClose).toHaveBeenCalledWith(afterRemove);

    // Reopening after removal shows the pending status and disables Remove Limits.
    cleanup();
    render(<ChangeLimitsDialog containerName="app-dev" status={afterRemove} onApply={onApply} onClose={onClose} />);
    expect(screen.getByRole("status").textContent).toContain("next Rebuild Container");
    expect(screen.getByRole("button", { name: "Remove Limits" })).toBeDisabled();
  });

  it("displays backend validation errors without closing and works through the imperative host", async () => {
    render(<DevContainerLimitsDialogHost />);

    const onApply = vi.fn().mockRejectedValueOnce(new Error("Memory limit (1 GB) is below current usage (2 GB)."));
    let resultPromise!: Promise<DevContainerResourceStatus | null>;
    act(() => {
      resultPromise = openChangeLimitsDialog({
        containerName: "app-dev",
        status: makeStatus({ usage: null }),
        onApply,
      });
    });

    expect(screen.getByRole("dialog", { name: "Change Limits — app-dev" })).toBeInTheDocument();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    });
    expect(screen.getByRole("alert").textContent).toContain("Memory limit (1 GB) is below current usage (2 GB).");
    expect(screen.getByRole("dialog", { name: "Change Limits — app-dev" })).toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    });
    expect(await resultPromise).toBeNull();
  });
});
