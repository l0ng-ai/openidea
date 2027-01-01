/** Pure breakpoint list operations (0-based lines). */
import type { ChangeDesc, Text } from "@codemirror/state";
import type { Breakpoint } from "@/platform/ipc";
import type { LineMark } from "@/platform/lineMark";

/** A `lost` one is kept apart (`BreakpointState.lost`). */
export interface BreakpointEntry extends LineMark {
  id: string;
  enabled: boolean;
  condition: string | null;
  /** A DAP log template (`text {expression}`): breakpoints from older versions and the MCP tool. */
  logMessage: string | null;
  /** "Evaluate and log": one expression evaluated on every hit (it may assign), its value logged. */
  logExpression?: string | null;
  hitCondition: string | null;
  /** Temporary line breakpoint (⌥⇧⌘F8): removed after the first hit. */
  temporary?: boolean;
  /** `false`: the breakpoint never suspends (IDEA's "Suspend" unchecked). Absent means it suspends. */
  suspend?: boolean;
  /** IDEA's "Suspend: Thread": only the thread that hits it stops. Absent means "All". */
  suspendPolicy?: "thread";
  /** Log the IDEA-style "Breakpoint reached at file:line" message on every hit. */
  logHit?: boolean;
  /** The user's note, shown in the Breakpoints dialog (IDEA's Edit Description). */
  description?: string;
  /** The group it was moved to in the Breakpoints dialog (IDEA's Move to Group). */
  group?: string;
  /** The id of the breakpoint that has to be hit first (IDEA's "Disable until hitting the following breakpoint"). */
  dependsOn?: string;
  /** Once enabled that way it stays so ("Leave enabled"). Absent: its own hit disables it again. */
  leaveEnabled?: boolean;
}

export interface BreakpointStatus {
  verified: boolean;
  message: string | null;
  /** Line the adapter actually bound to (may differ from the requested one). */
  line: number;
}

let seq = 0;
export function newBreakpointId(): string {
  seq += 1;
  return `bp${Date.now().toString(36)}-${seq}`;
}

export function makeBreakpoint(line: number, props: Partial<Omit<BreakpointEntry, "line">> = {}): BreakpointEntry {
  return {
    id: props.id ?? newBreakpointId(),
    line,
    enabled: props.enabled ?? true,
    condition: props.condition ?? null,
    logMessage: props.logMessage ?? null,
    hitCondition: props.hitCondition ?? null,
    ...(props.temporary ? { temporary: true } : {}),
    ...(props.suspend === false ? { suspend: false } : {}),
    ...(props.suspendPolicy === "thread" ? { suspendPolicy: "thread" as const } : {}),
    ...(props.logHit ? { logHit: true } : {}),
    ...(props.logExpression ? { logExpression: props.logExpression } : {}),
    ...(props.description ? { description: props.description } : {}),
    ...(props.group ? { group: props.group } : {}),
    ...(props.dependsOn ? { dependsOn: props.dependsOn } : {}),
    ...(props.leaveEnabled ? { leaveEnabled: true } : {}),
  };
}

const NOT_SENT = new Set(["description", "group", "leaveEnabled"]);

/** The debugger isn't sent the breakpoints again for what it doesn't get (hit counts could restart). */
export function changesDebugger(patch: object): boolean {
  return Object.keys(patch).some((key) => !NOT_SENT.has(key));
}

export function suspends(b: BreakpointEntry): boolean {
  return b.suspend !== false;
}

/** The "Breakpoint hit" message IDEA logs for `path:line` (0-based line). */
export function hitMessage(path: string, line: number): string {
  return `Breakpoint reached at ${path.split(/[\\/]/).pop() ?? path}:${line + 1}`;
}

/**
 * What a hit logs, one per line, as DAP log templates: the hit message, the log template and the
 * "Evaluate and log" expression (as `{expression}`).
 */
export function logParts(b: BreakpointEntry, path: string): string[] {
  const parts: string[] = [];
  if (b.logHit) parts.push(hitMessage(path, b.line));
  const msg = b.logMessage?.trim();
  if (msg) parts.push(msg);
  const expr = b.logExpression?.trim();
  if (expr) parts.push(`{${expr}}`);
  return parts;
}

/**
 * Fills the `{expression}` placeholders of a log template (DAP logpoint syntax)
 * with `evaluate`; failures render as the error text, like adapters do.
 */
export async function interpolateLog(template: string, evaluate: (expr: string) => Promise<string>): Promise<string> {
  const parts = template.split(/(\{[^{}]+\})/);
  const out = await Promise.all(
    parts.map(async (p) => {
      if (!/^\{[^{}]+\}$/.test(p)) return p;
      try {
        return await evaluate(p.slice(1, -1).trim());
      } catch (e) {
        return `<${e instanceof Error ? e.message : String(e)}>`;
      }
    }),
  );
  return out.join("");
}

export function sortByLine<T extends { line: number }>(list: readonly T[]): T[] {
  return [...list].sort((a, b) => a.line - b.line);
}

/** Adds a breakpoint on `line`, or removes the one there. */
export function toggleLine(list: readonly BreakpointEntry[], line: number): BreakpointEntry[] {
  return list.some((b) => b.line === line)
    ? list.filter((b) => b.line !== line)
    : sortByLine([...list, makeBreakpoint(line)]);
}

/** True when the breakpoint has a condition, hit condition or logs something. */
export function isConditional(b: BreakpointEntry): boolean {
  return !!(
    b.condition?.trim() ||
    b.hitCondition?.trim() ||
    b.logMessage?.trim() ||
    b.logExpression?.trim() ||
    b.logHit
  );
}

/**
 * Maps breakpoint lines through an edit. A breakpoint follows the start of
 * its line; when lines merge, the first breakpoint on a line wins.
 */
export function mapLines<T extends { line: number }>(
  list: readonly T[],
  oldDoc: Text,
  changes: ChangeDesc,
  newDoc: Text,
): T[] {
  if (changes.empty) return [...list];
  const out: T[] = [];
  const seen = new Set<number>();
  for (const b of sortByLine(list)) {
    if (b.line >= oldDoc.lines) {
      if (!seen.has(b.line)) out.push(b);
      seen.add(b.line);
      continue;
    }
    const lineStart = oldDoc.line(b.line + 1).from;
    // assoc 1: text inserted at the very start of the line pushes the breakpoint down with it.
    const pos = changes.mapPos(lineStart, 1);
    const line = newDoc.lineAt(Math.min(pos, newDoc.length)).number - 1;
    if (seen.has(line)) continue;
    seen.add(line);
    out.push(line === b.line ? b : { ...b, line });
  }
  return out;
}

/**
 * The list sent to the backend; muting disables everything without touching the stored flags.
 * A non-suspending breakpoint becomes a DAP logpoint; one that logs nothing has no DAP
 * equivalent and stays disabled. Suspending breakpoints log from the UI when they stop.
 * `waiting`: those disabled until another breakpoint is hit.
 */
export function toBackend(
  list: readonly BreakpointEntry[],
  muted: boolean,
  path = "",
  waiting: (b: BreakpointEntry) => boolean = () => false,
): Breakpoint[] {
  return list.map((b) => {
    const log = suspends(b) ? null : logParts(b, path).join("\n") || null;
    return {
      line: b.line,
      condition: b.condition?.trim() || null,
      hitCondition: b.hitCondition?.trim() || null,
      logMessage: log,
      ...(b.suspendPolicy === "thread" ? { suspendThread: true } : {}),
      enabled: b.enabled && !muted && !waiting(b) && (suspends(b) || log != null),
    };
  });
}

export function sameEntries(a: readonly BreakpointEntry[], b: readonly BreakpointEntry[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((x, i) => {
    const y = b[i]!;
    return (
      x.id === y.id &&
      x.line === y.line &&
      x.enabled === y.enabled &&
      x.condition === y.condition &&
      x.logMessage === y.logMessage &&
      (x.logExpression ?? null) === (y.logExpression ?? null) &&
      x.hitCondition === y.hitCondition &&
      !!x.temporary === !!y.temporary &&
      suspends(x) === suspends(y) &&
      x.suspendPolicy === y.suspendPolicy &&
      !!x.logHit === !!y.logHit &&
      (x.description ?? "") === (y.description ?? "") &&
      x.group === y.group &&
      x.dependsOn === y.dependsOn &&
      !!x.leaveEnabled === !!y.leaveEnabled
    );
  });
}
