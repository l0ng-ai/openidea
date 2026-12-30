/**
 * Breakpoints of the open project: persisted per project in localStorage and
 * mirrored to the backend (`debugSetBreakpoints`) whenever a file's list changes.
 * The backend keeps them across sessions and returns verification states.
 */
import { create } from "zustand";
import { markedFilesSettled } from "@/editor/core/markedFiles";
import { movedPath } from "@/platform/fileOps";
import { useProject } from "@/platform/project";
import { call, commands, isTauri, type FileMove } from "@/platform/ipc";
import { sameLineMark, sanitizeLineMark } from "@/platform/lineMark";
import {
  changesDebugger,
  makeBreakpoint,
  newBreakpointId,
  sameEntries,
  sortByLine,
  toBackend,
  toggleLine,
  type BreakpointEntry,
  type BreakpointStatus,
} from "./model";

interface BreakpointState {
  /** Project root the breakpoints belong to (storage key). */
  root: string | null;
  byFile: Record<string, BreakpointEntry[]>;
  /** Those whose line a reload took away: the debugger doesn't get them until their line is back. */
  lost: Record<string, BreakpointEntry[]>;
  /** Verification state by breakpoint id. */
  status: Record<string, BreakpointStatus>;
  muted: boolean;
}

export const useBreakpoints = create<BreakpointState>(() => ({
  root: null,
  byFile: {},
  lost: {},
  status: {},
  muted: false,
}));

const STORAGE_PREFIX = "openidea.debugger.breakpoints:";

interface Persisted {
  muted?: boolean;
  files?: Record<string, BreakpointEntry[]>;
  lost?: Record<string, BreakpointEntry[]>;
}

function persist() {
  const { root, byFile, lost, muted } = useBreakpoints.getState();
  if (!root) return;
  try {
    const files = Object.fromEntries(Object.entries(byFile).filter(([, l]) => l.length));
    localStorage.setItem(STORAGE_PREFIX + root, JSON.stringify({ muted, files, lost } satisfies Persisted));
  } catch {
    // Storage full / unavailable: breakpoints just don't survive a restart.
  }
}

function sanitize(raw: unknown): BreakpointEntry[] {
  if (!Array.isArray(raw)) return [];
  return sortByLine(
    raw
      .filter(
        (b): b is BreakpointEntry => !!b && typeof b === "object" && Number.isInteger((b as BreakpointEntry).line),
      )
      .map((b) => ({
        ...makeBreakpoint(b.line),
        ...(typeof b.id === "string" ? { id: b.id } : {}),
        enabled: b.enabled !== false,
        condition: typeof b.condition === "string" ? b.condition : null,
        logMessage: typeof b.logMessage === "string" ? b.logMessage : null,
        ...(typeof b.logExpression === "string" && b.logExpression ? { logExpression: b.logExpression } : {}),
        hitCondition: typeof b.hitCondition === "string" ? b.hitCondition : null,
        ...(b.temporary === true ? { temporary: true } : {}),
        // Before "Suspend" was its own option, a log message meant "log instead of suspending".
        ...(b.suspend === false || (b.suspend === undefined && typeof b.logMessage === "string" && b.logMessage.trim())
          ? { suspend: false }
          : {}),
        ...(b.suspendPolicy === "thread" ? { suspendPolicy: "thread" as const } : {}),
        ...(b.logHit === true ? { logHit: true } : {}),
        ...(typeof b.description === "string" && b.description ? { description: b.description } : {}),
        ...(typeof b.group === "string" && b.group ? { group: b.group } : {}),
        ...sanitizeLineMark(b),
      })),
  );
}

function sanitizeFiles(files: unknown): Record<string, BreakpointEntry[]> {
  const lists = Object.entries(files ?? {}).map(([path, list]) => [path, sanitize(list)] as const);
  return Object.fromEntries(lists.filter(([, list]) => list.length));
}

/** Loads the project's breakpoints and pushes them all to the backend. */
export function loadBreakpoints(root: string | null) {
  let byFile: Record<string, BreakpointEntry[]> = {};
  let lost: Record<string, BreakpointEntry[]> = {};
  let muted = false;
  if (root) {
    try {
      const data = JSON.parse(localStorage.getItem(STORAGE_PREFIX + root) ?? "{}") as Persisted;
      muted = !!data.muted;
      byFile = sanitizeFiles(data.files);
      lost = sanitizeFiles(data.lost);
    } catch {
      byFile = {};
    }
  }
  const previous = Object.keys(useBreakpoints.getState().byFile);
  useBreakpoints.setState({ root, byFile, lost, muted, status: {} });
  // The backend may still hold files this window no longer lists (a reloaded window).
  void replaceBreakpoints().catch((e) => console.warn("debugReplaceBreakpoints failed", e));
  for (const path of new Set([...previous, ...Object.keys(byFile)])) scheduleSync(path);
}

// --- backend sync -------------------------------------------------------------

const timers = new Map<string, ReturnType<typeof setTimeout>>();
/** Ids in the order last sent per file (backend states are index-aligned). */
const sent = new Map<string, string[]>();
const inFlight = new Map<string, Promise<void>>();
let flushing: Promise<void> | null = null;
const SYNC_DELAY = 120;

export function scheduleSync(path: string) {
  clearTimeout(timers.get(path));
  timers.set(
    path,
    setTimeout(() => {
      timers.delete(path);
      void syncFile(path).catch((e) => console.warn("debugSetBreakpoints failed", e));
    }, SYNC_DELAY),
  );
}

/** Drain debounced edits before the backend takes its startup breakpoint snapshot. */
export function flushBreakpoints(): Promise<void> {
  // Concurrent session starts must not keep adding work to each other's drain.
  if (flushing) return flushing;
  flushing = drainBreakpoints().finally(() => {
    flushing = null;
  });
  return flushing;
}

async function drainBreakpoints() {
  const marked = () => Object.keys(withLost(useBreakpoints.getState()));
  await markedFilesSettled(marked);
  let paths = new Set([...timers.keys(), ...inFlight.keys(), ...Object.keys(useBreakpoints.getState().byFile)]);
  while (paths.size) {
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
    // oxlint-disable-next-line no-await-in-loop -- the debounce drain must repeat: syncing can schedule new timers, so the next batch is recomputed only after this one settles
    await Promise.all([...paths].map((path) => syncFile(path)));
    // oxlint-disable-next-line no-await-in-loop -- a file can change again meanwhile, and its lines are sent then
    await markedFilesSettled(marked);
    paths = new Set([...timers.keys(), ...inFlight.keys()]);
  }
  // The new session gets exactly the files listed here, even if a removal never reached the
  // backend (#6116). Failing that, the session still starts with what the backend has.
  await replaceBreakpoints().catch((e) => console.warn("debugReplaceBreakpoints failed", e));
}

/** Makes this window's whole list the backend's: files it no longer lists are cleared there. */
async function replaceBreakpoints() {
  // Without a project (before one opens, after it closes) the backend holds no breakpoints for
  // this window and has none to clear.
  const { root, byFile, muted } = useBreakpoints.getState();
  if (!isTauri() || root === null || useProject.getState().project?.trusted === false) return;
  const files = Object.fromEntries(Object.entries(byFile).map(([path, list]) => [path, toBackend(list, muted, path)]));
  await call(commands.debugReplaceBreakpoints(files));
}

export function syncFile(path: string): Promise<void> {
  const previous = inFlight.get(path) ?? Promise.resolve();
  const next = previous.catch(() => {}).then(() => sendFile(path));
  inFlight.set(path, next);
  void next
    .finally(() => {
      if (inFlight.get(path) === next) inFlight.delete(path);
    })
    .catch(() => {});
  return next;
}

async function sendFile(path: string) {
  // After the project closes, the files it had breakpoints in are rescheduled with empty lists;
  // the backend no longer has the project to clear them in.
  const { root, byFile, muted } = useBreakpoints.getState();
  if (!isTauri() || root === null || useProject.getState().project?.trusted === false) return;
  const list = byFile[path] ?? [];
  sent.set(
    path,
    list.map((b) => b.id),
  );
  const states = await call(commands.debugSetBreakpoints(path, toBackend(list, muted, path)));
  applyStates(path, states);
}

/** Re-reads verification states after a `breakpointsChanged` event. */
export async function refreshStates(path: string) {
  if (!isTauri()) return;
  try {
    applyStates(path, await call(commands.debugBreakpointStates(path)));
  } catch (e) {
    console.warn("debugBreakpointStates failed", e);
  }
}

export function applyStates(path: string, states: Array<{ line: number; verified: boolean; message: string | null }>) {
  const ids = sent.get(path) ?? (useBreakpoints.getState().byFile[path] ?? []).map((b) => b.id);
  useBreakpoints.setState((s) => {
    const status = { ...s.status };
    states.forEach((st, i) => {
      const id = ids[i];
      if (id) status[id] = { verified: st.verified, message: st.message, line: st.line };
    });
    return { status };
  });
}

/** Marks every breakpoint unverified (no session is running). */
export function resetStatuses() {
  useBreakpoints.setState({ status: {} });
}

// --- mutations ----------------------------------------------------------------

function withFile(files: Record<string, BreakpointEntry[]>, path: string, list: BreakpointEntry[]) {
  const { [path]: _, ...rest } = files;
  return list.length ? { ...rest, [path]: list } : rest;
}

/** Replaces all of a file's breakpoints, the lost ones too. */
export function setAllBreakpoints(path: string, all: readonly BreakpointEntry[], sync = true) {
  const current = allBreakpointsOf(path);
  const live = sortByLine(all.filter((b) => !b.lost));
  const lost = all.filter((b) => b.lost);
  const next = [...live, ...lost];
  const same = sameEntries(breakpointsOf(path), live);
  if (same && sameEntries(current, next) && current.every((b, i) => sameLineMark(b, next[i]!))) return;
  useBreakpoints.setState((s) => ({ byFile: withFile(s.byFile, path, live), lost: withFile(s.lost, path, lost) }));
  persist();
  if (sync && !same) scheduleSync(path);
}

function setFile(path: string, list: BreakpointEntry[]) {
  setAllBreakpoints(path, [...list, ...(useBreakpoints.getState().lost[path] ?? [])]);
}

/** The breakpoints on the file's lines. */
export function breakpointsOf(path: string): BreakpointEntry[] {
  return useBreakpoints.getState().byFile[path] ?? [];
}

/** The file's breakpoints, with the lost ones at the end. */
export function allBreakpointsOf(path: string): BreakpointEntry[] {
  return [...breakpointsOf(path), ...(useBreakpoints.getState().lost[path] ?? [])];
}

/** Every file's breakpoints, with the lost ones at the end. */
export const withLost = ({ byFile, lost }: Pick<BreakpointState, "byFile" | "lost">) =>
  Object.fromEntries(
    Object.keys({ ...byFile, ...lost }).map((path) => [path, [...(byFile[path] ?? []), ...(lost[path] ?? [])]]),
  );

export function toggleBreakpoint(path: string, line: number) {
  setFile(path, toggleLine(breakpointsOf(path), line));
}

export function addBreakpoint(path: string, line: number, props: Partial<Omit<BreakpointEntry, "id" | "line">> = {}) {
  const list = breakpointsOf(path).filter((b) => b.line !== line);
  const bp = makeBreakpoint(line, props);
  setFile(path, sortByLine([...list, bp]));
  return bp;
}

export function updateBreakpoint(path: string, id: string, patch: Partial<Omit<BreakpointEntry, "id">>) {
  setAllBreakpoints(
    path,
    allBreakpointsOf(path).map((b) => (b.id === id ? { ...b, ...patch } : b)),
    changesDebugger(patch),
  );
}

/** Moves a breakpoint, or a `copy` of it, to a line of the file that has none. */
export function moveBreakpoint(path: string, id: string, line: number, copy = false) {
  const list = breakpointsOf(path);
  const bp = list.find((b) => b.id === id);
  if (!bp || list.some((b) => b.line === line)) return;
  // The places it had in earlier texts are not those of its new line.
  const { was: _was, adrift: _adrift, ...own } = bp;
  const placed = { ...own, line, id: copy ? newBreakpointId() : id };
  setFile(path, sortByLine([...list.filter((b) => copy || b.id !== id), placed]));
}

export function removeBreakpoint(path: string, id: string) {
  setAllBreakpoints(
    path,
    allBreakpointsOf(path).filter((b) => b.id !== id),
  );
}

export function removeAllBreakpoints() {
  const { byFile, lost } = useBreakpoints.getState();
  for (const path of Object.keys({ ...byFile, ...lost })) setAllBreakpoints(path, []);
}

export function removeFileBreakpoints(path: string) {
  setAllBreakpoints(path, []);
}

/** Replaces the breakpoints on a file's lines. */
export function setFileBreakpoints(path: string, list: BreakpointEntry[]) {
  setFile(path, list);
}

/** Files were renamed or moved: their breakpoints follow. On a line both paths had one, the moved file's stays. */
export function moveBreakpoints(moves: readonly FileMove[]) {
  const state = useBreakpoints.getState();
  const follow = (files: Record<string, BreakpointEntry[]>) => {
    const paths = Object.keys(files);
    const moved = paths.filter((path) => movedPath(path, moves) !== path);
    const next = Object.fromEntries(paths.filter((p) => !moved.includes(p)).map((p) => [p, files[p]!]));
    for (const from of moved) {
      const to = movedPath(from, moves);
      const list = files[from]!;
      const kept = (next[to] ?? []).filter((b) => b.lost || !list.some((m) => m.line === b.line));
      next[to] = sortByLine([...kept, ...list]);
    }
    return { next, moved };
  };
  const { next: byFile, moved } = follow(state.byFile);
  const lost = follow(state.lost);
  if (!moved.length && !lost.moved.length) return;
  useBreakpoints.setState({ byFile, lost: lost.next });
  persist();
  for (const path of new Set([...moved, ...moved.map((p) => movedPath(p, moves))])) scheduleSync(path);
}

/**
 * A suspend at `path:line` hit the temporary breakpoint there: remove it, like IDEA.
 * Returns whether one was removed.
 */
export function consumeTemporary(path: string, line: number): boolean {
  const bp = breakpointsOf(path).find((b) => b.temporary && b.line === line && b.enabled);
  if (!bp) return false;
  removeBreakpoint(path, bp.id);
  return true;
}

/** Toggles a temporary breakpoint on `line`; an existing one there is removed. */
export function toggleTemporaryBreakpoint(path: string, line: number) {
  if (breakpointsOf(path).some((b) => b.line === line)) {
    setFile(
      path,
      breakpointsOf(path).filter((b) => b.line !== line),
    );
    return;
  }
  addBreakpoint(path, line, { temporary: true });
}

export function setMuted(muted: boolean) {
  if (useBreakpoints.getState().muted === muted) return;
  useBreakpoints.setState({ muted });
  persist();
  for (const path of Object.keys(useBreakpoints.getState().byFile)) scheduleSync(path);
}
