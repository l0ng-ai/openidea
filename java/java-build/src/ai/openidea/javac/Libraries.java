package ai.openidea.javac;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.lang.ref.SoftReference;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.attribute.BasicFileAttributes;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Enumeration;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.TreeMap;
import java.util.concurrent.ConcurrentHashMap;
import java.util.jar.Attributes;
import java.util.jar.Manifest;
import java.util.zip.ZipEntry;
import java.util.zip.ZipFile;
import javax.tools.JavaCompiler;
import javax.tools.StandardJavaFileManager;
import javax.tools.StandardLocation;

/**
 * What the libraries of a class path answer to the packages a compilation asked for.
 *
 * <p>javac sees the class path only through its file manager: it lists packages and reads
 * classes from those lists. When every package a compilation listed holds the same classes on
 * another class path, compiling again gives the same result, however the jars differ elsewhere.
 * The {@code inspect} request fingerprints packages so the IDE can compare the two.
 */
final class Libraries {
    /** Stands for the annotation processors and plugins javac discovers on the class path. */
    static final String PROCESSORS = "META-INF/services";

    private static final String PROCESSOR_SERVICE = "META-INF/services/javax.annotation.processing.Processor";
    private static final String VERSIONS = "META-INF/versions/";
    /** javac 10 and later start the plugins that ask for it without an option. */
    private static final String PLUGIN_SERVICE = "META-INF/services/com.sun.source.util.Plugin";
    /** Discovered processors and plugins, and the services that change what they do. */
    private static final String[] SERVICES = {
        PROCESSOR_SERVICE,
        PLUGIN_SERVICE,
        "META-INF/services/lombok.javac.JavacAnnotationHandler",
        "META-INF/services/lombok.javac.JavacASTVisitor",
    };
    /** MapStruct's extension points, which it loads from the class path. */
    private static final String MAPSTRUCT_SERVICES = "org.mapstruct.ap.";
    /** The one library MapStruct loads when it is there: to check date formats. */
    private static final String MAPSTRUCT_LOADS = "org.joda.time.format";
    /** Processors and extensions of them that need no other library of the class path to run. */
    private static final String[] SELF_CONTAINED = {
        "lombok.",
        "org.mapstruct.ap.",
        "org.springframework.boot.configurationprocessor.",
        "org.springframework.boot.autoconfigureprocessor.",
    };

    private static final Map<File, SoftReference<Jar>> JARS = new ConcurrentHashMap<>();

    private Libraries() {
    }

    /** Answers {@code inspect}: package to fingerprint, without the packages that have no certain one. */
    static void inspect(JavaCompiler compiler, Server.Request request) throws IOException {
        StringBuilder json = new StringBuilder("{\"id\":").append(request.id)
            .append(",\"kind\":\"libraries\",\"packages\":{");
        try {
            ClassPath classPath = new ClassPath(compiler, request);
            String separator = "";
            for (String name : request.packages) {
                if (request.cancelled) break;
                String fingerprint = name.equals(PROCESSORS) ? classPath.processors() : classPath.fingerprint(name);
                if (fingerprint == null) continue;
                json.append(separator).append(Server.Json.quote(name)).append(':').append(Server.Json.quote(fingerprint));
                separator = ",";
            }
        } catch (IOException | IllegalArgumentException e) {
            // A library that can't be read: nothing is certain.
            json.setLength(json.indexOf("\"packages\":{") + "\"packages\":{".length());
        }
        Server.send(json.append("}}").toString());
        Server.send("{\"id\":" + request.id + ",\"kind\":\"done\",\"success\":true,\"cancelled\":" + request.cancelled + "}");
    }

    private static final class ClassPath {
        /** The entries javac searches, in order: a jar's index, or null for a folder. */
        private final Map<File, Jar> entries = new java.util.LinkedHashMap<>();
        /** The folders the IDE compiles into. */
        private final Set<File> outputs = new HashSet<>();
        private int release;

        ClassPath(JavaCompiler compiler, Server.Request request) throws IOException {
            Set<File> libraries = new HashSet<>();
            for (String library : request.libraries) libraries.add(new File(library));
            List<File> named = new ArrayList<>();
            int at = request.options.indexOf("-classpath");
            for (String entry : request.options.get(at + 1).split(File.pathSeparator)) {
                if (entry.isEmpty()) continue;
                File file = new File(entry);
                named.add(file);
                if (!libraries.contains(file)) outputs.add(file);
            }
            try (StandardJavaFileManager manager = compiler.getStandardFileManager(null, Locale.ROOT, StandardCharsets.UTF_8)) {
                // javac's own search path: with the jars that manifests add, without repeated entries.
                manager.setLocation(StandardLocation.CLASS_PATH, named);
                for (File file : manager.getLocation(StandardLocation.CLASS_PATH)) {
                    if (file.isDirectory()) entries.put(file, null);
                    else if (file.isFile()) entries.put(file, Jar.of(file));
                }
                // JDK 8 doesn't know multi-release jars.
                if (manager.isSupportedOption("--multi-release") > 0) release = target(request.options);
            }
        }

        /** The release whose classes javac takes from multi-release jars. */
        private static int target(List<String> options) {
            String release = System.getProperty("java.specification.version");
            for (String option : new String[] {"-target", "--target", "--release"}) {
                int at = options.lastIndexOf(option);
                if (at >= 0 && at + 1 < options.size()) release = options.get(at + 1);
                for (String each : options) if (each.startsWith(option + "=")) release = each.substring(option.length() + 1);
            }
            return Integer.parseInt(release.trim().replaceFirst("^1\\.", ""));
        }

        /**
         * The library classes of a package as javac sees them: the first of each name on the class
         * path. The IDE follows the classes it compiles by itself; here they only count where one
         * hides a library's class.
         */
        String fingerprint(String name) throws IOException {
            Map<String, String> first = new TreeMap<>();
            Set<String> inLibraries = new HashSet<>();
            for (Map.Entry<File, Jar> entry : entries.entrySet()) {
                boolean output = outputs.contains(entry.getKey());
                Map<String, String> classes = entry.getValue() != null
                    ? entry.getValue().classes(name, release)
                    : folder(new File(entry.getKey(), name.replace('.', '/')), output);
                if (!output) inLibraries.addAll(classes.keySet());
                for (Map.Entry<String, String> found : classes.entrySet()) first.putIfAbsent(found.getKey(), found.getValue());
            }
            first.keySet().retainAll(inLibraries);
            return hash(first.toString().getBytes(StandardCharsets.UTF_8));
        }

        private static Map<String, String> folder(File dir, boolean output) throws IOException {
            Map<String, String> classes = new HashMap<>();
            String[] names = dir.list();
            if (names != null) {
                for (String name : names) {
                    if (!name.endsWith(".class")) continue;
                    classes.put(name, output ? "compiled" : hash(Files.readAllBytes(new File(dir, name).toPath())));
                }
            }
            return classes;
        }

        /** The jars that hold the discovered processors; null when one may load classes of other libraries. */
        String processors() throws IOException {
            StringBuilder found = new StringBuilder();
            boolean mapStruct = false;
            for (Map.Entry<File, Jar> entry : entries.entrySet()) {
                Jar jar = entry.getValue();
                if (jar == null) {
                    for (String service : SERVICES) if (new File(entry.getKey(), service).exists()) return null;
                    String[] services = new File(entry.getKey(), "META-INF/services").list();
                    if (services != null) {
                        for (String service : services) if (service.startsWith(MAPSTRUCT_SERVICES)) return null;
                    }
                } else if (jar.extended) {
                    if (!jar.selfContained) return null;
                    found.append(hash(Files.readAllBytes(entry.getKey().toPath()))).append('\n');
                    mapStruct |= jar.mapStruct;
                }
            }
            if (mapStruct) found.append(fingerprint(MAPSTRUCT_LOADS));
            return hash(found.toString().getBytes(StandardCharsets.UTF_8));
        }
    }

    /** The classes of a jar by package, from its directory: their checksums, without reading them. */
    private static final class Jar {
        private final Object stamp;
        /** Release (0 for the plain ones) to package to class file name to checksum and size. */
        private final TreeMap<Integer, Map<String, Map<String, String>>> releases = new TreeMap<>();
        /** Holds a processor, or an extension of one. */
        private boolean extended;
        private boolean mapStruct;
        private boolean selfContained = true;

        static Jar of(File file) throws IOException {
            BasicFileAttributes attributes = Files.readAttributes(file.toPath(), BasicFileAttributes.class);
            Object stamp = java.util.Arrays.asList(attributes.size(), attributes.lastModifiedTime(), attributes.fileKey());
            SoftReference<Jar> known = JARS.get(file);
            Jar jar = known == null ? null : known.get();
            if (jar != null && jar.stamp.equals(stamp)) return jar;
            jar = new Jar(file, stamp);
            // One just written can change again within the resolution of its time.
            if (System.currentTimeMillis() - attributes.lastModifiedTime().toMillis() > 3000) {
                JARS.put(file, new SoftReference<>(jar));
            }
            return jar;
        }

        private Jar(File file, Object stamp) throws IOException {
            this.stamp = stamp;
            try (ZipFile zip = new ZipFile(file)) {
                boolean multiRelease = multiRelease(zip);
                for (Enumeration<? extends ZipEntry> all = zip.entries(); all.hasMoreElements(); ) {
                    ZipEntry entry = all.nextElement();
                    String name = entry.getName();
                    if (name.startsWith(PROCESSORS + "/" + MAPSTRUCT_SERVICES)) {
                        extended = mapStruct = true;
                        providers(zip, entry);
                    }
                    if (!name.endsWith(".class")) continue;
                    int release = 0;
                    if (name.startsWith(VERSIONS)) {
                        int end = name.indexOf('/', VERSIONS.length());
                        String version = end < 0 ? "" : name.substring(VERSIONS.length(), end);
                        if (!multiRelease || !version.matches("[1-9][0-9]{0,3}")) continue;
                        release = Integer.parseInt(version);
                        name = name.substring(end + 1);
                    }
                    int slash = name.lastIndexOf('/');
                    String pkg = slash < 0 ? "" : name.substring(0, slash).replace('/', '.');
                    releases.computeIfAbsent(release, r -> new HashMap<>()).computeIfAbsent(pkg, p -> new HashMap<>())
                        .put(name.substring(slash + 1), Long.toHexString(entry.getCrc()) + ":" + entry.getSize());
                }
                for (String service : SERVICES) {
                    ZipEntry entry = zip.getEntry(service);
                    if (entry == null) continue;
                    extended = true;
                    if (service.equals(PROCESSOR_SERVICE) || service.equals(PLUGIN_SERVICE)) providers(zip, entry);
                }
            }
        }

        private void providers(ZipFile zip, ZipEntry service) throws IOException {
            for (String line : new String(read(zip.getInputStream(service)), StandardCharsets.UTF_8).split("\\R")) {
                String provider = line.replaceFirst("#.*", "").trim();
                if (!provider.isEmpty()) selfContained &= isSelfContained(provider);
            }
        }

        private static boolean multiRelease(ZipFile zip) throws IOException {
            ZipEntry entry = zip.getEntry("META-INF/MANIFEST.MF");
            if (entry == null) return false;
            try (InputStream in = zip.getInputStream(entry)) {
                Attributes main = new Manifest(in).getMainAttributes();
                return "true".equalsIgnoreCase(String.valueOf(main.getValue("Multi-Release")).trim());
            }
        }

        private static boolean isSelfContained(String processor) {
            for (String prefix : SELF_CONTAINED) if (processor.startsWith(prefix)) return true;
            return false;
        }

        Map<String, String> classes(String pkg, int release) {
            Map<String, String> found = null;
            boolean merged = false;
            for (Map<String, Map<String, String>> packages : releases.headMap(release, true).values()) {
                Map<String, String> classes = packages.get(pkg);
                if (classes == null) continue;
                if (found == null) {
                    found = classes;
                } else {
                    if (!merged) found = new HashMap<>(found);
                    merged = true;
                    found.putAll(classes);
                }
            }
            return found == null ? Collections.<String, String>emptyMap() : found;
        }
    }

    private static byte[] read(InputStream from) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        byte[] buffer = new byte[8192];
        try (InputStream in = from) {
            for (int n; (n = in.read(buffer)) > 0; ) out.write(buffer, 0, n);
        }
        return out.toByteArray();
    }

    private static String hash(byte[] bytes) {
        try {
            byte[] digest = MessageDigest.getInstance("SHA-256").digest(bytes);
            StringBuilder text = new StringBuilder();
            for (int i = 0; i < 16; i++) text.append(String.format("%02x", digest[i]));
            return text.toString();
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException(e);
        }
    }
}
