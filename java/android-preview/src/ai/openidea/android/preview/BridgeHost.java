package ai.openidea.android.preview;

import com.android.ide.common.rendering.api.DrawableParams;
import com.android.ide.common.rendering.api.HardwareConfig;
import com.android.ide.common.rendering.api.ILayoutPullParser;
import com.android.ide.common.rendering.api.RecyclableImage;
import com.android.ide.common.rendering.api.RenderParams;
import com.android.ide.common.rendering.api.RenderSession;
import com.android.ide.common.rendering.api.ResourceNamespace;
import com.android.ide.common.rendering.api.ResourceValue;
import com.android.ide.common.rendering.api.ResourceValueImpl;
import com.android.ide.common.rendering.api.Result;
import com.android.ide.common.rendering.api.SessionParams;
import com.android.ide.common.resources.ResourceResolver;
import com.android.ide.common.resources.configuration.FolderConfiguration;
import com.android.layoutlib.bridge.Bridge;
import com.android.layoutlib.bridge.android.RenderParamsFlags;
import com.android.resources.Density;
import com.android.resources.ResourceType;
import com.android.resources.ScreenOrientation;
import com.android.resources.ScreenRound;
import com.android.resources.ScreenSize;
import java.awt.image.BufferedImage;
import java.io.IOException;
import java.io.InputStream;
import java.lang.reflect.Field;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Enumeration;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.Callable;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.zip.ZipEntry;
import java.util.zip.ZipFile;
import javax.imageio.ImageIO;

/**
 * Owns layoutlib Bridge lifecycle, platform runtime unpacking, ResourceSystem,
 * ProjectClassLoader, and XML / Compose rendering to PNG.
 */
public final class BridgeHost {
    private static final int UI_MODE_TYPE_NORMAL = 0x01;
    private static final int UI_MODE_NIGHT_NO = 0x10;
    private static final int UI_MODE_NIGHT_YES = 0x20;
    private static final long RENDER_WATCHDOG_TIMEOUT_MS = 12_000L;

    private static int uiModeForNight(boolean night) {
        return UI_MODE_TYPE_NORMAL | (night ? UI_MODE_NIGHT_YES : UI_MODE_NIGHT_NO);
    }

    public static final class RenderOutcome {
        public final Path pngPath;
        public final int width;
        public final int height;
        public final List<Diagnostic> diagnostics;
        public final int filteredStubCount;
        public final List<ComposeSession.InspectViewInfo> viewInfos;

        public RenderOutcome(
                Path pngPath,
                int width,
                int height,
                List<Diagnostic> diagnostics,
                int filteredStubCount,
                List<ComposeSession.InspectViewInfo> viewInfos) {
            this.pngPath = pngPath;
            this.width = width;
            this.height = height;
            this.diagnostics = diagnostics;
            this.filteredStubCount = filteredStubCount;
            this.viewInfos = viewInfos != null ? viewInfos : List.of();
        }
    }

    private static final class RenderCapture {
        final BufferedImage image;
        final List<ComposeSession.InspectViewInfo> viewInfos;

        RenderCapture(BufferedImage image, List<ComposeSession.InspectViewInfo> viewInfos) {
            this.image = image;
            this.viewInfos = viewInfos;
        }
    }

    /**
     * Single permanent render thread for the lifetime of this BridgeHost.
     * layoutlib, Looper.getMainLooper(), Choreographer, and Compose's AndroidUiDispatcher.Main
     * bind to the first thread that initializes them; creating/destroying a new thread per
     * interactive session breaks every session after the first.
     */
    private final ExecutorService renderExecutor = Executors.newSingleThreadExecutor(r -> {
        Thread t = new Thread(r, "preview-layoutlib-render");
        t.setDaemon(true);
        return t;
    });
    private final Bridge bridge = new Bridge();
    private final PreviewLayoutLog bootLog = new PreviewLayoutLog();
    private ResourceSystem resourceSystem;
    private boolean initialized;

    private List<Path> resDirs = new ArrayList<>();
    private List<Path> aarResDirs = new ArrayList<>();
    private List<Path> assetDirs = new ArrayList<>();
    private List<Path> classpath = new ArrayList<>();
    private ProjectClassLoader.FilteredClasspath filteredClasspath;
    private String applicationId = "com.example.preview";
    private RClassRegistry rClassRegistry;
    private ProjectClassLoader projectClassLoader;
    private InteractiveLoop activeSession;

    private <T> T runOnRenderThread(Callable<T> task) throws Exception {
        try {
            return renderExecutor.submit(task).get();
        } catch (ExecutionException ee) {
            Throwable cause = ee.getCause();
            if (cause instanceof Exception ex) {
                throw ex;
            }
            throw new RuntimeException(cause);
        }
    }

    public synchronized void configure(
            Path engineDir,
            List<Path> resDirs,
            List<Path> aarResDirs,
            List<Path> assetDirs,
            List<Path> classpath,
            String applicationId) throws IOException {
        stopInteractiveSession();
        boolean wasInitialized = initialized;
        if (!initialized) {
            initBridge(engineDir);
        }
        List<Path> nextAarResDirs = aarResDirs != null ? new ArrayList<>(aarResDirs) : new ArrayList<>();
        boolean aarResChanged = this.rClassRegistry == null || !nextAarResDirs.equals(this.aarResDirs);
        List<Path> nextClasspath = classpath != null ? new ArrayList<>(classpath) : new ArrayList<>();
        boolean classpathEntriesChanged = this.filteredClasspath == null || !nextClasspath.equals(this.classpath);

        this.resDirs = resDirs != null ? new ArrayList<>(resDirs) : new ArrayList<>();
        this.aarResDirs = nextAarResDirs;
        this.assetDirs = assetDirs != null ? new ArrayList<>(assetDirs) : new ArrayList<>();
        this.classpath = nextClasspath;
        if (applicationId != null && !applicationId.isBlank()) {
            this.applicationId = applicationId;
        }
        if (this.projectClassLoader != null) {
            try {
                this.projectClassLoader.close();
            } catch (IOException ignored) {
            }
            this.projectClassLoader = null;
        }
        if (wasInitialized) {
            try {
                bridge.clearAllCaches(this);
            } catch (Throwable ignored) {
            }
        }
        if (aarResChanged) {
            this.rClassRegistry = new RClassRegistry();
            this.rClassRegistry.indexExplodedAars(this.aarResDirs);
        }
        if (classpathEntriesChanged) {
            this.filteredClasspath = ProjectClassLoader.filterClasspath(this.classpath);
        }
    }

    private ProjectClassLoader createScopedClassLoader(ClassLoader parent) throws IOException {
        if (this.filteredClasspath != null) {
            return ProjectClassLoader.create(this.filteredClasspath, this.rClassRegistry, parent);
        }
        return ProjectClassLoader.create(this.classpath, this.rClassRegistry, parent);
    }

    private ProjectClassLoader getOrCreateXmlClassLoader() throws IOException {
        if (this.projectClassLoader == null) {
            this.projectClassLoader = createScopedClassLoader(Bridge.class.getClassLoader());
        }
        return this.projectClassLoader;
    }

    private void initBridge(Path engineDir) throws IOException {
        Path jarsDir = Files.isDirectory(engineDir.resolve("jars")) ? engineDir.resolve("jars") : engineDir;
        Path runtimeDir = ensureRuntimeUnpacked(engineDir, jarsDir);
        Path frameworkResJar = findSingleJar(jarsDir, "layoutlib-resources-");
        if (frameworkResJar == null) {
            throw new IOException("layoutlib-resources-*.jar not found in " + jarsDir);
        }
        this.resourceSystem = new ResourceSystem(frameworkResJar, engineDir.resolve("framework-res"));

        Map<String, String> platformProperties = loadBuildProp(runtimeDir.resolve("build.prop"));
        Path fontsDir = runtimeDir.resolve("data").resolve("fonts");
        Path nativeLibDir = runtimeDir.resolve("data").resolve(nativePlatformDir()).resolve("lib64");
        Path icuFile = findIcuData(runtimeDir.resolve("data").resolve("icu"));
        Path hyphenDir = runtimeDir.resolve("data").resolve("hyphen-data");
        Path genericKcm = runtimeDir.resolve("data").resolve("keyboards").resolve("Generic.kcm");
        String[] keyboardPaths = Files.isRegularFile(genericKcm)
                ? new String[] { genericKcm.toAbsolutePath().toString() }
                : new String[0];

        Map<String, Map<String, Integer>> enumValueMap = resourceSystem.getFrameworkEnumValueMap();
        boolean ok;
        try {
            ok = runOnRenderThread(() -> bridge.init(
                    platformProperties,
                    fontsDir.toFile(),
                    nativeLibDir.toAbsolutePath().toString(),
                    icuFile.toAbsolutePath().toString(),
                    hyphenDir.toAbsolutePath().toString(),
                    keyboardPaths,
                    enumValueMap,
                    bootLog));
        } catch (IOException ioe) {
            throw ioe;
        } catch (Exception ex) {
            throw new IOException("Bridge.init() failed: " + ex, ex);
        }
        if (!ok) {
            throw new IOException("Bridge.init() returned false; check stderr logs and --add-opens flags");
        }
        this.initialized = true;
        System.err.println("[preview] Bridge initialized successfully (nativeLibDir=" + nativeLibDir + ")");
    }

    private static Path ensureRuntimeUnpacked(Path engineDir, Path jarsDir) throws IOException {
        Path runtimeDir = engineDir.resolve("runtime");
        if (Files.isRegularFile(runtimeDir.resolve("build.prop"))
                && Files.isDirectory(runtimeDir.resolve("data").resolve("fonts"))) {
            return runtimeDir;
        }
        Path runtimeJar = findRuntimeJar(jarsDir);
        if (runtimeJar == null) {
            throw new IOException("layoutlib-runtime-*.jar not found in " + jarsDir);
        }
        Path marker = runtimeDir.resolve(".runtime.fingerprint");
        String fingerprint = runtimeJar.getFileName().toString() + ":" + Files.size(runtimeJar) + ":"
                + Files.getLastModifiedTime(runtimeJar).toMillis();
        if (Files.isRegularFile(marker) && Files.readString(marker, StandardCharsets.UTF_8).trim().equals(fingerprint)) {
            return runtimeDir;
        }
        Files.createDirectories(runtimeDir);
        System.err.println("[preview] Unpacking " + runtimeJar.getFileName() + " -> " + runtimeDir);
        try (ZipFile zip = new ZipFile(runtimeJar.toFile())) {
            Enumeration<? extends ZipEntry> entries = zip.entries();
            while (entries.hasMoreElements()) {
                ZipEntry entry = entries.nextElement();
                Path target = runtimeDir.resolve(entry.getName()).normalize();
                if (!target.startsWith(runtimeDir.normalize())) {
                    continue;
                }
                if (entry.isDirectory()) {
                    Files.createDirectories(target);
                } else {
                    Files.createDirectories(target.getParent());
                    try (InputStream in = zip.getInputStream(entry)) {
                        Files.copy(in, target, java.nio.file.StandardCopyOption.REPLACE_EXISTING);
                    }
                }
            }
        }
        Files.writeString(marker, fingerprint, StandardCharsets.UTF_8);
        return runtimeDir;
    }

    private static Path findRuntimeJar(Path jarsDir) throws IOException {
        String osSuffix;
        String os = System.getProperty("os.name", "").toLowerCase(Locale.ROOT);
        String arch = System.getProperty("os.arch", "").toLowerCase(Locale.ROOT);
        boolean isArm = arch.contains("aarch64") || arch.contains("arm64");
        if (os.contains("win")) {
            osSuffix = "-win.jar";
        } else if (os.contains("mac")) {
            osSuffix = isArm ? "-mac-arm.jar" : "-mac.jar";
        } else {
            osSuffix = isArm ? "-linux-arm.jar" : "-linux.jar";
        }
        try (var stream = Files.list(jarsDir)) {
            List<Path> candidates = stream
                    .filter(p -> p.getFileName().toString().startsWith("layoutlib-runtime-")
                            && p.getFileName().toString().endsWith(".jar"))
                    .toList();
            for (Path p : candidates) {
                if (p.getFileName().toString().endsWith(osSuffix)) {
                    return p;
                }
            }
            return candidates.isEmpty() ? null : candidates.get(0);
        }
    }

    private static Path findSingleJar(Path dir, String prefix) throws IOException {
        try (var stream = Files.list(dir)) {
            return stream
                    .filter(p -> p.getFileName().toString().startsWith(prefix)
                            && p.getFileName().toString().endsWith(".jar"))
                    .findFirst()
                    .orElse(null);
        }
    }

    private static Path findIcuData(Path icuDir) throws IOException {
        try (var stream = Files.list(icuDir)) {
            return stream
                    .filter(p -> p.getFileName().toString().endsWith(".dat"))
                    .findFirst()
                    .orElseThrow(() -> new IOException("No ICU .dat file found in " + icuDir));
        }
    }

    private static String nativePlatformDir() {
        String os = System.getProperty("os.name", "").toLowerCase(Locale.ROOT);
        if (os.contains("win")) {
            return "win";
        }
        // The arm64 runtimes unpack next to the x64 ones, as `<os>-arm`.
        String arch = System.getProperty("os.arch", "").toLowerCase(Locale.ROOT);
        String suffix = arch.equals("aarch64") || arch.equals("arm64") ? "-arm" : "";
        return (os.contains("mac") ? "mac" : "linux") + suffix;
    }

    private static Map<String, String> loadBuildProp(Path buildProp) throws IOException {
        Map<String, String> props = new HashMap<>();
        if (Files.isRegularFile(buildProp)) {
            for (String line : Files.readAllLines(buildProp, StandardCharsets.UTF_8)) {
                String trimmed = line.trim();
                if (trimmed.isEmpty() || trimmed.startsWith("#")) {
                    continue;
                }
                int eq = trimmed.indexOf('=');
                if (eq > 0) {
                    props.put(trimmed.substring(0, eq).trim(), trimmed.substring(eq + 1).trim());
                }
            }
        }
        props.putIfAbsent("ro.build.version.sdk", "35");
        return props;
    }

    private static final String DEFAULT_ADAPTIVE_ICON_CIRCLE_MASK =
            "M50,0A50,50,0,1,1,50,100A50,50,0,1,1,50,0Z";

    private static String parentDirNameLower(Path file) {
        Path parent = file != null ? file.getParent() : null;
        Path name = parent != null ? parent.getFileName() : null;
        return name != null ? name.toString().toLowerCase(Locale.ROOT) : "";
    }

    private static boolean isDrawableOrMipmapDir(String dirLower) {
        return dirLower.equals("drawable")
                || dirLower.startsWith("drawable-")
                || dirLower.equals("mipmap")
                || dirLower.startsWith("mipmap-");
    }

    private static boolean isMenuDir(String dirLower) {
        return dirLower.equals("menu") || dirLower.startsWith("menu-");
    }

    public synchronized RenderOutcome renderXml(
            Path layoutFile,
            Path outPng,
            int widthPx,
            int heightPx,
            int densityDpi,
            boolean night,
            String locale,
            String theme,
            int apiLevel) throws Exception {
        ensureConfigured();
        String parentDir = parentDirNameLower(layoutFile);
        if (isDrawableOrMipmapDir(parentDir)) {
            return renderDrawable(layoutFile, outPng, widthPx, heightPx, densityDpi, night, locale, theme, apiLevel);
        }

        PreviewLayoutLog log = new PreviewLayoutLog();
        String language = extractLanguage(locale);
        FolderConfiguration folderConfig = ResourceSystem.createFolderConfiguration(
                widthPx, heightPx, densityDpi, night, locale, apiLevel);
        ResourceResolver resolver = resourceSystem.buildResolver(
                aarResDirs, resDirs, folderConfig, theme, language);
        resolver.setLogger(log);

        ILayoutPullParser parser;
        if (isMenuDir(parentDir)) {
            String syntheticMenuXml = MenuXmlPreview.buildSyntheticLayout(layoutFile, night);
            parser = LayoutPullParser.fromXml(
                    syntheticMenuXml, ResourceNamespace.RES_AUTO, layoutFile.getFileName().toString());
        } else {
            parser = LayoutPullParser.fromFile(layoutFile, ResourceNamespace.RES_AUTO);
        }
        return executeRender(
                parser,
                SessionParams.RenderingMode.NORMAL,
                resolver,
                log,
                outPng,
                widthPx,
                heightPx,
                densityDpi,
                night,
                locale,
                1.0f,
                false,
                false,
                apiLevel,
                false,
                getOrCreateXmlClassLoader());
    }

    private RenderOutcome renderDrawable(
            Path drawableFile,
            Path outPng,
            int widthPx,
            int heightPx,
            int densityDpi,
            boolean night,
            String locale,
            String theme,
            int apiLevel) throws Exception {
        PreviewLayoutLog log = new PreviewLayoutLog();
        int canvasSize = Math.max(128, Math.min(512, Math.min(widthPx, heightPx)));
        String language = extractLanguage(locale);
        FolderConfiguration folderConfig = ResourceSystem.createFolderConfiguration(
                canvasSize, canvasSize, densityDpi, night, locale, apiLevel);
        ResourceResolver resolver = resourceSystem.buildResolver(
                aarResDirs, resDirs, folderConfig, theme, language);
        resolver.setLogger(log);

        Density density = ResourceSystem.closestDensity(densityDpi);
        HardwareConfig hw = new HardwareConfig(
                canvasSize,
                canvasSize,
                density,
                densityDpi,
                densityDpi,
                ScreenSize.NORMAL,
                ScreenOrientation.PORTRAIT,
                ScreenRound.NOTROUND,
                false);
        ProjectClassLoader renderClassLoader = getOrCreateXmlClassLoader();
        PreviewLayoutlibCallback callback = new PreviewLayoutlibCallback(
                bridge, renderClassLoader, rClassRegistry, log, applicationId);
        String parentDir = parentDirNameLower(drawableFile);
        ResourceType resType = (parentDir.equals("mipmap") || parentDir.startsWith("mipmap-"))
                ? ResourceType.MIPMAP
                : ResourceType.DRAWABLE;
        String fileName = drawableFile.getFileName().toString();
        int dot = fileName.indexOf('.');
        String resName = dot > 0 ? fileName.substring(0, dot) : fileName;
        ResourceValue drawableValue = new ResourceValueImpl(
                ResourceNamespace.RES_AUTO, resType, resName, drawableFile.toAbsolutePath().toString());

        int sdk = apiLevel > 0 ? apiLevel : 35;
        DrawableParams params = new DrawableParams(
                drawableValue,
                this,
                hw,
                resolver,
                callback,
                24,
                sdk,
                log);
        params.setAssetRepository(new AssetRepositoryImpl(assetDirs));
        params.setUiMode(uiModeForNight(night));
        if (locale != null && !locale.isBlank()) {
            params.setLocale(locale);
        }
        applyPublicFlag(params, "FLAG_KEY_ADAPTIVE_ICON_MASK_PATH", DEFAULT_ADAPTIVE_ICON_CIRCLE_MASK);
        applyPublicFlag(params, "FLAG_KEY_USE_THEMED_ICON", Boolean.TRUE);

        ClassLoader previousTccl = Thread.currentThread().getContextClassLoader();
        BufferedImage image;
        RenderWatchdog.begin(RENDER_WATCHDOG_TIMEOUT_MS);
        try {
            Thread.currentThread().setContextClassLoader(renderClassLoader);
            Result result = bridge.renderDrawable(params);
            if (result == null || !result.isSuccess()) {
                String status = result != null ? String.valueOf(result.getStatus()) : "null";
                String msg = result != null ? result.getErrorMessage() : "null result";
                Throwable ex = result != null ? result.getException() : null;
                if (ex != null) {
                    ex.printStackTrace(System.err);
                }
                throw new IllegalStateException("Drawable render failed (status=" + status + "): " + msg, ex);
            }
            Object data = result.getData();
            if (!(data instanceof BufferedImage rendered)) {
                throw new IllegalStateException(
                        "Bridge.renderDrawable returned unexpected data: " + (data != null ? data.getClass() : "null"));
            }
            image = rendered;
        } finally {
            RenderWatchdog.end();
            Thread.currentThread().setContextClassLoader(previousTccl);
        }

        Path absOut = outPng.toAbsolutePath();
        if (absOut.getParent() != null) {
            Files.createDirectories(absOut.getParent());
        }
        ImageIO.write(image, "PNG", absOut.toFile());
        return new RenderOutcome(
                absOut,
                image.getWidth(),
                image.getHeight(),
                log.snapshot(),
                renderClassLoader.getFilteredStubEntries().size(),
                List.of());
    }

    @SuppressWarnings("unchecked")
    private static <T> void applyPublicFlag(RenderParams params, String flagFieldName, T value) {
        try {
            Field field = RenderParamsFlags.class.getField(flagFieldName);
            Object keyObj = field.get(null);
            if (keyObj instanceof SessionParams.Key<?> key) {
                params.setFlag((SessionParams.Key<T>) key, value);
            }
        } catch (Throwable ignored) {
        }
    }

    public synchronized RenderOutcome renderCompose(
            String fqcn,
            String method,
            Path outPng,
            Integer widthDp,
            Integer heightDp,
            int densityDpi,
            boolean night,
            String locale,
            float fontScale,
            boolean showBackground,
            String backgroundColor,
            boolean showSystemUi,
            int wallpaper,
            String device,
            String theme,
            int apiLevel,
            String previewWrapperProvider,
            String parameterProvider,
            int parameterProviderIndex) throws Exception {
        ensureConfigured();
        PreviewLayoutLog log = new PreviewLayoutLog();

        try (ProjectClassLoader renderClassLoader = createScopedClassLoader(Bridge.class.getClassLoader())) {
            if (!ComposeSession.isComposeViewAdapterAvailable(renderClassLoader)) {
                log.add("error", "MISSING_UI_TOOLING",
                        "androidx.compose.ui.tooling.ComposeViewAdapter was not found on the variant classpath. "
                                + "Add debugImplementation(\"androidx.compose.ui:ui-tooling\") to the module.");
                throw new IllegalStateException(
                        "MISSING_UI_TOOLING: androidx.compose.ui:ui-tooling is required to render Compose previews.");
            }

            ComposeSession.DeviceSpecOverride specOverride = ComposeSession.parseDeviceSpec(device);
            int effectiveDensity = densityDpi > 0
                    ? densityDpi
                    : (specOverride.densityDpi != null ? specOverride.densityDpi : 420);
            Integer effectiveWidthDp = widthDp != null ? widthDp : specOverride.widthDp;
            Integer effectiveHeightDp = heightDp != null ? heightDp : specOverride.heightDp;

            int viewportWidthDp = effectiveWidthDp != null ? effectiveWidthDp : 411;
            int viewportHeightDp = effectiveHeightDp != null ? effectiveHeightDp : 891;
            int effectiveWidthPx = Math.max(1, Math.round(viewportWidthDp * effectiveDensity / 160f));
            int effectiveHeightPx = Math.max(1, Math.round(viewportHeightDp * effectiveDensity / 160f));

            int effectiveParamIndex = ComposeSession.validateParameterProvider(
                    renderClassLoader, parameterProvider, parameterProviderIndex, log);

            if (wallpaper >= 0) {
                log.add("info", "WALLPAPER_PREVIEW",
                        "Wallpaper preset #" + wallpaper + " requested; dynamic wallpaper tinting uses theme defaults.");
            }

            String language = extractLanguage(locale);
            FolderConfiguration folderConfig = ResourceSystem.createFolderConfiguration(
                    effectiveWidthPx, effectiveHeightPx, effectiveDensity, night, locale, apiLevel);
            String effectiveTheme = (theme != null && !theme.isBlank())
                    ? theme
                    : (night ? "@android:style/Theme.Material.NoActionBar" : "@android:style/Theme.Material.Light.NoActionBar");
            ResourceResolver resolver = resourceSystem.buildResolver(
                    aarResDirs, resDirs, folderConfig, effectiveTheme, language);
            resolver.setLogger(log);

            String syntheticXml = ComposeSession.buildSyntheticXml(
                    fqcn,
                    method,
                    effectiveWidthDp,
                    effectiveHeightDp,
                    showBackground,
                    backgroundColor,
                    showSystemUi,
                    device,
                    previewWrapperProvider,
                    parameterProvider,
                    effectiveParamIndex);
            ILayoutPullParser parser = LayoutPullParser.fromXml(
                    syntheticXml, ResourceNamespace.RES_AUTO, "compose-preview.xml");
            SessionParams.RenderingMode mode =
                    ComposeSession.renderingMode(effectiveWidthDp, effectiveHeightDp, showSystemUi);

            return executeRender(
                    parser,
                    mode,
                    resolver,
                    log,
                    outPng,
                    effectiveWidthPx,
                    effectiveHeightPx,
                    effectiveDensity,
                    night,
                    locale,
                    fontScale > 0 ? fontScale : 1.0f,
                    !showBackground && !showSystemUi,
                    showSystemUi,
                    apiLevel,
                    true,
                    renderClassLoader);
        }
    }

    private RenderOutcome executeRender(
            ILayoutPullParser parser,
            SessionParams.RenderingMode renderingMode,
            ResourceResolver resolver,
            PreviewLayoutLog log,
            Path outPng,
            int widthPx,
            int heightPx,
            int densityDpi,
            boolean night,
            String locale,
            float fontScale,
            boolean transparentBg,
            boolean showSystemUi,
            int apiLevel,
            boolean isCompose,
            ProjectClassLoader classLoader) throws Exception {
        Density density = ResourceSystem.closestDensity(densityDpi);
        stopInteractiveSession();
        HardwareConfig hw = new HardwareConfig(
                widthPx,
                heightPx,
                density,
                densityDpi,
                densityDpi,
                ScreenSize.NORMAL,
                widthPx > heightPx ? ScreenOrientation.LANDSCAPE : ScreenOrientation.PORTRAIT,
                ScreenRound.NOTROUND,
                false);

        PreviewLayoutlibCallback callback = new PreviewLayoutlibCallback(
                bridge, classLoader, rClassRegistry, log, applicationId);
        int sdk = apiLevel > 0 ? apiLevel : 35;
        SessionParams params = new SessionParams(
                parser,
                renderingMode,
                this,
                hw,
                resolver,
                callback,
                24,
                sdk,
                log);
        params.setAssetRepository(new AssetRepositoryImpl(assetDirs));
        if (!showSystemUi) {
            params.setForceNoDecor();
        }
        params.setFontScale(fontScale);
        params.setUiMode(uiModeForNight(night));
        if (locale != null && !locale.isBlank()) {
            params.setLocale(locale);
        }
        if (transparentBg) {
            params.setTransparentBackground();
        }
        params.setExtendedViewInfoMode(true);
        params.setAnimatorDurationScale(isCompose ? 1.0f : 0.0f);
        params.setFlag(RenderParamsFlags.FLAG_KEY_DISABLE_BITMAP_CACHING, Boolean.TRUE);
        applyPublicFlag(params, "FLAG_KEY_RESULT_IMAGE_AUTO_SCALE", Boolean.TRUE);
        applyPublicFlag(params, "FLAG_KEY_EDGE_TO_EDGE", Boolean.valueOf(sdk >= 35));
        applyPublicFlag(params, "FLAG_KEY_USE_GESTURE_NAV", Boolean.TRUE);
        applyPublicFlag(params, "FLAG_KEY_SHOW_CUTOUT", Boolean.TRUE);
        if (isCompose) {
            params.setFlag(RenderParamsFlags.FLAG_DO_NOT_RENDER_ON_CREATE, Boolean.TRUE);
        }

        RenderCapture capture = runOnRenderThread(() -> {
            ClassLoader previousTccl = Thread.currentThread().getContextClassLoader();
            RenderSession session = null;
            RenderWatchdog.begin(RENDER_WATCHDOG_TIMEOUT_MS);
            try {
                Thread.currentThread().setContextClassLoader(classLoader);
                session = bridge.createSession(params);
                if (session == null) {
                    throw new IllegalStateException("Bridge.createSession returned null");
                }
                if (isCompose) {
                    RenderSessionCleaner.enableComposeHotReloadMode(classLoader);
                }
                Result createResult = session.getResult();
                if (createResult != null && !createResult.isSuccess()) {
                    System.err.println("[preview] createSession status=" + createResult.getStatus()
                            + " msg=" + createResult.getErrorMessage());
                    if (createResult.getException() != null) {
                        createResult.getException().printStackTrace(System.err);
                    }
                }
                Result result = isCompose ? ComposeSession.advanceAndRender(session, log) : session.render();
                if (isCompose) {
                    RenderSessionCleaner.collectHotReloadErrors(classLoader, log);
                }
                if (result == null || !result.isSuccess()) {
                    // A layout that did not inflate renders as ERROR_NOT_INFLATED without a message:
                    // the reason is in the result of creating the session.
                    if (createResult != null && !createResult.isSuccess()) {
                        result = createResult;
                    }
                    String status = result != null ? String.valueOf(result.getStatus()) : "null";
                    String msg = result != null ? result.getErrorMessage() : "null result";
                    Throwable ex = result != null ? result.getException() : null;
                    if (ex != null) {
                        ex.printStackTrace(System.err);
                    }
                    throw new IllegalStateException("Render failed (status=" + status + "): " + msg, ex);
                }
                BufferedImage renderedImg = null;
                try (RecyclableImage recyclable = session.getRecyclableImage()) {
                    if (recyclable != null && recyclable.isValid()) {
                        renderedImg = recyclable.getCopy();
                    }
                }
                if (renderedImg == null) {
                    renderedImg = session.getImage();
                }
                if (renderedImg == null) {
                    throw new IllegalStateException("RenderSession returned no image (getRecyclableImage and getImage both null)");
                }
                List<ComposeSession.InspectViewInfo> viewInfos = isCompose
                        ? ComposeSession.extractViewInfos(session)
                        : ComposeSession.extractXmlViewInfos(session);
                return new RenderCapture(renderedImg, viewInfos);
            } finally {
                RenderWatchdog.end();
                if (session != null) {
                    RenderSessionCleaner.disposeSession(session, classLoader);
                }
                Thread.currentThread().setContextClassLoader(previousTccl);
            }
        });

        BufferedImage image = capture.image;
        Path absOut = outPng.toAbsolutePath();
        if (absOut.getParent() != null) {
            Files.createDirectories(absOut.getParent());
        }
        ImageIO.write(image, "PNG", absOut.toFile());
        return new RenderOutcome(
                absOut,
                image.getWidth(),
                image.getHeight(),
                log.snapshot(),
                classLoader.getFilteredStubEntries().size(),
                capture.viewInfos);
    }

    /**
     * Starts a persistent Interactive / Animation session for a Jetpack Compose @Preview.
     */
    public synchronized InteractiveLoop startInteractiveSession(
            String fqcn,
            String method,
            Integer widthDp,
            Integer heightDp,
            int densityDpi,
            boolean night,
            String locale,
            float fontScale,
            boolean showBackground,
            String backgroundColor,
            boolean showSystemUi,
            String device,
            String theme,
            int apiLevel,
            String previewWrapperProvider,
            String parameterProvider,
            int parameterProviderIndex,
            boolean startHttpStream,
            int requestedPort,
            boolean startAutoPump,
            boolean animationClock,
            AnimationSupport.EventSink eventSink) throws Exception {
        ensureConfigured();
        stopInteractiveSession();

        PreviewLayoutLog log = new PreviewLayoutLog();
        // Each interactive/animation session gets a fresh private ProjectClassLoader (mirroring
        // Android Studio's ModuleClassLoaderManager.getPrivate()) so Compose static singletons
        // (GlobalSnapshotManager, AndroidUiDispatcher.Main) start clean on every session and
        // release all loaded Compose classes/caches when the session closes.
        ProjectClassLoader sessionClassLoader = createScopedClassLoader(Bridge.class.getClassLoader());
        boolean loopOwnsLoader = false;
        try {
            if (!ComposeSession.isComposeViewAdapterAvailable(sessionClassLoader)) {
                throw new IllegalStateException(
                        "MISSING_UI_TOOLING: androidx.compose.ui:ui-tooling is required to start an interactive Compose session.");
            }

            ComposeSession.DeviceSpecOverride specOverride = ComposeSession.parseDeviceSpec(device);
            int requestedDensity = densityDpi > 0
                    ? densityDpi
                    : (specOverride.densityDpi != null ? specOverride.densityDpi : 420);
            // Cap live interactive/animation density at 240 dpi (hdpi, 1.5x) so dp/sp layout stays
            // identical while cutting per-frame RGBA memory, Skia off-heap usage, and IPC bandwidth >3x.
            int effectiveDensity = Math.min(requestedDensity, 240);
            Integer effectiveWidthDp = widthDp != null ? widthDp : specOverride.widthDp;
            Integer effectiveHeightDp = heightDp != null ? heightDp : specOverride.heightDp;

            int viewportWidthDp = effectiveWidthDp != null ? effectiveWidthDp : 411;
            int viewportHeightDp = effectiveHeightDp != null ? effectiveHeightDp : 891;
            int effectiveWidthPx = Math.max(1, Math.round(viewportWidthDp * effectiveDensity / 160f));
            int effectiveHeightPx = Math.max(1, Math.round(viewportHeightDp * effectiveDensity / 160f));
            int effectiveParamIndex = ComposeSession.validateParameterProvider(
                    sessionClassLoader, parameterProvider, parameterProviderIndex, log);

            String language = extractLanguage(locale);
            FolderConfiguration folderConfig = ResourceSystem.createFolderConfiguration(
                    effectiveWidthPx, effectiveHeightPx, effectiveDensity, night, locale, apiLevel);
            String effectiveTheme = (theme != null && !theme.isBlank())
                    ? theme
                    : (night ? "@android:style/Theme.Material.NoActionBar" : "@android:style/Theme.Material.Light.NoActionBar");
            ResourceResolver resolver = resourceSystem.buildResolver(
                    aarResDirs, resDirs, folderConfig, effectiveTheme, language);
            resolver.setLogger(log);

            String syntheticXml = ComposeSession.buildSyntheticXml(
                    fqcn,
                    method,
                    effectiveWidthDp,
                    effectiveHeightDp,
                    showBackground,
                    backgroundColor,
                    showSystemUi,
                    device,
                    previewWrapperProvider,
                    parameterProvider,
                    effectiveParamIndex,
                    animationClock);
            ILayoutPullParser parser = LayoutPullParser.fromXml(
                    syntheticXml, ResourceNamespace.RES_AUTO, "compose-interactive.xml");
            SessionParams.RenderingMode mode =
                    ComposeSession.renderingMode(effectiveWidthDp, effectiveHeightDp, showSystemUi);

            Density density = ResourceSystem.closestDensity(effectiveDensity);
            HardwareConfig hw = new HardwareConfig(
                    effectiveWidthPx,
                    effectiveHeightPx,
                    density,
                    effectiveDensity,
                    effectiveDensity,
                    ScreenSize.NORMAL,
                    effectiveWidthPx > effectiveHeightPx ? ScreenOrientation.LANDSCAPE : ScreenOrientation.PORTRAIT,
                    ScreenRound.NOTROUND,
                    false);

            PreviewLayoutlibCallback callback = new PreviewLayoutlibCallback(
                    bridge, sessionClassLoader, rClassRegistry, log, applicationId);
            int sdk = apiLevel > 0 ? apiLevel : 35;
            SessionParams params = new SessionParams(
                    parser, mode, this, hw, resolver, callback, 24, sdk, log);
            params.setAssetRepository(new AssetRepositoryImpl(assetDirs));
            if (!showSystemUi) {
                params.setForceNoDecor();
            }
            params.setFontScale(fontScale > 0 ? fontScale : 1.0f);
            params.setUiMode(uiModeForNight(night));
            if (locale != null && !locale.isBlank()) {
                params.setLocale(locale);
            }
            if (!showBackground && !showSystemUi) {
                params.setTransparentBackground();
            }
            params.setExtendedViewInfoMode(true);
            params.setAnimatorDurationScale(1.0f);
            params.setFlag(RenderParamsFlags.FLAG_KEY_DISABLE_BITMAP_CACHING, Boolean.TRUE);
            params.setFlag(RenderParamsFlags.FLAG_DO_NOT_RENDER_ON_CREATE, Boolean.TRUE);
            applyPublicFlag(params, "FLAG_KEY_RESULT_IMAGE_AUTO_SCALE", Boolean.TRUE);
            applyPublicFlag(params, "FLAG_KEY_EDGE_TO_EDGE", Boolean.valueOf(sdk >= 35));
            applyPublicFlag(params, "FLAG_KEY_USE_GESTURE_NAV", Boolean.TRUE);
            applyPublicFlag(params, "FLAG_KEY_SHOW_CUTOUT", Boolean.TRUE);

            AnimationSupport animSupport = new AnimationSupport(eventSink);
            FrameStreamServer frameServer = startHttpStream ? new FrameStreamServer(requestedPort) : null;

            // All layoutlib sessions share BridgeHost's permanent single render thread so
            // Looper/Choreographer/AndroidUiDispatcher.Main remain valid across sessions.
            Callable<RenderSession> sessionFactory = () -> {
                RenderSession created = bridge.createSession(params);
                if (created == null) {
                    throw new IllegalStateException("Bridge.createSession returned null");
                }
                return created;
            };
            InteractiveLoop loop = new InteractiveLoop(
                    sessionFactory, renderExecutor, sessionClassLoader, log, animSupport, frameServer);
            loopOwnsLoader = true;
            try {
                loop.start(startAutoPump, animationClock);
            } catch (Throwable t) {
                loop.close();
                throw t;
            }
            this.activeSession = loop;
            return loop;
        } finally {
            if (!loopOwnsLoader) {
                try {
                    sessionClassLoader.close();
                } catch (IOException ignored) {
                }
            }
        }
    }

    public synchronized InteractiveLoop getActiveSession() {
        return activeSession;
    }

    public synchronized void stopInteractiveSession() {
        if (activeSession != null) {
            try {
                activeSession.close();
            } catch (Throwable ignored) {
            }
            activeSession = null;
        }
    }

    private void ensureConfigured() {
        if (!initialized) {
            throw new IllegalStateException("BridgeHost has not been configured");
        }
    }

    private static String extractLanguage(String locale) {
        if (locale == null || locale.isBlank()) {
            return "en";
        }
        String normalized = locale.trim().replace('_', '-');
        int dash = normalized.indexOf('-');
        return (dash > 0 ? normalized.substring(0, dash) : normalized).toLowerCase(Locale.ROOT);
    }

    public synchronized void dispose() {
        stopInteractiveSession();
        if (initialized) {
            try {
                renderExecutor.submit(() -> {
                    try {
                        bridge.clearAllCaches(this);
                    } catch (Throwable ignored) {
                    }
                    try {
                        bridge.dispose();
                    } catch (Throwable ignored) {
                    }
                }).get(2, TimeUnit.SECONDS);
            } catch (Throwable ignored) {
            }
            initialized = false;
        }
        if (projectClassLoader != null) {
            try {
                projectClassLoader.close();
            } catch (IOException ignored) {
            }
            projectClassLoader = null;
        }
        renderExecutor.shutdownNow();
    }
}
