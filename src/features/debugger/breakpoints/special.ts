/**
 * Method breakpoints (DAP function breakpoints) and field watchpoints (DAP data
 * breakpoints). Both are project-wide lists, persisted like line breakpoints and
 * mirrored to the backend, which sends them to every session whose adapter supports
 * them. Entries remember the source line they were created on for the gutter icon.
 */
import { create } from "zustand";
import { movedPath } from "@/platform/fileOps";
import { useProject } from "@/platform/project";
import {
  call,
  commands,
  isTauri,
  type BreakpointState,
  type DataBreakpoint,
  type DebugCapabilities,
  type FileMove,
  type FunctionBreakpoint,
} from "@/platform/ipc";
import { sameLineMark, sanitizeLineMark, type LineMark } from "@/platform/lineMark";
import { changesDebugger, newBreakpointId, type BreakpointStatus } from "./model";
import { useBreakpoints } from "./store";

interface Common extends Pick<LineMark, "was" | "adrift"> {
  id: string;
  /**
   * Source location (gutter icon, Go to Source); null for watchpoints made from a value. A path without
   * a line: a reload took the line away (`LineMark.lost`).
   */
  path: string | null;
  line: number | null;
  enabled: boolean;
  condition: string | null;
  hitCondition: string | null;
  /** The user's note, shown in the Breakpoints dialog. */
  description?: string;
  /** The group it was moved to in the Breakpoints dialog. */
  group?: string;
}

export interface MethodBreakpoint extends Common {
  kind: "method";
  /** Function name in the adapter's syntax (`pkg.Class#method`, `main.run`, `parse`). */
  name: string;
}

export type AccessType = "write" | "read" | "readWrite";

export interface FieldWatchpoint extends Common {
  kind: "field";
  dataId: string;
  /** What the user sees (`Order.total`). */
  label: string;
  accessType: AccessType | null;
}

export type SpecialBreakpoint = MethodBreakpoint | FieldWatchpoint;

interface SpecialState {
  root: string | null;
  methods: MethodBreakpoint[];
  fields: FieldWatchpoint[];
  status: Record<string, BreakpointStatus>;
}

export const useSpecialBreakpoints = create<SpecialState>(() => ({ root: null, methods: [], fields: [], status: {} }));

const STORAGE_PREFIX = "openidea.debugger.specialBreakpoints:";

function str(v: unknown): string | null {
  return typeof v === "string" ? v : null;
}

function common(raw: Record<string, unknown>): Common {
  return {
    id: str(raw.id) ?? newBreakpointId(),
    path: str(raw.path),
    line: Number.isInteger(raw.line) ? (raw.line as number) : null,
    enabled: raw.enabled !== false,
    condition: str(raw.condition),
    hitCondition: str(raw.hitCondition),
    ...(typeof raw.description === "string" && raw.description ? { description: raw.description } : {}),
    ...(typeof raw.group === "string" && raw.group ? { group: raw.group } : {}),
    ...sanitizeLineMark({ was: raw.was, adrift: raw.adrift }),
  };
}

export function sanitizeSpecial(raw: unknown): { methods: MethodBreakpoint[]; fields: FieldWatchpoint[] } {
  const data = (raw && typeof raw === "object" ? raw : {}) as { methods?: unknown; fields?: unknown };
  const records = (v: unknown) =>
    Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => !!x && typeof x === "object") : [];
  const methods = records(data.methods)
    .filter((m) => typeof m.name === "string" && m.name.trim())
    .map((m): MethodBreakpoint => ({ ...common(m), kind: "method", name: m.name as string }));
  const fields = records(data.fields)
    .filter((f) => typeof f.dataId === "string" && f.dataId)
    .map((f): FieldWatchpoint => ({
      ...common(f),
      kind: "field",
      dataId: f.dataId as string,
      label: str(f.label) ?? (f.dataId as string),
      accessType:
        f.accessType === "read" || f.accessType === "readWrite" || f.accessType === "write" ? f.accessType : null,
    }));
  return { methods, fields };
}

function persist() {
  const { root, methods, fields } = useSpecialBreakpoints.getState();
  if (!root) return;
  try {
    localStorage.setItem(STORAGE_PREFIX + root, JSON.stringify({ methods, fields }));
  } catch {
    // Storage unavailable: kept for this session only.
  }
}

/** Backend lists; muting disables everything without touching the stored flags. */
export function toFunctionBreakpoints(list: readonly MethodBreakpoint[], muted: boolean): FunctionBreakpoint[] {
  return list.map((m) => ({
    name: m.name.trim(),
    path: m.path,
    condition: m.condition?.trim() || null,
    hitCondition: m.hitCondition?.trim() || null,
    enabled: m.enabled && !muted,
  }));
}

export function toDataBreakpoints(list: readonly FieldWatchpoint[], muted: boolean): DataBreakpoint[] {
  return list.map((f) => ({
    dataId: f.dataId,
    path: f.path,
    accessType: f.accessType,
    condition: f.condition?.trim() || null,
    hitCondition: f.hitCondition?.trim() || null,
    enabled: f.enabled && !muted,
  }));
}

let timer: ReturnType<typeof setTimeout> | undefined;

function scheduleSync() {
  clearTimeout(timer);
  timer = setTimeout(() => void flushSpecialBreakpoints(), 120);
}

/** Sends a pending edit now: a starting session takes the lists the backend has. */
export async function flushSpecialBreakpoints() {
  if (timer === undefined) return;
  clearTimeout(timer);
  timer = undefined;
  await syncSpecial();
}

/** The latest request of each kind: a session can end while an older one is on its way. */
const latest = { methods: 0, fields: 0 };

/** Sends the lists to the backend and takes over their states; `kinds` leaves one of them alone. */
export async function syncSpecial(kinds = { methods: true, fields: true }) {
  if (!isTauri() || !useSpecialBreakpoints.getState().root || useProject.getState().project?.trusted === false) return;
  const { methods, fields } = useSpecialBreakpoints.getState();
  const muted = useBreakpoints.getState().muted;
  const sent = { methods: kinds.methods && ++latest.methods, fields: kinds.fields && ++latest.fields };
  try {
    const [m, f] = await Promise.all([
      kinds.methods ? call(commands.debugSetFunctionBreakpoints(toFunctionBreakpoints(methods, muted))) : [],
      kinds.fields ? call(commands.debugSetDataBreakpoints(toDataBreakpoints(fields, muted))) : [],
    ]);
    useSpecialBreakpoints.setState((s) => {
      const status = { ...s.status };
      const take = (b: SpecialBreakpoint, st: BreakpointState | undefined) => {
        if (st) status[b.id] = { verified: st.verified, message: st.message, line: b.line ?? 0 };
      };
      if (sent.methods === latest.methods) methods.forEach((b, i) => take(b, m[i]));
      if (sent.fields === latest.fields) fields.forEach((b, i) => take(b, f[i]));
      return { status };
    });
  } catch (e) {
    console.warn("syncing method breakpoints / watchpoints failed", e);
  }
}

/** No session runs any more. */
export function resetSpecialStatuses() {
  latest.methods++;
  latest.fields++;
  useSpecialBreakpoints.setState({ status: {} });
}

/**
 * A session ended beside those with `remaining` capabilities (null: not known yet): when none supports
 * a kind, its breakpoints now say so. Otherwise their states hold, and sending a debugger the same list
 * again could restart its hit counts.
 */
export function sessionEnded(remaining: readonly (DebugCapabilities | null)[]) {
  const { methods, fields } = useSpecialBreakpoints.getState();
  const kinds = {
    methods: methods.length > 0 && !remaining.some((caps) => !caps || caps.functionBreakpoints),
    fields: fields.length > 0 && !remaining.some((caps) => !caps || caps.dataBreakpoints),
  };
  if (kinds.methods || kinds.fields) void syncSpecial(kinds);
}

/**
 * The debugger set (or lost) a breakpoint after answering: java-debug sets one when its class loads.
 * `b` is the entry at the place it was sent from; `name` differs when the list was edited since.
 */
export function updateSpecialStatus(
  b: SpecialBreakpoint | undefined,
  name: string,
  { verified, message }: Pick<BreakpointStatus, "verified" | "message">,
) {
  if (!b?.enabled || (b.kind === "method" ? b.name.trim() : b.dataId) !== name) return;
  const old = useSpecialBreakpoints.getState().status[b.id];
  // GDB reports every hit.
  if (old?.verified === verified && old.message === message) return;
  useSpecialBreakpoints.setState((s) => ({
    status: { ...s.status, [b.id]: { verified, message, line: b.line ?? 0 } },
  }));
}

export function loadSpecialBreakpoints(root: string | null) {
  let data = { methods: [] as MethodBreakpoint[], fields: [] as FieldWatchpoint[] };
  if (root) {
    try {
      data = sanitizeSpecial(JSON.parse(localStorage.getItem(STORAGE_PREFIX + root) ?? "{}"));
    } catch {
      // Corrupt entry: start empty.
    }
  }
  useSpecialBreakpoints.setState({ root, ...data, status: {} });
  scheduleSync();
}

function setLists(next: Partial<Pick<SpecialState, "methods" | "fields">>, sync = true) {
  useSpecialBreakpoints.setState(next);
  persist();
  if (sync) scheduleSync();
}

export function addMethodBreakpoint(name: string, at: { path: string; line: number } | null = null): MethodBreakpoint {
  const bp: MethodBreakpoint = {
    id: newBreakpointId(),
    kind: "method",
    name: name.trim(),
    path: at?.path ?? null,
    line: at?.line ?? null,
    enabled: true,
    condition: null,
    hitCondition: null,
  };
  setLists({ methods: [...useSpecialBreakpoints.getState().methods, bp] });
  return bp;
}

export function addFieldWatchpoint(
  props: { dataId: string; label: string; accessType?: AccessType | null },
  at: { path: string; line: number } | null = null,
): FieldWatchpoint {
  const existing = useSpecialBreakpoints.getState().fields.find((f) => f.dataId === props.dataId);
  if (existing) return existing;
  const bp: FieldWatchpoint = {
    id: newBreakpointId(),
    kind: "field",
    dataId: props.dataId,
    label: props.label,
    accessType: props.accessType ?? null,
    path: at?.path ?? null,
    line: at?.line ?? null,
    enabled: true,
    condition: null,
    hitCondition: null,
  };
  setLists({ fields: [...useSpecialBreakpoints.getState().fields, bp] });
  return bp;
}

export function updateSpecial(
  id: string,
  patch: Partial<Omit<MethodBreakpoint, "id" | "kind">> | Partial<Omit<FieldWatchpoint, "id" | "kind">>,
) {
  const { methods, fields } = useSpecialBreakpoints.getState();
  setLists(
    {
      methods: methods.map((m) => (m.id === id ? ({ ...m, ...patch } as MethodBreakpoint) : m)),
      fields: fields.map((f) => (f.id === id ? ({ ...f, ...patch } as FieldWatchpoint) : f)),
    },
    changesDebugger(patch),
  );
}

export function removeSpecial(id: string) {
  const { methods, fields } = useSpecialBreakpoints.getState();
  setLists({ methods: methods.filter((m) => m.id !== id), fields: fields.filter((f) => f.id !== id) });
}

export function removeAllSpecial() {
  setLists({ methods: [], fields: [] });
}

/** Removes the method breakpoints / watchpoints located in `path`. */
export function removeSpecialIn(path: string) {
  const { methods, fields } = useSpecialBreakpoints.getState();
  if (![...methods, ...fields].some((b) => b.path === path)) return;
  setLists({ methods: methods.filter((m) => m.path !== path), fields: fields.filter((f) => f.path !== path) });
}

/**
 * Files were renamed or moved: the source lines follow. One that was on the same line of the new
 * path keeps working without a source line, as after an edit that merges two lines.
 */
export function moveSpecial(moves: readonly FileMove[]) {
  const { methods, fields } = useSpecialBreakpoints.getState();
  const follow = <T extends SpecialBreakpoint>(list: T[]): T[] => {
    const next = list.map((b) => (b.path === null ? b : { ...b, path: movedPath(b.path, moves) }));
    const moved = next.filter((b, i) => b.path !== list[i]!.path);
    return next.map((b) =>
      !moved.includes(b) && b.line !== null && moved.some((m) => m.path === b.path && m.line === b.line)
        ? { ...b, path: null, line: null }
        : b,
    );
  };
  if (![...methods, ...fields].some((b) => b.path !== null && movedPath(b.path, moves) !== b.path)) return;
  setLists({ methods: follow(methods), fields: follow(fields) });
}

/** Method breakpoints / watchpoints whose gutter icon is in `path`. */
export function specialAt(path: string): SpecialBreakpoint[] {
  const { methods, fields } = useSpecialBreakpoints.getState();
  return [...methods, ...fields].filter((b) => b.path === path && b.line != null);
}

export type SpecialMark = LineMark & { id: string };

/** The places in `path` of its method breakpoints / watchpoints. */
export function specialMarks(path: string): SpecialMark[] {
  const { methods, fields } = useSpecialBreakpoints.getState();
  return [...methods, ...fields]
    .filter((b) => b.path === path)
    .map(({ id, line, was, adrift }) => ({
      id,
      line: line ?? 0,
      ...(line === null ? { lost: true } : {}),
      was,
      adrift,
    }));
}

/** Toggles the method breakpoint on `path:line` (adds `name` when there is none). */
export function toggleMethodAt(path: string, line: number, name: string): MethodBreakpoint | null {
  const existing = useSpecialBreakpoints.getState().methods.find((m) => m.path === path && m.line === line);
  if (existing) {
    removeSpecial(existing.id);
    return null;
  }
  return addMethodBreakpoint(name, { path, line });
}

export function toggleFieldAt(
  path: string,
  line: number,
  props: { dataId: string; label: string },
): FieldWatchpoint | null {
  const existing = useSpecialBreakpoints.getState().fields.find((f) => f.path === path && f.line === line);
  if (existing) {
    removeSpecial(existing.id);
    return null;
  }
  return addFieldWatchpoint({ ...props, accessType: "write" }, { path, line });
}

/** Moves gutter lines after an edit or a reload of `path`. */
export function setSpecialLines(path: string, moved: readonly SpecialMark[]) {
  const marks = new Map(moved.map((m) => [m.id, m]));
  const before = new Map(specialMarks(path).map((m) => [m.id, m]));
  const { methods, fields } = useSpecialBreakpoints.getState();
  const touch = <T extends SpecialBreakpoint>(b: T): T => {
    if (b.path !== path) return b;
    const mark = marks.get(b.id);
    // Merged away by the edit (its line was deleted together with another breakpoint's).
    if (!mark) return { ...b, path: null, line: null, was: undefined, adrift: undefined };
    if (sameLineMark(mark, before.get(b.id)!)) return b;
    return { ...b, line: mark.lost ? null : mark.line, was: mark.was, adrift: mark.adrift };
  };
  const nextMethods = methods.map(touch);
  const nextFields = fields.map(touch);
  if (nextMethods.every((m, i) => m === methods[i]) && nextFields.every((f, i) => f === fields[i])) return;
  // The debugger gets no lines for these.
  setLists({ methods: nextMethods, fields: nextFields }, false);
}

// Muting applies to these too.
useBreakpoints.subscribe((s, prev) => {
  if (s.muted !== prev.muted) scheduleSync();
});
