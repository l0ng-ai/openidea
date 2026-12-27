package ai.openidea.javac;

import java.io.File;
import java.io.IOException;
import java.util.ArrayList;
import java.util.List;
import java.util.Set;
import javax.tools.JavaFileManager.Location;
import javax.tools.JavaFileObject;
import javax.tools.StandardJavaFileManager;
import javax.tools.StandardLocation;

/**
 * Lists a package on the class path in the folders that have it.
 *
 * <p>On Windows, javac 8 resolves the canonical path of the package in every class path folder, whether
 * it exists there or not, and that reads each folder on the way. A module that depends on a hundred others
 * waits for it at every package, for longer than it compiles. Later versions look whether the package exists first.
 */
final class PackageFolders {
    /** {@code -Dopenidea.javac.packageFolders=true|false} turns it on or off for any JDK and system. */
    private static final boolean NEEDED = Boolean.parseBoolean(System.getProperty("openidea.javac.packageFolders",
        String.valueOf(File.separatorChar == '\\' && "1.8".equals(System.getProperty("java.specification.version")))));

    private final StandardJavaFileManager manager;
    private final List<Part> parts = new ArrayList<>();

    /** A folder of the class path, or the archives between two folders. */
    private static final class Part implements Location {
        private final String name;
        /** Null for archives. */
        private final File folder;
        private final List<File> entries = new ArrayList<>();

        Part(int index, File folder) {
            this.name = "OPENIDEA_CLASS_PATH_" + index;
            this.folder = folder;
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
        Part archives = null;
        for (File entry : classPath) {
            boolean folder = entry.isDirectory();
            Part part = folder ? null : archives;
            if (part == null) {
                part = new Part(parts.size(), folder ? entry : null);
                parts.add(part);
            }
            part.entries.add(entry);
            archives = folder ? null : part;
        }
        for (Part part : parts) manager.setLocation(part, part.entries);
    }

    /** For the class path {@code manager} has now; null when it lists the class path itself. */
    static PackageFolders of(StandardJavaFileManager manager) throws IOException {
        Iterable<? extends File> classPath = NEEDED ? manager.getLocation(StandardLocation.CLASS_PATH) : null;
        return classPath == null ? null : new PackageFolders(manager, classPath);
    }

    /** What {@code manager} lists for the class path, in the same order. */
    List<JavaFileObject> list(String packageName, Set<JavaFileObject.Kind> kinds, boolean recurse) throws IOException {
        String path = packageName.replace('.', File.separatorChar);
        List<JavaFileObject> files = new ArrayList<>();
        for (Part part : parts) {
            if (part.folder != null && !new File(part.folder, path).isDirectory()) continue;
            for (JavaFileObject file : manager.list(part, packageName, kinds, recurse)) files.add(file);
        }
        return files;
    }
}
