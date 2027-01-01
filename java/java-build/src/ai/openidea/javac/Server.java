package ai.openidea.javac;

import java.io.BufferedReader;
import java.io.File;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.io.OutputStreamWriter;
import java.io.PrintWriter;
import java.io.StringWriter;
import java.io.Writer;
import java.lang.reflect.Method;
import java.net.URI;
import java.nio.charset.Charset;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.TreeSet;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import javax.tools.Diagnostic;
import javax.tools.DiagnosticListener;
import javax.tools.FileObject;
import javax.tools.ForwardingFileObject;
import javax.tools.ForwardingJavaFileManager;
import javax.tools.JavaCompiler;
import javax.tools.JavaFileManager;
import javax.tools.JavaFileObject;
import javax.tools.StandardJavaFileManager;
import javax.tools.StandardLocation;
import javax.tools.ToolProvider;

/**
 * A resident javac for the IDE's Java build: one JVM per JDK, compiling independent requests
 * concurrently with the JDK's own compiler, in process, annotation processors included.
 *
 * <p>Protocol: one JSON object per line. Requests on stdin:
 * {@code {"id":1,"op":"compile","options":[...],"sources":[...],"encoding":"UTF-8"}},
 * {@code {"op":"cancel","id":1}}, {@code {"op":"exit"}}. Replies on stdout, all carrying the
 * request {@code id}: {@code diagnostic} (severity, path, 1-based line, UTF-16 column and end,
 * code, message), {@code output} (a class or resource file written, with the source it came
 * from), {@code generated} (a source an annotation processor wrote), {@code imports} (what one
 * source imports), {@code lookups} (what javac asked the class path for, see {@link Libraries}),
 * {@code output-text} (javac's own printed text), then one {@code done} (success, cancelled).
 * {@code {"op":"inspect"}} answers with one {@code libraries}, then {@code done}.
 */
public final class Server {
    private static final Object OUT_LOCK = new Object();
    private static PrintWriter out;

    public static void main(String[] args) throws IOException {
        out = new PrintWriter(new OutputStreamWriter(System.out, StandardCharsets.UTF_8), false);
        // Anything else printing to stdout would break the protocol.
        System.setOut(System.err);
        JavaCompiler compiler = ToolProvider.getSystemJavaCompiler();
        if (compiler == null) {
            send("{\"kind\":\"fatal\",\"message\":" + Json.quote("This Java runtime has no compiler (a JRE, not a JDK)") + "}");
            System.exit(2);
        }
        send("{\"kind\":\"ready\",\"version\":" + Json.quote(System.getProperty("java.version")) + "}");
        BufferedReader in = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
        final ConcurrentHashMap<Long, Request> active = new ConcurrentHashMap<>();
        final AtomicInteger workerIndex = new AtomicInteger(1);
        final ExecutorService pool = Executors.newFixedThreadPool(workerCount(), r -> {
            Thread t = new Thread(r, "javac-" + workerIndex.getAndIncrement());
            t.setDaemon(true);
            return t;
        });
        String line;
        while ((line = in.readLine()) != null) {
            if (line.trim().isEmpty()) continue;
            Map<String, Object> message;
            try {
                message = Json.parseObject(line);
            } catch (RuntimeException e) {
                send("{\"kind\":\"fatal\",\"message\":" + Json.quote("Bad request: " + e.getMessage()) + "}");
                continue;
            }
            String op = (String) message.get("op");
            if ("cancel".equals(op)) {
                long id = ((Number) message.get("id")).longValue();
                Request current = active.get(id);
                if (current != null) current.cancelled = true;
            } else if ("exit".equals(op)) {
                break;
            } else if ("compile".equals(op) || "inspect".equals(op)) {
                final boolean inspect = "inspect".equals(op);
                final Request request = Request.of(message);
                active.put(request.id, request);
                pool.execute(() -> {
                    try {
                        if (inspect) Libraries.inspect(compiler, request);
                        else compileWhenItFits(compiler, request);
                    } catch (Throwable t) {
                        StringWriter trace = new StringWriter();
                        t.printStackTrace(new PrintWriter(trace));
                        send("{\"id\":" + request.id + ",\"kind\":\"diagnostic\",\"severity\":\"error\",\"message\":"
                            + Json.quote("javac crashed: " + trace) + "}");
                        send("{\"id\":" + request.id + ",\"kind\":\"done\",\"success\":false,\"cancelled\":false}");
                    } finally {
                        active.remove(request.id);
                    }
                });
            }
        }
        // Requests already sent finish first; the host cancels the ones it no longer wants.
        pool.shutdown();
        try {
            pool.awaitTermination(30, TimeUnit.SECONDS);
        } catch (InterruptedException ignored) {
        }
        System.exit(0);
    }

    private static int workerCount() {
        String configured = System.getProperty("openidea.javac.threads");
        if (configured != null) {
            try {
                return Math.max(1, Integer.parseInt(configured.trim()));
            } catch (NumberFormatException ignored) {
            }
        }
        int cores = Runtime.getRuntime().availableProcessors();
        return Math.max(1, Math.min(8, (cores * 3) / 4));
    }

    static void send(String json) {
        synchronized (OUT_LOCK) {
            out.print(json);
            out.print('\n');
            out.flush();
        }
    }

    static final class Request {
        long id;
        List<String> options = new ArrayList<>();
        List<String> sources = new ArrayList<>();
        String encoding;
        /** {@code inspect}: the packages to fingerprint, and the class path entries to look in. */
        List<String> packages = new ArrayList<>();
        List<String> libraries = new ArrayList<>();
        volatile boolean cancelled;

        static Request of(Map<String, Object> message) {
            Request r = new Request();
            r.id = ((Number) message.get("id")).longValue();
            strings(message.get("options"), r.options);
            strings(message.get("sources"), r.sources);
            strings(message.get("packages"), r.packages);
            strings(message.get("libraries"), r.libraries);
            r.encoding = (String) message.get("encoding");
            return r;
        }

        @SuppressWarnings("unchecked")
        private static void strings(Object from, List<String> to) {
            if (from != null) for (Object o : (List<Object>) from) to.add((String) o);
        }
    }

    /** Thrown from the task listener to stop a cancelled compilation. */
    static final class Cancelled extends RuntimeException {
        private static final long serialVersionUID = 1L;

        Cancelled() {
            super("cancelled", null, false, false);
        }
    }

    private static final HeapGate HEAP = new HeapGate(Runtime.getRuntime().maxMemory());

    private static void compileWhenItFits(JavaCompiler compiler, Request request) throws Exception {
        long need = HeapGate.need(request.sources);
        boolean entered = HEAP.enter(need, () -> request.cancelled);
        try {
            // One cancelled while it waited answers so.
            compile(compiler, request);
        } finally {
            if (entered) HEAP.leave(need);
        }
    }

    private static void compile(JavaCompiler compiler, final Request request) throws IOException {
        final long id = request.id;
        if (request.cancelled) {
            send("{\"id\":" + id + ",\"kind\":\"done\",\"success\":false,\"cancelled\":true}");
            return;
        }
        Charset charset = request.encoding == null ? StandardCharsets.UTF_8 : Charset.forName(request.encoding);
        final int[] errors = {0};
        DiagnosticListener<JavaFileObject> diagnostics = d -> {
            if (d.getKind() == Diagnostic.Kind.ERROR) errors[0]++;
            send(diagnostic(id, d));
        };
        StandardJavaFileManager standard = compiler.getStandardFileManager(diagnostics, Locale.ROOT, charset);
        Recording manager = new Recording(standard, id);
        List<File> files = new ArrayList<>();
        for (String source : request.sources) files.add(new File(source));
        Iterable<? extends JavaFileObject> units = standard.getJavaFileObjectsFromFiles(files);
        StringWriter printed = new StringWriter();
        boolean success = false;
        boolean cancelled = false;
        Origins.Setup origins = null;
        try {
            JavaCompiler.CompilationTask task =
                compiler.getTask(printed, manager, diagnostics, request.options, null, units);
            listen(task, request);
            if (Origins.needed()) {
                origins = Origins.processors(request.options, manager);
                if (origins != null) task.setProcessors(origins.processors);
            }
            success = Boolean.TRUE.equals(task.call()) && errors[0] == 0;
        } catch (RuntimeException e) {
            if (isCancelled(e)) {
                cancelled = true;
            } else if (e instanceof IllegalArgumentException) {
                // An option javac doesn't know (a newer --release than this JDK has).
                send("{\"id\":" + id + ",\"kind\":\"diagnostic\",\"severity\":\"error\",\"message\":"
                    + Json.quote(e.getMessage()) + "}");
            } else {
                throw e;
            }
        } finally {
            try {
                if (origins != null) origins.close();
            } catch (IOException ignored) {
            }
            try {
                manager.close();
            } catch (IOException ignored) {
            }
        }
        send(manager.lookups(request.options));
        String text = printed.toString();
        if (!text.isEmpty()) send("{\"id\":" + id + ",\"kind\":\"output-text\",\"text\":" + Json.quote(text) + "}");
        send("{\"id\":" + id + ",\"kind\":\"done\",\"success\":" + success + ",\"cancelled\":" + cancelled + "}");
    }

    /**
     * Reports the imports of each parsed source, which javac leaves no trace of in the classes,
     * and stops the compilation at its next phase once {@code request} is cancelled, through
     * {@code com.sun.source.util.TaskListener} (reflectively: Java 8's {@code --release} API has no
     * {@code jdk.compiler}).
     */
    private static void listen(JavaCompiler.CompilationTask task, final Request request) {
        try {
            ClassLoader javac = task.getClass().getClassLoader();
            Class<?> listener = Class.forName("com.sun.source.util.TaskListener", false, javac);
            final Imports imports = new Imports(javac);
            Object proxy = java.lang.reflect.Proxy.newProxyInstance(listener.getClassLoader(), new Class<?>[] {listener},
                (self, method, args) -> {
                    if (method.getDeclaringClass() == Object.class) {
                        switch (method.getName()) {
                            case "hashCode": return System.identityHashCode(self);
                            case "equals": return self == args[0];
                            default: return "compilation listener";
                        }
                    }
                    if (request.cancelled) throw new Cancelled();
                    if (method.getName().equals("finished")) imports.report(request.id, args[0]);
                    return null;
                });
            // Through the exported type: javac's own class is out of reach since JDK 16.
            Class.forName("com.sun.source.util.JavacTask", false, javac).getMethod("addTaskListener", listener)
                .invoke(task, proxy);
        } catch (ReflectiveOperationException | RuntimeException e) {
            // Not javac's task: cancellation then waits for the compilation to end.
            System.err.println("No task listener: " + e);
        }
    }

    /** The imports of the sources javac parses, read through {@code com.sun.source}. */
    private static final class Imports {
        private final Method kind;
        private final Method unit;
        private final Method sourceFile;
        private final Method imports;
        private final Method isStatic;
        private final Method name;

        Imports(ClassLoader javac) throws ReflectiveOperationException {
            Class<?> event = Class.forName("com.sun.source.util.TaskEvent", false, javac);
            Class<?> unitTree = Class.forName("com.sun.source.tree.CompilationUnitTree", false, javac);
            Class<?> importTree = Class.forName("com.sun.source.tree.ImportTree", false, javac);
            kind = event.getMethod("getKind");
            unit = event.getMethod("getCompilationUnit");
            sourceFile = unitTree.getMethod("getSourceFile");
            imports = unitTree.getMethod("getImports");
            isStatic = importTree.getMethod("isStatic");
            name = importTree.getMethod("getQualifiedIdentifier");
        }

        /** The classes (or packages) named: {@code a.B} for {@code a.B}, {@code a.B.*} and static {@code a.B.c}. */
        void report(long id, Object event) throws ReflectiveOperationException {
            if (!kind.invoke(event).toString().equals("PARSE")) return;
            Object tree = unit.invoke(event);
            if (tree == null) return;
            StringBuilder names = new StringBuilder();
            for (Object each : (List<?>) imports.invoke(tree)) {
                String imported = name.invoke(each).toString();
                if ((Boolean) isStatic.invoke(each) || imported.endsWith(".*")) {
                    int dot = imported.lastIndexOf('.');
                    if (dot > 0) imported = imported.substring(0, dot);
                }
                names.append(names.length() == 0 ? "" : ",").append(Json.quote(imported));
            }
            if (names.length() == 0) return;
            String source = path(((FileObject) sourceFile.invoke(tree)).toUri());
            send("{\"id\":" + id + ",\"kind\":\"imports\",\"path\":" + Json.quote(source) + ",\"names\":[" + names + "]}");
        }
    }

    private static boolean isCancelled(Throwable e) {
        for (Throwable t = e; t != null; t = t.getCause()) if (t instanceof Cancelled) return true;
        return false;
    }

    private static String diagnostic(long id, Diagnostic<? extends JavaFileObject> d) {
        StringBuilder json = new StringBuilder("{\"id\":").append(id).append(",\"kind\":\"diagnostic\",\"severity\":");
        String severity;
        switch (d.getKind()) {
            case ERROR: severity = "error"; break;
            case WARNING:
            case MANDATORY_WARNING: severity = "warning"; break;
            default: severity = "info";
        }
        json.append(Json.quote(severity));
        JavaFileObject source = d.getSource();
        if (source != null) {
            json.append(",\"path\":").append(Json.quote(path(source.toUri())));
            long start = d.getStartPosition();
            long end = d.getEndPosition();
            int[] startCol = start >= 0 ? lineColumn(source, start) : null;
            int[] endCol = end >= 0 ? lineColumn(source, end) : null;
            if (startCol != null) json.append(",\"line\":").append(startCol[0]).append(",\"column\":").append(startCol[1]);
            else if (d.getLineNumber() > 0) json.append(",\"line\":").append(d.getLineNumber());
            if (endCol != null) json.append(",\"endLine\":").append(endCol[0]).append(",\"endColumn\":").append(endCol[1]);
        }
        if (d.getCode() != null) json.append(",\"code\":").append(Json.quote(d.getCode()));
        json.append(",\"message\":").append(Json.quote(d.getMessage(Locale.ROOT)));
        return json.append('}').toString();
    }

    /** 1-based line and 0-based UTF-16 column of a char offset (Java chars are UTF-16 units). */
    private static int[] lineColumn(JavaFileObject source, long offset) {
        CharSequence text;
        try {
            text = source.getCharContent(true);
        } catch (IOException | RuntimeException e) {
            return null;
        }
        if (offset > text.length()) return null;
        int line = 1;
        int lineStart = 0;
        for (int i = 0; i < offset; i++) {
            char c = text.charAt(i);
            if (c == '\n' || (c == '\r' && (i + 1 >= text.length() || text.charAt(i + 1) != '\n'))) {
                line++;
                lineStart = i + 1;
            }
        }
        return new int[] {line, (int) offset - lineStart};
    }

    static String path(URI uri) {
        if ("file".equals(uri.getScheme())) return new File(uri).getPath();
        return uri.toString();
    }

    /** Reports every file the compiler writes and the source it came from. */
    static final class Recording extends ForwardingJavaFileManager<JavaFileManager> {
        private final long id;
        /** The packages javac listed on the class path. */
        private final Set<String> listed = ConcurrentHashMap.newKeySet();
        /** Something read the class path other than by listing a package. */
        private volatile boolean opaque;
        /** The class path was a class loader: javac looked for annotation processors in it. */
        private volatile boolean loaded;
        private final StandardJavaFileManager standard;
        /** Set at the first listing: the options, with the class path, come after the constructor. */
        private PackageFolders folders;
        private boolean started;

        Recording(StandardJavaFileManager manager, long id) {
            super(manager);
            this.standard = manager;
            this.id = id;
        }

        @Override
        public Iterable<JavaFileObject> list(Location location, String packageName, Set<JavaFileObject.Kind> kinds,
                                             boolean recurse) throws IOException {
            if (location == StandardLocation.CLASS_PATH) {
                listed.add(packageName);
                if (recurse) opaque = true;
                PackageFolders folders = folders();
                if (folders != null && !recurse) return folders.list(packageName, kinds);
            }
            return super.list(location, packageName, kinds, recurse);
        }

        @Override
        public String inferBinaryName(Location location, JavaFileObject file) {
            if (file instanceof PackageFolders.ClassFile) return ((PackageFolders.ClassFile) file).binaryName;
            return super.inferBinaryName(location, file);
        }

        private synchronized PackageFolders folders() throws IOException {
            if (!started) folders = PackageFolders.of(standard);
            started = true;
            return folders;
        }

        @Override
        public ClassLoader getClassLoader(Location location) {
            if (location == StandardLocation.CLASS_PATH) loaded = true;
            return super.getClassLoader(location);
        }

        @Override
        public JavaFileObject getJavaFileForInput(Location location, String className, JavaFileObject.Kind kind)
            throws IOException {
            if (location == StandardLocation.CLASS_PATH) opaque = true;
            return super.getJavaFileForInput(location, className, kind);
        }

        @Override
        public FileObject getFileForInput(Location location, String packageName, String relativeName) throws IOException {
            if (location == StandardLocation.CLASS_PATH) opaque = true;
            return super.getFileForInput(location, packageName, relativeName);
        }

        /** The {@code lookups} reply: what the compilation depends on in the class path. */
        String lookups(List<String> options) {
            Set<String> packages = new TreeSet<>(listed);
            boolean unknown = opaque;
            if (loaded) {
                packages.add(Libraries.PROCESSORS);
                // Named processors and plugins are loaded from it without a service file.
                for (String option : options) unknown |= option.equals("-processor") || option.startsWith("-Xplugin");
            }
            StringBuilder json = new StringBuilder("{\"id\":").append(id).append(",\"kind\":\"lookups\",\"opaque\":")
                .append(unknown).append(",\"packages\":[");
            String separator = "";
            for (String name : packages) {
                json.append(separator).append(Json.quote(name));
                separator = ",";
            }
            return json.append("]}").toString();
        }

        @Override
        public JavaFileObject getJavaFileForOutput(Location location, String className, JavaFileObject.Kind kind,
                                                   FileObject sibling) throws IOException {
            JavaFileObject file = super.getJavaFileForOutput(location, className, kind, delegate(sibling));
            report(location, file, origin(sibling), kind == JavaFileObject.Kind.SOURCE);
            return file;
        }

        @Override
        public FileObject getFileForOutput(Location location, String packageName, String relativeName,
                                           FileObject sibling) throws IOException {
            FileObject file = super.getFileForOutput(location, packageName, relativeName, delegate(sibling));
            FileObject source = origin(sibling);
            // javac uses this lookup for Filer.getResource on an output location, too. Report
            // writes when Filer opens the result for output, retaining the origin from creation.
            return new WrittenResource(file, () -> report(location, file, source, location == StandardLocation.SOURCE_OUTPUT));
        }

        // Not @Override: compiled against Java 8, which lacks these methods. On JDK 18+ the
        // signature overrides ForwardingJavaFileManager's method, which javac calls instead of
        // the sibling-only methods above with every originating file.
        public JavaFileObject getJavaFileForOutputForOriginatingFiles(Location location, String className,
                JavaFileObject.Kind kind, FileObject... originatingFiles) throws IOException {
            JavaFileObject file = super.getJavaFileForOutput(location, className, kind,
                delegate(first(originatingFiles)));
            report(location, file, origin(originatingFiles), kind == JavaFileObject.Kind.SOURCE);
            return file;
        }

        public FileObject getFileForOutputForOriginatingFiles(Location location, String packageName,
                String relativeName, FileObject... originatingFiles) throws IOException {
            FileObject file = super.getFileForOutput(location, packageName, relativeName,
                delegate(first(originatingFiles)));
            FileObject source = origin(originatingFiles);
            return new WrittenResource(file, () -> report(location, file, source, location == StandardLocation.SOURCE_OUTPUT));
        }

        private static FileObject first(FileObject[] files) {
            return files != null && files.length > 0 ? files[0] : null;
        }

        @Override
        public boolean isSameFile(FileObject a, FileObject b) {
            if (a instanceof PackageFolders.ClassFile || b instanceof PackageFolders.ClassFile) return a.equals(b);
            return super.isSameFile(delegate(a), delegate(b));
        }

        private static FileObject delegate(FileObject file) {
            return file instanceof WrittenResource ? ((WrittenResource) file).delegate() : file;
        }

        private static FileObject origin(FileObject sibling) {
            // javac before 18 passes no sibling for an annotation processor's generated output.
            Origins.Creating creating = Origins.CURRENT.get();
            return creating != null ? creating.source : sibling;
        }

        private static FileObject origin(FileObject[] originatingFiles) {
            Origins.Creating creating = Origins.CURRENT.get();
            return creating != null ? creating.source : Origins.single(originatingFiles);
        }

        private void report(Location location, FileObject file, FileObject source, boolean generatedSource) {
            String written = path(file.toUri());
            if (folders != null) folders.written(new File(written));
            StringBuilder json = new StringBuilder("{\"id\":").append(id).append(",\"kind\":")
                .append(Json.quote(generatedSource ? "generated" : "output"))
                .append(",\"path\":").append(Json.quote(written));
            if (source != null && source.toUri().getScheme() != null)
                json.append(",\"source\":").append(Json.quote(path(source.toUri())));
            json.append(",\"location\":").append(Json.quote(location.getName()));
            send(json.append('}').toString());
        }
    }

    private static final class WrittenResource extends ForwardingFileObject<FileObject> {
        private final Runnable openedForWrite;

        WrittenResource(FileObject delegate, Runnable openedForWrite) {
            super(delegate);
            this.openedForWrite = openedForWrite;
        }

        FileObject delegate() {
            return fileObject;
        }

        @Override
        public OutputStream openOutputStream() throws IOException {
            OutputStream output = super.openOutputStream();
            openedForWrite.run();
            return output;
        }

        @Override
        public Writer openWriter() throws IOException {
            Writer writer = super.openWriter();
            openedForWrite.run();
            return writer;
        }
    }

    /** Just enough JSON for the protocol: objects, arrays, strings, numbers, booleans, null. */
    static final class Json {
        private final String text;
        private int at;

        private Json(String text) {
            this.text = text;
        }

        @SuppressWarnings("unchecked")
        static Map<String, Object> parseObject(String text) {
            Json json = new Json(text);
            Object value = json.value();
            json.space();
            if (!(value instanceof Map) || json.at != text.length()) throw new IllegalArgumentException("not one JSON object");
            return (Map<String, Object>) value;
        }

        static String quote(String s) {
            if (s == null) return "null";
            StringBuilder b = new StringBuilder(s.length() + 2).append('"');
            for (int i = 0; i < s.length(); i++) {
                char c = s.charAt(i);
                switch (c) {
                    case '"': b.append("\\\""); break;
                    case '\\': b.append("\\\\"); break;
                    case '\n': b.append("\\n"); break;
                    case '\r': b.append("\\r"); break;
                    case '\t': b.append("\\t"); break;
                    default:
                        if (c < 0x20) b.append(String.format("\\u%04x", (int) c));
                        else b.append(c);
                }
            }
            return b.append('"').toString();
        }

        private void space() {
            while (at < text.length() && Character.isWhitespace(text.charAt(at))) at++;
        }

        private char peek() {
            space();
            if (at >= text.length()) throw new IllegalArgumentException("unexpected end");
            return text.charAt(at);
        }

        private void expect(char c) {
            if (peek() != c) throw new IllegalArgumentException("expected '" + c + "' at " + at);
            at++;
        }

        private Object value() {
            char c = peek();
            if (c == '{') {
                at++;
                Map<String, Object> map = new java.util.LinkedHashMap<>();
                if (peek() == '}') {
                    at++;
                    return map;
                }
                while (true) {
                    String key = string();
                    expect(':');
                    map.put(key, value());
                    if (peek() == ',') {
                        at++;
                        continue;
                    }
                    expect('}');
                    return map;
                }
            }
            if (c == '[') {
                at++;
                List<Object> list = new ArrayList<>();
                if (peek() == ']') {
                    at++;
                    return list;
                }
                while (true) {
                    list.add(value());
                    if (peek() == ',') {
                        at++;
                        continue;
                    }
                    expect(']');
                    return list;
                }
            }
            if (c == '"') return string();
            if (text.startsWith("true", at)) {
                at += 4;
                return Boolean.TRUE;
            }
            if (text.startsWith("false", at)) {
                at += 5;
                return Boolean.FALSE;
            }
            if (text.startsWith("null", at)) {
                at += 4;
                return null;
            }
            int start = at;
            while (at < text.length() && "+-0123456789.eE".indexOf(text.charAt(at)) >= 0) at++;
            if (start == at) throw new IllegalArgumentException("unexpected '" + c + "' at " + at);
            String number = text.substring(start, at);
            return number.contains(".") || number.contains("e") || number.contains("E")
                ? (Object) Double.parseDouble(number) : (Object) Long.parseLong(number);
        }

        private String string() {
            expect('"');
            StringBuilder b = new StringBuilder();
            while (true) {
                if (at >= text.length()) throw new IllegalArgumentException("unterminated string");
                char c = text.charAt(at++);
                if (c == '"') return b.toString();
                if (c != '\\') {
                    b.append(c);
                    continue;
                }
                char e = text.charAt(at++);
                switch (e) {
                    case 'n': b.append('\n'); break;
                    case 'r': b.append('\r'); break;
                    case 't': b.append('\t'); break;
                    case 'b': b.append('\b'); break;
                    case 'f': b.append('\f'); break;
                    case 'u':
                        b.append((char) Integer.parseInt(text.substring(at, at + 4), 16));
                        at += 4;
                        break;
                    default: b.append(e);
                }
            }
        }
    }

    private Server() {
    }
}
