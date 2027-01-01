// The Run tool window's .NET Counters and Heap Snapshot tabs (`useStackTraces`, next to thread dumps).
import type { DotnetCounters, DotnetTarget, GcHeap } from "@/platform/ipc";

/** `connecting` until the first values; `stopped` by the user, `exited` with the program. */
export type CountersStatus = "connecting" | "running" | "stopped" | "exited" | "failed";

export interface DotnetCountersTab {
  kind: "dotnetCounters";
  id: string;
  title: string;
  target: DotnetTarget;
  values: DotnetCounters | null;
  status: CountersStatus;
  error: string | null;
}

export interface GcHeapTab {
  kind: "gcHeap";
  id: string;
  title: string;
  target: DotnetTarget;
  heap: GcHeap | null;
  capturing: boolean;
  error: string | null;
  filter: string;
}

/** Heap types whose name or assembly contains `filter`, ignoring case. */
export function filterTypes(heap: GcHeap, filter: string): GcHeap["types"] {
  const q = filter.trim().toLowerCase();
  if (!q) return heap.types;
  return heap.types.filter((t) => t.name.toLowerCase().includes(q) || t.module.toLowerCase().includes(q));
}
