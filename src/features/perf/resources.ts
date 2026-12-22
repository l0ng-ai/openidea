/**
 * Local host resource metrics helpers, pressure thresholds, tooltip formatting
 * and shared sparkline SVG path geometry.
 */
import { tx } from "@/platform/i18n";
import type { HostMetrics } from "@/platform/ipc";
import { formatPercent, formatSize } from "./format";
import { indicatorTooltip, type MemorySummary } from "./memory";

const GB = 1024 * 1024 * 1024;

export const MAX_LOCAL_RESOURCE_SAMPLES = 30;

export const CPU_WARN_PERCENT = 85;
export const CPU_DANGER_PERCENT = 95;
export const MEM_WARN_PERCENT = 85;
export const MEM_DANGER_PERCENT = 92;
export const DISK_WARN_PERCENT = 88;
export const DISK_DANGER_PERCENT = 95;
export const DISK_WARN_FREE_BYTES = 3 * GB;
export const DISK_DANGER_FREE_BYTES = 1 * GB;

export type PressureLevel = "normal" | "warn" | "danger";

export interface LocalResourceSample {
  cpuPercent: number | null;
  memoryPercent: number | null;
}

export interface LocalResourcePressure {
  level: PressureLevel;
  cpuLevel: PressureLevel;
  memoryLevel: PressureLevel;
  diskLevel: PressureLevel;
  diskSaturated: boolean;
}

export interface SparklinePaths {
  line: string;
  area: string;
}

export function memoryPercent(
  m: Pick<HostMetrics, "memoryUsedBytes" | "memoryTotalBytes"> | null | undefined,
): number | null {
  if (!m || m.memoryUsedBytes == null || m.memoryTotalBytes == null || m.memoryTotalBytes <= 0) return null;
  return Math.min(100, Math.max(0, (m.memoryUsedBytes / m.memoryTotalBytes) * 100));
}

export function diskUsedBytes(
  m: Pick<HostMetrics, "diskAvailableBytes" | "diskTotalBytes"> | null | undefined,
): number | null {
  if (!m || m.diskAvailableBytes == null || m.diskTotalBytes == null || m.diskTotalBytes <= 0) return null;
  return Math.max(0, m.diskTotalBytes - m.diskAvailableBytes);
}

export function diskUsedPercent(
  m: Pick<HostMetrics, "diskAvailableBytes" | "diskTotalBytes"> | null | undefined,
): number | null {
  const used = diskUsedBytes(m);
  if (used == null || m?.diskTotalBytes == null || m.diskTotalBytes <= 0) return null;
  return Math.min(100, Math.max(0, (used / m.diskTotalBytes) * 100));
}

export function maxLevel(...levels: PressureLevel[]): PressureLevel {
  if (levels.includes("danger")) return "danger";
  if (levels.includes("warn")) return "warn";
  return "normal";
}

export function thresholdLevel(value: number | null, warn: number, danger: number): PressureLevel {
  if (value == null || !Number.isFinite(value)) return "normal";
  if (value >= danger) return "danger";
  if (value >= warn) return "warn";
  return "normal";
}

export function diskPressureLevel(
  m: Pick<HostMetrics, "diskAvailableBytes" | "diskTotalBytes"> | null | undefined,
): PressureLevel {
  const diskPct = diskUsedPercent(m);
  const avail = m?.diskAvailableBytes ?? null;
  const freeLevel: PressureLevel =
    avail == null
      ? "normal"
      : avail <= DISK_DANGER_FREE_BYTES
        ? "danger"
        : avail <= DISK_WARN_FREE_BYTES
          ? "warn"
          : "normal";
  return maxLevel(thresholdLevel(diskPct, DISK_WARN_PERCENT, DISK_DANGER_PERCENT), freeLevel);
}

export function summarizeLocalPressure(host: HostMetrics | null | undefined): LocalResourcePressure {
  const cpuLevel = thresholdLevel(host?.cpuPercent ?? null, CPU_WARN_PERCENT, CPU_DANGER_PERCENT);
  const memoryLevel = thresholdLevel(memoryPercent(host), MEM_WARN_PERCENT, MEM_DANGER_PERCENT);
  const diskLevel = diskPressureLevel(host);
  return {
    level: maxLevel(cpuLevel, memoryLevel, diskLevel),
    cpuLevel,
    memoryLevel,
    diskLevel,
    diskSaturated: diskLevel !== "normal",
  };
}

export function hasHostResourceData(host: HostMetrics | null | undefined): boolean {
  return Boolean(
    host &&
    (host.cpuCores > 0 ||
      host.cpuPercent != null ||
      host.memoryUsedBytes != null ||
      (host.diskAvailableBytes != null && host.diskTotalBytes != null)),
  );
}

/** Status bar tooltip combining OpenIDEA's process breakdown with local machine headroom. */
export function localResourceTooltip(summary: MemorySummary, host: HostMetrics | null | undefined): string {
  const parts = [indicatorTooltip(summary)];
  if (!host) return parts[0]!;
  if (host.cpuPercent != null) parts.push(`CPU ${formatPercent(host.cpuPercent)}`);
  if (host.memoryUsedBytes != null && host.memoryTotalBytes != null) {
    const used = formatSize(host.memoryUsedBytes);
    const total = formatSize(host.memoryTotalBytes);
    parts.push(tx`Memory ${used} / ${total}`);
  }
  const diskUsed = diskUsedBytes(host);
  const free = formatSize(host.diskAvailableBytes);
  if (diskUsed != null && host.diskTotalBytes != null) {
    const used = formatSize(diskUsed);
    const total = formatSize(host.diskTotalBytes);
    parts.push(tx`Disk ${used} / ${total} (${free} free)`);
  } else if (host.diskAvailableBytes != null) {
    parts.push(tx`Disk ${free} free`);
  }
  return parts.join(" · ");
}

/**
 * Builds SVG `d` paths (`line` and filled `area`) across `width × height`.
 * `fixedMax` pins the top of percentage charts to `100`; throughput charts omit
 * `fixedMax` and pass `minCeiling` so idle keepalive bytes stay flat along the baseline.
 */
export function sparklineGeometry(
  values: ReadonlyArray<number | null>,
  width: number,
  height: number,
  options: { fixedMax?: number; minCeiling?: number } = {},
): SparklinePaths | null {
  const known = values.map((v, i) => (v != null && Number.isFinite(v) && v >= 0 ? { i, v } : null)).filter(Boolean) as {
    i: number;
    v: number;
  }[];
  if (!known.length || width <= 0 || height <= 2) return null;

  const peak = known.reduce((acc, p) => Math.max(acc, p.v), 0);
  const ceiling = options.fixedMax ?? Math.max(peak, options.minCeiling ?? 1);
  const pad = 1.5;
  const usableH = height - pad * 2;
  const slots = Math.max(values.length - 1, 1);

  const coords =
    known.length === 1
      ? [
          { x: 0, y: pad + usableH * (1 - Math.min(1, known[0]!.v / ceiling)) },
          { x: width, y: pad + usableH * (1 - Math.min(1, known[0]!.v / ceiling)) },
        ]
      : known.map(({ i, v }) => ({
          x: values.length <= 1 ? width : (i / slots) * width,
          y: pad + usableH * (1 - Math.min(1, v / ceiling)),
        }));

  const fmt = (n: number) => Number(n.toFixed(1));
  const line = coords.map((p, idx) => `${idx === 0 ? "M" : "L"}${fmt(p.x)},${fmt(p.y)}`).join(" ");
  const first = coords[0]!;
  const last = coords[coords.length - 1]!;
  const area = `${line} L${fmt(last.x)},${fmt(height)} L${fmt(first.x)},${fmt(height)} Z`;
  return { line, area };
}
