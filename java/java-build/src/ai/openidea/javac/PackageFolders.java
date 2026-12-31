package ai.openidea.javac;

import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.io.Reader;
import java.io.Writer;
import java.net.URI;
import java.nio.file.FileVisitOption;
import java.nio.file.FileVisitResult;
import java.nio.file.Files;
import java.nio.file.InvalidPathException;
import java.nio.file.Path;
import java.nio.file.SimpleFileVisitor;
import java.nio.file.attribute.BasicFileAttributes;
import java.util.ArrayList;
import java.util.Collections;
import java.util.EnumSet;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import javax.lang.model.element.Modifier;
import javax.lang.model.element.NestingKind;
import javax.tools.JavaFileManager.Location;
import javax.tools.JavaFileObject;
import javax.tools.StandardJavaFileManager;
import javax.tools.StandardLocation;

/**
 * Lists a package on the class path, reading each directory of its folders once per compilation.
 *
 * <p>On Windows, javac 8 resolves the canonical path of the package in every class path folder, whether
 * it exists there or not, and then asks the system twice about every file in it. A module that depends on
 * dozens of others waits for that at every package, for far longer than it compiles. Reading a directory
 * already tells which of its entries are directories, so nothing here asks about single files.
 */
final class PackageFolders {
    /** {@code -Dopenidea.javac.packageFolders=true|false} turns it on or off for any JDK and system. */
    private static final boolean NEEDED = Boolean.parseBoolean(System.getProperty("openidea.javac.packageFolders",
        String.valueOf(File.separatorChar == '\\' && "1.8".equals(System.getProperty("java.specification.version")))));

    private final StandardJavaFileManager manager;
    /** {@link Folder}s, and {@link Archives} between two of them, in the order of the class path. */
    private final List<Object> parts = new ArrayList<>();

    /** The archives between two folders of the class path: javac lists those from memory itself. */
    private static final class Archives implements Location {
        private final String name;
        private final List<File> entries = new ArrayList<>();

        Archives(int index) {
            this.name = "OPENIDEA_CLASS_PATH_" + index;
        }

        @Override
        public String getName() {
            return name;
        }

        @Override
        public boolean isOutputLocation() {
            return false;
        }
    }

    private PackageFolders(StandardJavaFileManager manager, Iterable<? extends File> classPath) throws IOException {
        this.manager = manager;
        Archives archives = null;
        for (File entry : classPath) {
            if (entry.isDirectory()) {
                parts.add(new Folder(entry));
                archives = null;
                continue;
            }
            if (archives == null) parts.add(archives = new Archives(parts.size()));
            archives.entries.add(entry);
        }
        for (Object part : parts)
            if (part instanceof Archives) manager.setLocation((Archives) part, ((Archives) part).entries);
    }

    /** For the class path {@code manager} has now; null when it lists the class path itself. */
    static PackageFolders of(StandardJavaFileManager manager) throws IOException {
        Iterable<? extends File> classPath = NEEDED ? manager.getLocation(StandardLocation.CLASS_PATH) : null;
        return classPath == null ? null : new PackageFolders(manager, classPath);
    }

    /** The files {@code manager} lists for the class path without recursion, in the same order. */
    List<JavaFileObject> list(String packageName, Set<JavaFileObject.Kind> kinds) throws IOException {
        List<JavaFileObject> files = new ArrayList<>();
        for (Object part : parts) {
            if (part instanceof Folder) ((Folder) part).list(packageName, kinds, manager, files);
            else for (JavaFileObject file : manager.list((Archives) part, packageName, kinds, false)) files.add(file);
        }
        return files;
    }

    /** {@code file} is about to be written: when it is on the class path, its directory is read anew from now on. */
    void written(File file) {
        for (Object part : parts) if (part instanceof Folder) ((Folder) part).written(file);
    }

    /** A folder of the class path. Its directories are named by their path in it: {@code com/acme}. */
    private static final class Folder {
        private final File root;
        private final String prefix;
        /** The entries of each directory asked for, and whether they are directories; empty for one that isn't there. */
        private final Map<String, Map<String, Boolean>> read = new HashMap<>();
        /** Directories the compilation writes to. */
        private final Set<String> changing = new HashSet<>();

        Folder(File root) {
            this.root = root;
            String path = root.getPath();
            this.prefix = path.endsWith(File.separator) ? path : path + File.separator;
        }

        void list(String packageName, Set<JavaFileObject.Kind> kinds, StandardJavaFileManager manager,
                  List<JavaFileObject> files) throws IOException {
            String directory = packageName.replace('.', '/');
            for (Map.Entry<String, Boolean> entry : entries(directory).entrySet()) {
                String name = entry.getKey();
                JavaFileObject.Kind kind = entry.getValue() ? null : kind(name);
                if (kind == null || !kinds.contains(kind)) continue;
                File file = new File(file(directory), name);
                if (kind == JavaFileObject.Kind.CLASS) {
                    String simple = name.substring(0, name.length() - kind.extension.length());
                    files.add(new ClassFile(file, packageName.isEmpty() ? simple : packageName + "." + simple));
                } else {
                    for (JavaFileObject other : manager.getJavaFileObjects(file)) files.add(other);
                }
            }
        }

        private File file(String directory) {
            return directory.isEmpty() ? root : new File(root, directory.replace('/', File.separatorChar));
        }

        private Map<String, Boolean> entries(String directory) throws IOException {
            Map<String, Boolean> entries = read.get(directory);
            if (entries != null) return entries;
            // Compared as they are spelled: a package's name matches its directory's exactly, on Windows too.
            boolean exists = directory.isEmpty() || Boolean.TRUE.equals(entries(parent(directory)).get(
                directory.substring(directory.lastIndexOf('/') + 1)));
            entries = exists ? readDirectory(file(directory)) : Collections.<String, Boolean>emptyMap();
            if (!changing.contains(directory)) read.put(directory, entries);
            return entries;
        }

        private static String parent(String directory) {
            return directory.substring(0, Math.max(0, directory.lastIndexOf('/')));
        }

        void written(File file) {
            String path = file.getPath();
            if (!path.startsWith(prefix)) return;
            String directory = path.substring(prefix.length()).replace(File.separatorChar, '/');
            do {
                directory = parent(directory);
                read.remove(directory);
                changing.add(directory);
            } while (!directory.isEmpty());
        }
    }

    private static JavaFileObject.Kind kind(String name) {
        for (JavaFileObject.Kind kind : JavaFileObject.Kind.values())
            if (kind != JavaFileObject.Kind.OTHER && name.endsWith(kind.extension)) return kind;
        return JavaFileObject.Kind.OTHER;
    }

    /** The entries of {@code directory} and whether each is a directory, as the system lists them. */
    private static Map<String, Boolean> readDirectory(File directory) throws IOException {
        final Map<String, Boolean> entries = new LinkedHashMap<>();
        final Path start;
        try {
            start = directory.toPath();
        } catch (InvalidPathException e) {
            return entries;
        }
        // The file tree walk gets the attributes along with the names; only links are looked up again.
        Files.walkFileTree(start, EnumSet.of(FileVisitOption.FOLLOW_LINKS), 1, new SimpleFileVisitor<Path>() {
            @Override
            public FileVisitResult visitFile(Path file, BasicFileAttributes attributes) {
                if (!file.equals(start)) entries.put(file.getFileName().toString(), attributes.isDirectory());
                return FileVisitResult.CONTINUE;
            }

            @Override
            public FileVisitResult visitFileFailed(Path file, IOException e) {
                // One that is gone or can't be read is left out, as javac does.
                return FileVisitResult.CONTINUE;
            }

            @Override
            public FileVisitResult postVisitDirectory(Path visited, IOException e) {
                return FileVisitResult.CONTINUE;
            }
        });
        return entries;
    }

    /** A class file of a class path folder. javac's own object asks the system about the file when it is made. */
    static final class ClassFile implements JavaFileObject {
        private final File file;
        final String binaryName;

        ClassFile(File file, String binaryName) {
            this.file = file;
            this.binaryName = binaryName;
        }

        @Override
        public Kind getKind() {
            return Kind.CLASS;
        }

        @Override
        public boolean isNameCompatible(String simpleName, Kind kind) {
            return kind == Kind.CLASS && file.getName().equals(simpleName + kind.extension);
        }

        @Override
        public NestingKind getNestingKind() {
            return null;
        }

        @Override
        public Modifier getAccessLevel() {
            return null;
        }

        @Override
        public URI toUri() {
            return file.toURI().normalize();
        }

        @Override
        public String getName() {
            return file.getPath();
        }

        @Override
        public InputStream openInputStream() throws IOException {
            return new FileInputStream(file);
        }

        @Override
        public long getLastModified() {
            return file.lastModified();
        }

        @Override
        public OutputStream openOutputStream() {
            throw new IllegalStateException("read only: " + file);
        }

        @Override
        public Writer openWriter() {
            throw new IllegalStateException("read only: " + file);
        }

        @Override
        public Reader openReader(boolean ignoreEncodingErrors) {
            throw new UnsupportedOperationException("a class file: " + file);
        }

        @Override
        public CharSequence getCharContent(boolean ignoreEncodingErrors) {
            throw new UnsupportedOperationException("a class file: " + file);
        }

        @Override
        public boolean delete() {
            return false;
        }

        @Override
        public boolean equals(Object other) {
            return other instanceof ClassFile && file.equals(((ClassFile) other).file);
        }

        @Override
        public int hashCode() {
            return file.hashCode();
        }

        @Override
        public String toString() {
            return "ClassFile[" + file + "]";
        }
    }
}
