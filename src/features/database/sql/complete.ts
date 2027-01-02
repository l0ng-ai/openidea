/**
 * SQL completion candidates (DataGrip-style): what fits the caret context
 * from the analysed statement and the data source's schema model — tables
 * after FROM / JOIN (with ready-made join clauses from foreign keys), columns
 * of the tables in scope with their owner and type, join conditions after ON,
 * dialect functions and the keywords that may follow.
 */
import type { DbCompletion, DbCompletionColumn, DbCompletionTable } from "@/platform/ipc";
import { isTable, TABLE_KIND_SQL } from "../nodes";
import type { Analysis, Clause, TableRef } from "./analyze";
import {
  DATA_TYPES,
  functions,
  identifierKey,
  isReserved,
  joinKeywords,
  nameMatcher,
  PLPGSQL_KEYWORDS,
  predicateKeywords,
  statementStarters,
  type SqlDriver,
  type SqlFunction,
} from "./dialect";

export type CandidateKind =
  | "table"
  | "view"
  | "column"
  /** Several columns at once (`id, email, name`). */
  | "columns"
  | "keyword"
  | "function"
  | "schema"
  | "alias"
  | "join"
  | "type"
  | "variable"
  | "parameter";

export interface SqlCandidate {
  /** Filter / display text. */
  label: string;
  kind: CandidateKind;
  /** Grey text after the label: `(o)`, `(main)`, a signature. */
  tail?: string;
  /** Right-aligned: column type, data source. */
  type?: string;
  /** Text inserted instead of `label`. */
  insert?: string;
  /** Inserted as a snippet: `${}` marks the caret. */
  snippet?: string;
  /** Ranking within the popup (higher first). */
  boost: number;
  /** Also append `FROM <this>` to the statement (column picked before any FROM). */
  addFrom?: string;
  /** Re-open completion after inserting (`schema.`). */
  retrigger?: boolean;
  /** Column decorations. */
  primaryKey?: boolean;
  foreignKey?: boolean;
  nullable?: boolean;
  /** Side-panel documentation (plain text). */
  doc?: string;
}

/** Match the console's automatic trigger: a word or a qualifier followed by a dot. */
export function shouldAutoCompleteSql(analysis: Analysis): boolean {
  const typed = analysis.prefix.text;
  return analysis.context.kind !== "none" && (!!typed || !!analysis.qualifier) && !/^\d/.test(typed);
}

const MAX_ALL_COLUMNS = 3000;

/**
 * `name`, quoted when the dialect needs it (case, characters, reserved words).
 * A `jdbc` source quotes by the dialect its URL speaks (`dialect`); without one, only
 * what is not a plain word is quoted, which is right for the dialects that fold case
 * neither way.
 */
export function quoteIdent(name: string, driver: SqlDriver, dialect?: SqlDriver | null): string {
  const d = driver === "jdbc" && dialect ? dialect : driver;
  const plain =
    d === "postgres"
      ? /^[a-z_][a-z0-9_$]*$/
      : // Oracle and Snowflake fold unquoted names to upper case; a lower-case name must stay quoted.
        d === "oracle" || d === "snowflake"
        ? /^[A-Z_][A-Z0-9_$]*$/
        : d === "clickhouse"
          ? /^[A-Za-z_][A-Za-z0-9_]*$/
          : /^[A-Za-z_][A-Za-z0-9_$]*$/;
  if (plain.test(name) && !isReserved(name, d)) return name;
  if (d === "clickhouse") return `"${name.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  const q = d === "mysql" ? "`" : '"';
  return q + name.split(q).join(q + q) + q;
}

/** A short alias for `table` not in `taken`: `order_items` → `oi`, `users` → `u`. */
export function aliasFor(table: string, taken: ReadonlySet<string>): string {
  const words = table
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .split(/[_\s.$-]+/)
    .filter(Boolean);
  let base =
    words
      .map((w) => w[0]!)
      .join("")
      .toLowerCase()
      .replace(/[^a-z0-9_]/g, "") || "t";
  if (/^\d/.test(base)) base = `t${base}`;
  if (isReserved(base)) base = `${base}1`;
  let a = base;
  for (let n = 1; taken.has(a.toLowerCase()); n++) a = `${base}${n}`;
  return a;
}

/**
 * What lies outside the schema model, for `database.schema.table` names: the data
 * source's databases, and the schemas and tables of one, as far as they are loaded. Names are
 * matched the way the dialect matches them.
 */
export interface SqlCatalog {
  databases: readonly string[];
  /** Schemas of a database (`null`: not a database, or not loaded). */
  schemas(database: string): readonly string[] | null;
  tables(database: string, schema: string): ReadonlyArray<{ name: string; view: boolean }> | null;
  /** Tables of the other databases whose name starts with `prefix` (at most `limit`). */
  search?(
    prefix: string,
    limit: number,
  ): ReadonlyArray<{ database: string; schema: string; name: string; view: boolean }>;
}

export interface CompletionInput {
  catalog?: SqlCatalog;
  model: DbCompletion | null;
  analysis: Analysis;
  driver: SqlDriver;
  /** The dialect a `jdbc` source speaks, from its URL (`jdbcDialect`); quoting follows it. */
  dialect?: SqlDriver | null;
  /** Data source name, shown next to tables like IDEA does. */
  sourceName?: string;
}

export function sqlCandidates({
  model,
  analysis: a,
  driver,
  dialect,
  sourceName,
  catalog,
}: CompletionInput): SqlCandidate[] {
  const eq = nameMatcher(driver);
  const columnKey = (name: string) => (driver === "clickhouse" ? name.toLowerCase() : identifierKey(name, driver));
  const ctx = a.context;
  if (ctx.kind === "none") return [];
  const typedLower = /[a-z]/.test(a.prefix.text) && !/[A-Z]/.test(a.prefix.text);
  const typedUpper = /[A-Z]/.test(a.prefix.text) && !/[a-z]/.test(a.prefix.text);
  const lower = typedLower || (!typedUpper && a.lowerKeywords);
  const kw = (k: string) => (lower ? k.toLowerCase() : k);
  const tables = model?.tables ?? [];
  const defaultSchema = model?.defaultSchema ?? "";
  const exact = (n: string) => quoteIdent(n, driver, dialect);
  // Snowflake folds unquoted names to upper case, so a name typed in lower case may stay lower case.
  const lowerQualifier = !!a.qualifier?.length && a.qualifier.every((p) => /[a-z]/.test(p) && p === p.toLowerCase());
  // What is typed decides: the name's own prefix, else the qualifier before it, else the statement's keywords.
  const upperQualifier = !!a.qualifier?.length && a.qualifier.every((p) => /[A-Z]/.test(p) && p === p.toUpperCase());
  const lowerNames =
    driver === "snowflake" && (typedLower || (!typedUpper && (lowerQualifier || (!upperQualifier && a.lowerKeywords))));
  /** A database, schema or table name as it is written here. */
  const qn = (n: string) => {
    const text = exact(n);
    return lowerNames && text === n ? n.toLowerCase() : text;
  };
  const q = qn;
  const database = (name: string) => catalog?.databases.find((d) => eq(d, name));
  const schemaCandidate = (s: string, boost: number, tail?: string): SqlCandidate => ({
    label: s,
    kind: "schema",
    tail,
    type: sourceName,
    insert: `${qn(s)}.`,
    retrigger: true,
    boost,
  });
  const out: SqlCandidate[] = [];
  const keywords = (list: readonly string[], boost: number) => {
    for (const k of list) out.push({ label: kw(k), kind: "keyword", boost });
  };

  const findTable = (schema: string | null, name: string): DbCompletionTable | undefined =>
    schema
      ? tables.find((t) => eq(t.schema, schema) && eq(t.name, name))
      : (tables.find((t) => eq(t.schema, defaultSchema) && eq(t.name, name)) ?? tables.find((t) => eq(t.name, name)));
  const refTable = (r: TableRef): DbCompletionTable | undefined =>
    r.kind === "table" && !(driver === "duckdb" && r.database !== undefined) ? findTable(r.schema, r.name) : undefined;
  const columnsOf = (r: TableRef): Array<Pick<DbCompletionColumn, "name"> & Partial<DbCompletionColumn>> =>
    r.columns ? r.columns.map((name) => ({ name })) : (refTable(r)?.columns ?? []);
  const refName = (r: TableRef) => r.alias ?? r.name;
  /** Owner shown after a column: the alias, else the table qualified by its schema (IDEA's `(main.users)`). */
  const ownerOf = (r: TableRef) => {
    if (r.alias || r.kind !== "table") return refName(r);
    const t = refTable(r);
    return t?.schema ? `${t.schema}.${t.name}` : r.name;
  };
  /** One candidate inserting several columns: `id, email, name`. */
  const columnsCandidate = (r: TableRef, names: readonly string[], boost: number, qualify: boolean): SqlCandidate => ({
    label: names.join(", "),
    kind: "columns",
    tail: `(${ownerOf(r)})`,
    insert: names.map((n) => (qualify ? `${qn(refName(r))}.${qn(n)}` : qn(n))).join(", "),
    boost,
  });
  const fkColumns = new Set(
    (model?.foreignKeys ?? []).flatMap((k) => k.columns.map((c) => `${k.schema}\u0000${k.table}\u0000${c}`)),
  );
  const isFk = (t: DbCompletionTable | undefined, c: string) =>
    !!t && fkColumns.has(`${t.schema}\u0000${t.name}\u0000${c}`);
  /** How a table is written from here: unqualified in the default schema. */
  const tableText = (t: DbCompletionTable) =>
    eq(t.schema, defaultSchema) || driver === "sqlite" ? qn(t.name) : `${qn(t.schema)}.${qn(t.name)}`;
  const tableCandidate = (t: DbCompletionTable, boost: number, qualified = false): SqlCandidate => ({
    label: t.name,
    kind: isTable(t.kind) ? "table" : "view",
    tail: t.schema ? `(${t.schema})` : undefined,
    type: sourceName,
    insert: qualified ? `${qn(t.schema)}.${qn(t.name)}` : tableText(t),
    boost,
    doc: tableDoc(t),
  });
  const columnCandidate = (
    c: Partial<DbCompletionColumn> & { name: string },
    owner: string,
    table: DbCompletionTable | undefined,
    boost: number,
    insert?: string,
  ): SqlCandidate => ({
    label: c.name,
    kind: "column",
    tail: `(${owner})`,
    type: c.dataType ? c.dataType.toUpperCase() : undefined,
    insert: insert ?? qn(c.name),
    boost,
    primaryKey: !!c.primaryKey,
    foreignKey: isFk(table, c.name),
    nullable: c.nullable,
    doc: c.dataType
      ? `${owner}.${c.name} ${c.dataType}${c.nullable === false ? " NOT NULL" : ""}${c.primaryKey ? " PRIMARY KEY" : ""}`
      : undefined,
  });

  const variables = () => {
    for (const v of a.variables ?? [])
      out.push({ label: v.name, kind: v.kind, type: v.type?.toUpperCase(), insert: v.text, boost: 42 });
  };

  if (ctx.kind === "exclude") {
    const seen = new Set<string>();
    const qualifier = a.qualifier?.at(-1);
    for (const r of a.refs) {
      if (r.depth !== 0 || (ctx.owner && !eq(refName(r), ctx.owner)) || (qualifier && !eq(refName(r), qualifier)))
        continue;
      const t = refTable(r);
      for (const c of columnsOf(r)) {
        const key = columnKey(c.name);
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(columnCandidate(c, ownerOf(r), t, 40));
      }
    }
    return out;
  }

  // ---- `qualifier.` ----------------------------------------------------------
  if (a.qualifier) {
    const [first, second] = a.qualifier;
    if (a.qualifier.length === 1 && ctx.kind !== "table") {
      const ref = a.refs.find((r) => eq(r.alias, first) || (!r.alias && eq(r.name, first)));
      if (ref) {
        const t = refTable(ref);
        return columnsOf(ref).map((c) => columnCandidate(c, refName(ref), t, 50));
      }
      const variable = a.variables?.find((v) => eq(v.name, first));
      const row = variable?.row && findTable(variable.row.schema, variable.row.name);
      if (row) return row.columns.map((c) => columnCandidate(c, variable.name, row, 50));
    }
    if (a.qualifier.length === 1) {
      // DuckDB rejects two-part names when a catalog and a schema share the qualifier.
      const db = database(first!);
      const inSchema: SqlCandidate[] =
        driver === "duckdb" && db
          ? []
          : tables.filter((t) => eq(t.schema, first)).map((t) => ({ ...tableCandidate(t, 30), insert: qn(t.name) }));
      if (db) inSchema.push(...(catalog?.schemas(db) ?? []).map((s) => schemaCandidate(s, 20, `(${db})`)));
      if (inSchema.length) return inSchema;
      const t = findTable(null, first!);
      if (t && ctx.kind !== "table") return t.columns.map((c) => columnCandidate(c, t.name, t, 50));
      return [];
    }
    if ((driver === "snowflake" || driver === "duckdb") && ctx.kind === "table") {
      // `database.schema.`: the tables of that schema, wherever the database is.
      const db = a.qualifier.length === 2 ? database(first!) : undefined;
      if (!db) return [];
      return (catalog?.tables(db, second!) ?? []).map((t) => ({
        label: t.name,
        kind: t.view ? "view" : "table",
        tail: `(${db})`,
        type: sourceName,
        insert: qn(t.name),
        boost: t.view ? 28 : 30,
      }));
    }
    const [schema, name] = driver === "snowflake" ? a.qualifier.slice(-2) : [first, second];
    if (
      driver === "duckdb" &&
      (a.qualifier.length > 2 ||
        a.refs.some((r) => r.database !== undefined && eq(r.schema, schema) && eq(r.name, name)))
    )
      return [];
    const t = findTable(schema!, name!);
    return t ? t.columns.map((c) => columnCandidate(c, t.name, t, 50)) : [];
  }

  const closer = a.routine?.closer;
  if (closer && ctx.kind !== "statement") keywords([closer], 12);

  switch (ctx.kind) {
    case "statement":
      if (a.routine?.place) {
        const { place } = a.routine;
        keywords(PLPGSQL_KEYWORDS[place], place === "type" ? 10 : -10);
        if (place === "statement" || place === "target") variables();
        if (place === "type") {
          keywords(
            DATA_TYPES[driver].map((t) => t.toUpperCase()),
            20,
          );
          // `orders.total%TYPE`, `orders%ROWTYPE`
          out.push(...tables.map((t) => tableCandidate(t, 0)));
        }
        return out;
      }
      // Below the live templates (`sel`, `ins`…), as in IDEA.
      keywords(statementStarters(driver), -10);
      return out;

    case "table": {
      const taken = new Set(a.refs.flatMap((r) => [refName(r).toLowerCase(), r.name.toLowerCase()]));
      if (ctx.join) out.push(...joinCandidates(a, model, driver, dialect, taken, kw));
      for (const c of a.ctes) out.push({ label: c.name, kind: "table", tail: "(CTE)", boost: 40 });
      const schemas = new Set<string>();
      for (const t of tables) {
        schemas.add(t.schema);
        const local = eq(t.schema, defaultSchema) || driver === "sqlite";
        out.push(tableCandidate(t, local ? (isTable(t.kind) ? 30 : 28) : 0, !local));
      }
      for (const s of schemas) if (!eq(s, defaultSchema) || schemas.size > 1) out.push(schemaCandidate(s, 5));
      for (const d of catalog?.databases ?? []) out.push(schemaCandidate(d, 3, "(database)"));
      // Tables of the other databases, once enough is typed to tell which: written fully qualified.
      if (a.prefix.text.length >= 2)
        for (const t of catalog?.search?.(a.prefix.text, 200) ?? [])
          out.push({
            label: t.name,
            kind: t.view ? "view" : "table",
            tail: `(${t.database}.${t.schema})`,
            type: sourceName,
            insert: `${qn(t.database)}.${qn(t.schema)}.${qn(t.name)}`,
            boost: -5,
          });
      if (ctx.join) keywords(["LATERAL"], -10);
      if (driver === "duckdb") for (const f of functions(driver)) if (f.table) addFunction(f, 10);
      return out;
    }

    case "afterTable": {
      if (!ctx.ref.alias && ctx.ref.kind === "table" && a.verb !== "INSERT" && a.verb !== "REPLACE") {
        // IDEA suggests an alias first.
        const taken = new Set(
          a.refs.filter((r) => r !== ctx.ref).flatMap((r) => [refName(r).toLowerCase(), r.name.toLowerCase()]),
        );
        out.push({ label: aliasFor(ctx.ref.name, taken), kind: "alias", boost: 45 });
      }
      if (a.verb === "UPDATE") keywords(["SET", "AS"], 20);
      else if (a.verb === "INSERT" || a.verb === "REPLACE") keywords(["VALUES", "SELECT", "DEFAULT VALUES"], 20);
      else if (a.verb === "DELETE") keywords(["WHERE", "AS", ...(driver === "postgres" ? ["USING"] : [])], 20);
      else {
        if (ctx.ref.viaJoin) {
          out.push(
            ...conditionCandidates(a, model, ctx.ref, kw, driver).map((c) => ({
              ...c,
              label: `${kw("ON")} ${c.label}`,
              insert: `${kw("ON")} ${c.insert ?? c.label}`,
            })),
          );
          keywords(["ON", "USING"], 25);
        }
        keywords(["AS", "WHERE", ...joinKeywords(driver), "GROUP BY", "ORDER BY", "LIMIT", "UNION", "UNION ALL"], 10);
        if (driver === "snowflake") keywords(["QUALIFY", "SAMPLE", "PIVOT", "UNPIVOT", "MATCH_RECOGNIZE"], 10);
        if (driver === "duckdb") {
          keywords(["QUALIFY", "GROUP BY ALL", "ORDER BY ALL"], 10);
          if (a.fromFirst) keywords(["SELECT"], 15);
        }
      }
      return out;
    }

    case "joinCondition":
      out.push(...conditionCandidates(a, model, ctx.ref, kw, driver));
      columnContext("on");
      return out;

    case "insertColumns": {
      const t = refTable(ctx.target);
      const all = columnsOf(ctx.target);
      // The columns an INSERT needs (no default), then all of them.
      const required = all.filter((c) => !c.hasDefault).map((c) => c.name);
      if (required.length > 1) out.push(columnsCandidate(ctx.target, required, 60, false));
      if (all.length > 1 && all.length !== required.length)
        out.push(
          columnsCandidate(
            ctx.target,
            all.map((c) => c.name),
            55,
            false,
          ),
        );
      out.push(...all.map((c) => columnCandidate(c, ownerOf(ctx.target), t, 50)));
      keywords(["SELECT", "VALUES"], 5);
      return out;
    }

    case "afterInsertColumns":
      keywords(["VALUES", "SELECT"], 20);
      return out;

    case "column":
      columnContext(ctx.clause);
      return out;
  }

  function columnContext(clause: Clause) {
    const visible = a.refs;
    // `SET |` / `SET a = 1, |`: only the columns being assigned.
    const assigning = clause === "set" && (a.previous === "SET" || a.previous === ",");
    const inner = visible.filter((r) => r.depth === 0);
    // Column names in several tables of the block are inserted qualified.
    const count = new Map<string, number>();
    for (const r of inner)
      for (const c of columnsOf(r)) count.set(columnKey(c.name), (count.get(columnKey(c.name)) ?? 0) + 1);
    const seen = new Set<string>();
    for (const r of visible) {
      const t = refTable(r);
      const owner = ownerOf(r);
      for (const c of columnsOf(r)) {
        const key = `${owner}\u0000${c.name}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const ambiguous = r.depth > 0 || (count.get(columnKey(c.name)) ?? 0) > 1;
        out.push(
          columnCandidate(
            c,
            owner,
            t,
            r.depth === 0 ? 40 : 20,
            ambiguous ? `${q(refName(r))}.${q(c.name)}` : undefined,
          ),
        );
      }
      if (assigning) continue;
      out.push({ label: refName(r), kind: "alias", boost: 35 });
      // The whole column list (IDEA's "expand *" item in the select list).
      const names = columnsOf(r).map((c) => c.name);
      if (clause === "select" && r.depth === 0 && names.length > 1)
        out.push(columnsCandidate(r, names, 30, inner.length > 1));
    }
    if (assigning) return;
    variables();
    if (!inner.length && a.fromInsert !== null && clause === "select") {
      // No FROM yet: any column, and accepting it adds the FROM.
      let n = 0;
      for (const t of tables) {
        if (!eq(t.schema, defaultSchema) && driver !== "sqlite") continue;
        for (const c of t.columns) {
          if (n++ > MAX_ALL_COLUMNS) break;
          out.push({ ...columnCandidate(c, t.name, t, 0), addFrom: tableText(t) });
        }
      }
    }
    for (const c of a.ctes)
      if (!visible.some((r) => eq(r.name, c.name))) out.push({ label: c.name, kind: "table", tail: "(CTE)", boost: 0 });
    for (const name of a.selectColumns ?? []) {
      if (!out.some((c) => c.kind === "column" && eq(c.label, name)))
        out.push({ label: name, kind: "column", insert: qn(name), boost: 45 });
    }
    const selectLike = clause === "select" || clause === "having" || clause === "qualify";
    for (const f of functions(driver)) {
      if (f.table && f.name !== "range" && f.name !== "generate_series") continue;
      addFunction(f, selectLike ? 15 : f.aggregate ? 4 : 8);
    }
    keywords(clauseKeywords(clause, driver, a), 5);
  }

  function addFunction(f: SqlFunction, boost: number) {
    const name = lower || driver === "clickhouse" ? f.name : f.name.toUpperCase();
    out.push({
      label: name,
      kind: "function",
      tail: `(${f.params})`,
      type: f.returns?.toUpperCase(),
      snippet: f.params ? `${name}(\${})` : `${name}()\${0}`,
      boost,
    });
  }
}

function clauseKeywords(clause: Clause, driver: SqlDriver, a: Analysis): string[] {
  const pred = predicateKeywords(driver);
  switch (clause) {
    case "select":
      return [
        ...(a.fromFirst ? [] : ["FROM"]),
        ...(a.projectionStar ? ["EXCLUDE", "REPLACE", "RENAME"] : []),
        "DISTINCT",
        "AS",
        "CASE",
        "WHEN",
        "THEN",
        "ELSE",
        "END",
        "NULL",
        "NOT",
        "EXISTS",
        "CAST",
        ...(a.fromInsert !== null ? [] : ["WHERE"]),
      ];
    case "where":
    case "on":
    case "having":
      return [
        ...pred,
        "GROUP BY",
        "ORDER BY",
        "LIMIT",
        ...(driver === "snowflake" || driver === "duckdb" ? ["QUALIFY"] : []),
      ];
    case "qualify":
      return [...pred, "ORDER BY", "LIMIT"];
    case "group":
      return ["HAVING", "ORDER BY", "LIMIT", ...(driver === "snowflake" || driver === "duckdb" ? ["QUALIFY"] : [])];
    case "order":
      return ["ASC", "DESC", "LIMIT", "OFFSET", ...(driver === "mysql" ? [] : ["NULLS FIRST", "NULLS LAST"])];
    case "set":
      return ["WHERE", "DEFAULT", "NULL"];
    case "values":
      return ["DEFAULT", "NULL", "TRUE", "FALSE"];
    case "limit":
      return ["OFFSET", ...(driver === "snowflake" ? ["FETCH"] : [])];
    case "returning":
      return ["AS"];
    default:
      return [...pred, ...DATA_TYPES[driver].map((t) => (driver === "clickhouse" ? t : t.toUpperCase()))];
  }
}

type Kw = (k: string) => string;

/** Match orders.user_id or orders.userId to users.id only for a single-column primary key. */
function inferredIdColumn(child: DbCompletionTable, parent: DbCompletionTable): [string, string] | undefined {
  const pk = parent.columns.filter((c) => c.primaryKey);
  if (pk.length !== 1 || pk[0]!.name.toLowerCase() !== "id") return;
  const table = parent.name.toLowerCase();
  const base = table.endsWith("ies") ? table.slice(0, -3) + "y" : table.replace(/([^su])s$/, "$1");
  const column = child.columns.find((c) => {
    const name = c.name.toLowerCase();
    return name === base + "_id" || name === base + "id" || name === table + "_id" || name === table + "id";
  });
  if (column) return [column.name, pk[0]!.name];
}

function inferredPairs(a: DbCompletionTable, b: DbCompletionTable): [string, string][] {
  const ab = inferredIdColumn(a, b);
  const ba = inferredIdColumn(b, a);
  const pairs: [string, string][] = [];
  if (ab) pairs.push(ab);
  if (ba) pairs.push([ba[1], ba[0]]);
  return pairs;
}

/**
 * `JOIN |` → whole join clauses to tables related to the ones in scope: by
 * foreign key either way, then by a table name and id or matching key names.
 */
function joinCandidates(
  a: Analysis,
  model: DbCompletion | null,
  driver: SqlDriver,
  dialect: SqlDriver | null | undefined,
  taken: Set<string>,
  kw: Kw,
): SqlCandidate[] {
  if (!model) return [];
  const eq = nameMatcher(driver);
  const out: SqlCandidate[] = [];
  const q = (n: string) => quoteIdent(n, driver, dialect);
  const seen = new Set<string>();
  const local = (s: string) => eq(s, model.defaultSchema) || driver === "sqlite";
  const tableText = (schema: string, name: string) => (local(schema) ? q(name) : `${q(schema)}.${q(name)}`);
  for (const r of a.refs.filter((x) => x.depth === 0 && x.kind === "table")) {
    if (driver === "duckdb" && r.database !== undefined) continue;
    const rt = model.tables.find((t) => eq(t.name, r.name) && (r.schema ? eq(t.schema, r.schema) : true));
    if (!rt) continue;
    const ra = r.alias ?? r.name;
    const declared = new Set<string>();
    const add = (schema: string, name: string, pairs: Array<[string, string]>, boost = 60) => {
      const key = `${schema}.${name}:${pairs.join()}`;
      if (seen.has(key)) return;
      seen.add(key);
      const alias = aliasFor(name, taken);
      const cond = pairs.map(([mine, theirs]) => `${q(ra)}.${q(mine)} = ${alias}.${q(theirs)}`).join(` ${kw("AND")} `);
      const text = `${tableText(schema, name)} ${alias} ${kw("ON")} ${cond}`;
      out.push({
        label: text,
        kind: "join",
        boost,
        type: undefined,
        doc: `Join ${name} on ${pairs.map(([m, t]) => `${ra}.${m} = ${t}`).join(", ")}`,
      });
    };
    const fromKey = (schema: string, name: string, pairs: Array<[string, string]>) => {
      if (local(schema)) declared.add(identifierKey(name, driver));
      add(schema, name, pairs);
    };
    for (const fk of model.foreignKeys) {
      // r references it: `orders o JOIN users u ON u.id = o.user_id`.
      if (eq(fk.schema, rt.schema) && eq(fk.table, rt.name))
        fromKey(
          fk.refSchema,
          fk.refTable,
          fk.columns.map((c, i) => [c, fk.refColumns[i]!]),
        );
      // It references r: `users u JOIN orders o ON o.user_id = u.id`.
      if (eq(fk.refSchema, rt.schema) && eq(fk.refTable, rt.name))
        fromKey(
          fk.schema,
          fk.table,
          fk.refColumns.map((c, i) => [c, fk.columns[i]!]),
        );
    }
    // Same-named key-ish columns (`user_id` ↔ `user_id`) with no declared key.
    const keyish = rt.columns.filter((c) => c.primaryKey || /_id$/i.test(c.name));
    for (const t of model.tables) {
      if (t === rt || !local(t.schema) || declared.has(identifierKey(t.name, driver))) continue;
      for (const pair of inferredPairs(rt, t)) add(t.schema, t.name, [pair], 50);
      for (const c of keyish) {
        if (c.primaryKey && eq(c.name, "id")) continue;
        if (t.columns.some((x) => eq(x.name, c.name))) add(t.schema, t.name, [[c.name, c.name]], 45);
      }
    }
  }
  return out;
}

/** `JOIN t x ON |` → conditions relating `ref` to the other tables in scope. */
function conditionCandidates(
  a: Analysis,
  model: DbCompletion | null,
  ref: TableRef,
  kw: Kw,
  driver: SqlDriver,
): SqlCandidate[] {
  if (!model || ref.kind !== "table") return [];
  const eq = nameMatcher(driver);
  const out: SqlCandidate[] = [];
  const find = (r: TableRef) =>
    driver === "duckdb" && r.database !== undefined
      ? undefined
      : model.tables.find((t) => eq(t.name, r.name) && (r.schema ? eq(t.schema, r.schema) : true));
  const mine = find(ref);
  if (!mine) return out;
  const ma = ref.alias ?? ref.name;
  const seen = new Set<string>();
  const add = (pairs: Array<[string, string]>, other: string, boost: number) => {
    const q = (name: string) => quoteIdent(name, driver);
    const text = pairs.map(([m, o]) => `${q(other)}.${q(o)} = ${q(ma)}.${q(m)}`).join(` ${kw("AND")} `);
    if (seen.has(text)) return;
    seen.add(text);
    out.push({ label: text, kind: "join", boost });
  };
  for (const r of a.refs) {
    if (r === ref || r.depth !== 0 || r.from > ref.from) continue;
    const t = r.kind === "table" ? find(r) : undefined;
    const oa = r.alias ?? r.name;
    if (t) {
      const count = out.length;
      for (const fk of model.foreignKeys) {
        if (
          eq(fk.table, mine.name) &&
          eq(fk.schema, mine.schema) &&
          eq(fk.refTable, t.name) &&
          eq(fk.refSchema, t.schema)
        )
          add(
            fk.columns.map((c, i) => [c, fk.refColumns[i]!]),
            oa,
            60,
          );
        if (
          eq(fk.table, t.name) &&
          eq(fk.schema, t.schema) &&
          eq(fk.refTable, mine.name) &&
          eq(fk.refSchema, mine.schema)
        )
          add(
            fk.refColumns.map((c, i) => [c, fk.columns[i]!]),
            oa,
            60,
          );
      }
      // A partial match on one column of a composite foreign key changes the result.
      if (out.length > count) continue;
      if (mine !== t) for (const pair of inferredPairs(mine, t)) add([pair], oa, 50);
    }
    const theirs = t?.columns.map((c) => c.name) ?? r.columns ?? [];
    for (const c of mine.columns)
      if ((c.primaryKey && !eq(c.name, "id")) || /_id$/i.test(c.name))
        if (theirs.some((x) => eq(x, c.name))) add([[c.name, c.name]], oa, 45);
  }
  return out;
}

function tableDoc(t: DbCompletionTable): string {
  const width = Math.max(...t.columns.map((c) => c.name.length), 4);
  const cols = t.columns.map(
    (c) => `  ${c.name.padEnd(width)}  ${c.dataType}${c.nullable ? "" : " NOT NULL"}${c.primaryKey ? " PK" : ""}`,
  );
  return `${TABLE_KIND_SQL[t.kind].toUpperCase()} ${t.schema}.${t.name}\n${cols.join("\n")}`;
}
