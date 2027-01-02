/**
 * Logcat tool window state: the device being watched, the lines streamed from it
 * and the filters over them. The stream itself lives in the view (one per window).
 */
import { create } from "zustand";
import type { AndroidDevice, BootedSimulator, LogcatLevel, LogcatLine } from "@/platform/ipc";
import { loadFilters } from "./history";
import { LineBuffer } from "./lines";

/** Picker value of a simulator; an Android serial never starts with it. */
export const IOS_PREFIX = "ios:";

/** The simulator UDID a picker value names, or `null` for an Android serial. */
export function simulatorUdid(serial: string): string | null {
  return serial.startsWith(IOS_PREFIX) ? serial.slice(IOS_PREFIX.length) : null;
}

/** Kept lines; a chatty device must not grow the buffer without bound. */
export const MAX_LINES = 20_000;

export type LogcatStatus = "idle" | "running" | "error";

/** A line plus the identity the list needs: the buffer drops old lines from the
 * front, so the index is not stable. */
export interface LogcatRow extends LogcatLine {
  id: number;
}

interface LogcatState {
  devices: AndroidDevice[];
  /** Booted iOS Simulators (macOS only; always empty elsewhere). */
  simulators: BootedSimulator[];
  devicesError: string | null;
  loadingDevices: boolean;
  /** `adb -s` value of the device being watched, or `ios:<udid>` for a simulator. */
  serial: string | null;
  /** Drop lines below this level. */
  level: LogcatLevel;
  /** Filter expression: `tag:`, `message:`, `-term`, … (see `query.ts`). */
  query: string;
  /** Bumped to apply an unchanged filter again: `age:` then counts back from now. */
  applied: number;
  /** Filters used before, newest first; ↑/↓ and the toolbar list walk it. */
  history: string[];
  /** Freeze the view: lines keep arriving but are only applied when resumed. */
  paused: boolean;
  /** Keep the view on the last line; scrolling up turns it off, the icon turns it back on. */
  follow: boolean;
  status: LogcatStatus;
  error: string | null;
  lines: LineBuffer<LogcatRow>;
}

export const useLogcat = create<LogcatState>(() => ({
  devices: [],
  simulators: [],
  devicesError: null,
  loadingDevices: false,
  serial: null,
  level: "verbose",
  query: "",
  applied: 0,
  history: loadFilters(),
  paused: false,
  follow: true,
  status: "idle",
  error: null,
  lines: LineBuffer.empty(MAX_LINES),
}));

/** Lines received while paused, applied on resume. */
let pending = LineBuffer.empty<LogcatRow>(MAX_LINES);

/** Row ids keep growing: a reopened window's stale keys can never collide. */
let nextId = 0;

/**
 * Applies a stream batch. While paused the lines wait in `pending` instead, so
 * resuming shows what happened meanwhile rather than a hole.
 */
export function appendLines(batch: LogcatLine[]) {
  const rows = batch.map((line) => ({ ...line, id: ++nextId }));
  const { paused } = useLogcat.getState();
  if (paused) {
    pending = pending.append(rows);
    return;
  }
  useLogcat.setState((s) => ({ lines: s.lines.append(rows) }));
}

export function setPaused(paused: boolean) {
  if (!paused && pending.length) {
    const lines = pending;
    pending = LineBuffer.empty<LogcatRow>(MAX_LINES);
    useLogcat.setState((s) => ({ lines: s.lines.append(lines.toArray()), paused }));
    return;
  }
  useLogcat.setState({ paused });
}

export function clearLines() {
  pending = LineBuffer.empty<LogcatRow>(MAX_LINES);
  useLogcat.setState({ lines: LineBuffer.empty(MAX_LINES) });
}

/** Takes fresh device lists, keeping the watched device while it is still there. */
/** The picker's devices that a log can be read from. */
export function usableSerials(devices: readonly AndroidDevice[], simulators: readonly BootedSimulator[]): string[] {
  return [
    ...devices.filter((d) => d.state === "device").map((d) => d.serial),
    ...simulators.map((s) => IOS_PREFIX + s.udid),
  ];
}

export function setDevices(devices: AndroidDevice[], simulators: BootedSimulator[] = []) {
  const { serial, status } = useLogcat.getState();
  const usable = usableSerials(devices, simulators);
  useLogcat.setState({
    devices,
    simulators,
    devicesError: null,
    loadingDevices: false,
    // A device whose stream broke stays selected until it is back.
    serial: serial !== null && (status === "error" || usable.includes(serial)) ? serial : (usable[0] ?? null),
  });
}

export function setDevicesError(message: string) {
  useLogcat.setState({ devicesError: message, loadingDevices: false });
}

export function setStatus(status: LogcatStatus, error: string | null = null) {
  useLogcat.setState({ status, error });
}

export function resetLogcat() {
  pending = LineBuffer.empty<LogcatRow>(MAX_LINES);
  useLogcat.setState({
    devices: [],
    simulators: [],
    devicesError: null,
    loadingDevices: false,
    serial: null,
    paused: false,
    status: "idle",
    error: null,
    lines: LineBuffer.empty(MAX_LINES),
  });
}
