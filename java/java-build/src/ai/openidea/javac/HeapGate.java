package ai.openidea.javac;

import java.io.File;
import java.util.List;
import java.util.function.BooleanSupplier;

/**
 * Lets only as many compilations run at once as the heap holds. Together they can need more than
 * all of it: the JVM then collects garbage without end, and a build of minutes takes hours.
 *
 * <p>The need grows with the sources: javac runs in about 130 MB plus 75 MB per megabyte of
 * source (JDK 17, 250 jars on the class path). The estimate leaves room above that, as
 * annotation processors parse everything again.
 */
final class HeapGate {
    private static final long MB = 1 << 20;
    private static final long BASE = 160 * MB;
    private static final long PER_SOURCE_BYTE = 100;

    private final long budget;
    private long reserved;
    private int running;

    HeapGate(long maxHeap) {
        // The rest is for the server itself and the collector's headroom.
        budget = maxHeap / 100 * 85;
    }

    static long need(List<String> sources) {
        long bytes = 0;
        for (String source : sources) bytes += new File(source).length();
        return BASE + bytes * PER_SOURCE_BYTE;
    }

    /** Waits until {@code need} fits; one that never does runs alone. False when cancelled first. */
    synchronized boolean enter(long need, BooleanSupplier cancelled) throws InterruptedException {
        while (running > 0 && reserved + need > budget) {
            if (cancelled.getAsBoolean()) return false;
            wait(100);
        }
        running++;
        reserved += need;
        return true;
    }

    synchronized void leave(long need) {
        running--;
        reserved -= need;
        notifyAll();
    }
}
