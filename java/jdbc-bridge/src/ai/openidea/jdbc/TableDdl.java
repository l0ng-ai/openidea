package ai.openidea.jdbc;

import java.sql.*;
import java.util.*;

/** Reconstructs table DDL from the metadata exposed by a custom JDBC driver. */
final class TableDdl {
    private record Table(String catalog, String schema, String name, String kind) {
        String namespace() {
            return schema != null && !schema.isEmpty() ? schema : catalog;
        }
    }

    private record PrimaryKey(String name, SortedMap<Integer, String> columns) {}
    private record IndexColumn(String name, String direction) {}
    private record Index(String name, boolean unique, String condition, SortedMap<Integer, IndexColumn> columns) {}
    private record ForeignColumn(String local, String referenced) {}
    private record ForeignKey(String name, Table target, int update, int delete, SortedMap<Integer, ForeignColumn> columns) {}

    @FunctionalInterface
    private interface Metadata<T> {
        T read() throws SQLException;
    }

    private static <T> T read(String part, Metadata<T> operation) throws SQLException {
        try {
            return operation.read();
        } catch (AbstractMethodError | UnsupportedOperationException e) {
            throw new SQLFeatureNotSupportedException("The JDBC driver does not support reading " + part, e);
        } catch (SQLException e) {
            String state = e.getSQLState();
            String cause = e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage();
            String prefix;
            if (e instanceof SQLFeatureNotSupportedException || (state != null && state.startsWith("0A"))
                    || "HYC00".equals(state)) {
                prefix = "The JDBC driver does not support reading ";
            } else if (e instanceof SQLInvalidAuthorizationSpecException || "42501".equals(state)
                    || (state != null && state.startsWith("28"))) {
                prefix = "Permission denied while reading ";
            } else {
                prefix = "JDBC metadata query failed while reading ";
            }
            throw new SQLException(prefix + part + (state == null ? "" : " (SQLState " + state + ")") + ": " + cause,
                    state, e.getErrorCode(), e);
        }
    }

    static String render(DatabaseMetaData meta, String catalog, String schema, String table) throws SQLException {
        Table target = read("table identity", () -> findTable(meta, catalog, schema, table));
        if (target == null) {
            throw new SQLException("The JDBC driver returned no metadata for " + (schema == null ? "" : schema + ".") + table);
        }
        String kind = Objects.toString(target.kind(), "unknown").toUpperCase(Locale.ROOT);
        if (!Set.of("TABLE", "BASE TABLE").contains(kind)) {
            throw new SQLFeatureNotSupportedException("JDBC metadata cannot reconstruct a " + target.kind() + " definition");
        }
        String quote = read("identifier quoting", meta::getIdentifierQuoteString);
        var ddl = new TableDdl(meta, quote == null ? "" : quote.trim());
        return ddl.renderTable(target);
    }

    private final DatabaseMetaData meta;
    private final String quote;

    private TableDdl(DatabaseMetaData meta, String quote) {
        this.meta = meta;
        this.quote = quote;
    }

    private static Table findTable(DatabaseMetaData meta, String catalog, String schema, String table) throws SQLException {
        try (var rows = meta.getTables(catalog, schema == null ? null : OpenIdeaJdbc.pattern(meta, schema),
                OpenIdeaJdbc.pattern(meta, table), null)) {
            if (rows == null) return null;
            while (rows.next()) {
                String actualCatalog = rows.getString("TABLE_CAT");
                String actualSchema = rows.getString("TABLE_SCHEM");
                if (table.equals(rows.getString("TABLE_NAME")) && (schema == null || schema.equals(actualSchema))
                        && (catalog == null || actualCatalog == null || catalog.equals(actualCatalog))) {
                    return new Table(actualCatalog, actualSchema, table, rows.getString("TABLE_TYPE"));
                }
            }
        }
        return null;
    }

    private String identifier(String value) throws SQLException {
        if (value == null || value.isEmpty()) throw new SQLException("JDBC metadata omitted an identifier");
        if (quote.isEmpty()) {
            if (!value.matches("[A-Za-z_][A-Za-z0-9_]*")) {
                throw new SQLFeatureNotSupportedException("The JDBC driver does not provide quoting for identifier " + value);
            }
            return value;
        }
        String end = quote.equals("[") ? "]" : quote;
        return quote + value.replace(end, end + end) + end;
    }

    private String qualified(Table table) throws SQLException {
        String namespace = table.namespace();
        return (namespace == null || namespace.isEmpty() ? "" : identifier(namespace) + ".") + identifier(table.name());
    }

    private String identifiers(Collection<String> names) throws SQLException {
        var quoted = new ArrayList<String>(names.size());
        for (String name : names) quoted.add(identifier(name));
        return String.join(", ", quoted);
    }

    private String constraint(String name) throws SQLException {
        return name == null || name.isBlank() ? "" : "CONSTRAINT " + identifier(name) + " ";
    }

    private String renderTable(Table table) throws SQLException {
        var fields = read("columns", () -> columns(table));
        if (fields.isEmpty()) throw new SQLException("The JDBC driver returned no columns for " + qualified(table));
        PrimaryKey primary = read("primary keys", () -> primaryKey(table));
        if (!primary.columns().isEmpty()) {
            fields.add(constraint(primary.name()) + "PRIMARY KEY (" + identifiers(primary.columns().values()) + ")");
        }
        String tableName = qualified(table);
        var text = new StringBuilder("CREATE TABLE ").append(tableName).append(" (\n    ")
                .append(String.join(",\n    ", fields)).append("\n);\n");
        for (Index index : read("indexes", () -> indexes(table))) {
            var columns = index.columns().values();
            if (index.name().equals(primary.name())
                    || (index.unique() && (index.condition() == null || index.condition().isBlank())
                        && columns.stream().noneMatch(c -> "D".equals(c.direction()))
                        && columns.stream().map(IndexColumn::name).toList().equals(new ArrayList<>(primary.columns().values())))) {
                continue;
            }
            var terms = new ArrayList<String>();
            for (IndexColumn column : columns) {
                terms.add(identifier(column.name()) + ("D".equals(column.direction()) ? " DESC" : ""));
            }
            text.append("\nCREATE ").append(index.unique() ? "UNIQUE " : "").append("INDEX ")
                    .append(identifier(index.name())).append(" ON ").append(tableName)
                    .append(" (").append(String.join(", ", terms)).append(")");
            if (index.condition() != null && !index.condition().isBlank()) text.append(" WHERE ").append(index.condition());
            text.append(";\n");
        }
        // Constraints can reuse indexes created above rather than automatically creating duplicates.
        for (ForeignKey key : read("foreign keys", () -> foreignKeys(table))) {
            var columns = key.columns().values();
            text.append("\nALTER TABLE ").append(tableName).append(" ADD ").append(constraint(key.name()))
                    .append("FOREIGN KEY (").append(identifiers(columns.stream().map(ForeignColumn::local).toList()))
                    .append(") REFERENCES ").append(qualified(key.target())).append(" (")
                    .append(identifiers(columns.stream().map(ForeignColumn::referenced).toList())).append(")")
                    .append(action("UPDATE", key.update())).append(action("DELETE", key.delete())).append(";\n");
        }
        return text.toString();
    }

    private ArrayList<String> columns(Table table) throws SQLException {
        var columns = new TreeMap<Integer, String>();
        String schema = table.schema() == null ? null : OpenIdeaJdbc.pattern(meta, table.schema());
        try (var rows = meta.getColumns(table.catalog(), schema, OpenIdeaJdbc.pattern(meta, table.name()), "%")) {
            if (rows != null) while (rows.next()) {
                if (!table.name().equals(rows.getString("TABLE_NAME"))
                        || !Objects.equals(table.schema(), rows.getString("TABLE_SCHEM"))) continue;
                String name = identifier(rows.getString("COLUMN_NAME"));
                String type = columnType(rows);
                String value = rows.getString("COLUMN_DEF");
                String nullable = rows.getInt("NULLABLE") == DatabaseMetaData.columnNoNulls ? " NOT NULL" : "";
                columns.put(rows.getInt("ORDINAL_POSITION"), name + " " + type
                        + (value == null ? "" : " DEFAULT " + value) + nullable);
            }
        }
        return new ArrayList<>(columns.values());
    }

    private static String columnType(ResultSet row) throws SQLException {
        String type = row.getString("TYPE_NAME");
        int size = row.getInt("COLUMN_SIZE");
        if (type == null || type.isBlank()) throw new SQLException("The JDBC driver did not return a column type name");
        if (size <= 0 || type.contains("(")) return type;
        return switch (row.getInt("DATA_TYPE")) {
            case Types.CHAR, Types.VARCHAR, Types.NCHAR, Types.NVARCHAR, Types.BINARY, Types.VARBINARY -> type + "(" + size + ")";
            case Types.NUMERIC, Types.DECIMAL -> {
                int scale = row.getInt("DECIMAL_DIGITS");
                yield type + "(" + size + (row.wasNull() ? "" : ", " + scale) + ")";
            }
            default -> type;
        };
    }

    private PrimaryKey primaryKey(Table table) throws SQLException {
        var columns = new TreeMap<Integer, String>();
        String name = null;
        try (var rows = meta.getPrimaryKeys(table.catalog(), table.schema(), table.name())) {
            if (rows != null) while (rows.next()) {
                name = rows.getString("PK_NAME");
                columns.put(rows.getInt("KEY_SEQ"), rows.getString("COLUMN_NAME"));
            }
        }
        return new PrimaryKey(name, columns);
    }

    private Collection<Index> indexes(Table table) throws SQLException {
        var indexes = new LinkedHashMap<String, Index>();
        try (var rows = meta.getIndexInfo(table.catalog(), table.schema(), table.name(), false, true)) {
            if (rows != null) while (rows.next()) {
                if (rows.getInt("TYPE") == DatabaseMetaData.tableIndexStatistic) continue;
                String indexName = rows.getString("INDEX_NAME");
                String column = rows.getString("COLUMN_NAME");
                if (indexName == null || column == null) {
                    throw new SQLFeatureNotSupportedException("The JDBC driver did not expose the name or columns of an index");
                }
                Index index = indexes.get(indexName);
                if (index == null) {
                    index = new Index(indexName, !rows.getBoolean("NON_UNIQUE"), rows.getString("FILTER_CONDITION"), new TreeMap<>());
                    indexes.put(indexName, index);
                }
                index.columns().put(rows.getInt("ORDINAL_POSITION"), new IndexColumn(column, rows.getString("ASC_OR_DESC")));
            }
        }
        return indexes.values();
    }

    private Collection<ForeignKey> foreignKeys(Table table) throws SQLException {
        var keys = new LinkedHashMap<String, ForeignKey>();
        var unnamed = new LinkedHashMap<Table, List<ForeignKey>>();
        try (var rows = meta.getImportedKeys(table.catalog(), table.schema(), table.name())) {
            if (rows != null) while (rows.next()) {
                String name = rows.getString("FK_NAME");
                var target = new Table(rows.getString("PKTABLE_CAT"), rows.getString("PKTABLE_SCHEM"),
                        rows.getString("PKTABLE_NAME"), "TABLE");
                int position = rows.getInt("KEY_SEQ");
                var key = new ForeignKey(name, target, rows.getInt("UPDATE_RULE"), rows.getInt("DELETE_RULE"), new TreeMap<>());
                if (name != null && !name.isBlank()) {
                    var existing = keys.putIfAbsent(name, key);
                    if (existing != null) key = existing;
                } else {
                    var candidates = unnamed.computeIfAbsent(target, ignored -> new ArrayList<>());
                    if (position == 1) candidates.add(key);
                    else {
                        if (candidates.size() != 1) {
                            throw new SQLFeatureNotSupportedException("The JDBC driver did not identify composite foreign keys");
                        }
                        key = candidates.get(0);
                    }
                }
                key.columns().put(position, new ForeignColumn(rows.getString("FKCOLUMN_NAME"), rows.getString("PKCOLUMN_NAME")));
            }
        }
        var result = new ArrayList<>(keys.values());
        unnamed.values().forEach(result::addAll);
        return result;
    }

    private static String action(String event, int rule) {
        return switch (rule) {
            case DatabaseMetaData.importedKeyCascade -> " ON " + event + " CASCADE";
            case DatabaseMetaData.importedKeyRestrict -> " ON " + event + " RESTRICT";
            case DatabaseMetaData.importedKeySetNull -> " ON " + event + " SET NULL";
            case DatabaseMetaData.importedKeySetDefault -> " ON " + event + " SET DEFAULT";
            default -> "";
        };
    }
}
