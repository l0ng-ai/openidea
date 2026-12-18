package ai.openidea.junit;

import java.io.ByteArrayOutputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.function.Supplier;

/**
 * System.out / System.err: reported with the running test, or printed outside one, on every
 * flush (each print of the auto-flushing streams), so the console follows a running test.
 */
final class Capture extends OutputStream {
    private final Reporter report;
    private final String kind;
    /** The running test's message attributes, {@code null} outside a test. */
    private final Supplier<String> owner;
    private final ByteArrayOutputStream buffer = new ByteArrayOutputStream();

    Capture(Reporter report, String kind, Supplier<String> owner) {
        this.report = report;
        this.kind = kind;
        this.owner = owner;
    }

    @Override
    public synchronized void write(int b) {
        buffer.write(b);
    }

    @Override
    public synchronized void write(byte[] b, int off, int len) {
        buffer.write(b, off, len);
    }

    @Override
    public void flush() {
        drain();
    }

    synchronized void drain() {
        if (buffer.size() == 0) return;
        String text = new String(buffer.toByteArray(), StandardCharsets.UTF_8);
        buffer.reset();
        String own = owner.get();
        if (own != null) report.message(kind, own + Reporter.attr("out", text));
        else report.print(text);
    }
}
