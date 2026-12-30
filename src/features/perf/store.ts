/** Metrics state shared by the status item, its popup and the dev overlay. */
import { create } from "zustand";
import {
  call,
  callDesktop,
  commands,
  isTauri,
  type AppMetrics,
  type ClearCachesResult,
  type HostMetrics,
} from "@/platform/ipc";
import { maybeEditorService, releaseEndpointCaches } from "@/workbench/contributions";
import { MAX_LOCAL_RESOURCE_SAMPLES, memoryPercent, type LocalResourceSample } from "./resources";

interface PerfState {
  metrics: AppMetrics | null;
  /** Host-wide CPU, memory and disk snapshot for the local machine (`host_metrics(false)`). */
  host: HostMetrics | null;
  history: LocalResourceSample[];
  /** Last metrics fetch failed (shown in the popup). */
  error: string | null;
  popupOpen: boolean;
  overlayOpen: boolean;
}

export const usePerf = create<PerfState>(() => ({
  metrics: null,
  host: null,
  history: [],
  error: null,
  popupOpen: false,
  overlayOpen: false,
}));

/** Background poll interval of the memory indicator while its popover is closed (paused when hidden). */
export const METRICS_INTERVAL_MS = 5000;
/** Faster poll interval while the Resources & Diagnostics popover is open for live sparklines. */
export const METRICS_POPUP_INTERVAL_MS = 2000;

let inFlight: Promise<number | null> | null = null;

function isHostMetrics(value: unknown): value is HostMetrics {
  return value != null && typeof value === "object" && "cpuCores" in value;
}

/** Fetches `app_metrics` and lightweight local `host_metrics(false)`; returns the `app_metrics` RTT in ms. */
export async function refreshMetrics(): Promise<number | null> {
  if (!isTauri()) return null;
  if (inFlight) return inFlight;

  const task = (async () => {
    const start = performance.now();
    let rtt: number | null = null;
    try {
      const [metrics, rawHost] = await Promise.all([
        call(commands.appMetrics()).then((m) => {
          rtt = performance.now() - start;
          return m;
        }),
        callDesktop<HostMetrics>("host_metrics", { includeProcesses: false }).catch(() => null),
      ]);
      const host = isHostMetrics(rawHost) ? rawHost : null;
      usePerf.setState((prev) => {
        if (!host) return { metrics, error: null };
        const sample: LocalResourceSample = {
          cpuPercent: host.cpuPercent,
          memoryPercent: memoryPercent(host),
        };
        const history = [...prev.history.slice(-(MAX_LOCAL_RESOURCE_SAMPLES - 1)), sample];
        return { metrics, host, history, error: null };
      });
      return rtt;
    } catch (e) {
      usePerf.setState({ error: e instanceof Error ? e.message : String(e) });
      return null;
    } finally {
      inFlight = null;
    }
  })();

  inFlight = task;
  return task;
}

export async function clearCaches(): Promise<ClearCachesResult | null> {
  maybeEditorService()?.releaseCaches?.();
  releaseEndpointCaches();
  if (!isTauri()) return null;
  const result = await call(commands.clearCaches());
  void refreshMetrics();
  return result;
}
