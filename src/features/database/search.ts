import { tx } from "@/platform/i18n";
import type { DataSource, DbTableInfo } from "@/platform/ipc";
import type { DatabaseSearchIndex, DatabaseSearchObject } from "@/workbench/contributions";
import { loadSavedCatalog } from "./introspection";
import { sourceIcon, splitTarget, targetOf } from "./model";
import { tableIcon } from "./nodes";
import { projectRequest } from "./requests";
import { allowsPassiveConsoleMetadata, loadCompletion, loadSources, openConsole, useDatabase } from "./store";
import { openTableData } from "./treeActions";

/** Snapshot for one popup. Searching must never connect to a server or prompt for a password. */
export async function databaseSearchIndex(): Promise<DatabaseSearchIndex | undefined> {
  const current = projectRequest();
  if (!useDatabase.getState().loaded) await loadSources();
  const { sources } = useDatabase.getState();
  if (!current() || !sources.length) return;
  const names = new Map(sources.map((s) => [s.id, s.name || s.database || s.driver]));
  let listed: Promise<DatabaseSearchObject[]> | undefined;
  return {
    objects: () => (listed ??= searchObjects(sources, names, current)),
    consoleFolderLabel(folder) {
      const [id, ...database] = folder.split(".");
      const name = names.get(id);
      return name && database.length ? `${name}: ${database.join(".")}` : name;
    },
  };
}

/** Separate from the labels above: reading a slow server's tables must not hold up the file search. */
async function searchObjects(
  sources: DataSource[],
  names: Map<string | undefined, string | undefined>,
  current: () => boolean,
): Promise<DatabaseSearchObject[]> {
  const snowflake = new Set(sources.filter((s) => s.driver === "snowflake").map((s) => s.id));
  await Promise.all([
    ...[...snowflake].flatMap((id) => (id ? [loadSavedCatalog(id)] : [])),
    // A connected source may have no console yet, so nothing else has read its tables.
    // Snowflake keeps to its saved catalog: reading it again runs a warehouse.
    ...[...useDatabase.getState().connected]
      .filter((target) => !snowflake.has(splitTarget(target).id) && allowsPassiveConsoleMetadata(target))
      .map(loadCompletion),
  ]);
  const state = useDatabase.getState();
  if (!current() || sources !== state.sources) return [];

  const objects = new Map<string, DatabaseSearchObject>();
  for (const source of sources) {
    const id = source.id;
    const name = names.get(id);
    if (id && name)
      objects.set(id, {
        key: id,
        name,
        icon: sourceIcon(source),
        container: tx("Database"),
        open: () => {
          if (current()) void openConsole(id);
        },
      });
  }
  const add = (target: string, schema: string, table: DbTableInfo, catalog?: string) => {
    const { id, database } = splitTarget(target);
    const source = names.get(id);
    if (!source) return;
    const key = JSON.stringify([target, catalog, schema, table.name]);
    const listed = state.databases[id];
    const db = catalog ?? database ?? (listed?.status === "ok" ? listed.value.current : undefined);
    objects.set(key, {
      key,
      name: table.name,
      icon: tableIcon(table.kind),
      container: [source, db, schema].filter(Boolean).join(" · "),
      open: () => {
        if (current()) openTableData(target, schema, table.name, catalog);
      },
    });
  };
  for (const [target, model] of Object.entries(state.completion))
    for (const table of model.tables) add(target, table.schema, table);
  for (const [id, catalog] of Object.entries(state.catalogs)) {
    const listed = state.databases[id];
    const active = listed?.status === "ok" ? listed.value.current : sources.find((s) => s.id === id)?.database;
    for (const [db, schemas] of Object.entries(catalog.databases))
      for (const schema of schemas)
        for (const table of schema.tables) add(targetOf(id, db, active ?? null), schema.name, table);
  }
  for (const [key, tables] of Object.entries(state.tables)) {
    if (tables.status !== "ok") continue;
    const [target, schema, catalog] = key.split("\u0000");
    for (const table of tables.value) add(target!, schema!, table, catalog);
  }
  return [...objects.values()];
}
