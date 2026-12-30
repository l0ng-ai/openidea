/**
 * PhpStorm's Start Listening for PHP Debug Connections: php-debug listens on Xdebug's port without
 * a run configuration, and each request Xdebug starts becomes a thread of that one session. When
 * PHP runs in a Docker or Compose run target (Settings › PHP), the container's mounts map its paths
 * onto the project. The main toolbar button is not in the default toolbar: Customize Main Toolbar
 * adds it.
 */
import { tx } from "@/platform/i18n";
import { call, commands, isTauri, type RunConfig } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { PHP_REMOTE, xdebugListenConfig } from "./remote";
import { isLive, startSession, stopSession, useDebug, type DebugSession } from "./state";

export const LISTEN_ACTION = "debug.togglePhpListening";
export const LISTEN_WIDGET = "debug.phpListening";
const CONFIG_ID = "debug:php-listening";
/** Xdebug 3's default `xdebug.client_port`. */
export const XDEBUG_PORT = 9003;

const listens = (s: DebugSession) => s.runConfig?.id === CONFIG_ID && isLive(s);

export const listeningSession = (): DebugSession | null =>
  Object.values(useDebug.getState().sessions).find(listens) ?? null;

export const useListening = (): boolean => useDebug((s) => Object.values(s.sessions).some(listens));

function listenConfig(): RunConfig {
  return {
    id: CONFIG_ID,
    name: tx("PHP Debug Connections"),
    kind: PHP_REMOTE,
    command: "",
    args: [],
    cwd: null,
    env: {},
    detected: false,
    isTest: false,
    debugAdapter: "php-debug",
    params: { port: String(XDEBUG_PORT) },
    // The Debug tool window shows once Xdebug connects and stops at a breakpoint.
    openToolWindow: false,
  };
}

/** `[folder in the container, folder here]` of the PHP run target's mounts; none when PHP runs here. */
async function containerMounts(): Promise<[string, string][]> {
  const target = useProject.getState().settings?.languages?.php?.runTarget?.trim();
  if (!target || target === "local" || !isTauri()) return [];
  try {
    return (await call(commands.runContainerXdebug(target))).mounts;
  } catch {
    // Not a container (WSL, SSH): its paths are the project's own or need a run configuration.
    return [];
  }
}

/** Starts listening, or stops the session that listens. */
export async function togglePhpListening(): Promise<void> {
  const live = listeningSession();
  if (live) {
    await stopSession(live.id);
    return;
  }
  const root = useProject.getState().project?.root;
  if (!root) return;
  const config = listenConfig();
  const launch = xdebugListenConfig({ name: config.name, port: XDEBUG_PORT, mounts: await containerMounts() }, root);
  await startSession(launch, { runConfig: config });
}
