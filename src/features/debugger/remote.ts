/**
 * Remote debug run configurations: the debugger attaches to a process started
 * elsewhere (another machine, a container) over host:port, like IDEA's Remote JVM
 * Debug, GoLand's Go Remote, PyCharm's remote debugpy and IDEA's Attach to Node.js.
 * PHP Remote Debug is the exception: its php-debug listens and Xdebug connects to it.
 * Only Debug applies to them (`debugOnly`); they launch no process.
 */
import { tx } from "@/platform/i18n";
import type { LaunchConfig, RunConfig, RunId } from "@/platform/ipc";
import { workflowSettings } from "@/platform/workflowSettings";
import type { RunConfigTypeContribution, RunConfigTypeField } from "@/workbench/contributions";

export const REMOTE_JVM = "remote-jvm";
export const GO_REMOTE = "go-remote";
export const PYTHON_REMOTE = "python-remote";
export const PYTHON_DEBUG_SERVER = "python-debug-server";
export const NODE_REMOTE = "node-remote";
export const GODOT_ATTACH = "godot-attach";
export const PHP_REMOTE = "php-remote";

type Params = Readonly<Record<string, string>>;

/** A TCP port, or null. */
export function parsePort(value: string | undefined): number | null {
  const v = (value ?? "").trim();
  if (!/^\d+$/.test(v)) return null;
  const n = Number(v);
  return n >= 1 && n <= 65535 ? n : null;
}

const hostField: RunConfigTypeField = { key: "host", label: "Host", mono: true, required: true };
const portField: RunConfigTypeField = {
  key: "port",
  label: "Port",
  mono: true,
  required: true,
  validate: (v) => (parsePort(v) == null ? "Port must be a number from 1 to 65535" : null),
};

const hostOf = (p: Params) => p.host?.trim() || "localhost";
const portOf = (p: Params, fallback: number) => parsePort(p.port) ?? fallback;

// ---------------------------------------------------------------------------
// Remote JVM Debug

export type JdwpMode = "attach" | "listen";
export type JdkVersion = "9" | "5" | "1.4";

/**
 * The agent the remote JVM is started with, as IDEA shows it ("Command line arguments
 * for remote JVM"). Attach: the JVM listens (`server=y`); JDK 9+ binds only to localhost
 * unless the address names a host, hence `*:`. Listen: the JVM connects to the IDE.
 */
export function jdwpAgentArgs(p: Params): string {
  const mode: JdwpMode = p.mode === "listen" ? "listen" : "attach";
  const jdk = (p.jdk || "9") as JdkVersion;
  const port = portOf(p, 5005);
  const opts =
    mode === "listen"
      ? `transport=dt_socket,server=n,address=${hostOf(p)}:${port},suspend=y`
      : `transport=dt_socket,server=y,suspend=n,address=${jdk === "9" ? "*:" : ""}${port}`;
  return jdk === "1.4" ? `-Xdebug -Xrunjdwp:${opts}` : `-agentlib:jdwp=${opts}`;
}

const JVM_KINDS = new Set(["application", "spring-boot", "maven", "gradle", "java-file"]);

export const remoteJvmType: RunConfigTypeContribution = {
  id: REMOTE_JVM,
  label: "Remote JVM Debug",
  icon: "attach-to-process",
  description: "Attach the debugger to a JVM started with a JDWP agent, here or on another machine",
  defaults: { mode: "attach", host: "localhost", port: "5005", jdk: "9" },
  debugOnly: true,
  debugAdapter: "java-debug",
  fields: [
    {
      key: "mode",
      label: "Debugger mode",
      control: "select",
      options: [
        { value: "attach", label: "Attach to remote JVM" },
        { value: "listen", label: "Listen to remote JVM" },
      ],
    },
    hostField,
    portField,
    {
      key: "jdk",
      label: "JDK version of the remote JVM",
      control: "select",
      options: [
        { value: "9", label: "JDK 9 or later" },
        { value: "5", label: "JDK 5 - 8" },
        { value: "1.4", label: "JDK 1.4.x" },
      ],
    },
    {
      key: "args",
      label: "Command line arguments for remote JVM",
      control: "output",
      mono: true,
      value: jdwpAgentArgs,
      hint: "Add to the remote JVM's command line (or JAVA_TOOL_OPTIONS)",
    },
    {
      key: "module",
      label: "Use module classpath",
      mono: true,
      placeholder: "Project root",
      hint: "Module directory whose sources the debugger shows",
      suggestions: (configs) => [...new Set(configs.filter((c) => JVM_KINDS.has(c.kind) && c.cwd).map((c) => c.cwd!))],
    },
  ],
  commandLine: () => null,
};

// ---------------------------------------------------------------------------
// Go Remote (Delve headless server)

/** How to start the remote side, as GoLand shows it. */
export function delveServerCommand(p: Params): string {
  return `dlv debug --headless --listen=:${portOf(p, 2345)} --api-version=2 --accept-multiclient`;
}

const localRootField: RunConfigTypeField = {
  key: "localRoot",
  label: "Local root",
  mono: true,
  placeholder: "Project root",
};

const remoteRootField = (placeholder: string): RunConfigTypeField => ({
  key: "remoteRoot",
  label: "Remote root",
  mono: true,
  placeholder,
  hint: "Where the project's sources are on the remote machine, when the paths differ",
});

export const goRemoteType: RunConfigTypeContribution = {
  id: GO_REMOTE,
  label: "Go Remote",
  icon: "file-go",
  description: "Attach to a Delve server (dlv --headless) here or on another machine",
  defaults: { host: "localhost", port: "2345" },
  debugOnly: true,
  debugAdapter: "delve",
  fields: [
    hostField,
    portField,
    {
      key: "hint",
      label: "Start the remote side with",
      control: "output",
      mono: true,
      value: delveServerCommand,
      hint: "Delve 1.7.3 or later; dlv exec ./app or dlv attach <pid> take the same flags",
    },
    localRootField,
    remoteRootField("e.g. /go/src/app"),
  ],
  commandLine: () => null,
};

// ---------------------------------------------------------------------------
// Python remote (debugpy --listen)

export function debugpyServerCommand(p: Params): string {
  return `python -m debugpy --listen 0.0.0.0:${portOf(p, 5678)} --wait-for-client app.py`;
}

export const pythonRemoteType: RunConfigTypeContribution = {
  id: PYTHON_REMOTE,
  label: "Python Remote Debug (debugpy)",
  icon: "file-python",
  description: "Attach to a Python process listening with debugpy here or on another machine",
  defaults: { host: "localhost", port: "5678" },
  debugOnly: true,
  debugAdapter: "debugpy",
  fields: [
    hostField,
    portField,
    {
      key: "hint",
      label: "Start the remote side with",
      control: "output",
      mono: true,
      value: debugpyServerCommand,
      hint: "pip install debugpy on the remote machine",
    },
    localRootField,
    remoteRootField("e.g. /app"),
  ],
  commandLine: () => null,
};

// ---------------------------------------------------------------------------
// Python Debug Server: the IDE's debugpy adapter listens, the program connects with debugpy.connect

/** The line the program runs to connect, in place of PyCharm's `pydevd_pycharm.settrace(...)`. */
export function debugpyConnectLine(p: Params): string {
  const host = connectHost(hostOf(p)).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return `import debugpy; debugpy.connect(("${host}", ${portOf(p, 5678)})); debugpy.wait_for_client()`;
}

/** The host as the URL parser normalises it (`127.1`, `0:0:0:0:0:0:0:1`), IPv6 in brackets; null when not a host. */
function canonicalHost(host: string): string | null {
  try {
    return new URL(`http://${host.includes(":") && !host.startsWith("[") ? `[${host}]` : host}`).hostname;
  } catch {
    return null;
  }
}

/** IPv6 loopback, plain or IPv4-mapped. */
const IPV6_LOOPBACK = /^\[(::1|::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4})\]$/;

/** Where the adapter listens: loopback for a local program, every interface (IPv4 or IPv6) otherwise.
 *  IPv6 loopback listens on 127.0.0.1: debugpy's adapter before 1.8 listens on IPv4 only, and leaves an
 *  `attach` it cannot listen for unanswered. */
function listenAddress(host: string): string {
  const h = canonicalHost(host);
  if (h == null) return host; // Not a host: the port check reports it.
  if (h === "localhost" || IPV6_LOOPBACK.test(h)) return "127.0.0.1";
  if (/^127\./.test(h)) return h;
  return h.startsWith("[") ? "::" : "0.0.0.0";
}

/** The host the program connects to: where the adapter listens for IPv6 loopback, as given otherwise. */
function connectHost(host: string): string {
  const h = canonicalHost(host);
  return h != null && IPV6_LOOPBACK.test(h) ? "127.0.0.1" : host.replace(/^\[(.*)\]$/, "$1");
}

export const pythonDebugServerType: RunConfigTypeContribution = {
  id: PYTHON_DEBUG_SERVER,
  label: "Python Debug Server",
  icon: "file-python",
  description: "Listen for a Python program that connects to the debugger with debugpy.connect",
  defaults: { host: "localhost", port: "5678" },
  debugOnly: true,
  debugAdapter: "debugpy",
  fields: [
    {
      ...hostField,
      label: "IDE host name",
      hint: "The address the program connects to. For a loopback host (localhost, 127.x, ::1) the IDE listens on loopback only; for any other host it listens on all network interfaces, where anyone who reaches the port can connect",
    },
    portField,
    {
      key: "hint",
      label: "Add to the program",
      control: "output",
      mono: true,
      value: debugpyConnectLine,
      hint: "pip install debugpy where the program runs, the same version as the IDE's debugger",
    },
    localRootField,
    remoteRootField("e.g. /app"),
  ],
  commandLine: () => null,
};

/** The Python Debug Server listens again when the program it debugged ends, for the next one to connect. */
export const listensAgain = (rc: Pick<RunConfig, "kind"> | undefined) => rc?.kind === PYTHON_DEBUG_SERVER;

// ---------------------------------------------------------------------------
// Attach to Node.js (inspector)

/** How to start the remote side; with Reconnect automatically, under nodemon, which restarts it on save. */
export function nodeInspectCommand(p: Params): string {
  return `${p.restart === "true" ? "nodemon" : "node"} --inspect=0.0.0.0:${portOf(p, 9229)} app.js`;
}

export const nodeRemoteType: RunConfigTypeContribution = {
  id: NODE_REMOTE,
  label: "Attach to Node.js",
  icon: "file-js",
  description: "Attach to a Node.js process started with --inspect here or on another machine",
  defaults: { host: "localhost", port: "9229" },
  debugOnly: true,
  debugAdapter: "js-debug",
  fields: [
    hostField,
    portField,
    {
      key: "hint",
      label: "Start the remote side with",
      control: "output",
      mono: true,
      value: nodeInspectCommand,
    },
    {
      key: "restart",
      label: "Reconnect automatically",
      control: "checkbox",
      hint: "When the process restarts (nodemon, node --watch, tsx watch), attach to it again with the same breakpoints",
    },
    localRootField,
    remoteRootField("e.g. /usr/src/app"),
  ],
  commandLine: () => null,
};

// ---------------------------------------------------------------------------
// PHP Remote Debug (Xdebug): php-debug listens, the remote PHP connects to it

/** How to start the remote side, so Xdebug connects back to the listening php-debug. */
export function xdebugCommand(p: Params): string {
  return `php -dxdebug.mode=debug -dxdebug.start_with_request=yes -dxdebug.client_port=${portOf(p, 9003)} script.php`;
}

export const phpRemoteType: RunConfigTypeContribution = {
  id: PHP_REMOTE,
  label: "PHP Remote Debug (Xdebug)",
  icon: "file-php",
  description: "Listen for Xdebug connections: debug PHP requests served elsewhere (php-fpm, a container)",
  defaults: { port: "9003" },
  debugOnly: true,
  debugAdapter: "php-debug",
  fields: [
    portField,
    {
      key: "hint",
      label: "Start the remote side with",
      control: "output",
      mono: true,
      value: xdebugCommand,
      hint: "For web requests: the XDEBUG_SESSION cookie or query parameter; point xdebug.client_host at this machine when PHP runs in a container",
    },
    localRootField,
    remoteRootField("e.g. /var/www/html"),
  ],
  commandLine: () => null,
};

// ---------------------------------------------------------------------------
// Attach to Godot (the editor's debug adapter, Editor Settings › Network › Debug Adapter)

export const godotAttachType: RunConfigTypeContribution = {
  id: GODOT_ATTACH,
  label: "Attach to Godot",
  icon: "file-gdscript",
  description: "Debug the game the Godot editor is running, through the editor's debug adapter",
  defaults: { host: "localhost", port: "6006" },
  debugOnly: true,
  debugAdapter: "godot",
  fields: [
    hostField,
    portField,
    {
      key: "hint",
      label: "Before attaching",
      control: "output",
      value: () => "Open the project in the Godot editor and run a scene (F5 / F6)",
    },
  ],
  commandLine: () => null,
};

export const REMOTE_TYPES: readonly RunConfigTypeContribution[] = [
  remoteJvmType,
  goRemoteType,
  pythonRemoteType,
  pythonDebugServerType,
  nodeRemoteType,
  phpRemoteType,
  godotAttachType,
];

export const isRemoteConfig = (c: Pick<RunConfig, "kind">) => REMOTE_TYPES.some((t) => t.id === c.kind);

// ---------------------------------------------------------------------------
// Attach / listen requests

function isAbsolute(p: string) {
  return p.startsWith("/") || /^[A-Za-z]:[\\/]/.test(p);
}

function join(base: string, p: string) {
  if (isAbsolute(p)) return p;
  const rel = p.replace(/^\.\//, "");
  return rel === "." || rel === "" ? base : `${base.replace(/[\\/]$/, "")}/${rel}`;
}

/** Local root (absolute) ↔ remote root, or null when the paths are the same on both sides. */
function rootMapping(p: Params, root: string): { local: string; remote: string } | null {
  const remote = p.remoteRoot?.trim();
  if (!remote) return null;
  const local = p.localRoot?.trim() ? join(root, p.localRoot.trim()) : root;
  return { local, remote };
}

/** `host:port` for `debugServer` (IPv6 literals in brackets). */
export function serverAddress(host: string, port: number): string {
  return `${host.includes(":") && !host.startsWith("[") ? `[${host}]` : host}:${port}`;
}

function requestBase(
  rc: Pick<RunConfig, "name">,
  adapter: string,
  root: string,
  request: "attach" | "launch",
  extra: Record<string, unknown>,
): LaunchConfig {
  return {
    name: rc.name,
    adapter,
    request,
    program: null,
    args: [],
    cwd: root,
    env: {},
    extraJson: JSON.stringify(extra),
  };
}

/** Attach request for a process listening with `debugpy --listen`. */
function debugpyAttach(
  name: string,
  root: string,
  host: string,
  port: number,
  map: { local: string; remote: string } | null,
): LaunchConfig {
  return requestBase({ name }, "debugpy", root, "attach", {
    debugServer: serverAddress(host, port),
    justMyCode: workflowSettings().debugger.skipLibraryCode,
    ...(map ? { pathMappings: [{ localRoot: map.local, remoteRoot: map.remote }] } : {}),
  });
}

/**
 * A Python, Node.js or Go program debugged on a run target (SSH host or container), waiting for the
 * debugger (Run's `debugOnTarget`): debugpy, Node's inspector for js-debug, or Delve's headless server.
 */
export interface TargetAttach {
  name: string;
  adapter: "debugpy" | "js-debug" | "delve";
  hostName: string;
  port: number;
  /** The project folder on the target. */
  remoteRoot: string;
}

export function isTargetAttach(arg: unknown): arg is TargetAttach & { process?: number | null; runConfig?: RunConfig } {
  if (!arg || typeof arg !== "object") return false;
  const a = arg as Partial<TargetAttach>;
  return (
    (a.adapter === "debugpy" || a.adapter === "js-debug" || a.adapter === "delve") &&
    typeof a.port === "number" &&
    typeof a.remoteRoot === "string"
  );
}

/**
 * A PHP program debugged in a container of a run target (Run's `debugOnTarget`): php-debug listens
 * on `port` first, then `startProcess` starts the run whose Xdebug connects to it.
 */
export interface XdebugListen {
  name: string;
  adapter: "php-debug";
  port: number;
  /** `[folder in the container, folder here]` of each mount. */
  mounts: [string, string][];
  /** Starts the run once the debugger listens; `null`: it did not start. */
  startProcess: () => Promise<RunId | null>;
}

export function isXdebugListen(arg: unknown): arg is XdebugListen & { runConfig?: RunConfig } {
  if (!arg || typeof arg !== "object") return false;
  const a = arg as Partial<XdebugListen>;
  return (
    a.adapter === "php-debug" &&
    typeof a.port === "number" &&
    Array.isArray(a.mounts) &&
    typeof a.startProcess === "function"
  );
}

/** Launch request of an `XdebugListen`: php-debug listens, with the container's mounts mapped onto their folders here. */
export function xdebugListenConfig(listen: Pick<XdebugListen, "name" | "port" | "mounts">, root: string): LaunchConfig {
  return requestBase(listen, "php-debug", root, "launch", {
    port: listen.port,
    pathMappings: Object.fromEntries(listen.mounts),
  });
}

/** Attach request of a `TargetAttach`: the project root maps onto the target's folder, as in Attach to Node.js. */
export function targetAttachConfig(target: TargetAttach, root: string): LaunchConfig {
  if (target.adapter === "debugpy")
    return debugpyAttach(target.name, root, target.hostName, target.port, { local: root, remote: target.remoteRoot });
  const params = { host: target.hostName, port: String(target.port), remoteRoot: target.remoteRoot };
  if (target.adapter === "delve")
    return remoteAttachConfig({ name: target.name, kind: GO_REMOTE, params } as unknown as RunConfig, root)!;
  const launch = remoteAttachConfig({ name: target.name, kind: NODE_REMOTE, params } as unknown as RunConfig, root)!;
  // The program waits at its first line (`--inspect-brk`) only until the breakpoints are set.
  return { ...launch, extraJson: JSON.stringify({ ...JSON.parse(launch.extraJson!), continueOnAttach: true }) };
}

/**
 * The request of a Go / Python / Node.js / PHP remote configuration. Delve's headless
 * server and `debugpy --listen` speak DAP themselves (`debugServer` connects there);
 * js-debug runs here and connects to the inspector. PHP Remote Debug is the one
 * `launch`: php-debug is the side that listens, and each Xdebug connection becomes
 * a thread, so nothing attaches and no program is named.
 */
export function remoteAttachConfig(rc: RunConfig, root: string): LaunchConfig | null {
  const p = rc.params ?? {};
  const host = hostOf(p);
  const map = rootMapping(p, root);
  const skip = workflowSettings().debugger.skipLibraryCode;
  switch (rc.kind) {
    case GO_REMOTE:
      return requestBase(rc, "delve", root, "attach", {
        debugServer: serverAddress(host, portOf(p, 2345)),
        mode: "remote",
        ...(map ? { substitutePath: [{ from: map.local, to: map.remote }] } : {}),
      });
    case PYTHON_REMOTE:
      return debugpyAttach(rc.name, root, host, portOf(p, 5678), map);
    case PYTHON_DEBUG_SERVER:
      // debugpy's listen mode has no authentication: other machines only when the program runs on one.
      return requestBase(rc, "debugpy", root, "attach", {
        listen: { host: listenAddress(host), port: portOf(p, 5678) },
        redirectOutput: true,
        justMyCode: skip,
        ...(map ? { pathMappings: [{ localRoot: map.local, remoteRoot: map.remote }] } : {}),
      });
    case GODOT_ATTACH:
      return requestBase(rc, "godot", root, "attach", {
        debugServer: serverAddress(host, portOf(p, 6006)),
        project: root,
      });
    case NODE_REMOTE:
      return requestBase(rc, "js-debug", root, "attach", {
        type: "pwa-node",
        address: host,
        port: portOf(p, 9229),
        // On a loopback address (a published container port, an SSH tunnel) js-debug makes the
        // program require its child-process bootloader by a path on this machine. Behind a
        // remote root that path is missing: tsx's esbuild worker dies of it and the program
        // waits for that worker forever.
        ...(map ? { localRoot: map.local, remoteRoot: map.remote, autoAttachChildProcesses: false } : {}),
        skipFiles: skip ? ["<node_internals>/**", "**/node_modules/**"] : [],
        ...(p.restart === "true" ? { restart: true } : {}),
      });
    case PHP_REMOTE:
      return requestBase(rc, "php-debug", root, "launch", {
        port: portOf(p, 9003),
        ...(map ? { pathMappings: { [map.remote]: map.local } } : {}),
      });
    default:
      return null;
  }
}

/** Attach to Node.js with Reconnect automatically: js-debug attaches each restarted process in a new child session. */
export const reconnects = (rc: Pick<RunConfig, "kind" | "params"> | undefined) =>
  rc?.kind === NODE_REMOTE && rc.params?.restart === "true";

/**
 * What a session of `rc` shows while nothing is suspended, when it waits for the debuggee to connect.
 * `reconnecting`: the process it attached to has ended and none is attached yet.
 */
export function remoteWaitingNote(
  rc: Pick<RunConfig, "kind" | "params"> | undefined,
  reconnecting = false,
  connecting = false,
): string | null {
  const p = rc?.params ?? {};
  if (listensAgain(rc)) {
    if (!connecting) return null;
    const address = serverAddress(connectHost(hostOf(p)), portOf(p, 5678));
    const line = debugpyConnectLine(p);
    return tx`Waiting for process connection on ${address}…` + "\n" + tx`Add to the program: ${line}`;
  }
  if (reconnects(rc))
    return reconnecting ? tx`Waiting to reconnect to Node.js on ${serverAddress(hostOf(p), portOf(p, 9229))}` : null;
  if (rc?.kind !== PHP_REMOTE) return null;
  return tx`Listening for Xdebug on port ${portOf(p, 9003)}`;
}

/** What a Remote JVM Debug configuration attaches to (before the listen mode relay). */
export function remoteJvmTarget(rc: RunConfig): { mode: JdwpMode; host: string; port: number; module: string } {
  const p = rc.params ?? {};
  return {
    mode: p.mode === "listen" ? "listen" : "attach",
    host: hostOf(p),
    port: portOf(p, 5005),
    module: p.module?.trim() ?? "",
  };
}
