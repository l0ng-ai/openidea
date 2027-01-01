import { create } from "zustand";
import type { EditorInput } from "@/workbench/contributions";

export const TABLE_KIND = "db-table";

export interface TableRef {
  id: string;
  schema: string;
  table: string;
  catalog?: string;
}

export function tableTitle(input: EditorInput): string {
  const { catalog, schema, table } = input.data as TableRef;
  return catalog === undefined ? table : `${catalog}.${schema}.${table}`;
}

export function tableInput(id: string, schema: string, table: string, catalog?: string): EditorInput {
  const data: TableRef = catalog === undefined ? { id, schema, table } : { id, schema, table, catalog };
  const key = catalog === undefined ? `${id}:${schema}.${table}` : JSON.stringify([id, catalog, schema, table]);
  return { kind: TABLE_KIND, key: `${TABLE_KIND}:${key}`, data };
}

/** Columns to bring into view once a table editor shows its rows, by editor input key. */
export const usePendingColumns = create<Record<string, string>>(() => ({}));

export function revealColumnWhenOpen(input: EditorInput, column: string) {
  usePendingColumns.setState({ [input.key]: column });
}

export function takePendingColumn(key: string) {
  usePendingColumns.setState(({ [key]: _, ...rest }) => rest, true);
}

/** What cancels the load running in a table tab, by tab id: two splits can show the same table. */
const tableLoads = new Map<string, () => void>();

/** Lets Cancel Running Statements stop the load of tab `tabId`; returns what to call once the load is over. */
export function registerTableLoad(tabId: string, cancel: () => void): () => void {
  tableLoads.set(tabId, cancel);
  return () => {
    if (tableLoads.get(tabId) === cancel) tableLoads.delete(tabId);
  };
}

/** Stops loading rows in tab `tabId`, in the database too, and shows the rows it had; null when nothing loads there. */
export const tableLoadCancel = (tabId: string): (() => void) | null => tableLoads.get(tabId) ?? null;
