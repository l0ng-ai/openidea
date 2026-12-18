/**
 * Session-scoped labels assigned to JVM object instances ("Mark Object…"),
 * keyed by JDI unique object id (`Order@1234` → `"1234"`).
 */
import { create } from "zustand";
import type { DebugSessionId } from "@/platform/ipc";
import { JAVA_ADAPTER, JAVA_ANALYZER_ADAPTER, KOTLIN_ADAPTER } from "./java";
import { jvmObjectId, parseJvmObject } from "./values";

const JVM_DEBUG_ADAPTERS = new Set([JAVA_ADAPTER, JAVA_ANALYZER_ADAPTER, KOTLIN_ADAPTER, "kotlin-lsp"]);

export function isJvmDebugAdapter(adapter: string | null | undefined): boolean {
  return !!adapter && JVM_DEBUG_ADAPTERS.has(adapter);
}

interface ObjectMarksState {
  bySession: Record<number, Record<string, string>>;
}

export const useObjectMarks = create<ObjectMarksState>(() => ({
  bySession: {},
}));

export function markObject(sessionId: DebugSessionId, objectId: string, label: string) {
  const trimmed = label.trim();
  if (!trimmed || !objectId) return;
  useObjectMarks.setState((s) => ({
    bySession: {
      ...s.bySession,
      [sessionId]: { ...(s.bySession[sessionId] ?? {}), [objectId]: trimmed },
    },
  }));
}

export function unmarkObject(sessionId: DebugSessionId, objectId: string) {
  useObjectMarks.setState((s) => {
    const existing = s.bySession[sessionId];
    if (!existing || !Object.hasOwn(existing, objectId)) return s;
    const next = { ...existing };
    delete next[objectId];
    const bySession = { ...s.bySession };
    if (Object.keys(next).length) bySession[sessionId] = next;
    else delete bySession[sessionId];
    return { bySession };
  });
}

export function clearObjectMarks(sessionId?: DebugSessionId) {
  useObjectMarks.setState((s) => {
    if (sessionId == null) return Object.keys(s.bySession).length ? { bySession: {} } : s;
    if (!Object.hasOwn(s.bySession, sessionId)) return s;
    const bySession = { ...s.bySession };
    delete bySession[sessionId];
    return { bySession };
  });
}

/** Label for a variable/watch/eval value against `sessionMarks`, or `null` when unmarked. */
export function markForValue(
  sessionMarks: Readonly<Record<string, string>> | undefined,
  value: string,
  typeName?: string | null,
  jvmSession = false,
): string | null {
  if (!sessionMarks) return null;
  const id = jvmObjectId(value, typeName, jvmSession);
  if (!id) return null;
  return Object.hasOwn(sessionMarks, id) ? sessionMarks[id]! : null;
}

/** Label for a raw JDI numeric object id (e.g. Memory → Instances rows), or `null` when unmarked. */
export function markForObjectId(
  sessionMarks: Readonly<Record<string, string>> | undefined,
  id: number | string,
): string | null {
  if (!sessionMarks) return null;
  const key = String(id);
  return Object.hasOwn(sessionMarks, key) ? sessionMarks[key]! : null;
}

export interface MarkableTarget {
  id: string;
  /** Short identity shown in the Mark Object dialog, e.g. `Order@1234`. */
  display: string;
}

/**
 * Whether a Variables/Watches/Evaluate row represents a JVM object instance that can be marked.
 * Primitives, `null`, quoted `String` literals without `@id`, errors, and non-JVM sessions return `null`.
 */
export function markableObject(
  node: { kind: string; value: string; typeName: string | null; error: string | null },
  adapter: string | null | undefined,
): MarkableTarget | null {
  if (node.error || (node.kind !== "var" && node.kind !== "watch" && node.kind !== "eval")) return null;
  if (!isJvmDebugAdapter(adapter)) return null;
  const parsed = parseJvmObject(node.value, node.typeName, { allowTypeMismatch: true });
  if (!parsed) return null;
  return { id: parsed.id, display: `${parsed.head}@${parsed.id}` };
}
