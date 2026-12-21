package ai.openidea.android.preview;

import java.util.List;
import java.util.concurrent.CopyOnWriteArrayList;

/**
 * Static parent-classloader hook invoked by ASM-instrumented
 * {@code androidx.compose.ui.tooling.animation.PreviewAnimationClock}.
 *
 * Loaded parent-first by {@link ProjectClassLoader} so project-scoped Compose tooling
 * classes can report animation subscriptions without referencing Android Studio internals.
 */
public final class AnimationHook {
    public interface Listener {
        void onSubscribe(Object clock, Object animation);

        void onUnsubscribe(Object clock, Object animation);
    }

    private static final List<Listener> LISTENERS = new CopyOnWriteArrayList<>();

    private AnimationHook() {}

    public static void addListener(Listener listener) {
        if (listener != null) {
            LISTENERS.add(listener);
        }
    }

    public static void removeListener(Listener listener) {
        if (listener != null) {
            LISTENERS.remove(listener);
        }
    }

    public static void onSubscribe(Object clock, Object animation) {
        if (animation == null) {
            return;
        }
        for (Listener listener : LISTENERS) {
            try {
                listener.onSubscribe(clock, animation);
            } catch (Throwable t) {
                System.err.println("[preview] AnimationHook.onSubscribe listener error: " + t);
            }
        }
    }

    public static void onUnsubscribe(Object clock, Object animation) {
        if (animation == null) {
            return;
        }
        for (Listener listener : LISTENERS) {
            try {
                listener.onUnsubscribe(clock, animation);
            } catch (Throwable t) {
                System.err.println("[preview] AnimationHook.onUnsubscribe listener error: " + t);
            }
        }
    }
}
