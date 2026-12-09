/**
 * Shared dev container resource limit formatting, read-only config links, and
 * extensible limit-action helpers used by Services › Docker › Dev Containers,
 * the remote window's status bar resources widget, and OOM disconnect reporting.
 */
import { tx } from "@/platform/i18n";
import {
  call,
  commands,
  type DevContainerResourceStatus,
  type PendingLimitRemoval,
  type ResourceLimitSource,
} from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { useRemote } from "@/platform/remote";
import { editorService, notifications } from "@/workbench/contributions";

const KIB = 1024;
const MIB = KIB * 1024;
const GIB = MIB * 1024;
const TIB = GIB * 1024;

export const MIN_CPU_LIMIT = 0.01;
export const MIN_MEMORY_LIMIT_BYTES = 6 * MIB;

function trimNumber(value: number, maxDecimals = 2): string {
  const factor = 10 ** maxDecimals;
  const rounded = Math.round(value * factor) / factor;
  if (Math.abs(rounded - Math.round(rounded)) < 1e-6) return String(Math.round(rounded));
  return rounded.toFixed(maxDecimals).replace(/\.?0+$/, "");
}

/** Human-readable CPU limit (`1 CPU`, `2 CPUs`, `2.5 CPUs`). */
export function formatCpuLimit(cpus: number | null | undefined): string | null {
  if (cpus == null || !Number.isFinite(cpus) || cpus <= 0) return null;
  const text = trimNumber(cpus, 2);
  return Math.abs(cpus - 1) < 1e-6 ? `${text} CPU` : `${text} CPUs`;
}

/** Compact CPU limit for the status bar pill (`2 CPU`, `2.5 CPU`). */
export function formatCompactCpuLimit(cpus: number | null | undefined): string | null {
  if (cpus == null || !Number.isFinite(cpus) || cpus <= 0) return null;
  return `${trimNumber(cpus, 1)} CPU`;
}

/** Plain-language memory limit matching Docker / devcontainer units (`4 GB`, `1.5 GB`, `512 MB`). */
export function formatMemoryLimit(bytes: number | null | undefined): string | null {
  if (bytes == null || !Number.isFinite(bytes) || bytes <= 0) return null;
  if (bytes >= TIB) return `${trimNumber(bytes / TIB, 1)} TB`;
  if (bytes >= GIB) return `${trimNumber(bytes / GIB, 1)} GB`;
  if (bytes >= MIB) return `${trimNumber(bytes / MIB, 1)} MB`;
  if (bytes >= KIB) return `${trimNumber(bytes / KIB, 1)} KB`;
  return `${Math.round(bytes)} B`;
}

/** Compact memory limit for the status bar pill (`4G`, `512M`). */
export function formatCompactMemoryLimit(bytes: number | null | undefined): string | null {
  if (bytes == null || !Number.isFinite(bytes) || bytes <= 0) return null;
  if (bytes >= TIB) return `${trimNumber(bytes / TIB, 1)}T`;
  if (bytes >= GIB) return `${trimNumber(bytes / GIB, 1)}G`;
  if (bytes >= MIB) return `${trimNumber(bytes / MIB, 0)}M`;
  if (bytes >= KIB) return `${trimNumber(bytes / KIB, 0)}K`;
  return `${Math.round(bytes)}B`;
}

function basename(path: string | null | undefined): string | null {
  if (!path) return null;
  const clean = path.replace(/\\/g, "/").replace(/\/+$/, "");
  const name = clean.split("/").pop();
  return name || null;
}

/** Short label naming where a container's resource limits come from. */
export function limitSourceLabel(
  source: ResourceLimitSource | null | undefined,
  configPath?: string | null,
): string | null {
  switch (source) {
    case "localOverride":
      return tx("Local override");
    case "devcontainerRunArgs":
      return basename(configPath) ?? "devcontainer.json";
    case "composeDeployLimits":
      return basename(configPath) ?? "Docker Compose";
    case "dockerVm":
      return tx("Docker VM");
    default:
      return null;
  }
}

export interface EffectiveDevContainerLimits {
  /** Container-level CPU limit (`HostConfig`, local override, or configured), `null` when uncapped. */
  cpus: number | null;
  /** Container-level memory limit in bytes (`HostConfig`, local override, or configured), `null` when uncapped. */
  memoryBytes: number | null;
  /** Docker VM CPU ceiling when known. */
  dockerVmCpus: number | null;
  /** Docker VM memory ceiling in bytes when known. */
  dockerVmMemoryBytes: number | null;
  /** Whether a per-machine IDE local override is currently active. */
  hasLocalOverride: boolean;
  /** Configured default CPU limit from `devcontainer.json` / Compose, if any. */
  configuredCpus: number | null;
  /** Configured default memory limit from `devcontainer.json` / Compose, if any. */
  configuredMemoryBytes: number | null;
  /** Applied limits that are no longer wanted and will clear on the next Rebuild Container. */
  pendingLimitRemoval: PendingLimitRemoval | null;
  /** Where the effective limit comes from (`localOverride`, `devcontainer.json`, Compose, or Docker VM). */
  source: ResourceLimitSource;
  /** Where the underlying config default comes from (`devcontainer.json`, Compose, or none). */
  configuredSource: ResourceLimitSource;
  /** Local config file path (`devcontainer.json` or Compose file) to open when clicked. */
  configPath: string | null;
}

/** Resolves effective container limits alongside local override, configured source, pending removals, & Docker VM ceilings. */
export function resolveDevContainerLimits(
  status: DevContainerResourceStatus | null | undefined,
): EffectiveDevContainerLimits | null {
  if (!status) return null;
  const configured = status.configuredLimits;
  const local = status.localOverride;
  const hasLocalOverride = Boolean(local && (local.cpus != null || local.memoryBytes != null));
  const configuredCpus = configured?.cpus ?? null;
  const configuredMemoryBytes = configured?.memoryBytes ?? null;
  const hasConfigured = configuredCpus != null || configuredMemoryBytes != null;
  const configuredSource: ResourceLimitSource = hasConfigured ? (configured?.source ?? "none") : "none";
  const running = status.container?.running === true;

  const cpus = status.limits.cpus ?? (running ? null : (local?.cpus ?? configuredCpus)) ?? null;
  const memoryBytes =
    status.limits.memoryBytes ?? (running ? null : (local?.memoryBytes ?? configuredMemoryBytes)) ?? null;
  const dockerVmCpus = status.hostRequirements.environment.dockerCpus ?? null;
  const dockerVmMemoryBytes = status.hostRequirements.environment.dockerMemoryBytes ?? null;
  const pending = status.pendingLimitRemoval ?? null;
  const pendingLimitRemoval = pending && (pending.cpus || pending.memory) ? pending : null;

  const source: ResourceLimitSource = hasLocalOverride
    ? "localOverride"
    : hasConfigured && (!running || (configuredCpus === cpus && configuredMemoryBytes === memoryBytes))
      ? configuredSource
      : dockerVmCpus != null || dockerVmMemoryBytes != null
        ? "dockerVm"
        : "none";
  const configPath = status.configuredLimits?.configPath ?? status.configPath ?? null;
  return {
    cpus,
    memoryBytes,
    dockerVmCpus,
    dockerVmMemoryBytes,
    hasLocalOverride,
    configuredCpus,
    configuredMemoryBytes,
    pendingLimitRemoval,
    source,
    configuredSource,
    configPath,
  };
}

/** Plain-language note when applied container limits are no longer wanted and need Rebuild Container to clear. */
export function formatPendingLimitRemoval(pending: PendingLimitRemoval | null | undefined): string | null {
  if (!pending || (!pending.cpus && !pending.memory)) return null;
  if (pending.cpus && pending.memory) {
    return tx("CPU and memory limit removal will take effect on the next Rebuild Container.");
  }
  if (pending.cpus) {
    return tx("CPU limit removal will take effect on the next Rebuild Container.");
  }
  return tx("Memory limit removal will take effect on the next Rebuild Container.");
}

/** Formats a numeric CPU limit for prefilling an editable input (`2`, `2.5`, or `""`). */
export function formatCpuInputValue(cpus: number | null | undefined): string {
  if (cpus == null || !Number.isFinite(cpus) || cpus <= 0) return "";
  return trimNumber(cpus, 2);
}

/** Formats a byte memory limit for prefilling an editable input (`4 GB`, `512 MB`, or `""`). */
export function formatMemoryInputValue(bytes: number | null | undefined): string {
  return formatMemoryLimit(bytes) ?? "";
}

/** Parses the left-hand current memory usage from `docker stats` (e.g. `"512MiB / 4GiB"`). */
export function parseUsageMemoryBytes(memUsage: string | null | undefined): number | null {
  if (!memUsage) return null;
  const left = memUsage.split("/")[0]?.trim();
  if (!left) return null;
  const m = /^([0-9]+(?:\.[0-9]+)?)\s*([A-Za-z]+)?$/.exec(left);
  if (!m) return null;
  const num = Number.parseFloat(m[1]!);
  if (!Number.isFinite(num) || num < 0) return null;
  const unit = m[2] ?? "B";
  const multipliers: Record<string, number> = {
    B: 1,
    KiB: KIB,
    MiB: MIB,
    GiB: GIB,
    TiB: TIB,
    kB: 1000,
    KB: 1000,
    MB: 1000 ** 2,
    GB: 1000 ** 3,
    TB: 1000 ** 4,
  };
  const mult = multipliers[unit];
  return mult ? Math.round(num * mult) : null;
}

/** Parses user-entered CPU input (blank = unset / revert to default). */
export function parseCpuInput(raw: string): { value: number | null; error: string | null } {
  const trimmed = raw.trim();
  if (!trimmed) return { value: null, error: null };
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(trimmed)) {
    return { value: null, error: tx("Enter a positive number of CPUs (for example 2 or 2.5).") };
  }
  const value = Number.parseFloat(trimmed);
  if (!Number.isFinite(value) || value <= 0) {
    return { value: null, error: tx("CPU limit must be greater than 0.") };
  }
  if (value < MIN_CPU_LIMIT) {
    return { value: null, error: tx("CPU limit must be at least 0.01 CPUs.") };
  }
  return { value, error: null };
}

/** Parses user-entered memory input like `"4 GB"`, `"512m"`, `"2048 MB"`, `"1.5 GiB"` (blank = unset). */
export function parseMemoryInput(raw: string): { value: number | null; error: string | null } {
  const trimmed = raw.trim();
  if (!trimmed) return { value: null, error: null };
  const m = /^([+-]?(?:\d+\.?\d*|\.\d+))\s*([a-zA-Z]+)?$/.exec(trimmed);
  if (!m) {
    return { value: null, error: tx("Enter memory with a unit, such as 4 GB or 512 MB.") };
  }
  const num = Number.parseFloat(m[1]!);
  if (!Number.isFinite(num) || num <= 0) {
    return { value: null, error: tx("Memory limit must be greater than 0.") };
  }
  const unit = (m[2] ?? "").toLowerCase();
  if (!unit) {
    return { value: null, error: tx("Include a memory unit, such as MB or GB (for example 4 GB).") };
  }
  const multipliers: Record<string, number> = {
    b: 1,
    k: KIB,
    kb: KIB,
    kib: KIB,
    m: MIB,
    mb: MIB,
    mib: MIB,
    g: GIB,
    gb: GIB,
    gib: GIB,
    t: TIB,
    tb: TIB,
    tib: TIB,
  };
  const mult = multipliers[unit];
  if (!mult) {
    return { value: null, error: tx("Use a memory unit like MB, GB, MiB or GiB (for example 4 GB).") };
  }
  const bytes = Math.round(num * mult);
  if (!Number.isFinite(bytes) || bytes < MIN_MEMORY_LIMIT_BYTES) {
    return { value: null, error: tx("Memory limit must be at least 6 MB.") };
  }
  return { value: bytes, error: null };
}

export interface ValidatedLimitsDraft {
  cpus: number | null;
  memoryBytes: number | null;
  cpuError: string | null;
  memoryError: string | null;
  valid: boolean;
}

/** Validates CPU and memory dialog inputs against Docker VM bounds and current live memory usage. */
export function validateLimitsDraft(input: {
  cpuInput: string;
  memoryInput: string;
  dockerVmCpus?: number | null;
  dockerVmMemoryBytes?: number | null;
  currentMemoryUsageBytes?: number | null;
}): ValidatedLimitsDraft {
  const cpuParsed = parseCpuInput(input.cpuInput);
  const memParsed = parseMemoryInput(input.memoryInput);

  let cpuError = cpuParsed.error;
  if (!cpuError && cpuParsed.value != null && input.dockerVmCpus != null && cpuParsed.value > input.dockerVmCpus) {
    const req = formatCpuLimit(cpuParsed.value) ?? String(cpuParsed.value);
    const max = formatCpuLimit(input.dockerVmCpus) ?? String(input.dockerVmCpus);
    cpuError = tx`CPU limit (${req}) exceeds what the Docker VM has (${max}).`;
  }

  let memoryError = memParsed.error;
  if (
    !memoryError &&
    memParsed.value != null &&
    input.dockerVmMemoryBytes != null &&
    memParsed.value > input.dockerVmMemoryBytes
  ) {
    const req = formatMemoryLimit(memParsed.value) ?? String(memParsed.value);
    const max = formatMemoryLimit(input.dockerVmMemoryBytes) ?? String(input.dockerVmMemoryBytes);
    memoryError = tx`Memory limit (${req}) exceeds what the Docker VM has (${max}).`;
  }
  if (
    !memoryError &&
    memParsed.value != null &&
    input.currentMemoryUsageBytes != null &&
    memParsed.value < input.currentMemoryUsageBytes
  ) {
    const req = formatMemoryLimit(memParsed.value) ?? String(memParsed.value);
    const used = formatMemoryLimit(input.currentMemoryUsageBytes) ?? String(input.currentMemoryUsageBytes);
    memoryError = tx`Memory limit (${req}) is below the container's current usage (${used}).`;
  }

  return {
    cpus: cpuParsed.value,
    memoryBytes: memParsed.value,
    cpuError,
    memoryError,
    valid: cpuError === null && memoryError === null,
  };
}

/** Plain-language OOM summary for UI surfaces that inspect container state directly. */
export function formatOomSummary(memoryLimitBytes: number | null | undefined): string {
  const limit = formatMemoryLimit(memoryLimitBytes);
  if (limit) return tx`The dev container ran out of its ${limit} memory limit.`;
  return tx("The dev container ran out of memory (killed by the OOM killer, exit 137).");
}

function normalizeSlash(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+$/, "");
}

/**
 * Opens a dev container's configuration file (`devcontainer.json` or Compose file) in the editor.
 * Inside a connected dev container window, maps paths under the bind-mounted local folder into the
 * container workspace; when disconnected or outside the open project, opens it in a local window.
 */
export async function openDevContainerConfig(configPath: string, localFolder?: string | null): Promise<void> {
  const trimmed = configPath.trim();
  if (!trimmed) return;
  const remote = useRemote.getState();
  const normConfig = normalizeSlash(trimmed);

  if (remote.session?.target.kind === "devContainer") {
    const folder = normalizeSlash(localFolder || remote.session.target.folder);
    if (!remote.lost && folder && normConfig.startsWith(`${folder}/`)) {
      const rel = normConfig.slice(folder.length + 1);
      const containerPath = `${normalizeSlash(remote.session.root)}/${rel}`;
      try {
        await editorService().openFile(containerPath, { focus: true });
        return;
      } catch {
        // Fall through to opening locally on the desktop.
      }
    }
    try {
      await call(commands.windowOpenFileInNewWindow(folder || null, trimmed));
      return;
    } catch (e) {
      notifications().notify({
        group: "remote",
        level: "error",
        title: tx("Could not open dev container configuration"),
        body: e instanceof Error ? e.message : String(e),
      });
      return;
    }
  }

  const projectRoot = useProject.getState().project?.root;
  try {
    if (projectRoot && normConfig.startsWith(`${normalizeSlash(projectRoot)}/`)) {
      await editorService().openFile(trimmed, { focus: true });
    } else {
      await call(commands.windowOpenFileInNewWindow(localFolder ?? null, trimmed));
    }
  } catch (e) {
    notifications().notify({
      group: "remote",
      level: "error",
      title: tx("Could not open dev container configuration"),
      body: e instanceof Error ? e.message : String(e),
    });
  }
}

/**
 * Extension point for follow-up limit-editing actions (e.g. `#7468` Change Limits…)
 * shared between Services › Docker › Dev Containers and the status bar resources widget.
 */
export interface DevContainerLimitAction {
  id: string;
  label: string;
  run: () => void | Promise<void>;
}
