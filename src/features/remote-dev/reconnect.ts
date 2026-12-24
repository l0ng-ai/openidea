/**
 * A remote window whose connection ends on its own (network loss, sleep, the host or its server
 * went away): marks it lost, reconnects a few times in the background, then offers Reconnect.
 */
import { executeAction } from "@/platform/actions";
import { onIdeEvent } from "@/platform/ipc";
import { setContext } from "@/platform/context";
import { tx } from "@/platform/i18n";
import { reconnectRemote, useRemote } from "@/platform/remote";
import { maybeEditorService, notifications } from "@/workbench/contributions";
import { confirm } from "@/workbench/messages";
import { openDevContainerConfig } from "@/workbench/devcontainerResources";

/** Waits before each automatic attempt, as VS Code Remote and Gateway retry with back-off. */
export const RETRY_DELAYS_MS = [2_000, 5_000, 15_000];
/** Slow background reattach interval after initial fast retries fail (covers sleep / long Wi-Fi outages). */
export const PASSIVE_RECONNECT_MS = 60_000;
const KEY = "remote.connection";

let generation = 0;

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const unsaved = () => maybeEditorService()?.dirtyDocumentIds?.().length ?? 0;

function notifyLost(host: string, error?: unknown, takenOver = false) {
  notifications().notify({
    key: KEY,
    group: "remote",
    level: takenOver ? "warning" : "error",
    title: takenOver ? tx("Another window took over this remote session") : tx`Lost the connection to ${host}`,
    body:
      error !== undefined
        ? errorText(error)
        : takenOver
          ? tx`Your project is still running on ${host}. This window will not reconnect automatically.`
          : undefined,
    actions: [{ label: tx("Reconnect"), run: () => void reconnectNow() }],
  });
}

function notifyOomKilled(message: string, configPath: string | null | undefined, localFolder: string | null) {
  const actions: Array<{ label: string; run: () => void }> = [];
  if (configPath) {
    actions.push({
      label: tx("Open Configuration"),
      run: () => void openDevContainerConfig(configPath, localFolder),
    });
  }
  actions.push(
    { label: tx("Open Services"), run: () => void executeAction("services.show") },
    { label: tx("Reconnect"), run: () => void reconnectNow() },
  );
  notifications().notify({
    key: KEY,
    group: "remote",
    level: "error",
    title: tx("Dev container ran out of memory"),
    body: message,
    actions,
  });
}

/** Reconnect to Remote Host: asks first when reopening the project would drop unsaved edits. */
export async function reconnectNow(): Promise<void> {
  const { lost, reconnecting, takenOver } = useRemote.getState();
  if (!lost || reconnecting) return;
  const count = unsaved();
  if (
    (takenOver || count > 0) &&
    !(await confirm({
      title: tx("Reconnect to Remote Host"),
      message: takenOver
        ? count > 0
          ? tx`Reconnecting disconnects the other window. Unsaved edits in ${count} files in this window may be lost.`
          : tx("Reconnecting takes over the remote session and disconnects the other window.")
        : tx`Reconnecting opens the project again. Unsaved changes in ${count} files can't be saved to ${lost} and will be lost.`,
      ok: tx("Reconnect"),
      icon: "warning",
    }))
  )
    return;
  generation++;
  notifications().expire?.(KEY);
  try {
    await reconnectRemote();
  } catch (e) {
    notifyLost(lost, e, takenOver);
  }
}

async function retry(host: string, run: number, wait: (ms: number) => Promise<void>) {
  // Reopening the project would drop edits that can no longer be saved: leave that to the user.
  if (unsaved() > 0) return notifyLost(host);
  let last: unknown;
  for (const ms of RETRY_DELAYS_MS) {
    // oxlint-disable-next-line no-await-in-loop -- each delay precedes its attempt; generation and unsaved state are rechecked only after the wait.
    await wait(ms);
    if (run !== generation || useRemote.getState().lost !== host) return;
    // Edited while waiting: the same applies.
    if (unsaved() > 0) return notifyLost(host, last);
    try {
      // oxlint-disable-next-line no-await-in-loop -- join an online/focus attempt already in flight, or finish this one, before the next delayed retry
      await reconnectRemote();
      return;
    } catch (e) {
      last = e;
    }
  }
  if (run === generation) notifyLost(host, last);
}

export function installReconnect(
  wait: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): () => void {
  let passiveTimer: ReturnType<typeof setInterval> | undefined;
  const clearPassive = () => {
    if (passiveTimer !== undefined) {
      clearInterval(passiveTimer);
      passiveTimer = undefined;
    }
  };
  const tryPassiveReconnect = () => {
    const { lost, reconnecting, takenOver } = useRemote.getState();
    if (!lost || reconnecting || takenOver || unsaved() > 0) return;
    void reconnectRemote().then(
      () => notifications().expire?.(KEY),
      () => {},
    );
  };
  const offEvent = onIdeEvent("remoteConnectionLost", (e) => {
    const state = useRemote.getState();
    if (state.session?.host !== e.host || state.takenOver) return;
    const takenOver = e.takenOver === true;
    const run = ++generation;
    useRemote.setState({ lost: e.host, takenOver, irohLink: null });
    if (!takenOver && e.oomMessage) {
      clearPassive();
      const localFolder = state.session.target.kind === "devContainer" ? state.session.target.folder : null;
      notifyOomKilled(e.oomMessage, e.oomConfigPath, localFolder);
      return;
    }
    if (!takenOver) {
      void retry(e.host, run, wait).then(() => {
        if (run === generation && useRemote.getState().lost === e.host && !useRemote.getState().takenOver) {
          clearPassive();
          passiveTimer = setInterval(tryPassiveReconnect, PASSIVE_RECONNECT_MS);
        }
      });
    }
  });
  const sync = (s: ReturnType<typeof useRemote.getState>, prev?: ReturnType<typeof useRemote.getState>) => {
    if (s.lost !== prev?.lost) {
      setContext("remoteConnectionLost", s.lost !== null);
      if (!s.lost) {
        clearPassive();
        notifications().expire?.(KEY);
      }
    }
    if (s.lost && s.takenOver && (!prev?.takenOver || s.lost !== prev.lost)) {
      clearPassive();
      notifyLost(s.lost, undefined, true);
    }
  };
  sync(useRemote.getState());
  const offState = useRemote.subscribe(sync);
  if (typeof window !== "undefined") {
    window.addEventListener("online", tryPassiveReconnect);
    window.addEventListener("focus", tryPassiveReconnect);
  }
  return () => {
    generation++;
    clearPassive();
    if (typeof window !== "undefined") {
      window.removeEventListener("online", tryPassiveReconnect);
      window.removeEventListener("focus", tryPassiveReconnect);
    }
    offEvent();
    offState();
  };
}
