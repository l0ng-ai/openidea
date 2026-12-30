/**
 * Attach to Process (⌥⇧F5): the popup model (filter + groups by debugger) and the
 * attach request each debugger needs, like IDEA's `XAttachDebuggerProvider`s.
 */
import { workflowSettings } from "@/platform/workflowSettings";
import type { AttachKind, AttachableProcess, CocosProcess, LaunchConfig } from "@/platform/ipc";
import { tx } from "@/platform/i18n";
import { ipcPath, isAbsolutePath } from "@/platform/paths";
import { usePlatform } from "@/platform/platformInfo";
import creatorDebug from "../../../crates/ide-dap/src/cocos_debug.json";
import creator from "@/platform/cocosDebug.json";
import { javaAttachConfig } from "./java";
import { availablePreviewBrowser } from "./browser";

export const KIND_LABELS: Record<AttachKind, string> = {
  unity: "Unity Editor",
  cocos: "Cocos Creator",
  java: "Java (JDWP)",
  node: "Node.js",
  python: "Python (debugpy)",
  dotnet: ".NET (netcoredbg)",
  go: "Go (Delve)",
  native: "Native (LLDB)",
};

const KIND_ORDER: AttachKind[] = ["unity", "cocos", "java", "node", "python", "dotnet", "go", "native"];

export type AttachRow =
  | { kind: "group"; key: string; label: string; count: number }
  | { kind: "process"; key: string; process: AttachableProcess };

export function isCocosProcess(p: AttachableProcess): p is CocosProcess {
  return p.kind === "cocos" && "cocos" in p && !!p.cocos;
}

/** Case-insensitive match on pid, name and command line; every word must match. */
export function matchesFilter(p: AttachableProcess, filter: string): boolean {
  const words = filter.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const target = isCocosProcess(p) ? ` ${p.cocos.webRoot} ${p.cocos.url} ${p.cocos.type} ${p.port ?? ""}` : "";
  const hay = `${p.pid} ${p.name} ${p.commandLine}${target}`.toLowerCase();
  return words.every((w) => hay.includes(w));
}

/** Rows of the popup: a header per debugger, then its processes (interpreters first). */
export function attachRows(list: readonly AttachableProcess[], filter: string): AttachRow[] {
  const rows: AttachRow[] = [];
  for (const kind of KIND_ORDER) {
    const items = list.filter((p) => p.kind === kind && matchesFilter(p, filter));
    if (!items.length) continue;
    rows.push({ kind: "group", key: `group:${kind}`, label: KIND_LABELS[kind], count: items.length });
    for (const p of items) {
      // Several Creator previews can share a browser process. Launch rows have no PID.
      const key = isCocosProcess(p)
        ? JSON.stringify([
            kind,
            p.pid,
            p.port,
            p.cocos.webRoot,
            p.cocos.type,
            p.cocos.url,
            p.cocos.webSocketDebuggerUrl,
          ])
        : `${kind}:${p.pid}`;
      rows.push({ kind: "process", key, process: p });
    }
  }
  return rows;
}

/** A short description of how the process will be attached to. */
export function attachDetail(p: AttachableProcess | CocosProcess): string {
  if (isCocosProcess(p) && p.port != null && !isCocosGameView(p)) {
    const labels = creator.attachPicker;
    const browser = p.cocos.type === creatorDebug.browserEdge ? labels.edge : labels.chrome;
    return `${browser} · ${labels.protocol} ${p.port}`;
  }
  if (p.port != null) return `${p.host ?? "localhost"}:${p.port}`;
  return `pid ${p.pid}`;
}

function base(p: AttachableProcess, cwd: string, extra: Record<string, unknown>): LaunchConfig {
  return {
    name: `${p.name} (${p.pid})`,
    adapter: p.adapter,
    request: "attach",
    program: null,
    args: [],
    cwd,
    env: {},
    extraJson: JSON.stringify(extra),
  };
}

export function isCocosGameView(p: AttachableProcess): boolean {
  return isCocosProcess(p) && p.cocos.type === creatorDebug.gameView.adapterType;
}

export function isCreatorLaunch(p: AttachableProcess | CocosProcess): boolean {
  return isCocosProcess(p) && !isCocosGameView(p) && p.port == null && !p.cocos.webSocketDebuggerUrl;
}

// The scene editor uses the same webview template with a different preload script.
function isGameViewUrl(url: string): boolean {
  const { templateUrl, preloadParameter, previewScriptSuffix } = creatorDebug.gameView;
  const prefix = templateUrl + "?" + preloadParameter + "=";
  if (!url.startsWith(prefix)) return false;
  const raw = url.slice(prefix.length);
  if (/[?&#]/.test(raw)) return false;
  try {
    const decoded = decodeURIComponent(raw).replaceAll("\\", "/");
    const path = decoded.startsWith("file:///") ? decoded.slice("file:///".length) : decoded;
    return (
      /^[A-Za-z]:\//.test(path) &&
      !/[:?#\uFFFD]|\p{Cc}/u.test(path.slice(3)) &&
      path
        .slice(3)
        .split("/")
        .every((part) => part && part !== "." && part !== "..") &&
      path.endsWith(previewScriptSuffix)
    );
  } catch {
    return false;
  }
}

/** The page socket must belong to this exact local CDP endpoint. */
function isGameViewSocket(value: unknown, port: number): boolean {
  const prefix = "ws://" + creatorDebug.gameView.debugHost + ":" + port + creatorDebug.cdpPagePath;
  return typeof value === "string" && value.startsWith(prefix) && /^[A-Za-z0-9_-]+$/.test(value.slice(prefix.length));
}

function localEndpoint(value: string, protocols: string[]) {
  if (!URL.canParse(value) || /[\\*\s]/.test(value)) return null;
  const url = new URL(value);
  return protocols.includes(url.protocol) &&
    creatorDebug.loopbackHosts.includes(url.hostname.replace(/^\[|\]$/g, "")) &&
    value.split("://")[1]?.split(/[/?#]/)[0]?.toLowerCase() === url.host &&
    !url.username &&
    !url.password &&
    url.port !== "0"
    ? url
    : null;
}

/** Only a host-discovered target carries debugger settings. Never infer them from a display label. */
async function creatorConfig(p: AttachableProcess, root: string, skip: boolean): Promise<LaunchConfig> {
  const target = isCocosProcess(p) ? p.cocos : undefined;
  const webRoot = ipcPath(root);
  if (
    !target ||
    p.adapter !== creatorDebug.debugAdapter ||
    target.urlFilter !== target.url ||
    !isAbsolutePath(webRoot) ||
    ipcPath(target.webRoot) !== webRoot ||
    webRoot.startsWith("//") ||
    webRoot.split("/").some((part) => part === "." || part === "..") ||
    (p.port != null && (!Number.isInteger(p.port) || p.port < 1 || p.port > 65535))
  ) {
    throw new Error(tx("Debugger is not available"));
  }
  if (isCocosGameView(p)) {
    const gameView = creatorDebug.gameView;
    if (
      !Number.isInteger(p.pid) ||
      p.pid <= 0 ||
      p.pid > 0xffffffff ||
      p.host !== gameView.debugHost ||
      p.port == null ||
      !isGameViewUrl(target.url) ||
      !isGameViewSocket(target.webSocketDebuggerUrl, p.port)
    ) {
      throw new Error(tx("Debugger is not available"));
    }
    // A direct page socket bypasses js-debug's browser and Node process discovery.
    return base(p, webRoot, {
      type: gameView.adapterType,
      // The host rechecks the target and removes this metadata before contacting js-debug.
      __cocosGameView: { pid: p.pid, port: p.port, url: target.url },
      websocketAddress: target.webSocketDebuggerUrl,
      sourceMaps: creatorDebug.sourceMaps,
      outFiles: [webRoot.replace(/\/$/, "") + "/" + gameView.editorOutput + "/**/*.js"],
      autoAttachChildProcesses: false,
      attachExistingChildren: false,
      restart: false,
      continueOnAttach: true,
    });
  }
  const socket = target.webSocketDebuggerUrl ? localEndpoint(target.webSocketDebuggerUrl, ["ws:"]) : null;
  if (
    ![creatorDebug.browserChrome, creatorDebug.browserEdge].includes(target.type) ||
    !localEndpoint(target.url, ["http:", "https:"]) ||
    (target.webSocketDebuggerUrl &&
      (!socket?.port ||
        !socket.pathname.startsWith(creatorDebug.cdpBrowserPath) ||
        !/^[A-Za-z0-9_-]+$/.test(socket.pathname.slice(creatorDebug.cdpBrowserPath.length)) ||
        socket.search ||
        socket.hash ||
        (p.port != null && Number(socket.port) !== p.port))) ||
    (p.host && !creatorDebug.loopbackHosts.includes(p.host.replace(/^\[|\]$/g, "")))
  ) {
    throw new Error(tx("Debugger is not available"));
  }
  const launch = isCreatorLaunch(p);
  const type = launch ? await availablePreviewBrowser(target.type) : target.type;
  const extra: Record<string, unknown> = {
    type,
    url: target.url,
    urlFilter: target.urlFilter,
    webRoot,
    timeout: target.timeout,
    sourceMaps: target.sourceMaps,
    skipFiles: skip ? target.skipFiles : [],
    enableDWARF: creatorDebug.enableDWARF,
  };
  // Parsing the bundled engine before user scripts can exhaust the adapter's
  // initial breakpoint budget. Keep all Creator-generated project chunks.
  if (skip) extra.resolveSourceMapLocations = creatorDebug.resolveSourceMapLocations;
  if (launch && type === creatorDebug.browserEdge && usePlatform.getState().os === "windows") {
    // An Edge compatibility relaunch discards the pipe opened by js-debug.
    extra.runtimeArgs = creatorDebug.windowsEdgeLaunchArgs;
  }
  if (!launch) {
    extra.address = p.host ?? socket?.hostname;
    extra.port = p.port ?? Number(socket?.port);
    if (socket) {
      // Chromium's js-debug adapter uses inspectUri for a direct browser WebSocket.
      extra.inspectUri = target.webSocketDebuggerUrl;
      extra.webSocketDebuggerUrl = target.webSocketDebuggerUrl;
    }
  }
  return {
    ...base(p, webRoot, extra),
    name: p.pid ? `${p.name} (${p.pid})` : p.name,
    request: launch ? "launch" : "attach",
  };
}

/** The attach request for `p`; `root` is the project root (sources, java module). */
export async function attachConfig(p: AttachableProcess | CocosProcess, root: string): Promise<LaunchConfig> {
  const skip = workflowSettings().debugger.skipLibraryCode;
  switch (p.kind) {
    case "unity":
      if (p.adapter === "netcoredbg") {
        return base(p, root, { processId: p.pid, justMyCode: skip });
      }
      return {
        ...base(p, root, {
          name: `Unity Editor (${p.pid})`,
          __exceptionOptions: [],
        }),
        adapter: "unity",
      };
    case "cocos":
      return creatorConfig(p, root, skip);
    case "java":
      return javaAttachConfig(
        { name: `${p.name} (${p.pid})`, module: "", hostName: p.host ?? "localhost", port: p.port! },
        root,
      );
    case "node":
      return base(p, root, {
        type: "pwa-node",
        ...(p.port != null ? { address: p.host ?? "localhost", port: p.port } : { processId: String(p.pid) }),
        skipFiles: skip ? ["<node_internals>/**", "**/node_modules/**"] : [],
        // Without `--inspect`, js-debug enables the inspector by signalling the process.
        continueOnAttach: true,
      });
    case "python":
      return base(
        p,
        root,
        // `debugpy --listen` runs its own adapter on that port: talk DAP to it directly.
        // (`--pid` injection ships only an x86_64 helper on macOS.)
        p.port != null ? { debugServer: p.port, justMyCode: skip } : { processId: p.pid, justMyCode: skip },
      );
    case "dotnet":
      return base(p, root, { processId: p.pid, justMyCode: skip });
    case "go":
      return base(p, root, { mode: "local", processId: p.pid });
    case "native":
      return base(p, root, { pid: p.pid });
  }
}
