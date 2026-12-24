/**
 * Modular container resource limits, usage, `hostRequirements`, and OOM banner
 * for Services › Docker › Dev Containers (and regular containers with cgroup limits).
 *
 * Designed so follow-up limit-editing flows (`#7468` Change Limits…) can plug actions
 * into `extraLimitActions` without rewriting the dashboard layout.
 */
import { useEffect, useMemo, useState } from "react";
import { create } from "zustand";
import { tx } from "@/platform/i18n";
import { call, commands, isTauri, type DevContainerResourceStatus, type DockerContainer } from "@/platform/ipc";
import { Button, Icon, T } from "@/ui";
import {
  formatCpuLimit,
  formatMemoryLimit,
  formatOomSummary,
  formatPendingLimitRemoval,
  limitSourceLabel,
  openDevContainerConfig,
  parseUsageMemoryBytes,
  resolveDevContainerLimits,
  type DevContainerLimitAction,
} from "@/workbench/devcontainerResources";
import { notifications } from "@/workbench/contributions";
import { ContainerStatsCharts } from "./ContainerStatsCharts";
import { sampleFromLegacyStats, type StatsSample } from "./containerStats";
import { isDevContainer } from "./model";
import { endpointOf, errorMessage } from "./store";
import styles from "./Services.module.css";

interface LimitsStoreState {
  revisions: Record<string, number>;
  latest: Record<string, DevContainerResourceStatus>;
}

const useDevContainerLimitsStore = create<LimitsStoreState>(() => ({ revisions: {}, latest: {} }));

function limitsStoreKey(conn: string, containerId: string): string {
  return `${conn}\0${containerId}`;
}

/** Notifies Services views that a dev container's limits changed so dashboards update immediately. */
export function notifyDevContainerLimitsChanged(
  conn: string,
  containerId: string,
  updated?: DevContainerResourceStatus,
): void {
  const key = limitsStoreKey(conn, containerId);
  useDevContainerLimitsStore.setState((s) => ({
    revisions: { ...s.revisions, [key]: (s.revisions[key] ?? 0) + 1 },
    latest: updated ? { ...s.latest, [key]: updated } : s.latest,
  }));
}

/** Opens the Change Limits… dialog for a running dev container in Services › Docker › Dev Containers. */
export async function openServiceDevContainerLimitsDialog(
  conn: string,
  container: DockerContainer,
  currentStatus?: DevContainerResourceStatus | null,
  currentMemoryUsageBytes?: number | null,
): Promise<DevContainerResourceStatus | null> {
  const folder = devContainerFolderOf(container);
  if (!folder) return null;
  const config = devContainerConfigOf(container);

  let status = currentStatus ?? null;
  if (!status) {
    try {
      status = await call(commands.dockerDevcontainerStatus(endpointOf(conn), folder, config, container.id));
    } catch (e) {
      notifications().notify({
        group: "docker",
        level: "error",
        title: tx("Could not inspect dev container limits"),
        body: errorMessage(e),
      });
      return null;
    }
  }

  const memBytes = currentMemoryUsageBytes ?? parseUsageMemoryBytes(status.usage?.memUsage);
  const { openChangeLimitsDialog } = await import("@/features/remote-dev/ChangeLimitsDialog");
  return openChangeLimitsDialog({
    containerName: container.name,
    status,
    currentMemoryUsageBytes: memBytes,
    onApply: async (cpus, memoryBytes) => {
      const updated = await call(
        commands.dockerDevcontainerSetLimits(endpointOf(conn), folder, config, container.id, cpus, memoryBytes),
      );
      notifyDevContainerLimitsChanged(conn, container.id, updated);
      return updated;
    },
  });
}

export interface ContainerInspectLimits {
  oomKilled: boolean;
  exitCode: number | null;
  cpuLimit: number | null;
  memoryLimitBytes: number | null;
  memorySwapBytes: number | null;
}

/** Local workspace folder from a dev container's standard Docker labels, if present. */
export function devContainerFolderOf(container: DockerContainer): string | null {
  const labels = container.labels;
  if (!labels) return null;
  const raw = labels["devcontainer.local_folder"] ?? labels["vsch.local.folder"] ?? "";
  return raw.trim() || null;
}

/** Explicit `devcontainer.json` path label, if set on the container. */
export function devContainerConfigOf(container: DockerContainer): string {
  return container.labels?.["devcontainer.config_file"]?.trim() ?? "";
}

/**
 * Fetches read-only dev container resource status (`hostRequirements`, configured
 * limits, effective Docker limits, OOM report) when `container` is a dev container.
 */
export function useDevContainerResourceStatus(
  conn: string,
  container: DockerContainer,
): DevContainerResourceStatus | null {
  const isDev = isDevContainer(container);
  const folder = isDev ? devContainerFolderOf(container) : null;
  const config = isDev ? devContainerConfigOf(container) : "";
  const storeKey = limitsStoreKey(conn, container.id);
  const revision = useDevContainerLimitsStore((s) => s.revisions[storeKey] ?? 0);
  const pushed = useDevContainerLimitsStore((s) => s.latest[storeKey] ?? null);
  const scope = folder ? `${conn}\0${container.id}\0${container.state}\0${folder}\0${config}\0${revision}` : "";

  const [state, setState] = useState<{ scope: string; data: DevContainerResourceStatus | null }>({
    scope: "",
    data: null,
  });

  useEffect(() => {
    if (!folder || !isTauri() || typeof commands.dockerDevcontainerStatus !== "function") return;
    let alive = true;
    call(commands.dockerDevcontainerStatus(endpointOf(conn), folder, config, container.id))
      .then((data) => {
        if (alive) setState({ scope, data });
      })
      .catch(() => {
        if (alive) setState({ scope, data: null });
      });
    return () => {
      alive = false;
    };
  }, [conn, container.id, container.state, folder, config, revision, scope]);

  if (state.scope === scope) return state.data;
  if (revision > 0 && pushed && pushed.container?.state === container.state) return pushed;
  return null;
}

/** Whether Docker confirmed that an exited container was OOM-killed. */
export function isContainerOomKilled(
  running: boolean,
  inspect: ContainerInspectLimits | null | undefined,
  devStatus: DevContainerResourceStatus | null | undefined,
): boolean {
  return !running && (devStatus?.oom?.oomKilled === true || inspect?.oomKilled === true);
}

/** Plain-language OOM alert with a direct link to the file that sets the memory limit. */
export function ContainerOomBanner({
  container,
  running,
  inspect,
  devStatus,
}: {
  container: DockerContainer;
  running: boolean;
  inspect: ContainerInspectLimits | null;
  devStatus: DevContainerResourceStatus | null;
}) {
  if (!isContainerOomKilled(running, inspect, devStatus)) return null;
  const folder = devContainerFolderOf(container);
  const configPath =
    devStatus?.oom?.configPath ??
    devStatus?.configuredLimits?.configPath ??
    devStatus?.configPath ??
    (devContainerConfigOf(container) || container.composeFiles[0] || null);
  const memoryLimit =
    devStatus?.oom?.memoryLimitBytes ??
    inspect?.memoryLimitBytes ??
    devStatus?.limits.memoryBytes ??
    devStatus?.configuredLimits?.memoryBytes ??
    devStatus?.hostRequirements.environment.dockerMemoryBytes ??
    null;
  const message = devStatus?.oom?.message ?? formatOomSummary(memoryLimit);

  return (
    <div className={styles.oomBanner} role="alert">
      <Icon name="warning" size={14} className={styles.oomBannerIcon} />
      <span className={styles.oomBannerText}>{message}</span>
      {configPath && (
        <Button size="small" onClick={() => void openDevContainerConfig(configPath, folder)}>
          <T>Open Configuration</T>
        </Button>
      )}
    </div>
  );
}

export interface ContainerResourcesSectionProps {
  container: DockerContainer;
  running: boolean;
  samples: readonly StatsSample[];
  statsLoading: boolean;
  paused: boolean;
  onTogglePause: () => void;
  onClearHistory: () => void;
  inspect: ContainerInspectLimits | null;
  devStatus: DevContainerResourceStatus | null;
  extraLimitActions?: ReadonlyArray<DevContainerLimitAction>;
}

/**
 * Renders live 2×2 resource charts (CPU, Memory, Disk I/O, Network I/O) with effective
 * limits while running or when session history was recorded, and falls back to compact
 * `Resource Limits` rows for stopped containers that carry configured limits or
 * dev container `hostRequirements`.
 */
export function ContainerResourcesSection({
  container,
  running,
  samples,
  statsLoading,
  paused,
  onTogglePause,
  onClearHistory,
  inspect,
  devStatus,
  extraLimitActions,
}: ContainerResourcesSectionProps) {
  const isDev = isDevContainer(container);
  const resolved = resolveDevContainerLimits(devStatus);
  const cpuLimit = devStatus ? (resolved?.cpus ?? null) : (inspect?.cpuLimit ?? null);
  const memoryLimitBytes = devStatus ? (resolved?.memoryBytes ?? null) : (inspect?.memoryLimitBytes ?? null);
  const vmCpus = resolved?.dockerVmCpus ?? null;
  const vmMemBytes = resolved?.dockerVmMemoryBytes ?? null;
  const sourceLabel = resolved ? limitSourceLabel(resolved.source, resolved.configPath) : null;
  const pendingRemovalText = formatPendingLimitRemoval(resolved?.pendingLimitRemoval);
  const configPath = resolved?.configPath ?? (devContainerConfigOf(container) || null);
  const folder = devContainerFolderOf(container);

  const cpuLimitText = formatCpuLimit(cpuLimit);
  const vmCpuText = formatCpuLimit(vmCpus);
  const memLimitText = formatMemoryLimit(memoryLimitBytes);
  const vmMemText = formatMemoryLimit(vmMemBytes);

  const req = devStatus?.hostRequirements.requirements ?? null;
  const shortfalls = devStatus?.hostRequirements.shortfalls ?? [];

  const hasLimits = cpuLimit !== null || memoryLimitBytes !== null || isDev;
  const devUsage = devStatus?.usage ?? null;
  const effectiveSamples = useMemo(() => {
    if (samples.length > 0) return samples;
    if (running && devUsage) {
      return [sampleFromLegacyStats(devUsage, 0)];
    }
    return samples;
  }, [samples, running, devUsage]);

  const showCharts = running || effectiveSamples.length > 0;
  if (!showCharts && !hasLimits) return null;

  const limitActionButtons = (
    <>
      {configPath && (
        <Button size="small" onClick={() => void openDevContainerConfig(configPath, folder)}>
          <T>Open Configuration</T>
        </Button>
      )}
      {extraLimitActions?.map((action) => (
        <Button key={action.id} size="small" onClick={() => void action.run()}>
          {action.label}
        </Button>
      ))}
    </>
  );

  const requirementsRow = req && (
    <div className={styles.propList}>
      <div className={styles.propRow}>
        <div className={styles.propName}>
          <T>Host requirements</T>
        </div>
        <div className={styles.propVal}>
          <div className={styles.requirementsList}>
            <span className={styles.mono}>
              {[
                formatCpuLimit(req.cpus),
                req.memoryBytes ? tx`${formatMemoryLimit(req.memoryBytes)} RAM` : null,
                req.storageBytes ? tx`${formatMemoryLimit(req.storageBytes)} storage` : null,
              ]
                .filter(Boolean)
                .join(" · ")}
            </span>
            {shortfalls.map((s) => (
              <span key={`${s.resource}:${s.source}`} className={styles.shortfallWarn}>
                {s.message}
              </span>
            ))}
          </div>
        </div>
      </div>
    </div>
  );

  const pendingRemovalRow = pendingRemovalText && (
    <div className={styles.propList}>
      <div className={styles.propRow}>
        <div className={styles.propName}>
          <T>Pending change</T>
        </div>
        <div className={styles.propVal}>
          <span className={styles.shortfallWarn}>{pendingRemovalText}</span>
        </div>
      </div>
    </div>
  );

  if (showCharts) {
    return (
      <>
        <ContainerStatsCharts
          samples={effectiveSamples}
          running={running}
          paused={paused}
          statsLoading={statsLoading}
          onTogglePause={onTogglePause}
          onClear={onClearHistory}
          cpuLimit={cpuLimit}
          cpuLimitText={cpuLimitText}
          vmCpuText={vmCpuText}
          memoryLimitBytes={memoryLimitBytes}
          memLimitText={memLimitText}
          vmMemText={vmMemText}
          sourceLabel={sourceLabel}
          extraBannerActions={limitActionButtons}
        />
        {pendingRemovalRow}
        {requirementsRow}
      </>
    );
  }

  return (
    <>
      <div className={styles.sectionBanner}>
        <span>
          <T>Resource Limits</T>
        </span>
        <span className={styles.limitActions}>{limitActionButtons}</span>
      </div>

      <div className={styles.propList}>
        <div className={styles.propRow}>
          <div className={styles.propName}>
            <T>CPU</T>
          </div>
          <div className={styles.propVal}>
            <span className={styles.inlineRow}>
              <span className={styles.mono}>
                {cpuLimitText ?? (vmCpuText ? tx`Unlimited (Docker VM: ${vmCpuText})` : tx("Unlimited"))}
              </span>
              {sourceLabel && cpuLimitText && <span className={styles.mutedMeta}>{sourceLabel}</span>}
            </span>
          </div>
        </div>

        <div className={styles.propRow}>
          <div className={styles.propName}>
            <T>Memory</T>
          </div>
          <div className={styles.propVal}>
            <span className={styles.inlineRow}>
              <span className={styles.mono}>
                {memLimitText ?? (vmMemText ? tx`Unlimited (Docker VM: ${vmMemText})` : tx("Unlimited"))}
              </span>
              {sourceLabel && memLimitText && <span className={styles.mutedMeta}>{sourceLabel}</span>}
            </span>
          </div>
        </div>
      </div>

      {pendingRemovalRow}
      {requirementsRow}
    </>
  );
}
