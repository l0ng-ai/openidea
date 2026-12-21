package ai.openidea.android.preview;

import com.android.layoutlib.bridge.Bridge;
import java.lang.reflect.Method;

/**
 * Runtime hook invoked by ASM-wrapped custom View lifecycle methods so a throwing custom View
 * logs a layoutlib error instead of crashing the entire preview render session.
 */
public final class ViewGuard {
    private ViewGuard() {}

    public static void onViewMethodError(Object target, String methodName, Throwable error) {
        if (error instanceof RenderWatchdog.RenderInterruptedException interrupted) {
            throw interrupted;
        }
        try {
            var log = Bridge.getLog();
            if (log != null) {
                log.error("broken", methodName + " error", error, null, null);
            }
        } catch (Throwable ignored) {
        }
        if ("onMeasure".equals(methodName) && target != null) {
            try {
                Class<?> viewClass = Class.forName("android.view.View", false, Bridge.class.getClassLoader());
                if (viewClass.isInstance(target)) {
                    Method setMeasured = viewClass.getDeclaredMethod("setMeasuredDimension", int.class, int.class);
                    setMeasured.setAccessible(true);
                    setMeasured.invoke(target, 0, 0);
                }
            } catch (Throwable ignored) {
            }
        }
    }
}
