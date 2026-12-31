/**
 * Dialogs of the Database tree's object actions, after IDEA's: Rename, Confirm
 * Drop, Truncate, Modify Table / New Table, New Database / New Schema (with a
 * Preview of the SQL they run), Remove Data Source, Data Source from URL, and the Quick Documentation popup.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  call,
  commands,
  type DbColumnInfo,
  type DbDriver,
  type DbIndexInfo,
  type DbPersistence,
  type DbReferentialAction,
  type DbSourceFolder,
  type DbTableDetails,
  type DbTableGrant,
} from "@/platform/ipc";
import { highlightInto } from "@/editor/lsp/markdown";
import {
  Button,
  Checkbox,
  Dialog,
  IconButton,
  Input,
  Popup,
  Icon,
  SearchField,
  Select,
  T,
  Tabs,
  tooltipAttrs,
  type SelectOption,
} from "@/ui";
import { parseSourceUrl, sourceLabel, splitTarget } from "./model";
import { columnIcon, nodeTarget, schemaObjectOf, tableOf, type DbNode } from "./nodes";
import { VirtualKeyDialog } from "./VirtualKeyDialog";
import {
  alterTableSql,
  canAlterColumn,
  canAlterForeignKey,
  canAlterIndex,
  canChangePrimaryKey,
  checkDraftOf,
  createDatabaseSql,
  createSchemaSql,
  commentsSupported,
  dataCompressions,
  createTableCommentSql,
  createTableKeySql,
  createTableSql,
  draftOf,
  dropDatabaseSql,
  foreignKeyDraftOf,
  grantMatrix,
  grantsSupported,
  hasTableProperties,
  mysqlRowFormats,
  indexDraftOf,
  keyName,
  keySupport,
  propertySupport,
  referenceableColumns,
  referentialActionSql,
  referentialActions,
  renameDatabaseSql,
  dropSql,
  ident,
  reference,
  renameSql,
  tablePropertiesOf,
  truncateSql,
  type CheckDraft,
  type ColumnDraft,
  type ForeignKeyDraft,
  type IndexDraft,
  type TableProperties,
  templateOf,
  type CreateOptions,
  type DbObjectRef,
} from "./objects";
import {
  closeDialog,
  createSourceFolder,
  detailsKey,
  connectedTargets,
  createDatabase,
  dropDatabases,
  dropObjects,
  renameDatabase,
  forgetTableElements,
  loadDetails,
  loadGrants,
  loadSchemas,
  loadTables,
  openSourceDialog,
  readableDdl,
  refresh,
  renameSourceFolder,
  renameSource,
  notifySqlFailure,
  tryRunSql,
  schemasKey,
  sourceById,
  tablesKey,
  useDatabase,
  withConnection,
  type DialogState,
  type DropObjectsResult,
  type SqlFailure,
  type SqlRun,
} from "./store";
import { openTableData } from "./treeActions";
import styles from "./Database.module.css";
import { tx, txPart } from "@/platform/i18n";

/** Read-only SQL with the editor's syntax colours (IDEA's dialog Preview pane). */
function SqlPreview({ sql, label = "Preview" }: { sql: string; label?: string }) {
  const ref = useRef<HTMLPreElement>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.textContent = sql;
    void highlightInto(el, sql, "SQL");
  }, [sql]);
  return (
    <div className={styles.previewBlock}>
      <div className={styles.previewTitle}>{label}</div>
      <pre ref={ref} className={styles.sqlPreview} aria-label={`${label} SQL`} />
    </div>
  );
}

const driverOf = (id: string): DbDriver => sourceById(id)?.driver ?? "sqlite";

const KIND_LABEL: Record<DbObjectRef["kind"], string> = {
  table: "table",
  foreignTable: "foreign table",
  view: "view",
  materializedView: "materialized view",
  column: "column",
  index: "index",
  schema: "schema",
  function: "function",
  procedure: "procedure",
  package: "package",
  trigger: "trigger",
  sequence: "sequence",
};

function objectName(o: DbObjectRef): string {
  return o.kind === "column" ? (o.column ?? "") : o.name;
}

function useRunner() {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<(SqlFailure & { sql: string }) | null>(null);
  const running = useRef(false);
  const open = useRef(false);
  useEffect(() => {
    open.current = true;
    return () => void (open.current = false);
  }, []);
  /** `run` replaces how the statements run, for a dialog whose statement needs more than that. */
  const runAndClose = async (id: string, statements: string[], run?: () => Promise<SqlRun>): Promise<boolean> => {
    if (running.current) return false;
    running.current = true;
    setBusy(true);
    setFailed(null);
    const { ok, failure } = await (run ? run() : tryRunSql(id, statements));
    running.current = false;
    setBusy(false);
    // Cancelled while the statement ran: the dialog is gone.
    if (failure && !open.current) notifySqlFailure(failure);
    else if (failure) setFailed({ ...failure, sql: statements.join("\n") });
    if (ok) closeDialog();
    return ok;
  };
  /** The error of the last run, until the dialog's statements change. */
  const failureOf = (statements: readonly string[]) =>
    failed && failed.sql === statements.join("\n") && <SqlFailureText failure={failed} />;
  return { busy, runAndClose, failureOf };
}

/** Notifications are below dialogs, so a dialog that stays open shows its statement's error itself. */
function SqlFailureText({ failure }: { failure: SqlFailure }) {
  return (
    <div className={styles.sqlFailure} role="alert">
      <div>{failure.title}</div>
      <div>{failure.error}</div>
    </div>
  );
}

// ---- Rename ------------------------------------------------------------------

/** Renames a data source, a schema object, or (with `database`) a database of the server. */
function RenameDialog({ id, object, database }: { id: string; object: DbObjectRef | null; database?: string }) {
  const source = sourceById(id);
  const initial = database ?? (object ? objectName(object) : (source?.name ?? ""));
  const [name, setName] = useState(initial);
  const { busy, runAndClose, failureOf } = useRunner();
  const driver = driverOf(id);
  const changed = !!name.trim() && name.trim() !== initial;
  const sql = !changed
    ? ""
    : database !== undefined
      ? renameDatabaseSql(driver, database, name.trim())
      : object
        ? renameSql(driver, object, name.trim())
        : "";
  const submit = async () => {
    if (!changed) return closeDialog();
    if (database !== undefined) return void runAndClose(id, [sql], () => renameDatabase(id, database, sql));
    if (!object) return void renameSource(id, name).then(closeDialog);
    void runAndClose(id, [sql]);
  };
  const what = database !== undefined ? "database" : object ? KIND_LABEL[object.kind] : "data source";
  return (
    <Dialog
      open
      onClose={closeDialog}
      title="Rename"
      width={480}
      buttons={[
        { label: "Cancel", role: "cancel" },
        {
          label: "Refactor",
          role: "default",
          disabled: busy || !name.trim(),
          onClick: () => void submit(),
        },
      ]}
    >
      <div className={styles.dialogBody}>
        <label className={styles.formLabelLeft} htmlFor="db-rename">
          {tx`Rename ${txPart(what)} '${initial}' to:`}
        </label>
        <Input
          id="db-rename"
          autoFocus
          value={name}
          onFocus={(e) => e.currentTarget.select()}
          onChange={(e) => setName(e.target.value)}
        />
        {(object || database !== undefined) && <SqlPreview sql={sql || `-- ${what} keeps its name`} />}
        {failureOf([sql])}
      </div>
    </Dialog>
  );
}

// ---- Drop / Truncate -----------------------------------------------------------

function batchDropLead(objects: readonly DbObjectRef[]): string {
  const count = objects.length;
  const kind = objects[0]!.kind;
  if (objects.some((object) => object.kind !== kind)) return tx`Drop ${count} objects:`;
  switch (kind) {
    case "foreignTable":
      return tx`Drop ${count} foreign tables:`;
    case "view":
      return tx`Drop ${count} views:`;
    case "materializedView":
      return tx`Drop ${count} materialized views:`;
    default:
      return tx`Drop ${count} tables:`;
  }
}

function DropDialog({ id, objects }: { id: string; objects: DbObjectRef[] }) {
  const driver = driverOf(id);
  const [completed, setCompleted] = useState(0);
  const [ifExists, setIfExists] = useState(false);
  const [cascade, setCascade] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<{
    dropped: string[];
    failed: NonNullable<DropObjectsResult["failed"]>;
  } | null>(null);
  const running = useRef(false);
  const pending = objects.slice(completed);
  const count = pending.length;
  const first = pending[0] ?? objects[0]!;
  const isBatch = objects.length > 1;
  const plan = pending.map((object) => ({
    name: isBatch ? object.name : reference(driver, object),
    sql: dropSql(driver, object, { ifExists, cascade }),
    object,
  }));
  const sql = plan.map((item) => item.sql).join("\n");
  const submit = async () => {
    if (running.current || !plan.length) return;
    running.current = true;
    setBusy(true);
    setFailure(null);
    const dialog = useDatabase.getState().dialog;
    try {
      const result = await dropObjects(id, plan);
      if (useDatabase.getState().dialog !== dialog) {
        if (result.failed?.title) notifySqlFailure({ title: result.failed.title, error: result.failed.error });
        return;
      }
      if (result.dropped.length === plan.length) {
        closeDialog();
        return;
      }
      const nextCompleted = completed + result.dropped.length;
      setCompleted(nextCompleted);
      if (result.failed) {
        const dropped = objects
          .slice(0, nextCompleted)
          .map((object) => (isBatch ? object.name : reference(driver, object)));
        setFailure({ dropped, failed: result.failed });
      }
    } finally {
      running.current = false;
      setBusy(false);
    }
  };
  const cancel = () => {
    if (!running.current) closeDialog();
  };
  const names = failure ? failure.dropped.join(", ") : "";
  const name = failure?.failed.name ?? "";
  const error = failure?.failed.error ?? "";
  return (
    <Dialog
      open
      onClose={cancel}
      title="Confirm Drop"
      width={520}
      buttons={[
        { label: "Cancel", role: "cancel", disabled: busy },
        { label: "OK", role: "default", disabled: busy || !count, onClick: () => void submit() },
      ]}
    >
      <div className={styles.dialogBody}>
        <div className={styles.dialogLead}>
          {count === 1 ? (
            <>
              {tx`Drop ${txPart(KIND_LABEL[first.kind])}`} <strong>{reference(driver, first)}</strong>
              {tx`? This cannot be undone.`}
            </>
          ) : (
            <>
              {batchDropLead(pending)} <strong>{pending.map((object) => object.name).join(", ")}</strong>
              {tx`? This cannot be undone.`}
            </>
          )}
        </div>
        <Checkbox
          checked={ifExists}
          onChange={setIfExists}
          label="Use IF EXISTS syntax"
          disabled={
            busy || (first.kind === "column" && driver !== "postgres") || (first.kind === "index" && driver === "mysql")
          }
        />
        <Checkbox
          checked={cascade}
          onChange={setCascade}
          label="Use DROP CASCADE syntax"
          disabled={busy || driver !== "postgres"}
        />
        <SqlPreview key={sql} sql={sql} />
        {failure && isBatch && (
          <div className={styles.sqlFailure} role="alert">
            {failure.dropped.length > 0 && <div>{tx`Dropped: ${names}`}</div>}
            <div>{tx`Failed on ${name}: ${error}`}</div>
          </div>
        )}
        {failure && !isBatch && <SqlFailureText failure={{ title: failure.failed.title ?? name, error }} />}
      </div>
    </Dialog>
  );
}

function TruncateDialog({ id, schema, table }: { id: string; schema: string; table: string }) {
  const driver = driverOf(id);
  const [restartIdentity, setRestart] = useState(false);
  const [cascade, setCascade] = useState(false);
  const { busy, runAndClose, failureOf } = useRunner();
  const sql = truncateSql(driver, schema, table, { restartIdentity, cascade });
  return (
    <Dialog
      open
      onClose={closeDialog}
      title="Truncate"
      width={520}
      buttons={[
        { label: "Cancel", role: "cancel" },
        { label: "OK", role: "default", disabled: busy, onClick: () => void runAndClose(id, [sql]) },
      ]}
    >
      <div className={styles.dialogBody}>
        <div className={styles.dialogLead}>
          <T>Delete all rows of</T> <strong>{table}</strong>?
        </div>
        {driver === "postgres" && (
          <>
            <Checkbox checked={restartIdentity} onChange={setRestart} label="Restart identity" />
            <Checkbox checked={cascade} onChange={setCascade} label="Cascade" />
          </>
        )}
        <SqlPreview sql={sql} />
        {failureOf([sql])}
      </div>
    </Dialog>
  );
}

// ---- New Database / New Schema / Drop database ---------------------------------

const TEMPLATES: SelectOption[] = [
  { value: "", label: "Server default" },
  ...["template0", "template1"].map((name) => ({ value: name, label: name, verbatim: true })),
];

/** An optional text field of the create dialogs: empty leaves it to the server. */
function OptionField({
  id,
  label,
  value,
  onChange,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <>
      <label className={styles.formLabel} htmlFor={id}>
        {tx(label)}
      </label>
      <Input id={id} placeholder="Server default" value={value} onChange={(e) => onChange(e.target.value)} />
    </>
  );
}

/** New › Database (`database`) or New › Schema (`schema`) in target `id`. */
function CreateDialog({ id, what }: { id: string; what: "database" | "schema" }) {
  const driver = driverOf(id);
  const [name, setName] = useState("");
  const [opts, setOpts] = useState<CreateOptions>({});
  const { busy, runAndClose, failureOf } = useRunner();
  const sql = (what === "database" ? createDatabaseSql : createSchemaSql)(driver, name.trim() || "<name>", opts);
  const submit = async () => {
    if (what === "schema") {
      if (await runAndClose(id, [sql])) void refresh(id);
      return;
    }
    await runAndClose(id, [sql], () => createDatabase(id, templateOf(driver, opts), sql));
  };
  const field = (key: keyof CreateOptions, label: string) => (
    <OptionField
      id={`db-new-${key}`}
      label={label}
      value={opts[key] ?? ""}
      onChange={(value) => setOpts((o) => ({ ...o, [key]: value }))}
    />
  );
  return (
    <Dialog
      open
      onClose={closeDialog}
      title={what === "database" ? "New Database" : "New Schema"}
      width={560}
      buttons={[
        { label: "Cancel", role: "cancel" },
        { label: "OK", role: "default", disabled: busy || !name.trim(), onClick: submit },
      ]}
    >
      <div className={styles.form}>
        <label className={styles.formLabel} htmlFor="db-new-name">
          <T>Name:</T>
        </label>
        <Input id="db-new-name" autoFocus value={name} onChange={(e) => setName(e.target.value)} />
        {what === "database" && driver === "postgres" && (
          <>
            {field("owner", "Owner:")}
            <label className={styles.formLabel} htmlFor="db-new-template">
              <T>Template:</T>
            </label>
            <Select
              id="db-new-template"
              value={opts.template ?? ""}
              options={TEMPLATES}
              onChange={(template) => setOpts((o) => ({ ...o, template }))}
            />
            <span />
            <span className={styles.formHint}>
              <T>Restoring a dump needs template0: template1 can already hold extensions and schemas.</T>
            </span>
            {field("encoding", "Encoding:")}
            {field("tablespace", "Tablespace:")}
          </>
        )}
        {what === "database" && driver === "sqlServer" && field("collation", "Collation:")}
        {what === "schema" && driver === "mysql" && (
          <>
            {field("charset", "Character set:")}
            {field("collation", "Collation:")}
          </>
        )}
        {what === "schema" && driver !== "mysql" && field("owner", "Owner:")}
        <div className={styles.formWide}>
          <SqlPreview sql={sql} />
          {failureOf([sql])}
        </div>
      </div>
    </Dialog>
  );
}

/** PostgreSQL 13 added `drop database … with (force)`. */
const PG_FORCE_DROP = 130000;

function DropDatabaseDialog({ id, databases }: { id: string; databases: string[] }) {
  const [completed, setCompleted] = useState(0);
  const running = useRef(false);
  const driver = driverOf(id);
  const [force, setForce] = useState(false);
  const [version, setVersion] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<SqlFailure | null>(null);
  useEffect(() => {
    if (driver !== "postgres") return;
    let live = true;
    void withConnection(id, () => call(commands.dbServerVersion(id)))
      .then((v) => live && setVersion(v))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [id, driver]);
  const canForce = driver === "sqlServer" || (version ?? 0) >= PG_FORCE_DROP;
  const pending = databases.slice(completed);
  const count = pending.length;
  const plan = pending.map((database) => ({ database, sql: dropDatabaseSql(driver, database, force && canForce) }));
  const sql = plan.map((item) => item.sql).join("\n");
  const submit = async () => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setFailed(null);
    const dialog = useDatabase.getState().dialog;
    try {
      const { dropped, failure } = await dropDatabases(id, plan);
      if (useDatabase.getState().dialog !== dialog) {
        if (failure) notifySqlFailure(failure);
        return;
      }
      if (dropped === plan.length) closeDialog();
      else setCompleted(completed + dropped);
      if (failure) setFailed(failure);
    } finally {
      running.current = false;
      setBusy(false);
    }
  };
  const cancel = () => {
    if (!running.current) closeDialog();
  };
  return (
    <Dialog
      open
      onClose={cancel}
      title="Confirm Drop"
      width={520}
      buttons={[
        { label: "Cancel", role: "cancel", disabled: busy },
        { label: "OK", role: "default", disabled: busy, onClick: () => void submit() },
      ]}
    >
      <div className={styles.dialogBody}>
        <div className={styles.dialogLead}>
          {count === 1 ? tx`Drop database` : tx`Drop ${count} databases:`} <strong>{pending.join(", ")}</strong>
          {tx`? This cannot be undone.`}
        </div>
        <span className={styles.formHint}>
          {count === 1
            ? tx`The IDE closes its own connections to the database first.`
            : tx`The IDE closes its own connections to each database first.`}
        </span>
        <Checkbox
          checked={force && canForce}
          onChange={setForce}
          disabled={busy || !canForce}
          label="Close the sessions of other clients"
        />
        <SqlPreview key={sql} sql={sql} />
        {failed && <SqlFailureText failure={failed} />}
      </div>
    </Dialog>
  );
}

// ---- Modify Table / New Table -----------------------------------------------

const TYPES: Record<DbDriver, string[]> = {
  jdbc: [],
  mongodb: [],
  snowflake: [
    "NUMBER(38,0)",
    "NUMBER(10,2)",
    "FLOAT",
    "VARCHAR",
    "BOOLEAN",
    "DATE",
    "TIME",
    "TIMESTAMP_NTZ",
    "TIMESTAMP_LTZ",
    "TIMESTAMP_TZ",
    "VARIANT",
    "OBJECT",
    "ARRAY",
    "BINARY",
  ],
  sqlite: ["INTEGER", "TEXT", "REAL", "NUMERIC", "BLOB", "BOOLEAN", "DATE", "DATETIME"],
  postgres: [
    "integer",
    "bigint",
    "smallint",
    "serial",
    "bigserial",
    "numeric",
    "real",
    "double precision",
    "boolean",
    "text",
    "varchar(255)",
    "uuid",
    "date",
    "timestamp",
    "timestamptz",
    "jsonb",
    "bytea",
  ],
  mysql: [
    "int",
    "bigint",
    "smallint",
    "tinyint(1)",
    "decimal(10,2)",
    "double",
    "varchar(255)",
    "text",
    "date",
    "datetime",
    "timestamp",
    "json",
    "blob",
  ],
  sqlServer: [
    "int",
    "bigint",
    "smallint",
    "tinyint",
    "decimal(10,2)",
    "float",
    "real",
    "varchar(255)",
    "nvarchar(255)",
    "text",
    "ntext",
    "date",
    "datetime",
    "datetime2",
    "uniqueidentifier",
    "bit",
    "varbinary(max)",
  ],
  clickhouse: ["UInt64", "Int64", "Float64", "String", "Bool", "Date", "DateTime", "UUID", "Nullable(String)"],
  oracle: [
    "NUMBER",
    "NUMBER(10)",
    "NUMBER(19, 4)",
    "INTEGER",
    "BINARY_FLOAT",
    "BINARY_DOUBLE",
    "VARCHAR2(255)",
    "VARCHAR2(4000)",
    "NVARCHAR2(255)",
    "CHAR(1)",
    "CLOB",
    "BLOB",
    "RAW(16)",
    "DATE",
    "TIMESTAMP",
    "TIMESTAMP WITH TIME ZONE",
    "INTERVAL DAY TO SECOND",
    "XMLTYPE",
  ],
};

interface ModifyProps {
  id: string;
  schema: string;
  table: string | null;
  focusColumn?: string;
  addColumn?: boolean;
}

let nextDraftKey = 1000;

function blankColumn(driver: DbDriver, n: number): ColumnDraft {
  return {
    key: nextDraftKey++,
    original: null,
    name: `column_${n}`,
    dataType: TYPES[driver][0]!,
    notNull: false,
    default: "",
    primaryKey: false,
    comment: "",
    dropped: false,
  };
}

/** Loads the table's columns, then shows the Modify Table form. */
function ModifyTableDialog(props: ModifyProps) {
  const { id, schema, table } = props;
  const key = table ? detailsKey(id, schema, table) : null;
  const details = useDatabase((s) => (key ? s.details[key] : undefined));
  useEffect(() => {
    if (table && !details) void loadDetails(id, schema, table);
  }, [details, id, schema, table]);
  if (!table) return <ModifyTableForm {...props} initial={null} />;
  if (details?.status === "ok")
    return <ModifyTableForm {...props} initial={details.value.columns} details={details.value} />;
  return (
    <Dialog
      open
      onClose={closeDialog}
      title={tx`Modify Table ${table}`}
      width={440}
      buttons={[{ label: "Cancel", role: "cancel" }]}
    >
      <div className={styles.dialogText}>{details?.status === "error" ? details.message : tx("Loading…")}</div>
    </Dialog>
  );
}

/** A row of the Modify Table list after Columns: a key, foreign key, index, check or trigger. */
interface ObjectRow {
  key: string;
  name: string;
  detail: string;
  /** The draft it shows (selectable), by its list; absent: read-only. */
  select?: Selection;
  dropped?: boolean;
}

/** A key / index draft of the dialog; a new one names its columns by their drafts' keys, so a rename carries over. */
type KeyDraft = IndexDraft & { columnKeys: number[] };

/**
 * A foreign key draft of the dialog. A new one names its columns by their drafts' keys, with
 * `refColumns` in the same order; its name follows the referenced table until the user edits it (`named`).
 */
type FkDraft = ForeignKeyDraft & { columnKeys: number[]; named: boolean };

/** What the Modify Table list has selected: a column, a key / index, a foreign key or a check draft, by its draft key. */
interface Selection {
  group: "column" | "index" | "foreignKey" | "check";
  key: number;
}

/**
 * The groups after Columns, as DataGrip lists them: the primary key of the columns as edited and
 * the unique keys, the foreign keys, the indexes, the checks, and the triggers the table has (shown, not edited here).
 */
function objectGroups(
  columns: readonly ColumnDraft[],
  indexes: readonly IndexDraft[],
  foreignKeys: readonly ForeignKeyDraft[],
  checks: readonly CheckDraft[],
  schema: string,
  details: DbTableDetails | null | undefined,
): Array<{ id: string; label: string; icon: string; rows: ObjectRow[] }> {
  const pk = columns.filter((c) => c.primaryKey && !c.dropped).map((c) => c.name);
  const list = (names: readonly string[]) => `(${names.join(", ")})`;
  const refName = (fk: ForeignKeyDraft) =>
    fk.refSchema && fk.refSchema !== schema ? `${fk.refSchema}.${fk.refTable}` : fk.refTable;
  const draftRow = (d: IndexDraft): ObjectRow => ({
    key: `d-${d.key}`,
    name: d.name,
    // `UNIQUE` is SQL, not UI text.
    detail: d.unique ? ["UNIQUE", list(d.columns)].join(" ") : list(d.columns),
    select: { group: "index", key: d.key },
    dropped: d.dropped,
  });
  return [
    {
      id: "keys",
      label: "Keys",
      icon: "db-key",
      rows: [
        ...(pk.length ? [{ key: "primary", name: "PRIMARY KEY", detail: list(pk) }] : []),
        ...indexes.filter((d) => d.kind === "unique").map(draftRow),
      ],
    },
    {
      id: "foreignKeys",
      label: "Foreign Keys",
      icon: "db-foreign-key",
      rows: foreignKeys.map((fk) => ({
        key: `fk-${fk.key}`,
        name: fk.name || list(fk.columns),
        // SQL, not UI text.
        detail: [
          ...(fk.name ? [list(fk.columns)] : []),
          fk.refTable && `→ ${refName(fk)} ${list(fk.refColumns)}`,
          referentialActionSql("delete", fk.onDelete).toUpperCase(),
          referentialActionSql("update", fk.onUpdate).toUpperCase(),
        ]
          .filter(Boolean)
          .join(" "),
        select: { group: "foreignKey", key: fk.key },
        dropped: fk.dropped,
      })),
    },
    {
      id: "indexes",
      label: "Indexes",
      icon: "db-index",
      rows: indexes.filter((d) => d.kind === "index").map(draftRow),
    },
    {
      id: "checks",
      label: "Checks",
      icon: "db-check",
      rows: checks.map((d) => ({
        key: `ck-${d.key}`,
        name: d.name,
        detail: d.expression,
        select: { group: "check", key: d.key },
        dropped: d.dropped,
      })),
    },
    {
      id: "triggers",
      label: "Triggers",
      icon: "db-trigger",
      rows: (details?.triggers ?? []).map((t) => ({
        key: `tr-${t.name}`,
        name: t.name,
        detail: `${t.timing} ${t.events}`.toUpperCase(),
      })),
    },
  ];
}

function ModifyTableForm({
  id,
  schema,
  table,
  focusColumn,
  addColumn,
  initial,
  details,
}: ModifyProps & { initial: DbColumnInfo[] | null; details?: DbTableDetails }) {
  const driver = driverOf(id);
  const [name, setName] = useState(table ?? "table_name");
  const [columns, setColumns] = useState<ColumnDraft[]>(() => {
    if (!initial)
      return [{ ...blankColumn(driver, 1), name: "id", primaryKey: driver !== "clickhouse", notNull: true }];
    const drafts = initial.map(draftOf);
    if (addColumn) drafts.push(blankColumn(driver, drafts.length + 1));
    return drafts;
  });
  const [drafts, setDrafts] = useState<KeyDraft[]>(() =>
    (details?.indexes ?? []).flatMap((i) => {
      const d = indexDraftOf(i, nextDraftKey++);
      return d ? [{ ...d, columnKeys: [] }] : [];
    }),
  );
  const [fkDrafts, setFkDrafts] = useState<FkDraft[]>(() =>
    (details?.foreignKeys ?? []).map((k) => ({
      ...foreignKeyDraftOf(k, nextDraftKey++),
      columnKeys: [],
      named: true,
    })),
  );
  const [checks, setChecks] = useState<CheckDraft[]>(() =>
    (details?.checks ?? []).map((c) => checkDraftOf(c, nextDraftKey++)),
  );
  // New keys and indexes list their columns as named now; existing ones as the catalog has them.
  const indexes = useMemo(
    () =>
      drafts.map((d): KeyDraft => {
        if (d.original) return d;
        const named = d.columnKeys.flatMap((k) => {
          const c = columns.find((c) => c.key === k);
          return c && !c.dropped && c.name.trim() ? [c.name.trim()] : [];
        });
        return { ...d, columns: named };
      }),
    [drafts, columns],
  );
  const foreignKeys = useMemo(
    () =>
      fkDrafts.map((d): FkDraft => {
        if (d.original) return d;
        // A dropped column drops out with its referenced column.
        const pairs = d.columnKeys.flatMap((k, i) => {
          const c = columns.find((c) => c.key === k);
          return c && !c.dropped && c.name.trim() ? [[c.name.trim(), d.refColumns[i] ?? ""] as const] : [];
        });
        return { ...d, columns: pairs.map(([c]) => c), refColumns: pairs.map(([, r]) => r) };
      }),
    [fkDrafts, columns],
  );
  const [selected, setSelected] = useState<Selection | null>(() => {
    const focus = addColumn ? columns.length - 1 : columns.findIndex((c) => c.name === focusColumn);
    const key = columns[Math.max(0, focus)]?.key;
    return key === undefined ? null : { group: "column", key };
  });
  // An added key lands below the visible part of the list.
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    listRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: "nearest" });
  }, [selected]);
  const { busy, runAndClose, failureOf } = useRunner();
  const comments = commentsSupported(driver);
  const [comment, setComment] = useState(details?.comment ?? "");
  const support = keySupport(driver, details?.foreignTable);
  const pkIndex = details?.indexes.find((i) => i.key === "primary")?.name;
  const [properties, setProperties] = useState<TableProperties>(() => tablePropertiesOf(details));

  const statements = useMemo(() => {
    if (!table) {
      const created = name.trim() || "table_name";
      return [
        createTableSql(driver, schema, created, columns, comment),
        ...createTableCommentSql(driver, schema, created, columns, comment),
        ...createTableKeySql(driver, schema, created, indexes, foreignKeys, checks),
      ];
    }
    return alterTableSql(
      driver,
      schema,
      table,
      name,
      columns,
      { original: details?.comment ?? "", value: comment, foreignTable: details?.foreignTable },
      { primaryKeyName: pkIndex, indexes, foreignKeys, checks },
      { original: tablePropertiesOf(details), value: properties },
    );
  }, [columns, indexes, foreignKeys, checks, driver, schema, table, name, comment, details, pkIndex, properties]);

  const current = (selected?.group === "column" && columns.find((c) => c.key === selected.key)) || null;
  const currentIndex = (selected?.group === "index" && indexes.find((d) => d.key === selected.key)) || null;
  const currentFk = (selected?.group === "foreignKey" && foreignKeys.find((d) => d.key === selected.key)) || null;
  const currentCheck = (selected?.group === "check" && checks.find((d) => d.key === selected.key)) || null;
  const patch = (p: Partial<ColumnDraft>) => {
    if (!current) return;
    setColumns((cs) => cs.map((c) => (c.key === current.key ? { ...c, ...p } : c)));
  };
  const patchIndex = (p: Partial<KeyDraft>) =>
    setDrafts((ds) => ds.map((d) => (d.key === currentIndex?.key ? { ...d, ...p } : d)));
  const patchFk = (p: Partial<FkDraft>) =>
    setFkDrafts((ds) => ds.map((d) => (d.key === currentFk?.key ? { ...d, ...p } : d)));
  const patchCheck = (p: Partial<CheckDraft>) =>
    setChecks((ds) => ds.map((d) => (d.key === currentCheck?.key ? { ...d, ...p } : d)));
  /** A name for a new key or constraint of the table ending in `suffix`, unique in the dialog but for the draft `own`. */
  const freeName = (suffix: string, own?: number) => {
    const base = name.trim() || table || "table_name";
    const taken = new Set([
      ...indexes.map((d) => d.name),
      ...foreignKeys.filter((d) => d.key !== own).map((d) => d.name),
      ...checks.map((d) => d.name),
    ]);
    let n = keyName(driver, base, suffix);
    for (let i = 2; taken.has(n); i++) n = keyName(driver, base, `${suffix}_${i}`);
    return n;
  };
  /** A new foreign key's name follows the table it references, as DataGrip names them (`orders_customers_fk`). */
  const fkName = (refTable: string, own?: number) => freeName(refTable ? `${refTable}_fk` : "fk", own);
  /** Adds a foreign key on the selected column; its referenced table is picked in the panel. */
  const addForeignKey = () => {
    const d: FkDraft = {
      key: nextDraftKey++,
      original: null,
      name: fkName(""),
      columns: [],
      refSchema: schema,
      refTable: "",
      refColumns: current && !current.dropped ? [""] : [],
      onDelete: "noAction",
      onUpdate: "noAction",
      dropped: false,
      columnKeys: current && !current.dropped ? [current.key] : [],
      named: false,
    };
    setFkDrafts((ds) => [...ds, d]);
    setSelected({ group: "foreignKey", key: d.key });
  };
  const add = () => {
    const c = blankColumn(driver, columns.length + 1);
    setColumns((cs) => [...cs, c]);
    setSelected({ group: "column", key: c.key });
  };
  /** Adds a unique key or an index on the selected column, named as DataGrip names them. */
  const addIndex = (kind: IndexDraft["kind"]) => {
    const d: KeyDraft = {
      key: nextDraftKey++,
      kind,
      original: null,
      name: freeName(kind === "unique" ? "uk" : "index"),
      columns: [],
      columnKeys: current && !current.dropped ? [current.key] : [],
      unique: kind === "unique",
      dropped: false,
    };
    setDrafts((ds) => [...ds, d]);
    setSelected({ group: "index", key: d.key });
  };
  const addCheck = () => {
    const d: CheckDraft = {
      key: nextDraftKey++,
      original: null,
      name: freeName("check"),
      expression: "",
      dropped: false,
    };
    setChecks((ds) => [...ds, d]);
    setSelected({ group: "check", key: d.key });
  };
  const remove = () => {
    if (currentCheck) {
      if (currentCheck.original) patchCheck({ dropped: !currentCheck.dropped });
      else {
        setChecks((ds) => ds.filter((d) => d.key !== currentCheck.key));
        setSelected(null);
      }
      return;
    }
    if (currentFk) {
      if (currentFk.original) patchFk({ dropped: !currentFk.dropped });
      else {
        setFkDrafts((ds) => ds.filter((d) => d.key !== currentFk.key));
        setSelected(null);
      }
      return;
    }
    if (currentIndex) {
      if (currentIndex.original) patchIndex({ dropped: !currentIndex.dropped });
      else {
        setDrafts((ds) => ds.filter((d) => d.key !== currentIndex.key));
        setSelected(null);
      }
      return;
    }
    if (!current) return;
    if (current.original) patch({ dropped: !current.dropped });
    else {
      const rest = columns.filter((c) => c.key !== current.key);
      setColumns(rest);
      const last = rest.at(-1);
      setSelected(last ? { group: "column", key: last.key } : null);
    }
  };
  const locked = !!current && !canAlterColumn(driver, current);
  // An existing table's primary key changes where the engine can drop and add it.
  const primaryKeyEditable = !table || canChangePrimaryKey(driver, columns, pkIndex);
  const indexLocked = !!currentIndex?.original && !canAlterIndex(driver, currentIndex);
  // An existing key or index is kept or dropped, not edited (see `IndexDraft`).
  const indexFixed = !!currentIndex && (!!currentIndex.original || currentIndex.dropped);
  const fkLocked = !!currentFk?.original && !canAlterForeignKey(driver, currentFk);
  const liveColumns = columns.filter((c) => !c.dropped && c.name.trim());
  // A foreign key to this table itself references its columns and keys as edited here.
  const ownTable: OwnTable | null =
    table === null
      ? null
      : {
          name: table,
          columns: liveColumns.map((c) => ({ name: c.name.trim(), dataType: c.dataType, primaryKey: c.primaryKey })),
          indexes: indexes
            .filter((d) => !d.dropped)
            .map((d) => ({
              unique: d.unique,
              key: d.kind === "unique" ? "unique" : null,
              columns: d.original
                ? d.columns.map((n) => columns.find((c) => c.original?.name === n)?.name.trim() ?? n)
                : d.columns,
            })),
        };
  // The list's filter (names and types) and its collapsed groups.
  const [filter, setFilter] = useState("");
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const query = filter.trim().toLowerCase();
  const matches = (...texts: string[]) => !query || texts.some((t) => t.toLowerCase().includes(query));
  const shownColumns = columns.filter((c) => matches(c.name, c.dataType));
  const groups = objectGroups(columns, indexes, foreignKeys, checks, schema, details)
    .map((g) => ({ ...g, rows: g.rows.filter((r) => matches(r.name, r.detail)) }))
    .filter((g) => g.rows.length);
  const toggleGroup = (group: string) =>
    setCollapsed((c) => {
      const next = new Set(c);
      if (!next.delete(group)) next.add(group);
      return next;
    });
  const groupHeader = (group: string, label: string, count: number) => (
    <div className={styles.modifyGroup} onMouseDown={() => toggleGroup(group)}>
      <Icon name={collapsed.has(group) ? "chevron-right" : "chevron-down"} size={12} />
      <span>{tx(label)}</span>
      <span className={styles.treeType}>{count}</span>
    </div>
  );
  const showGrants = !!table && grantsSupported(driver);
  const showProperties = !!table && hasTableProperties(details);
  const [tab, setTab] = useState<"columns" | "properties" | "grants">("columns");
  const title = table ? `Modify Table ${table}` : "Create Table";
  const typeList = `db-types-${driver}`;

  return (
    <Dialog
      open
      onClose={closeDialog}
      title={title}
      width={760}
      minWidth={560}
      minHeight={360}
      initialSize={{ w: 760, h: 700 }}
      resizable="both"
      buttons={[
        { label: "Cancel", role: "cancel" },
        {
          label: "OK",
          role: "default",
          disabled: busy || !statements.length || !name.trim(),
          onClick: () =>
            void runAndClose(id, statements).then((ok) => {
              if (!ok) return;
              // The tree and the next Modify Table show the table as it now is.
              const final = name.trim();
              void loadDetails(id, schema, final);
              // The tree is not read again after SQL Server's `sp_rename`, as it is after other statements.
              forgetTableElements(id, schema);
              if (final !== table) void loadTables(id, schema);
            }),
        },
      ]}
    >
      <div className={styles.modifyBody}>
        <div className={styles.formRow}>
          <label className={styles.formLabel} htmlFor="db-table-name">
            <T>Table:</T>
          </label>
          <Input
            id="db-table-name"
            className={styles.fill}
            value={name}
            onChange={(e) => setName(e.target.value)}
            autoFocus={!table}
          />
          <span className={styles.formHint}>{schema}</span>
        </div>
        {comments && (
          <div className={styles.formRow}>
            <label className={styles.formLabel} htmlFor="db-table-comment">
              <T>Comment:</T>
            </label>
            <Input
              id="db-table-comment"
              className={styles.fill}
              value={comment}
              onChange={(e) => setComment(e.target.value)}
            />
          </div>
        )}
        {(showGrants || showProperties) && (
          <Tabs
            variant="compact"
            aria-label={tx("Table properties")}
            activeId={tab}
            onSelect={(t) => setTab(t as typeof tab)}
            items={[
              { id: "columns", label: tx("Columns") },
              ...(showProperties ? [{ id: "properties", label: tx("Properties") }] : []),
              ...(showGrants ? [{ id: "grants", label: tx("Grants") }] : []),
            ]}
          />
        )}
        {showGrants && tab === "grants" ? (
          <GrantsPanel id={id} schema={schema} table={table} />
        ) : showProperties && tab === "properties" ? (
          <PropertiesPanel
            driver={driver}
            details={details}
            value={properties}
            onChange={(p) => setProperties((v) => ({ ...v, ...p }))}
          />
        ) : (
          <div className={styles.modifyMain}>
            <div className={styles.modifyColumns}>
              <div className={styles.modifyToolbar}>
                <IconButton icon="plus" title="Add Column" size="small" onClick={add} />
                {support.uniqueKey && (
                  <IconButton icon="db-key" title="Add Unique Key" size="small" onClick={() => addIndex("unique")} />
                )}
                {support.index && (
                  <IconButton icon="db-index" title="Add Index" size="small" onClick={() => addIndex("index")} />
                )}
                {support.foreignKey && (
                  <IconButton icon="db-foreign-key" title="Add Foreign Key" size="small" onClick={addForeignKey} />
                )}
                {support.check && <IconButton icon="db-check" title="Add Check" size="small" onClick={addCheck} />}
                <IconButton
                  icon="minus"
                  title={
                    currentCheck
                      ? currentCheck.dropped
                        ? "Keep Check"
                        : "Drop Check"
                      : currentFk
                        ? currentFk.dropped
                          ? "Keep Foreign Key"
                          : "Drop Foreign Key"
                        : currentIndex
                          ? currentIndex.dropped
                            ? currentIndex.kind === "unique"
                              ? "Keep Key"
                              : "Keep Index"
                            : currentIndex.kind === "unique"
                              ? "Drop Key"
                              : "Drop Index"
                          : current?.dropped
                            ? "Keep Column"
                            : "Drop Column"
                  }
                  size="small"
                  disabled={!(current || currentCheck || (currentIndex && !indexLocked) || (currentFk && !fkLocked))}
                  onClick={remove}
                />
                <SearchField
                  variant="bare"
                  className={styles.modifyFilter}
                  value={filter}
                  onChange={setFilter}
                  placeholder="Filter by name or type"
                  aria-label="Filter columns"
                />
              </div>
              <div ref={listRef} role="listbox" aria-label={tx("Columns")} className={styles.modifyList}>
                <div role="group" aria-label={tx("Columns")}>
                  {groupHeader("columns", "Columns", shownColumns.length)}
                  {!collapsed.has("columns") &&
                    shownColumns.map((c) => (
                      <div
                        key={c.key}
                        role="option"
                        aria-selected={selected?.group === "column" && c.key === selected.key}
                        tabIndex={-1}
                        className={styles.modifyItem}
                        data-dropped={c.dropped || undefined}
                        onMouseDown={() => setSelected({ group: "column", key: c.key })}
                      >
                        <Icon
                          name={columnIcon({
                            primaryKey: c.primaryKey,
                            // ClickHouse has it in the type, and no Not null check box here.
                            nullable: driver === "clickhouse" || !c.notNull,
                          })}
                          size={16}
                        />
                        <span className={styles.nodeLabel}>{c.name || "<unnamed>"}</span>
                        <span className={styles.treeType}>{c.dataType}</span>
                      </div>
                    ))}
                </div>
                {groups.map((g) => (
                  <div key={g.id} role="group" aria-label={tx(g.label)}>
                    {groupHeader(g.id, g.label, g.rows.length)}
                    {!collapsed.has(g.id) &&
                      g.rows.map((r) => (
                        <div
                          key={r.key}
                          role="option"
                          aria-selected={
                            !!r.select && selected?.group === r.select.group && r.select.key === selected.key
                          }
                          aria-disabled={!r.select || undefined}
                          tabIndex={r.select ? -1 : undefined}
                          className={styles.modifyItem}
                          data-dropped={r.dropped || undefined}
                          onMouseDown={() => {
                            if (r.select) setSelected(r.select);
                          }}
                          {...tooltipAttrs(`${r.name} ${r.detail}`, undefined, true)}
                        >
                          <Icon name={g.icon} size={16} />
                          <span className={styles.nodeLabel}>{r.name}</span>
                          <span className={styles.treeType}>{r.detail}</span>
                        </div>
                      ))}
                  </div>
                ))}
              </div>
            </div>
            <div className={styles.modifyProps}>
              {current ? (
                <>
                  <label className={styles.formLabel} htmlFor="db-col-name">
                    <T>Name</T>
                  </label>
                  <Input
                    id="db-col-name"
                    value={current.name}
                    disabled={current.dropped}
                    onChange={(e) => patch({ name: e.target.value })}
                  />
                  <label className={styles.formLabel} htmlFor="db-col-type">
                    <T>Data type</T>
                  </label>
                  <Input
                    id="db-col-type"
                    mono
                    list={typeList}
                    value={current.dataType}
                    disabled={current.dropped || locked}
                    onChange={(e) => patch({ dataType: e.target.value })}
                  />
                  {driver !== "clickhouse" && (
                    <>
                      <span />
                      <Checkbox
                        checked={current.notNull}
                        disabled={current.dropped || locked}
                        onChange={(notNull) => patch({ notNull })}
                        label="Not null"
                      />
                    </>
                  )}
                  {(table ? support.primaryKey : driver !== "clickhouse") && (
                    <>
                      <span />
                      <Checkbox
                        checked={current.primaryKey}
                        disabled={current.dropped || !primaryKeyEditable}
                        // A primary key column is NOT NULL.
                        onChange={(primaryKey) => patch(primaryKey ? { primaryKey, notNull: true } : { primaryKey })}
                        label="Primary key"
                      />
                    </>
                  )}
                  <label className={styles.formLabel} htmlFor="db-col-default">
                    <T>Default</T>
                  </label>
                  <Input
                    id="db-col-default"
                    mono
                    placeholder="expression"
                    value={current.default}
                    disabled={current.dropped || locked}
                    onChange={(e) => patch({ default: e.target.value })}
                  />
                  {comments && (
                    <>
                      <label className={styles.formLabel} htmlFor="db-col-comment">
                        <T>Column comment</T>
                      </label>
                      <Input
                        id="db-col-comment"
                        value={current.comment}
                        disabled={current.dropped || locked}
                        onChange={(e) => patch({ comment: e.target.value })}
                      />
                    </>
                  )}
                  {locked && (
                    <>
                      <span />
                      <span className={styles.formHint}>
                        <T>SQLite can rename or drop an existing column, not change its type, NOT NULL or default.</T>
                      </span>
                    </>
                  )}
                </>
              ) : currentIndex ? (
                <>
                  <label className={styles.formLabel} htmlFor="db-key-name">
                    <T>Name</T>
                  </label>
                  <Input
                    id="db-key-name"
                    value={currentIndex.name}
                    disabled={indexFixed}
                    onChange={(e) => patchIndex({ name: e.target.value })}
                  />
                  <span className={styles.formLabel}>
                    <T>Columns</T>
                  </span>
                  <div role="group" aria-label={tx("Key columns")} className={styles.modifyKeyColumns}>
                    {currentIndex.original
                      ? currentIndex.original.columns.map((n) => (
                          <Checkbox key={n} checked disabled onChange={() => {}} label={<span>{n}</span>} />
                        ))
                      : liveColumns.map((c) => (
                          <Checkbox
                            key={c.key}
                            checked={currentIndex.columnKeys.includes(c.key)}
                            disabled={indexFixed}
                            // Checked in the order the key lists them.
                            onChange={(on) =>
                              patchIndex({
                                columnKeys: on
                                  ? [...currentIndex.columnKeys, c.key]
                                  : currentIndex.columnKeys.filter((k) => k !== c.key),
                              })
                            }
                            label={<span>{c.name}</span>}
                          />
                        ))}
                  </div>
                  {currentIndex.kind === "index" && (
                    <>
                      <span />
                      <Checkbox
                        checked={currentIndex.unique}
                        disabled={indexFixed}
                        onChange={(unique) => patchIndex({ unique })}
                        label="Unique"
                      />
                    </>
                  )}
                  {indexLocked && (
                    <>
                      <span />
                      <span className={styles.formHint}>
                        <T>SQLite cannot drop the index of a primary key or unique constraint.</T>
                      </span>
                    </>
                  )}
                </>
              ) : currentFk ? (
                <ForeignKeyPanel
                  id={id}
                  driver={driver}
                  schema={schema}
                  draft={fkDrafts.find((d) => d.key === currentFk.key) ?? currentFk}
                  columns={liveColumns}
                  ownTable={ownTable}
                  locked={fkLocked}
                  onChange={(p) => {
                    // The name follows the referenced table until it is edited.
                    if (p.refTable !== undefined && !currentFk.named && !currentFk.original)
                      p = { ...p, name: fkName(p.refTable, currentFk.key) };
                    patchFk(p);
                  }}
                />
              ) : currentCheck ? (
                <>
                  <label className={styles.formLabel} htmlFor="db-check-name">
                    <T>Name</T>
                  </label>
                  <Input
                    id="db-check-name"
                    value={currentCheck.name}
                    disabled={!!currentCheck.original}
                    onChange={(e) => patchCheck({ name: e.target.value })}
                  />
                  <label className={styles.formLabel} htmlFor="db-check-expression">
                    <T>Expression</T>
                  </label>
                  <Input
                    id="db-check-expression"
                    mono
                    placeholder="condition"
                    value={currentCheck.expression}
                    disabled={!!currentCheck.original}
                    onChange={(e) => patchCheck({ expression: e.target.value })}
                  />
                </>
              ) : (
                <span className={styles.formHint}>
                  <T>Select a column</T>
                </span>
              )}
            </div>
          </div>
        )}
        <datalist id={typeList}>
          {TYPES[driver].map((t) => (
            <option key={t} value={t} />
          ))}
        </datalist>
        <div className={styles.modifyPreview}>
          <SqlPreview sql={statements.join("\n") || "-- no changes"} />
          {failureOf(statements)}
        </div>
      </div>
    </Dialog>
  );
}

const ACTIONS: Record<DbReferentialAction, string> = {
  noAction: "No action",
  restrict: "Restrict",
  cascade: "Cascade",
  setNull: "Set null",
  setDefault: "Set default",
};

/** The table being modified, as edited so far. */
interface OwnTable {
  name: string;
  columns: Pick<DbColumnInfo, "name" | "dataType" | "primaryKey">[];
  indexes: Pick<DbIndexInfo, "unique" | "columns" | "key">[];
}

/**
 * The Modify Table panel of a foreign key: its name, columns, referenced schema, table and columns,
 * and actions. An existing key is shown, not edited; the referenced columns are those of the table's
 * primary and unique keys, and start as its primary key.
 */
function ForeignKeyPanel({
  id,
  driver,
  schema,
  draft,
  columns,
  ownTable,
  locked,
  onChange,
}: {
  id: string;
  driver: DbDriver;
  schema: string;
  draft: FkDraft;
  columns: readonly ColumnDraft[];
  /** `null` for a table not created yet, which no key can reference. */
  ownTable: OwnTable | null;
  locked: boolean;
  onChange: (p: Partial<FkDraft>) => void;
}) {
  const fixed = !!draft.original || draft.dropped;
  const refSchema = draft.refSchema || schema;
  const schemas = useDatabase((s) => s.schemas[schemasKey(id)]);
  const tables = useDatabase((s) => s.tables[tablesKey(id, refSchema)]);
  const refDetails = useDatabase((s) =>
    draft.refTable ? s.details[detailsKey(id, refSchema, draft.refTable)] : undefined,
  );
  useEffect(() => {
    if (!fixed && !schemas) void loadSchemas(id);
  }, [fixed, id, schemas]);
  useEffect(() => {
    if (!fixed && !tables) void loadTables(id, refSchema);
  }, [fixed, id, refSchema, tables]);
  useEffect(() => {
    if (!fixed && draft.refTable && !refDetails) void loadDetails(id, refSchema, draft.refTable);
  }, [fixed, id, refSchema, draft.refTable, refDetails]);
  const loaded = refDetails?.status === "ok" ? refDetails.value : null;
  const target = refSchema === schema && draft.refTable === ownTable?.name ? ownTable : loaded;
  const refColumns = target?.columns ?? [];
  const refPk = refColumns.filter((c) => c.primaryKey).map((c) => c.name);
  // A newly picked table's columns start as its primary key, also when they arrive later.
  useEffect(() => {
    if (fixed || !refPk.length || !draft.columnKeys.length || draft.refColumns.some(Boolean)) return;
    onChange({ refColumns: draft.columnKeys.map((_, i) => refPk[i] ?? "") });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- runs once the referenced table's columns arrive
  }, [draft.refTable, refPk.join(",")]);
  const schemaOptions: SelectOption[] = (schemas?.status === "ok" ? schemas.value : []).map((n) => ({
    value: n,
    label: n,
    verbatim: true,
  }));
  if (!schemaOptions.some((o) => o.value === refSchema))
    schemaOptions.unshift({ value: refSchema, label: refSchema, verbatim: true });
  const tableOptions: SelectOption[] = (tables?.status === "ok" ? tables.value : [])
    .filter((t) => t.kind === "table")
    .map((t) => ({ value: t.name, label: t.name, verbatim: true }));
  if (draft.refTable && !tableOptions.some((o) => o.value === draft.refTable))
    tableOptions.unshift({ value: draft.refTable, label: draft.refTable, verbatim: true });
  const referenceable = referenceableColumns(driver, refColumns, target?.indexes ?? []);
  const refOptions: SelectOption[] = refColumns
    .filter((c) => referenceable.has(c.name))
    .map((c) => ({
      value: c.name,
      label: c.name,
      detail: c.dataType,
      verbatim: true,
      verbatimDetail: true,
    }));
  // Each column with its referenced column; `at` is its place in `columnKeys` and `refColumns`.
  const pairs = draft.original
    ? draft.original.columns.map((column, at) => ({ column, ref: draft.original!.refColumns[at] ?? "", at }))
    : draft.columnKeys.flatMap((k, at) => {
        const c = columns.find((c) => c.key === k);
        return c ? [{ column: c.name.trim(), ref: draft.refColumns[at] ?? "", at }] : [];
      });
  const actions = referentialActions(driver);
  const actionField = (when: "onDelete" | "onUpdate", label: string) =>
    actions[when].length > 0 && (
      <>
        <label className={styles.formLabel} htmlFor={`db-fk-${when}`}>
          <T>{label}</T>
        </label>
        <Select
          id={`db-fk-${when}`}
          value={draft[when]}
          options={actions[when].map((a) => ({ value: a, label: ACTIONS[a] }))}
          disabled={fixed}
          onChange={(a) => onChange({ [when]: a })}
        />
      </>
    );
  return (
    <>
      <label className={styles.formLabel} htmlFor="db-fk-name">
        <T>Name</T>
      </label>
      <Input
        id="db-fk-name"
        value={draft.name}
        disabled={fixed}
        onChange={(e) => onChange({ name: e.target.value, named: true })}
      />
      <span className={styles.formLabel}>
        <T>Columns</T>
      </span>
      <div role="group" aria-label={tx("Foreign key columns")} className={styles.modifyKeyColumns}>
        {draft.original
          ? draft.original.columns.map((n) => (
              <Checkbox key={n} checked disabled onChange={() => {}} label={<span>{n}</span>} />
            ))
          : columns.map((c) => {
              const at = draft.columnKeys.indexOf(c.key);
              return (
                <Checkbox
                  key={c.key}
                  checked={at >= 0}
                  disabled={fixed}
                  // Checked in the order the key lists them, each with its referenced column.
                  onChange={(on) =>
                    onChange(
                      on
                        ? {
                            columnKeys: [...draft.columnKeys, c.key],
                            refColumns: [...draft.refColumns, refPk[draft.columnKeys.length] ?? ""],
                          }
                        : {
                            columnKeys: draft.columnKeys.filter((k) => k !== c.key),
                            refColumns: draft.refColumns.filter((_, i) => i !== at),
                          },
                    )
                  }
                  label={<span>{c.name}</span>}
                />
              );
            })}
      </div>
      <label className={styles.formLabel} htmlFor="db-fk-schema">
        <T>Referenced schema</T>
      </label>
      <Select
        id="db-fk-schema"
        value={refSchema}
        options={schemaOptions}
        disabled={fixed}
        onChange={(s) => {
          if (s !== refSchema) onChange({ refSchema: s, refTable: "", refColumns: draft.columnKeys.map(() => "") });
        }}
      />
      <label className={styles.formLabel} htmlFor="db-fk-table">
        <T>Referenced table</T>
      </label>
      <Select
        id="db-fk-table"
        value={draft.refTable || null}
        options={tableOptions}
        placeholder={tx("Select a table")}
        disabled={fixed}
        onChange={(refTable) => onChange({ refTable, refColumns: draft.columnKeys.map(() => "") })}
      />
      {!fixed && target && !refOptions.length && (
        <>
          <span />
          <span className={styles.formHint}>
            <T>This table has no primary or unique key to reference.</T>
          </span>
        </>
      )}
      {pairs.length > 0 && (
        <>
          <span className={`${styles.formLabel} ${styles.modifyHeading}`}>
            <T>Referenced columns</T>
          </span>
          {pairs.map((p) => (
            <FkColumnRow
              key={p.at}
              column={p.column}
              value={p.ref}
              options={fixed ? [{ value: p.ref, label: p.ref, verbatim: true }] : refOptions}
              disabled={fixed || !draft.refTable}
              onChange={(r) => onChange({ refColumns: draft.refColumns.map((x, j) => (j === p.at ? r : x)) })}
            />
          ))}
        </>
      )}
      {actionField("onDelete", "On delete")}
      {actionField("onUpdate", "On update")}
      {locked && (
        <>
          <span />
          <span className={styles.formHint}>
            {driver === "sqlite" ? (
              <T>SQLite cannot add or drop a foreign key of an existing table.</T>
            ) : (
              <T>This foreign key has no name, so it cannot be dropped here.</T>
            )}
          </span>
        </>
      )}
    </>
  );
}

/** A column of a foreign key and the referenced column it pairs with. */
function FkColumnRow({
  column,
  value,
  options,
  disabled,
  onChange,
}: {
  column: string;
  value: string;
  options: readonly SelectOption[];
  disabled: boolean;
  onChange: (refColumn: string) => void;
}) {
  return (
    <>
      <span className={styles.formLabel}>{column}</span>
      <Select
        aria-label={tx`Referenced column of ${column}`}
        value={value || null}
        options={options}
        placeholder={tx("Select a column")}
        disabled={disabled}
        onChange={onChange}
      />
    </>
  );
}

const PERSISTENCE: Record<DbPersistence, string> = {
  permanent: "Logged",
  unlogged: "Unlogged",
  temporary: "Temporary",
};

/**
 * The Modify Table dialog's Properties tab: the owner, tablespace, storage options and
 * persistence the engine reports, and its access method or MySQL engine (editable per
 * `propertySupport`); SQL Server's and Oracle's data compression; its partition key read-only.
 */
function PropertiesPanel({
  driver,
  details,
  value,
  onChange,
}: {
  driver: DbDriver;
  details: DbTableDetails | undefined;
  value: TableProperties;
  onChange: (p: Partial<TableProperties>) => void;
}) {
  const support = propertySupport(driver);
  const reported = (v: unknown) => v !== undefined && v !== null;
  const original = details?.persistence;
  // A temporary table can't be made permanent, nor a permanent one temporary.
  const persistence: DbPersistence[] = original === "temporary" ? ["temporary"] : ["permanent", "unlogged"];
  const engine = details?.accessMethod ?? "";
  const engines = [
    ...(details?.engines ?? []).filter((e) => e.toLowerCase() !== engine.toLowerCase()),
    ...(engine ? [engine] : []),
  ].sort((a, b) => a.localeCompare(b));
  const accessMethod = reported(details?.accessMethod) && (
    <>
      <label className={styles.formLabel} htmlFor="db-table-access-method">
        {driver === "mysql" ? <T>Engine</T> : <T>Access method</T>}
      </label>
      {support.accessMethod ? (
        <Select
          id="db-table-access-method"
          value={value.accessMethod}
          options={engines.map((e) => ({ value: e, label: e }))}
          onChange={(engine) => onChange({ accessMethod: engine })}
        />
      ) : (
        <Input id="db-table-access-method" mono value={value.accessMethod} readOnly disabled />
      )}
    </>
  );
  return (
    <div className={styles.propertiesPanel}>
      {support.accessMethod && accessMethod}
      {reported(details?.owner) && (
        <>
          <label className={styles.formLabel} htmlFor="db-table-owner">
            <T>Owner</T>
          </label>
          <Input
            id="db-table-owner"
            value={value.owner}
            disabled={!support.owner}
            onChange={(e) => onChange({ owner: e.target.value })}
          />
        </>
      )}
      {reported(details?.tablespace) && (
        <>
          <label className={styles.formLabel} htmlFor="db-table-tablespace">
            {driver === "sqlServer" ? <T>Filegroup</T> : <T>Tablespace</T>}
          </label>
          {details?.tablespaces ? (
            <Select
              id="db-table-tablespace"
              value={value.tablespace}
              options={[...new Set([...details.tablespaces, value.tablespace])].map((t) => ({ value: t, label: t }))}
              onChange={(tablespace) => onChange({ tablespace })}
            />
          ) : (
            <Input
              id="db-table-tablespace"
              value={value.tablespace}
              disabled={!support.tablespace}
              onChange={(e) => onChange({ tablespace: e.target.value })}
            />
          )}
        </>
      )}
      {reported(details?.persistence) && (
        <>
          <label className={styles.formLabel} htmlFor="db-table-persistence">
            <T>Persistence</T>
          </label>
          <Select
            id="db-table-persistence"
            value={value.persistence}
            options={persistence.map((p) => ({ value: p, label: PERSISTENCE[p] }))}
            disabled={!support.persistence || original === "temporary"}
            onChange={(p) => onChange({ persistence: p })}
          />
        </>
      )}
      {!!tablePropertiesOf(details).rowFormat && (
        <>
          <label className={styles.formLabel} htmlFor="db-table-row-format">
            <T>Row format</T>
          </label>
          <Select
            id="db-table-row-format"
            value={value.rowFormat}
            options={mysqlRowFormats(value.accessMethod, value.rowFormat).map((f) => ({ value: f, label: f }))}
            onChange={(rowFormat) => onChange({ rowFormat })}
          />
        </>
      )}
      {!!value.compression && (
        <>
          <label className={styles.formLabel} htmlFor="db-table-compression">
            <T>Data compression</T>
          </label>
          <Select
            id="db-table-compression"
            value={value.compression}
            options={dataCompressions(driver, tablePropertiesOf(details).compression).map((c) => ({
              value: c,
              label: c,
            }))}
            onChange={(compression) => onChange({ compression })}
          />
        </>
      )}
      {support.storageOptions && reported(details?.storageOptions) && (
        <>
          <label className={styles.formLabel} htmlFor="db-table-options">
            <T>Storage options</T>
          </label>
          <Input
            id="db-table-options"
            mono
            placeholder={
              driver === "mysql"
                ? "key_block_size=8, stats_persistent=1"
                : driver === "oracle"
                  ? "pctfree=10, initrans=2"
                  : "fillfactor=70, autovacuum_enabled=false"
            }
            value={value.storageOptions}
            disabled={!support.storageOptions}
            onChange={(e) => onChange({ storageOptions: e.target.value })}
          />
        </>
      )}
      {!support.accessMethod && accessMethod}
      {reported(details?.partitioning) && (
        <>
          <label className={styles.formLabel} htmlFor="db-table-partitioning">
            <T>Partitioning</T>
          </label>
          <Input id="db-table-partitioning" mono value={details?.partitioning ?? ""} readOnly disabled />
        </>
      )}
    </div>
  );
}

type GrantsState =
  | { status: "loading" }
  | { status: "ok"; grants: DbTableGrant[] }
  | { status: "error"; message: string };

/** The Modify Table dialog's Grants tab: who holds which privilege on `table`, read-only. */
function GrantsPanel({ id, schema, table }: { id: string; schema: string; table: string }) {
  const [state, setState] = useState<GrantsState>({ status: "loading" });
  useEffect(() => {
    let live = true;
    loadGrants(id, schema, table).then(
      (grants) => live && setState({ status: "ok", grants }),
      (e: unknown) => live && setState({ status: "error", message: e instanceof Error ? e.message : String(e) }),
    );
    return () => {
      live = false;
    };
  }, [id, schema, table]);
  if (state.status !== "ok")
    return (
      <div className={styles.grantsPanel}>
        <span className={styles.formHint}>{state.status === "error" ? state.message : tx("Loading…")}</span>
      </div>
    );
  const { privileges, rows } = grantMatrix(state.grants);
  if (!rows.length)
    return (
      <div className={styles.grantsPanel}>
        <span className={styles.formHint}>
          <T>No privileges are granted on this table.</T>
        </span>
      </div>
    );
  return (
    <div className={styles.grantsPanel}>
      <div className={styles.grantsScroll}>
        <table className={styles.grantsTable} aria-label={tx("Grants")}>
          <thead>
            <tr>
              <th>
                <T>Grantee</T>
              </th>
              <th>
                <T>Grantor</T>
              </th>
              {privileges.map((p) => (
                <th key={p} className={styles.grantsFlag}>
                  {p}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={`${r.grantee}\u0000${r.grantor ?? ""}`}>
                <td>{r.grantee}</td>
                <td className={r.grantor ? undefined : styles.grantsNone}>{r.grantor ?? "—"}</td>
                {privileges.map((p) => {
                  const grantable = r.privileges.get(p);
                  return (
                    <td key={p} className={styles.grantsFlag}>
                      {grantable !== undefined && (
                        <span
                          className={styles.grantsMark}
                          aria-label={grantable ? tx("Granted with grant option") : tx("Granted")}
                          {...tooltipAttrs(grantable ? tx("Granted with grant option") : undefined)}
                        >
                          <Icon name="check" size={16} />
                          {grantable && <span className={styles.grantsOption}>*</span>}
                        </span>
                      )}
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <span className={styles.formHint}>
        <T>* With grant option: the grantee may grant the privilege to others.</T>
      </span>
    </div>
  );
}

// ---- Data sources -------------------------------------------------------------

function SourceUrlDialog() {
  const [url, setUrl] = useState("");
  const parsed = url.trim() ? parseSourceUrl(url) : null;
  const next = () => {
    if (!parsed) return;
    closeDialog();
    const s = parsed.source;
    const name = s.name ?? (s.driver === "jdbc" ? undefined : `${s.database || s.user || "db"}@${s.host}`);
    openSourceDialog(null, { ...s, name }, parsed.password);
  };
  return (
    <Dialog
      open
      onClose={closeDialog}
      title="Data Source from URL"
      width={560}
      buttons={[
        { label: "Cancel", role: "cancel" },
        { label: "OK", role: "default", disabled: !parsed, onClick: next },
      ]}
    >
      <div className={styles.dialogBody}>
        <label className={styles.formLabelLeft} htmlFor="db-url">
          <T>URL:</T>
        </label>
        <Input
          id="db-url"
          mono
          autoFocus
          invalid={!!url.trim() && !parsed}
          placeholder="postgresql://user@localhost:5432/db"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
        />
        <span className={styles.formHint}>
          {url.trim() && !parsed
            ? tx("Not a URL of PostgreSQL, MySQL, SQLite or a compatible database")
            : "postgresql://, mysql://, mariadb://, redshift://, tidb://…, jdbc:…, sqlite:path, jdbc:duckdb:path"}
        </span>
      </div>
    </Dialog>
  );
}

// ---- Quick Documentation ------------------------------------------------------

function QuickDoc({ node, anchor }: { node: DbNode; anchor: { x: number; y: number } }) {
  const id = nodeTarget(node) ?? "";
  const source = sourceById(id);
  const t = tableOf(node);
  const [ddl, setDdl] = useState<string | null>(null);
  const object = schemaObjectOf(node);
  const showDdl = node.kind === "table" || !!object;
  useEffect(() => {
    if (!showDdl || (!t && !object)) return;
    let live = true;
    const read = object
      ? withConnection(object.id, () => call(commands.dbObjectDdl(object.id, object.schema, object.kind, object.name)))
      : withConnection(t!.id, () => call(commands.dbDdl(t!.id, t!.schema, t!.table))).then((d) =>
          readableDdl(d, driverOf(t!.id)),
        );
    read
      .then((d) => live && setDdl(d))
      .catch((e: unknown) => live && setDdl(`-- ${e instanceof Error ? e.message : String(e)}`));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [node.key]);

  const rows: Array<[string, string]> = [];
  if (source) rows.push(["Data Source", source.name ?? ""]);
  const db = splitTarget(id).database;
  if (db) rows.push(["Database", db]);
  switch (node.kind) {
    case "source":
      rows.push(["Driver", sourceLabel(node.source).replace(/^.*\((.*)\)$/, "$1")]);
      if (node.source.comment?.trim()) rows.push(["Comment", node.source.comment.trim()]);
      rows.push(
        node.source.driver === "sqlite"
          ? ["File", node.source.file ?? ""]
          : [
              "Host",
              `${node.source.host ?? ""}${node.source.port ? `:${node.source.port}` : ""}${node.source.database ? `/${node.source.database}` : ""}`,
            ],
      );
      rows.push(["Status", connectedTargets(node.source.id ?? "").length ? "Connected" : "Not connected"]);
      break;
    case "database":
      rows.push(["Database", node.name]);
      break;
    case "schema":
    case "folder":
      rows.push(["Schema", node.schema]);
      break;
    case "routine":
      rows.push(
        ["Schema", node.schema],
        [node.routine.kind === "procedure" ? "Procedure" : "Function", node.routine.name],
      );
      if (node.routine.arguments) rows.push(["Arguments", node.routine.arguments]);
      if (node.routine.returns) rows.push(["Returns", node.routine.returns]);
      break;
    case "package":
      rows.push(["Schema", node.schema], ["Package", node.package.name]);
      break;
    case "sequence":
      rows.push(["Schema", node.schema], ["Sequence", node.sequence.name], ["Type", node.sequence.dataType]);
      break;
    case "trigger":
      rows.push(
        ["Table", node.table],
        ["Trigger", node.trigger.name],
        ["Fires", `${node.trigger.timing} ${node.trigger.events}`],
      );
      break;
    default:
      if (t) rows.push(["Schema", t.schema], [t.view ? "View" : "Table", t.table]);
  }
  let definition: string | null = null;
  if (node.kind === "column") {
    const c = node.column;
    const d = driverOf(id);
    definition = `${ident(d, c.name)} ${c.dataType}${c.nullable ? "" : " not null"}${c.default ? ` default ${c.default}` : ""}${c.primaryKey ? " primary key" : ""}`;
  } else if (node.kind === "index") {
    definition = `${node.index.unique ? "unique " : ""}index ${node.index.name} (${node.index.columns.join(", ")})`;
  } else if (node.kind === "foreignKey") {
    definition = `foreign key (${node.fk.columns.join(", ")}) references ${node.fk.refTable} (${node.fk.refColumns.join(", ")})`;
  } else if (node.kind === "check") {
    definition = `constraint ${node.check.name} check ${node.check.expression}`;
  } else if (node.kind === "key") {
    definition = `primary key (${node.columns.join(", ")})`;
  }
  return (
    <Popup
      open
      onClose={closeDialog}
      anchor={anchor}
      placement="bottom-start"
      className={styles.quickDoc}
      role="dialog"
      aria-label="Quick Documentation"
    >
      <dl className={styles.quickDocRows}>
        {rows.map(([k, v]) => (
          <div key={k}>
            <dt>{k}:</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>
      {definition && <SqlPreview sql={definition} label="Definition" />}
      {showDdl && <SqlPreview sql={ddl ?? "-- loading…"} label="DDL" />}
      {t && (
        <div className={styles.quickDocLinks}>
          <Button
            variant="ghost"
            onClick={() => {
              closeDialog();
              openTableData(t.id, t.schema, t.table);
            }}
          >
            <T>Show table data</T>
          </Button>
        </div>
      )}
    </Popup>
  );
}

const NO_SOURCES: readonly string[] = [];

function SourceFolderDialog({
  folder,
  sources = NO_SOURCES,
}: {
  folder: DbSourceFolder | null;
  sources?: readonly string[];
}) {
  const [name, setName] = useState(folder?.name ?? "");
  const [busy, setBusy] = useState(false);
  const submit = async () => {
    if (!name.trim() || busy) return;
    setBusy(true);
    const saved = folder ? await renameSourceFolder(folder.id, name) : await createSourceFolder(name, sources);
    if (saved) closeDialog();
    else setBusy(false);
  };
  return (
    <Dialog
      open
      onClose={closeDialog}
      title={folder ? tx("Rename Data Source Folder") : tx("New Data Source Folder")}
      width={480}
      buttons={[
        { label: "Cancel", role: "cancel" },
        {
          label: folder ? "Rename" : "Create",
          role: "default",
          disabled: busy || !name.trim(),
          onClick: () => void submit(),
        },
      ]}
    >
      <div className={styles.dialogBody}>
        <label className={styles.formLabelLeft} htmlFor="db-source-folder-name">
          <T>Folder name:</T>
        </label>
        <Input
          id="db-source-folder-name"
          autoFocus
          value={name}
          onFocus={(e) => e.currentTarget.select()}
          onChange={(e) => setName(e.target.value)}
        />
        {!folder && sources.length > 0 && (
          <span
            className={styles.formHint}
          >{tx`The ${sources.length} selected data sources will be moved into this folder.`}</span>
        )}
      </div>
    </Dialog>
  );
}

export function ObjectDialogs() {
  const dialog = useDatabase((s) => s.dialog) as DialogState | null;
  if (!dialog) return null;
  switch (dialog.kind) {
    case "rename":
      return <RenameDialog key={`${dialog.id}`} id={dialog.id} object={dialog.object} />;
    case "renameDatabase":
      return (
        <RenameDialog key={`${dialog.id}:${dialog.database}`} id={dialog.id} object={null} database={dialog.database} />
      );
    case "sourceFolder":
      return <SourceFolderDialog key={dialog.folder?.id ?? "new"} folder={dialog.folder} sources={dialog.sources} />;
    case "drop":
      return <DropDialog key={JSON.stringify([dialog.id, dialog.objects])} id={dialog.id} objects={dialog.objects} />;
    case "truncate":
      return <TruncateDialog id={dialog.id} schema={dialog.schema} table={dialog.table} />;
    case "createDatabase":
      return <CreateDialog id={dialog.id} what="database" />;
    case "createSchema":
      return <CreateDialog id={dialog.id} what="schema" />;
    case "dropDatabase":
      return (
        <DropDatabaseDialog
          key={JSON.stringify([dialog.id, dialog.databases])}
          id={dialog.id}
          databases={dialog.databases}
        />
      );
    case "modifyTable":
      return (
        <ModifyTableDialog
          id={dialog.id}
          schema={dialog.schema}
          table={dialog.table}
          focusColumn={dialog.focusColumn}
          addColumn={dialog.addColumn}
        />
      );
    case "virtualKey":
      return (
        <VirtualKeyDialog
          key={JSON.stringify([dialog.id, dialog.schema, dialog.table, dialog.column])}
          id={dialog.id}
          schema={dialog.schema}
          table={dialog.table}
          column={dialog.column}
        />
      );
    case "sourceUrl":
      return <SourceUrlDialog />;
    case "quickDoc":
      return <QuickDoc key={dialog.node.key} node={dialog.node} anchor={dialog.anchor} />;
    default:
      return null;
  }
}
