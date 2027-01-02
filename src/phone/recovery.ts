import { useProject } from "@/platform/project";
import { lastPhoneProject } from "./project";
import {
  phoneConnect,
  phoneDisconnect,
  reopenOnPhone,
  routeToDesktop,
  serverStopped,
  type PhoneSession,
} from "./route";
import { phoneParticipants, usePhoneRecovery, type RecoveryPhase } from "./session";
import type { AndroidNetworkChangeDetail } from "./androidEvents";

const CONNECTING_DELAY_MS = 2_000;
const SLOW_DELAY_MS = 15_000;
const FAILED_DELAY_MS = 30_000;
const MIN_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 5_000;

function jitter(ms: number): number {
  return Math.round(ms * (0.85 + Math.random() * 0.15));
}

/**
 * Own one outage. A new route may serve ordinary commands only once its project matches.
 * With `viewOnly`, the connection itself is still up (only this view's backend was lost), so it
 * stays open for the other views on it.
 */
export function recoverPhone(
  previous: PhoneSession,
  path: string,
  restored: (session: PhoneSession) => void,
  leave: () => void,
  takenOver = false,
  viewOnly = false,
) {
  const project = useProject.getState().project!;
  let stopped = false;
  let failed = false;
  let delay = MIN_BACKOFF_MS;
  let attempt: AbortController | undefined;
  let reconnecting = previous;
  let timer: number | undefined;
  let deadlines: number[] = [];

  function clearTimers() {
    window.clearTimeout(timer);
    deadlines.forEach((t) => window.clearTimeout(t));
    deadlines = [];
  }
  function pause() {
    attempt?.abort();
    attempt = undefined;
    for (const p of phoneParticipants) p.pause?.();
    if (!viewOnly) void phoneDisconnect(reconnecting);
  }
  function stop() {
    if (stopped) return;
    stopped = true;
    clearTimers();
    attempt?.abort();
    window.removeEventListener("online", wake);
    window.removeEventListener("offline", onOffline);
    window.removeEventListener("openidea:network-change", onAndroidNetwork);
    document.removeEventListener("visibilitychange", onVisibility);
    unsubscribe();
    usePhoneRecovery.setState({ current: null });
  }
  function switchProject() {
    if (stopped) return;
    stop();
    leave();
  }
  function retryNow(startServer = false) {
    if (stopped) return;
    // Allow forcing a fresh attempt during slow/stalled weak-network states too.
    if (attempt) {
      pause();
    }
    start(startServer);
  }
  function show(phase: RecoveryPhase) {
    usePhoneRecovery.setState({
      current: { phase, leave: switchProject, retry: () => retryNow(phase === "stopped") },
    });
  }
  function fail(phase: "failed" | "stopped" = "failed") {
    failed = true;
    clearTimers();
    pause();
    show(phase);
  }
  function armDeadlines() {
    clearTimers();
    if (!navigator.onLine) {
      deadlines = [window.setTimeout(() => show("offline"), CONNECTING_DELAY_MS)];
      return;
    }
    deadlines = [
      window.setTimeout(() => show("connecting"), CONNECTING_DELAY_MS),
      window.setTimeout(() => show("slow"), SLOW_DELAY_MS),
      window.setTimeout(() => fail("failed"), FAILED_DELAY_MS),
    ];
  }
  function start(startServer = false) {
    if (stopped || attempt) return;
    takenOver = false;
    const shown = usePhoneRecovery.getState().current?.phase;
    const hadVisible = shown !== undefined && shown !== "silent";
    failed = false;
    delay = MIN_BACKOFF_MS;
    if (!navigator.onLine) {
      show(hadVisible ? "offline" : "silent");
      if (!hadVisible && !document.hidden) armDeadlines();
      else clearTimers();
      return;
    }
    show(hadVisible ? "connecting" : "silent");
    if (!document.hidden) armDeadlines();
    void tryConnect(startServer);
  }
  function onOffline() {
    if (stopped || takenOver) return;
    const phase = usePhoneRecovery.getState().current?.phase;
    if (phase === "stopped") return;
    clearTimers();
    pause();
    failed = false;
    if (phase && phase !== "silent") show("offline");
    else if (!document.hidden) armDeadlines();
  }
  function onVisibility() {
    if (stopped || takenOver) return;
    const phase = usePhoneRecovery.getState().current?.phase;
    if (phase === "stopped") return;
    if (document.hidden) {
      // Do not burn through the failure timeout while the app is backgrounded.
      clearTimers();
      return;
    }
    wake();
  }
  function wake() {
    if (
      takenOver ||
      document.hidden ||
      !navigator.onLine ||
      stopped ||
      usePhoneRecovery.getState().current?.phase === "stopped"
    )
      return;
    const phase = usePhoneRecovery.getState().current?.phase;
    if (failed || phase === "offline" || deadlines.length === 0) {
      if (attempt) pause();
      start();
    } else {
      void tryConnect();
    }
  }
  function schedule() {
    if (stopped || failed || !navigator.onLine || document.hidden) return;
    window.clearTimeout(timer);
    timer = window.setTimeout(tryConnect, jitter(delay));
    delay = Math.min(MAX_BACKOFF_MS, delay * 2);
  }
  async function tryConnect(startServer = false) {
    if (attempt || failed || stopped || document.hidden || !navigator.onLine) return;
    window.clearTimeout(timer);
    attempt = new AbortController();
    const { signal } = attempt;
    try {
      const session = { ...(await phoneConnect(previous.id, startServer)), view: previous.view };
      if (signal.aborted) return;
      reconnecting = session;
      if (session.id !== previous.id || session.host !== previous.host || session.transport !== previous.transport)
        return fail();
      const info = await reopenOnPhone(session, path);
      if (signal.aborted) return;
      if (info.root !== project.root || info.trusted !== project.trusted || path !== lastPhoneProject()) return fail();
      routeToDesktop(session);
      await Promise.all([...phoneParticipants].map((p) => p.resume(signal)));
      if (signal.aborted) return;
      attempt = undefined;
      stop();
      restored(session);
    } catch (error) {
      if (signal.aborted) return;
      if (previous.host && previous.transport === "ssh" && serverStopped(error)) return fail("stopped");
      pause();
      if (!navigator.onLine) {
        clearTimers();
        show("offline");
        return;
      }
      schedule();
    }
  }
  function onAndroidNetwork(event: Event) {
    const detail = (event as CustomEvent<AndroidNetworkChangeDetail>).detail;
    if (!detail) return;
    if (!detail.online) {
      onOffline();
    } else if (detail.changed) {
      // A fresh interface (e.g. Wi-Fi <-> 5G) invalidates any half-open socket attempt: restart immediately.
      if (attempt) pause();
      wake();
    }
  }
  const unsubscribe = useProject.subscribe((s) => {
    if (s.project?.root !== project.root) stop();
  });
  window.addEventListener("online", wake);
  window.addEventListener("offline", onOffline);
  window.addEventListener("openidea:network-change", onAndroidNetwork);
  document.addEventListener("visibilitychange", onVisibility);
  if (takenOver) fail();
  else {
    pause();
    start();
  }
  return {
    stop,
    lost(takeover: boolean) {
      if (takeover && !stopped) {
        takenOver = true;
        return fail();
      }
      if (!stopped && !failed && attempt) {
        pause();
        schedule();
      }
    },
  };
}
