/**
 * Recent WHERE filters and ORDER BY expressions per table, as DataGrip keeps them: most recent
 * first, no duplicates, persisted in localStorage so they survive closing the table and restarting
 * the IDE.
 */
export type FilterHistoryKind = "where" | "order";

export interface TableHistoryRef {
  id: string;
  schema: string;
  table: string;
  catalog?: string;
}

const STORAGE_KEY = "openidea.database.filterHistory";
const MAX_ENTRIES = 20;

type Store = Record<string, Record<FilterHistoryKind, string[]>>;

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((v): v is string => typeof v === "string" && v.trim() !== "") : [];

function read(): Store {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    if (!parsed || typeof parsed !== "object") return {};
    const store: Store = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!value || typeof value !== "object") continue;
      const h = value as { where?: unknown; order?: unknown };
      store[key] = { where: strings(h.where), order: strings(h.order) };
    }
    return store;
  } catch {
    return {};
  }
}

function write(store: Store): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(store));
  } catch {
    /* history is a convenience; a full or blocked store just skips persisting it */
  }
}

export function tableHistoryKey(ref: TableHistoryRef): string {
  return [ref.id, ref.catalog ?? "", ref.schema, ref.table].join("\u0000");
}

export function historyEntries(ref: TableHistoryRef, kind: FilterHistoryKind): string[] {
  return read()[tableHistoryKey(ref)]?.[kind] ?? [];
}

/** Puts `entry` at the top of its table's history, removing an older copy of it. */
export function recordHistory(ref: TableHistoryRef, kind: FilterHistoryKind, entry: string): string[] {
  const text = entry.trim();
  const current = historyEntries(ref, kind);
  if (!text) return current;
  const next = [text, ...current.filter((e) => e !== text)].slice(0, MAX_ENTRIES);
  const store = read();
  const key = tableHistoryKey(ref);
  store[key] = { where: [], order: [], ...store[key], [kind]: next };
  write(store);
  return next;
}

export function removeHistory(ref: TableHistoryRef, kind: FilterHistoryKind, entry: string): string[] {
  const next = historyEntries(ref, kind).filter((e) => e !== entry);
  const store = read();
  const key = tableHistoryKey(ref);
  const other: FilterHistoryKind = kind === "where" ? "order" : "where";
  const rest = store[key]?.[other] ?? [];
  if (!next.length && !rest.length) delete store[key];
  else store[key] = { where: [], order: [], ...store[key], [kind]: next };
  write(store);
  return next;
}

export function clearHistory(ref: TableHistoryRef, kind: FilterHistoryKind): string[] {
  const store = read();
  const key = tableHistoryKey(ref);
  const other: FilterHistoryKind = kind === "where" ? "order" : "where";
  const rest = store[key]?.[other] ?? [];
  if (!rest.length) delete store[key];
  else store[key] = { where: [], order: [], ...store[key], [kind]: [] };
  write(store);
  return [];
}
