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
import { phoneParticipants, usePhoneRecovery } from "./session";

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
  let delay = 1000;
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
    document.removeEventListener("visibilitychange", wake);
    unsubscribe();
    usePhoneRecovery.setState({ current: null });
  }
  function switchProject() {
    if (stopped) return;
    stop();
    leave();
  }
  function show(phase: "silent" | "connecting" | "slow" | "failed" | "stopped") {
    usePhoneRecovery.setState({ current: { phase, leave: switchProject, retry: () => start(phase === "stopped") } });
  }
  function fail(phase: "failed" | "stopped" = "failed") {
    failed = true;
    clearTimers();
    pause();
    show(phase);
  }
  function start(startServer = false) {
    if (stopped || attempt) return;
    takenOver = false;
    show(failed ? "connecting" : "silent");
    failed = false;
    delay = 1000;
    clearTimers();
    deadlines = [
      window.setTimeout(() => show("connecting"), 2000),
      window.setTimeout(() => show("slow"), 15000),
      window.setTimeout(fail, 30000),
    ];
    void tryConnect(startServer);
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
    if (failed) start();
    else void tryConnect();
  }
  function schedule() {
    window.clearTimeout(timer);
    timer = window.setTimeout(tryConnect, delay);
    delay = Math.min(5000, delay * 2);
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
      schedule();
    }
  }
  const unsubscribe = useProject.subscribe((s) => {
    if (s.project?.root !== project.root) stop();
  });
  window.addEventListener("online", wake);
  document.addEventListener("visibilitychange", wake);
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
