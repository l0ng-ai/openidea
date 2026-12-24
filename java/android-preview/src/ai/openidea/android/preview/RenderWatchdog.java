package ai.openidea.android.preview;

import java.util.concurrent.TimeUnit;

/**
 * Cooperative timeout/cancellation watchdog invoked by instrumented project classes
 * during preview rendering so infinite loops or runaway recomposition abort cleanly
 * without killing the resident layoutlib JVM worker.
 */
public final class RenderWatchdog {
    private static volatile boolean cancelled;
    private static volatile long deadlineNanos;

    private RenderWatchdog() {}

    public static final class RenderInterruptedException extends Error {
        public RenderInterruptedException(String message) {
            super(message);
        }
    }

    public static void begin(long timeoutMs) {
        cancelled = false;
        deadlineNanos = timeoutMs > 0
                ? System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(timeoutMs)
                : 0L;
    }

    public static void cancel() {
        cancelled = true;
    }

    public static void end() {
        deadlineNanos = 0L;
        cancelled = false;
    }

    /**
     * Called from instrumented method entries and loop back-edges in project classes.
     */
    public static void check() {
        if (cancelled) {
            throw new RenderInterruptedException("Preview render was cancelled");
        }
        long deadline = deadlineNanos;
        if (deadline != 0L && System.nanoTime() > deadline) {
            throw new RenderInterruptedException(
                    "Preview render timed out (possible infinite loop or unbounded recomposition)");
        }
    }
}
