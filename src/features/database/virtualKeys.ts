/**
 * Virtual foreign keys (DataGrip): relations the user declares where the database has no foreign key.
 * Navigation, completion and diagrams follow them; generated SQL and schema comparison never see them.
 */
import type { DbCompletion, DbForeignKey, DbTableDetails, DbVirtualForeignKey_Serialize } from "@/platform/ipc";
import type { DiagramTable } from "./erDiagram";
import { splitTarget } from "./model";
import { useDatabase } from "./store";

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
export function declaredKeys(target: string): DbVirtualForeignKey_Serialize[] {
  const { id, database } = splitTarget(target);
  const { sources, databases } = useDatabase.getState();
  const source = sources.find((s) => s.id === id);
  if (!source?.virtualForeignKeys?.length) return NONE;
  const loaded = databases[id];
  const connected = (loaded?.status === "ok" ? loaded.value.current : source.database) || null;
  const keys = source.virtualForeignKeys as DbVirtualForeignKey_Serialize[];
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
