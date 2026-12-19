// The JDBC driver lives in this process only. The parent owns its lifetime and sends
// credentials over stdin. Driver console output must never enter the reply stream.
package ai.openidea.jdbc;

import java.io.*;
import java.nio.charset.StandardCharsets;
import java.nio.file.FileAlreadyExistsException;
import java.nio.file.Files;
import java.nio.file.InvalidPathException;
import java.nio.file.NoSuchFileException;
import java.nio.file.Path;
import java.nio.file.attribute.BasicFileAttributes;
import java.sql.*;
import java.util.*;
import java.util.concurrent.*;
import java.util.concurrent.atomic.AtomicReference;

public final class OpenIdeaJdbc {
    static final int LIMIT = 16 * 1024 * 1024;
    static final String DUCKDB_CLASS = "org.duckdb.DuckDBDriver";
    private static final String DUCKDB_MEMORY = "jdbc:duckdb:";
    static final String DUCKLAKE_CATALOG = "openidea_lake";
    Connection connection;
    boolean catalogs;
    boolean namespaceKnown;

    static void text(DataOutputStream out, String value) throws IOException {
        // Leave room for the two flags and update count that terminate a result.
        int available = LIMIT - out.size() - Integer.BYTES - 2 - Long.BYTES;
        if (available < 0 || (value != null && value.length() > available))
            throw new IOException("JDBC result exceeds 16 MiB; select fewer or smaller values");
        if (value == null) { out.writeInt(-1); return; }
        ReplyBuffer.beforeEncoding(out, Integer.BYTES + 3 * value.length());
        byte[] data = value.getBytes(StandardCharsets.UTF_8);
        if (data.length > available) throw new IOException("JDBC result exceeds 16 MiB; select fewer or smaller values");
        out.writeInt(data.length);
        out.write(data);
    }

    static void header(DataOutputStream out, String... names) throws IOException {
        out.writeInt(names.length);
        for (String name : names) { text(out, name); text(out, "VARCHAR"); }
    }

    static void row(DataOutputStream out, String... cells) throws IOException {
        out.writeBoolean(true);
        for (String cell : cells) text(out, cell);
    }

    static void end(DataOutputStream out, boolean more, long affected) throws IOException {
        out.writeBoolean(false);
        out.writeBoolean(more);
        out.writeLong(affected);
    }

    private static class UnsupportedUrl extends SQLException {}

    private static class ReadOnlyUnavailable extends SQLException {
        ReadOnlyUnavailable(String message) { super(message); }
    }

    static void checkDuckDbReadOnly(String key, String value) throws ReadOnlyUnavailable {
        String option = key.trim();
        String setting = value.trim().toLowerCase(Locale.ROOT);
        if (("access_mode".equalsIgnoreCase(option) && !"read_only".equals(setting))
                || ("duckdb.read_only".equalsIgnoreCase(option)
                    && !Set.of("true", "1", "yes", "on").contains(setting))) {
            throw new ReadOnlyUnavailable("A DuckDB connection option conflicts with Read-only. Check access_mode and duckdb.read_only.");
        }
    }

    static Connection connect(List<String> a) throws Exception {
        String className = a.get(0), url = a.get(1);
        Driver driver = Class.forName(className).asSubclass(Driver.class).getConstructor().newInstance();
        var props = new Properties();
        for (int i = 5; i < a.size(); i += 2) props.setProperty(a.get(i), a.get(i+1));
        if (!a.get(2).isEmpty()) props.setProperty("user", a.get(2));
        if (!a.get(3).isEmpty()) props.setProperty("password", a.get(3));
        boolean readOnly = Boolean.parseBoolean(a.get(4));
        boolean duckDbReadOnly = readOnly && className.equals(DUCKDB_CLASS) && url.startsWith(DUCKDB_MEMORY);
        if (duckDbReadOnly) {
            // DuckDB fixes its access mode at open, and options in the URL take precedence.
            for (String key : props.stringPropertyNames()) checkDuckDbReadOnly(key, props.getProperty(key));
            String[] parts = url.split(";");
            for (int i = 1; i < parts.length; i++) {
                String[] option = parts[i].split("=", 2);
                if (option.length == 2) checkDuckDbReadOnly(option[0], option[1]);
            }
            props.setProperty("duckdb.read_only", "true");
        }
        Connection connection;
        try { connection = driver.connect(url, props); }
        catch (SQLException e) {
            if (!duckDbReadOnly) throw e;
            throw new ReadOnlyUnavailable("DuckDB could not open in Read-only. Choose an existing database file and check the connection options.");
        }
        if (connection == null) throw new UnsupportedUrl();
        if (readOnly && !duckDbReadOnly) {
            try { connection.setReadOnly(true); }
            catch (SQLException | UnsupportedOperationException e) {
                try { connection.close(); } catch (SQLException ignored) {}
                throw new ReadOnlyUnavailable("The JDBC driver rejected Read-only. Check the driver settings and database account privileges.");
            }
        }
        return connection;
    }

    @FunctionalInterface
    interface OpenConnection {
        Connection open(List<String> args) throws Exception;
    }

    private void open(List<String> args, DataOutputStream out, OpenConnection opener) throws Exception {
        Connection opened = opener.open(args);
        try {
            openMetadata(opened, out);
            connection = opened;
        } catch (Exception | LinkageError failure) {
            try { opened.close(); } catch (SQLException ignored) {}
            throw failure;
        }
    }

    void close() throws SQLException {
        if (connection != null) connection.close();
    }

    private static void openMetadata(Connection connection, DataOutputStream out) throws SQLException, IOException {
        var m = connection.getMetaData();
        header(out, "version", "quote");
        row(out, m.getDatabaseProductName() + " " + m.getDatabaseProductVersion(), m.getIdentifierQuoteString());
    }

    private static class DuckLakeUnavailable extends SQLException {
        DuckLakeUnavailable(String message) { super(message); }
    }

    private static Path absoluteLakePath(String value) throws DuckLakeUnavailable {
        try {
            Path path = Path.of(value);
            if (path.isAbsolute()) return path;
        } catch (InvalidPathException ignored) {}
        throw new DuckLakeUnavailable("DuckLake requires an absolute local path on the database host.");
    }

    private static BasicFileAttributes lakePathAttributes(Path path, String description) throws DuckLakeUnavailable {
        try {
            return Files.readAttributes(path, BasicFileAttributes.class);
        } catch (NoSuchFileException ignored) {
            throw new DuckLakeUnavailable("The DuckLake " + description + " does not exist on the database host.");
        } catch (IOException | SecurityException ignored) {
            throw new DuckLakeUnavailable("The DuckLake " + description + " could not be accessed on the database host. Check permissions.");
        }
    }

    private static String sqlLiteral(String value) {
        return "'" + value.replace("'", "''") + "'";
    }

    void openDuckLake(Work work, List<String> a, DataOutputStream out) throws Exception {
        if (a.size() != 8 || !a.get(0).equals(DUCKDB_CLASS) || !a.get(1).equals(DUCKDB_MEMORY)
                || !a.get(2).isEmpty() || !a.get(3).isEmpty())
            throw new DuckLakeUnavailable("DuckLake requires a standard DuckDB connection without JDBC overrides.");
        if (connection != null)
            throw new DuckLakeUnavailable("DuckLake requires a new JDBC session.");

        String mode = a.get(5), value = a.get(6), dataPath = a.get(7);
        boolean create = mode.equals("create"), secret = mode.equals("secret");
        boolean readOnly = !create;
        if (!create && !secret && !mode.equals("file"))
            throw new DuckLakeUnavailable("Choose to open a DuckLake file or secret, or create a new DuckLake.");
        if (!a.get(4).equals(Boolean.toString(readOnly)))
            throw new DuckLakeUnavailable("Existing DuckLake catalogs must be opened read-only, and creation uses a separate session.");
        if (create && !dataPath.isEmpty())
            throw new DuckLakeUnavailable("New DuckLake catalogs use their default data location.");

        Path catalog = null;
        if (secret) {
            if (!value.matches("[A-Za-z_][A-Za-z0-9_]*"))
                throw new DuckLakeUnavailable("Enter an existing DuckLake secret name using letters, digits or underscores.");
        } else {
            catalog = absoluteLakePath(value);
            if (!create && !lakePathAttributes(catalog, "catalog file").isRegularFile())
                throw new DuckLakeUnavailable("Choose a regular DuckLake catalog file on the database host.");
        }
        if (!dataPath.isEmpty() && !lakePathAttributes(absoluteLakePath(dataPath), "data directory").isDirectory())
            throw new DuckLakeUnavailable("Choose a DuckLake data directory on the database host.");

        Driver driver = Class.forName(DUCKDB_CLASS).asSubclass(Driver.class).getConstructor().newInstance();
        Connection session = driver.connect(DUCKDB_MEMORY, new Properties());
        if (session == null) throw new UnsupportedUrl();

        boolean directoryCreated = false;
        String recovery = " If the directory contains catalog.ducklake, try opening it. Otherwise choose a new directory.";
        String failure = "DuckLake could not load the official extension. Check the DuckDB version and extension access.";
        try {
            try (Statement st = session.createStatement()) {
                work.begin(st);
                st.execute("INSTALL ducklake FROM core");
                st.execute("LOAD ducklake");
                if (secret) {
                    failure = "DuckLake could not resolve the named secret on the database host.";
                    try (var lookup = session.prepareStatement(
                            "SELECT 1 FROM duckdb_secrets() WHERE name = ? AND type = 'ducklake'")) {
                        work.begin(lookup);
                        lookup.setString(1, value);
                        try (var matches = lookup.executeQuery()) {
                            if (!matches.next())
                                throw new DuckLakeUnavailable("The named DuckLake secret was not found on the database host.");
                        }
                    }
                    work.begin(st);
                }
                if (create) {
                    failure = "DuckLake could not create the new directory. Check its parent and permissions.";
                    try {
                        Files.createDirectory(catalog);
                    } catch (FileAlreadyExistsException ignored) {
                        throw new DuckLakeUnavailable("The DuckLake directory already exists." + recovery);
                    }
                    directoryCreated = true;
                    catalog = catalog.resolve("catalog.ducklake");
                    work.begin(st);
                }

                failure = create ? "DuckLake could not initialize the new catalog. Check the new directory."
                    : "DuckLake could not open the catalog read-only. Check its metadata and data access.";
                String location = secret ? value : catalog.toString();
                String options = create ? "CREATE_IF_NOT_EXISTS true" : "READ_ONLY, CREATE_IF_NOT_EXISTS false";
                if (!dataPath.isEmpty()) options += ", DATA_PATH " + sqlLiteral(dataPath) + ", OVERRIDE_DATA_PATH true";
                st.execute("ATTACH " + sqlLiteral("ducklake:" + location) + " AS " + DUCKLAKE_CATALOG
                    + " (" + options + ", AUTOMATIC_MIGRATION false)");
                st.execute("USE " + DUCKLAKE_CATALOG);
                try (var db = st.executeQuery("SELECT readonly FROM duckdb_databases() WHERE database_name = '"
                        + DUCKLAKE_CATALOG + "' AND database_name = current_database() AND type = 'ducklake'")) {
                    if (!db.next() || db.getBoolean(1) != readOnly) throw new DuckLakeUnavailable(failure);
                }
                work.begin(st);
            }
            openMetadata(session, out);
            // Only a read-only session is published for later requests.
            if (create) {
                failure = "DuckLake could not finish creating the catalog. Check the new directory.";
                session.close();
            } else {
                connection = session;
            }
        } catch (Exception | LinkageError e) {
            String message = work.isCancelled() ? (create ? "DuckLake creation cancelled." : "DuckLake connection cancelled.")
                : e instanceof DuckLakeUnavailable ? e.getMessage() : failure;
            if (directoryCreated) message += " The new directory was kept." + recovery;
            throw new DuckLakeUnavailable(message);
        } finally {
            if (connection != session) {
                try { session.close(); } catch (SQLException ignored) {}
            }
        }
    }

    static String pattern(DatabaseMetaData m, String literal) throws SQLException {
        String escape = m.getSearchStringEscape();
        if (escape == null || escape.isEmpty()) return literal;
        return literal.replace(escape, escape + escape).replace("%", escape + "%").replace("_", escape + "_");
    }

    void catalogs(DataOutputStream out) throws Exception {
        String current = connection.getCatalog();
        header(out, "catalog", "current");
        try (ResultSet rs = connection.getMetaData().getCatalogs()) {
            if (rs == null) return;
            int n = 0;
            while (rs.next() && n < 20000) {
                String name = rs.getString("TABLE_CAT");
                if (name == null || name.isEmpty()) continue;
                row(out, name, name.equals(current) ? "1" : "0");
                n++;
            }
        }
    }

    void schemas(String catalog, DataOutputStream out) throws Exception {
        var m = connection.getMetaData();
        header(out, "schema");
        Set<String> names = new TreeSet<>();
        try (ResultSet rs = catalog == null ? m.getSchemas() : m.getSchemas(catalog, "%")) {
            if (rs != null) while (rs.next() && names.size() < 20000) {
                if (catalog != null && !catalog.equals(rs.getString("TABLE_CATALOG"))) continue;
                String s = rs.getString("TABLE_SCHEM");
                if (s != null && !s.isEmpty()) names.add(s);
            }
        } catch (SQLFeatureNotSupportedException e) {
            if (catalog != null) throw e;
        }
        if (catalog == null) {
            catalogs = names.isEmpty();
            namespaceKnown = true;
            if (catalogs) {
                try (ResultSet rs = m.getCatalogs()) {
                    if (rs != null) while (rs.next() && names.size() < 20000) {
                        String s = rs.getString(1);
                        if (s != null && !s.isEmpty()) names.add(s);
                    }
                } catch (SQLFeatureNotSupportedException ignored) {}
            }
            if (names.isEmpty()) names.add("");
        }
        for (String s : names) row(out, s);
    }

    void discoverNamespace() throws Exception {
        if (!namespaceKnown) schemas(null, new DataOutputStream(OutputStream.nullOutputStream()));
    }

    void tableDdl(List<String> args, DataOutputStream out) throws Exception {
        discoverNamespace();
        String name = args.get(0);
        String catalog = catalogs && !name.isEmpty() ? name : connection.getCatalog();
        String schema = catalogs || name.isEmpty() ? null : name;
        String ddl = TableDdl.render(connection.getMetaData(), catalog, schema, args.get(1));
        header(out, "ddl");
        row(out, ddl);
    }

    static boolean inNamespace(ResultSet rs, String catalog, String schema) throws SQLException {
        return catalog == null
            || (catalog.equals(rs.getString("TABLE_CAT")) && schema.equals(rs.getString("TABLE_SCHEM")));
    }

    void metadata(String op, List<String> a, DataOutputStream out) throws Exception {
        int catalogIndex = op.equals("columns") ? 2 : 1;
        String scope = a.size() > catalogIndex ? a.get(catalogIndex) : null;
        if (scope == null) discoverNamespace();
        var m = connection.getMetaData();
        String name = a.get(0);
        String catalog = scope != null ? scope : catalogs && !name.isEmpty() ? name : connection.getCatalog();
        String schemaName = scope == null && (catalogs || name.isEmpty()) ? null : name;
        String schema = schemaName == null ? null : pattern(m, schemaName);
        if (op.equals("tables")) {
            header(out, "name", "kind", "comment");
            try (ResultSet rs = m.getTables(catalog, schema, "%", null)) {
                if (rs == null) return;
                int n = 0;
                while (rs.next() && n < 20000) {
                    if (!inNamespace(rs, scope, name)) continue;
                    String type = rs.getString("TABLE_TYPE");
                    if (type == null) type = ""; // Some drivers (Dameng) answer null for unknown types.
                    type = type.toLowerCase(Locale.ROOT);
                    if (!Set.of("table","base table","view","materialized view","system table","local temporary","foreign table").contains(type)) continue;
                    row(out, rs.getString("TABLE_NAME"), type, rs.getString("REMARKS"));
                    n++;
                }
            }
        } else if (op.equals("schemaColumns")) {
            // Every column of the namespace in one call (SQL completion), without primary keys.
            header(out, "table", "name", "type", "nullable", "default", "comment");
            try (ResultSet rs = m.getColumns(catalog, schema, "%", "%")) {
                if (rs == null) return;
                int n = 0;
                while (rs.next() && n < 100000) {
                    if (!inNamespace(rs, scope, name)) continue;
                    row(out, rs.getString("TABLE_NAME"), rs.getString("COLUMN_NAME"), rs.getString("TYPE_NAME"),
                        rs.getInt("NULLABLE") == 0 ? "0" : "1", rs.getString("COLUMN_DEF"), rs.getString("REMARKS"));
                    n++;
                }
            }
        } else {
            header(out, "name", "type", "nullable", "default", "primary", "comment");
            String table = a.get(1);
            Set<String> keys = new HashSet<>();
            try (ResultSet rs = m.getPrimaryKeys(catalog, schemaName, table)) {
                if (rs != null) while (rs.next()) {
                    if (inNamespace(rs, scope, name) && (scope == null || table.equals(rs.getString("TABLE_NAME")))) {
                        keys.add(rs.getString("COLUMN_NAME"));
                    }
                }
            } catch (SQLFeatureNotSupportedException ignored) {}
            try (ResultSet rs = m.getColumns(catalog, schema, pattern(m, table), "%")) {
                if (rs == null) return;
                int n = 0;
                while (rs.next() && n < 20000) {
                    if (!inNamespace(rs, scope, name) || !table.equals(rs.getString("TABLE_NAME"))) continue;
                    String col = rs.getString("COLUMN_NAME");
                    row(out, col, rs.getString("TYPE_NAME"), rs.getInt("NULLABLE") == 0 ? "0" : "1",
                        rs.getString("COLUMN_DEF"), keys.contains(col) ? "1" : "0", rs.getString("REMARKS"));
                    n++;
                }
            }
        }
    }

    void execute(Work work, List<String> a, DataOutputStream out, boolean tablePage) throws Exception {
        long skip = Long.parseLong(a.get(1));
        int limit = Integer.parseInt(a.get(2));
        try (Statement st = connection.createStatement()) {
            long window = skip + limit + 1;
            if (tablePage && window > 0 && window <= Integer.MAX_VALUE) {
                try { st.setMaxRows((int)window); } catch (SQLException | UnsupportedOperationException ignored) {}
            }
            work.begin(st);
            if (!st.execute(a.get(0))) {
                header(out);
                end(out, false, st.getUpdateCount());
                return;
            }
            try (ResultSet rs = st.getResultSet()) {
                var m = rs.getMetaData();
                int cols = m.getColumnCount();
                out.writeInt(cols);
                for (int c = 1; c <= cols; c++) { text(out, m.getColumnLabel(c)); text(out, m.getColumnTypeName(c)); }
                while (skip > 0) {
                    if (!rs.next()) { end(out, false, -1); return; }
                    skip--;
                }
                int n = 0;
                while (n < limit && rs.next()) {
                    out.writeBoolean(true);
                    for (int c = 1; c <= cols; c++) {
                        int t = m.getColumnType(c);
                        if (t == Types.BINARY || t == Types.VARBINARY || t == Types.LONGVARBINARY || t == Types.BLOB) {
                            byte[] b = rs.getBytes(c);
                            if (b != null && b.length > (LIMIT - out.size()) / 2) throw new IOException("JDBC binary value exceeds the result limit");
                            if (b != null) ReplyBuffer.beforeEncoding(out, Integer.BYTES + 2 + 2 * b.length);
                            text(out, b == null ? null : "0x" + HexFormat.of().formatHex(b));
                        } else {
                            text(out, rs.getString(c));
                        }
                    }
                    n++;
                }
                end(out, n == limit && rs.next(), -1);
            }
        }
    }

    // Only the query worker uses the connection. The reader may cancel its current statement.
    static final class Work {
        final long id;
        private Statement statement;
        private boolean cancelled;

        Work(long id) { this.id = id; }

        synchronized void begin(Statement st) throws SQLException {
            if (cancelled) throw new SQLException("Cancelled");
            statement = st;
        }

        synchronized boolean isCancelled() { return cancelled; }

        void cancel() {
            Statement st;
            synchronized (this) {
                cancelled = true;
                st = statement;
            }
            cancelStatement(st);
        }

        synchronized Statement requestCancel() {
            if (cancelled) return null;
            cancelled = true;
            return statement;
        }

        static void cancelStatement(Statement st) {
            if (st != null) {
                try { st.cancel(); } catch (SQLException | UnsupportedOperationException ignored) {}
            }
        }
    }

    static List<String> readFields(DataInputStream in, int count, int headerBytes) throws IOException {
        if (count < 1 || count > 8192) throw new IOException("Invalid JDBC field count");
        int remaining = LIMIT - headerBytes;
        var fields = new ArrayList<String>(count);
        for (int i = 0; i < count; i++) {
            remaining -= Integer.BYTES;
            int n = in.readInt();
            if (n < 0 || n > remaining) throw new IOException("Invalid JDBC request length");
            byte[] bytes = in.readNBytes(n);
            if (bytes.length != n) throw new EOFException();
            fields.add(new String(bytes, StandardCharsets.UTF_8));
            remaining -= n;
        }
        return fields;
    }

    ByteArrayOutputStream reply(Work work, List<String> a, OpenConnection opener) throws IOException {
        return reply(work, a, opener, new ByteArrayOutputStream());
    }

    ByteArrayOutputStream reply(Work work, List<String> a, OpenConnection opener,
                                ByteArrayOutputStream buffer) throws IOException {
        var reply = ReplyBuffer.writer(buffer);
        String op = a.remove(0);
        try {
            reply.writeBoolean(true);
            switch (op) {
                case "open" -> open(a, reply, opener);
                case "openDuckLake" -> openDuckLake(work, a, reply);
                case "catalogs" -> catalogs(reply);
                case "schemas" -> schemas(a.isEmpty() ? null : a.get(0), reply);
                case "tables", "columns", "schemaColumns" -> metadata(op, a, reply);
                case "tableDdl" -> tableDdl(a, reply);
                case "namespace" -> {
                    header(reply, "namespace");
                    String name = null;
                    try {
                        discoverNamespace();
                        name = catalogs ? connection.getCatalog() : connection.getSchema();
                    } catch (SQLException | AbstractMethodError ignored) {}
                    row(reply, name);
                }
                case "valid" -> {
                    // After a failed statement: whether the session survived (a dropped TCP
                    // connection leaves every later statement failing until the IDE reconnects).
                    header(reply, "valid");
                    boolean valid;
                    try {
                        valid = connection != null && !connection.isClosed() && connection.isValid(5);
                    } catch (AbstractMethodError | SQLFeatureNotSupportedException e) {
                        valid = true; // A pre-JDBC 4 driver cannot tell: keep the session.
                    } catch (SQLException e) {
                        valid = false;
                    }
                    row(reply, Boolean.toString(valid));
                }
                case "page" -> execute(work, a, reply, true);
                case "query" -> {
                    if (a.size() == 3 || a.get(3).isEmpty()) {
                        execute(work, a, reply, false);
                    } else {
                        discoverNamespace();
                        String previous = catalogs ? connection.getCatalog() : connection.getSchema();
                        String wanted = a.get(3);
                        if (Objects.equals(previous, wanted)) {
                            execute(work, a, reply, false);
                        } else {
                            try {
                                if (catalogs) connection.setCatalog(wanted); else connection.setSchema(wanted);
                                if (!Objects.equals(wanted, catalogs ? connection.getCatalog() : connection.getSchema()))
                                    throw new SQLException("The JDBC driver cannot switch to the selected schema");
                                execute(work, a, reply, false);
                            } finally {
                                try {
                                    if (catalogs) connection.setCatalog(previous); else connection.setSchema(previous);
                                } catch (SQLException restoreError) {
                                    connection.close();
                                    throw restoreError;
                                }
                            }
                        }
                    }
                }
                default -> throw new IOException("Unknown JDBC operation");
            }
            if (!op.equals("query") && !op.equals("page")) end(reply, false, -1);
        } catch (Exception | LinkageError e) {
            if (buffer instanceof ReplyBuffer bounded) bounded.reset();
            else buffer = new ByteArrayOutputStream();
            reply = ReplyBuffer.writer(buffer);
            reply.writeBoolean(false);
            if ((e instanceof ClassNotFoundException || e instanceof NoClassDefFoundError)
                    && e.getMessage() != null && e.getMessage().matches("[A-Za-z0-9_.$/]+")) {
                text(reply, "JDBC class " + e.getMessage() + " was not found. Check the driver class and include its dependency JARs.");
            } else if (e instanceof ReadOnlyUnavailable || e instanceof DuckLakeUnavailable) {
                text(reply, e.getMessage());
            } else if (e instanceof UnsupportedUrl) {
                text(reply, "The selected JDBC driver does not accept this URL");
            } else if (op.equals("open") || op.equals("openDuckLake")) {
                // Login exceptions may contain properties or credentials embedded in a vendor URL.
                String state = e instanceof SQLException ? ((SQLException)e).getSQLState() : null;
                text(reply, "JDBC connection failed (" + e.getClass().getSimpleName()
                    + (state == null ? "" : ", SQLState " + state) + "). Check driver files, class, URL and credentials.");
            } else {
                text(reply, e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage());
            }
        }
        return buffer;
    }

    static void send(DataOutputStream output, ByteArrayOutputStream reply) throws IOException {
        synchronized (output) {
            output.writeInt(reply == null ? 0 : reply.size());
            if (reply != null) reply.writeTo(output);
            output.flush();
        }
    }

    void run(DataInputStream input, DataOutputStream output) throws IOException {
        var active = new AtomicReference<Work>();
        var worker = Executors.newSingleThreadExecutor(r -> {
            var thread = new Thread(r, "jdbc-session");
            thread.setDaemon(true);
            return thread;
        });
        try {
            for (;;) {
                long id;
                try { id = input.readLong(); } catch (EOFException eof) { return; }
                int count = input.readInt();
                if (count == 0) {
                    var work = active.get();
                    if (work != null && work.id == id) work.cancel();
                    send(output, null); // Acknowledge even a cancel that raced with a completed request.
                    continue;
                }
                var fields = readFields(input, count, Long.BYTES + Integer.BYTES);
                var work = new Work(id);
                if (!active.compareAndSet(null, work)) throw new IOException("Overlapping JDBC requests");
                worker.execute(() -> {
                    try {
                        var result = reply(work, fields, OpenIdeaJdbc::connect);
                        active.compareAndSet(work, null);
                        send(output, result);
                    } catch (Throwable fatal) {
                        // Without a complete frame the parent must discard this session.
                        Runtime.getRuntime().halt(1);
                    }
                });
            }
        } finally {
            worker.shutdownNow();
        }
    }

    public static void main(String[] args) throws Exception {
        var input = new DataInputStream(new BufferedInputStream(System.in));
        boolean multiplex = args.length == 1 && args[0].equals("--multiplex");
        // PrintStream swallows broken pipe errors. The multiplexed writer needs
        // the failure so it can close all peers and terminate the transport.
        OutputStream wire = multiplex ? new FileOutputStream(FileDescriptor.out) : System.out;
        var output = new DataOutputStream(new BufferedOutputStream(wire));
        System.setOut(System.err);
        if (multiplex) {
            new MultiplexBridge(input, output).run();
            return;
        }
        var bridge = new OpenIdeaJdbc();
        try { bridge.run(input, output); }
        finally { bridge.close(); }
    }
}
