package ai.openidea.android.preview;

import com.android.ide.common.rendering.api.RenderSession;
import com.android.ide.common.rendering.api.Result;
import com.android.ide.common.rendering.api.SessionParams;
import com.android.ide.common.rendering.api.ViewInfo;
import java.lang.reflect.Constructor;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.util.ArrayList;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.TimeUnit;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Builds synthetic ComposeViewAdapter XML and drives first-frame Choreographer/Recomposer
 * advancement so Jetpack Compose previews render without compose-preview-renderer.
 */
public final class ComposeSession {
    public static final String COMPOSE_VIEW_ADAPTER_CLASS = "androidx.compose.ui.tooling.ComposeViewAdapter";
    private static final Pattern SPEC_WIDTH = Pattern.compile("\\bwidth\\s*=\\s*(\\d+(?:\\.\\d+)?)\\s*(dp|px)?", Pattern.CASE_INSENSITIVE);
    private static final Pattern SPEC_HEIGHT = Pattern.compile("\\bheight\\s*=\\s*(\\d+(?:\\.\\d+)?)\\s*(dp|px)?", Pattern.CASE_INSENSITIVE);
    private static final Pattern SPEC_DPI = Pattern.compile("\\bdpi\\s*=\\s*(\\d+)", Pattern.CASE_INSENSITIVE);

    public static final class DeviceSpecOverride {
        public final Integer widthDp;
        public final Integer heightDp;
        public final Integer densityDpi;

        public DeviceSpecOverride(Integer widthDp, Integer heightDp, Integer densityDpi) {
            this.widthDp = widthDp;
            this.heightDp = heightDp;
            this.densityDpi = densityDpi;
        }
    }

    /**
     * Flattened Compose UI tooling ViewInfo node carrying pixel bounds in the rendered image
     * and source file/line metadata for hover inspection and click-to-navigate.
     */
    public static final class InspectViewInfo {
        public final String name;
        public final String fileName;
        public final int lineNumber;
        public final int packageHash;
        public final int left;
        public final int top;
        public final int right;
        public final int bottom;
        public final int depth;

        public InspectViewInfo(
                String name,
                String fileName,
                int lineNumber,
                int packageHash,
                int left,
                int top,
                int right,
                int bottom,
                int depth) {
            this.name = name != null ? name : "";
            this.fileName = fileName != null ? fileName : "";
            this.lineNumber = lineNumber;
            this.packageHash = packageHash;
            this.left = left;
            this.top = top;
            this.right = right;
            this.bottom = bottom;
            this.depth = depth;
        }
    }

    private ComposeSession() {}

    public static DeviceSpecOverride parseDeviceSpec(String device) {
        if (device == null || device.isBlank()) {
            return new DeviceSpecOverride(null, null, null);
        }
        String trimmed = device.trim();
        Integer dpi = null;
        Matcher dpiM = SPEC_DPI.matcher(trimmed);
        if (dpiM.find()) {
            try {
                dpi = Integer.parseInt(dpiM.group(1));
            } catch (NumberFormatException ignored) {
            }
        }
        int effectiveDpi = (dpi != null && dpi > 0) ? dpi : 420;
        Integer w = parseSpecDimDp(SPEC_WIDTH, trimmed, effectiveDpi);
        Integer h = parseSpecDimDp(SPEC_HEIGHT, trimmed, effectiveDpi);
        if (trimmed.toLowerCase(Locale.ROOT).contains("orientation=landscape") && w != null && h != null && h > w) {
            int tmp = w;
            w = h;
            h = tmp;
        }
        return new DeviceSpecOverride(w, h, dpi);
    }

    private static Integer parseSpecDimDp(Pattern pattern, String input, int dpi) {
        Matcher m = pattern.matcher(input);
        if (!m.find()) {
            return null;
        }
        try {
            double raw = Double.parseDouble(m.group(1));
            String unit = m.group(2);
            if (unit != null && unit.equalsIgnoreCase("px")) {
                return Math.max(1, (int) Math.round(raw * 160.0 / Math.max(1, dpi)));
            }
            return Math.max(1, (int) Math.round(raw));
        } catch (NumberFormatException ignored) {
            return null;
        }
    }

    public static String normalizeBackgroundColor(String backgroundColor) {
        if (backgroundColor == null || backgroundColor.isBlank()) {
            return null;
        }
        String s = backgroundColor.trim();
        if (s.startsWith("#") || s.startsWith("@") || s.startsWith("?")) {
            return s;
        }
        try {
            long val = (s.startsWith("0x") || s.startsWith("0X"))
                    ? Long.parseUnsignedLong(s.substring(2), 16)
                    : Long.parseLong(s);
            if (val == 0L) {
                return null;
            }
            return formatBackgroundColor(val);
        } catch (NumberFormatException ignored) {
            return s;
        }
    }

    public static String formatBackgroundColor(long raw) {
        long unsigned = raw & 0xFFFFFFFFL;
        if ((unsigned & 0xFF000000L) == 0L) {
            unsigned |= 0xFF000000L;
        }
        return String.format(Locale.ROOT, "#%08X", unsigned);
    }

    public static boolean isComposeViewAdapterAvailable(ClassLoader classLoader) {
        if (classLoader == null) {
            return false;
        }
        try {
            classLoader.loadClass(COMPOSE_VIEW_ADAPTER_CLASS);
            return true;
        } catch (Throwable ignored) {
            return false;
        }
    }

    /**
     * Validates a @PreviewParameter provider class before inflation so invalid or empty
     * providers emit clear structured diagnostics instead of opaque reflection errors.
     */
    public static int validateParameterProvider(
            ClassLoader classLoader, String providerFqcn, int requestedIndex, PreviewLayoutLog log) {
        if (providerFqcn == null || providerFqcn.isBlank()) {
            return requestedIndex;
        }
        try {
            Class<?> cls = classLoader.loadClass(providerFqcn.trim());
            Constructor<?> ctor = cls.getDeclaredConstructor();
            ctor.setAccessible(true);
            Object instance = ctor.newInstance();
            Method getValues = cls.getMethod("getValues");
            Object sequence = getValues.invoke(instance);
            if (sequence == null) {
                log.add("warn", "PREVIEW_PARAMETER_EMPTY",
                        "@PreviewParameter provider " + providerFqcn + " returned null values sequence.");
                return 0;
            }
            Method iteratorMethod = sequence.getClass().getMethod("iterator");
            iteratorMethod.setAccessible(true);
            Object itObj = iteratorMethod.invoke(sequence);
            int count = 0;
            if (itObj instanceof Iterator<?> it) {
                while (it.hasNext() && count < 100) {
                    it.next();
                    count++;
                }
            }
            if (count == 0) {
                log.add("warn", "PREVIEW_PARAMETER_EMPTY",
                        "@PreviewParameter provider " + providerFqcn + " produced 0 sample values.");
                return 0;
            }
            int effectiveIndex = Math.max(0, Math.min(requestedIndex, count - 1));
            if (requestedIndex >= count) {
                log.add("warn", "PREVIEW_PARAMETER_INDEX",
                        "Requested @PreviewParameter index " + requestedIndex + " exceeds available samples ("
                                + count + ") from " + providerFqcn + "; rendering sample #" + (effectiveIndex + 1) + ".");
            } else if (count > 1) {
                log.add("info", "PREVIEW_PARAMETER_SAMPLE",
                        "Rendering sample #" + (effectiveIndex + 1) + " of " + count + " from @PreviewParameter("
                                + providerFqcn + ").");
            }
            return effectiveIndex;
        } catch (Throwable t) {
            Throwable cause = (t instanceof java.lang.reflect.InvocationTargetException ite && ite.getTargetException() != null)
                    ? ite.getTargetException()
                    : t;
            log.add("warn", "PREVIEW_PARAMETER_ERROR",
                    "Failed to inspect @PreviewParameter provider " + providerFqcn + ": " + cause);
            return Math.max(0, requestedIndex);
        }
    }

    public static String buildSyntheticXml(
            String fqcn,
            String method,
            Integer widthDp,
            Integer heightDp,
            boolean showBackground,
            String backgroundColor,
            boolean showSystemUi,
            String device,
            String previewWrapperProvider,
            String parameterProvider,
            int parameterProviderIndex) {
        return buildSyntheticXml(
                fqcn,
                method,
                widthDp,
                heightDp,
                showBackground,
                backgroundColor,
                showSystemUi,
                device,
                previewWrapperProvider,
                parameterProvider,
                parameterProviderIndex,
                false);
    }

    /**
     * @param animationClock when {@code true} sets {@code tools:animationClockStartTime="0"} so
     *     ComposeViewAdapter creates a {@code PreviewAnimationClock} and attaches
     *     {@code animate*AsState}-style animations for Animation Preview.
     */
    public static String buildSyntheticXml(
            String fqcn,
            String method,
            Integer widthDp,
            Integer heightDp,
            boolean showBackground,
            String backgroundColor,
            boolean showSystemUi,
            String device,
            String previewWrapperProvider,
            String parameterProvider,
            int parameterProviderIndex,
            boolean animationClock) {
        String composableName = (fqcn != null && !fqcn.isEmpty()) ? (fqcn + "." + method) : method;
        String widthAttr = showSystemUi
                ? "match_parent"
                : (widthDp != null ? (widthDp + "dp") : "wrap_content");
        String heightAttr = showSystemUi
                ? "match_parent"
                : (heightDp != null ? (heightDp + "dp") : "wrap_content");

        StringBuilder sb = new StringBuilder();
        sb.append("<").append(COMPOSE_VIEW_ADAPTER_CLASS).append("\n");
        sb.append("    xmlns:android=\"http://schemas.android.com/apk/res/android\"\n");
        sb.append("    xmlns:tools=\"http://schemas.android.com/tools\"\n");
        sb.append("    android:layout_width=\"").append(xmlEscape(widthAttr)).append("\"\n");
        sb.append("    android:layout_height=\"").append(xmlEscape(heightAttr)).append("\"\n");
        sb.append("    android:minWidth=\"1px\"\n");
        sb.append("    android:minHeight=\"1px\"\n");
        if (showBackground || showSystemUi) {
            String normalizedBg = normalizeBackgroundColor(backgroundColor);
            String bg = normalizedBg != null ? normalizedBg : "?android:attr/windowBackground";
            sb.append("    android:background=\"").append(xmlEscape(bg)).append("\"\n");
        }
        if (device != null && !device.isBlank()) {
            sb.append("    tools:device=\"").append(xmlEscape(device.trim())).append("\"\n");
        }
        if (previewWrapperProvider != null && !previewWrapperProvider.isBlank()) {
            sb.append("    tools:previewWrapperProviderClass=\"")
                    .append(xmlEscape(previewWrapperProvider.trim()))
                    .append("\"\n");
        }
        if (parameterProvider != null && !parameterProvider.isBlank()) {
            sb.append("    tools:parameterProviderClass=\"")
                    .append(xmlEscape(parameterProvider.trim()))
                    .append("\"\n");
            sb.append("    tools:parameterProviderIndex=\"")
                    .append(Math.max(0, parameterProviderIndex))
                    .append("\"\n");
        }
        sb.append("    tools:composableName=\"").append(xmlEscape(composableName)).append("\"");
        if (animationClock) {
            sb.append("\n    tools:animationClockStartTime=\"0\"");
        }
        sb.append(" />\n");
        return sb.toString();
    }

    public static SessionParams.RenderingMode renderingMode(
            Integer widthDp, Integer heightDp, boolean showSystemUi) {
        if (showSystemUi) {
            return SessionParams.RenderingMode.NORMAL;
        }
        if (widthDp == null && heightDp == null) {
            return SessionParams.RenderingMode.SHRINK;
        }
        if (widthDp == null) {
            return SessionParams.RenderingMode.H_SCROLL;
        }
        if (heightDp == null) {
            return SessionParams.RenderingMode.V_SCROLL;
        }
        return SessionParams.RenderingMode.NORMAL;
    }

    /**
     * Advances Choreographer/Handler callbacks and triggers render passes so Compose's
     * initial composition, Recomposer snapshot apply, and draw pass complete cleanly.
     */
    public static Result advanceAndRender(RenderSession session, PreviewLayoutLog log) {
        long bootNanos = TimeUnit.SECONDS.toNanos(1);
        long frameStepNanos = 16_666_667L;
        session.setSystemBootTimeNanos(bootNanos);
        session.setSystemTimeNanos(bootNanos);
        session.setElapsedFrameTimeNanos(0L);

        Result lastResult = session.getResult();
        for (int frame = 0; frame < 5; frame++) {
            long elapsed = frame * frameStepNanos;
            session.setSystemTimeNanos(bootNanos + elapsed);
            session.setElapsedFrameTimeNanos(elapsed);
            boolean hasMoreCallbacks = session.executeCallbacks(bootNanos + elapsed);
            lastResult = session.render();
            if (lastResult == null || !lastResult.isSuccess()) {
                break;
            }
            if (frame >= 1 && !hasMoreCallbacks) {
                break;
            }
        }

        Throwable delayed = extractDelayedException(session);
        if (delayed != null) {
            log.error("COMPOSE_EXCEPTION", "ComposeViewAdapter threw during composition/draw", delayed, null, null);
            return Result.Status.ERROR_UNKNOWN.createResult(
                    "Compose preview failed: " + delayed, delayed);
        }
        return lastResult;
    }

    /**
     * Reflectively checks ComposeViewAdapter.delayedException so exceptions caught inside
     * ComposeViewAdapter are surfaced immediately instead of silently rendering blank output.
     */
    private static Throwable extractDelayedException(RenderSession session) {
        List<ViewInfo> roots = session.getRootViews();
        if (roots == null) {
            return null;
        }
        for (ViewInfo info : roots) {
            Throwable found = findDelayedExceptionInViewTree(info);
            if (found != null) {
                return found;
            }
        }
        return null;
    }

    private static Throwable findDelayedExceptionInViewTree(ViewInfo info) {
        if (info == null) {
            return null;
        }
        Object view = info.getViewObject();
        if (view != null && COMPOSE_VIEW_ADAPTER_CLASS.equals(view.getClass().getName())) {
            try {
                Field field = view.getClass().getDeclaredField("delayedException");
                field.setAccessible(true);
                Object holder = field.get(view);
                if (holder != null) {
                    Method throwIfPresent = holder.getClass().getDeclaredMethod("throwIfPresent");
                    throwIfPresent.setAccessible(true);
                    throwIfPresent.invoke(holder);
                }
            } catch (java.lang.reflect.InvocationTargetException ite) {
                return ite.getTargetException();
            } catch (Throwable ignored) {
            }
        }
        List<ViewInfo> children = info.getChildren();
        if (children != null) {
            for (ViewInfo child : children) {
                Throwable found = findDelayedExceptionInViewTree(child);
                if (found != null) {
                    return found;
                }
            }
        }
        return null;
    }

    private static final int MAX_VIEW_INFOS = 500;

    /**
     * Extracts Compose tooling {@code ViewInfo} bounding boxes and source locations from
     * {@code ComposeViewAdapter.getViewInfos()} after rendering completes.
     */
    public static List<InspectViewInfo> extractViewInfos(RenderSession session) {
        if (session == null) {
            return List.of();
        }
        List<ViewInfo> roots = session.getRootViews();
        if (roots == null || roots.isEmpty()) {
            return List.of();
        }
        Map<String, InspectViewInfo> dedup = new LinkedHashMap<>();
        for (ViewInfo root : roots) {
            findAndExtractComposeViewInfos(root, 0, 0, dedup);
        }
        return new ArrayList<>(dedup.values());
    }

    /**
     * Extracts XML layout {@code ViewInfo} bounding boxes and source line numbers from
     * layoutlib cookies ({@code "<fileName>:<line>:<col>"}).
     */
    public static List<InspectViewInfo> extractXmlViewInfos(RenderSession session) {
        if (session == null) {
            return List.of();
        }
        List<ViewInfo> roots = session.getRootViews();
        if (roots == null || roots.isEmpty()) {
            return List.of();
        }
        Map<String, InspectViewInfo> dedup = new LinkedHashMap<>();
        for (ViewInfo root : roots) {
            collectXmlViewInfo(root, 0, 0, 0, dedup);
        }
        return new ArrayList<>(dedup.values());
    }

    private static void collectXmlViewInfo(
            ViewInfo info, int offsetX, int offsetY, int depth, Map<String, InspectViewInfo> out) {
        if (info == null || out.size() >= MAX_VIEW_INFOS) {
            return;
        }
        int left = offsetX + info.getLeft();
        int top = offsetY + info.getTop();
        int right = offsetX + info.getRight();
        int bottom = offsetY + info.getBottom();

        Object cookie = info.getCookie();
        if (cookie instanceof String s && right > left && bottom > top) {
            int lastColon = s.lastIndexOf(':');
            int prevColon = lastColon > 0 ? s.lastIndexOf(':', lastColon - 1) : -1;
            if (prevColon > 0) {
                String fileName = s.substring(0, prevColon);
                try {
                    int lineNumber = Integer.parseInt(s.substring(prevColon + 1, lastColon));
                    if (!fileName.isEmpty() && lineNumber > 0) {
                        String clsName = info.getClassName();
                        String shortName = "";
                        if (clsName != null && !clsName.isEmpty()) {
                            int dot = clsName.lastIndexOf('.');
                            shortName = dot >= 0 ? clsName.substring(dot + 1) : clsName;
                        }
                        String key = fileName + ":" + lineNumber + ":" + left + "," + top + "," + right + "," + bottom;
                        InspectViewInfo existing = out.get(key);
                        if (existing == null || depth >= existing.depth) {
                            out.put(key, new InspectViewInfo(
                                    shortName, fileName, lineNumber, -1, left, top, right, bottom, depth));
                        }
                    }
                } catch (NumberFormatException ignored) {
                }
            }
        }

        List<ViewInfo> children = info.getChildren();
        if (children != null) {
            for (ViewInfo child : children) {
                collectXmlViewInfo(child, left, top, depth + 1, out);
            }
        }
    }

    private static void findAndExtractComposeViewInfos(
            ViewInfo info, int offsetX, int offsetY, Map<String, InspectViewInfo> out) {
        if (info == null || out.size() >= MAX_VIEW_INFOS) {
            return;
        }
        int curX = offsetX + info.getLeft();
        int curY = offsetY + info.getTop();
        Object view = info.getViewObject();
        if (view != null && COMPOSE_VIEW_ADAPTER_CLASS.equals(view.getClass().getName())) {
            try {
                invokeVoidNoArg(view.getClass(), view, "processViewInfos");
                Object listObj = invokeObject(view.getClass(), view, "getViewInfos");
                if (listObj instanceof List<?> list) {
                    for (Object item : list) {
                        collectComposeViewInfo(item, curX, curY, 0, out);
                    }
                }
            } catch (Throwable ignored) {
            }
            return;
        }
        List<ViewInfo> children = info.getChildren();
        if (children != null) {
            for (ViewInfo child : children) {
                findAndExtractComposeViewInfos(child, curX, curY, out);
            }
        }
    }

    private static void collectComposeViewInfo(
            Object node, int offsetX, int offsetY, int depth, Map<String, InspectViewInfo> out) {
        if (node == null || out.size() >= MAX_VIEW_INFOS) {
            return;
        }
        try {
            Class<?> cls = node.getClass();
            String fileName = invokeString(cls, node, "getFileName");
            int lineNumber = invokeInt(cls, node, "getLineNumber", -1);
            String name = invokeString(cls, node, "getName");
            int packageHash = -1;

            Object location = invokeObject(cls, node, "getLocation");
            if (location != null) {
                Class<?> locCls = location.getClass();
                String locFile = invokeString(locCls, location, "getSourceFile");
                if ((fileName == null || fileName.isEmpty()) && locFile != null && !locFile.isEmpty()) {
                    fileName = locFile;
                }
                if (lineNumber <= 0) {
                    lineNumber = invokeInt(locCls, location, "getLineNumber", -1);
                }
                packageHash = invokeInt(locCls, location, "getPackageHash", -1);
            }

            Object bounds = invokeObject(cls, node, "getBounds");
            if (bounds != null && fileName != null && !fileName.isEmpty() && lineNumber > 0) {
                Class<?> bCls = bounds.getClass();
                int left = invokeInt(bCls, bounds, "getLeft", 0) + offsetX;
                int top = invokeInt(bCls, bounds, "getTop", 0) + offsetY;
                int right = invokeInt(bCls, bounds, "getRight", 0) + offsetX;
                int bottom = invokeInt(bCls, bounds, "getBottom", 0) + offsetY;
                if (right > left && bottom > top) {
                    String key = fileName + ":" + lineNumber + ":" + left + "," + top + "," + right + "," + bottom;
                    InspectViewInfo existing = out.get(key);
                    if (existing == null || depth >= existing.depth) {
                        out.put(key, new InspectViewInfo(
                                name, fileName, lineNumber, packageHash, left, top, right, bottom, depth));
                    }
                }
            }

            Object childrenObj = invokeObject(cls, node, "getChildren");
            if (childrenObj instanceof List<?> children) {
                for (Object child : children) {
                    collectComposeViewInfo(child, offsetX, offsetY, depth + 1, out);
                }
            }
        } catch (Throwable ignored) {
        }
    }

    private static void invokeVoidNoArg(Class<?> cls, Object target, String methodName) {
        String mangledPrefix = methodName + "$";
        for (Class<?> c = cls; c != null && c != Object.class; c = c.getSuperclass()) {
            for (Method m : c.getDeclaredMethods()) {
                if (m.getParameterCount() == 0
                        && (m.getName().equals(methodName) || m.getName().startsWith(mangledPrefix))) {
                    try {
                        m.setAccessible(true);
                        m.invoke(target);
                        return;
                    } catch (Throwable ignored) {
                    }
                }
            }
        }
    }

    private static Object invokeObject(Class<?> cls, Object target, String methodName) {
        try {
            Method m = cls.getMethod(methodName);
            m.setAccessible(true);
            return m.invoke(target);
        } catch (Throwable ignored) {
        }
        // Kotlin `internal` properties compile to mangled names like `getViewInfos$ui_tooling_release`.
        String mangledPrefix = methodName + "$";
        for (Class<?> c = cls; c != null && c != Object.class; c = c.getSuperclass()) {
            for (Method m : c.getDeclaredMethods()) {
                if (m.getParameterCount() == 0
                        && (m.getName().equals(methodName) || m.getName().startsWith(mangledPrefix))) {
                    try {
                        m.setAccessible(true);
                        return m.invoke(target);
                    } catch (Throwable ignored) {
                    }
                }
            }
        }
        // Direct backing field fallback (e.g. `getViewInfos` -> `viewInfos`).
        if (methodName.startsWith("get") && methodName.length() > 3) {
            String fieldName = Character.toLowerCase(methodName.charAt(3)) + methodName.substring(4);
            for (Class<?> c = cls; c != null && c != Object.class; c = c.getSuperclass()) {
                try {
                    Field f = c.getDeclaredField(fieldName);
                    f.setAccessible(true);
                    return f.get(target);
                } catch (Throwable ignored) {
                }
            }
        }
        return null;
    }

    private static String invokeString(Class<?> cls, Object target, String methodName) {
        Object v = invokeObject(cls, target, methodName);
        return v instanceof String s ? s : "";
    }

    private static int invokeInt(Class<?> cls, Object target, String methodName, int fallback) {
        Object v = invokeObject(cls, target, methodName);
        return v instanceof Number n ? n.intValue() : fallback;
    }

    private static String xmlEscape(String s) {
        return s.replace("&", "&amp;")
                .replace("\"", "&quot;")
                .replace("<", "&lt;")
                .replace(">", "&gt;");
    }
}
