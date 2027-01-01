package ai.openidea.android.preview;

import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpServer;
import java.awt.image.BufferedImage;
import java.awt.image.DataBufferInt;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.util.Arrays;
import java.util.HexFormat;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicLong;
import java.util.concurrent.atomic.AtomicReference;
import java.util.concurrent.locks.ReentrantLock;
import javax.imageio.ImageIO;

/**
 * Loopback-only internal HTTP frame server between the preview JVM and the Rust host
 * ({@code ide-android-preview}).
 *
 * <p>The worker pushes raw RGBA8888 frames over a persistent binary stream
 * ({@code /stream?format=raw}) to the local host process, which encodes and forwards them to
 * the UI over an {@code ide-host} IPC {@code Channel}. Browsers and webviews never connect to
 * this server directly, so no CORS headers are emitted.
 *
 * <p>Access control: bound strictly to {@code 127.0.0.1}/{@code ::1} and every request must
 * carry the per-session token in {@code X-Preview-Token} (or {@code Authorization: Bearer}).
 */
public final class FrameStreamServer implements AutoCloseable {
    public static final class FrameSnapshot {
        public final long seq;
        public final int width;
        public final int height;
        public final long pixelHash;
        /** Raw RGBA8888 pixels, row-major, {@code width * height * 4} bytes. */
        public final byte[] pixels;
        /** Optional ring-slot lock held while readers transmit {@link #pixels}. */
        final ReentrantLock bufferLock;

        private volatile byte[] pngBytes;

        public FrameSnapshot(long seq, int width, int height, long pixelHash, byte[] pixels) {
            this(seq, width, height, pixelHash, pixels, null);
        }

        FrameSnapshot(long seq, int width, int height, long pixelHash, byte[] pixels, ReentrantLock bufferLock) {
            this.seq = seq;
            this.width = width;
            this.height = height;
            this.pixelHash = pixelHash;
            this.pixels = pixels;
            this.bufferLock = bufferLock;
        }

        /** Lazily encodes the PNG only when a legacy PNG endpoint is actually requested. */
        byte[] getPngBytes() throws IOException {
            byte[] local = pngBytes;
            if (local != null) {
                return local;
            }
            synchronized (this) {
                if (pngBytes == null) {
                    if (bufferLock != null) {
                        bufferLock.lock();
                        try {
                            pngBytes = encodePng(pixels, width, height);
                        } finally {
                            bufferLock.unlock();
                        }
                    } else {
                        pngBytes = encodePng(pixels, width, height);
                    }
                }
                return pngBytes;
            }
        }
    }

    private static final String BOUNDARY = "openideaframe";
    private static final int RING_SLOTS = 3;
    private static final long KEEPALIVE_INTERVAL_NANOS = 10_000_000_000L;
    private static final byte[] KEEPALIVE_LINE = "P\n".getBytes(StandardCharsets.US_ASCII);
    private final HttpServer server;
    private final java.util.concurrent.ExecutorService executor;
    private final String loopbackHost;
    private final String token;
    private final int port;
    private final AtomicLong seq = new AtomicLong(0);
    private final AtomicReference<FrameSnapshot> latest = new AtomicReference<>();
    private final Object frameMonitor = new Object();
    private final byte[][] rgbaRing = new byte[RING_SLOTS][];
    private final ReentrantLock[] ringLocks = new ReentrantLock[RING_SLOTS];
    private int ringCursor = 0;
    private int[] argbScratch;
    private volatile boolean closed;

    public FrameStreamServer(int requestedPort) throws IOException {
        for (int i = 0; i < RING_SLOTS; i++) {
            ringLocks[i] = new ReentrantLock();
        }
        byte[] raw = new byte[16];
        new SecureRandom().nextBytes(raw);
        this.token = HexFormat.of().formatHex(raw);

        InetAddress loopback = InetAddress.getLoopbackAddress();
        this.loopbackHost = loopback.getHostAddress();
        InetSocketAddress addr = new InetSocketAddress(loopback, Math.max(0, requestedPort));
        this.server = HttpServer.create(addr, 8);
        this.port = this.server.getAddress().getPort();
        this.server.createContext("/frame", this::handleSingleFrame);
        this.server.createContext("/stream", this::handleStream);
        // A dedicated multi-thread executor: `/stream` holds its connection open for the whole
        // session, so a single-threaded executor would block `/frame` and every reconnect.
        this.executor = Executors.newCachedThreadPool(r -> {
            Thread t = new Thread(r, "preview-frame-http");
            t.setDaemon(true);
            return t;
        });
        this.server.setExecutor(this.executor);
        this.server.start();
    }

    public int getPort() {
        return port;
    }

    public String getToken() {
        return token;
    }

    public String buildEndpointUrl(String path) {
        StringBuilder sb = new StringBuilder();
        sb.append("http").append("://").append(loopbackHost).append(':').append(port).append(path);
        return sb.toString();
    }

    public String getFrameUrl() {
        return buildEndpointUrl("/frame");
    }

    public String getStreamUrl() {
        return buildEndpointUrl("/stream");
    }

    public FrameSnapshot getLatest() {
        return latest.get();
    }

    public FrameSnapshot publish(BufferedImage image, long pixelHash) throws IOException {
        int w = image.getWidth();
        int h = image.getHeight();
        int byteLen = w * h * 4;

        // Pick an unlocked ring slot to reuse its RGBA byte[] without blocking on slow HTTP readers.
        int chosenSlot = -1;
        for (int attempt = 0; attempt < RING_SLOTS; attempt++) {
            int idx = (ringCursor + attempt) % RING_SLOTS;
            if (ringLocks[idx].tryLock()) {
                chosenSlot = idx;
                ringCursor = (idx + 1) % RING_SLOTS;
                break;
            }
        }

        FrameSnapshot snap;
        if (chosenSlot >= 0) {
            ReentrantLock slotLock = ringLocks[chosenSlot];
            try {
                byte[] buf = rgbaRing[chosenSlot];
                if (buf == null || buf.length != byteLen) {
                    buf = new byte[byteLen];
                    rgbaRing[chosenSlot] = buf;
                }
                toRgba(image, buf);
                snap = new FrameSnapshot(seq.incrementAndGet(), w, h, pixelHash, buf, slotLock);
            } finally {
                slotLock.unlock();
            }
        } else {
            byte[] buf = new byte[byteLen];
            toRgba(image, buf);
            snap = new FrameSnapshot(seq.incrementAndGet(), w, h, pixelHash, buf, null);
        }

        latest.set(snap);
        synchronized (frameMonitor) {
            frameMonitor.notifyAll();
        }
        return snap;
    }

    private void toRgba(BufferedImage image, byte[] out) {
        int w = image.getWidth();
        int h = image.getHeight();
        int count = w * h;
        int[] argb = null;
        if (image.getType() == BufferedImage.TYPE_INT_ARGB) {
            var db = image.getRaster().getDataBuffer();
            if (db instanceof DataBufferInt dbi && dbi.getOffset() == 0 && dbi.getData().length >= count) {
                argb = dbi.getData();
            }
        }
        if (argb == null) {
            if (argbScratch == null || argbScratch.length != count) {
                argbScratch = new int[count];
            }
            argb = argbScratch;
            image.getRGB(0, 0, w, h, argb, 0, w);
        }
        int j = 0;
        for (int i = 0; i < count; i++) {
            int p = argb[i];
            out[j++] = (byte) (p >> 16);
            out[j++] = (byte) (p >> 8);
            out[j++] = (byte) p;
            out[j++] = (byte) (p >>> 24);
        }
    }

    private static byte[] encodePng(byte[] rgba, int w, int h) throws IOException {
        int count = w * h;
        int[] argb = new int[count];
        for (int i = 0, j = 0; i < count; i++, j += 4) {
            int r = rgba[j] & 0xff;
            int g = rgba[j + 1] & 0xff;
            int b = rgba[j + 2] & 0xff;
            int a = rgba[j + 3] & 0xff;
            argb[i] = (a << 24) | (r << 16) | (g << 8) | b;
        }
        BufferedImage img = new BufferedImage(w, h, BufferedImage.TYPE_INT_ARGB);
        img.setRGB(0, 0, w, h, argb, 0, w);
        ByteArrayOutputStream baos = new ByteArrayOutputStream(64 * 1024);
        ImageIO.write(img, "PNG", baos);
        return baos.toByteArray();
    }

    private static String queryParam(String rawQuery, String key) {
        if (rawQuery == null) {
            return null;
        }
        for (String pair : rawQuery.split("&")) {
            int eq = pair.indexOf('=');
            if (eq > 0 && key.equals(pair.substring(0, eq))) {
                return pair.substring(eq + 1);
            }
        }
        return null;
    }

    private static String header(HttpExchange ex, String name) {
        String value = ex.getRequestHeaders().getFirst(name);
        return value != null ? value.trim() : null;
    }

    private boolean isAuthorized(HttpExchange ex) {
        String presented = header(ex, "X-Preview-Token");
        if (presented == null) {
            String authorization = header(ex, "Authorization");
            if (authorization != null && authorization.regionMatches(true, 0, "Bearer ", 0, 7)) {
                presented = authorization.substring(7).trim();
            }
        }
        return presented != null && token.equals(presented);
    }

    private void handleSingleFrame(HttpExchange ex) throws IOException {
        try {
            ex.getResponseHeaders().set("Cache-Control", "no-store");
            if (!"GET".equalsIgnoreCase(ex.getRequestMethod())) {
                ex.sendResponseHeaders(405, -1);
                return;
            }
            if (!isAuthorized(ex)) {
                ex.sendResponseHeaders(403, -1);
                return;
            }
            String query = ex.getRequestURI().getRawQuery();
            FrameSnapshot snap = latest.get();
            if (snap == null) {
                ex.sendResponseHeaders(204, -1);
                return;
            }
            if ("raw".equalsIgnoreCase(queryParam(query, "format"))) {
                String after = queryParam(query, "after");                ex.getResponseHeaders().set("X-Frame-Seq", Long.toString(snap.seq));
                if (after != null && after.equals(Long.toString(snap.seq))) {
                    ex.sendResponseHeaders(204, -1);
                    return;
                }
                ex.getResponseHeaders().set("Content-Type", "application/octet-stream");
                ex.getResponseHeaders().set("X-Frame-Width", Integer.toString(snap.width));
                ex.getResponseHeaders().set("X-Frame-Height", Integer.toString(snap.height));
                if (snap.bufferLock != null) {
                    snap.bufferLock.lock();
                }
                try {
                    ex.sendResponseHeaders(200, snap.pixels.length);
                    try (OutputStream os = ex.getResponseBody()) {
                        os.write(snap.pixels);
                    }
                } finally {
                    if (snap.bufferLock != null) {
                        snap.bufferLock.unlock();
                    }
                }
                return;
            }
            byte[] png = snap.getPngBytes();
            ex.getResponseHeaders().set("Content-Type", "image/png");
            ex.getResponseHeaders().set("X-Frame-Seq", Long.toString(snap.seq));
            ex.getResponseHeaders().set("X-Frame-Width", Integer.toString(snap.width));
            ex.getResponseHeaders().set("X-Frame-Height", Integer.toString(snap.height));
            ex.sendResponseHeaders(200, png.length);
            try (OutputStream os = ex.getResponseBody()) {
                os.write(png);
            }
        } finally {
            ex.close();
        }
    }

    private void handleStream(HttpExchange ex) throws IOException {
        try {
            ex.getResponseHeaders().set("Cache-Control", "no-store");
            if (!"GET".equalsIgnoreCase(ex.getRequestMethod())) {
                ex.sendResponseHeaders(405, -1);
                return;
            }
            if (!isAuthorized(ex)) {
                ex.sendResponseHeaders(403, -1);
                return;
            }
            String query = ex.getRequestURI().getRawQuery();
            if ("raw".equalsIgnoreCase(queryParam(query, "format"))) {
                handleRawStream(ex);
            } else {
                handlePngStream(ex);
            }
        } catch (IOException ignored) {
            // Client disconnected.
        } finally {
            ex.close();
        }
    }

    /**
     * Pushes binary frames as a chunked octet-stream: an ASCII header line
     * {@code "F <seq> <width> <height>\n"} followed by {@code width * height * 4} raw RGBA
     * bytes. The browser reads the stream with {@code fetch}/{@code ReadableStream}, so no
     * multipart boundary workaround or per-frame image decoding is involved.
     */
    private void handleRawStream(HttpExchange ex) throws IOException {
        ex.getResponseHeaders().set("Content-Type", "application/octet-stream");
        ex.sendResponseHeaders(200, 0);
        OutputStream os = ex.getResponseBody();
        long lastSentSeq = -1;
        long lastWriteNanos = System.nanoTime();
        while (!closed) {
            FrameSnapshot snap = latest.get();
            if (snap == null || snap.seq == lastSentSeq) {
                if (System.nanoTime() - lastWriteNanos >= KEEPALIVE_INTERVAL_NANOS) {
                    os.write(KEEPALIVE_LINE);
                    os.flush();
                    lastWriteNanos = System.nanoTime();
                }
                synchronized (frameMonitor) {
                    if (closed) {
                        break;
                    }
                    try {
                        frameMonitor.wait(500);
                    } catch (InterruptedException ie) {
                        Thread.currentThread().interrupt();
                        break;
                    }
                }
                continue;
            }
            if (snap.bufferLock != null) {
                snap.bufferLock.lock();
            }
            try {
                byte[] header = ("F " + snap.seq + " " + snap.width + " " + snap.height + "\n")
                        .getBytes(StandardCharsets.US_ASCII);
                os.write(header);
                os.write(snap.pixels);
                os.flush();
            } finally {
                if (snap.bufferLock != null) {
                    snap.bufferLock.unlock();
                }
            }
            lastSentSeq = snap.seq;
            lastWriteNanos = System.nanoTime();
        }
    }

    /** Legacy multipart PNG stream kept for external clients and fallback diagnostics. */
    private void handlePngStream(HttpExchange ex) throws IOException {
        ex.getResponseHeaders().set("Content-Type", "multipart/x-mixed-replace; boundary=" + BOUNDARY);
        ex.sendResponseHeaders(200, 0);
        OutputStream os = ex.getResponseBody();
        long lastSentSeq = -1;
        while (!closed) {
            FrameSnapshot snap = latest.get();
            if (snap == null || snap.seq == lastSentSeq) {
                synchronized (frameMonitor) {
                    if (closed) {
                        break;
                    }
                    try {
                        frameMonitor.wait(500);
                    } catch (InterruptedException ie) {
                        Thread.currentThread().interrupt();
                        break;
                    }
                }
                continue;
            }
            byte[] png = snap.getPngBytes();
            String header = "--" + BOUNDARY + "\r\n"
                    + "Content-Type: image/png\r\n"
                    + "Content-Length: " + png.length + "\r\n"
                    + "X-Frame-Seq: " + snap.seq + "\r\n\r\n";
            byte[] headerBytes = header.getBytes(StandardCharsets.US_ASCII);
            byte[] trailer = "\r\n".getBytes(StandardCharsets.US_ASCII);
            os.write(headerBytes);
            os.write(png);
            os.write(trailer);
            // WebView2/Chromium's multipart image loader only decodes a part once the next
            // part's headers arrive. Repeating the same part immediately flushes the current
            // frame to the screen even when no newer frame is published (idle session).
            os.write(headerBytes);
            os.write(png);
            os.write(trailer);
            os.flush();
            lastSentSeq = snap.seq;
        }
    }

    @Override
    public void close() {
        closed = true;
        latest.set(null);
        synchronized (frameMonitor) {
            frameMonitor.notifyAll();
        }
        try {
            server.stop(0);
        } catch (Throwable ignored) {
        }
        executor.shutdownNow();
        Arrays.fill(rgbaRing, null);
        argbScratch = null;
    }
}
