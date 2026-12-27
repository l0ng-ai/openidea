/**
 * Remote Host Resources store, polling, pressure thresholds and sparkline geometry.
 *
 * Background polling while the status bar pill is at rest asks `host_metrics(false)`
 * (O(1) kernel counters, no process scan) so the 60s sparklines stay warm at
 * negligible cost; opening the dashboard upgrades polling to `host_metrics(true)`
 * to attribute OpenIDEA's remote processes and top external host processes.
 */
import { create } from "zustand";
import {
  call,
  commands,
  isTauri,
  type DevContainerResourceStatus,
  type HostMetrics,
  type RemoteSession,
} from "@/platform/ipc";
import { useRemote } from "@/platform/remote";
import { formatBytes, formatMs, formatPercent, formatSize } from "@/features/perf/format";
import {
  CPU_DANGER_PERCENT,
  CPU_WARN_PERCENT,
  diskPressureLevel,
  diskUsedBytes,
  diskUsedPercent,
  maxLevel,
  MEM_DANGER_PERCENT,
  MEM_WARN_PERCENT,
  memoryPercent,
  sparklineGeometry,
  thresholdLevel,
  type PressureLevel,
} from "@/features/perf/resources";
import {
  formatCompactCpuLimit,
  formatCompactMemoryLimit,
  formatCpuLimit,
  formatMemoryLimit,
  limitSourceLabel,
  resolveDevContainerLimits,
} from "@/workbench/devcontainerResources";

export { diskUsedBytes, diskUsedPercent, memoryPercent, sparklineGeometry, type PressureLevel };

export const REMOTE_METRICS_POLL_MS = 3000;
export const REMOTE_DASHBOARD_POLL_MS = 2000;
export const MAX_RESOURCE_SAMPLES = 30;

const KB = 1024;
const MB = KB * 1024;

export const RTT_WARN_MS = 250;
export const RTT_DANGER_MS = 500;
export const NET_SATURATED_BPS = 25 * MB;
export const DISK_IO_SATURATED_BPS = 50 * MB;

export interface ResourceSample {
  cpuPercent: number | null;
  memoryPercent: number | null;
  netBytesPerSec: number | null;
  diskBytesPerSec: number | null;
  rttMs: number | null;
}

export interface ResourcePressure {
  level: PressureLevel;
  cpuLevel: PressureLevel;
  memoryLevel: PressureLevel;
  diskLevel: PressureLevel;
  rttLevel: PressureLevel;
  /** Show network indicator in the compact pill when throughput or RTT is elevated. */
  netSaturated: boolean;
  /** Show disk indicator in the compact pill when disk I/O or capacity is elevated. */
  diskSaturated: boolean;
}

export interface RemoteResourcesState {
  metrics: HostMetrics | null;
  devContainerResources: DevContainerResourceStatus | null;
  rttMs: number | null;
  history: ResourceSample[];
  popupOpen: boolean;
  error: string | null;
}

const INITIAL_STATE: RemoteResourcesState = {
  metrics: null,
  devContainerResources: null,
  rttMs: null,
  history: [],
  popupOpen: false,
  error: null,
};

export const useRemoteResources = create<RemoteResourcesState>(() => ({ ...INITIAL_STATE }));

export function canMonitorRemoteHost(session: Pick<RemoteSession, "commands" | "target"> | null | undefined): boolean {
  return Boolean(session && (session.commands.includes("host_metrics") || session.target.kind === "devContainer"));
}

function sessionIdentity(session: RemoteSession | null): string | null {
  if (!session || !canMonitorRemoteHost(session)) return null;
  return `${JSON.stringify(session.target)}:${session.host}:${session.root}`;
}

let sessionEpoch = 0;
let activeIdentity: string | null = sessionIdentity(useRemote.getState().session);
let inFlightLight = false;
let inFlightDetailed = false;
let lastContainerPollAt = -Infinity;

/** Resets state and invalidates in-flight RPCs whenever the window switches or leaves a remote host. */
export function syncRemoteResourcesSession(session: RemoteSession | null = useRemote.getState().session): void {
  const next = sessionIdentity(session);
  if (next === activeIdentity) return;
  activeIdentity = next;
  sessionEpoch += 1;
  inFlightLight = false;
  inFlightDetailed = false;
  lastContainerPollAt = -Infinity;
  useRemoteResources.setState({ ...INITIAL_STATE });
}

useRemote.subscribe((state) => syncRemoteResourcesSession(state.session));

function sumRates(a: number | null | undefined, b: number | null | undefined): number | null {
  if (a == null && b == null) return null;
  return (a ?? 0) + (b ?? 0);
}

/** Formats transfer rate: `0 B/s`, `48 KB/s`, `12.4 MB/s`, `1.2 GB/s`. */
export function formatRate(bytesPerSec: number | null | undefined): string {
  if (bytesPerSec == null || !Number.isFinite(bytesPerSec) || bytesPerSec < 0) return "–";
  if (bytesPerSec < 1) return "0 B/s";
  return `${formatSize(bytesPerSec)}/s`;
}

export function summarizePressure(m: HostMetrics | null, rttMs: number | null): ResourcePressure {
  const cpuLevel = thresholdLevel(m?.cpuPercent ?? null, CPU_WARN_PERCENT, CPU_DANGER_PERCENT);
  const memPct = memoryPercent(m);
  const memoryLevel = thresholdLevel(memPct, MEM_WARN_PERCENT, MEM_DANGER_PERCENT);
  const diskLevel = diskPressureLevel(m);
  const rttLevel = thresholdLevel(rttMs, RTT_WARN_MS, RTT_DANGER_MS);

  const netTotal = sumRates(m?.netRxBytesPerSec, m?.netTxBytesPerSec);
  const diskIoTotal = sumRates(m?.diskReadBytesPerSec, m?.diskWriteBytesPerSec);

  return {
    level: maxLevel(cpuLevel, memoryLevel, diskLevel, rttLevel),
    cpuLevel,
    memoryLevel,
    diskLevel,
    rttLevel,
    netSaturated: (netTotal != null && netTotal >= NET_SATURATED_BPS) || rttLevel !== "normal",
    diskSaturated: (diskIoTotal != null && diskIoTotal >= DISK_IO_SATURATED_BPS) || diskLevel !== "normal",
  };
}

/** Compact status bar text beside the 2-bar micro-meter: `24% · 6.2G`, or with dev container limits `24% / 2 CPU · 1.2G / 4G`. */
export function compactResourceText(m: HostMetrics | null, devContainer?: DevContainerResourceStatus | null): string {
  const cpuUsage =
    m?.cpuPercent != null
      ? formatPercent(m.cpuPercent)
      : devContainer?.usage?.cpuPerc
        ? devContainer.usage.cpuPerc.trim()
        : "–";
  const memUsed =
    m?.memoryUsedBytes != null
      ? formatBytes(m.memoryUsedBytes)
      : devContainer?.usage?.memUsage
        ? devContainer.usage.memUsage.split("/")[0]?.trim() || "–"
        : "–";

  if (!devContainer) {
    return `${cpuUsage} · ${memUsed}`;
  }
  const limits = resolveDevContainerLimits(devContainer);
  const cpuCap = formatCompactCpuLimit(limits?.cpus);
  const memCapBytes = limits?.memoryBytes ?? limits?.dockerVmMemoryBytes ?? m?.memoryTotalBytes ?? null;
  const memCap = formatCompactMemoryLimit(memCapBytes);
  const cpuPart = cpuCap ? `${cpuUsage} / ${cpuCap}` : cpuUsage;
  const memPart = memCap ? `${memUsed} / ${memCap}` : memUsed;
  return `${cpuPart} · ${memPart}`;
}

/** Status bar tooltip summarizing all four subsystems, dev container limits and RTT. */
export function resourceTooltip(
  m: HostMetrics | null,
  rttMs: number | null,
  devContainer?: DevContainerResourceStatus | null,
): string {
  if (!m && !devContainer) return "Remote host resources";
  const limits = resolveDevContainerLimits(devContainer);
  const cpuCapText = formatCpuLimit(limits?.cpus);
  const vmCpuText = formatCpuLimit(limits?.dockerVmCpus);
  const cpuVal = m?.cpuPercent != null ? formatPercent(m.cpuPercent) : devContainer?.usage?.cpuPerc?.trim() || "–";
  const cpuPart = cpuCapText
    ? `CPU ${cpuVal} (limit ${cpuCapText})`
    : vmCpuText && devContainer
      ? `CPU ${cpuVal} (Docker VM: ${vmCpuText})`
      : `CPU ${cpuVal}`;

  const memCapBytes = limits?.memoryBytes ?? m?.memoryTotalBytes ?? limits?.dockerVmMemoryBytes ?? null;
  const memLimitText = formatMemoryLimit(memCapBytes);
  const sourceLabel = limits ? limitSourceLabel(limits.source, limits.configPath) : null;
  const memPart =
    m?.memoryUsedBytes != null && m.memoryTotalBytes != null
      ? `Memory ${formatSize(m.memoryUsedBytes)} / ${formatSize(m.memoryTotalBytes)}${devContainer && sourceLabel ? ` (${sourceLabel})` : ""}`
      : devContainer?.usage?.memUsage
        ? `Memory ${devContainer.usage.memUsage}${sourceLabel ? ` (${sourceLabel})` : ""}`
        : memLimitText
          ? `Memory limit ${memLimitText}${sourceLabel ? ` (${sourceLabel})` : ""}`
          : `Memory ${formatSize(m?.memoryUsedBytes)}`;

  const parts = [cpuPart, memPart];
  if (m) {
    const netTotal = sumRates(m.netRxBytesPerSec, m.netTxBytesPerSec);
    if (netTotal != null) {
      parts.push(`Net ↓ ${formatRate(m.netRxBytesPerSec)} ↑ ${formatRate(m.netTxBytesPerSec)}`);
    }
    const diskUsed = diskUsedBytes(m);
    if (diskUsed != null && m.diskTotalBytes != null) {
      parts.push(
        `Disk ${formatSize(diskUsed)} / ${formatSize(m.diskTotalBytes)} (${formatSize(m.diskAvailableBytes)} free)`,
      );
    } else if (m.diskAvailableBytes != null) {
      parts.push(`Disk ${formatSize(m.diskAvailableBytes)} free`);
    }
  }
  if (rttMs != null) {
    parts.push(`RTT ${formatMs(rttMs)}`);
  }
  return parts.join(" · ");
}

export async function refreshRemoteResources(includeProcesses: boolean): Promise<void> {
  if (!isTauri()) return;
  const { session, lost } = useRemote.getState();
  syncRemoteResourcesSession(session);
  if (!session || lost !== null || !canMonitorRemoteHost(session)) return;
  if (includeProcesses ? inFlightDetailed : inFlightLight || inFlightDetailed) return;

  const epoch = sessionEpoch;
  if (includeProcesses) inFlightDetailed = true;
  else inFlightLight = true;

  const hasHostMetrics = session.commands.includes("host_metrics");
  const isDevContainer =
    session.target.kind === "devContainer" && typeof commands.remoteDevcontainerResources === "function";
  const t0 = performance.now();
  const pollContainer = isDevContainer && (includeProcesses || t0 - lastContainerPollAt >= 15_000);
  if (pollContainer) lastContainerPollAt = t0;
  try {
    const [sample, devContainerResources] = await Promise.all([
      hasHostMetrics
        ? call(commands.hostMetrics(includeProcesses)).then((fresh) => ({ fresh, rttMs: performance.now() - t0 }))
        : Promise.resolve(null),
      pollContainer ? call(commands.remoteDevcontainerResources()).catch(() => null) : Promise.resolve(null),
    ]);
    const fresh = sample?.fresh;
    const rttMs = sample?.rttMs ?? null;
    if (epoch !== sessionEpoch || useRemote.getState().lost !== null) return;

    useRemoteResources.setState((prev) => {
      if (!fresh) {
        return {
          devContainerResources: devContainerResources ?? prev.devContainerResources,
          error: null,
        };
      }
      // Preserve previously fetched process breakdown across light background ticks so
      // reopening the dashboard renders without an empty-list flash.
      const merged: HostMetrics = includeProcesses
        ? fresh
        : {
            ...fresh,
            processes: prev.metrics?.processes ?? [],
            externalProcesses: prev.metrics?.externalProcesses ?? [],
          };
      const sample: ResourceSample = {
        cpuPercent: fresh.cpuPercent,
        memoryPercent: memoryPercent(fresh),
        netBytesPerSec: sumRates(fresh.netRxBytesPerSec, fresh.netTxBytesPerSec),
        diskBytesPerSec: sumRates(fresh.diskReadBytesPerSec, fresh.diskWriteBytesPerSec),
        rttMs,
      };
      const history = [...prev.history.slice(-(MAX_RESOURCE_SAMPLES - 1)), sample];
      return {
        metrics: merged,
        devContainerResources: isDevContainer ? (devContainerResources ?? prev.devContainerResources) : null,
        rttMs,
        history,
        error: null,
      };
    });
  } catch (e) {
    if (epoch !== sessionEpoch) return;
    useRemoteResources.setState({ error: e instanceof Error ? e.message : String(e) });
  } finally {
    if (epoch === sessionEpoch) {
      if (includeProcesses) inFlightDetailed = false;
      else inFlightLight = false;
    }
  }
}

export async function endRemoteProcess(pid: number): Promise<void> {
  const epoch = sessionEpoch;
  try {
    await call(commands.hostEndProcess(pid));
    if (epoch !== sessionEpoch) return;
    await refreshRemoteResources(true);
  } catch (e) {
    if (epoch !== sessionEpoch) return;
    useRemoteResources.setState({ error: e instanceof Error ? e.message : String(e) });
  }
}

export const REMOTE_RESOURCES_WIDGET = {
  id: "remote.resources",
  title: "Remote Host Resources",
  defaultVisible: true,
} as const;
