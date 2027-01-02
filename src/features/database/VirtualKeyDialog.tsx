/** Add Virtual Foreign Key: relates a table to another one for the IDE only; the database is not changed. */
import { useEffect, useState } from "react";
import type { DbColumnInfo } from "@/platform/ipc";
import { tx } from "@/platform/i18n";
import { Button, Dialog, IconButton, Select, T, type SelectOption } from "@/ui";
import {
  closeDialog,
  detailsKey,
  loadDetails,
  loadSchemas,
  loadTables,
  message,
  schemasKey,
  tablesKey,
  useDatabase,
} from "./store";
import { addVirtualKey, isDeclared } from "./virtualKeys";
import styles from "./Database.module.css";

interface Pair {
  column: string;
  ref: string;
}

const named = (name: string): SelectOption => ({ value: name, label: name, verbatim: true });
const columnOption = (c: DbColumnInfo): SelectOption => ({
  ...named(c.name),
  detail: c.dataType,
  verbatimDetail: true,
});

function useColumns(id: string, schema: string, table: string) {
  const details = useDatabase((s) => (table ? s.details[detailsKey(id, schema, table)] : undefined));
  useEffect(() => {
    if (table && !details) void loadDetails(id, schema, table);
  }, [id, schema, table, details]);
  return details;
}

export function VirtualKeyDialog({
  id,
  schema,
  table,
  column,
}: {
  id: string;
  schema: string;
  table: string;
  column?: string;
}) {
  const [refSchema, setRefSchema] = useState(schema);
  const [refTable, setRefTable] = useState("");
  const [pairs, setPairs] = useState<Pair[]>([{ column: column ?? "", ref: "" }]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const schemas = useDatabase((s) => s.schemas[schemasKey(id)]);
  const tables = useDatabase((s) => s.tables[tablesKey(id, refSchema)]);
  const own = useColumns(id, schema, table);
  const target = useColumns(id, refSchema, refTable);
  useEffect(() => {
    if (!schemas) void loadSchemas(id);
  }, [id, schemas]);
  useEffect(() => {
    if (!tables) void loadTables(id, refSchema);
  }, [id, refSchema, tables]);
  const columns = own?.status === "ok" ? own.value.columns : [];
  const refColumns = target?.status === "ok" ? target.value.columns : [];
  const refPk = refColumns.filter((c) => c.primaryKey).map((c) => c.name);
  // A newly picked table's columns start as its primary key, also when they arrive later.
  useEffect(() => {
    if (refPk.length)
      setPairs((all) => (all.some((p) => p.ref) ? all : all.map((p, i) => ({ ...p, ref: refPk[i] ?? "" }))));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs once the referenced table's columns arrive
  }, [refTable, refPk.join(",")]);

  const change = (next: Pair[]) => {
    setPairs(next);
    setError("");
  };
  const pickTable = (nextSchema: string, nextTable: string) => {
    setRefSchema(nextSchema);
    setRefTable(nextTable);
    change(pairs.map((p) => ({ ...p, ref: "" })));
  };
  const set = (at: number, patch: Partial<Pair>) => change(pairs.map((p, i) => (i === at ? { ...p, ...patch } : p)));

  const schemaNames = schemas?.status === "ok" ? schemas.value : [];
  const schemaOptions = (schemaNames.includes(refSchema) ? schemaNames : [refSchema, ...schemaNames]).map(named);
  const tableOptions = (tables?.status === "ok" ? tables.value : []).map((t) => named(t.name));
  const key = {
    schema,
    table,
    columns: pairs.map((p) => p.column),
    refSchema,
    refTable,
    refColumns: pairs.map((p) => p.ref),
  };
  const complete = !!refTable && pairs.every((p) => p.column && p.ref);
  const repeated = new Set(key.columns).size < pairs.length || new Set(key.refColumns).size < pairs.length;
  const known = complete && own?.status === "ok" && isDeclared(id, own.value, key);
  const failed = [own, target, tables, schemas].find((l) => l?.status === "error");
  const problem =
    error ||
    (failed?.status === "error" && failed.message) ||
    (complete && repeated && tx("Each column can be used only once.")) ||
    (known && tx("This table already has a foreign key with these columns."));

  const submit = async () => {
    if (busy || !complete || repeated || known) return;
    const { dialog } = useDatabase.getState();
    setBusy(true);
    setError("");
    try {
      await addVirtualKey(id, key);
      if (useDatabase.getState().dialog === dialog) closeDialog();
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      onClose={closeDialog}
      title="Add Virtual Foreign Key"
      width={560}
      buttons={[
        { label: "Cancel", role: "cancel" },
        {
          label: "OK",
          role: "default",
          disabled: busy || !complete || repeated || known,
          onClick: () => void submit(),
        },
      ]}
    >
      <div className={styles.dialogBody}>
        <div className={styles.virtualKeyForm}>
          <span className={styles.formLabelLeft}>
            <T>Table</T>
          </span>
          <span className={styles.virtualKeyTable}>{schema ? `${schema}.${table}` : table}</span>
          <label className={styles.formLabelLeft} htmlFor="db-vk-schema">
            <T>Referenced schema</T>
          </label>
          <Select
            id="db-vk-schema"
            value={refSchema}
            options={schemaOptions}
            onChange={(s) => {
              if (s !== refSchema) pickTable(s, "");
            }}
          />
          <label className={styles.formLabelLeft} htmlFor="db-vk-table">
            <T>Referenced table</T>
          </label>
          <Select
            id="db-vk-table"
            value={refTable || null}
            options={tableOptions}
            placeholder={tx("Select a table")}
            onChange={(t) => {
              if (t !== refTable) pickTable(refSchema, t);
            }}
          />
        </div>
        <div className={styles.virtualKeyPairs} role="group" aria-label={tx("Columns")}>
          <span className={styles.formLabelLeft}>
            <T>Column</T>
          </span>
          <span />
          <span className={styles.formLabelLeft}>
            <T>Referenced column</T>
          </span>
          <span />
          {pairs.map((p, i) => (
            // oxlint-disable-next-line react/no-array-index-key -- a pair has no identity but its place
            <div key={i} className={styles.virtualKeyPair}>
              <Select
                aria-label={tx("Column")}
                value={p.column || null}
                options={columns.map(columnOption)}
                placeholder={tx("Select a column")}
                onChange={(c) => set(i, { column: c })}
              />
              <span aria-hidden="true">→</span>
              <Select
                aria-label={tx("Referenced column")}
                value={p.ref || null}
                options={refColumns.map(columnOption)}
                placeholder={tx("Select a column")}
                disabled={!refTable}
                onChange={(c) => set(i, { ref: c })}
              />
              <IconButton
                icon="minus"
                title="Remove"
                disabled={pairs.length === 1}
                onClick={() => change(pairs.filter((_, at) => at !== i))}
              />
            </div>
          ))}
        </div>
        <div>
          <Button icon="plus" onClick={() => change([...pairs, { column: "", ref: refPk[pairs.length] ?? "" }])}>
            <T>Add Column</T>
          </Button>
        </div>
        <span className={styles.formHint}>
          <T>Saved with the data source. The database itself is not changed.</T>
        </span>
        {problem && (
          <div className={styles.sqlFailure} role="alert">
            {problem}
          </div>
        )}
      </div>
    </Dialog>
  );
}
