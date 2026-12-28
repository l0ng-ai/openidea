/**
 * Attach JavaScript Debugger: a debug-only run configuration that connects js-debug's
 * Chromium attach mode to a page which is already running. Targets are either a manual
 * CDP endpoint (Chrome/Edge, Electron, WebView2 with a debugging port, …) or an Android
 * WebView discovered through the selected device's ADB connection, with a temporary forward
 * that is removed when debugging ends.
 */
import {
  call,
  commands,
  IpcError,
  nextRequestId,
  type AndroidWebViewProcess,
  type DebugSessionId,
  type JsCdpTarget,
  type LaunchConfig,
  type RequestId,
  type RunConfig,
} from "@/platform/ipc";
import { tx } from "@/platform/i18n";
import { isRemoteWindow } from "@/platform/remote";
import { workflowSettings } from "@/platform/workflowSettings";
import { notifications, type RunConfigTypeContribution } from "@/workbench/contributions";
import { chosenAndroidDevice } from "../run/androidDevices";
import { webRootOf } from "./browser";
import { AttachJsForm } from "./attachJsForm";
import { ATTACH_CDP, attachJsFields, attachTargetOf, JS_ATTACH } from "./attachJsModel";
import { startPreparedSession, useDebug } from "./state";
import { useOverlays, type TargetChoiceOption } from "./ui/popoverStore";

export const attachJsType: RunConfigTypeContribution = {
  id: JS_ATTACH,
  label: "Attach JavaScript Debugger",
  icon: "attach-to-process",
  description: "Attach to a running CDP endpoint or Android WebView and debug its JavaScript and TypeScript",
  defaults: { target: ATTACH_CDP, endpoint: "127.0.0.1:9222" },
  debugOnly: true,
  debugAdapter: "js-debug",
  fields: attachJsFields,
  customForm: AttachJsForm,
  commandLine: () => null,
};

export const isAttachJsConfig = (c: Pick<RunConfig, "kind">) => c.kind === attachJsType.id;

/** Targets matching `filter` (case-insensitive in title or URL); all when the filter is empty. */
export function filterJsTargets(targets: readonly JsCdpTarget[], filter: string | undefined): JsCdpTarget[] {
  const needle = (filter ?? "").trim().toLowerCase();
  if (!needle) return [...targets];
  return targets.filter((t) => t.url.toLowerCase().includes(needle) || t.title.toLowerCase().includes(needle));
}

/** The js-debug `pwa-chrome` attach request for the selected page at `address:port`. */
export function attachJsLaunchConfig(
  config: Pick<RunConfig, "name" | "params">,
  root: string,
  address: string,
  port: number,
  targetUrl: string,
  webRoot?: string,
): LaunchConfig {
  const params = config.params ?? {};
  const extra: Record<string, unknown> = {
    type: "pwa-chrome",
    address,
    port,
    webRoot: webRoot ?? webRootOf(params, root),
    skipFiles: workflowSettings().debugger.skipLibraryCode ? ["**/node_modules/**"] : [],
    targetSelection: "automatic",
    browserAttachLocation: "workspace",
  };
  if (targetUrl) extra.url = targetUrl;
  return {
    name: config.name,
    adapter: "js-debug",
    request: "attach",
    program: null,
    args: [],
    cwd: root,
    env: {},
    extraJson: JSON.stringify(extra),
  };
}

const cancelled = () => new IpcError({ kind: "cancelled", message: "cancelled", data: null });

/** Shows a one-shot picker in the debugger overlay; `null` when dismissed or aborted. */
function chooseTarget(title: string, options: TargetChoiceOption[], signal: AbortSignal): Promise<string | null> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (key: string | null) => {
      if (done) return;
      done = true;
      signal.removeEventListener("abort", onAbort);
      if (useOverlays.getState().targetChooser?.resolve === finish) {
        useOverlays.setState({ targetChooser: null });
      }
      resolve(key);
    };
    const onAbort = () => finish(null);
    if (signal.aborted) {
      resolve(null);
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    useOverlays.getState().targetChooser?.resolve(null);
    useOverlays.setState({ targetChooser: { title, options, resolve: finish } });
  });
}

async function pickOption(title: string, options: TargetChoiceOption[], signal: AbortSignal): Promise<string | null> {
  if (options.length === 1) return options[0]!.key;
  const picked = await chooseTarget(title, options, signal);
  signal.throwIfAborted();
  if (picked == null) throw cancelled();
  return picked;
}

async function cancellable<T>(signal: AbortSignal, run: (request: RequestId) => Promise<T>): Promise<T> {
  const request = nextRequestId();
  const cancel = () => {
    void commands.cancelRequest(request).catch(() => undefined);
  };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    signal.throwIfAborted();
    return await run(request);
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

async function androidDevice(config: Pick<RunConfig, "params">): Promise<{ serial: string }> {
  const p = config.params ?? {};
  const serialParam = (p.serial ?? "").trim();
  if (serialParam) return { serial: serialParam };
  const selected = chosenAndroidDevice();
  if (!selected) {
    throw new Error(tx("Choose a running Android device in the title bar or enter its serial in the configuration."));
  }
  if (!selected.id.startsWith("avd:")) return { serial: selected.id };
  const name = selected.id.slice("avd:".length);
  const targets = await call(commands.androidRunTargets());
  const avd = targets.avds.find((a) => a.name === name);
  if (!avd?.serial) {
    throw new Error(
      tx`The selected AVD '${name}' is not running. Start it or choose a running device in the title bar.`,
    );
  }
  return { serial: avd.serial };
}

function requirePages(targets: readonly JsCdpTarget[], filter: string | undefined, where: string): JsCdpTarget[] {
  const matching = filterJsTargets(targets, filter);
  if (matching.length) return matching;
  const needle = (filter ?? "").trim();
  throw new Error(
    needle
      ? tx`No page at ${where} matches '${needle}'.`
      : tx`No debuggable pages found at ${where}. Load a page and make sure it exposes a CDP endpoint.`,
  );
}

async function choosePage(pages: readonly JsCdpTarget[], signal: AbortSignal): Promise<JsCdpTarget> {
  const key = await pickOption(
    tx("Select JavaScript page"),
    pages.map((page) => ({
      key: page.id,
      label: page.title || page.url || page.id,
      detail: page.url || page.kind,
    })),
    signal,
  );
  const page = pages.find((p) => p.id === key);
  if (!page) throw cancelled();
  return page;
}

async function resolveLaunch(
  config: RunConfig,
  root: string,
  signal: AbortSignal,
  report: (text: string, kind?: "system" | "stderr") => void,
  opened: (port: number) => void,
): Promise<LaunchConfig> {
  const p = config.params ?? {};
  const target = attachTargetOf(p);
  const filter = p.urlFilter;
  if (target === ATTACH_CDP) {
    const endpoint = (p.endpoint ?? "").trim();
    report(tx`Looking for pages at ${endpoint}…` + "\n");
    const discovery = await call(commands.jsCdpTargets(endpoint));
    const where = `${discovery.address}:${discovery.port}`;
    const page = await choosePage(requirePages(discovery.targets, filter, where), signal);
    return attachJsLaunchConfig(config, root, discovery.address, discovery.port, page.url);
  }

  const { serial } = await androidDevice(config);
  report(tx`Looking for Android WebViews on ${serial}…` + "\n");
  const processes = await cancellable(signal, (request) =>
    call(commands.androidWebviewProcesses(request, serial, (p.process ?? "").trim() || null)),
  );
  const processKey =
    processes.length === 1
      ? processes[0]!.socket
      : await pickOption(
          tx("Select Android WebView process"),
          processes.map((proc: AndroidWebViewProcess) => ({
            key: proc.socket,
            label: proc.process,
            detail: tx`pid ${proc.pid}`,
          })),
          signal,
        );
  const proc = processes.find((candidate) => candidate.socket === processKey);
  if (!proc) throw cancelled();
  report(tx`Connecting to ${proc.process} on ${serial}…` + "\n");
  const endpoint = await cancellable(signal, (request) =>
    call(commands.androidWebviewOpen(request, serial, proc.socket)),
  );
  opened(endpoint.port);
  signal.throwIfAborted();
  const where = `127.0.0.1:${endpoint.port}`;
  const page = await choosePage(requirePages(endpoint.targets, filter, where), signal);
  return attachJsLaunchConfig(config, root, "127.0.0.1", endpoint.port, page.url);
}

/** Calls `run` once when session `id` (or its preparation) is no longer live. */
function onEnded(id: DebugSessionId, run: () => void) {
  const check = () => {
    const s = useDebug.getState().sessions[id];
    if (s && s.status !== "terminated") return;
    off();
    run();
  };
  const off = useDebug.subscribe(check);
  check();
}

/** Attaches js-debug to the target selected by `config`, without launching the app or browser. */
export async function startAttachJs(config: RunConfig, root: string, show?: boolean): Promise<void> {
  if (isRemoteWindow()) {
    notifications().notify({
      group: "run",
      level: "warning",
      title: tx`Cannot attach '${config.name}'`,
      body: tx("Attaching a JavaScript debugger isn't available in a remote project yet."),
    });
    return;
  }
  let openedPort: number | null = null;
  const release = () => {
    const port = openedPort;
    openedPort = null;
    if (port != null) void call(commands.androidWebviewClose(port)).catch(() => undefined);
  };
  let id: DebugSessionId | null = null;
  try {
    id = await startPreparedSession(
      config,
      (signal, report) =>
        resolveLaunch(config, root, signal, report, (port) => {
          openedPort = port;
        }),
      { show },
    );
  } catch (e) {
    release();
    throw e;
  }
  if (id == null) release();
  else onEnded(id, release);
}
