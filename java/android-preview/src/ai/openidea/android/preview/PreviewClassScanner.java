package ai.openidea.android.preview;

import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.zip.ZipEntry;
import java.util.zip.ZipFile;
import org.objectweb.asm.AnnotationVisitor;
import org.objectweb.asm.ClassReader;
import org.objectweb.asm.ClassVisitor;
import org.objectweb.asm.Label;
import org.objectweb.asm.MethodVisitor;
import org.objectweb.asm.Opcodes;
import org.objectweb.asm.Type;

/**
 * ASM bytecode scanner that extracts Jetpack Compose @Preview declarations from compiled .class
 * outputs, including:
 * - Repeatable @Preview annotations (@Preview$Container)
 * - Built-in and user-defined Multipreview meta-annotations (e.g. @PreviewLightDark, @PreviewFontScale)
 * - Real JVM FQCN under @file:JvmName / @file:JvmMultifileClass
 * - Constant @Preview parameter values (widthDp, heightDp, fontScale, uiMode/night, showBackground,
 *   backgroundColor, showSystemUi, locale, device, wallpaper, apiLevel, name, group)
 * - @PreviewParameter provider class + limit and @PreviewWrapper provider class
 */
public final class PreviewClassScanner {
    private static final Set<String> PREVIEW_DESCRIPTORS = Set.of(
            "Landroidx/compose/ui/tooling/preview/Preview;",
            "Lorg/jetbrains/compose/ui/tooling/preview/Preview;");
    private static final Set<String> PREVIEW_CONTAINER_DESCRIPTORS = Set.of(
            "Landroidx/compose/ui/tooling/preview/Preview$Container;",
            "Lorg/jetbrains/compose/ui/tooling/preview/Preview$Container;");
    private static final String COMPOSABLE_DESCRIPTOR = "Landroidx/compose/runtime/Composable;";
    private static final Set<String> PREVIEW_PARAMETER_DESCRIPTORS = Set.of(
            "Landroidx/compose/ui/tooling/preview/PreviewParameter;",
            "Lorg/jetbrains/compose/ui/tooling/preview/PreviewParameter;");
    private static final String PREVIEW_WRAPPER_DESCRIPTOR = "Landroidx/compose/ui/tooling/preview/PreviewWrapper;";

    // Android Configuration.UI_MODE_NIGHT_MASK / UI_MODE_NIGHT_YES
    private static final int UI_MODE_NIGHT_MASK = 0x30;
    private static final int UI_MODE_NIGHT_YES = 0x20;

    private static final Pattern KOTLIN_PACKAGE_LINE = Pattern.compile("^\\s*package\\s+([A-Za-z0-9_.`]+)");

    public static final class PreviewSpec {
        public String name = "";
        public String group = "";
        public int apiLevel = -1;
        public Integer widthDp = null;
        public Integer heightDp = null;
        public String locale = "";
        public float fontScale = 1.0f;
        public boolean showSystemUi = false;
        public boolean showBackground = false;
        public String backgroundColor = null;
        public int uiMode = 0;
        public boolean night = false;
        public String device = "";
        public int wallpaper = -1;

        PreviewSpec copy() {
            PreviewSpec c = new PreviewSpec();
            c.name = name;
            c.group = group;
            c.apiLevel = apiLevel;
            c.widthDp = widthDp;
            c.heightDp = heightDp;
            c.locale = locale;
            c.fontScale = fontScale;
            c.showSystemUi = showSystemUi;
            c.showBackground = showBackground;
            c.backgroundColor = backgroundColor;
            c.uiMode = uiMode;
            c.night = night;
            c.device = device;
            c.wallpaper = wallpaper;
            return c;
        }
    }

    public static final class DiscoveredPreview {
        public final String id;
        public final String fqcn;
        public final String method;
        public final String displayName;
        public final PreviewSpec spec;
        public final String previewWrapperProvider;
        public final String parameterProvider;
        public final Integer parameterLimit;
        public final int parameterCount;
        public final String sourceFile;
        public final int lineNumber;

        public DiscoveredPreview(
                String id,
                String fqcn,
                String method,
                String displayName,
                PreviewSpec spec,
                String previewWrapperProvider,
                String parameterProvider,
                Integer parameterLimit,
                int parameterCount,
                String sourceFile,
                int lineNumber) {
            this.id = id;
            this.fqcn = fqcn;
            this.method = method;
            this.displayName = displayName;
            this.spec = spec;
            this.previewWrapperProvider = previewWrapperProvider;
            this.parameterProvider = parameterProvider;
            this.parameterLimit = parameterLimit;
            this.parameterCount = parameterCount;
            this.sourceFile = sourceFile;
            this.lineNumber = lineNumber;
        }
    }

    private static final class RawAnnotation {
        final String descriptor;
        final Map<String, Object> values = new LinkedHashMap<>();

        RawAnnotation(String descriptor) {
            this.descriptor = descriptor;
        }
    }

    private static final class ScannedMethod {
        final String name;
        final String descriptor;
        final int access;
        boolean composable;
        int firstLine = -1;
        final List<RawAnnotation> annotations = new ArrayList<>();
        String previewWrapperProvider;
        String parameterProvider;
        Integer parameterLimit;
        int parameterProviderCount;

        ScannedMethod(String name, String descriptor, int access) {
            this.name = name;
            this.descriptor = descriptor;
            this.access = access;
        }
    }

    private static final class ScannedClass {
        String internalName;
        String sourceFile;
        int access;
        final List<RawAnnotation> classAnnotations = new ArrayList<>();
        final List<ScannedMethod> methods = new ArrayList<>();
    }

    private PreviewClassScanner() {}

    public static List<DiscoveredPreview> scan(
            List<Path> classDirs, List<Path> classpath, Path sourceFile, String expectedPackage) throws IOException {
        String targetFileName = sourceFile != null ? sourceFile.getFileName().toString() : null;
        String targetPackage = normalizePackage(expectedPackage);
        if (targetPackage == null && sourceFile != null && Files.isRegularFile(sourceFile)) {
            targetPackage = parseKotlinPackage(sourceFile);
        }

        List<Path> existingClassDirs = new ArrayList<>();
        if (classDirs != null) {
            for (Path dir : classDirs) {
                if (dir != null && Files.isDirectory(dir)) {
                    existingClassDirs.add(dir.toAbsolutePath().normalize());
                }
            }
        }
        if (existingClassDirs.isEmpty()) {
            return List.of();
        }

        List<Path> lookupEntries = new ArrayList<>(existingClassDirs);
        if (classpath != null) {
            Set<Path> seen = new LinkedHashSet<>(existingClassDirs);
            for (Path entry : classpath) {
                if (entry != null && Files.exists(entry)) {
                    Path norm = entry.toAbsolutePath().normalize();
                    if (seen.add(norm)) {
                        lookupEntries.add(norm);
                    }
                }
            }
        }

        List<DiscoveredPreview> results = new ArrayList<>();
        try (ClassBytecodeLookup lookup = new ClassBytecodeLookup(lookupEntries)) {
            Map<String, List<PreviewSpec>> metaCache = new HashMap<>();

            for (Path classDir : existingClassDirs) {
                List<Path> classFiles = new ArrayList<>();
                try (var stream = Files.walk(classDir)) {
                    stream.filter(Files::isRegularFile)
                            .filter(p -> p.getFileName().toString().endsWith(".class"))
                            .sorted()
                            .forEach(classFiles::add);
                }

                for (Path classFile : classFiles) {
                    String fileName = classFile.getFileName().toString();
                    if (fileName.equals("R.class")
                            || fileName.startsWith("R$")
                            || fileName.equals("BuildConfig.class")) {
                        continue;
                    }
                    byte[] bytes;
                    try {
                        bytes = Files.readAllBytes(classFile);
                    } catch (IOException ignored) {
                        continue;
                    }
                    ScannedClass scanned = parseClass(bytes);
                    if (scanned.internalName == null) {
                        continue;
                    }
                    if ((scanned.access & Opcodes.ACC_ANNOTATION) != 0) {
                        continue;
                    }
                    if (targetFileName != null) {
                        if (scanned.sourceFile == null || !scanned.sourceFile.equals(targetFileName)) {
                            continue;
                        }
                        if (targetPackage != null) {
                            String classPkg = packageOfInternalName(scanned.internalName);
                            if (!targetPackage.equals(classPkg)) {
                                continue;
                            }
                        }
                    }

                    String fqcn = scanned.internalName.replace('/', '.');
                    for (ScannedMethod method : scanned.methods) {
                        if (shouldSkipMethod(method)) {
                            continue;
                        }
                        List<PreviewSpec> specs = expandMethodPreviews(method.annotations, lookup, metaCache);
                        if (specs.isEmpty()) {
                            continue;
                        }
                        for (int idx = 0; idx < specs.size(); idx++) {
                            PreviewSpec spec = specs.get(idx);
                            String id = fqcn + "#" + method.name + "#" + idx;
                            String displayName = formatDisplayName(method.name, spec.name, idx, specs.size());
                            results.add(new DiscoveredPreview(
                                    id,
                                    fqcn,
                                    method.name,
                                    displayName,
                                    spec,
                                    method.previewWrapperProvider,
                                    method.parameterProvider,
                                    method.parameterLimit,
                                    method.parameterProviderCount,
                                    scanned.sourceFile,
                                    method.firstLine));
                        }
                    }
                }
            }
        }

        results.sort(Comparator
                .comparingInt((DiscoveredPreview p) -> p.lineNumber > 0 ? p.lineNumber : Integer.MAX_VALUE)
                .thenComparing(p -> p.fqcn)
                .thenComparing(p -> p.method)
                .thenComparing(p -> p.id));
        return results;
    }

    private static boolean shouldSkipMethod(ScannedMethod method) {
        if ((method.access & (Opcodes.ACC_SYNTHETIC | Opcodes.ACC_BRIDGE)) != 0) {
            return true;
        }
        if (method.name.equals("<init>") || method.name.equals("<clinit>")) {
            return true;
        }
        if (method.name.endsWith("$default") || method.name.contains("$lambda")) {
            return true;
        }
        // Only Composable functions can be rendered by ComposeViewAdapter.
        return !method.composable;
    }

    private static String formatDisplayName(String method, String previewName, int index, int total) {
        if (previewName != null && !previewName.isBlank()) {
            return method + " — " + previewName.trim();
        }
        if (total > 1) {
            return method + " (" + (index + 1) + ")";
        }
        return method;
    }

    private static List<PreviewSpec> expandMethodPreviews(
            List<RawAnnotation> annotations,
            ClassBytecodeLookup lookup,
            Map<String, List<PreviewSpec>> metaCache) {
        List<PreviewSpec> out = new ArrayList<>();
        for (RawAnnotation ann : annotations) {
            expandAnnotation(ann, lookup, metaCache, new HashSet<>(), out);
        }
        return out;
    }

    private static void expandAnnotation(
            RawAnnotation ann,
            ClassBytecodeLookup lookup,
            Map<String, List<PreviewSpec>> metaCache,
            Set<String> visiting,
            List<PreviewSpec> out) {
        if (ann == null || ann.descriptor == null) {
            return;
        }
        if (PREVIEW_DESCRIPTORS.contains(ann.descriptor)) {
            out.add(toPreviewSpec(ann));
            return;
        }
        if (PREVIEW_CONTAINER_DESCRIPTORS.contains(ann.descriptor)) {
            Object val = ann.values.get("value");
            if (val instanceof List<?> list) {
                for (Object item : list) {
                    if (item instanceof RawAnnotation nested) {
                        expandAnnotation(nested, lookup, metaCache, visiting, out);
                    }
                }
            }
            return;
        }
        if (isIgnoredAnnotationDescriptor(ann.descriptor)) {
            return;
        }
        // Repeatable custom Multipreview container (e.g. Lpkg/MyPreview$Container;).
        if (ann.descriptor.endsWith("$Container;") && ann.values.get("value") instanceof List<?> list) {
            boolean expandedNested = false;
            for (Object item : list) {
                if (item instanceof RawAnnotation nested) {
                    expandAnnotation(nested, lookup, metaCache, visiting, out);
                    expandedNested = true;
                }
            }
            if (expandedNested) {
                return;
            }
        }

        List<PreviewSpec> cached = metaCache.get(ann.descriptor);
        if (cached != null) {
            for (PreviewSpec spec : cached) {
                out.add(spec.copy());
            }
            return;
        }
        if (!visiting.add(ann.descriptor)) {
            return;
        }
        List<PreviewSpec> expanded = new ArrayList<>();
        try {
            String internal = descriptorToInternalName(ann.descriptor);
            if (internal != null) {
                byte[] bytes = lookup.findClassBytes(internal);
                if (bytes != null) {
                    ScannedClass annClass = parseClassAnnotationsOnly(bytes);
                    for (RawAnnotation meta : annClass.classAnnotations) {
                        expandAnnotation(meta, lookup, metaCache, visiting, expanded);
                    }
                }
            }
        } finally {
            visiting.remove(ann.descriptor);
        }
        metaCache.put(ann.descriptor, expanded);
        for (PreviewSpec spec : expanded) {
            out.add(spec.copy());
        }
    }

    private static boolean isIgnoredAnnotationDescriptor(String desc) {
        return desc.startsWith("Ljava/")
                || desc.startsWith("Lkotlin/")
                || desc.startsWith("Landroidx/compose/runtime/")
                || desc.startsWith("Lorg/jetbrains/annotations/")
                || PREVIEW_PARAMETER_DESCRIPTORS.contains(desc)
                || PREVIEW_WRAPPER_DESCRIPTOR.equals(desc);
    }

    private static String descriptorToInternalName(String desc) {
        if (desc == null || desc.length() < 3 || !desc.startsWith("L") || !desc.endsWith(";")) {
            return null;
        }
        return desc.substring(1, desc.length() - 1);
    }

    private static PreviewSpec toPreviewSpec(RawAnnotation ann) {
        PreviewSpec spec = new PreviewSpec();
        if (ann.values.get("name") instanceof String s) {
            spec.name = s;
        }
        if (ann.values.get("group") instanceof String s) {
            spec.group = s;
        }
        if (ann.values.get("apiLevel") instanceof Number n) {
            spec.apiLevel = n.intValue();
        }
        if (ann.values.get("widthDp") instanceof Number n && n.intValue() > 0) {
            spec.widthDp = n.intValue();
        }
        if (ann.values.get("heightDp") instanceof Number n && n.intValue() > 0) {
            spec.heightDp = n.intValue();
        }
        if (ann.values.get("locale") instanceof String s) {
            spec.locale = s;
        }
        if (ann.values.get("fontScale") instanceof Number n && n.floatValue() > 0f) {
            spec.fontScale = n.floatValue();
        }
        if (ann.values.get("showSystemUi") instanceof Boolean b) {
            spec.showSystemUi = b;
        }
        if (ann.values.get("showBackground") instanceof Boolean b) {
            spec.showBackground = b;
        }
        if (ann.values.get("backgroundColor") instanceof Number n) {
            long raw = n.longValue();
            if (raw != 0L) {
                spec.backgroundColor = formatBackgroundColor(raw);
            }
        }
        if (ann.values.get("uiMode") instanceof Number n) {
            spec.uiMode = n.intValue();
            spec.night = (spec.uiMode & UI_MODE_NIGHT_MASK) == UI_MODE_NIGHT_YES;
        }
        if (ann.values.get("device") instanceof String s) {
            spec.device = s;
        }
        if (ann.values.get("wallpaper") instanceof Number n) {
            spec.wallpaper = n.intValue();
        }
        return spec;
    }

    public static String formatBackgroundColor(long raw) {
        long unsigned = raw & 0xFFFFFFFFL;
        if ((unsigned & 0xFF000000L) == 0L) {
            unsigned |= 0xFF000000L;
        }
        return String.format(Locale.ROOT, "#%08X", unsigned);
    }

    private static ScannedClass parseClass(byte[] bytes) {
        ScannedClass result = new ScannedClass();
        ClassReader reader = new ClassReader(bytes);
        reader.accept(new ClassVisitor(Opcodes.ASM9) {
            @Override
            public void visit(int version, int access, String name, String signature, String superName, String[] interfaces) {
                result.internalName = name;
                result.access = access;
            }

            @Override
            public void visitSource(String source, String debug) {
                result.sourceFile = source;
            }

            @Override
            public AnnotationVisitor visitAnnotation(String descriptor, boolean visible) {
                RawAnnotation raw = new RawAnnotation(descriptor);
                result.classAnnotations.add(raw);
                return new CollectingAnnotationVisitor(raw);
            }

            @Override
            public MethodVisitor visitMethod(int access, String name, String descriptor, String signature, String[] exceptions) {
                ScannedMethod method = new ScannedMethod(name, descriptor, access);
                result.methods.add(method);
                return new MethodVisitor(Opcodes.ASM9) {
                    @Override
                    public AnnotationVisitor visitAnnotation(String desc, boolean visible) {
                        if (COMPOSABLE_DESCRIPTOR.equals(desc)) {
                            method.composable = true;
                            return null;
                        }
                        if (PREVIEW_WRAPPER_DESCRIPTOR.equals(desc)) {
                            RawAnnotation wrapperAnn = new RawAnnotation(desc);
                            return new CollectingAnnotationVisitor(wrapperAnn) {
                                @Override
                                public void visitEnd() {
                                    Object v = wrapperAnn.values.get("wrapper");
                                    if (v instanceof Type t) {
                                        method.previewWrapperProvider = t.getClassName();
                                    }
                                }
                            };
                        }
                        RawAnnotation raw = new RawAnnotation(desc);
                        method.annotations.add(raw);
                        return new CollectingAnnotationVisitor(raw);
                    }

                    @Override
                    public AnnotationVisitor visitParameterAnnotation(int parameter, String desc, boolean visible) {
                        if (!PREVIEW_PARAMETER_DESCRIPTORS.contains(desc)) {
                            return null;
                        }
                        RawAnnotation paramAnn = new RawAnnotation(desc);
                        return new CollectingAnnotationVisitor(paramAnn) {
                            @Override
                            public void visitEnd() {
                                method.parameterProviderCount++;
                                if (method.parameterProvider == null) {
                                    Object provider = paramAnn.values.get("provider");
                                    if (provider instanceof Type t) {
                                        method.parameterProvider = t.getClassName();
                                    }
                                    Object limit = paramAnn.values.get("limit");
                                    if (limit instanceof Number n) {
                                        method.parameterLimit = n.intValue();
                                    }
                                }
                            }
                        };
                    }

                    @Override
                    public void visitLineNumber(int line, Label start) {
                        if (line > 0 && (method.firstLine < 0 || line < method.firstLine)) {
                            method.firstLine = line;
                        }
                    }
                };
            }
        }, ClassReader.SKIP_FRAMES);
        return result;
    }

    private static ScannedClass parseClassAnnotationsOnly(byte[] bytes) {
        ScannedClass result = new ScannedClass();
        ClassReader reader = new ClassReader(bytes);
        reader.accept(new ClassVisitor(Opcodes.ASM9) {
            @Override
            public void visit(int version, int access, String name, String signature, String superName, String[] interfaces) {
                result.internalName = name;
                result.access = access;
            }

            @Override
            public AnnotationVisitor visitAnnotation(String descriptor, boolean visible) {
                RawAnnotation raw = new RawAnnotation(descriptor);
                result.classAnnotations.add(raw);
                return new CollectingAnnotationVisitor(raw);
            }
        }, ClassReader.SKIP_CODE | ClassReader.SKIP_DEBUG | ClassReader.SKIP_FRAMES);
        return result;
    }

    private static class CollectingAnnotationVisitor extends AnnotationVisitor {
        private final RawAnnotation target;

        CollectingAnnotationVisitor(RawAnnotation target) {
            super(Opcodes.ASM9);
            this.target = target;
        }

        @Override
        public void visit(String name, Object value) {
            if (name != null) {
                target.values.put(name, value);
            }
        }

        @Override
        public void visitEnum(String name, String descriptor, String value) {
            if (name != null) {
                target.values.put(name, value);
            }
        }

        @Override
        public AnnotationVisitor visitAnnotation(String name, String descriptor) {
            RawAnnotation nested = new RawAnnotation(descriptor);
            if (name != null) {
                target.values.put(name, nested);
            }
            return new CollectingAnnotationVisitor(nested);
        }

        @Override
        public AnnotationVisitor visitArray(String name) {
            List<Object> list = new ArrayList<>();
            if (name != null) {
                target.values.put(name, list);
            }
            return new AnnotationVisitor(Opcodes.ASM9) {
                @Override
                public void visit(String ignored, Object value) {
                    list.add(value);
                }

                @Override
                public void visitEnum(String ignored, String descriptor, String value) {
                    list.add(value);
                }

                @Override
                public AnnotationVisitor visitAnnotation(String ignored, String descriptor) {
                    RawAnnotation nested = new RawAnnotation(descriptor);
                    list.add(nested);
                    return new CollectingAnnotationVisitor(nested);
                }
            };
        }
    }

    private static String normalizePackage(String pkg) {
        if (pkg == null) {
            return null;
        }
        String trimmed = pkg.trim().replace("`", "");
        return trimmed.isEmpty() ? "" : trimmed;
    }

    private static String packageOfInternalName(String internalName) {
        int slash = internalName.lastIndexOf('/');
        return slash > 0 ? internalName.substring(0, slash).replace('/', '.') : "";
    }

    private static String parseKotlinPackage(Path sourceFile) {
        try {
            List<String> lines = Files.readAllLines(sourceFile, StandardCharsets.UTF_8);
            int limit = Math.min(lines.size(), 80);
            for (int i = 0; i < limit; i++) {
                String line = lines.get(i).trim();
                if (line.isEmpty() || line.startsWith("//") || line.startsWith("/*") || line.startsWith("*")) {
                    continue;
                }
                if (line.startsWith("@file:")) {
                    continue;
                }
                Matcher m = KOTLIN_PACKAGE_LINE.matcher(line);
                if (m.find()) {
                    return m.group(1).replace("`", "");
                }
                if (line.startsWith("import ") || line.startsWith("class ") || line.startsWith("fun ")
                        || line.startsWith("@")) {
                    // Reached declarations without a package statement -> default package.
                    return "";
                }
            }
        } catch (IOException ignored) {
        }
        return null;
    }

    /**
     * Fast lookup of compiled annotation .class bytecode across classDirs and classpath jars.
     */
    private static final class ClassBytecodeLookup implements AutoCloseable {
        private final List<Path> dirs = new ArrayList<>();
        private final List<ZipFile> jars = new ArrayList<>();
        private final Map<String, byte[]> cache = new HashMap<>();

        ClassBytecodeLookup(List<Path> entries) {
            for (Path entry : entries) {
                if (Files.isDirectory(entry)) {
                    dirs.add(entry);
                } else if (Files.isRegularFile(entry) && entry.getFileName().toString().endsWith(".jar")) {
                    try {
                        jars.add(new ZipFile(entry.toFile()));
                    } catch (IOException ignored) {
                    }
                }
            }
        }

        byte[] findClassBytes(String internalName) {
            if (cache.containsKey(internalName)) {
                return cache.get(internalName);
            }
            String rel = internalName + ".class";
            for (Path dir : dirs) {
                Path candidate = dir.resolve(rel);
                if (Files.isRegularFile(candidate)) {
                    try {
                        byte[] bytes = Files.readAllBytes(candidate);
                        cache.put(internalName, bytes);
                        return bytes;
                    } catch (IOException ignored) {
                    }
                }
            }
            for (ZipFile jar : jars) {
                ZipEntry entry = jar.getEntry(rel);
                if (entry != null) {
                    try (InputStream in = jar.getInputStream(entry)) {
                        byte[] bytes = in.readAllBytes();
                        cache.put(internalName, bytes);
                        return bytes;
                    } catch (IOException ignored) {
                    }
                }
            }
            cache.put(internalName, null);
            return null;
        }

        @Override
        public void close() {
            for (ZipFile jar : jars) {
                try {
                    jar.close();
                } catch (IOException ignored) {
                }
            }
            jars.clear();
        }
    }
}
