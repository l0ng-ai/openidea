/** Memory breakdown from `AppMetrics.memory`: totals per group and the popup sections. */
import type { AppMetrics, MemoryCategory, ProcessChild, ProcessMemory } from "@/platform/ipc";
import { formatBytes, formatPercent, formatSize } from "./format";

export interface MemorySummary {
  /** Backend + its WebView processes. */
  app: number | null;
  languageServers: number | null;
  agents: number | null;
  processes: number | null;
  total: number | null;
}

function sum(rows: ProcessMemory[]): number | null {
  const known = rows.filter((r) => r.bytes != null);
  return known.length ? known.reduce((n, r) => n + r.bytes!, 0) : null;
}

const byCategory = (rows: ProcessMemory[], c: MemoryCategory) => rows.filter((r) => r.category === c);

export function summarizeMemory(m: Pick<AppMetrics, "memory" | "rssBytes"> | null): MemorySummary {
  const rows = m?.memory ?? [];
  const app = sum(byCategory(rows, "app")) ?? m?.rssBytes ?? null;
  const languageServers = sum(byCategory(rows, "languageServer"));
  const agents = sum(byCategory(rows, "agent"));
  const processes = sum(byCategory(rows, "process"));
  const parts = [app, languageServers, agents, processes].filter((n): n is number => n != null);
  return { app, languageServers, agents, processes, total: parts.length ? parts.reduce((a, b) => a + b, 0) : null };
}

/** Status bar text: `OpenIDEA 560M` (no denominator: there is no heap limit to compare with). */
export function indicatorLabel(s: MemorySummary): string {
  return s.app == null ? "OpenIDEA –" : `OpenIDEA ${formatBytes(s.app)}`;
}

/** Status bar tooltip: `OpenIDEA 560 MB · language servers 1.1 GB · agents 320 MB · processes 80 MB`. */
export function indicatorTooltip(s: MemorySummary): string {
  const parts = [`OpenIDEA ${formatSize(s.app)}`];
  if (s.languageServers != null) parts.push(`language servers ${formatSize(s.languageServers)}`);
  if (s.agents != null) parts.push(`agents ${formatSize(s.agents)}`);
  if (s.processes != null) parts.push(`processes ${formatSize(s.processes)}`);
  return parts.join(" · ");
}

export interface BreakdownChild {
  pid: number;
  label: string;
  detail: string | null;
  value: string;
  cpu: string;
  isSelf: boolean;
  /** Descendant processes inside an endable parent row may be ended individually. */
  endable: boolean;
}

export interface BreakdownRow {
  key: string;
  label: string;
  /** Project, task, windows, run kind… */
  detail: string | null;
  value: string;
  cpu: string;
  pid: number;
  processes: number;
  /** A language server, agent, run, terminal or other child the user may end (never OpenIDEA's own processes). */
  endable: boolean;
  /** Per-process breakdown when `processes > 1` (root process + top descendants). */
  children: BreakdownChild[];
  /** Number of additional processes omitted when the tree exceeds the per-row cap. */
  hiddenChildren: number;
}

export interface BreakdownSection {
  title: string;
  total: string;
  cpu: string;
  rows: BreakdownRow[];
}

function cpuSum(rows: ProcessMemory[]): number | null {
  const known = rows.filter((r) => r.cpuPercent != null);
  return known.length ? known.reduce((n, r) => n + r.cpuPercent!, 0) : null;
}

export type ProcessSortKey = "name" | "cpu" | "memory";
export type ProcessSortDirection = "asc" | "desc";

export interface ProcessSort {
  key: ProcessSortKey;
  direction: ProcessSortDirection;
}

export interface SortableProcess {
  name: string;
  cpuPercent: number | null;
  bytes: number | null;
  pid: number;
}

const ALL_SORT_KEYS: readonly ProcessSortKey[] = ["name", "cpu", "memory"];

export function toggleProcessSort(current: ProcessSort, key: ProcessSortKey): ProcessSort {
  if (current.key === key) {
    return { key, direction: current.direction === "desc" ? "asc" : "desc" };
  }
  return { key, direction: key === "name" ? "asc" : "desc" };
}

export function processAriaSort(sort: ProcessSort, key: ProcessSortKey): "ascending" | "descending" | "none" {
  if (sort.key !== key) return "none";
  return sort.direction === "desc" ? "descending" : "ascending";
}

export function readProcessSort(
  storageKey: string,
  fallback: ProcessSort,
  allowedKeys: readonly ProcessSortKey[] = ALL_SORT_KEYS,
): ProcessSort {
  try {
    const raw = localStorage.getItem(storageKey);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as { key?: unknown; direction?: unknown } | null;
    if (
      parsed &&
      typeof parsed.key === "string" &&
      (allowedKeys as readonly string[]).includes(parsed.key) &&
      (parsed.direction === "asc" || parsed.direction === "desc")
    ) {
      return { key: parsed.key as ProcessSortKey, direction: parsed.direction };
    }
  } catch {
    // Ignore storage access or corrupt persisted values.
  }
  return fallback;
}

export function writeProcessSort(storageKey: string, sort: ProcessSort): void {
  try {
    localStorage.setItem(storageKey, JSON.stringify(sort));
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}

function normCpu(value: number | null | undefined): number | null {
  if (value == null || !Number.isFinite(value) || value < 0) return null;
  // Sub-0.05% values all display as "0%"; treat them as tied so idle rows sort by memory instead of jittering.
  return value < 0.05 ? 0 : value;
}

function normBytes(value: number | null | undefined): number | null {
  if (value == null || !Number.isFinite(value) || value < 0) return null;
  return value;
}

function compareNullableNumber(a: number | null, b: number | null, direction: ProcessSortDirection): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return direction === "desc" ? b - a : a - b;
}

function compareNames(a: string, b: string, direction: ProcessSortDirection): number {
  const base = a.localeCompare(b, undefined, { sensitivity: "base", numeric: true });
  const cmp = base !== 0 ? base : a.localeCompare(b);
  return direction === "desc" ? -cmp : cmp;
}

function compareProcessEntries(a: SortableProcess, b: SortableProcess, sort: ProcessSort): number {
  const aCpu = normCpu(a.cpuPercent);
  const bCpu = normCpu(b.cpuPercent);
  const aMem = normBytes(a.bytes);
  const bMem = normBytes(b.bytes);

  if (sort.key === "cpu") {
    return (
      compareNullableNumber(aCpu, bCpu, sort.direction) ||
      compareNullableNumber(aMem, bMem, "desc") ||
      compareNames(a.name, b.name, "asc") ||
      a.pid - b.pid
    );
  }
  if (sort.key === "memory") {
    return (
      compareNullableNumber(aMem, bMem, sort.direction) ||
      compareNullableNumber(aCpu, bCpu, "desc") ||
      compareNames(a.name, b.name, "asc") ||
      a.pid - b.pid
    );
  }
  return (
    compareNames(a.name, b.name, sort.direction) ||
    compareNullableNumber(aMem, bMem, "desc") ||
    compareNullableNumber(aCpu, bCpu, "desc") ||
    a.pid - b.pid
  );
}

export function sortProcessEntries<T>(
  items: readonly T[],
  sort: ProcessSort,
  getEntry: (item: T) => SortableProcess,
): T[] {
  return [...items].sort((a, b) => compareProcessEntries(getEntry(a), getEntry(b), sort));
}

/** Keeps hovered/focused rows in place during live polling while applying fresh metrics and dropping exited rows. */
export function applyPinnedOrder<T>(
  items: readonly T[],
  pinnedKeys: readonly string[] | null | undefined,
  getKey: (item: T) => string,
): T[] {
  if (!pinnedKeys || pinnedKeys.length === 0) return [...items];
  const byKey = new Map<string, T>();
  for (const item of items) byKey.set(getKey(item), item);
  const out: T[] = [];
  const used = new Set<string>();
  for (const key of pinnedKeys) {
    const item = byKey.get(key);
    if (item !== undefined) {
      out.push(item);
      used.add(key);
    }
  }
  for (const item of items) {
    if (!used.has(getKey(item))) out.push(item);
  }
  return out;
}

const childGroupKey = (rowKey: string) => `child:${rowKey}`;

/** Collects group-key snapshots for both parent rows and each multi-process row's children. */
export function sectionOrderKeys(sections: readonly BreakdownSection[]): Record<string, readonly string[]> {
  const groups: Record<string, readonly string[]> = {};
  for (const sec of sections) {
    groups[sec.title] = sec.rows.map((r) => r.key);
    for (const r of sec.rows) {
      if (r.children.length > 0) groups[childGroupKey(r.key)] = r.children.map((c) => String(c.pid));
    }
  }
  return groups;
}

/** Applies a hover/focus-pinned snapshot to both parent rows and expanded child rows. */
export function applyPinnedSections(
  sections: readonly BreakdownSection[],
  pinnedGroups: Record<string, readonly string[]> | null,
): BreakdownSection[] {
  if (!pinnedGroups) return [...sections];
  return sections.map((sec) => ({
    ...sec,
    rows: applyPinnedOrder(sec.rows, pinnedGroups[sec.title], (r) => r.key).map((r) =>
      r.children.length > 0
        ? { ...r, children: applyPinnedOrder(r.children, pinnedGroups[childGroupKey(r.key)], (c) => String(c.pid)) }
        : r,
    ),
  }));
}

const SECTIONS: Array<{ kind: MemoryCategory; title: string }> = [
  { kind: "app", title: "OpenIDEA" },
  { kind: "languageServer", title: "Language servers" },
  { kind: "agent", title: "Agents" },
  { kind: "process", title: "Debug adapters & processes" },
];

function mapChild(child: ProcessChild, parentEndable: boolean): BreakdownChild {
  const isSelf = Boolean(child.isSelf);
  return {
    pid: child.pid,
    label: child.label,
    detail: child.detail ?? null,
    value: formatSize(child.bytes),
    cpu: formatPercent(child.cpuPercent),
    isSelf,
    endable: parentEndable && !isSelf,
  };
}

/** Popup sections, one per non-empty category, sorted within each category when `sort` is provided. */
export function memorySections(rows: ProcessMemory[], sort?: ProcessSort): BreakdownSection[] {
  return SECTIONS.flatMap(({ kind, title }) => {
    const items = byCategory(rows, kind);
    if (!items.length) return [];
    const endable = kind !== "app";
    const ordered = sort
      ? sortProcessEntries(items, sort, (r) => ({
          name: r.label,
          cpuPercent: r.cpuPercent,
          bytes: r.bytes,
          pid: r.pid,
        }))
      : items;
    const seen = new Map<string, number>();
    return [
      {
        title,
        total: formatSize(sum(items)),
        cpu: formatPercent(cpuSum(items)),
        rows: ordered.map((r) => {
          const base = `${kind}:${r.pid}:${r.label}`;
          const occ = seen.get(base) ?? 0;
          seen.set(base, occ + 1);
          const rawChildren = r.children ?? [];
          const orderedChildren = sort
            ? sortProcessEntries(rawChildren, sort, (c) => ({
                name: c.label,
                cpuPercent: c.cpuPercent,
                bytes: c.bytes,
                pid: c.pid,
              }))
            : rawChildren;
          const children = orderedChildren.map((c) => mapChild(c, endable));
          const hiddenChildren = children.length > 0 ? Math.max(0, r.processes - children.length) : 0;
          return {
            key: occ === 0 ? base : `${base}:${occ}`,
            label: r.label,
            detail: r.detail,
            value: formatSize(r.bytes),
            cpu: formatPercent(r.cpuPercent),
            pid: r.pid,
            processes: r.processes,
            endable,
            children,
            hiddenChildren,
          };
        }),
      },
    ];
  });
}
