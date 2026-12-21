package ai.openidea.android.preview;

import java.io.File;
import java.io.IOException;
import java.io.InputStream;
import java.net.URL;
import java.net.URLClassLoader;
import java.net.URLConnection;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Enumeration;
import java.util.HashSet;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;
import java.util.zip.ZipFile;
import org.objectweb.asm.ClassReader;
import org.objectweb.asm.ClassVisitor;
import org.objectweb.asm.ClassWriter;
import org.objectweb.asm.Label;
import org.objectweb.asm.MethodVisitor;
import org.objectweb.asm.Opcodes;
import org.objectweb.asm.Type;
import org.objectweb.asm.commons.ClassRemapper;
import org.objectweb.asm.commons.Remapper;

/**
 * Controlled project class loader:
 * 1. Hard-filters Android SDK stub android.jar entries from project classpaths.
 * 2. Forces JDK, Android framework (from layoutlib.jar), and layoutlib-api packages parent-first.
 * 3. Loads project classes, AndroidX, Compose, Material3, and project Kotlin/Coroutines child-first
 *    so project Kotlin/stdlib versions never conflict with the host's sdk-common runtime.
 */
public final class ProjectClassLoader extends URLClassLoader {
    private static final String[] PARENT_FIRST_PREFIXES = {
        "java.",
        "javax.",
        "sun.",
        "jdk.",
        "org.w3c.",
        "org.xml.",
        "org.xmlpull.",
        "org.kxml2.",
        "android.",
        "com.android.internal.",
        "com.android.layoutlib.",
        "com.android.ide.common.rendering.",
        "com.android.resources.",
        "dalvik.",
        "libcore.",
        "ai.openidea.android.preview.",
    };

    private final List<Path> acceptedEntries;
    private final List<Path> filteredStubEntries;
    private final List<String> rInnerClassNames;
    private final RClassRegistry rClassRegistry;
    private volatile boolean rClassesIndexed;

    private ProjectClassLoader(
            URL[] urls,
            ClassLoader parent,
            List<Path> acceptedEntries,
            List<Path> filteredStubEntries,
            List<String> rInnerClassNames,
            RClassRegistry rClassRegistry) {
        super(urls, parent);
        this.acceptedEntries = Collections.unmodifiableList(acceptedEntries);
        this.filteredStubEntries = Collections.unmodifiableList(filteredStubEntries);
        this.rInnerClassNames = Collections.unmodifiableList(rInnerClassNames);
        this.rClassRegistry = rClassRegistry;
    }

    /**
     * Pre-filtered classpath URLs, stub diagnostics, and cached {@code R$*} class names so
     * creating per-render or per-session {@link ProjectClassLoader} instances never re-opens
     * hundreds of classpath jars via ZipFile.
     */
    public static final class FilteredClasspath {
        private final URL[] urls;
        private final List<Path> acceptedEntries;
        private final List<Path> filteredStubEntries;
        private final List<String> rInnerClassNames;

        private FilteredClasspath(
                URL[] urls,
                List<Path> acceptedEntries,
                List<Path> filteredStubEntries,
                List<String> rInnerClassNames) {
            this.urls = urls;
            this.acceptedEntries = Collections.unmodifiableList(acceptedEntries);
            this.filteredStubEntries = Collections.unmodifiableList(filteredStubEntries);
            this.rInnerClassNames = Collections.unmodifiableList(rInnerClassNames);
        }

        public List<String> getRInnerClassNames() {
            return rInnerClassNames;
        }
    }

    public static FilteredClasspath filterClasspath(List<Path> rawClasspath) throws IOException {
        List<Path> accepted = new ArrayList<>();
        List<Path> filtered = new ArrayList<>();
        List<URL> urls = new ArrayList<>();
        Set<Path> seen = new LinkedHashSet<>();
        Set<String> rInnerClassNames = new LinkedHashSet<>();

        if (rawClasspath != null) {
            for (Path entry : rawClasspath) {
                if (entry == null || !Files.exists(entry)) {
                    continue;
                }
                Path normalized = entry.toAbsolutePath().normalize();
                if (!seen.add(normalized)) {
                    continue;
                }
                if (isStubAndroidJar(normalized)) {
                    filtered.add(normalized);
                    System.err.println("[preview] Filtered stub android.jar from classpath: " + normalized);
                    continue;
                }
                accepted.add(normalized);
                urls.add(normalized.toUri().toURL());
                collectRInnerClassNames(normalized, rInnerClassNames);
            }
        }
        return new FilteredClasspath(
                urls.toArray(new URL[0]), accepted, filtered, new ArrayList<>(rInnerClassNames));
    }

    private static void collectRInnerClassNames(Path entry, Set<String> out) {
        if (Files.isDirectory(entry)) {
            try (var stream = Files.walk(entry)) {
                stream.filter(Files::isRegularFile).forEach(p -> {
                    String rel = entry.relativize(p).toString().replace('\\', '/');
                    maybeCollectRClass(rel, out);
                });
            } catch (IOException ignored) {
            }
        } else if (Files.isRegularFile(entry) && entry.getFileName().toString().endsWith(".jar")) {
            try (ZipFile zip = new ZipFile(entry.toFile())) {
                var entries = zip.entries();
                while (entries.hasMoreElements()) {
                    maybeCollectRClass(entries.nextElement().getName(), out);
                }
            } catch (IOException ignored) {
            }
        }
    }

    private static void maybeCollectRClass(String entryName, Set<String> out) {
        if (!entryName.endsWith(".class")) {
            return;
        }
        int slash = entryName.lastIndexOf('/');
        String simple = slash >= 0 ? entryName.substring(slash + 1) : entryName;
        if (!simple.startsWith("R$")) {
            return;
        }
        String className = entryName.substring(0, entryName.length() - ".class".length()).replace('/', '.');
        out.add(className);
    }

    public static ProjectClassLoader create(
            FilteredClasspath filtered, RClassRegistry rClassRegistry, ClassLoader parent) {
        return new ProjectClassLoader(
                filtered.urls.clone(),
                parent,
                filtered.acceptedEntries,
                filtered.filteredStubEntries,
                filtered.rInnerClassNames,
                rClassRegistry);
    }

    public static ProjectClassLoader create(
            List<Path> rawClasspath, RClassRegistry rClassRegistry, ClassLoader parent) throws IOException {
        return create(filterClasspath(rawClasspath), rClassRegistry, parent);
    }

    /**
     * Detects Android SDK stub android.jar (contains android/os/Build.class without layoutlib Bridge).
     */
    public static boolean isStubAndroidJar(Path path) {
        if (!Files.isRegularFile(path)) {
            return false;
        }
        String fileName = path.getFileName().toString().toLowerCase();
        if (!fileName.endsWith(".jar")) {
            return false;
        }
        String full = path.toString().replace('\\', '/').toLowerCase();
        if (fileName.equals("android.jar") && full.contains("/platforms/android-")) {
            return true;
        }
        try (ZipFile zip = new ZipFile(path.toFile())) {
            boolean hasAndroidBuild = zip.getEntry("android/os/Build.class") != null
                    || zip.getEntry("android/view/View.class") != null;
            if (!hasAndroidBuild) {
                return false;
            }
            boolean isLayoutlib = zip.getEntry("com/android/layoutlib/bridge/Bridge.class") != null;
            return !isLayoutlib;
        } catch (IOException ignored) {
            return false;
        }
    }

    public List<Path> getAcceptedEntries() {
        return acceptedEntries;
    }

    public List<Path> getFilteredStubEntries() {
        return filteredStubEntries;
    }

    public List<String> getRInnerClassNames() {
        return rInnerClassNames;
    }

    public boolean isRClassesIndexed() {
        return rClassesIndexed;
    }

    public void markRClassesIndexed() {
        this.rClassesIndexed = true;
    }

    public boolean hasLoadedClass(String name) {
        return findLoadedClass(name) != null;
    }

    private static boolean isParentFirst(String name) {
        for (String prefix : PARENT_FIRST_PREFIXES) {
            if (name.startsWith(prefix)) {
                return true;
            }
        }
        return false;
    }

    @Override
    protected Class<?> loadClass(String name, boolean resolve) throws ClassNotFoundException {
        synchronized (getClassLoadingLock(name)) {
            Class<?> loaded = findLoadedClass(name);
            if (loaded != null) {
                if (resolve) {
                    resolveClass(loaded);
                }
                return loaded;
            }

            if (isRemappedBuildClass(name)) {
                Class<?> buildClass = defineRemappedBuildClass(name);
                if (resolve) {
                    resolveClass(buildClass);
                }
                return buildClass;
            }

            if (isParentFirst(name)) {
                return super.loadClass(name, resolve);
            }

            try {
                Class<?> found = findClass(name);
                if (resolve) {
                    resolveClass(found);
                }
                return found;
            } catch (ClassNotFoundException ignored) {
                return super.loadClass(name, resolve);
            }
        }
    }

    private static boolean isRemappedBuildClass(String name) {
        return "android.os.Build".equals(name) || name.startsWith("android.os.Build$");
    }

    /**
     * layoutlib.jar ships android.os.Build renamed to android.os._Original_Build so host
     * loaders can re-define android.os.Build per session. Remap it on demand with ASM.
     */
    private Class<?> defineRemappedBuildClass(String name) throws ClassNotFoundException {
        String suffix = name.substring("android.os.Build".length());
        String originalResource = "android/os/_Original_Build" + suffix + ".class";
        ClassLoader parent = getParent();
        try (InputStream in = parent != null ? parent.getResourceAsStream(originalResource) : null) {
            if (in == null) {
                throw new ClassNotFoundException(name);
            }
            ClassReader reader = new ClassReader(in);
            ClassWriter writer = new ClassWriter(0);
            Remapper remapper = new Remapper() {
                @Override
                public String map(String internalName) {
                    if ("android/os/_Original_Build".equals(internalName)) {
                        return "android/os/Build";
                    }
                    if (internalName.startsWith("android/os/_Original_Build$")) {
                        return "android/os/Build" + internalName.substring("android/os/_Original_Build".length());
                    }
                    return internalName;
                }
            };
            reader.accept(new ClassRemapper(writer, remapper), 0);
            byte[] bytes = writer.toByteArray();
            return defineClass(name, bytes, 0, bytes.length);
        } catch (IOException e) {
            throw new ClassNotFoundException("Failed to remap " + name, e);
        }
    }

    private static final String PREVIEW_ANIMATION_CLOCK_CLASS =
            "androidx.compose.ui.tooling.animation.PreviewAnimationClock";
    private static final String GAP_WORKER_CLASS = "androidx.recyclerview.widget.GapWorker";
    private static final String FONTS_CONTRACT_COMPAT_CLASS = "androidx.core.provider.FontsContractCompat";
    private static final String REQUEST_EXECUTOR_CLASS = "androidx.core.provider.RequestExecutor";
    private static final String JB_PREVIEW_PARAM_PROVIDER_INTERNAL =
            "org/jetbrains/compose/ui/tooling/preview/PreviewParameterProvider";
    private static final String ANDROIDX_PREVIEW_PARAM_PROVIDER_INTERNAL =
            "androidx/compose/ui/tooling/preview/PreviewParameterProvider";
    private static final byte[] JB_PREVIEW_PARAM_PROVIDER_BYTES =
            JB_PREVIEW_PARAM_PROVIDER_INTERNAL.getBytes(StandardCharsets.UTF_8);

    @Override
    protected Class<?> findClass(String name) throws ClassNotFoundException {
        if (PREVIEW_ANIMATION_CLOCK_CLASS.equals(name)) {
            Class<?> instrumented = defineInstrumentedPreviewAnimationClock(name);
            if (instrumented != null) {
                return instrumented;
            }
        } else if (GAP_WORKER_CLASS.equals(name)) {
            Class<?> patched = definePatchedGapWorker(name);
            if (patched != null) {
                return patched;
            }
        } else if (FONTS_CONTRACT_COMPAT_CLASS.equals(name)) {
            Class<?> patched = definePatchedFontsContractCompat(name);
            if (patched != null) {
                return patched;
            }
        } else if (REQUEST_EXECUTOR_CLASS.equals(name)) {
            Class<?> patched = definePatchedRequestExecutor(name);
            if (patched != null) {
                return patched;
            }
        } else if (shouldTransformProjectClass(name)) {
            Class<?> transformed = defineTransformedProjectClass(name);
            if (transformed != null) {
                return transformed;
            }
        }
        try {
            return super.findClass(name);
        } catch (ClassNotFoundException e) {
            if (rClassRegistry != null && rClassRegistry.canSynthesize(name)) {
                byte[] bytes = rClassRegistry.generateRClassBytes(name);
                if (bytes != null) {
                    return defineClass(name, bytes, 0, bytes.length);
                }
            }
            throw e;
        }
    }

    /**
     * Instruments {@code PreviewAnimationClock.notifySubscribe/notifyUnsubscribe} with ASM so
     * subscribed Compose animations are forwarded to {@link AnimationHook}.
     */
    private Class<?> defineInstrumentedPreviewAnimationClock(String name) {
        String resource = name.replace('.', '/') + ".class";
        URL url = findResource(resource);
        if (url == null) {
            return null;
        }
        try (InputStream in = openResourceNoCache(url)) {
            ClassReader reader = new ClassReader(in);
            ClassWriter writer = new ClassWriter(ClassWriter.COMPUTE_MAXS);
            ClassVisitor cv = new ClassVisitor(Opcodes.ASM9, writer) {
                @Override
                public MethodVisitor visitMethod(
                        int access, String methodName, String descriptor, String signature, String[] exceptions) {
                    MethodVisitor mv = super.visitMethod(access, methodName, descriptor, signature, exceptions);
                    boolean isSubscribe = "notifySubscribe".equals(methodName);
                    boolean isUnsubscribe = "notifyUnsubscribe".equals(methodName);
                    if (!isSubscribe && !isUnsubscribe) {
                        return mv;
                    }
                    String hookMethod = isSubscribe ? "onSubscribe" : "onUnsubscribe";
                    return new MethodVisitor(Opcodes.ASM9, mv) {
                        @Override
                        public void visitCode() {
                            super.visitCode();
                            mv.visitVarInsn(Opcodes.ALOAD, 0);
                            mv.visitVarInsn(Opcodes.ALOAD, 1);
                            mv.visitMethodInsn(
                                    Opcodes.INVOKESTATIC,
                                    "ai/openidea/android/preview/AnimationHook",
                                    hookMethod,
                                    "(Ljava/lang/Object;Ljava/lang/Object;)V",
                                    false);
                        }
                    };
                }
            };
            reader.accept(cv, 0);
            byte[] bytes = writer.toByteArray();
            System.err.println("[preview] ASM-instrumented " + PREVIEW_ANIMATION_CLOCK_CLASS);
            return defineClass(name, bytes, 0, bytes.length);
        } catch (Throwable t) {
            System.err.println("[preview] Failed to instrument PreviewAnimationClock: " + t);
            return null;
        }
    }

    private static boolean shouldTransformProjectClass(String name) {
        return !name.startsWith("kotlin.")
                && !name.startsWith("kotlinx.")
                && !name.startsWith("androidx.")
                && !name.startsWith("com.google.")
                && !name.startsWith("org.jetbrains.")
                && !name.startsWith("io.ktor.")
                && !name.startsWith("coil3.")
                && !name.startsWith("ai.openidea.");
    }

    /**
     * Single-pass ASM transform for project classes:
     * 1. Injects cooperative timeout checks ({@link RenderWatchdog#check()}) at method entries
     *    and loop back-edges so infinite loops abort cleanly without killing the JVM worker.
     * 2. No-ops {@code finalize()} and guards custom View lifecycle methods ({@code onMeasure},
     *    {@code onLayout}, {@code onDraw}, {@code onFinishInflate}) with {@link ViewGuard} so a
     *    throwing custom View logs an error instead of crashing the preview session.
     * 3. Remaps JetBrains Compose Multiplatform {@code PreviewParameterProvider} references to
     *    AndroidX {@code PreviewParameterProvider} when present.
     */
    private Class<?> defineTransformedProjectClass(String name) {
        String resource = name.replace('.', '/') + ".class";
        URL url = findResource(resource);
        if (url == null) {
            return null;
        }
        try (InputStream in = openResourceNoCache(url)) {
            byte[] raw = in.readAllBytes();
            boolean needsKmpRemap = containsBytes(raw, JB_PREVIEW_PARAM_PROVIDER_BYTES);
            ClassReader reader = new ClassReader(raw);
            ClassWriter writer = new ClassWriter(reader, 0);
            ClassVisitor visitor = new ClassVisitor(Opcodes.ASM9, writer) {
                private String internalClassName;
                private String superClassName;
                private boolean isInterface;

                @Override
                public void visit(
                        int version,
                        int access,
                        String className,
                        String signature,
                        String superName,
                        String[] interfaces) {
                    this.internalClassName = className;
                    this.superClassName = superName;
                    this.isInterface = (access & Opcodes.ACC_INTERFACE) != 0;
                    super.visit(version, access, className, signature, superName, interfaces);
                }

                @Override
                public MethodVisitor visitMethod(
                        int access, String mName, String descriptor, String signature, String[] exceptions) {
                    if (!isInterface
                            && "finalize".equals(mName)
                            && "()V".equals(descriptor)
                            && (access & (Opcodes.ACC_ABSTRACT | Opcodes.ACC_NATIVE | Opcodes.ACC_STATIC)) == 0) {
                        MethodVisitor stub = super.visitMethod(access, mName, descriptor, signature, exceptions);
                        if (stub != null) {
                            stub.visitCode();
                            stub.visitInsn(Opcodes.RETURN);
                            stub.visitMaxs(0, 1);
                            stub.visitEnd();
                        }
                        return new MethodVisitor(Opcodes.ASM9) {};
                    }
                    String targetName = mName;
                    int targetAccess = access;
                    if (!isInterface
                            && superClassName != null
                            && !"java/lang/Object".equals(superClassName)
                            && isGuardedViewMethod(mName, descriptor)
                            && (access & (Opcodes.ACC_PUBLIC | Opcodes.ACC_PROTECTED)) != 0
                            && (access & (Opcodes.ACC_ABSTRACT | Opcodes.ACC_NATIVE | Opcodes.ACC_STATIC)) == 0) {
                        emitGuardedViewWrapper(access, mName, descriptor, signature, exceptions);
                        targetName = mName + "_OpenIdeaOriginal";
                        targetAccess = (access & ~(Opcodes.ACC_PUBLIC | Opcodes.ACC_PROTECTED)) | Opcodes.ACC_PRIVATE;
                    }
                    MethodVisitor mv = super.visitMethod(targetAccess, targetName, descriptor, signature, exceptions);
                    if (mv == null
                            || "<clinit>".equals(mName)
                            || "<init>".equals(mName)
                            || (access & (Opcodes.ACC_ABSTRACT | Opcodes.ACC_NATIVE)) != 0) {
                        return mv;
                    }
                    return new MethodVisitor(Opcodes.ASM9, mv) {
                        private final Set<Label> visitedLabels = new HashSet<>();

                        @Override
                        public void visitCode() {
                            super.visitCode();
                            super.visitMethodInsn(
                                    Opcodes.INVOKESTATIC,
                                    "ai/openidea/android/preview/RenderWatchdog",
                                    "check",
                                    "()V",
                                    false);
                        }

                        @Override
                        public void visitLabel(Label label) {
                            visitedLabels.add(label);
                            super.visitLabel(label);
                        }

                        @Override
                        public void visitJumpInsn(int opcode, Label label) {
                            if (visitedLabels.contains(label)) {
                                super.visitMethodInsn(
                                        Opcodes.INVOKESTATIC,
                                        "ai/openidea/android/preview/RenderWatchdog",
                                        "check",
                                        "()V",
                                        false);
                            }
                            super.visitJumpInsn(opcode, label);
                        }
                    };
                }

                private void emitGuardedViewWrapper(
                        int access, String mName, String descriptor, String signature, String[] exceptions) {
                    MethodVisitor mw = super.visitMethod(access, mName, descriptor, signature, exceptions);
                    if (mw == null) {
                        return;
                    }
                    Type[] argTypes = Type.getArgumentTypes(descriptor);
                    Label tryStart = new Label();
                    Label tryEnd = new Label();
                    Label tryHandler = new Label();
                    Label exit = new Label();
                    mw.visitCode();
                    mw.visitTryCatchBlock(tryStart, tryEnd, tryHandler, "java/lang/Throwable");
                    mw.visitLabel(tryStart);
                    mw.visitVarInsn(Opcodes.ALOAD, 0);
                    int localSlot = 1;
                    for (Type argType : argTypes) {
                        mw.visitVarInsn(argType.getOpcode(Opcodes.ILOAD), localSlot);
                        localSlot += argType.getSize();
                    }
                    mw.visitMethodInsn(
                            Opcodes.INVOKESPECIAL,
                            internalClassName,
                            mName + "_OpenIdeaOriginal",
                            descriptor,
                            false);
                    mw.visitLabel(tryEnd);
                    mw.visitJumpInsn(Opcodes.GOTO, exit);
                    mw.visitLabel(tryHandler);
                    mw.visitFrame(Opcodes.F_SAME1, 0, null, 1, new Object[] { "java/lang/Throwable" });
                    int throwableSlot = localSlot++;
                    mw.visitVarInsn(Opcodes.ASTORE, throwableSlot);
                    mw.visitVarInsn(Opcodes.ALOAD, 0);
                    mw.visitLdcInsn(mName);
                    mw.visitVarInsn(Opcodes.ALOAD, throwableSlot);
                    mw.visitMethodInsn(
                            Opcodes.INVOKESTATIC,
                            "ai/openidea/android/preview/ViewGuard",
                            "onViewMethodError",
                            "(Ljava/lang/Object;Ljava/lang/String;Ljava/lang/Throwable;)V",
                            false);
                    mw.visitLabel(exit);
                    mw.visitFrame(Opcodes.F_SAME, 0, null, 0, null);
                    mw.visitInsn(Opcodes.RETURN);
                    mw.visitMaxs(Math.max(argTypes.length + 1, 3), localSlot);
                    mw.visitEnd();
                }
            };
            if (needsKmpRemap) {
                Remapper remapper = new Remapper() {
                    @Override
                    public String map(String internalName) {
                        if (JB_PREVIEW_PARAM_PROVIDER_INTERNAL.equals(internalName)) {
                            return ANDROIDX_PREVIEW_PARAM_PROVIDER_INTERNAL;
                        }
                        return internalName;
                    }
                };
                visitor = new ClassRemapper(visitor, remapper);
            }
            reader.accept(visitor, 0);
            byte[] bytes = writer.toByteArray();
            return defineClass(name, bytes, 0, bytes.length);
        } catch (Throwable t) {
            System.err.println("[preview] Failed to transform project class " + name + ": " + t);
            return null;
        }
    }

    /**
     * No-ops RecyclerView's {@code GapWorker.run()} and {@code postFromTraversal(...)} so
     * preview sessions never leak background prefetch threads inside layoutlib.
     */
    private Class<?> definePatchedGapWorker(String name) {
        String resource = name.replace('.', '/') + ".class";
        URL url = findResource(resource);
        if (url == null) {
            return null;
        }
        try (InputStream in = openResourceNoCache(url)) {
            ClassReader reader = new ClassReader(in);
            ClassWriter writer = new ClassWriter(ClassWriter.COMPUTE_MAXS);
            ClassVisitor cv = new ClassVisitor(Opcodes.ASM9, writer) {
                @Override
                public MethodVisitor visitMethod(
                        int access, String methodName, String descriptor, String signature, String[] exceptions) {
                    MethodVisitor mv = super.visitMethod(access, methodName, descriptor, signature, exceptions);
                    boolean isRun = "run".equals(methodName) && "()V".equals(descriptor);
                    boolean isPost = "postFromTraversal".equals(methodName) && descriptor.endsWith(")V");
                    if ((!isRun && !isPost) || (access & (Opcodes.ACC_ABSTRACT | Opcodes.ACC_NATIVE)) != 0) {
                        return mv;
                    }
                    if (mv != null) {
                        mv.visitCode();
                        mv.visitInsn(Opcodes.RETURN);
                        mv.visitMaxs(0, 0);
                        mv.visitEnd();
                    }
                    return new MethodVisitor(Opcodes.ASM9) {};
                }
            };
            reader.accept(cv, 0);
            byte[] bytes = writer.toByteArray();
            return defineClass(name, bytes, 0, bytes.length);
        } catch (Throwable t) {
            System.err.println("[preview] Failed to patch GapWorker: " + t);
            return null;
        }
    }

    /**
     * No-ops {@code FontsContractCompat.requestFont(...)} void overloads so downloadable font
     * IPC calls degrade gracefully instead of crashing inside layoutlib.
     */
    private Class<?> definePatchedFontsContractCompat(String name) {
        String resource = name.replace('.', '/') + ".class";
        URL url = findResource(resource);
        if (url == null) {
            return null;
        }
        try (InputStream in = openResourceNoCache(url)) {
            ClassReader reader = new ClassReader(in);
            ClassWriter writer = new ClassWriter(ClassWriter.COMPUTE_MAXS);
            ClassVisitor cv = new ClassVisitor(Opcodes.ASM9, writer) {
                @Override
                public MethodVisitor visitMethod(
                        int access, String methodName, String descriptor, String signature, String[] exceptions) {
                    MethodVisitor mv = super.visitMethod(access, methodName, descriptor, signature, exceptions);
                    if (!"requestFont".equals(methodName)
                            || !descriptor.endsWith(")V")
                            || (access & (Opcodes.ACC_ABSTRACT | Opcodes.ACC_NATIVE)) != 0) {
                        return mv;
                    }
                    if (mv != null) {
                        mv.visitCode();
                        mv.visitInsn(Opcodes.RETURN);
                        mv.visitMaxs(0, 0);
                        mv.visitEnd();
                    }
                    return new MethodVisitor(Opcodes.ASM9) {};
                }
            };
            reader.accept(cv, 0);
            byte[] bytes = writer.toByteArray();
            return defineClass(name, bytes, 0, bytes.length);
        } catch (Throwable t) {
            System.err.println("[preview] Failed to patch FontsContractCompat: " + t);
            return null;
        }
    }

    private static boolean isGuardedViewMethod(String name, String descriptor) {
        return ("onLayout".equals(name) && "(ZIIII)V".equals(descriptor))
                || ("onMeasure".equals(name) && "(II)V".equals(descriptor))
                || ("onDraw".equals(name) && "(Landroid/graphics/Canvas;)V".equals(descriptor))
                || ("onFinishInflate".equals(name) && "()V".equals(descriptor));
    }

    /**
     * No-ops {@code androidx.core.provider.RequestExecutor.execute(...)} void overloads so
     * downloadable font requests never spawn leaked background executor threads inside layoutlib.
     */
    private Class<?> definePatchedRequestExecutor(String name) {
        String resource = name.replace('.', '/') + ".class";
        URL url = findResource(resource);
        if (url == null) {
            return null;
        }
        try (InputStream in = openResourceNoCache(url)) {
            ClassReader reader = new ClassReader(in);
            ClassWriter writer = new ClassWriter(ClassWriter.COMPUTE_MAXS);
            ClassVisitor cv = new ClassVisitor(Opcodes.ASM9, writer) {
                @Override
                public MethodVisitor visitMethod(
                        int access, String methodName, String descriptor, String signature, String[] exceptions) {
                    MethodVisitor mv = super.visitMethod(access, methodName, descriptor, signature, exceptions);
                    if (!"execute".equals(methodName)
                            || !descriptor.endsWith(")V")
                            || (access & (Opcodes.ACC_ABSTRACT | Opcodes.ACC_NATIVE)) != 0) {
                        return mv;
                    }
                    if (mv != null) {
                        mv.visitCode();
                        mv.visitInsn(Opcodes.RETURN);
                        mv.visitMaxs(0, 0);
                        mv.visitEnd();
                    }
                    return new MethodVisitor(Opcodes.ASM9) {};
                }
            };
            reader.accept(cv, 0);
            byte[] bytes = writer.toByteArray();
            return defineClass(name, bytes, 0, bytes.length);
        } catch (Throwable t) {
            System.err.println("[preview] Failed to patch RequestExecutor: " + t);
            return null;
        }
    }

    private static InputStream openResourceNoCache(URL url) throws IOException {
        URLConnection conn = url.openConnection();
        conn.setUseCaches(false);
        return conn.getInputStream();
    }

    private static boolean containsBytes(byte[] haystack, byte[] needle) {
        if (needle.length == 0 || haystack.length < needle.length) {
            return false;
        }
        byte first = needle[0];
        int limit = haystack.length - needle.length;
        outer: for (int i = 0; i <= limit; i++) {
            if (haystack[i] != first) {
                continue;
            }
            for (int j = 1; j < needle.length; j++) {
                if (haystack[i + j] != needle[j]) {
                    continue outer;
                }
            }
            return true;
        }
        return false;
    }
    @Override
    public URL getResource(String name) {
        URL local = findResource(name);
        return local != null ? local : super.getResource(name);
    }

    @Override
    public Enumeration<URL> getResources(String name) throws IOException {
        List<URL> combined = new ArrayList<>();
        Enumeration<URL> local = findResources(name);
        while (local.hasMoreElements()) {
            combined.add(local.nextElement());
        }
        ClassLoader parent = getParent();
        if (parent != null) {
            Enumeration<URL> fromParent = parent.getResources(name);
            while (fromParent.hasMoreElements()) {
                URL url = fromParent.nextElement();
                if (!combined.contains(url)) {
                    combined.add(url);
                }
            }
        }
        return Collections.enumeration(combined);
    }
}
