package ai.openidea.android.preview;

import com.android.ide.common.rendering.api.RenderSession;
import com.android.ide.common.rendering.api.Result;
import com.android.ide.common.rendering.api.SessionParams;
import com.android.ide.common.rendering.api.ViewInfo;
import java.lang.reflect.Constructor;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.util.Iterator;
import java.util.List;
import java.util.Locale;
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
        sb.append("    tools:composableName=\"").append(xmlEscape(composableName)).append("\" />\n");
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
        for (int frame = 0; frame < 3; frame++) {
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

    private static String xmlEscape(String s) {
        return s.replace("&", "&amp;")
                .replace("\"", "&quot;")
                .replace("<", "&lt;")
                .replace(">", "&gt;");
    }
}
