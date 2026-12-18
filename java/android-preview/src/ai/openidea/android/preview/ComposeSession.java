package ai.openidea.android.preview;

import com.android.ide.common.rendering.api.RenderSession;
import com.android.ide.common.rendering.api.Result;
import com.android.ide.common.rendering.api.SessionParams;
import com.android.ide.common.rendering.api.ViewInfo;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.util.List;
import java.util.concurrent.TimeUnit;

/**
 * Builds synthetic ComposeViewAdapter XML and drives first-frame Choreographer/Recomposer
 * advancement so Jetpack Compose previews render without compose-preview-renderer.
 */
public final class ComposeSession {
    public static final String COMPOSE_VIEW_ADAPTER_CLASS = "androidx.compose.ui.tooling.ComposeViewAdapter";

    private ComposeSession() {}

    public static String buildSyntheticXml(
            String fqcn,
            String method,
            Integer widthDp,
            Integer heightDp,
            boolean showBackground,
            String backgroundColor) {
        String composableName = (fqcn != null && !fqcn.isEmpty()) ? (fqcn + "." + method) : method;
        String widthAttr = widthDp != null ? (widthDp + "dp") : "wrap_content";
        String heightAttr = heightDp != null ? (heightDp + "dp") : "wrap_content";

        StringBuilder sb = new StringBuilder();
        sb.append("<").append(COMPOSE_VIEW_ADAPTER_CLASS).append("\n");
        sb.append("    xmlns:android=\"http://schemas.android.com/apk/res/android\"\n");
        sb.append("    xmlns:tools=\"http://schemas.android.com/tools\"\n");
        sb.append("    android:layout_width=\"").append(xmlEscape(widthAttr)).append("\"\n");
        sb.append("    android:layout_height=\"").append(xmlEscape(heightAttr)).append("\"\n");
        if (showBackground) {
            String bg = (backgroundColor != null && !backgroundColor.isBlank())
                    ? backgroundColor.trim()
                    : "?android:attr/windowBackground";
            sb.append("    android:background=\"").append(xmlEscape(bg)).append("\"\n");
        }
        sb.append("    tools:composableName=\"").append(xmlEscape(composableName)).append("\" />\n");
        return sb.toString();
    }

    public static SessionParams.RenderingMode renderingMode(Integer widthDp, Integer heightDp) {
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
            session.executeCallbacks(bootNanos + elapsed);
            lastResult = session.render();
            if (lastResult != null && !lastResult.isSuccess()) {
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
