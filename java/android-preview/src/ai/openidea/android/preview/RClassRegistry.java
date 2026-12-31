package ai.openidea.android.preview;

import com.android.ide.common.rendering.api.ResourceNamespace;
import com.android.ide.common.rendering.api.ResourceReference;
import com.android.resources.ResourceType;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import org.objectweb.asm.ClassWriter;
import org.objectweb.asm.MethodVisitor;
import org.objectweb.asm.Opcodes;

/**
 * Shared resource ID table and on-demand ASM R-class synthesizer for exploded AARs.
 *
 * Under AGP 8+/9+ with nonTransitiveRClass=true, runtime classpaths omit transitive
 * AAR R classes while every exploded AAR carries AndroidManifest.xml + R.txt.
 * Parsing those text files and synthesizing R$* bytecode on demand with ASM gives
 * 100% consistent resource IDs without invoking aapt2 or processDebugResources.
 *
 * The IDs an AAR's R.txt lists are placeholders of the library's own build (0, or stale 0x7f values
 * from an old AGP): only names are taken from it. The IDs compiled into the app's R classes always win.
 */
public final class RClassRegistry {
    private static final Pattern MANIFEST_PACKAGE = Pattern.compile("\\bpackage\\s*=\\s*\"([^\"]+)\"");

    private final Map<Integer, ResourceReference> idToRef = new ConcurrentHashMap<>();
    private final Map<ResourceReference, Integer> refToId = new ConcurrentHashMap<>();
    /** AAPT2 numbers resource types from 1 up, so compiled IDs never reach the upper half of a package. */
    private final AtomicInteger nextId = new AtomicInteger(0x7f80_0001);

    // pkg -> (typeName -> field names)
    private final Map<String, Map<String, Set<String>>> intFields = new ConcurrentHashMap<>();
    // pkg -> (styleableName -> its attributes)
    private final Map<String, Map<String, Styleable>> styleableArrays = new ConcurrentHashMap<>();
    // pkg -> (styleable_attr -> index)
    private final Map<String, Map<String, Integer>> styleableIndices = new ConcurrentHashMap<>();

    /** The attributes of a styleable: app and library ones by name, framework ones by their fixed ID. */
    private record Styleable(String[] attrs, int[] rawIds) {}

    public ResourceReference resolveResourceId(int id) {
        return idToRef.get(id);
    }

    public int getOrGenerateResourceId(ResourceReference ref) {
        if (ref == null) {
            return 0;
        }
        ResourceReference normalized = new ResourceReference(
                ref.getNamespace() != null ? ref.getNamespace() : ResourceNamespace.RES_AUTO,
                ref.getResourceType(),
                ref.getName());
        Integer existing = refToId.get(normalized);
        if (existing != null) {
            return existing;
        }
        if (normalized.getNamespace() != ResourceNamespace.RES_AUTO) {
            ResourceReference autoRef = new ResourceReference(
                    ResourceNamespace.RES_AUTO, normalized.getResourceType(), normalized.getName());
            existing = refToId.get(autoRef);
            if (existing != null) {
                return existing;
            }
        }
        int id = nextId.getAndIncrement();
        registerMapping(id, normalized);
        return id;
    }

    private void registerMapping(int id, ResourceReference ref) {
        idToRef.putIfAbsent(id, ref);
        refToId.putIfAbsent(ref, id);
    }

    /**
     * Records the IDs compiled into the app's R classes. They replace what is known about the same IDs
     * and names: generated IDs, and the numbering of an earlier build.
     */
    public void registerCompiledIds(Map<Integer, ResourceReference> compiled) {
        idToRef.putAll(compiled);
        Map<ResourceReference, Integer> ids = new HashMap<>();
        compiled.forEach((id, ref) -> ids.merge(ref, id, Math::min));
        refToId.putAll(ids);
    }

    public void indexExplodedAars(List<Path> aarResDirs) {
        if (aarResDirs == null || aarResDirs.isEmpty()) {
            return;
        }
        int aarCount = 0;
        int symbolCount = 0;
        for (Path resDir : aarResDirs) {
            if (resDir == null) {
                continue;
            }
            Path aarRoot = resDir.getParent();
            if (aarRoot == null || !Files.isDirectory(aarRoot)) {
                continue;
            }
            Path rTxt = aarRoot.resolve("R.txt");
            Path manifest = aarRoot.resolve("AndroidManifest.xml");
            if (!Files.isRegularFile(rTxt) || !Files.isRegularFile(manifest)) {
                continue;
            }
            try {
                String pkg = readManifestPackage(manifest);
                if (pkg == null || pkg.isBlank()) {
                    continue;
                }
                symbolCount += parseRTxt(pkg, rTxt);
                aarCount++;
            } catch (IOException ignored) {
            }
        }
        System.err.println("[preview] Indexed " + symbolCount + " symbols from " + aarCount + " exploded AAR R.txt files");
    }

    private static String readManifestPackage(Path manifest) throws IOException {
        String xml = Files.readString(manifest, StandardCharsets.UTF_8);
        Matcher m = MANIFEST_PACKAGE.matcher(xml);
        return m.find() ? m.group(1).trim() : null;
    }

    private int parseRTxt(String pkg, Path rTxt) throws IOException {
        List<String> lines = Files.readAllLines(rTxt, StandardCharsets.UTF_8);
        Map<String, Set<String>> pkgTypes = intFields.computeIfAbsent(pkg, k -> new ConcurrentHashMap<>());
        Map<String, Styleable> pkgArrays =
                styleableArrays.computeIfAbsent(pkg, k -> new ConcurrentHashMap<>());
        Map<String, Integer> pkgIndices =
                styleableIndices.computeIfAbsent(pkg, k -> new ConcurrentHashMap<>());

        Map<String, Styleable> localArrays = new HashMap<>();
        Map<String, Integer> localIndices = new HashMap<>();

        int count = 0;
        for (String raw : lines) {
            String line = raw.trim();
            if (line.isEmpty()) {
                continue;
            }
            if (line.startsWith("int[] styleable ")) {
                int braceOpen = line.indexOf('{');
                int braceClose = line.lastIndexOf('}');
                if (braceOpen < 0 || braceClose <= braceOpen) {
                    continue;
                }
                String name = line.substring("int[] styleable ".length(), braceOpen).trim();
                String inner = line.substring(braceOpen + 1, braceClose).trim();
                String[] parts = inner.isEmpty() ? new String[0] : inner.split(",");
                int[] ids = new int[parts.length];
                for (int i = 0; i < parts.length; i++) {
                    ids[i] = parseIntLiteral(parts[i].trim());
                }
                Styleable styleable = new Styleable(new String[ids.length], ids);
                localArrays.put(name, styleable);
                pkgArrays.put(name, styleable);
                count++;
                continue;
            }

            String[] parts = line.split("\\s+");
            if (parts.length < 4 || !"int".equals(parts[0])) {
                continue;
            }
            String typeName = parts[1];
            String fieldName = parts[2];
            if ("styleable".equals(typeName)) {
                int index = parseIntLiteral(parts[3]);
                pkgIndices.put(fieldName, index);
                localIndices.put(fieldName, index);
            } else {
                pkgTypes.computeIfAbsent(typeName, k -> ConcurrentHashMap.newKeySet()).add(fieldName);
            }
            count++;
        }

        // `<styleable>_<attr>` index entries name the attributes of the arrays. Both parts can contain
        // underscores: the longest styleable name that fits is the right one.
        localIndices.forEach((full, index) -> {
            for (int end = full.lastIndexOf('_'); end > 0; end = full.lastIndexOf('_', end - 1)) {
                Styleable styleable = localArrays.get(full.substring(0, end));
                if (styleable == null) {
                    continue;
                }
                String attr = full.substring(end + 1);
                if (index >= 0 && index < styleable.attrs().length && !attr.startsWith("android_")) {
                    styleable.attrs()[index] = attr;
                }
                break;
            }
        });
        return count;
    }

    private int fieldId(String typeName, String fieldName) {
        ResourceType type = ResourceType.fromClassName(typeName);
        return type != null
                ? getOrGenerateResourceId(new ResourceReference(ResourceNamespace.RES_AUTO, type, fieldName))
                : nextId.getAndIncrement();
    }

    private int[] attrIds(Styleable styleable) {
        int[] ids = styleable.rawIds().clone();
        for (int i = 0; i < ids.length; i++) {
            if (styleable.attrs()[i] != null) {
                ids[i] = fieldId("attr", styleable.attrs()[i]);
            }
        }
        return ids;
    }

    private static int parseIntLiteral(String token) {
        try {
            if (token.startsWith("0x") || token.startsWith("0X")) {
                return (int) Long.parseLong(token.substring(2), 16);
            }
            return (int) Long.parseLong(token);
        } catch (NumberFormatException e) {
            return 0;
        }
    }

    public boolean canSynthesize(String className) {
        if (className == null) {
            return false;
        }
        if (className.endsWith(".R")) {
            String pkg = className.substring(0, className.length() - 2);
            return intFields.containsKey(pkg) || styleableArrays.containsKey(pkg);
        }
        int marker = className.lastIndexOf(".R$");
        if (marker > 0) {
            String pkg = className.substring(0, marker);
            return intFields.containsKey(pkg) || styleableArrays.containsKey(pkg);
        }
        return false;
    }

    /**
     * Generates JVM bytecode for `<pkg>.R` or `<pkg>.R$<type>` on demand.
     */
    public byte[] generateRClassBytes(String className) {
        if (className == null) {
            return null;
        }
        if (className.endsWith(".R")) {
            String pkg = className.substring(0, className.length() - 2);
            if (!intFields.containsKey(pkg) && !styleableArrays.containsKey(pkg)) {
                return null;
            }
            return emitEmptyContainerR(className);
        }
        int marker = className.lastIndexOf(".R$");
        if (marker <= 0) {
            return null;
        }
        String pkg = className.substring(0, marker);
        String typeName = className.substring(marker + 3);
        if (!intFields.containsKey(pkg) && !styleableArrays.containsKey(pkg)) {
            return null;
        }
        if ("styleable".equals(typeName)) {
            Map<String, int[]> arrays = new HashMap<>();
            styleableArrays.getOrDefault(pkg, Map.of()).forEach((name, s) -> arrays.put(name, attrIds(s)));
            return emitStyleableClass(className, arrays, styleableIndices.getOrDefault(pkg, Map.of()));
        }
        Map<String, Integer> fields = new HashMap<>();
        for (String name : intFields.getOrDefault(pkg, Map.of()).getOrDefault(typeName, Set.of())) {
            fields.put(name, fieldId(typeName, name));
        }
        return emitIntFieldsClass(className, fields);
    }

    private static byte[] emitEmptyContainerR(String className) {
        String internal = className.replace('.', '/');
        ClassWriter cw = new ClassWriter(ClassWriter.COMPUTE_MAXS);
        cw.visit(Opcodes.V17, Opcodes.ACC_PUBLIC | Opcodes.ACC_FINAL | Opcodes.ACC_SUPER,
                internal, null, "java/lang/Object", null);
        emitDefaultCtor(cw);
        cw.visitEnd();
        return cw.toByteArray();
    }

    private static byte[] emitIntFieldsClass(String className, Map<String, Integer> fields) {
        String internal = className.replace('.', '/');
        ClassWriter cw = new ClassWriter(ClassWriter.COMPUTE_MAXS);
        cw.visit(Opcodes.V17, Opcodes.ACC_PUBLIC | Opcodes.ACC_FINAL | Opcodes.ACC_SUPER,
                internal, null, "java/lang/Object", null);
        for (String name : fields.keySet()) {
            cw.visitField(Opcodes.ACC_PUBLIC | Opcodes.ACC_STATIC, name, "I", null, null).visitEnd();
        }
        emitDefaultCtor(cw);
        if (!fields.isEmpty()) {
            MethodVisitor clinit = cw.visitMethod(Opcodes.ACC_STATIC, "<clinit>", "()V", null, null);
            clinit.visitCode();
            for (Map.Entry<String, Integer> e : fields.entrySet()) {
                pushInt(clinit, e.getValue());
                clinit.visitFieldInsn(Opcodes.PUTSTATIC, internal, e.getKey(), "I");
            }
            clinit.visitInsn(Opcodes.RETURN);
            clinit.visitMaxs(0, 0);
            clinit.visitEnd();
        }
        cw.visitEnd();
        return cw.toByteArray();
    }

    private static byte[] emitStyleableClass(
            String className, Map<String, int[]> arrays, Map<String, Integer> indices) {
        String internal = className.replace('.', '/');
        ClassWriter cw = new ClassWriter(ClassWriter.COMPUTE_MAXS);
        cw.visit(Opcodes.V17, Opcodes.ACC_PUBLIC | Opcodes.ACC_FINAL | Opcodes.ACC_SUPER,
                internal, null, "java/lang/Object", null);
        for (String name : arrays.keySet()) {
            cw.visitField(Opcodes.ACC_PUBLIC | Opcodes.ACC_STATIC, name, "[I", null, null).visitEnd();
        }
        for (String name : indices.keySet()) {
            cw.visitField(Opcodes.ACC_PUBLIC | Opcodes.ACC_STATIC, name, "I", null, null).visitEnd();
        }
        emitDefaultCtor(cw);
        if (!arrays.isEmpty() || !indices.isEmpty()) {
            MethodVisitor clinit = cw.visitMethod(Opcodes.ACC_STATIC, "<clinit>", "()V", null, null);
            clinit.visitCode();
            for (Map.Entry<String, int[]> e : arrays.entrySet()) {
                int[] arr = e.getValue();
                pushInt(clinit, arr.length);
                clinit.visitIntInsn(Opcodes.NEWARRAY, Opcodes.T_INT);
                for (int i = 0; i < arr.length; i++) {
                    clinit.visitInsn(Opcodes.DUP);
                    pushInt(clinit, i);
                    pushInt(clinit, arr[i]);
                    clinit.visitInsn(Opcodes.IASTORE);
                }
                clinit.visitFieldInsn(Opcodes.PUTSTATIC, internal, e.getKey(), "[I");
            }
            for (Map.Entry<String, Integer> e : indices.entrySet()) {
                pushInt(clinit, e.getValue());
                clinit.visitFieldInsn(Opcodes.PUTSTATIC, internal, e.getKey(), "I");
            }
            clinit.visitInsn(Opcodes.RETURN);
            clinit.visitMaxs(0, 0);
            clinit.visitEnd();
        }
        cw.visitEnd();
        return cw.toByteArray();
    }

    private static void emitDefaultCtor(ClassWriter cw) {
        MethodVisitor mv = cw.visitMethod(Opcodes.ACC_PRIVATE, "<init>", "()V", null, null);
        mv.visitCode();
        mv.visitVarInsn(Opcodes.ALOAD, 0);
        mv.visitMethodInsn(Opcodes.INVOKESPECIAL, "java/lang/Object", "<init>", "()V", false);
        mv.visitInsn(Opcodes.RETURN);
        mv.visitMaxs(1, 1);
        mv.visitEnd();
    }

    private static void pushInt(MethodVisitor mv, int value) {
        if (value >= -1 && value <= 5) {
            mv.visitInsn(Opcodes.ICONST_0 + value);
        } else if (value >= Byte.MIN_VALUE && value <= Byte.MAX_VALUE) {
            mv.visitIntInsn(Opcodes.BIPUSH, value);
        } else if (value >= Short.MIN_VALUE && value <= Short.MAX_VALUE) {
            mv.visitIntInsn(Opcodes.SIPUSH, value);
        } else {
            mv.visitLdcInsn(value);
        }
    }
}
