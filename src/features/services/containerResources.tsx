/**
 * Modular container resource limits, usage, `hostRequirements`, and OOM banner
 * for Services › Docker › Dev Containers (and regular containers with cgroup limits).
 *
 * Designed so follow-up limit-editing flows (`#7468` Change Limits…) can plug actions
 * into `extraLimitActions` without rewriting the dashboard layout.
 */
import { useEffect, useState } from "react";
import { create } from "zustand";
import { tx } from "@/platform/i18n";
import {
  call,
  commands,
  isTauri,
  type DevContainerResourceStatus,
  type DockerContainer,
  type DockerContainerStats,
} from "@/platform/ipc";
import { Button, Icon, Spinner, T } from "@/ui";
import { openChangeLimitsDialog } from "@/features/remote-dev/ChangeLimitsDialog";
import {
  formatCpuLimit,
  formatMemoryLimit,
  formatOomSummary,
  limitSourceLabel,
  openDevContainerConfig,
  parseUsageMemoryBytes,
  resolveDevContainerLimits,
  type DevContainerLimitAction,
} from "@/features/remote-dev/devcontainerResources";
import { notifications } from "@/workbench/contributions";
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
  liveStats?: DockerContainerStats | null,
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

  const currentMemBytes = parseUsageMemoryBytes(liveStats?.memUsage ?? status.usage?.memUsage);
  return openChangeLimitsDialog({
    containerName: container.name,
    status,
    currentMemoryUsageBytes: currentMemBytes,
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

/** Whether a container exited because of the OOM killer (`OOMKilled` or exit 137). */
export function isContainerOomKilled(
  running: boolean,
  inspect: ContainerInspectLimits | null | undefined,
  devStatus: DevContainerResourceStatus | null | undefined,
): boolean {
  if (devStatus?.oom?.oomKilled) return true;
  if (!inspect) return false;
  return inspect.oomKilled || (!running && inspect.exitCode === 137);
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
  stats: DockerContainerStats | null;
  statsLoading: boolean;
  inspect: ContainerInspectLimits | null;
  devStatus: DevContainerResourceStatus | null;
  cpuPercent: number;
  memoryPercent: number;
  extraLimitActions?: ReadonlyArray<DevContainerLimitAction>;
  renderProgress: (percent: number) => React.ReactNode;
}

/**
 * Renders live CPU & memory usage next to effective limits (and configured limits /
 * `hostRequirements` for dev containers, even while stopped).
 */
export function ContainerResourcesSection({
  container,
  running,
  stats,
  statsLoading,
  inspect,
  devStatus,
  cpuPercent,
  memoryPercent,
  extraLimitActions,
  renderProgress,
}: ContainerResourcesSectionProps) {
  const isDev = isDevContainer(container);
  const resolved = resolveDevContainerLimits(devStatus);
  const cpuLimit = devStatus ? (resolved?.cpus ?? null) : (inspect?.cpuLimit ?? null);
  const memoryLimitBytes = devStatus ? (resolved?.memoryBytes ?? null) : (inspect?.memoryLimitBytes ?? null);
  const vmCpus = resolved?.dockerVmCpus ?? null;
  const vmMemBytes = resolved?.dockerVmMemoryBytes ?? null;
  const sourceLabel = resolved ? limitSourceLabel(resolved.source, resolved.configPath) : null;
  const configPath = resolved?.configPath ?? (devContainerConfigOf(container) || null);
  const folder = devContainerFolderOf(container);

  const cpuLimitText = formatCpuLimit(cpuLimit);
  const vmCpuText = formatCpuLimit(vmCpus);
  const memLimitText = formatMemoryLimit(memoryLimitBytes);
  const vmMemText = formatMemoryLimit(vmMemBytes);

  const req = devStatus?.hostRequirements.requirements ?? null;
  const shortfalls = devStatus?.hostRequirements.shortfalls ?? [];

  const hasLimits = cpuLimit !== null || memoryLimitBytes !== null || isDev;
  if (!running && !hasLimits) return null;

  const effectiveStats = stats ?? (running ? (devStatus?.usage ?? null) : null);
  // `docker stats` CPU% can exceed 100% on multi-core containers; scale bar against the CPU limit when set.
  const scaledCpuPercent = cpuLimit && cpuLimit > 0 ? Math.min(100, cpuPercent / cpuLimit) : cpuPercent;

  return (
    <>
      <div className={styles.sectionBanner}>
        <span>{running ? <T>Resource Usage</T> : <T>Resource Limits</T>}</span>
        <span className={styles.limitActions}>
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
        </span>
      </div>

      {running && !effectiveStats && statsLoading && !hasLimits ? (
        <div className={styles.emptySection}>
          <Spinner size={12} /> <T>Loading…</T>
        </div>
      ) : running && !effectiveStats && !hasLimits ? (
        <div className={styles.emptySection}>
          <T>Metrics unavailable</T>
        </div>
      ) : (
        <div className={styles.propList}>
          <div className={styles.propRow}>
            <div className={styles.propName}>
              <T>CPU</T>
            </div>
            <div className={styles.propVal}>
              {running && effectiveStats ? (
                <div className={styles.metricBlock}>
                  <span className={styles.inlineRow}>
                    <span className={styles.mono}>{effectiveStats.cpuPerc}</span>
                    {cpuLimitText ? (
                      <span className={styles.mutedMeta}>{tx`Limit: ${cpuLimitText}`}</span>
                    ) : vmCpuText ? (
                      <span className={styles.mutedMeta}>{tx`Unlimited (Docker VM: ${vmCpuText})`}</span>
                    ) : null}
                  </span>
                  {renderProgress(scaledCpuPercent)}
                </div>
              ) : running && statsLoading ? (
                <span className={styles.inlineRow}>
                  <Spinner size={12} /> <T>Loading…</T>
                  {cpuLimitText && <span className={styles.mutedMeta}>{tx`Limit: ${cpuLimitText}`}</span>}
                </span>
              ) : (
                <span className={styles.inlineRow}>
                  <span className={styles.mono}>
                    {cpuLimitText ?? (vmCpuText ? tx`Unlimited (Docker VM: ${vmCpuText})` : tx("Unlimited"))}
                  </span>
                  {sourceLabel && cpuLimitText && <span className={styles.mutedMeta}>{sourceLabel}</span>}
                </span>
              )}
            </div>
          </div>

          <div className={styles.propRow}>
            <div className={styles.propName}>
              <T>Memory</T>
            </div>
            <div className={styles.propVal}>
              {running && effectiveStats ? (
                <div className={styles.metricBlock}>
                  <span className={styles.inlineRow}>
                    <span className={styles.mono}>
                      {effectiveStats.memUsage} ({effectiveStats.memPerc})
                    </span>
                    {memLimitText && sourceLabel ? (
                      <span className={styles.mutedMeta}>{tx`Limit: ${memLimitText} · ${sourceLabel}`}</span>
                    ) : memLimitText ? (
                      <span className={styles.mutedMeta}>{tx`Limit: ${memLimitText}`}</span>
                    ) : vmMemText ? (
                      <span className={styles.mutedMeta}>{tx`Docker VM: ${vmMemText}`}</span>
                    ) : null}
                  </span>
                  {renderProgress(memoryPercent)}
                </div>
              ) : running && statsLoading ? (
                <span className={styles.inlineRow}>
                  <Spinner size={12} /> <T>Loading…</T>
                  {memLimitText && <span className={styles.mutedMeta}>{tx`Limit: ${memLimitText}`}</span>}
                </span>
              ) : (
                <span className={styles.inlineRow}>
                  <span className={styles.mono}>
                    {memLimitText ?? (vmMemText ? tx`Unlimited (Docker VM: ${vmMemText})` : tx("Unlimited"))}
                  </span>
                  {sourceLabel && memLimitText && <span className={styles.mutedMeta}>{sourceLabel}</span>}
                </span>
              )}
            </div>
          </div>

          {running && effectiveStats?.netIo && (
            <div className={styles.propRow}>
              <div className={styles.propName}>
                <T>Network I/O</T>
              </div>
              <div className={styles.propVal}>
                <span className={styles.mono}>{effectiveStats.netIo}</span>
              </div>
            </div>
          )}

          {running && effectiveStats?.blockIo && (
            <div className={styles.propRow}>
              <div className={styles.propName}>
                <T>Block I/O</T>
              </div>
              <div className={styles.propVal}>
                <span className={styles.mono}>{effectiveStats.blockIo}</span>
              </div>
            </div>
          )}

          {running && effectiveStats?.pids && (
            <div className={styles.propRow}>
              <div className={styles.propName}>
                <T>PIDs</T>
              </div>
              <div className={styles.propVal}>
                <span className={styles.mono}>{effectiveStats.pids}</span>
              </div>
            </div>
          )}

          {req && (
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
          )}
        </div>
      )}
    </>
  );
}
