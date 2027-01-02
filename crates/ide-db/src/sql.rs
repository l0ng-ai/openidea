//! SQL text generation per dialect: quoting, introspection queries, table
//! pages and row edits. Pure functions, so they are unit-tested without a server.

use crate::DbDriver;
use serde::{Deserialize, Serialize};
use specta::Type;

pub fn quote_ident(driver: DbDriver, name: &str) -> String {
    match driver {
        DbDriver::Clickhouse => format!("`{}`", name.replace('\\', "\\\\").replace('`', "\\`")),
        DbDriver::Mysql => format!("`{}`", name.replace('`', "``")),
        DbDriver::SqlServer => format!("[{}]", name.replace(']', "]]")),
        _ => format!("\"{}\"", name.replace('"', "\"\"")),
    }
}

pub fn quote_literal(driver: DbDriver, value: &str) -> String {
    let mut s = value.replace('\'', "''");
    if matches!(driver, DbDriver::Mysql | DbDriver::Clickhouse | DbDriver::Snowflake) {
        s = s.replace('\\', "\\\\");
    }
    format!("'{s}'")
}

pub fn qualified(driver: DbDriver, schema: &str, table: &str) -> String {
    if schema.is_empty() {
        quote_ident(driver, table)
    } else {
        format!("{}.{}", quote_ident(driver, schema), quote_ident(driver, table))
    }
}

/// PostgreSQL databases one can connect to; template databases only with `templates`.
pub fn databases(templates: bool) -> &'static str {
    if templates {
        "SELECT datname FROM pg_database WHERE datallowconn ORDER BY datname"
    } else {
        "SELECT datname FROM pg_database WHERE NOT datistemplate AND datallowconn ORDER BY datname"
    }
}

/// Databases of managed services that their users cannot use (hidden unless connected to).
pub const INTERNAL_DATABASES: &[&str] = &["rdsadmin", "azure_maintenance", "azure_sys", "cloudsqladmin"];

/// Databases available to this login; offline/restoring databases cannot be selected.
pub fn sqlserver_databases() -> &'static str {
    "SELECT name FROM sys.databases WHERE state = 0 AND HAS_DBACCESS(name) = 1 ORDER BY name"
}

pub fn schemas(driver: DbDriver, system: bool) -> &'static str {
    match driver {
        DbDriver::Jdbc => unreachable!("JDBC introspection uses DatabaseMetaData"),
        DbDriver::Mongodb => unreachable!("MongoDB introspection uses commands"),
        DbDriver::Sqlite => "SELECT name FROM pragma_database_list WHERE name <> 'temp' ORDER BY seq",
        DbDriver::Clickhouse if system => "SELECT name FROM system.databases ORDER BY name",
        DbDriver::Clickhouse => {
            "SELECT name FROM system.databases WHERE lower(name) NOT IN ('system', 'information_schema') ORDER BY name"
        }
        // `information_schema.schemata` lists only owned schemas before PostgreSQL 10 (and on servers
        // built on such a core): a read-only account would see none. Any schema it may use is listed.
        DbDriver::Postgres if system => {
            "SELECT nspname FROM pg_catalog.pg_namespace \
             WHERE nspname NOT LIKE 'pg\\_toast%' AND nspname NOT LIKE 'pg\\_temp%' \
             AND has_schema_privilege(nspname, 'USAGE') ORDER BY 1"
        }
        DbDriver::Mysql if system => "SELECT schema_name FROM information_schema.schemata ORDER BY 1",
        DbDriver::SqlServer if system => "SELECT SCHEMA_NAME FROM INFORMATION_SCHEMA.SCHEMATA ORDER BY 1",
        DbDriver::Snowflake if system => "SELECT schema_name FROM information_schema.schemata ORDER BY 1",
        DbDriver::Snowflake => {
            "SELECT schema_name FROM information_schema.schemata WHERE schema_name <> 'INFORMATION_SCHEMA' ORDER BY 1"
        }
        DbDriver::Oracle if system => "SELECT username FROM all_users ORDER BY username",
        DbDriver::Oracle => {
            "SELECT username FROM all_users WHERE username NOT IN \
             ('CTXSYS', 'DBSFWUSER', 'DVSYS', 'GSMADMIN_INTERNAL', 'LBACSYS', 'MDDATA', 'MDSYS', 'OLAPSYS', \
             'OUTLN', 'SYS', 'SYSTEM', 'XDB', 'XS$NULL') ORDER BY username"
        }
        DbDriver::Postgres => {
            "SELECT nspname FROM pg_catalog.pg_namespace \
             WHERE nspname NOT IN ('pg_catalog', 'information_schema') \
             AND nspname NOT LIKE 'pg\\_toast%' AND nspname NOT LIKE 'pg\\_temp%' \
             AND has_schema_privilege(nspname, 'USAGE') ORDER BY 1"
        }
        DbDriver::Mysql => {
            "SELECT schema_name FROM information_schema.schemata \
             WHERE schema_name NOT IN ('information_schema', 'mysql', 'performance_schema', 'sys') ORDER BY 1"
        }
        DbDriver::SqlServer => {
            "SELECT SCHEMA_NAME FROM INFORMATION_SCHEMA.SCHEMATA \
             WHERE SCHEMA_NAME NOT IN ('sys', 'INFORMATION_SCHEMA', 'guest') ORDER BY 1"
        }
    }
}

/// Rows: `name, kind, comment` where kind is `table`, `view` or `materialized view`; PostgreSQL
/// also has `foreign table` and adds the parent partitioned table of a declarative partition as
/// `schema.name` (else `NULL`). Oracle adds, after an empty parent, 1 for a table the database made.
pub fn tables(driver: DbDriver, schema: &str) -> String {
    match driver {
        DbDriver::Jdbc => unreachable!("JDBC introspection uses DatabaseMetaData"),
        DbDriver::Mongodb => unreachable!("MongoDB introspection uses commands"),
        DbDriver::Clickhouse => format!(
            "SELECT name, CASE engine WHEN 'View' THEN 'view' WHEN 'MaterializedView' THEN 'materialized view' \
             WHEN 'WindowView' THEN 'view' ELSE 'table' END, comment FROM system.tables \
             WHERE database = {} AND is_temporary = 0 ORDER BY name",
            quote_literal(driver, schema)
        ),
        DbDriver::Sqlite => format!(
            "SELECT name, type, NULL FROM {}.sqlite_master WHERE type IN ('table', 'view') \
             AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name",
            quote_ident(driver, schema)
        ),
        DbDriver::Snowflake => format!(
            "SELECT table_name, CASE table_type WHEN 'VIEW' THEN 'view' WHEN 'MATERIALIZED VIEW' THEN 'materialized view' \
             ELSE 'table' END, comment FROM information_schema.tables WHERE table_schema = {} ORDER BY 1",
            quote_literal(driver, schema)
        ),
        // `all_tab_comments` leaves out the tables that hold the rows of materialized views. No view names
        // the `RUPD$_` log of an updatable one.
        DbDriver::Oracle => format!(
            "SELECT c.table_name, CASE WHEN c.table_type = 'VIEW' THEN 'view' ELSE 'table' END, c.comments, NULL, \
             CASE WHEN g.name IS NOT NULL THEN 1 END \
             FROM all_tab_comments c LEFT JOIN (\
               SELECT log_table AS name FROM all_mview_logs WHERE log_owner = {s} \
               UNION SELECT update_log FROM all_mviews WHERE owner = {s} \
               UNION SELECT table_name FROM all_tables WHERE owner = {s} \
               AND (secondary = 'Y' OR temporary = 'Y' AND table_name LIKE 'RUPD$\\_%' ESCAPE '\\')) g \
               ON g.name = c.table_name \
             WHERE c.owner = {s}{} \
             UNION ALL SELECT m.mview_name, 'materialized view', mc.comments, NULL, NULL FROM all_mviews m \
             LEFT JOIN all_mview_comments mc ON mc.owner = m.owner AND mc.mview_name = m.mview_name \
             WHERE m.owner = {s} ORDER BY 1",
            only_table(driver, "c.table_name", None),
            s = quote_literal(driver, schema)
        ),
        DbDriver::Postgres => format!(
            "SELECT c.relname, CASE c.relkind WHEN 'v' THEN 'view' WHEN 'm' THEN 'materialized view' \
             WHEN 'f' THEN 'foreign table' ELSE 'table' END, \
             obj_description(c.oid, 'pg_class'), \
             (SELECT np.nspname || '.' || pc.relname FROM pg_inherits i \
              JOIN pg_class pc ON pc.oid = i.inhparent JOIN pg_namespace np ON np.oid = pc.relnamespace \
              WHERE i.inhrelid = c.oid AND pc.relkind = 'p' LIMIT 1) \
             FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace \
             WHERE n.nspname = {} AND c.relkind IN ('r', 'v', 'm', 'p', 'f') ORDER BY 1",
            quote_literal(driver, schema)
        ),
        DbDriver::Mysql => format!(
            "SELECT table_name, CASE WHEN table_type LIKE '%VIEW%' THEN 'view' ELSE 'table' END, \
             CASE WHEN table_type LIKE '%VIEW%' THEN NULL ELSE NULLIF(table_comment, '') END \
             FROM information_schema.tables WHERE table_schema = {} ORDER BY 1",
            quote_literal(driver, schema)
        ),
        DbDriver::SqlServer => format!(
            "SELECT t.TABLE_NAME, CASE WHEN t.TABLE_TYPE LIKE '%VIEW%' THEN 'view' ELSE 'table' END, \
             CAST(ep.value AS nvarchar(max)) \
             FROM INFORMATION_SCHEMA.TABLES t \
             LEFT JOIN sys.extended_properties ep \
               ON ep.major_id = OBJECT_ID(QUOTENAME(t.TABLE_SCHEMA) + '.' + QUOTENAME(t.TABLE_NAME)) \
               AND ep.minor_id = 0 AND ep.name = 'MS_Description' \
             WHERE t.TABLE_SCHEMA = {} ORDER BY 1",
            quote_literal(driver, schema)
        ),
    }
}

/// A Snowflake column type with its size, from `information_schema.columns`.
const SNOWFLAKE_TYPE: &str = "CASE WHEN data_type = 'NUMBER' THEN 'NUMBER(' || numeric_precision || ',' || numeric_scale || ')' \
     WHEN data_type = 'TEXT' THEN 'VARCHAR(' || character_maximum_length || ')' \
     WHEN data_type LIKE 'TIME%' THEN data_type || '(' || datetime_precision || ')' ELSE data_type END";

/// A SQL Server column's type as `ALTER COLUMN` needs it back: without its length `varchar` means
/// `varchar(1)`, and without its collation a column gets the database's.
const SQLSERVER_TYPE: &str = "c.DATA_TYPE + CASE \
     WHEN c.DATA_TYPE IN ('char', 'varchar', 'nchar', 'nvarchar', 'binary', 'varbinary') \
       THEN CASE WHEN c.CHARACTER_MAXIMUM_LENGTH = -1 THEN '(max)' ELSE CONCAT('(', c.CHARACTER_MAXIMUM_LENGTH, ')') END \
     WHEN c.DATA_TYPE IN ('decimal', 'numeric') THEN CONCAT('(', c.NUMERIC_PRECISION, ',', c.NUMERIC_SCALE, ')') \
     WHEN c.DATA_TYPE IN ('time', 'datetime2', 'datetimeoffset') THEN CONCAT('(', c.DATETIME_PRECISION, ')') ELSE '' END \
     + CASE WHEN c.COLLATION_NAME <> CONVERT(sysname, DATABASEPROPERTYEX(DB_NAME(), 'Collation')) \
       THEN ' collate ' + c.COLLATION_NAME ELSE '' END";

/// An Oracle column's type with its length or precision, which the catalog keeps apart. Only a `VARCHAR2`
/// or `CHAR` counts its length in bytes or in characters; `char_length` is 0 for a `RAW`.
const ORACLE_TYPE: &str = "c.data_type || CASE \
     WHEN c.data_type IN ('NCHAR', 'NVARCHAR2') THEN '(' || c.char_length || ')' \
     WHEN c.data_type IN ('CHAR', 'VARCHAR2') \
       THEN '(' || c.char_length || CASE c.char_used WHEN 'C' THEN ' CHAR' END || ')' \
     WHEN c.data_type = 'RAW' THEN '(' || c.data_length || ')' \
     WHEN c.data_type = 'FLOAT' THEN '(' || c.data_precision || ')' \
     WHEN c.data_type = 'NUMBER' AND (c.data_precision IS NOT NULL OR c.data_scale IS NOT NULL) \
       THEN '(' || NVL(TO_CHAR(c.data_precision), '*') || \
         CASE WHEN c.data_precision IS NULL OR c.data_scale <> 0 THEN ',' || c.data_scale END || ')' END";

/// A MySQL column's default as SQL. The catalog has a literal's bare text (`new`) and, marked
/// `DEFAULT_GENERATED`, an expression without its brackets and with its quotes escaped. MariaDB's catalog
/// has SQL already. A binary text is `0x6162` there, a bit `b'10'`.
const MYSQL_DEFAULT: &str = r"CASE
    WHEN column_default IS NULL OR VERSION() LIKE '%MariaDB%'
      OR (data_type IN ('datetime', 'timestamp') AND column_default LIKE 'CURRENT\_TIMESTAMP%') THEN column_default
    WHEN extra LIKE '%DEFAULT\_GENERATED%' THEN CONCAT('(', REPLACE(REPLACE(REPLACE(column_default,
      '\\\\', CHAR(1 USING utf8mb4)), '\\''', ''''), CHAR(1 USING utf8mb4), '\\'), ')')
    WHEN data_type IN ('tinyint', 'smallint', 'mediumint', 'int', 'bigint', 'decimal', 'float', 'double', 'year', 'bit')
      OR (data_type IN ('binary', 'varbinary') AND column_default LIKE '0x%') THEN column_default
    ELSE CONCAT('''', REPLACE(REPLACE(column_default, '\\', '\\\\'), '''', ''''''), '''') END";

/// One schema's storage figures. PostgreSQL returns total + index bytes; MySQL returns data + index bytes.
pub(crate) fn table_sizes(driver: DbDriver, schema: &str) -> Option<String> {
    match driver {
        DbDriver::Postgres => Some(format!(
            "SELECT c.relname, pg_total_relation_size(c.oid), pg_indexes_size(c.oid) \
             FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace \
             WHERE n.nspname = {} AND c.relkind IN ('r', 'm') ORDER BY c.relname",
            quote_literal(driver, schema)
        )),
        DbDriver::Mysql => Some(format!(
            "SELECT table_name, data_length, index_length FROM information_schema.tables \
             WHERE table_schema = {} AND table_type = 'BASE TABLE' \
             AND data_length IS NOT NULL ORDER BY table_name",
            quote_literal(driver, schema)
        )),
        _ => None,
    }
}

/// Rows: `name, type, nullable (YES/NO or 0/1), default, is_pk (0/1)`, and on the engines that tell:
/// the column's comment (empty on SQLite and SQL Server), how the database fills the column (not on
/// ClickHouse and Snowflake), the name of the default's constraint (SQL Server), a computed column's
/// expression (PostgreSQL, SQL Server), an identity's `start, increment` (PostgreSQL, SQL Server, Oracle),
/// and on MySQL a collation other than the table's and `extra`.
/// It fills a column by computing it, `s` (stored) or `v` (virtual), by an identity, `a` (always) or `d`
/// (by default), or by a sequence's default, `g`.
pub fn columns(driver: DbDriver, schema: &str, table: &str) -> String {
    let (s, t) = (quote_literal(driver, schema), quote_literal(driver, table));
    match driver {
        DbDriver::Jdbc => unreachable!("JDBC introspection uses DatabaseMetaData"),
        DbDriver::Mongodb => unreachable!("MongoDB introspection uses commands"),
        DbDriver::Clickhouse => format!(
            "SELECT name, type, CASE WHEN startsWith(type, 'Nullable(') \
             OR startsWith(type, 'LowCardinality(Nullable(') THEN 'YES' ELSE 'NO' END, \
             if(default_kind = '', NULL, default_expression), is_in_primary_key, comment \
             FROM system.columns WHERE database = {s} AND table = {t} ORDER BY position"
        ),
        // `table_info` leaves the generated columns out; `hidden` 1 is one of a virtual table that
        // `SELECT *` leaves out too. Only the table's text tells AUTOINCREMENT, and a name or comment
        // there can hold the word too, so the key must be one SQLite allows it on: a single INTEGER
        // column of a table with a rowid.
        DbDriver::Sqlite => format!(
            "SELECT name, type, CASE WHEN \"notnull\" = 0 THEN 'YES' ELSE 'NO' END, dflt_value, \
             CASE WHEN pk > 0 THEN 1 ELSE 0 END, NULL, \
             CASE WHEN hidden = 2 THEN 'v' WHEN hidden = 3 THEN 's' WHEN pk > 0 AND upper(type) = 'INTEGER' \
               AND (SELECT count(*) FROM pragma_table_info({t}, {s}) k WHERE k.pk > 0) = 1 \
               AND EXISTS (SELECT 1 FROM {}.sqlite_master m WHERE m.type = 'table' \
               AND m.name = {t} COLLATE NOCASE AND m.sql LIKE '%AUTOINCREMENT%' \
               AND m.sql NOT LIKE '%WITHOUT%ROWID%') THEN 'd' END \
             FROM pragma_table_xinfo({t}, {s}) WHERE hidden != 1 ORDER BY cid",
            quote_ident(driver, schema)
        ),
        // The key comes from `pg_constraint`: `information_schema` hides the constraints of a table
        // the login can only read. The view has `is_generated` and `is_identity` on every server,
        // unlike `pg_attribute`; CockroachDB writes `YES` in the first. Only `attgenerated` (12) tells
        // stored from virtual (18): on a server without it, the name means that of `older`. The view's
        // own type has no length, precision, array element or enum name.
        DbDriver::Postgres => format!(
            "SELECT c.column_name, \
             (SELECT format_type(a.atttypid, a.atttypmod) FROM pg_attribute a \
               WHERE a.attrelid = format('%I.%I', c.table_schema, c.table_name)::regclass \
               AND a.attnum = c.ordinal_position), \
             c.is_nullable, c.column_default, \
             CASE WHEN EXISTS (SELECT 1 FROM pg_constraint con WHERE con.contype = 'p' \
               AND con.conrelid = format('%I.%I', c.table_schema, c.table_name)::regclass \
               AND c.ordinal_position = ANY(con.conkey)) THEN 1 ELSE 0 END, \
             col_description(format('%I.%I', c.table_schema, c.table_name)::regclass, c.ordinal_position::int), \
             CASE WHEN c.is_generated IN ('ALWAYS', 'YES') THEN \
                 (SELECT CASE attgenerated::text WHEN 'v' THEN 'v' ELSE 's' END FROM pg_attribute \
                 WHERE attrelid = format('%I.%I', c.table_schema, c.table_name)::regclass \
                 AND attnum = c.ordinal_position) \
               WHEN c.is_identity = 'YES' THEN CASE c.identity_generation WHEN 'ALWAYS' THEN 'a' ELSE 'd' END \
               WHEN c.column_default LIKE '%nextval(%' THEN 'g' END, NULL, \
             CASE WHEN c.is_generated IN ('ALWAYS', 'YES') THEN \
               (SELECT pg_get_expr(d.adbin, d.adrelid, true) FROM pg_attrdef d \
               WHERE d.adrelid = format('%I.%I', c.table_schema, c.table_name)::regclass \
               AND d.adnum = c.ordinal_position) END, c.identity_start || ', ' || c.identity_increment \
             FROM information_schema.columns c CROSS JOIN (SELECT 's'::text AS attgenerated) older \
             WHERE c.table_schema = {s} AND c.table_name = {t} \
             ORDER BY c.ordinal_position"
        ),
        // `extra` is `VIRTUAL GENERATED` or `STORED GENERATED`, on older MariaDB `VIRTUAL` or
        // `PERSISTENT`. The expression comes from the table's definition, see [`mysql_ddl_expression`].
        DbDriver::Mysql => format!(
            "SELECT column_name, column_type, is_nullable, {MYSQL_DEFAULT}, \
             CASE WHEN column_key = 'PRI' THEN 1 ELSE 0 END, column_comment, \
             CASE WHEN extra LIKE '%VIRTUAL%' THEN 'v' WHEN extra LIKE '%STORED%' OR extra LIKE '%PERSISTENT%' \
               THEN 's' WHEN extra LIKE '%auto_increment%' THEN 'd' END, NULL, NULL, NULL, \
             CASE WHEN collation_name <> (SELECT table_collation FROM information_schema.tables \
               WHERE table_schema = {s} AND table_name = {t}) THEN collation_name END, extra \
             FROM information_schema.columns WHERE table_schema = {s} AND table_name = {t} \
             ORDER BY ordinal_position"
        ),
        DbDriver::SqlServer => format!(
            "SELECT c.COLUMN_NAME, {SQLSERVER_TYPE}, c.IS_NULLABLE, c.COLUMN_DEFAULT, \
             CASE WHEN EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS tc \
               JOIN INFORMATION_SCHEMA.KEY_COLUMN_USAGE k ON k.CONSTRAINT_NAME = tc.CONSTRAINT_NAME \
               AND k.TABLE_SCHEMA = tc.TABLE_SCHEMA AND k.TABLE_NAME = tc.TABLE_NAME \
               WHERE tc.CONSTRAINT_TYPE = 'PRIMARY KEY' AND tc.TABLE_SCHEMA = {s} \
               AND tc.TABLE_NAME = {t} AND k.COLUMN_NAME = c.COLUMN_NAME) THEN 1 ELSE 0 END, NULL, \
             CASE WHEN cc.is_persisted = 1 THEN 's' WHEN cc.is_persisted = 0 THEN 'v' \
               WHEN ic.name IS NOT NULL THEN 'a' END, \
             (SELECT dc.name FROM sys.default_constraints dc WHERE dc.parent_object_id = OBJECT_ID(N{object}) \
               AND COL_NAME(dc.parent_object_id, dc.parent_column_id) = c.COLUMN_NAME), cc.definition, \
             CONVERT(nvarchar(50), ic.seed_value) + ', ' + CONVERT(nvarchar(50), ic.increment_value) \
             FROM INFORMATION_SCHEMA.COLUMNS c \
             LEFT JOIN sys.computed_columns cc ON cc.object_id = OBJECT_ID(N{object}) AND cc.name = c.COLUMN_NAME \
             LEFT JOIN sys.identity_columns ic ON ic.object_id = OBJECT_ID(N{object}) AND ic.name = c.COLUMN_NAME \
             WHERE c.TABLE_SCHEMA = {s} AND c.TABLE_NAME = {t} \
             ORDER BY c.ORDINAL_POSITION",
            object = quote_literal(driver, &qualified(driver, schema, table))
        ),
        DbDriver::Snowflake => format!(
            "SELECT column_name, {SNOWFLAKE_TYPE}, is_nullable, column_default, 0 \
             FROM information_schema.columns WHERE table_schema = {s} AND table_name = {t} ORDER BY ordinal_position"
        ),
        // `all_tab_columns` has no `virtual_column`. Such a column's `data_default` is its expression. An
        // identity's options are one text: `START WITH: 1, INCREMENT BY: 1, MAX_VALUE: …`.
        DbDriver::Oracle => format!(
            "SELECT c.column_name, {ORACLE_TYPE}, DECODE(c.nullable, 'Y', 'YES', 'NO'), c.data_default, \
             CASE WHEN k.column_name IS NOT NULL THEN 1 ELSE 0 END, cc.comments, \
             CASE WHEN (SELECT tc.virtual_column FROM all_tab_cols tc WHERE tc.owner = c.owner \
               AND tc.table_name = c.table_name AND tc.column_name = c.column_name) = 'YES' THEN 'v' \
               WHEN ic.generation_type = 'ALWAYS' THEN 'a' WHEN ic.generation_type IS NOT NULL THEN 'd' END, NULL, NULL, \
             REGEXP_REPLACE(ic.identity_options, 'START WITH: (-?[0-9]+), INCREMENT BY: (-?[0-9]+),.*', '\\1, \\2') \
             FROM all_tab_columns c \
             LEFT JOIN all_tab_identity_cols ic ON ic.owner = c.owner AND ic.table_name = c.table_name \
             AND ic.column_name = c.column_name \
             LEFT JOIN all_col_comments cc ON cc.owner = c.owner AND cc.table_name = c.table_name \
             AND cc.column_name = c.column_name \
             LEFT JOIN (SELECT kc.column_name FROM all_constraints con \
               JOIN all_cons_columns kc ON kc.owner = con.owner AND kc.table_name = con.table_name \
               AND kc.constraint_name = con.constraint_name \
               WHERE con.constraint_type = 'P' AND con.owner = {s} AND con.table_name = {t}) k \
             ON k.column_name = c.column_name \
             WHERE c.owner = {s} AND c.table_name = {t} ORDER BY c.column_id"
        ),
    }
}

/// One row, one column: the table's comment (`NULL` or empty for none). `None` for the
/// engines whose comments the IDE doesn't read here (Snowflake reads it with `SHOW`).
pub fn table_comment(driver: DbDriver, schema: &str, table: &str) -> Option<String> {
    let (s, t) = (quote_literal(driver, schema), quote_literal(driver, table));
    match driver {
        DbDriver::Postgres => Some(format!(
            "SELECT obj_description(c.oid, 'pg_class') FROM pg_class c \
             JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = {s} AND c.relname = {t}"
        )),
        // A view's `table_comment` is the word `VIEW`.
        DbDriver::Mysql => Some(format!(
            "SELECT CASE WHEN table_type = 'VIEW' THEN NULL ELSE table_comment END \
             FROM information_schema.tables WHERE table_schema = {s} AND table_name = {t}"
        )),
        DbDriver::Oracle => {
            Some(format!("SELECT comments FROM all_tab_comments WHERE owner = {s} AND table_name = {t}"))
        }
        DbDriver::Clickhouse => Some(format!("SELECT comment FROM system.tables WHERE database = {s} AND name = {t}")),
        _ => None,
    }
}

/// One row of a table's properties and, last, its comment; no row for a view. `None` for the
/// engines whose tables have none the IDE reads.
/// PostgreSQL: `owner, tablespace, access method, storage options (name=value per line),
/// partition key, persistence (p/u/t)`, and after the comment 1 for a foreign table.
/// MySQL: `engine, the engines to choose from, row format, create options, 1 where a tablespace can
/// be named`; [`mysql_ddl_properties`] has the rest.
/// SQL Server: `filegroup, partition scheme (column), the lowest and the highest data compression
/// of the partitions`, which differ when the partitions do; no row for a memory-optimized table.
/// Oracle: `tablespace, partition key, Y for a temporary table, pctfree, initrans, data compression`,
/// a view and a table that can't be moved with only their comment.
pub fn table_properties(driver: DbDriver, schema: &str, table: &str) -> Option<String> {
    let (s, t) = (quote_literal(driver, schema), quote_literal(driver, table));
    match driver {
        // `reltablespace` 0 is the database's default tablespace; the TOAST table's options are
        // set as `toast.name`.
        DbDriver::Postgres => Some(format!(
            "SELECT pg_get_userbyid(c.relowner), COALESCE(ts.spcname, (SELECT dt.spcname FROM pg_database d \
             JOIN pg_tablespace dt ON dt.oid = d.dattablespace WHERE d.datname = current_database())), \
             am.amname, array_to_string(array_cat(c.reloptions, \
             (SELECT array_agg('toast.' || o) FROM unnest(tc.reloptions) o)), chr(10)), \
             pg_get_partkeydef(c.oid), c.relpersistence, obj_description(c.oid, 'pg_class'), \
             CASE WHEN c.relkind = 'f' THEN 1 END \
             FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace \
             LEFT JOIN pg_class tc ON tc.oid = c.reltoastrelid \
             LEFT JOIN pg_tablespace ts ON ts.oid = c.reltablespace LEFT JOIN pg_am am ON am.oid = c.relam \
             WHERE n.nspname = {s} AND c.relname = {t} AND c.relkind IN ('r', 'p', 'f')"
        )),
        // MariaDB parses `tablespace` and ignores it. `BLACKHOLE` and
        // `MRG_MYISAM` would discard the table's rows; the other two engines left out take no user tables.
        DbDriver::Mysql => Some(format!(
            "SELECT engine, (SELECT GROUP_CONCAT(e.engine ORDER BY e.engine) FROM information_schema.engines e \
             WHERE e.support IN ('YES', 'DEFAULT') \
             AND e.engine NOT IN ('BLACKHOLE', 'MRG_MYISAM', 'PERFORMANCE_SCHEMA', 'SEQUENCE')), row_format, create_options, \
             CASE WHEN engine = 'InnoDB' AND version() NOT LIKE '%MariaDB%' THEN 1 END, table_comment \
             FROM information_schema.tables \
             WHERE table_schema = {s} AND table_name = {t} AND table_type <> 'VIEW'"
        )),
        // Index 0 is the heap and 1 the clustered index: the table's own rows.
        DbDriver::SqlServer => Some(format!(
            "SELECT CASE WHEN ds.type = 'FG' THEN ds.name END, \
             CASE WHEN ds.type = 'PS' THEN ds.name + ' (' + c.name + ')' END, \
             MIN(p.data_compression_desc), MAX(p.data_compression_desc) \
             FROM sys.tables t JOIN sys.schemas s ON s.schema_id = t.schema_id \
             JOIN sys.indexes i ON i.object_id = t.object_id AND i.index_id IN (0, 1) \
             JOIN sys.data_spaces ds ON ds.data_space_id = i.data_space_id \
             JOIN sys.partitions p ON p.object_id = i.object_id AND p.index_id = i.index_id \
             LEFT JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id \
             AND ic.partition_ordinal = 1 \
             LEFT JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id \
             WHERE s.name = {s} AND t.name = {t} GROUP BY ds.type, ds.name, c.name"
        )),
        // An index-organized, clustered or external table has no segment of its own to move.
        DbDriver::Oracle => Some(format!(
            "SELECT t.tablespace_name, (SELECT p.partitioning_type || ' (' || \
               (SELECT LISTAGG(k.column_name, ', ') WITHIN GROUP (ORDER BY k.column_position) \
                FROM all_part_key_columns k WHERE k.owner = p.owner AND k.name = p.table_name \
                AND TRIM(k.object_type) = 'TABLE') || ')' \
               FROM all_part_tables p WHERE p.owner = c.owner AND p.table_name = c.table_name), \
             t.temporary, t.pct_free, t.ini_trans, \
             CASE t.compression WHEN 'ENABLED' THEN LOWER(t.compress_for) ELSE 'none' END, c.comments \
             FROM all_tab_comments c LEFT JOIN all_tables t ON t.owner = c.owner AND t.table_name = c.table_name \
             AND t.iot_type IS NULL AND t.cluster_name IS NULL AND NOT EXISTS (SELECT 1 FROM all_external_tables e \
               WHERE e.owner = t.owner AND e.table_name = t.table_name) \
             WHERE c.owner = {s} AND c.table_name = {t}"
        )),
        _ => None,
    }
}

/// The tablespaces an Oracle user can put a table in.
pub const ORACLE_TABLESPACES: &str =
    "SELECT tablespace_name FROM user_tablespaces WHERE contents = 'PERMANENT' ORDER BY tablespace_name";

/// MySQL's `create_options` (`max_rows=10 COMPRESSION="zlib" partitioned`, MariaDB's
/// `` `page_compressed`='1' ``) as `(name, value)`: names in lower case, values without quotes,
/// words that aren't options left out.
pub fn mysql_create_options(text: &str) -> Vec<(String, String)> {
    let (mut words, mut word, mut quote) = (Vec::new(), String::new(), None);
    for c in text.chars() {
        match quote {
            Some(q) if c == q => quote = None,
            None if matches!(c, '"' | '\'' | '`') => quote = Some(c),
            None if c == ' ' => words.push(std::mem::take(&mut word)),
            _ => word.push(c),
        }
    }
    words.push(word);
    words
        .iter()
        .filter_map(|w| w.split_once('='))
        .map(|(name, value)| (name.to_ascii_lowercase(), value.to_owned()))
        .collect()
}

/// The tablespace a MySQL table names and its partition key (`RANGE (year(`at`))`), from its
/// `SHOW CREATE TABLE`: `information_schema` has the first only for users with `PROCESS`.
pub fn mysql_ddl_properties(ddl: &str) -> (Option<String>, Option<String>) {
    // Columns and keys are indented, so the first line starting with `)` has the table's options.
    let mut lines = ddl.lines().skip_while(|l| !l.starts_with(')'));
    let tablespace = lines
        .next()
        .and_then(|l| l[1..].trim_start().strip_prefix("/*!50100 TABLESPACE `"))
        .and_then(|rest| rest.split_once("` */"))
        .map(|(name, _)| name.replace("``", "`"));
    let clause = |line: &str, keyword: &str| {
        let line = line.trim_start();
        let line = line.strip_prefix("/*!50100 ").or_else(|| line.strip_prefix("/*!50500 ")).unwrap_or(line);
        line.strip_prefix(keyword).map(|key| key.trim_end().trim_end_matches("*/").trim_end().to_owned())
    };
    let partitioning = lines.next().and_then(|l| clause(l, "PARTITION BY ")).map(|key| {
        match lines.next().and_then(|l| clause(l, "SUBPARTITION BY ")) {
            Some(sub) => format!("{key} SUBPARTITION BY {sub}"),
            None => key,
        }
    });
    (tablespace, partitioning)
}

/// The expression of MySQL's computed column `column`, from the table's `SHOW CREATE TABLE`, which has a
/// line per column. `information_schema` escapes the quotes of a text in it once more, and its characters
/// outside ASCII come out broken.
pub fn mysql_ddl_expression(ddl: &str, column: &str) -> Option<String> {
    let name = format!("  {} ", quote_ident(DbDriver::Mysql, column));
    let line = ddl.lines().find_map(|l| l.strip_prefix(&name))?;
    let (mut quote, mut escaped, mut depth, mut start) = (None, false, 0, None);
    for (i, c) in line.char_indices() {
        match (quote, c) {
            (Some(_), _) if escaped => escaped = false,
            (Some('\'' | '"'), '\\') => escaped = true,
            (Some(q), _) if c == q => quote = None,
            (Some(_), _) => {}
            (None, '\'' | '"' | '`') => quote = Some(c),
            (None, '(') => {
                if start.is_none() && line[..i].ends_with(" AS ") {
                    (start, depth) = (Some(i + 1), 0);
                }
                depth += 1;
            }
            (None, ')') => {
                depth -= 1;
                if let Some(start) = start.filter(|_| depth == 0) {
                    return Some(line[start..i].to_owned());
                }
            }
            _ => {}
        }
    }
    None
}

/// `AND column = table` for a query of one table. For a whole schema nothing, but on Oracle, whose
/// catalog keeps the parts of dropped tables under their recycle bin names.
fn only_table(driver: DbDriver, column: &str, table: Option<&str>) -> String {
    match table {
        Some(t) => format!(" AND {column} = {}", quote_literal(driver, t)),
        None if driver == DbDriver::Oracle => format!(" AND {column} NOT LIKE 'BIN$%'"),
        None => String::new(),
    }
}

/// What SQLite's table functions are joined to: `table`, or every table of `schema`, as `m.name`.
fn sqlite_tables(schema: &str, table: Option<&str>) -> String {
    let driver = DbDriver::Sqlite;
    match table {
        Some(t) => format!("(SELECT {} AS name) m", quote_literal(driver, t)),
        // A virtual table whose module isn't loaded fails the whole query, and none has a key or an index.
        None => format!(
            "(SELECT name FROM {}.sqlite_master WHERE type = 'table' AND sql NOT LIKE 'create virtual%') m",
            quote_ident(driver, schema)
        ),
    }
}

/// Rows: `index name, unique (0/1), column, key, table` (one row per indexed column, in order) of one
/// table, or of every table of `schema` (not on ClickHouse); `key` is `p` for the primary key's index,
/// `u` for a unique constraint's, NULL otherwise (ClickHouse: absent, like the table).
// Key columns are paired from one series up to `max_index_keys` (the server's INDEX_MAX_KEYS, the
// most columns an index or key has): unlike a series per catalog row, it lets the planner find the
// table's rows through the catalog's index first.
pub fn indexes(driver: DbDriver, schema: &str, table: Option<&str>) -> String {
    let s = quote_literal(driver, schema);
    let only = |column: &str| only_table(driver, column, table);
    match driver {
        DbDriver::Jdbc => unreachable!("JDBC introspection uses DatabaseMetaData"),
        DbDriver::Mongodb => unreachable!("MongoDB introspection uses commands"),
        DbDriver::Clickhouse => format!(
            "SELECT * FROM (SELECT 'PRIMARY KEY' AS index_name, 0 AS is_unique, primary_key AS expression \
             FROM system.tables WHERE database = {s}{} AND primary_key != '' \
             UNION ALL SELECT name, 0, expr FROM system.data_skipping_indices \
             WHERE database = {s}{}) ORDER BY index_name",
            only("name"),
            only("table")
        ),
        DbDriver::Sqlite => format!(
            "SELECT il.name, il.\"unique\", ii.name, CASE il.origin WHEN 'pk' THEN 'p' WHEN 'u' THEN 'u' END, m.name \
             FROM {} JOIN pragma_index_list(m.name, {s}) il \
             JOIN pragma_index_info(il.name, {s}) ii ORDER BY m.name, il.name, ii.seqno",
            sqlite_tables(schema, table)
        ),
        DbDriver::Postgres => format!(
            "SELECT i.relname, CASE WHEN ix.indisunique THEN 1 ELSE 0 END, a.attname, \
             CASE WHEN ix.indisprimary THEN 'p' WHEN EXISTS (SELECT 1 FROM pg_constraint con \
             WHERE con.conindid = ix.indexrelid AND con.conrelid = ix.indrelid AND con.contype = 'u') THEN 'u' END, \
             t.relname \
             FROM pg_index ix JOIN pg_class t ON t.oid = ix.indrelid JOIN pg_class i ON i.oid = ix.indexrelid \
             JOIN pg_namespace n ON n.oid = t.relnamespace \
             JOIN generate_series(0, current_setting('max_index_keys')::int - 1) AS k(ord) ON k.ord < ix.indnatts \
             JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = ix.indkey[k.ord] \
             WHERE n.nspname = {s}{} ORDER BY t.relname, i.relname, k.ord",
            only("t.relname")
        ),
        DbDriver::Mysql => format!(
            "SELECT index_name, CASE WHEN non_unique = 0 THEN 1 ELSE 0 END, column_name, \
             CASE WHEN index_name = 'PRIMARY' THEN 'p' WHEN non_unique = 0 THEN 'u' END, table_name \
             FROM information_schema.statistics WHERE table_schema = {s}{} \
             ORDER BY table_name, index_name, seq_in_index",
            only("table_name")
        ),
        DbDriver::SqlServer => format!(
            "SELECT i.name, CASE WHEN i.is_unique = 1 THEN 1 ELSE 0 END, c.name, \
             CASE WHEN i.is_primary_key = 1 THEN 'p' WHEN i.is_unique_constraint = 1 THEN 'u' END, \
             OBJECT_NAME(i.object_id) \
             FROM sys.indexes i JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id \
             JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id \
             WHERE OBJECT_SCHEMA_NAME(i.object_id) = {s}{} AND i.name IS NOT NULL \
             ORDER BY 5, i.name, ic.key_ordinal",
            only("OBJECT_NAME(i.object_id)")
        ),
        DbDriver::Snowflake => "SELECT '', 0, '' WHERE 1 = 0".to_owned(),
        DbDriver::Oracle => format!(
            "SELECT i.index_name, CASE WHEN i.uniqueness = 'UNIQUE' THEN 1 ELSE 0 END, ic.column_name, \
             (SELECT MIN(LOWER(con.constraint_type)) FROM all_constraints con WHERE con.owner = i.table_owner \
             AND con.table_name = i.table_name AND con.index_name = i.index_name AND con.constraint_type IN ('P', 'U')), \
             i.table_name \
             FROM all_indexes i JOIN all_ind_columns ic \
             ON ic.index_owner = i.owner AND ic.index_name = i.index_name \
             WHERE i.owner = {s} AND i.table_owner = {s}{} ORDER BY i.table_name, i.index_name, ic.column_position",
            only("i.table_name")
        ),
    }
}

/// Rows: `table, column` of the primary keys of `schema`, in key order. `None` where [`indexes`] tells
/// them: a SQLite rowid key has no index, and a PostgreSQL or Oracle key's index may have more columns
/// than the key.
pub fn primary_keys(driver: DbDriver, schema: &str) -> Option<String> {
    let s = quote_literal(driver, schema);
    match driver {
        DbDriver::Sqlite => Some(format!(
            "SELECT m.name, c.name FROM {} JOIN pragma_table_info(m.name, {s}) c WHERE c.pk > 0 ORDER BY m.name, c.pk",
            sqlite_tables(schema, None)
        )),
        DbDriver::Postgres => Some(format!(
            "SELECT c.relname, a.attname FROM pg_constraint con JOIN pg_class c ON c.oid = con.conrelid \
             JOIN pg_namespace n ON n.oid = c.relnamespace \
             JOIN generate_series(1, current_setting('max_index_keys')::int) AS k(ord) \
               ON k.ord <= array_upper(con.conkey, 1) \
             JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = con.conkey[k.ord] \
             WHERE con.contype = 'p' AND n.nspname = {s} ORDER BY c.relname, k.ord"
        )),
        DbDriver::Oracle => Some(format!(
            "SELECT con.table_name, col.column_name FROM all_constraints con \
             JOIN all_cons_columns col ON col.owner = con.owner AND col.table_name = con.table_name \
             AND col.constraint_name = con.constraint_name \
             WHERE con.constraint_type = 'P' AND con.owner = {s}{} ORDER BY con.table_name, col.position",
            only_table(driver, "con.table_name", None)
        )),
        _ => None,
    }
}

/// Which schemas a [`completion_columns`] query reads.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CompletionScope<'a> {
    /// Every non-system schema, capped at [`COMPLETION_ROW_CAP`] rows.
    All,
    /// One schema, in full.
    Only(&'a str),
    /// Every non-system schema but this one, capped at [`COMPLETION_ROW_CAP`] rows.
    Except(&'a str),
    /// Selected schemas other than the default, sharing the row cap.
    Selected(&'a [&'a str]),
}

/// Maximum rows for completion outside the default schema.
pub const COMPLETION_ROW_CAP: usize = 50_000;

fn schema_list(driver: DbDriver, names: &[&str]) -> String {
    names.iter().map(|name| quote_literal(driver, name)).collect::<Vec<_>>().join(", ")
}

/// Rows: `schema, table, kind (as in [`tables`]), column, type, nullable (YES/NO), is_pk (0/1), has_default (0/1)`
/// for SQL completion, grouped by table in column order.
pub fn completion_columns(driver: DbDriver, scope: CompletionScope) -> String {
    let (query, schema, order) = match driver {
        DbDriver::Jdbc => unreachable!("JDBC introspection uses DatabaseMetaData"),
        DbDriver::Mongodb => unreachable!("MongoDB introspection uses commands"),
        DbDriver::Clickhouse => (
            "SELECT c.database, c.table, CASE t.engine WHEN 'View' THEN 'view' \
             WHEN 'MaterializedView' THEN 'materialized view' WHEN 'WindowView' THEN 'view' ELSE 'table' END, \
             c.name, c.type, CASE WHEN startsWith(c.type, 'Nullable(') \
             OR startsWith(c.type, 'LowCardinality(Nullable(') THEN 'YES' ELSE 'NO' END, c.is_in_primary_key, 1, c.comment \
             FROM system.columns c JOIN system.tables t ON t.database = c.database AND t.name = c.table \
             WHERE c.database NOT IN ('system', 'information_schema', 'INFORMATION_SCHEMA') \
             AND t.database NOT IN ('system', 'information_schema', 'INFORMATION_SCHEMA') \
             AND t.is_temporary = 0",
            "c.database",
            "c.database, c.table, c.position",
        ),
        DbDriver::Sqlite => (
            "SELECT 'main', m.name, m.type, p.name, p.type, CASE WHEN p.\"notnull\" = 0 THEN 'YES' ELSE 'NO' END, \
             CASE WHEN p.pk > 0 THEN 1 ELSE 0 END, \
             CASE WHEN p.dflt_value IS NOT NULL THEN 1 \
             WHEN p.pk = 1 AND upper(p.type) = 'INTEGER' \
             AND (SELECT count(*) FROM pragma_table_info(m.name) k WHERE k.pk > 0) = 1 THEN 1 ELSE 0 END, NULL \
             FROM sqlite_master m JOIN pragma_table_xinfo(m.name) p \
             WHERE m.type IN ('table', 'view') AND m.name NOT LIKE 'sqlite\\_%' ESCAPE '\\' \
             AND p.hidden != 1",
            "'main'",
            "m.name, p.cid",
        ),
        DbDriver::Postgres => (
            "SELECT n.nspname, c.relname, CASE c.relkind WHEN 'v' THEN 'view' WHEN 'm' THEN 'materialized view' \
             WHEN 'f' THEN 'foreign table' ELSE 'table' END, a.attname, \
             format_type(a.atttypid, a.atttypmod), CASE WHEN a.attnotnull THEN 'NO' ELSE 'YES' END, \
             CASE WHEN EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = c.oid AND i.indisprimary \
               AND a.attnum = ANY(i.indkey)) THEN 1 ELSE 0 END, \
             CASE WHEN a.atthasdef OR EXISTS (SELECT 1 FROM pg_depend d WHERE d.refclassid = 'pg_class'::regclass \
               AND d.refobjid = c.oid AND d.refobjsubid = a.attnum AND d.classid = 'pg_class'::regclass \
               AND d.deptype = 'i') THEN 1 ELSE 0 END, col_description(c.oid, a.attnum) \
             FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_attribute a ON a.attrelid = c.oid \
             WHERE c.relkind IN ('r', 'v', 'm', 'p', 'f') AND a.attnum > 0 AND NOT a.attisdropped \
             AND n.nspname NOT IN ('pg_catalog', 'information_schema') \
             AND n.nspname NOT LIKE 'pg\\_toast%' AND n.nspname NOT LIKE 'pg\\_temp%'",
            "n.nspname",
            "n.nspname, c.relname, a.attnum",
        ),
        DbDriver::Mysql => (
            "SELECT c.table_schema, c.table_name, CASE WHEN t.table_type LIKE '%VIEW%' THEN 'view' ELSE 'table' END, \
             c.column_name, c.column_type, c.is_nullable, CASE WHEN c.column_key = 'PRI' THEN 1 ELSE 0 END, \
             CASE WHEN c.column_default IS NOT NULL OR c.extra LIKE '%auto_increment%' THEN 1 ELSE 0 END, c.column_comment \
             FROM information_schema.columns c JOIN information_schema.tables t \
             ON t.table_schema = c.table_schema AND t.table_name = c.table_name \
             WHERE c.table_schema NOT IN ('information_schema', 'mysql', 'performance_schema', 'sys')",
            "c.table_schema",
            "c.table_schema, c.table_name, c.ordinal_position",
        ),
        DbDriver::SqlServer => (
            "SELECT c.TABLE_SCHEMA, c.TABLE_NAME, CASE WHEN t.TABLE_TYPE LIKE '%VIEW%' THEN 'view' ELSE 'table' END, \
             c.COLUMN_NAME, c.DATA_TYPE, c.IS_NULLABLE, \
             CASE WHEN EXISTS (SELECT 1 FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS tc \
               JOIN INFORMATION_SCHEMA.KEY_COLUMN_USAGE k ON k.CONSTRAINT_NAME = tc.CONSTRAINT_NAME \
               AND k.TABLE_SCHEMA = tc.TABLE_SCHEMA AND k.TABLE_NAME = tc.TABLE_NAME \
               WHERE tc.CONSTRAINT_TYPE = 'PRIMARY KEY' AND tc.TABLE_SCHEMA = c.TABLE_SCHEMA \
               AND tc.TABLE_NAME = c.TABLE_NAME AND k.COLUMN_NAME = c.COLUMN_NAME) THEN 1 ELSE 0 END, \
             CASE WHEN c.COLUMN_DEFAULT IS NOT NULL THEN 1 ELSE 0 END, NULL \
             FROM INFORMATION_SCHEMA.COLUMNS c JOIN INFORMATION_SCHEMA.TABLES t \
             ON t.TABLE_SCHEMA = c.TABLE_SCHEMA AND t.TABLE_NAME = c.TABLE_NAME \
             WHERE c.TABLE_SCHEMA NOT IN ('sys', 'INFORMATION_SCHEMA')",
            "c.TABLE_SCHEMA",
            "c.TABLE_SCHEMA, c.TABLE_NAME, c.ORDINAL_POSITION",
        ),
        DbDriver::Snowflake => (
            "SELECT c.table_schema, c.table_name, CASE t.table_type WHEN 'VIEW' THEN 'view' \
             WHEN 'MATERIALIZED VIEW' THEN 'materialized view' ELSE 'table' END, c.column_name, c.data_type, \
             c.is_nullable, 0, CASE WHEN c.column_default IS NOT NULL THEN 1 ELSE 0 END, c.comment \
             FROM information_schema.columns c JOIN information_schema.tables t \
             ON t.table_schema = c.table_schema AND t.table_name = c.table_name \
             WHERE c.table_schema <> 'INFORMATION_SCHEMA'",
            "c.table_schema",
            "c.table_schema, c.table_name, c.ordinal_position",
        ),
        DbDriver::Oracle => (
            "SELECT c.owner, c.table_name, CASE WHEN v.view_name IS NOT NULL THEN 'view' ELSE 'table' END, \
             c.column_name, c.data_type, DECODE(c.nullable, 'Y', 'YES', 'NO'), \
             CASE WHEN k.column_name IS NOT NULL THEN 1 ELSE 0 END, \
             CASE WHEN c.data_default IS NOT NULL THEN 1 ELSE 0 END, cc.comments \
             FROM all_tab_columns c \
             LEFT JOIN all_col_comments cc ON cc.owner = c.owner AND cc.table_name = c.table_name \
             AND cc.column_name = c.column_name \
             LEFT JOIN all_views v ON v.owner = c.owner AND v.view_name = c.table_name \
             LEFT JOIN (SELECT con.owner, con.table_name, kc.column_name FROM all_constraints con \
               JOIN all_cons_columns kc ON kc.owner = con.owner AND kc.table_name = con.table_name \
               AND kc.constraint_name = con.constraint_name WHERE con.constraint_type = 'P') k \
             ON k.owner = c.owner AND k.table_name = c.table_name AND k.column_name = c.column_name \
             WHERE c.owner NOT IN ('CTXSYS', 'DBSFWUSER', 'DVSYS', 'GSMADMIN_INTERNAL', 'LBACSYS', 'MDDATA', \
             'MDSYS', 'OLAPSYS', 'OUTLN', 'SYS', 'SYSTEM', 'XDB', 'XS$NULL')",
            "c.owner",
            "c.owner, c.table_name, c.column_id",
        ),
    };
    let filter = match scope {
        CompletionScope::All => String::new(),
        CompletionScope::Only(s) => format!(" AND {schema} = {}", quote_literal(driver, s)),
        CompletionScope::Except(s) => format!(" AND {schema} <> {}", quote_literal(driver, s)),
        CompletionScope::Selected([]) => " AND 1 = 0".into(),
        CompletionScope::Selected(names) => format!(" AND {schema} IN ({})", schema_list(driver, names)),
    };
    let cap = match (scope, driver) {
        (CompletionScope::Only(_), _) | (_, DbDriver::Sqlite | DbDriver::SqlServer) => String::new(),
        (_, DbDriver::Oracle) => format!(" FETCH FIRST {COMPLETION_ROW_CAP} ROWS ONLY"),
        _ => format!(" LIMIT {COMPLETION_ROW_CAP}"),
    };
    format!("{query}{filter} ORDER BY {order}{cap}")
}

/// Rows: `schema, table, constraint, column, ref schema, ref table, ref column`
/// (one row per column pair, in key order). SQLite leaves the ref column NULL
/// when the key references the primary key implicitly.
pub fn foreign_keys(driver: DbDriver) -> &'static str {
    match driver {
        DbDriver::Jdbc => unreachable!("JDBC introspection uses DatabaseMetaData"),
        DbDriver::Mongodb => unreachable!("MongoDB introspection uses commands"),
        DbDriver::Clickhouse => "SELECT '', '', '', '', '', '', '' WHERE 0",
        DbDriver::Snowflake => "SELECT '', '', '', '', '', '', '' WHERE 1 = 0",
        DbDriver::Sqlite => {
            "SELECT 'main', m.name, f.id, f.\"from\", 'main', f.\"table\", f.\"to\" \
             FROM sqlite_master m JOIN pragma_foreign_key_list(m.name) f \
             WHERE m.type = 'table' ORDER BY m.name, f.id, f.seq"
        }
        DbDriver::Postgres => {
            "SELECT sn.nspname, sc.relname, con.conname, sa.attname, tn.nspname, tc.relname, ta.attname \
             FROM pg_constraint con \
             JOIN pg_class sc ON sc.oid = con.conrelid JOIN pg_namespace sn ON sn.oid = sc.relnamespace \
             JOIN pg_class tc ON tc.oid = con.confrelid JOIN pg_namespace tn ON tn.oid = tc.relnamespace \
             JOIN generate_series(1, current_setting('max_index_keys')::int) AS k(ord) ON k.ord <= array_upper(con.conkey, 1) \
             JOIN pg_attribute sa ON sa.attrelid = sc.oid AND sa.attnum = con.conkey[k.ord] \
             JOIN pg_attribute ta ON ta.attrelid = tc.oid AND ta.attnum = con.confkey[k.ord] \
             WHERE con.contype = 'f' AND sn.nspname NOT IN ('pg_catalog', 'information_schema') \
             ORDER BY 1, 2, 3, k.ord LIMIT 20000"
        }
        DbDriver::Mysql => {
            "SELECT table_schema, table_name, constraint_name, column_name, \
             referenced_table_schema, referenced_table_name, referenced_column_name \
             FROM information_schema.key_column_usage WHERE referenced_table_name IS NOT NULL \
             AND table_schema NOT IN ('information_schema', 'mysql', 'performance_schema', 'sys') \
             ORDER BY table_schema, table_name, constraint_name, ordinal_position LIMIT 20000"
        }
        DbDriver::SqlServer => {
            "SELECT OBJECT_SCHEMA_NAME(fk.parent_object_id), OBJECT_NAME(fk.parent_object_id), fk.name, pc.name, \
             OBJECT_SCHEMA_NAME(fk.referenced_object_id), OBJECT_NAME(fk.referenced_object_id), rc.name \
             FROM sys.foreign_keys fk JOIN sys.foreign_key_columns fkc ON fkc.constraint_object_id = fk.object_id \
             JOIN sys.columns pc ON pc.object_id = fkc.parent_object_id AND pc.column_id = fkc.parent_column_id \
             JOIN sys.columns rc ON rc.object_id = fkc.referenced_object_id AND rc.column_id = fkc.referenced_column_id \
             WHERE fk.is_ms_shipped = 0 ORDER BY 1, 2, 3, fkc.constraint_column_id"
        }
        DbDriver::Oracle => {
            "SELECT con.owner, con.table_name, con.constraint_name, col.column_name, \
             rcon.owner, rcon.table_name, rcol.column_name \
             FROM all_constraints con \
             JOIN all_cons_columns col ON col.owner = con.owner AND col.table_name = con.table_name \
             AND col.constraint_name = con.constraint_name \
             JOIN all_constraints rcon ON rcon.owner = con.r_owner AND rcon.constraint_name = con.r_constraint_name \
             JOIN all_cons_columns rcol ON rcol.owner = rcon.owner AND rcol.table_name = rcon.table_name \
             AND rcol.constraint_name = rcon.constraint_name \
             WHERE con.constraint_type = 'R' AND con.owner NOT IN ('CTXSYS', 'DBSFWUSER', 'DVSYS', \
             'GSMADMIN_INTERNAL', 'LBACSYS', 'MDDATA', 'MDSYS', 'OLAPSYS', 'OUTLN', 'SYS', 'SYSTEM', 'XDB', 'XS$NULL') \
             ORDER BY 1, 2, 3, col.position FETCH FIRST 20000 ROWS ONLY"
        }
    }
}

/// Restrict both ends of JOIN suggestions before the catalog row cap.
pub(crate) fn mysql_completion_foreign_keys(names: &[&str]) -> String {
    let list = schema_list(DbDriver::Mysql, names);
    format!(
        "SELECT table_schema, table_name, constraint_name, column_name, \
             referenced_table_schema, referenced_table_name, referenced_column_name \
             FROM information_schema.key_column_usage WHERE table_schema IN ({list}) \
             AND referenced_table_schema IN ({list}) AND referenced_table_name IS NOT NULL \
             ORDER BY table_schema, table_name, constraint_name, ordinal_position LIMIT 20000"
    )
}

/// [`foreign_keys`] rows of one table, or of every table of `schema`, each followed by the key's
/// `on delete` and `on update` actions (`NULL` where the catalog has none: ClickHouse, Snowflake,
/// Oracle's `on update`).
pub fn table_foreign_keys(driver: DbDriver, schema: &str, table: Option<&str>) -> String {
    let s = quote_literal(driver, schema);
    let only = |column: &str| only_table(driver, column, table);
    match driver {
        DbDriver::Jdbc => unreachable!("JDBC introspection uses DatabaseMetaData"),
        DbDriver::Mongodb => unreachable!("MongoDB introspection uses commands"),
        DbDriver::Clickhouse | DbDriver::Snowflake => foreign_keys(driver).to_owned(),
        DbDriver::Sqlite => format!(
            "SELECT {s}, m.name, f.id, f.\"from\", {s}, f.\"table\", f.\"to\", f.on_delete, f.on_update \
             FROM {} JOIN pragma_foreign_key_list(m.name, {s}) f ORDER BY m.name, f.id, f.seq",
            sqlite_tables(schema, table)
        ),
        DbDriver::Postgres => format!(
            "SELECT sn.nspname, sc.relname, con.conname, sa.attname, tn.nspname, tc.relname, ta.attname, \
             con.confdeltype, con.confupdtype \
             FROM pg_constraint con \
             JOIN pg_class sc ON sc.oid = con.conrelid JOIN pg_namespace sn ON sn.oid = sc.relnamespace \
             JOIN pg_class tc ON tc.oid = con.confrelid JOIN pg_namespace tn ON tn.oid = tc.relnamespace \
             JOIN generate_series(1, current_setting('max_index_keys')::int) AS k(ord) ON k.ord <= array_upper(con.conkey, 1) \
             JOIN pg_attribute sa ON sa.attrelid = sc.oid AND sa.attnum = con.conkey[k.ord] \
             JOIN pg_attribute ta ON ta.attrelid = tc.oid AND ta.attnum = con.confkey[k.ord] \
             WHERE con.contype = 'f' AND sn.nspname = {s}{} ORDER BY 2, 3, k.ord",
            only("sc.relname")
        ),
        // MySQL 5 and MariaDB open every table of the server for a catalog table whose own schema
        // and table columns aren't compared with literals; a join condition doesn't count, and one on
        // the same column undoes the literal's.
        DbDriver::Mysql => format!(
            "SELECT k.table_schema, k.table_name, k.constraint_name, k.column_name, \
             k.referenced_table_schema, k.referenced_table_name, k.referenced_column_name, r.delete_rule, r.update_rule \
             FROM information_schema.key_column_usage k \
             JOIN information_schema.referential_constraints r ON r.constraint_name = k.constraint_name{} \
             WHERE k.referenced_table_name IS NOT NULL AND k.table_schema = {s}{} \
             AND r.constraint_schema = {s}{} \
             ORDER BY k.table_name, k.constraint_name, k.ordinal_position",
            if table.is_none() { " AND r.table_name = k.table_name" } else { "" },
            only("k.table_name"),
            only("r.table_name")
        ),
        DbDriver::SqlServer => format!(
            "SELECT OBJECT_SCHEMA_NAME(fk.parent_object_id), OBJECT_NAME(fk.parent_object_id), fk.name, pc.name, \
             OBJECT_SCHEMA_NAME(fk.referenced_object_id), OBJECT_NAME(fk.referenced_object_id), rc.name, \
             fk.delete_referential_action_desc, fk.update_referential_action_desc \
             FROM sys.foreign_keys fk JOIN sys.foreign_key_columns fkc ON fkc.constraint_object_id = fk.object_id \
             JOIN sys.columns pc ON pc.object_id = fkc.parent_object_id AND pc.column_id = fkc.parent_column_id \
             JOIN sys.columns rc ON rc.object_id = fkc.referenced_object_id AND rc.column_id = fkc.referenced_column_id \
             WHERE {} ORDER BY 2, 3, fkc.constraint_column_id",
            sqlserver_parent("fk.parent_object_id", schema, table)
        ),
        DbDriver::Oracle => format!(
            "SELECT con.owner, con.table_name, con.constraint_name, col.column_name, \
             rcon.owner, rcon.table_name, rcol.column_name, con.delete_rule, NULL \
             FROM all_constraints con \
             JOIN all_cons_columns col ON col.owner = con.owner AND col.table_name = con.table_name \
             AND col.constraint_name = con.constraint_name \
             JOIN all_constraints rcon ON rcon.owner = con.r_owner AND rcon.constraint_name = con.r_constraint_name \
             JOIN all_cons_columns rcol ON rcol.owner = rcon.owner AND rcol.table_name = rcon.table_name \
             AND rcol.constraint_name = rcon.constraint_name AND rcol.position = col.position \
             WHERE con.constraint_type = 'R' AND con.owner = {s}{} \
             ORDER BY con.table_name, con.constraint_name, col.position",
            only("con.table_name")
        ),
    }
}

/// The SQL Server condition that the object `id` names is `table`, or any table of `schema`.
fn sqlserver_parent(id: &str, schema: &str, table: Option<&str>) -> String {
    let driver = DbDriver::SqlServer;
    match table {
        Some(t) => format!("{id} = OBJECT_ID(N{})", quote_literal(driver, &qualified(driver, schema, t))),
        None => format!("OBJECT_SCHEMA_NAME({id}) = {}", quote_literal(driver, schema)),
    }
}

/// The schema unqualified names resolve to (`None`: always `main`).
pub fn current_schema(driver: DbDriver) -> Option<&'static str> {
    match driver {
        DbDriver::Clickhouse => Some("SELECT currentDatabase()"),
        DbDriver::Sqlite | DbDriver::Mongodb | DbDriver::Jdbc => None,
        DbDriver::Postgres => Some("SELECT current_schema()"),
        DbDriver::Mysql => Some("SELECT DATABASE()"),
        // The login's default schema; the database is the console's target (IDEA's `database.schema`).
        DbDriver::SqlServer => Some("SELECT SCHEMA_NAME()"),
        DbDriver::Oracle => Some("SELECT SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA') FROM DUAL"),
        DbDriver::Snowflake => Some("SELECT CURRENT_SCHEMA()"),
    }
}

/// The statement that makes unqualified names resolve in `schema` on the
/// connection that runs it (a query console's active schema; `None`: the driver
/// has no schema to switch — SQLite's `main`, ClickHouse's `USE` differs, and SQL Server
/// cannot change a session's default schema, so its console schema only scopes resolution).
pub fn use_schema(driver: DbDriver, schema: &str) -> Option<String> {
    match driver {
        DbDriver::Sqlite | DbDriver::Clickhouse | DbDriver::Mongodb | DbDriver::Jdbc | DbDriver::SqlServer => None,
        DbDriver::Postgres => Some(format!("SET search_path TO {}", quote_ident(driver, schema))),
        DbDriver::Mysql => Some(format!("USE {}", quote_ident(driver, schema))),
        DbDriver::Oracle => Some(format!("ALTER SESSION SET CURRENT_SCHEMA = {}", quote_ident(driver, schema))),
        DbDriver::Snowflake => Some(format!("USE SCHEMA {}", quote_ident(driver, schema))),
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
#[serde(rename = "DbSortKey")]
pub struct SortKey {
    pub column: String,
    pub descending: bool,
}

pub(crate) fn table_select(
    qualified_name: &str,
    filter: Option<&str>,
    sort: &[SortKey],
    quote: impl Fn(&str) -> String,
) -> String {
    let mut sql = format!("SELECT * FROM {}", qualified_name);
    if let Some(f) = filter.map(str::trim).filter(|f| !f.is_empty()) {
        let mut f = f.strip_prefix("WHERE ").or_else(|| f.strip_prefix("where ")).unwrap_or(f);
        if let Some(i) = f.find(';') {
            f = &f[..i];
        }
        f = f.trim();
        if !f.is_empty() {
            sql.push_str(&format!(" WHERE {f}"));
        }
    }
    if !sort.is_empty() {
        let keys: Vec<String> =
            sort.iter().map(|k| format!("{}{}", quote(&k.column), if k.descending { " DESC" } else { "" })).collect();
        sql.push_str(&format!(" ORDER BY {}", keys.join(", ")));
    }
    sql
}

/// One page of a table: `limit + 1` rows so the caller knows whether more exist.
pub fn table_page(
    driver: DbDriver,
    schema: &str,
    table: &str,
    filter: Option<&str>,
    sort: &[SortKey],
    offset: u64,
    limit: u64,
) -> String {
    let mut sql = table_select(&qualified(driver, schema, table), filter, sort, |name| quote_ident(driver, name));
    if driver == DbDriver::SqlServer {
        if sort.is_empty() {
            sql.push_str(" ORDER BY (SELECT 1)");
        }
        sql.push_str(&format!(" OFFSET {offset} ROWS FETCH NEXT {} ROWS ONLY", limit + 1));
    } else if driver == DbDriver::Oracle {
        sql.push_str(&format!(" OFFSET {offset} ROWS FETCH FIRST {} ROWS ONLY", limit + 1));
    } else {
        sql.push_str(&format!(" LIMIT {} OFFSET {offset}", limit + 1));
    }
    sql
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(rename_all = "camelCase")]
#[serde(rename = "DbCellValue")]
pub struct CellValue {
    pub column: String,
    /// `None` is SQL NULL.
    pub value: Option<String>,
}

/// A pending change of the table editor. `key` identifies the row: its primary
/// key columns with their original values.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Type)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum DbRowEdit {
    Update { key: Vec<CellValue>, values: Vec<CellValue> },
    Insert { values: Vec<CellValue> },
    Delete { key: Vec<CellValue> },
}

/// Whether a column of type `data_type` (as [`columns`] lists it) holds bytes that the grid
/// shows as `0x…` hex. PostgreSQL shows `bytea` as its own `\x…` input text.
pub fn binary_column(driver: DbDriver, data_type: &str) -> bool {
    let t = data_type.to_ascii_lowercase();
    match driver {
        DbDriver::Sqlite => t.contains("blob"),
        DbDriver::Mysql => t.contains("blob") || t.contains("binary"),
        DbDriver::SqlServer => {
            matches!(t.split('(').next(), Some("binary" | "varbinary" | "image" | "timestamp" | "rowversion"))
        }
        _ => false,
    }
}

/// The literal of `value` for a column: the bytes of a `0x…` hex value in a binary column, else text.
fn column_literal(driver: DbDriver, column: &str, value: &str, binary: &[String]) -> String {
    let hex = value.strip_prefix("0x").or_else(|| value.strip_prefix("0X"));
    match hex {
        Some(hex)
            if hex.len() % 2 == 0
                && hex.bytes().all(|b| b.is_ascii_hexdigit())
                && binary.iter().any(|b| b.eq_ignore_ascii_case(column)) =>
        {
            if driver == DbDriver::SqlServer {
                format!("0x{hex}")
            } else {
                format!("X'{hex}'")
            }
        }
        _ if driver == DbDriver::SqlServer && !value.is_ascii() => format!("N{}", quote_literal(driver, value)),
        _ => quote_literal(driver, value),
    }
}

fn where_key(driver: DbDriver, key: &[CellValue], binary: &[String]) -> String {
    key.iter()
        .map(|c| match &c.value {
            Some(v) => format!("{} = {}", quote_ident(driver, &c.column), column_literal(driver, &c.column, v, binary)),
            None => format!("{} IS NULL", quote_ident(driver, &c.column)),
        })
        .collect::<Vec<_>>()
        .join(" AND ")
}

/// The DML statement for `edit`. Values are written as quoted literals, which every supported
/// database coerces to the column type, except the `0x…` hex of the `binary` columns: their bytes.
pub fn edit_statement(
    driver: DbDriver,
    schema: &str,
    table: &str,
    edit: &DbRowEdit,
    binary: &[String],
) -> Result<String, String> {
    if driver == DbDriver::Jdbc {
        return Err("Custom JDBC table editing is unsupported".into());
    }
    if driver == DbDriver::Clickhouse {
        return Err("ClickHouse table editing is unsupported: primary keys do not uniquely identify rows and edits require transactions".into());
    }
    let target = qualified(driver, schema, table);
    let literal = |c: &CellValue| {
        c.value.as_deref().map_or_else(|| "NULL".to_owned(), |v| column_literal(driver, &c.column, v, binary))
    };
    match edit {
        DbRowEdit::Update { key, values } => {
            if key.is_empty() {
                return Err("rows can only be updated in tables with a primary key".into());
            }
            if values.is_empty() {
                return Err("nothing to update".into());
            }
            let set: Vec<String> =
                values.iter().map(|c| format!("{} = {}", quote_ident(driver, &c.column), literal(c))).collect();
            Ok(format!("UPDATE {target} SET {} WHERE {}", set.join(", "), where_key(driver, key, binary)))
        }
        DbRowEdit::Insert { values } => {
            if values.is_empty() {
                return Ok(match driver {
                    DbDriver::Mysql => format!("INSERT INTO {target} () VALUES ()"),
                    // Oracle has no DEFAULT VALUES; without columns there is nothing to insert.
                    DbDriver::Oracle => return Err("Oracle needs at least one column value to insert".into()),
                    DbDriver::Snowflake => {
                        return Err("Snowflake needs at least one column value to insert".into());
                    }
                    _ => format!("INSERT INTO {target} DEFAULT VALUES"),
                });
            }
            let cols: Vec<String> = values.iter().map(|c| quote_ident(driver, &c.column)).collect();
            let vals: Vec<String> = values.iter().map(literal).collect();
            Ok(format!("INSERT INTO {target} ({}) VALUES ({})", cols.join(", "), vals.join(", ")))
        }
        DbRowEdit::Delete { key } => {
            if key.is_empty() {
                return Err("rows can only be deleted in tables with a primary key".into());
            }
            Ok(format!("DELETE FROM {target} WHERE {}", where_key(driver, key, binary)))
        }
    }
}

/// Rows: `sql` — the statements that created a SQLite table or view, then its indexes and triggers.
pub fn sqlite_ddl(schema: &str, name: &str) -> String {
    format!(
        "SELECT sql FROM {}.sqlite_master WHERE tbl_name = {} AND sql IS NOT NULL \
         ORDER BY CASE type WHEN 'index' THEN 1 WHEN 'trigger' THEN 2 ELSE 0 END, name",
        quote_ident(DbDriver::Sqlite, schema),
        quote_literal(DbDriver::Sqlite, name)
    )
}

/// Rows: `oid, relkind, owner, comment, persistence, partition key, parent schema, parent name, bound`.
pub fn postgres_relation(schema: &str, name: &str) -> String {
    format!(
        "SELECT c.oid::text, c.relkind::text, pg_get_userbyid(c.relowner), obj_description(c.oid, 'pg_class'), \
         c.relpersistence::text, pg_get_partkeydef(c.oid), pn.nspname, p.relname, pg_get_expr(c.relpartbound, c.oid) \
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace \
         LEFT JOIN pg_inherits i ON i.inhrelid = c.oid AND c.relispartition \
         LEFT JOIN pg_class p ON p.oid = i.inhparent LEFT JOIN pg_namespace pn ON pn.oid = p.relnamespace \
         WHERE n.nspname = {} AND c.relname = {}",
        quote_literal(DbDriver::Postgres, schema),
        quote_literal(DbDriver::Postgres, name)
    )
}

/// Rows: `name, type, not null (0/1), expression, comment, identity, generated, collation` of
/// relation `oid`. On a partition, the not-null flag and expression describe overrides of the
/// parent column.
///
/// Read from `pg_attribute` with `format_type` rather than from `information_schema.columns`:
/// that view reports `character varying` without the length, `numeric` without the precision,
/// `ARRAY` for every array and `USER-DEFINED` for an enum, so a script built from it would not
/// recreate the table. It also lists only the columns the current role holds privileges on.
///
/// Columns inherited from a parent table are left out: `INHERITS` brings them back.
pub fn postgres_ddl_columns(oid: u32, partition: bool) -> String {
    // Generated clauses add their own parentheses. Keep the original deparser style for defaults.
    let pretty = "(a.attgenerated::text IN ('s', 'v')) IS TRUE";
    let expression = format!("pg_get_expr(d.adbin, d.adrelid, {pretty})");
    let (not_null, expression, identity, parent_join) = if partition {
        let parent_expression = format!("pg_get_expr(pd.adbin, pd.adrelid, {pretty})");
        (
            "a.attnotnull AND NOT pa.attnotnull",
            format!(
                "CASE WHEN {expression} IS DISTINCT FROM {parent_expression} THEN COALESCE({expression}, 'NULL') END"
            ),
            "NULL",
            "JOIN pg_inherits i ON i.inhrelid = a.attrelid \
             JOIN pg_attribute pa ON pa.attrelid = i.inhparent AND pa.attname = a.attname AND NOT pa.attisdropped \
             LEFT JOIN pg_attrdef pd ON pd.adrelid = pa.attrelid AND pd.adnum = pa.attnum",
        )
    } else {
        ("a.attnotnull", expression, "a.attidentity::text", "")
    };
    let local = if partition { "" } else { " AND a.attislocal" };
    format!(
        "SELECT a.attname, format_type(a.atttypid, a.atttypmod), CASE WHEN {not_null} THEN 1 ELSE 0 END, \
         {expression}, col_description(a.attrelid, a.attnum), {identity}, a.attgenerated::text, \
         CASE WHEN a.attcollation <> t.typcollation THEN \
         CASE WHEN con.nspname = 'pg_catalog' THEN quote_ident(co.collname) \
         ELSE quote_ident(con.nspname) || '.' || quote_ident(co.collname) END END \
         FROM pg_attribute a JOIN pg_type t ON t.oid = a.atttypid \
         LEFT JOIN pg_collation co ON co.oid = a.attcollation \
         LEFT JOIN pg_namespace con ON con.oid = co.collnamespace \
         LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum {parent_join} \
         WHERE a.attrelid = {oid} AND a.attnum > 0 AND NOT a.attisdropped{local} ORDER BY a.attnum"
    )
}

/// Rows: `name, definition` of the constraints of relation `oid` (primary key first).
pub fn postgres_ddl_constraints(oid: u32, partition: bool) -> String {
    let local = if partition { " AND conislocal AND coninhcount = 0" } else { "" };
    format!(
        "SELECT conname, pg_get_constraintdef(oid, true) FROM pg_constraint WHERE conrelid = {oid}{local} \
         ORDER BY CASE contype WHEN 'p' THEN 0 WHEN 'u' THEN 1 WHEN 'c' THEN 2 WHEN 'f' THEN 3 ELSE 4 END, conname"
    )
}

/// Rows: `CREATE INDEX …` of relation `oid`, except the indexes behind constraints.
pub fn postgres_ddl_indexes(oid: u32, partition: bool) -> String {
    let local =
        if partition { " AND NOT EXISTS (SELECT 1 FROM pg_inherits WHERE inhrelid = i.indexrelid)" } else { "" };
    format!(
        "SELECT pg_get_indexdef(i.indexrelid) FROM pg_index i WHERE i.indrelid = {oid} \
         AND NOT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conindid = i.indexrelid AND c.conrelid = i.indrelid){local} \
         ORDER BY 1"
    )
}

/// Rows: `grantee` (`PUBLIC` for everyone), privileges (`insert, select`), grantable (0/1),
/// column (empty for a table privilege) of the privileges relation `oid` grants beyond its
/// owner's, on the table and on its columns. A relation whose ACL was never changed (`relacl`
/// null) grants none.
pub fn postgres_ddl_grants(oid: u32) -> String {
    format!(
        "SELECT g.grantee, g.privileges, g.grantable, g.col \
         FROM (SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END AS grantee, \
         string_agg(lower(a.privilege_type), ', ' ORDER BY a.privilege_type) AS privileges, \
         CASE WHEN a.is_grantable THEN 1 ELSE 0 END AS grantable, NULL::text AS col, 0 AS part \
         FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a \
         WHERE c.oid = {oid} AND a.grantee <> c.relowner GROUP BY 1, 3 \
         UNION ALL \
         SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END, \
         string_agg(lower(a.privilege_type), ', ' ORDER BY a.privilege_type), \
         CASE WHEN a.is_grantable THEN 1 ELSE 0 END, col.attname, 1 \
         FROM pg_class c JOIN pg_attribute col ON col.attrelid = c.oid AND col.attacl IS NOT NULL \
         AND NOT col.attisdropped CROSS JOIN LATERAL aclexplode(col.attacl) a \
         WHERE c.oid = {oid} AND a.grantee <> c.relowner GROUP BY col.attname, 1, 3) g \
         ORDER BY g.part, g.grantee, g.grantable, g.col"
    )
}

/// Rows: `schema, table` of the parents of `oid` in `INHERITS` order. A declarative partition's
/// parent is reported by [`postgres_relation`] instead (`partition of`).
pub fn postgres_ddl_inherits(oid: u32) -> String {
    format!(
        "SELECT pn.nspname, p.relname FROM pg_inherits i \
         JOIN pg_class c ON c.oid = i.inhrelid AND NOT c.relispartition \
         JOIN pg_class p ON p.oid = i.inhparent JOIN pg_namespace pn ON pn.oid = p.relnamespace \
         WHERE i.inhrelid = {oid} ORDER BY i.inhseqno"
    )
}

/// Rows of foreign table `oid`: `NULL, server, options` of the table, then `name, NULL, options` of each
/// column that has any. Options are SQL already: `name 'value', …`.
pub fn postgres_foreign_options(oid: u32) -> String {
    let options = |array: &str| {
        format!(
            "(SELECT string_agg(quote_ident(option_name) || ' ' || quote_literal(option_value), ', ' \
             ORDER BY option_name) FROM pg_options_to_table({array}))"
        )
    };
    format!(
        "SELECT NULL::text, s.srvname::text, {} FROM pg_foreign_table t \
         JOIN pg_foreign_server s ON s.oid = t.ftserver WHERE t.ftrelid = {oid} \
         UNION ALL SELECT a.attname::text, NULL, {} FROM pg_attribute a \
         WHERE a.attrelid = {oid} AND a.attfdwoptions IS NOT NULL AND NOT a.attisdropped",
        options("t.ftoptions"),
        options("a.attfdwoptions")
    )
}

/// Rows: `CREATE TRIGGER …` of the user triggers of relation `oid`.
pub fn postgres_ddl_triggers(oid: u32, partition: bool) -> String {
    let local = if partition { " AND tgparentid = 0" } else { "" };
    format!(
        "SELECT pg_get_triggerdef(oid, true) FROM pg_trigger t WHERE tgrelid = {oid} AND NOT tgisinternal{local} \
         ORDER BY tgname"
    )
}

/// Rows: `name, timing, events, table` (SQLite: `name, sql, table`) of the triggers of one table, or of
/// every table of `schema`.
pub fn triggers(driver: DbDriver, schema: &str, table: Option<&str>) -> String {
    let s = quote_literal(driver, schema);
    let only = |column: &str| only_table(driver, column, table);
    match driver {
        DbDriver::Jdbc => unreachable!("JDBC introspection uses DatabaseMetaData"),
        DbDriver::Mongodb => unreachable!("MongoDB introspection uses commands"),
        DbDriver::Clickhouse => "SELECT '', '', '' WHERE 0".to_owned(),
        DbDriver::Snowflake => "SELECT '', '', '' WHERE 1 = 0".to_owned(),
        DbDriver::Sqlite => format!(
            "SELECT name, sql, tbl_name FROM {}.sqlite_master WHERE type = 'trigger'{} ORDER BY tbl_name, name",
            quote_ident(driver, schema),
            only("tbl_name")
        ),
        DbDriver::Postgres => format!(
            "SELECT t.tgname, CASE WHEN t.tgtype & 2 <> 0 THEN 'before' WHEN t.tgtype & 64 <> 0 THEN 'instead of' \
             ELSE 'after' END, concat_ws(' or ', CASE WHEN t.tgtype & 4 <> 0 THEN 'insert' END, \
             CASE WHEN t.tgtype & 16 <> 0 THEN 'update' END, CASE WHEN t.tgtype & 8 <> 0 THEN 'delete' END, \
             CASE WHEN t.tgtype & 32 <> 0 THEN 'truncate' END), c.relname \
             FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace \
             WHERE NOT t.tgisinternal AND n.nspname = {s}{} ORDER BY 4, 1",
            only("c.relname")
        ),
        DbDriver::Mysql => format!(
            "SELECT trigger_name, lower(action_timing), lower(event_manipulation), event_object_table \
             FROM information_schema.triggers WHERE event_object_schema = {s}{} ORDER BY 4, 1",
            only("event_object_table")
        ),
        DbDriver::SqlServer => format!(
            "SELECT t.name, CASE t.is_instead_of_trigger WHEN 1 THEN 'instead of' ELSE 'after' END, \
             STUFF((SELECT ' or ' + lower(te.type_desc) FROM sys.trigger_events te \
             WHERE te.object_id = t.object_id ORDER BY te.type FOR XML PATH('')), 1, 4, ''), \
             OBJECT_NAME(t.parent_id) FROM sys.triggers t WHERE {} ORDER BY 4, 1",
            sqlserver_parent("t.parent_id", schema, table)
        ),
        DbDriver::Oracle => format!(
            "SELECT trigger_name, CASE WHEN trigger_type LIKE 'BEFORE%' THEN 'before' \
             WHEN trigger_type LIKE 'INSTEAD%' THEN 'instead of' ELSE 'after' END, \
             lower(replace(triggering_event, ' OR ', ',')), table_name \
             FROM all_triggers WHERE owner = {s} AND table_owner = {s}{} ORDER BY 4, 1",
            only("table_name")
        ),
    }
}

/// `name, expression, table` rows of the check constraints of one table, or of every table of `schema`.
/// `None` for the engines whose catalog lists none (SQLite keeps them in the table's SQL only).
pub fn checks(driver: DbDriver, schema: &str, table: Option<&str>) -> Option<String> {
    let s = quote_literal(driver, schema);
    let only = |column: &str| only_table(driver, column, table);
    match driver {
        DbDriver::Postgres => Some(format!(
            "SELECT con.conname, pg_get_expr(con.conbin, con.conrelid), c.relname FROM pg_constraint con \
             JOIN pg_class c ON c.oid = con.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace \
             WHERE con.contype = 'c' AND n.nspname = {s}{} ORDER BY 3, 1",
            only("c.relname")
        )),
        // Only MariaDB runs the `/*M! */` part: its check names are unique per table, not per schema,
        // and MySQL's `check_constraints` has no `table_name`.
        DbDriver::Mysql => Some(format!(
            "SELECT c.constraint_name, c.check_clause, tc.table_name FROM information_schema.table_constraints tc \
             JOIN information_schema.check_constraints c ON c.constraint_name = tc.constraint_name \
             WHERE tc.constraint_type = 'CHECK' AND tc.table_schema = {s}{} \
             AND c.constraint_schema = {s} /*M!{} */ ORDER BY 3, 1",
            only("tc.table_name"),
            table.map_or_else(|| " AND c.table_name = tc.table_name".to_owned(), |_| only("c.table_name"))
        )),
        DbDriver::SqlServer => Some(format!(
            "SELECT name, definition, OBJECT_NAME(parent_object_id) FROM sys.check_constraints WHERE {} ORDER BY 3, 1",
            sqlserver_parent("parent_object_id", schema, table)
        )),
        // `search_condition` is a LONG, which a WHERE clause cannot read: see `check_expression`. A whole
        // schema's `NOT NULL` columns could fill the row limit, so there its start leaves them out.
        DbDriver::Oracle => {
            let written = match table {
                Some(_) => "",
                None => r#" AND NOT REGEXP_LIKE(NVL(search_condition_vc, ' '), '^"[^"]+" IS NOT NULL$')"#,
            };
            Some(format!(
                "SELECT constraint_name, search_condition, table_name FROM all_constraints \
                 WHERE constraint_type = 'C' AND owner = {s}{}{written} ORDER BY 3, 1",
                only("table_name")
            ))
        }
        DbDriver::Sqlite | DbDriver::Clickhouse | DbDriver::Snowflake | DbDriver::Mongodb | DbDriver::Jdbc => None,
    }
}

/// The expression of a [`checks`] row as SQL. `None` for the check Oracle keeps for a `NOT NULL` column.
pub fn check_expression(driver: DbDriver, raw: &str) -> Option<String> {
    match driver {
        DbDriver::Oracle => {
            let column = raw.trim().strip_prefix('"').and_then(|r| r.strip_suffix("\" IS NOT NULL"));
            (!column.is_some_and(|c| !c.contains('"'))).then(|| raw.to_owned())
        }
        DbDriver::Mysql => Some(unescape_check_clause(raw).unwrap_or_else(|| raw.to_owned())),
        _ => Some(raw.to_owned()),
    }
}

/// MySQL reports a check clause escaped as a string literal's contents (`_utf8mb4\'new\'`).
/// `None` when it isn't: MariaDB leaves the quotes bare.
fn unescape_check_clause(raw: &str) -> Option<String> {
    let mut out = String::with_capacity(raw.len());
    let mut chars = raw.chars();
    while let Some(c) = chars.next() {
        match c {
            '\'' => return None,
            '\\' => match chars.next()? {
                'n' => out.push('\n'),
                'r' => out.push('\r'),
                '0' => out.push('\0'),
                'Z' => out.push('\u{1a}'),
                other => out.push(other),
            },
            c => out.push(c),
        }
    }
    Some(out)
}

/// `grantee, grantor, privilege, grantable` rows of `table`'s object privileges, for the
/// engines whose catalog keeps them per table: PostgreSQL's ACL (its implicit owner
/// privileges when `relacl` is null) and MySQL's `TABLE_PRIVILEGES` (no grantor). `None`
/// for the other engines, which then run no query.
pub fn table_grants(driver: DbDriver, schema: &str, table: &str) -> Option<String> {
    let (s, t) = (quote_literal(driver, schema), quote_literal(driver, table));
    match driver {
        DbDriver::Postgres => Some(format!(
            "SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END, \
             pg_get_userbyid(a.grantor), a.privilege_type, CASE WHEN a.is_grantable THEN 'YES' ELSE 'NO' END \
             FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace \
             CROSS JOIN LATERAL aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a \
             WHERE n.nspname = {s} AND c.relname = {t} ORDER BY 1, 2"
        )),
        DbDriver::Mysql => Some(format!(
            "SELECT grantee, NULL, privilege_type, is_grantable FROM information_schema.table_privileges \
             WHERE table_schema = {s} AND table_name = {t} ORDER BY 1"
        )),
        _ => None,
    }
}

/// `before`, `insert` of SQLite's `CREATE TRIGGER name BEFORE INSERT ON …` (its catalog keeps only the text).
pub fn sqlite_trigger_event(sql: &str) -> (String, String) {
    let upper = sql.to_ascii_uppercase();
    let words: Vec<&str> = upper.split_whitespace().collect();
    let timing = if words.contains(&"BEFORE") {
        "before"
    } else if words.windows(2).any(|w| w == ["INSTEAD", "OF"]) {
        "instead of"
    } else {
        "after"
    };
    let event = ["INSERT", "UPDATE", "DELETE"].into_iter().find(|e| words.contains(e)).unwrap_or_default();
    (timing.to_owned(), event.to_ascii_lowercase())
}

/// PostgreSQL catalog query `sql` of this module for servers whose catalog predates a column
/// it reads: PostgreSQL before 11 (`prokind`), and the servers built on an older PostgreSQL
/// (openGauss, GaussDB). `None` when it reads none.
pub fn postgres_legacy(sql: &str) -> Option<String> {
    let legacy = sql
        .replace("CASE WHEN p.prokind = 'p' THEN 'procedure' ELSE 'function' END", "'function'")
        .replace("p.prokind IN ('f', 'p')", "NOT p.proisagg AND NOT p.proiswindow")
        // Table access methods (PostgreSQL 12) and partitioned tables (10).
        .replace(" LEFT JOIN pg_am am ON am.oid = c.relam", "")
        .replace("am.amname", "NULL")
        .replace("pg_get_partkeydef(c.oid)", "NULL")
        .replace("c.relispartition", "false")
        .replace("pg_get_expr(c.relpartbound, c.oid)", "NULL")
        // These flags entered the catalog in different releases. Keep whichever ones exist.
        .replace("a.attidentity::text", "to_jsonb(a)->>'attidentity'")
        .replace("a.attgenerated::text", "to_jsonb(a)->>'attgenerated'")
        .replace("tgparentid = 0", "COALESCE(to_jsonb(t)->>'tgparentid', '0') = '0'")
        .replace("c.relkind IN ('r', 'p', 'f')", "c.relkind IN ('r', 'f')");
    (legacy != sql).then_some(legacy)
}

/// Rows: `name, kind (function/procedure), arguments, result` of a schema's routines (none in SQLite).
pub fn routines(driver: DbDriver, schema: &str) -> Option<String> {
    let s = quote_literal(driver, schema);
    match driver {
        DbDriver::Sqlite | DbDriver::Clickhouse | DbDriver::Mongodb | DbDriver::Jdbc => None,
        // Functions of extensions are left out, as in IDEA.
        DbDriver::Postgres => Some(format!(
            "SELECT p.proname, CASE WHEN p.prokind = 'p' THEN 'procedure' ELSE 'function' END, \
             pg_get_function_identity_arguments(p.oid), pg_get_function_result(p.oid) \
             FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace \
             WHERE n.nspname = {s} AND p.prokind IN ('f', 'p') \
             AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e') ORDER BY 1, 3"
        )),
        DbDriver::Mysql => Some(format!(
            "SELECT r.routine_name, lower(r.routine_type), \
             (SELECT GROUP_CONCAT(CONCAT(p.parameter_name, ' ', p.dtd_identifier) ORDER BY p.ordinal_position \
              SEPARATOR ', ') FROM information_schema.parameters p WHERE p.specific_schema = r.routine_schema \
              AND p.specific_name = r.specific_name AND p.ordinal_position > 0), r.dtd_identifier \
             FROM information_schema.routines r WHERE r.routine_schema = {s} ORDER BY 1"
        )),
        DbDriver::SqlServer => Some(format!(
            "SELECT r.ROUTINE_NAME, lower(r.ROUTINE_TYPE), '', r.DATA_TYPE \
             FROM INFORMATION_SCHEMA.ROUTINES r WHERE r.ROUTINE_SCHEMA = {s} ORDER BY 1"
        )),
        DbDriver::Snowflake => Some(format!(
            "SELECT function_name, 'function', argument_signature, data_type FROM information_schema.functions \
             WHERE function_schema = {s} UNION ALL \
             SELECT procedure_name, 'procedure', argument_signature, data_type FROM information_schema.procedures \
             WHERE procedure_schema = {s} ORDER BY 1, 3"
        )),
        DbDriver::Oracle => Some(format!(
            "SELECT object_name, CASE object_type WHEN 'PROCEDURE' THEN 'procedure' ELSE 'function' END, '', NULL \
             FROM all_objects WHERE owner = {s} AND object_type IN ('PROCEDURE', 'FUNCTION') \
             AND object_name NOT LIKE 'BIN$%' ORDER BY 1"
        )),
    }
}

/// The queries of the objects that belong to no schema: the server's, then the current database's.
/// Rows: `name, detail` (absent for none). Each kind has a query of its own, because a login may read
/// some of these catalogs and not others.
pub fn server_objects(driver: DbDriver) -> [&'static [(crate::DbServerObjectKind, &'static str)]; 2] {
    use crate::DbServerObjectKind as K;
    match driver {
        // Never the options of the foreign servers and wrappers: they may hold passwords.
        DbDriver::Postgres => [
            &[
                (K::Role, "SELECT rolname FROM pg_roles ORDER BY 1"),
                (K::Tablespace, "SELECT spcname FROM pg_tablespace ORDER BY 1"),
            ],
            &[
                (K::AccessMethod, "SELECT amname FROM pg_am ORDER BY 1"),
                (
                    K::Cast,
                    "SELECT format_type(castsource, NULL) || ' as ' || format_type(casttarget, NULL) FROM pg_cast ORDER BY 1",
                ),
                (K::Extension, "SELECT extname, extversion FROM pg_extension ORDER BY 1"),
                (K::ForeignDataWrapper, "SELECT fdwname FROM pg_foreign_data_wrapper ORDER BY 1"),
                (
                    K::ForeignServer,
                    "SELECT s.srvname, w.fdwname FROM pg_foreign_server s \
                     JOIN pg_foreign_data_wrapper w ON w.oid = s.srvfdw ORDER BY 1",
                ),
                (K::Language, "SELECT lanname FROM pg_language ORDER BY 1"),
                (K::EventTrigger, "SELECT evtname, evtevent FROM pg_event_trigger ORDER BY 1"),
                (K::Publication, "SELECT pubname FROM pg_publication ORDER BY 1"),
            ],
        ],
        DbDriver::Mysql => [
            &[
                // `'root'@'%'` as `root@%`. `mysql.user` is for administrators only; here every login
                // sees at least itself.
                (
                    K::User,
                    "SELECT DISTINCT TRIM(BOTH '''' FROM REPLACE(grantee, '''@''', '@')) \
                     FROM information_schema.user_privileges ORDER BY 1",
                ),
                (K::Collation, "SELECT collation_name FROM information_schema.collations ORDER BY 1"),
            ],
            &[],
        ],
        DbDriver::SqlServer => [
            &[
                (
                    K::Login,
                    "SELECT name FROM sys.server_principals WHERE type IN ('S', 'U', 'G', 'E', 'X', 'C', 'K') ORDER BY 1",
                ),
                (K::ServerRole, "SELECT name FROM sys.server_principals WHERE type = 'R' ORDER BY 1"),
                (K::LinkedServer, "SELECT name FROM sys.servers WHERE is_linked = 1 ORDER BY 1"),
            ],
            &[
                (
                    K::User,
                    "SELECT name FROM sys.database_principals WHERE type IN ('S', 'U', 'G', 'E', 'X', 'C', 'K') ORDER BY 1",
                ),
                (K::Role, "SELECT name FROM sys.database_principals WHERE type IN ('R', 'A') ORDER BY 1"),
            ],
        ],
        DbDriver::Oracle => [
            &[
                (K::User, "SELECT username FROM all_users ORDER BY 1"),
                (K::Role, "SELECT role FROM dba_roles ORDER BY 1"),
                (K::Tablespace, "SELECT tablespace_name FROM user_tablespaces ORDER BY 1"),
            ],
            &[],
        ],
        _ => [&[], &[]],
    }
}

/// Rows: `name` of a schema's packages (Oracle only; their procedures and functions are not
/// listed separately, as in IDEA).
pub fn packages(driver: DbDriver, schema: &str) -> Option<String> {
    match driver {
        DbDriver::Oracle => Some(format!(
            "SELECT object_name FROM all_objects WHERE owner = {} AND object_type = 'PACKAGE' \
             AND object_name NOT LIKE 'BIN$%' ORDER BY 1",
            quote_literal(driver, schema)
        )),
        _ => None,
    }
}

/// The statement reading a package's specification (`body` false) or body as DDL.
pub fn package_ddl(driver: DbDriver, schema: &str, name: &str, body: bool) -> Option<String> {
    match driver {
        DbDriver::Oracle => Some(format!(
            "SELECT DBMS_METADATA.GET_DDL('{}', {}, {}) FROM DUAL",
            if body { "PACKAGE_BODY" } else { "PACKAGE_SPEC" },
            quote_literal(driver, name),
            quote_literal(driver, schema)
        )),
        _ => None,
    }
}

/// Rows: `name, data type` of a schema's sequences (PostgreSQL, Oracle).
pub fn sequences(driver: DbDriver, schema: &str) -> Option<String> {
    match driver {
        DbDriver::Postgres => Some(format!(
            "SELECT sequence_name, data_type FROM information_schema.sequences WHERE sequence_schema = {} ORDER BY 1",
            quote_literal(driver, schema)
        )),
        DbDriver::Snowflake => Some(format!(
            "SELECT sequence_name, data_type FROM information_schema.sequences WHERE sequence_schema = {} ORDER BY 1",
            quote_literal(driver, schema)
        )),
        // Every sequence is numeric; ALL_SEQUENCES has no data_type column before 18c.
        DbDriver::Oracle => Some(format!(
            "SELECT sequence_name, 'NUMBER' FROM all_sequences WHERE sequence_owner = {} ORDER BY 1",
            quote_literal(driver, schema)
        )),
        _ => None,
    }
}

/// The statement reading the definition of a routine (a row per overload), trigger
/// or sequence, and the column that holds it.
pub fn object_ddl(driver: DbDriver, schema: &str, kind: crate::DbObjectKind, name: &str) -> Option<(String, usize)> {
    use crate::DbObjectKind as K;
    let (s, n) = (quote_literal(driver, schema), quote_literal(driver, name));
    let target = qualified(driver, schema, name);
    Some(match (driver, kind) {
        (DbDriver::Sqlite, K::Trigger) => (
            format!(
                "SELECT sql FROM {}.sqlite_master WHERE type = 'trigger' AND name = {n}",
                quote_ident(driver, schema)
            ),
            0,
        ),
        (DbDriver::SqlServer, K::Function | K::Procedure | K::Trigger) => {
            (format!("SELECT OBJECT_DEFINITION(OBJECT_ID(N{}))", quote_literal(driver, &target)), 0)
        }
        (DbDriver::Postgres, K::Function | K::Procedure) => (
            format!(
                "SELECT pg_get_functiondef(p.oid) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace \
    \
             WHERE n.nspname = {s} AND p.proname = {n} ORDER BY pg_get_function_identity_arguments(p.oid)"
            ),
            0,
        ),
        (DbDriver::Postgres, K::Trigger) => (
            format!(
                "SELECT pg_get_triggerdef(t.oid, true) FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid \
                 JOIN pg_namespace n ON n.oid = c.relnamespace \
                 WHERE NOT t.tgisinternal AND n.nspname = {s} AND t.tgname = {n}"
            ),
            0,
        ),
        (DbDriver::Postgres, K::Sequence) => (
            format!(
                "SELECT format(E'create sequence %s\\n    as %s\\n    increment by %s\\n    minvalue %s\\n    \
                 maxvalue %s\\n    start with %s%s', {}, data_type, increment_by, min_value, max_value, start_value, \
                 CASE WHEN cycle THEN E'\\n    cycle' ELSE '' END) \
                 FROM pg_sequences WHERE schemaname = {s} AND sequencename = {n}",
                quote_literal(driver, &target)
            ),
            0,
        ),
        (DbDriver::Mysql, K::Function) => (format!("SHOW CREATE FUNCTION {target}"), 2),
        (DbDriver::Mysql, K::Procedure) => (format!("SHOW CREATE PROCEDURE {target}"), 2),
        (DbDriver::Mysql, K::Trigger) => (format!("SHOW CREATE TRIGGER {target}"), 2),
        (DbDriver::Oracle, K::Function | K::Procedure | K::Trigger) => (
            format!(
                "SELECT DBMS_METADATA.GET_DDL('{}', {n}, {s}) FROM DUAL",
                match kind {
                    K::Function => "FUNCTION",
                    K::Procedure => "PROCEDURE",
                    _ => "TRIGGER",
                }
            ),
            0,
        ),
        (DbDriver::Oracle, K::Sequence) => (
            format!(
                "SELECT 'create sequence ' || {n} || E'\\n    increment by ' || increment_by || \
                 E'\\n    minvalue ' || min_value || E'\\n    maxvalue ' || max_value || \
                 E'\\n    start with ' || last_number || CASE WHEN cycle_flag = 'Y' THEN E'\\n    cycle' ELSE '' END \
                 FROM all_sequences WHERE sequence_owner = {s} AND sequence_name = {n}"
            ),
            0,
        ),
        _ => return None,
    })
}

/// A column of [`postgres_table_ddl`].
pub struct DdlColumn {
    pub name: String,
    pub data_type: String,
    /// `COLLATE …` identifier when it differs from the type's default collation.
    pub collation: Option<String>,
    pub not_null: bool,
    pub value: Option<DdlColumnValue>,
    pub comment: Option<String>,
}

pub enum DdlColumnValue {
    Default(String),
    IdentityByDefault,
    IdentityAlways,
    GeneratedStored(String),
    GeneratedVirtual(String),
}

impl DdlColumnValue {
    pub fn from_catalog(identity: Option<&str>, generated: Option<&str>, expression: Option<String>) -> Option<Self> {
        match (identity, generated) {
            (Some("d"), _) => Some(Self::IdentityByDefault),
            (Some("a"), _) => Some(Self::IdentityAlways),
            (_, Some("s")) => expression.map(Self::GeneratedStored),
            (_, Some("v")) => expression.map(Self::GeneratedVirtual),
            (_, None | Some("")) => expression.map(Self::Default),
            _ => None,
        }
    }
}

#[derive(Default)]
pub struct DdlTableOptions {
    pub unlogged: bool,
    /// `INHERITS` parents as `(schema, table)`.
    pub inherits: Vec<(String, String)>,
    pub partition_key: Option<String>,
    pub partition: Option<DdlPartition>,
    pub foreign: Option<DdlForeign>,
}

/// What makes a table a foreign one. Options as [`postgres_foreign_options`] writes them.
#[derive(Default)]
pub struct DdlForeign {
    pub server: String,
    pub options: Option<String>,
    /// `(column, options)`.
    pub columns: Vec<(String, String)>,
}

pub struct DdlPartition {
    pub parent_schema: String,
    pub parent_table: String,
    pub bound: String,
}

/// A privilege grant on a relation or on one of its columns.
pub struct DdlGrant {
    pub grantee: String,
    pub privileges: String,
    pub grantable: bool,
    /// The column for a column privilege (`grant select (col) …`), `None` for the relation.
    pub column: Option<String>,
}

/// What [`postgres_table_ddl`] adds after `create table` so the script rebuilds the table.
#[derive(Default)]
pub struct DdlExtras {
    pub comment: Option<String>,
    pub owner: Option<String>,
    pub grants: Vec<DdlGrant>,
    /// `CREATE TRIGGER …` statements.
    pub triggers: Vec<String>,
}

/// `create table` or `create foreign table` of a PostgreSQL table from its catalog (the server has
/// no `SHOW CREATE`).
pub fn postgres_table_ddl(
    schema: &str,
    table: &str,
    columns: &[DdlColumn],
    constraints: &[(String, String)],
    indexes: &[String],
    options: &DdlTableOptions,
    extras: &DdlExtras,
) -> String {
    let d = DbDriver::Postgres;
    let partition = options.partition.as_ref();
    let foreign = options.foreign.as_ref();
    let what = if foreign.is_some() { "foreign table" } else { "table" };
    let mut items: Vec<String> = columns
        .iter()
        .filter(|c| partition.is_none() || c.not_null || c.value.is_some())
        .map(|c| {
            let mut s = format!("    {}", quote_ident(d, &c.name));
            if partition.is_none() {
                s.push(' ');
                s.push_str(&c.data_type);
                if let Some(collation) = &c.collation {
                    s.push_str(&format!(" collate {collation}"));
                }
                if let Some((_, o)) = foreign.and_then(|f| f.columns.iter().find(|(name, _)| *name == c.name)) {
                    s.push_str(&format!(" options ({o})"));
                }
            }
            match &c.value {
                Some(DdlColumnValue::Default(v)) => s.push_str(&format!(" default {v}")),
                Some(DdlColumnValue::IdentityByDefault) => s.push_str(" generated by default as identity"),
                Some(DdlColumnValue::IdentityAlways) => s.push_str(" generated always as identity"),
                Some(DdlColumnValue::GeneratedStored(v)) => s.push_str(&format!(" generated always as ({v}) stored")),
                Some(DdlColumnValue::GeneratedVirtual(v)) => s.push_str(&format!(" generated always as ({v}) virtual")),
                None => {}
            }
            if c.not_null
                && !matches!(c.value, Some(DdlColumnValue::IdentityByDefault | DdlColumnValue::IdentityAlways))
            {
                s.push_str(" not null");
            }
            s
        })
        .collect();
    items.extend(constraints.iter().map(|(name, def)| format!("    constraint {} {def}", quote_ident(d, name))));
    let target = qualified(d, schema, table);
    let persistence = if options.unlogged { "unlogged " } else { "" };
    let mut out = format!("create {persistence}{what} {target}");
    if let Some(partition) = partition {
        let parent = qualified(d, &partition.parent_schema, &partition.parent_table);
        out.push_str(&format!(" partition of {parent}"));
    }
    if partition.is_none() || !items.is_empty() {
        out.push_str(&format!("\n(\n{}\n)", items.join(",\n")));
    }
    if !options.inherits.is_empty() {
        let parents: Vec<String> = options.inherits.iter().map(|(schema, table)| qualified(d, schema, table)).collect();
        out.push_str(&format!("\n    inherits ({})", parents.join(", ")));
    }
    if let Some(partition) = partition {
        out.push_str("\n    ");
        // pg_get_expr deparses bounds as keywords and constants. Preserve quoted constants,
        // including doubled quotes, while matching the casing of the generated DDL.
        for (i, part) in partition.bound.split('\'').enumerate() {
            if i != 0 {
                out.push('\'');
            }
            if i % 2 == 0 {
                out.push_str(&part.to_ascii_lowercase());
            } else {
                out.push_str(part);
            }
        }
    }
    if let Some(key) = &options.partition_key {
        let (method, expression) = key.split_at(key.find(' ').unwrap_or(key.len()));
        out.push_str(&format!("\n    partition by {}{expression}", method.to_ascii_lowercase()));
    }
    if let Some(foreign) = foreign {
        out.push_str(&format!("\n    server {}", quote_ident(d, &foreign.server)));
        if let Some(o) = &foreign.options {
            out.push_str(&format!("\n    options ({o})"));
        }
    }
    out.push_str(";\n");
    // `partition of` takes no column options.
    for (column, o) in foreign.filter(|_| partition.is_some()).iter().flat_map(|f| &f.columns) {
        let column = quote_ident(d, column);
        out.push_str(&format!("\nalter foreign table {target}\n    alter column {column} options ({o});\n"));
    }
    // The order a script runs in: comments, owner and privileges, then indexes and triggers.
    if let Some(comment) = &extras.comment {
        out.push_str(&format!("\ncomment on {what} {target} is {};\n", quote_literal(d, comment)));
    }
    for c in columns {
        if let Some(comment) = &c.comment {
            let column = format!("{target}.{}", quote_ident(d, &c.name));
            out.push_str(&format!("\ncomment on column {column} is {};\n", quote_literal(d, comment)));
        }
    }
    if let Some(owner) = &extras.owner {
        out.push_str(&format!("\nalter {what} {target}\n    owner to {};\n", quote_ident(d, owner)));
    }
    if !extras.grants.is_empty() {
        out.push('\n');
    }
    for grant in &extras.grants {
        let to = if grant.grantee == "PUBLIC" { "public".to_owned() } else { quote_ident(d, &grant.grantee) };
        let option = if grant.grantable { " with grant option" } else { "" };
        let privileges = match &grant.column {
            Some(column) => {
                let column = quote_ident(d, column);
                grant
                    .privileges
                    .split(", ")
                    .map(|privilege| format!("{privilege} ({column})"))
                    .collect::<Vec<_>>()
                    .join(", ")
            }
            None => grant.privileges.clone(),
        };
        out.push_str(&format!("grant {privileges} on {target} to {to}{option};\n"));
    }
    for statement in indexes.iter().chain(&extras.triggers) {
        out.push_str(&format!("\n{};\n", statement.trim_end().trim_end_matches(';')));
    }
    out
}

/// A column of [`sqlserver_table_ddl`].
#[derive(Debug, Clone, Default)]
pub struct SqlServerDdlColumn {
    pub name: String,
    pub data_type: String,
    pub not_null: bool,
    /// `(seed, increment)` of an `IDENTITY` column.
    pub identity: Option<(String, String)>,
    /// Computed column expression (`([a] + [b])`).
    pub computed: Option<String>,
    /// Default expression (`((0))`).
    pub default: Option<String>,
}

/// The object id of a SQL Server table, or no row for a view, routine or unknown object.
pub fn sqlserver_table_object(schema: &str, table: &str) -> String {
    format!(
        "SELECT t.object_id FROM sys.tables t JOIN sys.schemas s ON s.schema_id = t.schema_id \
         WHERE s.name = {} AND t.name = {} AND t.is_ms_shipped = 0",
        quote_literal(DbDriver::SqlServer, schema),
        quote_literal(DbDriver::SqlServer, table),
    )
}

/// Rows: `name, type, nullable (0/1), identity (0/1), seed, increment, computed expression,
/// default expression` of a SQL Server table.
pub fn sqlserver_ddl_columns(object_id: i64) -> String {
    format!(
        "SELECT c.name, ty.name + CASE \
         WHEN ty.name IN ('char', 'varchar', 'nchar', 'nvarchar', 'binary', 'varbinary') THEN \
           CASE WHEN c.max_length = -1 THEN '(max)' \
                WHEN ty.name IN ('nchar', 'nvarchar') THEN '(' + CAST(c.max_length / 2 AS varchar(10)) + ')' \
                ELSE '(' + CAST(c.max_length AS varchar(10)) + ')' END \
         WHEN ty.name IN ('decimal', 'numeric') THEN \
           '(' + CAST(c.precision AS varchar(10)) + ',' + CAST(c.scale AS varchar(10)) + ')' \
         WHEN ty.name IN ('time', 'datetime2', 'datetimeoffset') THEN '(' + CAST(c.scale AS varchar(10)) + ')' \
         ELSE '' END, CAST(c.is_nullable AS int), CAST(c.is_identity AS int), \
         CONVERT(nvarchar(50), ic.seed_value), CONVERT(nvarchar(50), ic.increment_value), \
         cc.definition, dc.definition \
         FROM sys.columns c JOIN sys.types ty ON ty.user_type_id = c.user_type_id \
         LEFT JOIN sys.identity_columns ic ON ic.object_id = c.object_id AND ic.column_id = c.column_id \
         LEFT JOIN sys.computed_columns cc ON cc.object_id = c.object_id AND cc.column_id = c.column_id \
         LEFT JOIN sys.default_constraints dc ON dc.parent_object_id = c.object_id \
           AND dc.parent_column_id = c.column_id \
         WHERE c.object_id = {object_id} ORDER BY c.column_id"
    )
}

/// Rows: `constraint name, kind (PRIMARY KEY or UNIQUE), column` of a SQL Server table.
pub fn sqlserver_ddl_keys(object_id: i64) -> String {
    format!(
        "SELECT kc.name, CASE kc.type WHEN 'PK' THEN 'PRIMARY KEY' ELSE 'UNIQUE' END, c.name \
         FROM sys.key_constraints kc \
         JOIN sys.index_columns ic ON ic.object_id = kc.parent_object_id AND ic.index_id = kc.unique_index_id \
         JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id \
         WHERE kc.parent_object_id = {object_id} AND ic.is_included_column = 0 \
         ORDER BY kc.name, ic.key_ordinal"
    )
}

/// Rows: `constraint name, column, referenced schema, referenced table, referenced column,
/// ON DELETE action, ON UPDATE action` of a SQL Server table.
pub fn sqlserver_ddl_foreign_keys(object_id: i64) -> String {
    format!(
        "SELECT fk.name, pc.name, rs.name, rt.name, rc.name, \
         fk.delete_referential_action_desc, fk.update_referential_action_desc \
         FROM sys.foreign_keys fk \
         JOIN sys.foreign_key_columns fkc ON fkc.constraint_object_id = fk.object_id \
         JOIN sys.columns pc ON pc.object_id = fkc.parent_object_id AND pc.column_id = fkc.parent_column_id \
         JOIN sys.tables rt ON rt.object_id = fkc.referenced_object_id \
         JOIN sys.schemas rs ON rs.schema_id = rt.schema_id \
         JOIN sys.columns rc ON rc.object_id = fkc.referenced_object_id AND rc.column_id = fkc.referenced_column_id \
         WHERE fk.parent_object_id = {object_id} \
         ORDER BY fk.name, fkc.constraint_column_id"
    )
}

/// Rows: `name, definition` of the CHECK constraints of a SQL Server table.
pub fn sqlserver_ddl_checks(object_id: i64) -> String {
    format!("SELECT name, definition FROM sys.check_constraints WHERE parent_object_id = {object_id} ORDER BY name")
}

/// Rows: `index name, unique (0/1), type, filter, column, included (0/1), descending (0/1)` of
/// the rowstore indexes of a SQL Server table, except the indexes behind key constraints.
pub fn sqlserver_ddl_indexes(object_id: i64) -> String {
    format!(
        "SELECT i.name, CAST(i.is_unique AS int), i.type_desc, i.filter_definition, c.name, \
         CAST(ic.is_included_column AS int), CAST(ic.is_descending_key AS int) \
         FROM sys.indexes i \
         JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id \
         JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id \
         WHERE i.object_id = {object_id} AND i.index_id > 0 AND i.type IN (1, 2) \
           AND i.is_hypothetical = 0 AND i.is_primary_key = 0 AND i.is_unique_constraint = 0 \
         ORDER BY i.name, ic.is_included_column, ic.key_ordinal, ic.index_column_id"
    )
}

/// `CREATE TABLE` of a SQL Server table from its catalog rows, followed by its indexes.
pub fn sqlserver_table_ddl(
    schema: &str,
    table: &str,
    columns: &[SqlServerDdlColumn],
    constraints: &[(String, String)],
    indexes: &[String],
) -> String {
    let d = DbDriver::SqlServer;
    let mut items: Vec<String> = columns
        .iter()
        .map(|column| {
            let name = quote_ident(d, &column.name);
            if let Some(expression) = &column.computed {
                return format!("    {name} AS {expression}");
            }
            let mut sql = format!("    {name} {}", column.data_type);
            if let Some((seed, increment)) = &column.identity {
                sql.push_str(&format!(" IDENTITY({seed}, {increment})"));
            }
            if column.not_null {
                sql.push_str(" NOT NULL");
            }
            if let Some(default) = &column.default {
                sql.push_str(&format!(" DEFAULT {default}"));
            }
            sql
        })
        .collect();
    items.extend(
        constraints.iter().map(|(name, definition)| format!("    CONSTRAINT {} {definition}", quote_ident(d, name))),
    );
    let mut out = format!("CREATE TABLE {}\n(\n{}\n);\n", qualified(d, schema, table), items.join(",\n"));
    for statement in indexes {
        out.push_str(&format!("\n{};\n", statement.trim_end().trim_end_matches(';')));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mysql_create_options_split_outside_quotes() {
        let options = |text: &str| {
            mysql_create_options(text).into_iter().map(|(name, value)| format!("{name}={value}")).collect::<Vec<_>>()
        };
        assert_eq!(
            options("row_format=COMPRESSED KEY_BLOCK_SIZE=8 stats_persistent=1 partitioned"),
            ["row_format=COMPRESSED", "key_block_size=8", "stats_persistent=1"]
        );
        assert_eq!(options("COMPRESSION=\"zlib\" max_rows=10"), ["compression=zlib", "max_rows=10"]);
        // MariaDB quotes the options its engines define.
        assert_eq!(
            options("transactional=1 `page_compressed`='1' `x`='a b'"),
            ["transactional=1", "page_compressed=1", "x=a b"]
        );
        assert!(options("").is_empty());
    }

    #[test]
    fn mysql_ddl_has_the_tablespace_and_partition_key() {
        let some = |v: &str| Some(v.to_owned());
        assert_eq!(
            mysql_ddl_properties(
                "CREATE TABLE `t` (\n  `id` int COMMENT ') /*!50100 TABLESPACE `no` */'\n) \
                 /*!50100 TABLESPACE `fast``1` */ ENGINE=InnoDB"
            ),
            (some("fast`1"), None)
        );
        assert_eq!(
            mysql_ddl_properties(
                "CREATE TABLE `t` (\n  `id` int\n) ENGINE=InnoDB\n/*!50100 PARTITION BY RANGE (year(`at`))\n\
                 SUBPARTITION BY HASH (`id`)\nSUBPARTITIONS 2\n(PARTITION p0 VALUES LESS THAN MAXVALUE) */"
            ),
            (None, some("RANGE (year(`at`)) SUBPARTITION BY HASH (`id`)"))
        );
        // MariaDB indents the clause and has no version comment.
        assert_eq!(
            mysql_ddl_properties(
                "CREATE TABLE `t` (\n  `id` int\n) ENGINE=InnoDB COMMENT='x'\n PARTITION BY KEY (`id`)\nPARTITIONS 3"
            ),
            (None, some("KEY (`id`)"))
        );
        assert_eq!(mysql_ddl_properties("CREATE TABLE `t` (\n  `id` int\n) ENGINE=MyISAM"), (None, None));
    }

    #[test]
    fn mysql_ddl_has_the_expression_of_a_computed_column() {
        let mysql = r#"CREATE TABLE `orders` (
  `id` int NOT NULL AUTO_INCREMENT,
  `state` enum(') AS (','x') DEFAULT NULL,
  `tot``al` int GENERATED ALWAYS AS ((`price` * 3)) STORED NOT NULL COMMENT ' AS (1) STORED',
  `label` varchar(80) GENERATED ALWAYS AS (concat(_utf8mb4'it\'s :) \\',`a)b`,_utf8mb4'é')) VIRTUAL,
  PRIMARY KEY (`id`)
) ENGINE=InnoDB"#;
        let of = |column| mysql_ddl_expression(mysql, column);
        assert_eq!(of("tot`al").as_deref(), Some("(`price` * 3)"));
        assert_eq!(of("label").as_deref(), Some(r"concat(_utf8mb4'it\'s :) \\',`a)b`,_utf8mb4'é')"));
        assert_eq!((of("id"), of("state"), of("price")), (None, None, None));
        // MariaDB before 10.2.
        let mariadb = "CREATE TABLE `orders` (\n  `total` int(11) AS (price * 3) PERSISTENT\n)";
        assert_eq!(mysql_ddl_expression(mariadb, "total").as_deref(), Some("price * 3"));
    }

    #[test]
    fn mysql_completion_limits_columns_and_both_sides_of_foreign_keys() {
        let names = ["claim-core", "shop's"];
        let sql = completion_columns(DbDriver::Mysql, CompletionScope::Selected(&names));
        assert!(sql.contains("AND c.table_schema IN ('claim-core', 'shop''s') ORDER BY"));
        assert!(sql.ends_with("LIMIT 50000"));
        let keys = mysql_completion_foreign_keys(&names);
        assert!(keys.contains("WHERE table_schema IN ('claim-core', 'shop''s')"));
        assert!(keys.contains("AND referenced_table_schema IN ('claim-core', 'shop''s')"));
    }

    fn cv(c: &str, v: Option<&str>) -> CellValue {
        CellValue { column: c.into(), value: v.map(Into::into) }
    }

    #[test]
    fn mysql_table_sizes_require_only_data_length() {
        let sql = table_sizes(DbDriver::Mysql, "shop").unwrap();
        assert!(sql.contains("data_length IS NOT NULL"));
        assert!(!sql.contains("index_length IS NOT NULL"));
    }

    #[test]
    fn quoting() {
        assert_eq!(quote_ident(DbDriver::Postgres, "a\"b"), "\"a\"\"b\"");
        assert_eq!(quote_ident(DbDriver::Mysql, "a`b"), "`a``b`");
        assert_eq!(quote_literal(DbDriver::Sqlite, "it's \\"), "'it''s \\'");
        assert_eq!(quote_literal(DbDriver::Mysql, "it's \\"), "'it''s \\\\'");
    }

    #[test]
    fn comments_are_read_where_the_engine_keeps_them() {
        assert!(columns(DbDriver::Postgres, "public", "t").contains("col_description("));
        assert!(columns(DbDriver::Mysql, "db", "t").contains("column_comment"));
        assert!(columns(DbDriver::Oracle, "S", "T").contains("all_col_comments"));
        assert!(columns(DbDriver::Clickhouse, "db", "t").contains("is_in_primary_key, comment"));
        assert!(tables(DbDriver::Postgres, "public").contains("obj_description(c.oid, 'pg_class')"));
        assert!(tables(DbDriver::Mysql, "db").contains("table_comment"));
        assert!(tables(DbDriver::Oracle, "S").contains("all_tab_comments"));
        assert!(tables(DbDriver::Clickhouse, "db").contains("END, comment FROM system.tables"));
        assert!(tables(DbDriver::SqlServer, "dbo").contains("sys.extended_properties"));
        // Completion (the hover card of a table or column) carries them too, as the ninth field.
        let completion = |driver| completion_columns(driver, CompletionScope::All);
        assert!(completion(DbDriver::Postgres).contains("col_description(c.oid, a.attnum)"));
        assert!(completion(DbDriver::Mysql).contains("ELSE 0 END, c.column_comment"));
        assert!(
            completion(DbDriver::Oracle).contains("cc.comments")
                && completion(DbDriver::Oracle).contains("all_col_comments")
        );
        assert!(completion(DbDriver::Clickhouse).contains("c.is_in_primary_key, 1, c.comment"));
        assert!(completion(DbDriver::Snowflake).contains("ELSE 0 END, c.comment"));
        for driver in [DbDriver::Sqlite, DbDriver::SqlServer] {
            assert!(completion(driver).contains("ELSE 0 END, NULL"), "{driver:?}");
        }
        let pg = table_comment(DbDriver::Postgres, "public", "o'rders").unwrap();
        assert!(pg.contains("obj_description(c.oid, 'pg_class')") && pg.contains("'o''rders'"), "{pg}");
        assert!(table_comment(DbDriver::Mysql, "db", "t").unwrap().contains("table_comment"));
        assert!(table_comment(DbDriver::Oracle, "S", "T").unwrap().contains("all_tab_comments"));
        assert!(table_comment(DbDriver::Clickhouse, "db", "t").unwrap().contains("system.tables"));
        for driver in [DbDriver::Sqlite, DbDriver::SqlServer, DbDriver::Snowflake] {
            assert_eq!(table_comment(driver, "s", "t"), None);
        }
    }

    #[test]
    fn clickhouse_escapes_backslashes_and_delimiters() {
        let driver = DbDriver::Clickhouse;
        assert_eq!(quote_literal(driver, r"path\O'Brien"), r"'path\\O''Brien'");
        assert_eq!(quote_literal(driver, r"\' OR 1 = 1 --"), r"'\\'' OR 1 = 1 --'");
        assert_eq!(quote_ident(driver, r"a\`b"), r"`a\\\`b`");
        assert_eq!(qualified(driver, "data base", "event`log"), r"`data base`.`event\`log`");
    }

    #[test]
    fn clickhouse_metadata_preserves_types_defaults_and_nonunique_keys() {
        let driver = DbDriver::Clickhouse;
        assert_eq!(schemas(driver, true), "SELECT name FROM system.databases ORDER BY name");
        assert!(schemas(driver, false).contains("lower(name) NOT IN ('system', 'information_schema')"));
        assert_eq!(current_schema(driver), Some("SELECT currentDatabase()"));
        let relations = tables(driver, "event's\\db");
        assert!(relations.contains("WHEN 'MaterializedView' THEN 'materialized view'"));
        assert!(relations.contains(r"END, comment FROM system.tables"));
        assert!(relations.contains(r"WHERE database = 'event''s\\db' AND is_temporary = 0"));
        let fields = columns(driver, "default", "events");
        assert!(fields.starts_with("SELECT name, type, CASE WHEN startsWith(type, 'Nullable(')"));
        assert!(fields.contains("startsWith(type, 'LowCardinality(Nullable(')"));
        assert!(fields.contains("if(default_kind = '', NULL, default_expression), is_in_primary_key"));
        assert!(fields.ends_with("WHERE database = 'default' AND table = 'events' ORDER BY position"));
        let keys = indexes(driver, "default", Some("events"));
        assert!(keys.contains("'PRIMARY KEY' AS index_name, 0 AS is_unique, primary_key AS expression"));
        assert!(keys.contains("SELECT name, 0, expr FROM system.data_skipping_indices"));
        let completion = completion_columns(driver, CompletionScope::All);
        assert!(completion.contains("c.is_in_primary_key, 1"));
        assert!(completion.contains("c.database NOT IN ('system', 'information_schema', 'INFORMATION_SCHEMA')"));
        assert!(completion.contains("t.database NOT IN ('system', 'information_schema', 'INFORMATION_SCHEMA')"));
        assert!(!completion.contains("lower(c.database)"));
        assert!(completion.contains("ORDER BY c.database, c.table, c.position LIMIT 50000"));
    }

    #[test]
    fn clickhouse_has_no_foreign_key_trigger_or_schema_routine_catalogs() {
        let driver = DbDriver::Clickhouse;
        assert_eq!(foreign_keys(driver), "SELECT '', '', '', '', '', '', '' WHERE 0");
        assert_eq!(table_foreign_keys(driver, "default", Some("events")), foreign_keys(driver));
        assert_eq!(triggers(driver, "default", Some("events")), "SELECT '', '', '' WHERE 0");
        assert!(routines(driver, "default").is_none());
        assert!(sequences(driver, "default").is_none());
        assert!(object_ddl(driver, "default", crate::DbObjectKind::Trigger, "t").is_none());
    }

    #[test]
    fn sqlite_metadata_and_completion_include_generated_columns() {
        for query in
            [columns(DbDriver::Sqlite, "main", "orders"), completion_columns(DbDriver::Sqlite, CompletionScope::All)]
        {
            assert!(query.contains("pragma_table_xinfo"), "{query}");
            assert!(query.contains("hidden != 1"), "{query}");
            assert!(!query.contains("JOIN pragma_table_info("), "{query}");
        }
    }

    #[test]
    fn clickhouse_pages_quote_keys_and_fetch_one_extra_row() {
        let sort = [SortKey { column: "event`id".into(), descending: true }];
        assert_eq!(
            table_page(DbDriver::Clickhouse, "default", "events", Some("WHERE id > 3"), &sort, 50, 25),
            r"SELECT * FROM `default`.`events` WHERE id > 3 ORDER BY `event\`id` DESC LIMIT 26 OFFSET 50"
        );
    }

    #[test]
    fn clickhouse_keys_never_enable_transactional_table_edits() {
        let key = vec![cv("id", Some("1"))];
        for edit in [
            DbRowEdit::Update { key: key.clone(), values: vec![cv("name", Some("new"))] },
            DbRowEdit::Delete { key },
            DbRowEdit::Insert { values: vec![cv("name", Some("new"))] },
            DbRowEdit::Insert { values: vec![] },
        ] {
            let error = edit_statement(DbDriver::Clickhouse, "default", "events", &edit, &[]).unwrap_err();
            assert!(error.contains("primary keys do not uniquely identify rows"));
        }
    }

    #[test]
    fn pages() {
        let sort = [SortKey { column: "id".into(), descending: true }];
        assert_eq!(
            table_page(DbDriver::Postgres, "public", "users", Some("WHERE age > 3"), &sort, 100, 50),
            "SELECT * FROM \"public\".\"users\" WHERE age > 3 ORDER BY \"id\" DESC LIMIT 51 OFFSET 100"
        );
        assert_eq!(table_page(DbDriver::Mysql, "", "t", Some("  "), &[], 0, 10), "SELECT * FROM `t` LIMIT 11 OFFSET 0");
        assert_eq!(
            table_page(DbDriver::SqlServer, "dbo", "users", Some("id = 1;"), &[], 0, 500),
            "SELECT * FROM [dbo].[users] WHERE id = 1 ORDER BY (SELECT 1) OFFSET 0 ROWS FETCH NEXT 501 ROWS ONLY"
        );
    }

    #[test]
    fn edits() {
        let key = vec![cv("id", Some("1"))];
        assert_eq!(
            edit_statement(
                DbDriver::Sqlite,
                "main",
                "t",
                &DbRowEdit::Update { key: key.clone(), values: vec![cv("name", Some("O'Brien")), cv("note", None)] },
                &[]
            )
            .unwrap(),
            "UPDATE \"main\".\"t\" SET \"name\" = 'O''Brien', \"note\" = NULL WHERE \"id\" = '1'"
        );
        assert_eq!(
            edit_statement(DbDriver::Mysql, "db", "t", &DbRowEdit::Insert { values: vec![cv("a", Some("x"))] }, &[])
                .unwrap(),
            "INSERT INTO `db`.`t` (`a`) VALUES ('x')"
        );
        // A row of defaults.
        let empty = DbRowEdit::Insert { values: vec![] };
        assert_eq!(
            edit_statement(DbDriver::Mysql, "db", "t", &empty, &[]).unwrap(),
            "INSERT INTO `db`.`t` () VALUES ()"
        );
        assert_eq!(
            edit_statement(DbDriver::Postgres, "s", "t", &empty, &[]).unwrap(),
            "INSERT INTO \"s\".\"t\" DEFAULT VALUES"
        );
        assert_eq!(
            edit_statement(DbDriver::Postgres, "s", "t", &DbRowEdit::Delete { key: vec![cv("k", None)] }, &[]).unwrap(),
            "DELETE FROM \"s\".\"t\" WHERE \"k\" IS NULL"
        );
        assert!(edit_statement(DbDriver::Postgres, "s", "t", &DbRowEdit::Delete { key: vec![] }, &[]).is_err());
    }

    #[test]
    fn sqlserver_edits_use_unicode_literals_for_text_values_and_keys() {
        let update = DbRowEdit::Update { key: vec![cv("id", Some("用户"))], values: vec![cv("name", Some("O'林"))] };
        assert_eq!(
            edit_statement(DbDriver::SqlServer, "dbo", "users", &update, &[]).unwrap(),
            "UPDATE [dbo].[users] SET [name] = N'O''林' WHERE [id] = N'用户'"
        );
    }

    #[test]
    fn edits_write_the_bytes_of_the_hex_a_binary_cell_shows() {
        let binary = ["id".to_owned(), "data".to_owned()];
        let update = DbRowEdit::Update {
            key: vec![cv("id", Some("0x0102"))],
            values: vec![cv("DATA", Some("0xcaff")), cv("name", Some("0xCAFF"))],
        };
        assert_eq!(
            edit_statement(DbDriver::Sqlite, "main", "files", &update, &binary).unwrap(),
            "UPDATE \"main\".\"files\" SET \"DATA\" = X'caff', \"name\" = '0xCAFF' WHERE \"id\" = X'0102'"
        );
        assert_eq!(
            edit_statement(DbDriver::Mysql, "db", "files", &update, &binary).unwrap(),
            "UPDATE `db`.`files` SET `DATA` = X'caff', `name` = '0xCAFF' WHERE `id` = X'0102'"
        );
        assert_eq!(
            edit_statement(DbDriver::SqlServer, "dbo", "files", &update, &binary).unwrap(),
            "UPDATE [dbo].[files] SET [DATA] = 0xcaff, [name] = '0xCAFF' WHERE [id] = 0x0102"
        );
        // Empty bytes, NULL, and text that is not whole bytes of hex.
        let insert = DbRowEdit::Insert {
            values: vec![cv("id", Some("0x")), cv("data", None), cv("data", Some("0xCAF")), cv("data", Some("plain"))],
        };
        assert_eq!(
            edit_statement(DbDriver::SqlServer, "dbo", "files", &insert, &binary).unwrap(),
            "INSERT INTO [dbo].[files] ([id], [data], [data], [data]) VALUES (0x, NULL, '0xCAF', 'plain')"
        );
        let delete = DbRowEdit::Delete { key: vec![cv("id", Some("0X0A0B"))] };
        assert_eq!(
            edit_statement(DbDriver::Mysql, "db", "files", &delete, &binary).unwrap(),
            "DELETE FROM `db`.`files` WHERE `id` = X'0A0B'"
        );
    }

    #[test]
    fn binary_columns_by_dialect() {
        for (driver, binary, text) in [
            (DbDriver::Sqlite, &["BLOB", "blob"][..], &["TEXT", "", "INTEGER"][..]),
            (DbDriver::Mysql, &["binary(16)", "varbinary(8)", "tinyblob", "longblob"], &["varchar(16)", "bit(1)"]),
            (
                DbDriver::SqlServer,
                &["binary(16)", "varbinary(max)", "image", "timestamp"],
                &["varchar(20)", "nvarchar(max)", "uniqueidentifier"],
            ),
            (DbDriver::Postgres, &[], &["bytea", "text"]),
            (DbDriver::Oracle, &[], &["RAW", "BLOB"]),
        ] {
            assert!(binary.iter().all(|t| binary_column(driver, t)), "{driver:?} {binary:?}");
            assert!(!text.iter().any(|t| binary_column(driver, t)), "{driver:?} {text:?}");
        }
    }

    #[test]
    fn postgres_lists_the_schemas_the_user_may_use() {
        for system in [false, true] {
            let sql = schemas(DbDriver::Postgres, system);
            assert!(sql.contains("FROM pg_catalog.pg_namespace"), "{sql}");
            assert!(sql.contains("has_schema_privilege(nspname, 'USAGE')"), "{sql}");
            assert!(sql.contains("NOT LIKE 'pg\\_toast%'"), "{sql}");
            assert_eq!(sql.contains("NOT IN ('pg_catalog', 'information_schema')"), !system, "{sql}");
        }
    }

    #[test]
    fn sqlserver_quoting_and_schema() {
        assert_eq!(quote_ident(DbDriver::SqlServer, "a]b"), "[a]]b]");
        assert_eq!(qualified(DbDriver::SqlServer, "dbo", "t"), "[dbo].[t]");
        assert_eq!(qualified(DbDriver::SqlServer, "", "t"), "[t]");
        assert_eq!(current_schema(DbDriver::SqlServer), Some("SELECT SCHEMA_NAME()"));
        assert_eq!(crate::conn::begin_statement(DbDriver::SqlServer), "BEGIN TRAN");
        assert_eq!(
            schemas(DbDriver::SqlServer, true),
            "SELECT SCHEMA_NAME FROM INFORMATION_SCHEMA.SCHEMATA ORDER BY 1"
        );
        assert!(schemas(DbDriver::SqlServer, false).contains("NOT IN ('sys', 'INFORMATION_SCHEMA', 'guest')"));
    }

    #[test]
    fn sqlserver_introspection_queries() {
        assert!(tables(DbDriver::SqlServer, "dbo").contains("INFORMATION_SCHEMA.TABLES"));
        assert!(tables(DbDriver::SqlServer, "dbo").contains("sys.extended_properties"));
        assert!(columns(DbDriver::SqlServer, "dbo", "t").contains("INFORMATION_SCHEMA.COLUMNS"));
        assert!(indexes(DbDriver::SqlServer, "dbo", Some("t")).contains("sys.indexes"));
        assert!(foreign_keys(DbDriver::SqlServer).contains("sys.foreign_key_columns"));
        assert!(table_foreign_keys(DbDriver::SqlServer, "dbo", Some("t")).contains("OBJECT_ID(N'[dbo].[t]')"));
        assert!(completion_columns(DbDriver::SqlServer, CompletionScope::All).contains("INFORMATION_SCHEMA.COLUMNS"));
    }

    /// Under a case-sensitive or binary collation, catalog names only resolve as declared:
    /// `INFORMATION_SCHEMA` views and their columns in upper case, `sys` views in lower case.
    #[test]
    fn sqlserver_ddl_queries_read_catalog_metadata() {
        assert!(sqlserver_table_object("dbo", "t").contains("sys.tables"));
        assert!(sqlserver_table_object("dbo", "t").contains("t.is_ms_shipped = 0"));
        let columns = sqlserver_ddl_columns(42);
        assert!(columns.contains("sys.columns"));
        assert!(columns.contains("sys.identity_columns"));
        assert!(columns.contains("sys.computed_columns"));
        assert!(columns.contains("sys.default_constraints"));
        assert!(columns.contains("WHERE c.object_id = 42"));
        assert!(sqlserver_ddl_keys(42).contains("sys.key_constraints"));
        assert!(sqlserver_ddl_foreign_keys(42).contains("sys.foreign_key_columns"));
        assert!(sqlserver_ddl_checks(42).contains("sys.check_constraints"));
        let indexes = sqlserver_ddl_indexes(42);
        assert!(indexes.contains("sys.indexes"));
        assert!(indexes.contains("i.is_primary_key = 0"));
        assert!(indexes.contains("i.is_unique_constraint = 0"));
    }

    #[test]
    fn sqlserver_table_ddl_renders_columns_constraints_and_indexes() {
        let columns = [
            SqlServerDdlColumn {
                name: "id".into(),
                data_type: "int".into(),
                not_null: true,
                identity: Some(("1".into(), "2".into())),
                ..SqlServerDdlColumn::default()
            },
            SqlServerDdlColumn {
                name: "total".into(),
                data_type: "decimal(10,2)".into(),
                not_null: true,
                default: Some("((0))".into()),
                ..SqlServerDdlColumn::default()
            },
            SqlServerDdlColumn {
                name: "label".into(),
                data_type: "nvarchar(50)".into(),
                computed: Some("([first] + [last])".into()),
                ..SqlServerDdlColumn::default()
            },
        ];
        let constraints = [
            ("PK_orders".into(), "PRIMARY KEY ([id])".into()),
            (
                "FK_orders_user".into(),
                "FOREIGN KEY ([user_id]) REFERENCES [dbo].[users] ([id]) ON DELETE SET NULL".into(),
            ),
            ("CK_orders_total".into(), "CHECK ([total] >= (0))".into()),
        ];
        let indexes = ["CREATE NONCLUSTERED INDEX [IX_orders_total] ON [dbo].[orders] ([total])".to_owned()];
        assert_eq!(
            sqlserver_table_ddl("dbo", "orders", &columns, &constraints, &indexes),
            "CREATE TABLE [dbo].[orders]\n(\n    \
             [id] int IDENTITY(1, 2) NOT NULL,\n    \
             [total] decimal(10,2) NOT NULL DEFAULT ((0)),\n    \
             [label] AS ([first] + [last]),\n    \
             CONSTRAINT [PK_orders] PRIMARY KEY ([id]),\n    \
             CONSTRAINT [FK_orders_user] FOREIGN KEY ([user_id]) REFERENCES [dbo].[users] ([id]) ON DELETE SET NULL,\n    \
             CONSTRAINT [CK_orders_total] CHECK ([total] >= (0))\n);\n\n\
             CREATE NONCLUSTERED INDEX [IX_orders_total] ON [dbo].[orders] ([total]);\n"
        );
    }

    #[test]
    fn sqlserver_catalog_names_keep_their_declared_case() {
        let d = DbDriver::SqlServer;
        let queries = [
            schemas(d, true).to_owned(),
            schemas(d, false).to_owned(),
            tables(d, "dbo"),
            columns(d, "dbo", "t"),
            indexes(d, "dbo", Some("t")),
            completion_columns(d, CompletionScope::All),
            foreign_keys(d).to_owned(),
            table_foreign_keys(d, "dbo", Some("t")),
            checks(d, "dbo", Some("t")).unwrap(),
            routines(d, "dbo").unwrap(),
        ];
        const COLUMNS: [&str; 15] = [
            "information_schema",
            "schema_name",
            "table_name",
            "table_schema",
            "table_type",
            "column_name",
            "data_type",
            "is_nullable",
            "column_default",
            "constraint_name",
            "constraint_type",
            "ordinal_position",
            "routine_name",
            "routine_type",
            "routine_schema",
        ];
        for q in queries {
            let words: Vec<&str> = q.split(|c: char| !c.is_alphanumeric() && c != '_').collect();
            for (i, word) in words.iter().enumerate() {
                let catalog = COLUMNS.contains(&word.to_lowercase().as_str())
                    || i > 0 && words[i - 1] == "INFORMATION_SCHEMA" && !word.is_empty();
                if catalog {
                    assert_eq!(*word, word.to_uppercase(), "{word} in {q}");
                }
            }
            assert!(!q.contains("referenced_table_name"), "SQL Server has no referenced_* columns: {q}");
        }
    }

    #[test]
    fn oracle_quoting_pages_and_current_schema() {
        assert_eq!(quote_ident(DbDriver::Oracle, "a\"b"), "\"a\"\"b\"");
        assert_eq!(quote_literal(DbDriver::Oracle, "it's"), "'it''s'");
        assert_eq!(qualified(DbDriver::Oracle, "hr", "employees"), "\"hr\".\"employees\"");
        assert_eq!(current_schema(DbDriver::Oracle), Some("SELECT SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA') FROM DUAL"));
        assert_eq!(crate::conn::begin_statement(DbDriver::Oracle), "");
        let sort = [SortKey { column: "id".into(), descending: true }];
        assert_eq!(
            table_page(DbDriver::Oracle, "hr", "employees", Some("WHERE id > 3"), &sort, 50, 25),
            "SELECT * FROM \"hr\".\"employees\" WHERE id > 3 ORDER BY \"id\" DESC OFFSET 50 ROWS FETCH FIRST 26 ROWS ONLY"
        );
        assert_eq!(
            table_page(DbDriver::Oracle, "", "t", None, &[], 0, 10),
            "SELECT * FROM \"t\" OFFSET 0 ROWS FETCH FIRST 11 ROWS ONLY"
        );
    }

    #[test]
    fn oracle_introspection_queries() {
        assert_eq!(DbDriver::Oracle.default_port(), Some(1521));
        assert!(schemas(DbDriver::Oracle, true).contains("all_users"));
        assert!(schemas(DbDriver::Oracle, false).contains("'MDSYS'"));
        let relations = tables(DbDriver::Oracle, "hr");
        assert!(relations.contains("all_tab_comments"));
        assert!(relations.contains("table_type = 'VIEW'"));
        assert!(relations.contains("comments"));
        let cols = columns(DbDriver::Oracle, "hr", "employees");
        assert!(cols.contains("all_tab_columns"));
        assert!(cols.contains("DECODE(c.nullable, 'Y', 'YES', 'NO')"));
        assert!(cols.contains("constraint_type = 'P'"));
        assert!(indexes(DbDriver::Oracle, "hr", Some("t")).contains("all_indexes"));
        assert!(foreign_keys(DbDriver::Oracle).contains("constraint_type = 'R'"));
        assert!(table_foreign_keys(DbDriver::Oracle, "hr", Some("t")).contains("all_cons_columns"));
        assert!(completion_columns(DbDriver::Oracle, CompletionScope::All).contains("all_tab_columns"));
        assert!(triggers(DbDriver::Oracle, "hr", Some("t")).contains("all_triggers"));
        assert!(routines(DbDriver::Oracle, "hr").unwrap().contains("all_objects"));
        assert!(packages(DbDriver::Oracle, "hr").unwrap().contains("object_type = 'PACKAGE'"));
        assert!(sequences(DbDriver::Oracle, "hr").unwrap().contains("all_sequences"));
    }

    #[test]
    fn check_expressions_read_as_sql() {
        let of = check_expression;
        // The row Oracle keeps for a NOT NULL column is not a check the user wrote.
        assert_eq!(of(DbDriver::Oracle, "\"QTY\" IS NOT NULL"), None);
        assert_eq!(of(DbDriver::Oracle, "qty > 0").as_deref(), Some("qty > 0"));
        let either = "\"A\" IS NOT NULL OR \"B\" IS NOT NULL";
        assert_eq!(of(DbDriver::Oracle, either).as_deref(), Some(either));

        let mysql = r"(`state` in (_utf8mb4\'new\',_utf8mb4\'it\\\'s\'))";
        assert_eq!(of(DbDriver::Mysql, mysql).as_deref(), Some(r"(`state` in (_utf8mb4'new',_utf8mb4'it\'s'))"));
        let mariadb = r"`state` in ('new','it\'s')";
        assert_eq!(of(DbDriver::Mysql, mariadb).as_deref(), Some(mariadb));
        assert_eq!(of(DbDriver::Postgres, r"(a ~ '\d'::text)").as_deref(), Some(r"(a ~ '\d'::text)"));
    }

    #[test]
    fn oracle_edits_and_object_ddl() {
        let key = vec![cv("id", Some("1"))];
        assert_eq!(
            edit_statement(
                DbDriver::Oracle,
                "hr",
                "t",
                &DbRowEdit::Update { key: key.clone(), values: vec![cv("n", Some("x"))] },
                &[]
            )
            .unwrap(),
            "UPDATE \"hr\".\"t\" SET \"n\" = 'x' WHERE \"id\" = '1'"
        );
        assert!(edit_statement(DbDriver::Oracle, "hr", "t", &DbRowEdit::Insert { values: vec![] }, &[]).is_err());
        use crate::DbObjectKind as K;
        let (q, col) = object_ddl(DbDriver::Oracle, "hr", K::Procedure, "p").unwrap();
        assert!(q.contains("DBMS_METADATA.GET_DDL('PROCEDURE'") && col == 0);
        assert!(object_ddl(DbDriver::Oracle, "hr", K::Sequence, "q").unwrap().0.contains("all_sequences"));
        assert!(
            package_ddl(DbDriver::Oracle, "hr", "pkg", false)
                .unwrap()
                .contains("DBMS_METADATA.GET_DDL('PACKAGE_SPEC', 'pkg', 'hr')")
        );
        assert!(
            package_ddl(DbDriver::Oracle, "hr", "pkg", true)
                .unwrap()
                .contains("DBMS_METADATA.GET_DDL('PACKAGE_BODY', 'pkg', 'hr')")
        );
        assert!(package_ddl(DbDriver::Postgres, "public", "pkg", false).is_none());
    }

    #[test]
    fn sqlite_trigger_events() {
        let ev = sqlite_trigger_event;
        assert_eq!(
            ev("CREATE TRIGGER t BEFORE UPDATE OF a ON x BEGIN SELECT 1; END"),
            ("before".into(), "update".into())
        );
        assert_eq!(ev("create trigger t instead of insert on v begin end"), ("instead of".into(), "insert".into()));
        assert_eq!(ev("CREATE TRIGGER t DELETE ON x BEGIN END"), ("after".into(), "delete".into()));
    }

    #[test]
    fn schema_objects_per_dialect() {
        use crate::DbObjectKind as K;
        assert!(routines(DbDriver::Sqlite, "main").is_none());
        assert!(packages(DbDriver::Sqlite, "main").is_none());
        assert!(sequences(DbDriver::Mysql, "db").is_none());
        assert!(routines(DbDriver::Postgres, "public").unwrap().contains("n.nspname = 'public'"));
        assert_eq!(
            object_ddl(DbDriver::Mysql, "db", K::Procedure, "p"),
            Some(("SHOW CREATE PROCEDURE `db`.`p`".into(), 2))
        );
        assert!(object_ddl(DbDriver::Sqlite, "main", K::Function, "f").is_none());
        assert!(object_ddl(DbDriver::Postgres, "s", K::Sequence, "q").unwrap().0.contains("sequencename = 'q'"));
    }

    #[test]
    fn schema_switch_statement_per_dialect() {
        assert_eq!(use_schema(DbDriver::Postgres, "app data"), Some("SET search_path TO \"app data\"".into()));
        assert_eq!(use_schema(DbDriver::Mysql, "a`b"), Some("USE `a``b`".into()));
        assert_eq!(use_schema(DbDriver::SqlServer, "dbo"), None);
        assert_eq!(use_schema(DbDriver::Postgres, "a\"b"), Some("SET search_path TO \"a\"\"b\"".into()));
        assert_eq!(use_schema(DbDriver::Oracle, "a\"b"), Some("ALTER SESSION SET CURRENT_SCHEMA = \"a\"\"b\"".into()));
        assert!(sqlserver_databases().contains("state = 0 AND HAS_DBACCESS(name) = 1"));
        assert_eq!(use_schema(DbDriver::Oracle, "hr"), Some("ALTER SESSION SET CURRENT_SCHEMA = \"hr\"".into()));
        // Single-schema (SQLite) and not-yet-supported drivers: no dropdown, no switch.
        assert_eq!(use_schema(DbDriver::Sqlite, "main"), None);
        assert_eq!(use_schema(DbDriver::Clickhouse, "default"), None);
    }

    #[test]
    fn mysql_catalog_joins_name_the_table_on_both_sides() {
        let keys = table_foreign_keys(DbDriver::Mysql, "shop", Some("orders"));
        for alias in ["k.table", "r.constraint"] {
            assert!(keys.contains(&format!("{alias}_schema = 'shop'")), "{keys}");
        }
        for alias in ["k", "r"] {
            assert!(keys.contains(&format!("{alias}.table_name = 'orders'")), "{keys}");
        }
        let checks = checks(DbDriver::Mysql, "shop", Some("orders")).unwrap();
        assert!(checks.contains("c.constraint_schema = 'shop' /*M! AND c.table_name = 'orders' */"), "{checks}");
        // Joined by it as well, MariaDB opens the tables of every schema again.
        for q in [keys, checks] {
            assert!(!q.contains("table_name = k.table_name") && !q.contains("table_name = tc.table_name"), "{q}");
        }
    }

    #[test]
    fn postgres_ddl_columns_reads_pg_attribute_not_information_schema() {
        // `information_schema.columns.data_type` loses what a script needs to recreate the table:
        // `character varying` without the length, `numeric` without the precision, `ARRAY` for
        // every array and `USER-DEFINED` for an enum. It also lists only the columns the current
        // role holds privileges on. The DDL must therefore read `pg_attribute` with
        // `format_type(atttypid, atttypmod)`, which is what makes `varchar(255)`, `numeric(10,2)`,
        // `text[]` and an enum name come out as written.
        let q = postgres_ddl_columns(42, false);
        assert!(q.contains("format_type(a.atttypid, a.atttypmod)"), "{q}");
        assert!(q.contains("FROM pg_attribute a"), "{q}");
        assert!(q.contains("left join pg_attrdef") || q.contains("LEFT JOIN pg_attrdef"), "{q}");
        assert!(q.contains("attrelid = 42"), "{q}");
        assert!(!q.contains("information_schema"), "{q}");
    }

    #[test]
    fn postgres_ddl() {
        let cols = [
            DdlColumn {
                name: "id".into(),
                data_type: "integer".into(),
                collation: None,
                not_null: true,
                value: None,
                comment: None,
            },
            DdlColumn {
                name: "name".into(),
                data_type: "character varying(40)".into(),
                collation: None,
                not_null: false,
                value: Some(DdlColumnValue::Default("'x'::character varying".into())),
                comment: None,
            },
        ];
        assert_eq!(
            postgres_table_ddl(
                "public",
                "t",
                &cols,
                &[("t_pkey".into(), "PRIMARY KEY (id)".into())],
                &["CREATE INDEX t_name ON public.t USING btree (name)".into()],
                &DdlTableOptions::default(),
                &DdlExtras::default(),
            ),
            "create table \"public\".\"t\"\n(\n    \"id\" integer not null,\n    \"name\" character varying(40) default 'x'::character varying,\n    constraint \"t_pkey\" PRIMARY KEY (id)\n);\n\nCREATE INDEX t_name ON public.t USING btree (name);\n"
        );
    }

    #[test]
    fn postgres_ddl_renders_identity_and_stored_columns() {
        let columns = [
            ("id_default", "bigint", true, "d", "", Some("ignored()")),
            ("id_always", "bigint", true, "a", "", None),
            ("total", "integer", true, "", "s", Some("qty * price")),
        ]
        .map(|(name, data_type, not_null, identity, generated, expression)| DdlColumn {
            name: name.into(),
            data_type: data_type.into(),
            collation: None,
            not_null,
            value: DdlColumnValue::from_catalog(Some(identity), Some(generated), expression.map(Into::into)),
            comment: None,
        });
        let ddl =
            postgres_table_ddl("public", "t", &columns, &[], &[], &DdlTableOptions::default(), &DdlExtras::default());
        assert_eq!(
            ddl,
            concat!(
                "create table \"public\".\"t\"\n(\n",
                "    \"id_default\" bigint generated by default as identity,\n",
                "    \"id_always\" bigint generated always as identity,\n",
                "    \"total\" integer generated always as (qty * price) stored not null\n",
                ");\n",
            )
        );
    }

    #[test]
    fn postgres_ddl_renders_virtual_generated_column() {
        let columns = [DdlColumn {
            name: "total".into(),
            data_type: "numeric".into(),
            collation: None,
            not_null: false,
            value: DdlColumnValue::from_catalog(None, Some("v"), Some("price * 2".into())),
            comment: None,
        }];
        assert_eq!(
            postgres_table_ddl(
                "public",
                "orders",
                &columns,
                &[],
                &[],
                &DdlTableOptions::default(),
                &DdlExtras::default()
            ),
            "create table \"public\".\"orders\"\n(\n    \"total\" numeric generated always as (price * 2) virtual\n);\n"
        );
    }

    #[test]
    fn postgres_ddl_renders_collation_inheritance_and_column_grants() {
        let columns = [
            DdlColumn {
                name: "code".into(),
                data_type: "text".into(),
                collation: Some("\"C\"".into()),
                not_null: false,
                value: None,
                comment: None,
            },
            DdlColumn {
                name: "price".into(),
                data_type: "numeric".into(),
                collation: None,
                not_null: false,
                value: None,
                comment: None,
            },
        ];
        let options = DdlTableOptions { inherits: vec![("public".into(), "base".into())], ..Default::default() };
        let extras = DdlExtras {
            grants: vec![
                DdlGrant { grantee: "PUBLIC".into(), privileges: "select".into(), grantable: false, column: None },
                DdlGrant {
                    grantee: "reader".into(),
                    privileges: "insert, select".into(),
                    grantable: true,
                    column: Some("code".into()),
                },
            ],
            ..Default::default()
        };
        assert_eq!(
            postgres_table_ddl("public", "orders", &columns, &[], &[], &options, &extras),
            concat!(
                "create table \"public\".\"orders\"\n(\n",
                "    \"code\" text collate \"C\",\n",
                "    \"price\" numeric\n)\n",
                "    inherits (\"public\".\"base\");\n",
                "\ngrant select on \"public\".\"orders\" to public;\n",
                "grant insert (\"code\"), select (\"code\") on \"public\".\"orders\" to \"reader\" with grant option;\n",
            )
        );
    }

    #[test]
    fn postgres_ddl_queries_read_collation_inheritance_and_column_grants() {
        let columns = postgres_ddl_columns(42, false);
        assert!(columns.contains("a.attcollation <> t.typcollation"), "{columns}");
        assert!(columns.contains("a.attislocal"), "{columns}");
        let partition = postgres_ddl_columns(42, true);
        assert!(!partition.contains("attislocal"), "{partition}");
        let grants = postgres_ddl_grants(42);
        assert!(grants.contains("aclexplode(col.attacl)") && grants.contains("col.attname"), "{grants}");
        let inherits = postgres_ddl_inherits(42);
        assert!(inherits.contains("pg_inherits") && inherits.contains("NOT c.relispartition"), "{inherits}");
        assert!(inherits.contains("ORDER BY i.inhseqno"), "{inherits}");
    }

    #[test]
    fn postgres_ddl_renders_unlogged_partitioned_parent() {
        let columns = [DdlColumn {
            name: "Day".into(),
            data_type: "date".into(),
            collation: None,
            not_null: true,
            value: None,
            comment: None,
        }];
        let options =
            DdlTableOptions { unlogged: true, partition_key: Some("RANGE (\"Day\")".into()), ..Default::default() };
        assert_eq!(
            postgres_table_ddl("public", "events", &columns, &[], &[], &options, &DdlExtras::default()),
            "create unlogged table \"public\".\"events\"\n(\n    \"Day\" date not null\n)\n    partition by range (\"Day\");\n"
        );
    }

    #[test]
    fn postgres_ddl_renders_partitions_and_preserves_bound_literals() {
        let columns = [DdlColumn {
            name: "region".into(),
            data_type: "text".into(),
            collation: None,
            not_null: false,
            value: None,
            comment: None,
        }];
        for (bound, rendered) in [
            ("FOR VALUES FROM (MINVALUE) TO ('A) TO (B')", "for values from (minvalue) to ('A) TO (B')"),
            ("FOR VALUES IN ('East''s', 'SOUTH', NULL)", "for values in ('East''s', 'SOUTH', null)"),
            ("FOR VALUES WITH (modulus 2, remainder 0)", "for values with (modulus 2, remainder 0)"),
            ("DEFAULT", "default"),
        ] {
            let options = DdlTableOptions {
                partition: Some(DdlPartition {
                    parent_schema: "other".into(),
                    parent_table: "Parent\"Table".into(),
                    bound: bound.into(),
                }),
                ..Default::default()
            };
            assert_eq!(
                postgres_table_ddl("public", "child", &columns, &[], &[], &options, &DdlExtras::default()),
                format!(
                    "create table \"public\".\"child\" partition of \"other\".\"Parent\"\"Table\"\n    {rendered};\n"
                )
            );
        }
    }

    #[test]
    fn postgres_ddl_renders_foreign_tables_and_their_partitions() {
        let columns = [DdlColumn {
            name: "id".into(),
            data_type: "integer".into(),
            collation: None,
            not_null: true,
            value: None,
            comment: None,
        }];
        let foreign = || {
            Some(DdlForeign {
                server: "shop server".into(),
                options: Some("table_name 'orders'".into()),
                columns: vec![("id".into(), "column_name 'order_id'".into())],
            })
        };
        let ddl = |options: &DdlTableOptions, comment: Option<String>| {
            let extras = DdlExtras { comment, ..Default::default() };
            postgres_table_ddl("remote", "orders", &columns, &[], &[], options, &extras)
        };
        assert_eq!(
            ddl(&DdlTableOptions { foreign: foreign(), ..Default::default() }, Some("Orders".into())),
            concat!(
                "create foreign table \"remote\".\"orders\"\n(\n",
                "    \"id\" integer options (column_name 'order_id') not null\n)\n",
                "    server \"shop server\"\n    options (table_name 'orders');\n",
                "\ncomment on foreign table \"remote\".\"orders\" is 'Orders';\n",
            )
        );
        let partition =
            DdlPartition { parent_schema: "public".into(), parent_table: "orders".into(), bound: "DEFAULT".into() };
        assert_eq!(
            ddl(&DdlTableOptions { foreign: foreign(), partition: Some(partition), ..Default::default() }, None),
            concat!(
                "create foreign table \"remote\".\"orders\" partition of \"public\".\"orders\"\n",
                "(\n    \"id\" not null\n)\n    default\n",
                "    server \"shop server\"\n    options (table_name 'orders');\n",
                "\nalter foreign table \"remote\".\"orders\"\n",
                "    alter column \"id\" options (column_name 'order_id');\n",
            )
        );
    }

    #[test]
    fn postgres_ddl_rebuilds_comments_owner_grants_and_triggers() {
        let cols = [
            DdlColumn {
                name: "id".into(),
                data_type: "integer".into(),
                collation: None,
                not_null: true,
                value: None,
                comment: None,
            },
            DdlColumn {
                name: "note".into(),
                data_type: "text".into(),
                collation: None,
                not_null: false,
                value: None,
                comment: Some("what's this".into()),
            },
        ];
        let extras = DdlExtras {
            comment: Some("Orders".into()),
            owner: Some("app owner".into()),
            grants: vec![
                DdlGrant { grantee: "PUBLIC".into(), privileges: "select".into(), grantable: false, column: None },
                DdlGrant {
                    grantee: "reader".into(),
                    privileges: "insert, select".into(),
                    grantable: true,
                    column: None,
                },
            ],
            triggers: vec![
                "CREATE TRIGGER t_audit AFTER INSERT ON public.t FOR EACH ROW EXECUTE FUNCTION audit()".into(),
            ],
        };
        assert_eq!(
            postgres_table_ddl(
                "public",
                "t",
                &cols,
                &[],
                &["CREATE INDEX t_note ON public.t USING btree (note)".into()],
                &DdlTableOptions::default(),
                &extras
            ),
            "create table \"public\".\"t\"\n(\n    \"id\" integer not null,\n    \"note\" text\n);\n\
             \ncomment on table \"public\".\"t\" is 'Orders';\n\
             \ncomment on column \"public\".\"t\".\"note\" is 'what''s this';\n\
             \nalter table \"public\".\"t\"\n    owner to \"app owner\";\n\
             \ngrant select on \"public\".\"t\" to public;\n\
             grant insert, select on \"public\".\"t\" to \"reader\" with grant option;\n\
             \nCREATE INDEX t_note ON public.t USING btree (note);\n\
             \nCREATE TRIGGER t_audit AFTER INSERT ON public.t FOR EACH ROW EXECUTE FUNCTION audit();\n"
        );
    }

    #[test]
    fn snowflake_quotes_names_and_reads_its_information_schema() {
        let driver = DbDriver::Snowflake;
        assert_eq!(quote_ident(driver, "My \"Table\""), "\"My \"\"Table\"\"\"");
        assert_eq!(quote_literal(driver, "it's a \\ path"), "'it''s a \\\\ path'");
        assert_eq!(qualified(driver, "PUBLIC", "ORDERS"), "\"PUBLIC\".\"ORDERS\"");
        assert_eq!(current_schema(driver), Some("SELECT CURRENT_SCHEMA()"));
        assert_eq!(use_schema(driver, "Sales"), Some("USE SCHEMA \"Sales\"".into()));
        assert!(schemas(driver, true).contains("information_schema.schemata"));
        assert!(schemas(driver, false).contains("<> 'INFORMATION_SCHEMA'"));
        assert!(tables(driver, "PUBLIC").contains("table_schema = 'PUBLIC'"));
        let columns = columns(driver, "PUBLIC", "ORDERS");
        assert!(columns.contains("'NUMBER(' || numeric_precision"), "{columns}");
        assert!(columns.contains("table_name = 'ORDERS' ORDER BY ordinal_position"), "{columns}");
        assert!(completion_columns(driver, CompletionScope::All).contains("LIMIT 50000"));
        assert!(routines(driver, "PUBLIC").unwrap().contains("information_schema.procedures"));
        assert!(sequences(driver, "PUBLIC").unwrap().contains("information_schema.sequences"));
        assert_eq!(
            table_page(driver, "PUBLIC", "ORDERS", None, &[], 50, 25),
            "SELECT * FROM \"PUBLIC\".\"ORDERS\" LIMIT 26 OFFSET 50"
        );
        assert!(edit_statement(driver, "PUBLIC", "T", &DbRowEdit::Insert { values: vec![] }, &[]).is_err());
        assert_eq!(crate::conn::begin_statement(driver), "BEGIN");
        assert_eq!(crate::plan::explain_statement(driver, "select 1;"), "EXPLAIN USING TABULAR select 1");
    }

    #[test]
    fn completion_reads_the_default_schema_without_the_shared_cap() {
        // #6118: 5,000+ tables in one Oracle schema overflowed the shared cap, so tables
        // sorting last had no columns.
        let only = completion_columns(DbDriver::Oracle, CompletionScope::Only("APP's"));
        assert!(only.ends_with("AND c.owner = 'APP''s' ORDER BY c.owner, c.table_name, c.column_id"), "{only}");
        let rest = completion_columns(DbDriver::Oracle, CompletionScope::Except("APP"));
        assert!(rest.contains("AND c.owner <> 'APP' ORDER BY"), "{rest}");
        assert!(rest.ends_with(" FETCH FIRST 50000 ROWS ONLY"), "{rest}");
        let all = completion_columns(DbDriver::Oracle, CompletionScope::All);
        assert!(all.ends_with("'XS$NULL') ORDER BY c.owner, c.table_name, c.column_id FETCH FIRST 50000 ROWS ONLY"));
        for (driver, column) in [
            (DbDriver::Postgres, "n.nspname"),
            (DbDriver::Mysql, "c.table_schema"),
            (DbDriver::Clickhouse, "c.database"),
            (DbDriver::Snowflake, "c.table_schema"),
            (DbDriver::SqlServer, "c.TABLE_SCHEMA"),
            (DbDriver::Sqlite, "'main'"),
        ] {
            let only = completion_columns(driver, CompletionScope::Only("app"));
            assert!(only.contains(&format!(" AND {column} = 'app' ORDER BY ")), "{only}");
            assert!(!only.contains("LIMIT") && !only.contains("FETCH FIRST"), "{only}");
            let rest = completion_columns(driver, CompletionScope::Except("app"));
            assert!(rest.contains(&format!(" AND {column} <> 'app' ORDER BY ")), "{rest}");
            let capped = !matches!(driver, DbDriver::Sqlite | DbDriver::SqlServer);
            assert_eq!(rest.ends_with(" LIMIT 50000"), capped, "{rest}");
        }
    }

    #[test]
    fn postgres_catalog_queries_run_on_older_servers() {
        let pg = DbDriver::Postgres;
        // Neither LATERAL (9.3), WITH ORDINALITY (9.4) nor attidentity (10) in any metadata query:
        // openGauss / GaussDB parse 9.2's grammar and catalog. `prokind` (11) has its legacy rerun.
        let queries = [
            schemas(pg, false).to_owned(),
            schemas(pg, true).to_owned(),
            tables(pg, "s"),
            columns(pg, "s", "t"),
            indexes(pg, "s", Some("t")),
            completion_columns(pg, CompletionScope::All),
            foreign_keys(pg).to_owned(),
            table_foreign_keys(pg, "s", Some("t")),
            triggers(pg, "s", Some("t")),
            checks(pg, "s", Some("t")).unwrap(),
            routines(pg, "s").unwrap(),
            sequences(pg, "s").unwrap(),
        ];
        for q in queries {
            let upper = q.to_uppercase();
            assert!(!["LATERAL", "ORDINALITY", "ATTIDENTITY"].iter().any(|w| upper.contains(w)), "{q}");
        }
        assert_eq!(postgres_legacy(&completion_columns(pg, CompletionScope::All)), None);
        let routines = postgres_legacy(&routines(pg, "s").unwrap()).unwrap();
        assert!(!routines.contains("prokind") && routines.contains("NOT p.proisagg"));
        assert_eq!(postgres_legacy(&indexes(pg, "s", Some("t"))), None);
        let properties = postgres_legacy(&table_properties(pg, "s", "t").unwrap()).unwrap();
        assert!(!properties.contains("relam") && !properties.contains("partkeydef"), "{properties}");
    }
}
