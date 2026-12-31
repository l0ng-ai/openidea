/**
 * Virtual foreign keys (DataGrip): relations the user declares where the database has no foreign key.
 * Navigation, completion and diagrams follow them; generated SQL and schema comparison never see them.
 */
import type { DbCompletion, DbForeignKey, DbTableDetails, DbVirtualForeignKey_Serialize } from "@/platform/ipc";
import type { DiagramTable } from "./erDiagram";
import { splitTarget } from "./model";
import { confirm } from "@/workbench/messages";
import { notifications } from "@/workbench/contributions";
import { tx } from "@/platform/i18n";
import { message, saveSource, sourceById, useDatabase } from "./store";

export type VirtualKey = DbVirtualForeignKey_Serialize;

/** Shared, so that a table without virtual keys keeps its memoized columns. */
const NONE: never[] = [];

const relation = (k: DbForeignKey) =>
  JSON.stringify([k.schema, k.table, k.refSchema, k.refTable, k.columns.map((c, i) => [c, k.refColumns[i]]).sort()]);

/** `virtual` without the keys that repeat one of `real` or each other. */
function additional(real: readonly DbForeignKey[], virtual: readonly DbForeignKey[]): DbForeignKey[] {
  const seen = new Set(real.map(relation));
  return virtual.filter((k) => {
    const key = relation(k);
    return k.columns.length > 0 && k.columns.length === k.refColumns.length && !seen.has(key) && !!seen.add(key);
  });
}

/** The schema model with `virtual` among its foreign keys, except those whose tables or columns no longer exist. */
export function withVirtualKeys(model: DbCompletion, virtual: readonly DbForeignKey[] = []): DbCompletion {
  if (!virtual.length) return model;
  const has = (schema: string, table: string, columns: readonly string[]) => {
    const t = model.tables.find((x) => x.schema === schema && x.name === table);
    return !!t && columns.every((c) => t.columns.some((x) => x.name === c));
  };
  const added = additional(model.foreignKeys, virtual).filter(
    (k) => has(k.schema, k.table, k.columns) && has(k.refSchema, k.refTable, k.refColumns),
  );
  return added.length ? { ...model, foreignKeys: [...model.foreignKeys, ...added] } : model;
}

/** The virtual keys declared on `schema.table` that `details` doesn't already have and whose columns it does. */
export function virtualKeysOf(
  schema: string,
  table: string,
  details: Pick<DbTableDetails, "columns" | "foreignKeys"> | undefined,
  virtual: readonly DbForeignKey[] = [],
): DbForeignKey[] {
  const own = virtual.filter((k) => k.schema === schema && k.table === table);
  if (!details || !own.length) return NONE;
  const real = details.foreignKeys.map((k) => ({ ...k, schema, table }));
  return additional(real, own).filter((k) => k.columns.every((c) => details.columns.some((x) => x.name === c)));
}

/** The virtual keys saved with the data source of connection target `target`, for that target's database. */
export function declaredKeys(target: string): VirtualKey[] {
  const { id, database } = splitTarget(target);
  const { sources, databases } = useDatabase.getState();
  const source = sources.find((s) => s.id === id);
  if (!source?.virtualForeignKeys?.length) return NONE;
  const loaded = databases[id];
  const connected = (loaded?.status === "ok" ? loaded.value.current : source.database) || null;
  const keys = source.virtualForeignKeys as VirtualKey[];
  return keys.filter((k) => (k.database || connected) === (database ?? connected));
}

/** The loaded schema model of `target` with its virtual foreign keys; null until `loadCompletion` has read it. */
export function relationModel(target: string): DbCompletion | null {
  const model = useDatabase.getState().completion[target];
  return model ? withVirtualKeys(model, declaredKeys(target)) : null;
}

/** `tables` of a diagram with their usable virtual keys as saved now. */
export function withDiagramKeys(tables: readonly DiagramTable[]): DiagramTable[] {
  return tables.map((t) => {
    const virtualKeys = virtualKeysOf(t.schema, t.name, t.details, declaredKeys(t.id)).filter((k) => {
      const ref = tables.find((x) => x.id === t.id && x.schema === k.refSchema && x.name === k.refTable);
      return !ref || k.refColumns.every((c) => ref.details.columns.some((x) => x.name === c));
    });
    return virtualKeys.length ? { ...t, virtualKeys } : t;
  });
}

/** A virtual key of a table as the Database tree lists it. */
export interface ListedVirtualKey {
  key: VirtualKey;
  /** Why nothing follows it; null when it is in use. */
  unused: string | null;
}

function unusedReason(key: VirtualKey, details: Pick<DbTableDetails, "columns">, model: DbCompletion | null): string {
  const missing = (names: readonly string[], columns: readonly { name: string }[] | undefined) =>
    columns && names.find((c) => !columns.some((x) => x.name === c));
  const own = missing(key.columns, details.columns);
  if (own !== undefined) return tx`Not in use: column ${`${key.table}.${own}`} was not found.`;
  const ref = model?.tables.find((t) => t.schema === key.refSchema && t.name === key.refTable);
  if (model && !ref) return tx`Not in use: table ${key.refTable} was not found.`;
  const other = missing(key.refColumns, ref?.columns);
  if (other !== undefined) return tx`Not in use: column ${`${key.refTable}.${other}`} was not found.`;
  if (!key.columns.length || key.columns.length !== key.refColumns.length)
    return tx("Not in use: its columns don't pair up.");
  return tx("Not in use: the table already has a foreign key with these columns.");
}

/** Every virtual key declared on `schema.table`, the unused ones included so that they can be removed. */
export function listedVirtualKeys(
  target: string,
  schema: string,
  table: string,
  details: Pick<DbTableDetails, "columns" | "foreignKeys">,
): ListedVirtualKey[] {
  const declared = declaredKeys(target);
  const own = declared.filter((k) => k.schema === schema && k.table === table);
  if (!own.length) return NONE;
  const usable = virtualKeysOf(schema, table, details, declared);
  const model = relationModel(target);
  return own.map((key) => {
    const used = usable.includes(key) && (!model || model.foreignKeys.includes(key));
    return { key, unused: used ? null : unusedReason(key, details, model) };
  });
}

/** Whether `key` says the same as a foreign key of its table's `details` or a virtual key of `target`. */
export function isDeclared(target: string, details: Pick<DbTableDetails, "foreignKeys">, key: DbForeignKey): boolean {
  const real = details.foreignKeys.map((k) => ({ ...k, schema: key.schema, table: key.table }));
  return [...real, ...declaredKeys(target)].some((k) => relation(k) === relation(key));
}

const sameKey = (a: VirtualKey, b: VirtualKey) =>
  (a.database || "") === (b.database || "") && relation(a) === relation(b);

async function saveKeys(target: string, change: (keys: VirtualKey[]) => VirtualKey[]): Promise<VirtualKey[]> {
  const source = sourceById(target);
  if (!source) return [];
  await saveSource(
    { ...source, virtualForeignKeys: change((source.virtualForeignKeys ?? []) as VirtualKey[]) },
    undefined,
  );
  return (sourceById(target)?.virtualForeignKeys ?? []) as VirtualKey[];
}

/** Saves `key` with the data source of `target`; throws when it cannot be saved. */
export async function addVirtualKey(target: string, key: Omit<VirtualKey, "database">): Promise<void> {
  const { database } = splitTarget(target);
  const added: VirtualKey = database ? { database, ...key } : key;
  const saved = await saveKeys(target, (keys) => [...keys, added]);
  // An older remote host drops settings it doesn't know without an error.
  if (!saved.some((k) => sameKey(k, added)))
    throw new Error(tx("The virtual foreign key was not saved. A remote OpenIDEA server may need an update."));
}

/** Removes `key` from the data source of `target` after asking. */
export async function removeVirtualKey(target: string, key: VirtualKey): Promise<void> {
  const from = `${key.table} (${key.columns.join(", ")})`;
  const to = `${key.refTable} (${key.refColumns.join(", ")})`;
  const ok = await confirm({
    title: "Remove Virtual Foreign Key",
    message: tx`Remove the virtual foreign key ${from} → ${to}? The database itself is not changed.`,
    ok: "Remove",
  });
  if (!ok) return;
  try {
    await saveKeys(target, (keys) => keys.filter((k) => !sameKey(k, key)));
  } catch (e) {
    notifications().notify({
      level: "error",
      title: "Cannot remove the virtual foreign key",
      body: message(e),
    });
  }
}
