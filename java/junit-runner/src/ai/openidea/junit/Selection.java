package ai.openidea.junit;

import java.io.File;
import java.io.IOException;
import java.lang.annotation.Annotation;
import java.lang.reflect.Method;
import java.lang.reflect.Modifier;
import java.util.ArrayList;
import java.util.List;
import java.util.TreeSet;
import java.util.jar.JarFile;
import java.util.jar.Manifest;
import java.util.regex.Pattern;

/**
 * Expands {@code --all}, {@code --package=com.acme} and {@code --pattern=*IT,com.acme.**.*Test} into
 * the matching top-level classes of the class folders on the classpath (a build's output folders, not
 * the libraries).
 */
final class Selection {
    private Selection() {}

    static boolean isScan(String arg) {
        return arg.equals("--all") || arg.startsWith("--package=") || arg.startsWith("--pattern=");
    }

    static List<String> expand(String arg, ClassLoader loader) {
        List<Pattern> patterns = new ArrayList<>();
        if (arg.startsWith("--package=")) {
            patterns.add(Pattern.compile(Pattern.quote(arg.substring("--package=".length()) + ".") + ".*"));
        } else if (arg.startsWith("--pattern=")) {
            for (String glob : arg.substring("--pattern=".length()).split(",")) {
                if (!glob.trim().isEmpty()) patterns.add(glob(glob.trim()));
            }
        }
        TreeSet<String> names = new TreeSet<>();
        for (File root : classpath()) {
            if (root.isDirectory()) collect(root, "", names);
        }
        List<String> out = new ArrayList<>();
        for (String name : names) {
            boolean matches = patterns.isEmpty() && arg.equals("--all");
            for (Pattern p : patterns) matches |= p.matcher(name).matches();
            if (matches && isConcrete(name, loader)) out.add(name);
        }
        return out;
    }

    /** Surefire's class patterns: without a dot the simple name, {@code **} crosses packages. */
    static Pattern glob(String glob) {
        StringBuilder regex = new StringBuilder(glob.contains(".") ? "" : "(?:.*\\.)?");
        for (int i = 0; i < glob.length(); i++) {
            char c = glob.charAt(i);
            if (glob.startsWith("**.", i)) {
                regex.append("(?:.*\\.)?");
                i += 2;
            } else if (glob.startsWith("**", i)) {
                regex.append(".*");
                i++;
            } else if (c == '*') {
                regex.append("[^.]*");
            } else if (c == '?') {
                regex.append("[^.]");
            } else {
                regex.append(Pattern.quote(String.valueOf(c)));
            }
        }
        return Pattern.compile(regex.toString());
    }

    /** {@code java.class.path}, or the {@code Class-Path} of the one manifest-only jar a long command line uses. */
    private static List<File> classpath() {
        List<File> out = new ArrayList<>();
        for (String entry : System.getProperty("java.class.path", "").split(File.pathSeparator)) {
            out.add(new File(entry));
        }
        if (out.size() == 1 && out.get(0).isFile()) {
            try (JarFile jar = new JarFile(out.get(0))) {
                Manifest manifest = jar.getManifest();
                String path = manifest == null ? null : manifest.getMainAttributes().getValue("Class-Path");
                if (path != null) {
                    for (String url : path.trim().split(" +")) {
                        out.add(new File(java.net.URI.create(url)));
                    }
                }
            } catch (IOException | IllegalArgumentException e) {
                // Not a manifest-only jar.
            }
        }
        return out;
    }

    private static void collect(File dir, String prefix, TreeSet<String> names) {
        File[] files = dir.listFiles();
        if (files == null) return;
        for (File file : files) {
            String name = file.getName();
            if (file.isDirectory()) {
                if (name.indexOf('.') < 0) collect(file, prefix + name + ".", names);
            } else if (name.endsWith(".class") && name.indexOf('$') < 0 && name.indexOf('-') < 0) {
                names.add(prefix + name.substring(0, name.length() - ".class".length()));
            }
        }
    }

    private static boolean isConcrete(String name, ClassLoader loader) {
        try {
            Class<?> type = Class.forName(name, false, loader);
            return !type.isInterface() && !Modifier.isAbstract(type.getModifiers());
        } catch (UnsupportedClassVersionError e) {
            // Classes compiled for a newer Java must fail the run, not vanish from it.
            throw e;
        } catch (ClassNotFoundException | LinkageError e) {
            return false;
        }
    }

    /** Whether the class, or a method of it or of a superclass, has TestNG's {@code @Test}. */
    static boolean isTestng(String name, ClassLoader loader) {
        try {
            for (Class<?> c = Class.forName(name, false, loader); c != null && c != Object.class; c = c.getSuperclass()) {
                if (hasTestng(c.getAnnotations())) return true;
                for (Method m : c.getDeclaredMethods()) {
                    if (hasTestng(m.getAnnotations())) return true;
                }
            }
        } catch (ClassNotFoundException | LinkageError e) {
            return false;
        }
        return false;
    }

    private static boolean hasTestng(Annotation[] annotations) {
        for (Annotation a : annotations) {
            if (a.annotationType().getName().equals("org.testng.annotations.Test")) return true;
        }
        return false;
    }
}
