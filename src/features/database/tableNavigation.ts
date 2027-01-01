import { tx, useI18n } from "@/platform/i18n";
import type { DbTableKind } from "@/platform/ipc";
import {
  maybeEditorService,
  toolWindowService,
  useEditorNavigation,
  type EditorInput,
  type EditorNavigationSegment,
} from "@/workbench/contributions";
import { databaseKey, passesObjectFilter, schemaNodeKey, splitTarget, treeIdentifier } from "./model";
import { FOLDER_LABELS, isTable, tableFolder, tableIcon } from "./nodes";
import { partitionAncestors } from "./partitions";
import { nameMatcher } from "./sql/dialect";
import {
  DB_TOOL_WINDOW,
  detailsKey,
  duckdbCatalogTree,
  listsTreeDatabases,
  revealInTree,
  selectInTree,
  sourceById,
  tablesKey,
  useDatabase,
} from "./store";
import { TABLE_KIND, type TableRef } from "./tableInput";

type Level = "source" | "database" | "schema" | "folder" | "table" | { kind: "ancestor"; depth: number };
interface KnownPath {
  kind?: DbTableKind;
  database?: string;
  ancestors?: string[];
}
type KnownPaths = Map<string, KnownPath>;

const MAX_KNOWN_PATHS = 100;

const pathKey = ({ id, schema, table, catalog }: TableRef) => JSON.stringify([id, catalog ?? null, schema, table]);

function remember(known: KnownPaths, key: string, learned: KnownPath) {
  if (learned.kind === undefined && learned.database === undefined && learned.ancestors === undefined) return;
  const previous = known.get(key);
  known.delete(key);
  known.set(key, { ...previous, ...learned });
  while (known.size > MAX_KNOWN_PATHS) known.delete(known.keys().next().value!);
}

/** The tree path of an open table or its generated DDL, remembering its kind, database and partition chain across a disconnect. */
function describePath(ref: TableRef, known: KnownPaths) {
  const { id, schema, table, catalog } = ref;
  const state = useDatabase.getState();
  const source = sourceById(id);
  const target = splitTarget(id);
  const dbs = state.databases[target.id];
  const entries = state.tables[tablesKey(id, schema, catalog)];
  const duck = duckdbCatalogTree(source) || catalog !== undefined;
  const matchName = duck ? nameMatcher("duckdb") : undefined;
  const foundKind = entries?.status === "ok" ? entries.value.find((t) => t.name === table)?.kind : undefined;
  const foundAncestors =
    entries?.status === "ok"
      ? isTable(foundKind ?? "table")
        ? partitionAncestors(
            schema,
            table,
            entries.value.filter((entry) => passesObjectFilter(entry.name, source?.introspection?.objectFilter)),
            matchName,
          )
        : []
      : undefined;
  const metadataDatabase =
    catalog ?? target.database ?? (listsTreeDatabases(source) && dbs?.status === "ok" ? dbs.value.current : undefined);
  const key = pathKey(ref);
  const cached = known.get(key);
  remember(known, key, {
    ...(foundKind ? { kind: foundKind } : {}),
    ...(metadataDatabase ? { database: metadataDatabase } : {}),
    ...(foundAncestors !== undefined ? { ancestors: foundAncestors } : {}),
  });
  return {
    source,
    target,
    kind: foundKind ?? cached?.kind,
    database: metadataDatabase ?? cached?.database ?? null,
    ancestors: foundAncestors ?? cached?.ancestors ?? [],
    duck,
  };
}

/** The folder at the top of a table's path: a partition is listed under its table, whatever its own kind. */
const listedIn = ({ kind, ancestors }: { kind?: DbTableKind; ancestors: string[] }) =>
  tableFolder(ancestors.length ? "table" : (kind ?? "table"));

/** Mirror the Database tree without connecting or loading metadata. */
function tablePath(ref: TableRef, known: KnownPaths): EditorNavigationSegment[] {
  const info = describePath(ref, known);
  const { source, kind, database, ancestors } = info;
  const icon = tableIcon(kind);
  const segments: EditorNavigationSegment[] = [
    { label: tx("Database"), run: () => toolWindowService().show(DB_TOOL_WINDOW, true) },
  ];
  if (source?.name) segments.push({ label: source.name, run: () => selectTableNode(ref, "source", known) });
  if (database) segments.push({ label: database, run: () => selectTableNode(ref, "database", known) });
  if (ref.schema) segments.push({ label: ref.schema, run: () => selectTableNode(ref, "schema", known) });
  if (useDatabase.getState().groupSchemaObjects)
    segments.push({ label: tx(FOLDER_LABELS[listedIn(info)]), run: () => selectTableNode(ref, "folder", known) });
  for (let depth = 0; depth < ancestors.length; depth += 1) {
    const ancestor = ancestors[depth]!;
    segments.push({
      label: ancestor,
      icon: "db-table",
      run: () => selectTableNode(ref, { kind: "ancestor", depth }, known),
    });
  }
  segments.push({ label: ref.table, icon, run: () => selectTableNode(ref, "table", known) });
  return segments;
}

/** Selects the deepest node of the loaded tree in the path; tree reveal falls back to its visible ancestor. */
function selectTableNode(ref: TableRef, level: Level, known: KnownPaths) {
  const state = useDatabase.getState();
  const info = describePath(ref, known);
  if (!info.source) return;
  const sourceId = info.target.id;
  const group = state.folders.find((folder) => folder.sources.includes(sourceId));
  const parents = group ? [`source-folder:${group.id}`] : [];
  if (level === "source") return selectInTree(parents, sourceId);
  const open = [...parents, sourceId];
  if (info.database) {
    const node = databaseKey(sourceId, info.database, info.duck);
    if (level === "database") return selectInTree(open, node);
    open.push(node);
  } else if (level === "database") {
    return selectInTree(parents, sourceId);
  }
  const schemaNode = schemaNodeKey(ref.id, ref.schema, ref.catalog);
  if (level === "schema") return selectInTree(open, schemaNode);
  open.push(schemaNode);
  const folder = `${schemaNode}/${listedIn(info)}`;
  if (level === "folder") return selectInTree(open, folder);
  open.push(folder);
  const targetAncestors = typeof level === "object" ? info.ancestors.slice(0, level.depth) : info.ancestors;
  const targetName = typeof level === "object" ? info.ancestors[level.depth]! : ref.table;
  const missingParentDetails = targetAncestors.some(
    (ancestorName) => state.details[detailsKey(ref.id, ref.schema, ancestorName, ref.catalog)]?.status !== "ok",
  );
  if (
    missingParentDetails &&
    state.connected.has(sourceId) &&
    state.tables[tablesKey(ref.id, ref.schema, ref.catalog)]?.status === "ok"
  ) {
    void revealInTree(
      ref.id,
      ref.schema,
      targetName,
      typeof level === "object" ? "table" : info.kind,
      undefined,
      ref.catalog,
    );
    return;
  }
  let within = folder;
  for (const ancestorName of targetAncestors) {
    const parentKey = `${within}/${treeIdentifier(ancestorName, ref.catalog)}`;
    if (state.details[detailsKey(ref.id, ref.schema, ancestorName, ref.catalog)]?.status !== "ok") {
      return selectInTree(open, parentKey);
    }
    within = `${parentKey}/partitions`;
    open.push(parentKey, within);
  }
  selectInTree(open, `${within}/${treeIdentifier(targetName, ref.catalog)}`);
}

export function installTableNavigation() {
  const editor = maybeEditorService();
  const known: KnownPaths = new Map();
  const refOf = (input: EditorInput | null | undefined): TableRef | null =>
    input?.kind === TABLE_KIND
      ? (input.data as TableRef)
      : input?.kind === "file" && input.path
        ? (useDatabase.getState().ddlFiles[input.path] ?? null)
        : null;
  const sync = () => {
    // Remember every open table or DDL tab, not only the active one, so a disconnect keeps their paths.
    for (const tab of editor?.openTabs?.() ?? []) {
      const ref = refOf(tab.input);
      if (ref) describePath(ref, known);
    }
    const input = editor?.activeInput?.();
    const ref = refOf(input);
    if (input && ref) useEditorNavigation.setState({ trail: { inputKey: input.key, segments: tablePath(ref, known) } });
    else if (useEditorNavigation.getState().trail) useEditorNavigation.setState({ trail: null });
  };
  const offInput = editor?.onActiveInputChange?.(sync);
  const offTabs = editor?.onOpenTabsChange?.(sync);
  const offDatabase = useDatabase.subscribe((s, prev) => {
    if (
      s.ddlFiles !== prev.ddlFiles ||
      s.sources !== prev.sources ||
      s.databases !== prev.databases ||
      s.tables !== prev.tables ||
      s.groupSchemaObjects !== prev.groupSchemaObjects
    )
      sync();
  });
  const offLocale = useI18n.subscribe(sync);
  sync();
  return () => {
    offInput?.();
    offTabs?.();
    offDatabase();
    offLocale();
    useEditorNavigation.setState({ trail: null });
  };
}
