package ai.openidea.android.preview;

import com.android.ide.common.rendering.api.RecyclableImage;
import com.android.ide.common.rendering.api.RenderSession;
import com.android.ide.common.rendering.api.Result;
import com.android.ide.common.rendering.api.ViewInfo;
import java.awt.Component;
import java.awt.Graphics2D;
import java.awt.event.InputEvent;
import java.awt.event.KeyEvent;
import java.awt.image.BufferedImage;
import java.io.IOException;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.Callable;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicLong;

/**
 * Owns a persistent layoutlib {@link RenderSession} for Interactive Mode and Animation Preview.
 *
 * All layoutlib mutations and renders run strictly on a single dedicated thread with the
 * project's context class loader. A timed ~30fps frame pump advances Compose ripples,
 * animations, and LaunchedEffects, automatically idling once consecutive frames stabilize.
 */
public final class InteractiveLoop implements AutoCloseable {
    public static final long ACTIVE_FRAME_INTERVAL_MS = 33L;
    public static final int IDLE_STABLE_FRAMES = 15;
    private static final long MIN_EVENT_STEP_NANOS = TimeUnit.MILLISECONDS.toNanos(16L);
    private static final long ANIMATION_CALLBACK_STEP_NANOS = TimeUnit.MILLISECONDS.toNanos(1L);
    private static final int CANCEL_OFFSCREEN_COORD = -10_000;
    private static final Component AWT_KEY_SOURCE = new Component() {};

    private final Callable<RenderSession> sessionFactory;
    private volatile RenderSession session;
    /**
     * Reused ARGB frame buffer that every rendered frame is copied into once. Hashing and the
     * raw RGBA conversion both read from this buffer, so a changed frame is copied and
     * serialized exactly once instead of allocating a fresh copy per frame.
     */
    private BufferedImage frameBuffer;
    private Graphics2D frameGraphics;
    private int[] frameData;
    private boolean hasFrame;
    private final ClassLoader projectClassLoader;
    private final PreviewLayoutLog log;
    private final AnimationSupport animationSupport;
    private final FrameStreamServer frameServer;
    /** Shared permanent render executor owned by BridgeHost; never shut down here. */
    private final ExecutorService renderExecutor;
    private final ScheduledExecutorService pumpScheduler;

    private final long bootNanos = TimeUnit.SECONDS.toNanos(1);
    private volatile long sessionStartWallNanos = 0L;
    private final AtomicLong clockOffsetNanos = new AtomicLong(0L);
    private final AtomicLong lastClockNanos = new AtomicLong(0L);
    private final AtomicLong lastPublishedHash = new AtomicLong(0L);
    private final AtomicInteger stableFrameCount = new AtomicInteger(0);
    private final AtomicInteger totalFramesRendered = new AtomicInteger(0);
    private final AtomicBoolean activePump = new AtomicBoolean(false);
    private final AtomicBoolean idleEntered = new AtomicBoolean(false);
    private final AtomicBoolean closed = new AtomicBoolean(false);
    private volatile boolean animationMode = false;
    private volatile ScheduledFuture<?> pumpTask;

    public InteractiveLoop(
            Callable<RenderSession> sessionFactory,
            ExecutorService renderExecutor,
            ClassLoader projectClassLoader,
            PreviewLayoutLog log,
            AnimationSupport animationSupport,
            FrameStreamServer frameServer) {
        this.sessionFactory = sessionFactory;
        this.renderExecutor = renderExecutor;
        this.projectClassLoader = projectClassLoader;
        this.log = log;
        this.animationSupport = animationSupport;
        this.frameServer = frameServer;
        this.pumpScheduler = Executors.newSingleThreadScheduledExecutor(r -> {
            Thread t = new Thread(r, "preview-frame-pump");
            t.setDaemon(true);
            return t;
        });
    }

    public FrameStreamServer.FrameSnapshot start(boolean startAutoPump) throws Exception {
        return start(startAutoPump, false);
    }

    public FrameStreamServer.FrameSnapshot start(boolean startAutoPump, boolean isAnimationMode) throws Exception {
        this.animationMode = isAnimationMode;
        FrameStreamServer.FrameSnapshot initial = runOnRenderThread(() -> {
            if (session == null) {
                session = sessionFactory.call();
                RenderSessionCleaner.enableComposeHotReloadMode(projectClassLoader);
            }
            RenderSession s = session;
            s.setSystemBootTimeNanos(bootNanos);
            s.setSystemTimeNanos(bootNanos);
            s.setElapsedFrameTimeNanos(0L);
            Result res = ComposeSession.advanceAndRender(s, log);
            if (res == null || !res.isSuccess()) {
                throw new IllegalStateException("Initial interactive render failed: "
                        + (res != null ? res.getErrorMessage() : "null"));
            }
            long warmupElapsed = 4L * 16_666_667L;
            clockOffsetNanos.set(warmupElapsed);
            lastClockNanos.set(warmupElapsed);
            sessionStartWallNanos = System.nanoTime();
            s.execute(() -> grantWindowFocus(s));
            long focusElapsed = advanceClockFloor(MIN_EVENT_STEP_NANOS);
            long focusNow = bootNanos + focusElapsed;
            s.setSystemTimeNanos(focusNow);
            s.setElapsedFrameTimeNanos(focusElapsed);
            s.executeCallbacks(focusNow);
            s.render();
            RenderSessionCleaner.collectHotReloadErrors(projectClassLoader, log);
            s.execute(() -> animationSupport.attachSession(s));
            return captureAndPublish(true);
        });
        if (startAutoPump && !isAnimationMode) {
            wakePump();
        }
        return initial;
    }

    /**
     * Returns true 1:1 monotonic wall-clock elapsed time since session start (matching Android
     * Studio's RealTimeSessionClock), so touch MotionEvent timestamps and Choreographer frame
     * times share one consistent real-time clock without distorting VelocityTracker or long-press.
     */
    private long currentRealTimeElapsedNanos() {
        long startWall = sessionStartWallNanos;
        long wallDelta = startWall > 0L ? Math.max(0L, System.nanoTime() - startWall) : 0L;
        long candidate = clockOffsetNanos.get() + wallDelta;
        return lastClockNanos.accumulateAndGet(candidate, Math::max);
    }

    /**
     * Strictly advances the monotonic session clock by at least {@code minStepNanos}, used for
     * deterministic CLI frame stepping and monotonic animation callback flushes.
     */
    private long advanceClockFloor(long minStepNanos) {
        long step = Math.max(1L, minStepNanos);
        long startWall = sessionStartWallNanos;
        long wallDelta = startWall > 0L ? Math.max(0L, System.nanoTime() - startWall) : 0L;
        long base = clockOffsetNanos.addAndGet(step) + wallDelta;
        return lastClockNanos.accumulateAndGet(base, (prev, cand) -> Math.max(prev + step, cand));
    }

    public String getFrameUrl() {
        return frameServer != null ? frameServer.getFrameUrl() : null;
    }

    public String getStreamUrl() {
        return frameServer != null ? frameServer.getStreamUrl() : null;
    }

    /** Per-session bearer token for the frame endpoints; sent as {@code X-Preview-Token}. */
    public String getFrameToken() {
        return frameServer != null ? frameServer.getToken() : null;
    }

    public AnimationSupport getAnimationSupport() {
        return animationSupport;
    }

    public int getTotalFramesRendered() {
        return totalFramesRendered.get();
    }

    public boolean hasEnteredIdle() {
        return idleEntered.get();
    }

    public void sendTouch(String action, int x, int y) throws Exception {
        boolean isCancel = action != null && "cancel".equalsIgnoreCase(action.trim());
        RenderSession.TouchEventType type = parseTouchAction(action);
        boolean dragging = !isCancel && type == RenderSession.TouchEventType.DRAG;
        boolean releasing = isCancel || type == RenderSession.TouchEventType.RELEASE;
        runOnRenderThread(() -> {
            long elapsed = currentRealTimeElapsedNanos();
            long nowNanos = bootNanos + elapsed;
            session.setSystemTimeNanos(nowNanos);
            session.setElapsedFrameTimeNanos(elapsed);
            if (isCancel) {
                // layoutlib's TouchEventType lacks ACTION_CANCEL; move far outside bounds before
                // releasing so pressed targets cancel without firing click handlers.
                session.triggerTouchEvent(RenderSession.TouchEventType.DRAG, CANCEL_OFFSCREEN_COORD, CANCEL_OFFSCREEN_COORD);
                session.triggerTouchEvent(RenderSession.TouchEventType.RELEASE, CANCEL_OFFSCREEN_COORD, CANCEL_OFFSCREEN_COORD);
            } else {
                session.triggerTouchEvent(type, x, y);
            }
            if (!dragging) {
                // Dispatch callbacks and paint immediately on press/release; during drags, only
                // feed MotionEvents to layoutlib and let the 30fps frame pump coalesce traversal
                // and rendering on the real-time clock (matching Android Studio's interaction model).
                session.executeCallbacks(nowNanos);
                session.render();
                if (releasing && !isCancel) {
                    long followElapsed = advanceClockFloor(MIN_EVENT_STEP_NANOS);
                    long followNow = bootNanos + followElapsed;
                    session.setSystemTimeNanos(followNow);
                    session.setElapsedFrameTimeNanos(followElapsed);
                    session.executeCallbacks(followNow);
                    session.render();
                }
                captureAndPublish(false);
            }
            return null;
        });
        if (!animationMode) {
            wakePump();
        }
    }

    public void sendKey(String keyName) throws Exception {
        if (keyName == null || keyName.isEmpty()) {
            return;
        }
        runOnRenderThread(() -> {
            long downElapsed = currentRealTimeElapsedNanos();
            long downNanos = bootNanos + downElapsed;
            long downMillis = TimeUnit.NANOSECONDS.toMillis(downNanos);
            session.setSystemTimeNanos(downNanos);
            session.setElapsedFrameTimeNanos(downElapsed);

            if (keyName.startsWith("TEXT:") && keyName.length() > 5) {
                String text = keyName.substring(5);
                boolean committed = commitTextToFocusedInputConnection(text, false);
                if (!committed) {
                    for (int i = 0; i < text.length(); i++) {
                        char ch = text.charAt(i);
                        KeyEvent typed = new KeyEvent(
                                AWT_KEY_SOURCE, KeyEvent.KEY_TYPED, downMillis + i, 0, KeyEvent.VK_UNDEFINED, ch);
                        session.triggerKeyEvent(typed);
                    }
                    session.executeCallbacks(downNanos);
                }
            } else {
                AwtKeySpec spec = resolveAwtKeySpec(keyName);
                if (spec != null) {
                    if (spec.vkCode != KeyEvent.VK_UNDEFINED) {
                        KeyEvent pressed = new KeyEvent(
                                AWT_KEY_SOURCE, KeyEvent.KEY_PRESSED, downMillis, spec.modifiersEx, spec.vkCode, spec.keyChar);
                        session.triggerKeyEvent(pressed);
                        session.executeCallbacks(downNanos);
                        if (spec.printable) {
                            KeyEvent typed = new KeyEvent(
                                    AWT_KEY_SOURCE, KeyEvent.KEY_TYPED, downMillis + 4L, spec.modifiersEx, KeyEvent.VK_UNDEFINED, spec.keyChar);
                            session.triggerKeyEvent(typed);
                            session.executeCallbacks(downNanos);
                        }
                        long upElapsed = advanceClockFloor(MIN_EVENT_STEP_NANOS);
                        long upNanos = bootNanos + upElapsed;
                        session.setSystemTimeNanos(upNanos);
                        session.setElapsedFrameTimeNanos(upElapsed);
                        KeyEvent released = new KeyEvent(
                                AWT_KEY_SOURCE, KeyEvent.KEY_RELEASED, downMillis + 16L, spec.modifiersEx, spec.vkCode, spec.keyChar);
                        session.triggerKeyEvent(released);
                        session.executeCallbacks(upNanos);
                    } else if (spec.printable) {
                        boolean committed = commitTextToFocusedInputConnection(String.valueOf(spec.keyChar), false);
                        if (!committed) {
                            KeyEvent typed = new KeyEvent(
                                    AWT_KEY_SOURCE, KeyEvent.KEY_TYPED, downMillis, spec.modifiersEx, KeyEvent.VK_UNDEFINED, spec.keyChar);
                            session.triggerKeyEvent(typed);
                            session.executeCallbacks(downNanos);
                        }
                    }
                }
            }
            long renderElapsed = advanceClockFloor(MIN_EVENT_STEP_NANOS);
            long renderNow = bootNanos + renderElapsed;
            session.setSystemTimeNanos(renderNow);
            session.setElapsedFrameTimeNanos(renderElapsed);
            session.executeCallbacks(renderNow);
            session.render();
            captureAndPublish(false);
            return null;
        });
        if (!animationMode) {
            wakePump();
        }
    }

    public FrameStreamServer.FrameSnapshot setClockTime(String animationId, long timeMs) throws Exception {
        pausePump();
        return runOnRenderThread(() -> {
            session.execute(() -> animationSupport.setClockTimeMs(animationId, timeMs));
            renderAnimationDoublePass();
            return captureAndPublish(true);
        });
    }

    public FrameStreamServer.FrameSnapshot updateAnimationStates(
            String animationId, Object fromState, Object toState) throws Exception {
        pausePump();
        return runOnRenderThread(() -> {
            session.execute(() -> animationSupport.updateStates(animationId, fromState, toState));
            renderAnimationDoublePass();
            return captureAndPublish(true);
        });
    }

    /**
     * Executes two monotonic callback + render passes after an Animation Preview clock or state
     * mutation (mirroring Android Studio's doubleRender + executeCallbacksAfterRender) without
     * ever rewinding {@code SystemTimeNanos} backwards when scrubbing from a later time to an
     * earlier time.
     */
    private void renderAnimationDoublePass() {
        for (int pass = 0; pass < 2; pass++) {
            long elapsed = advanceClockFloor(ANIMATION_CALLBACK_STEP_NANOS);
            long nowNanos = bootNanos + elapsed;
            session.setSystemTimeNanos(nowNanos);
            session.executeCallbacks(nowNanos);
            session.render();
        }
    }

    /**
     * Deterministically advances {@code frameCount} frames by {@code stepMs} each on the render
     * thread. Used by M0b CLI verification so tests are reproducible without wall-clock flakes.
     */
    public BufferedImage stepFramesSync(int frameCount, long stepMs) throws Exception {
        return runOnRenderThread(() -> {
            long stepNanos = TimeUnit.MILLISECONDS.toNanos(Math.max(1L, stepMs));
            BufferedImage latestImg = null;
            for (int i = 0; i < frameCount; i++) {
                long elapsed = advanceClockFloor(stepNanos);
                long now = bootNanos + elapsed;
                session.setSystemTimeNanos(now);
                session.setElapsedFrameTimeNanos(elapsed);
                session.executeCallbacks(now);
                Result res = session.render();
                if (res != null && !res.isSuccess()) {
                    throw new IllegalStateException("Frame step failed: " + res.getErrorMessage());
                }
                captureAndPublish(false);
                latestImg = copyFrameBuffer();
            }
            return latestImg != null ? latestImg : extractImage();
        });
    }

    public BufferedImage captureImageSync() throws Exception {
        return runOnRenderThread(() -> (frameBuffer != null) ? copyFrameBuffer() : extractImage());
    }

    private void ensureFrameBuffer(int w, int h) {
        if (frameBuffer != null && frameBuffer.getWidth() == w && frameBuffer.getHeight() == h) {
            return;
        }
        if (frameGraphics != null) {
            frameGraphics.dispose();
        }
        frameBuffer = new BufferedImage(w, h, BufferedImage.TYPE_INT_ARGB);
        frameGraphics = frameBuffer.createGraphics();
        frameGraphics.setComposite(java.awt.AlphaComposite.Src);
        frameData = ((java.awt.image.DataBufferInt) frameBuffer.getRaster().getDataBuffer()).getData();
    }

    private BufferedImage copyFrameBuffer() {
        if (frameBuffer == null) {
            return extractImage();
        }
        BufferedImage copy = new BufferedImage(
                frameBuffer.getWidth(), frameBuffer.getHeight(), BufferedImage.TYPE_INT_ARGB);
        Graphics2D g = copy.createGraphics();
        try {
            g.drawImage(frameBuffer, 0, 0, null);
        } finally {
            g.dispose();
        }
        return copy;
    }

    public int[] findTapTargetSync(int fallbackWidth, int fallbackHeight) throws Exception {
        return runOnRenderThread(() -> {
            List<ViewInfo> roots = session.getRootViews();
            if (roots != null) {
                int[] found = findClickableCenter(roots, 0, 0);
                if (found != null) {
                    return found;
                }
            }
            int x = Math.max(1, fallbackWidth / 4);
            int y = Math.max(1, (int) Math.round(fallbackHeight * 0.65));
            return new int[] { x, y };
        });
    }

    private static int[] findClickableCenter(List<ViewInfo> infos, int offsetX, int offsetY) {
        for (ViewInfo info : infos) {
            if (info == null) {
                continue;
            }
            int left = offsetX + info.getLeft();
            int top = offsetY + info.getTop();
            int right = offsetX + info.getRight();
            int bottom = offsetY + info.getBottom();
            Object view = info.getViewObject();
            if (view != null) {
                String cls = view.getClass().getName();
                if (cls.endsWith("Button") && right > left && bottom > top) {
                    return new int[] { (left + right) / 2, (top + bottom) / 2 };
                }
            }
            List<ViewInfo> children = info.getChildren();
            if (children != null && !children.isEmpty()) {
                int[] childHit = findClickableCenter(children, left, top);
                if (childHit != null) {
                    return childHit;
                }
            }
        }
        return null;
    }

    public void wakePump() {
        if (closed.get()) {
            return;
        }
        stableFrameCount.set(0);
        if (activePump.compareAndSet(false, true)) {
            pumpTask = pumpScheduler.scheduleAtFixedRate(
                    this::pumpTick,
                    ACTIVE_FRAME_INTERVAL_MS,
                    ACTIVE_FRAME_INTERVAL_MS,
                    TimeUnit.MILLISECONDS);
        }
    }

    public void pausePump() {
        activePump.set(false);
        ScheduledFuture<?> task = pumpTask;
        if (task != null) {
            task.cancel(false);
            pumpTask = null;
        }
    }

    private void pumpTick() {
        if (closed.get() || !activePump.get()) {
            pausePump();
            return;
        }
        try {
            boolean hasPendingCallbacks = runOnRenderThread(() -> {
                long elapsed = currentRealTimeElapsedNanos();
                long now = bootNanos + elapsed;
                session.setSystemTimeNanos(now);
                session.setElapsedFrameTimeNanos(elapsed);
                boolean more = session.executeCallbacks(now);
                Result res = session.render();
                if (res != null && res.isSuccess()) {
                    captureAndPublish(false);
                }
                return more;
            });
            if (hasPendingCallbacks) {
                // Keep ticking while delayed Handler callbacks (e.g. LaunchedEffect delay / timers)
                // remain queued so time-based effects are never stranded by pixel stabilization.
                stableFrameCount.set(0);
            } else if (stableFrameCount.get() >= IDLE_STABLE_FRAMES) {
                idleEntered.set(true);
                pausePump();
            }
        } catch (Throwable t) {
            System.err.println("[preview] Interactive pump tick error: " + t);
            pausePump();
        }
    }

    private FrameStreamServer.FrameSnapshot captureAndPublish(boolean forcePublish) throws IOException {
        Frame frame = readFrame(forcePublish);
        if (frame == null) {
            return frameServer != null ? frameServer.getLatest() : null;
        }
        totalFramesRendered.incrementAndGet();
        if (frame.image == null) {
            // Pixels are unchanged: nothing is copied, encoded or published.
            stableFrameCount.incrementAndGet();
            return frameServer != null ? frameServer.getLatest() : null;
        }
        stableFrameCount.set(0);
        lastPublishedHash.set(frame.hash);
        hasFrame = true;
        if (frameServer != null) {
            return frameServer.publish(frame.image, frame.hash);
        }
        return null;
    }

    /** A rendered frame: {@code image} is null when the pixels match the last published frame. */
    private static final class Frame {
        final BufferedImage image;
        final long hash;

        Frame(BufferedImage image, long hash) {
            this.image = image;
            this.hash = hash;
        }
    }

    /**
     * Draws the pooled layoutlib frame into the reused frame buffer and hashes those pixels.
     * The returned image is that shared buffer; callers must publish/copy it before the next
     * frame is read (the render thread is the only writer).
     */
    private Frame readFrame(boolean forceCopy) {
        RecyclableImage recyclable = null;
        try {
            recyclable = session.getRecyclableImage();
            if (recyclable != null && recyclable.isValid()) {
                int w = recyclable.getWidth();
                int h = recyclable.getHeight();
                ensureFrameBuffer(w, h);
                recyclable.drawImageTo(frameGraphics, 0, 0, w, h, 0, 0, w, h);
                long hash = hashFrameBuffer();
                if (!forceCopy && hasFrame && hash == lastPublishedHash.get()) {
                    return new Frame(null, hash);
                }
                return new Frame(frameBuffer, hash);
            }
            BufferedImage image = session.getImage();
            if (image == null) {
                return null;
            }
            ensureFrameBuffer(image.getWidth(), image.getHeight());
            frameGraphics.drawImage(image, 0, 0, null);
            long hash = hashFrameBuffer();
            if (!forceCopy && hasFrame && hash == lastPublishedHash.get()) {
                return new Frame(null, hash);
            }
            return new Frame(frameBuffer, hash);
        } finally {
            if (recyclable != null) {
                recyclable.close();
            }
        }
    }

    private long hashFrameBuffer() {
        int[] data = frameData;
        long hash = 0xcbf29ce484222325L;
        for (int i = 0, n = data.length; i < n; i++) {
            hash ^= (data[i] & 0xffffffffL);
            hash *= 0x100000001b3L;
        }
        return hash;
    }

    private BufferedImage extractImage() {
        BufferedImage image = null;
        try (RecyclableImage recyclable = session.getRecyclableImage()) {
            if (recyclable != null && recyclable.isValid()) {
                image = recyclable.getCopy();
            }
        }
        if (image == null) {
            image = session.getImage();
        }
        return image;
    }

    private <T> T runOnRenderThread(Callable<T> task) throws Exception {
        if (closed.get()) {
            throw new IllegalStateException("InteractiveLoop is closed");
        }
        try {
            return renderExecutor.submit(() -> {
                ClassLoader prev = Thread.currentThread().getContextClassLoader();
                try {
                    Thread.currentThread().setContextClassLoader(projectClassLoader);
                    return task.call();
                } finally {
                    Thread.currentThread().setContextClassLoader(prev);
                }
            }).get();
        } catch (ExecutionException ee) {
            Throwable cause = ee.getCause();
            if (cause instanceof Exception ex) {
                throw ex;
            }
            throw new RuntimeException(cause);
        }
    }

    private static RenderSession.TouchEventType parseTouchAction(String action) {
        if (action == null) {
            return RenderSession.TouchEventType.PRESS;
        }
        return switch (action.trim().toLowerCase(Locale.ROOT)) {
            case "down", "press" -> RenderSession.TouchEventType.PRESS;
            case "move", "drag" -> RenderSession.TouchEventType.DRAG;
            case "up", "release", "cancel" -> RenderSession.TouchEventType.RELEASE;
            default -> RenderSession.TouchEventType.PRESS;
        };
    }

    private static final class AwtKeySpec {
        final int vkCode;
        final int modifiersEx;
        final char keyChar;
        final boolean printable;

        AwtKeySpec(int vkCode, int modifiersEx, char keyChar, boolean printable) {
            this.vkCode = vkCode;
            this.modifiersEx = modifiersEx;
            this.keyChar = keyChar;
            this.printable = printable;
        }
    }

    private static AwtKeySpec resolveAwtKeySpec(String rawKey) {
        if (rawKey == null || rawKey.isEmpty()) {
            return null;
        }
        if (rawKey.length() == 1) {
            char ch = rawKey.charAt(0);
            int shift = InputEvent.SHIFT_DOWN_MASK;
            if (ch >= 'a' && ch <= 'z') {
                return new AwtKeySpec(KeyEvent.VK_A + (ch - 'a'), 0, ch, true);
            }
            if (ch >= 'A' && ch <= 'Z') {
                return new AwtKeySpec(KeyEvent.VK_A + (ch - 'A'), shift, ch, true);
            }
            if (ch >= '0' && ch <= '9') {
                return new AwtKeySpec(KeyEvent.VK_0 + (ch - '0'), 0, ch, true);
            }
            return switch (ch) {
                case ' ' -> new AwtKeySpec(KeyEvent.VK_SPACE, 0, ' ', true);
                case '.' -> new AwtKeySpec(KeyEvent.VK_PERIOD, 0, '.', true);
                case ',' -> new AwtKeySpec(KeyEvent.VK_COMMA, 0, ',', true);
                case '-' -> new AwtKeySpec(KeyEvent.VK_MINUS, 0, '-', true);
                case '=' -> new AwtKeySpec(KeyEvent.VK_EQUALS, 0, '=', true);
                case '[' -> new AwtKeySpec(KeyEvent.VK_OPEN_BRACKET, 0, '[', true);
                case ']' -> new AwtKeySpec(KeyEvent.VK_CLOSE_BRACKET, 0, ']', true);
                case '\\' -> new AwtKeySpec(KeyEvent.VK_BACK_SLASH, 0, '\\', true);
                case ';' -> new AwtKeySpec(KeyEvent.VK_SEMICOLON, 0, ';', true);
                case '\'' -> new AwtKeySpec(KeyEvent.VK_QUOTE, 0, '\'', true);
                case '/' -> new AwtKeySpec(KeyEvent.VK_SLASH, 0, '/', true);
                case '`' -> new AwtKeySpec(KeyEvent.VK_BACK_QUOTE, 0, '`', true);
                case '!' -> new AwtKeySpec(KeyEvent.VK_1, shift, '!', true);
                case '@' -> new AwtKeySpec(KeyEvent.VK_2, shift, '@', true);
                case '#' -> new AwtKeySpec(KeyEvent.VK_3, shift, '#', true);
                case '$' -> new AwtKeySpec(KeyEvent.VK_4, shift, '$', true);
                case '%' -> new AwtKeySpec(KeyEvent.VK_5, shift, '%', true);
                case '^' -> new AwtKeySpec(KeyEvent.VK_6, shift, '^', true);
                case '&' -> new AwtKeySpec(KeyEvent.VK_7, shift, '&', true);
                case '*' -> new AwtKeySpec(KeyEvent.VK_8, shift, '*', true);
                case '(' -> new AwtKeySpec(KeyEvent.VK_9, shift, '(', true);
                case ')' -> new AwtKeySpec(KeyEvent.VK_0, shift, ')', true);
                case '_' -> new AwtKeySpec(KeyEvent.VK_MINUS, shift, '_', true);
                case '+' -> new AwtKeySpec(KeyEvent.VK_EQUALS, shift, '+', true);
                case '{' -> new AwtKeySpec(KeyEvent.VK_OPEN_BRACKET, shift, '{', true);
                case '}' -> new AwtKeySpec(KeyEvent.VK_CLOSE_BRACKET, shift, '}', true);
                case '|' -> new AwtKeySpec(KeyEvent.VK_BACK_SLASH, shift, '|', true);
                case ':' -> new AwtKeySpec(KeyEvent.VK_SEMICOLON, shift, ':', true);
                case '"' -> new AwtKeySpec(KeyEvent.VK_QUOTE, shift, '"', true);
                case '<' -> new AwtKeySpec(KeyEvent.VK_COMMA, shift, '<', true);
                case '>' -> new AwtKeySpec(KeyEvent.VK_PERIOD, shift, '>', true);
                case '?' -> new AwtKeySpec(KeyEvent.VK_SLASH, shift, '?', true);
                case '~' -> new AwtKeySpec(KeyEvent.VK_BACK_QUOTE, shift, '~', true);
                default -> new AwtKeySpec(KeyEvent.VK_UNDEFINED, 0, ch, true);
            };
        }
        String normalized = rawKey.trim().toUpperCase(Locale.ROOT);
        if (normalized.startsWith("KEYCODE_")) {
            normalized = normalized.substring("KEYCODE_".length());
        }
        return switch (normalized) {
            case "SPACE" -> new AwtKeySpec(KeyEvent.VK_SPACE, 0, ' ', true);
            case "DEL", "BACKSPACE" -> new AwtKeySpec(KeyEvent.VK_BACK_SPACE, 0, '\b', false);
            case "FORWARD_DEL", "DELETE" -> new AwtKeySpec(KeyEvent.VK_DELETE, 0, '\u007F', false);
            case "ENTER" -> new AwtKeySpec(KeyEvent.VK_ENTER, 0, '\n', false);
            case "TAB" -> new AwtKeySpec(KeyEvent.VK_TAB, 0, '\t', false);
            case "BACK", "ESCAPE" -> new AwtKeySpec(KeyEvent.VK_ESCAPE, 0, KeyEvent.CHAR_UNDEFINED, false);
            case "DPAD_UP" -> new AwtKeySpec(KeyEvent.VK_UP, 0, KeyEvent.CHAR_UNDEFINED, false);
            case "DPAD_DOWN" -> new AwtKeySpec(KeyEvent.VK_DOWN, 0, KeyEvent.CHAR_UNDEFINED, false);
            case "DPAD_LEFT" -> new AwtKeySpec(KeyEvent.VK_LEFT, 0, KeyEvent.CHAR_UNDEFINED, false);
            case "DPAD_RIGHT" -> new AwtKeySpec(KeyEvent.VK_RIGHT, 0, KeyEvent.CHAR_UNDEFINED, false);
            case "MOVE_HOME" -> new AwtKeySpec(KeyEvent.VK_HOME, 0, KeyEvent.CHAR_UNDEFINED, false);
            case "MOVE_END" -> new AwtKeySpec(KeyEvent.VK_END, 0, KeyEvent.CHAR_UNDEFINED, false);
            default -> null;
        };
    }

    /**
     * Layoutlib sessions start with hasWindowFocus=false; setting AttachInfo.mHasWindowFocus
     * and dispatching dispatchWindowFocusChanged(true) activates AndroidComposeView's
     * WindowInfo.isWindowFocused and FocusOwner so TextField, EditText, and KeyEvents work.
     */
    private static void grantWindowFocus(RenderSession s) {
        try {
            List<ViewInfo> roots = s.getRootViews();
            if (roots == null) {
                return;
            }
            for (ViewInfo root : roots) {
                Object rootView = root != null ? root.getViewObject() : null;
                if (rootView == null) {
                    continue;
                }
                setAttachInfoWindowFocus(rootView, true);
                try {
                    Method m = rootView.getClass().getMethod("dispatchWindowFocusChanged", boolean.class);
                    m.invoke(rootView, Boolean.TRUE);
                } catch (Throwable ignored) {
                }
                Object composeView = findAndroidComposeView(root);
                if (composeView != null) {
                    setAttachInfoWindowFocus(composeView, true);
                    try {
                        Method setFocusable = composeView.getClass().getMethod("setFocusableInTouchMode", boolean.class);
                        setFocusable.invoke(composeView, Boolean.TRUE);
                    } catch (Throwable ignored) {
                    }
                    try {
                        Method m = composeView.getClass().getMethod("onWindowFocusChanged", boolean.class);
                        m.invoke(composeView, Boolean.TRUE);
                    } catch (Throwable ignored) {
                    }
                }
            }
        } catch (Throwable t) {
            System.err.println("[preview] grantWindowFocus failed: " + t);
        }
    }

    private static void setAttachInfoWindowFocus(Object view, boolean hasFocus) {
        try {
            Class<?> cls = view.getClass();
            Field attachInfoField = null;
            while (cls != null) {
                try {
                    attachInfoField = cls.getDeclaredField("mAttachInfo");
                    break;
                } catch (NoSuchFieldException ignored) {
                    cls = cls.getSuperclass();
                }
            }
            if (attachInfoField == null) {
                return;
            }
            attachInfoField.setAccessible(true);
            Object attachInfo = attachInfoField.get(view);
            if (attachInfo == null) {
                return;
            }
            Field hasWindowFocusField = attachInfo.getClass().getDeclaredField("mHasWindowFocus");
            hasWindowFocusField.setAccessible(true);
            hasWindowFocusField.setBoolean(attachInfo, hasFocus);
        } catch (Throwable ignored) {
        }
    }

    private static Object findAndroidComposeView(ViewInfo info) {
        if (info == null) {
            return null;
        }
        Object view = info.getViewObject();
        if (view != null && view.getClass().getName().contains("AndroidComposeView")) {
            return view;
        }
        List<ViewInfo> children = info.getChildren();
        if (children != null) {
            for (ViewInfo child : children) {
                Object found = findAndroidComposeView(child);
                if (found != null) {
                    return found;
                }
            }
        }
        return null;
    }

    /**
     * Forwards IME-composed text (e.g. CJK) through the currently focused View's
     * InputConnection (supporting both AndroidComposeView and AndroidView-wrapped EditText).
     */
    private boolean commitTextToFocusedInputConnection(String text, boolean deleteBackward) {
        AtomicBoolean committed = new AtomicBoolean(false);
        session.execute(() -> {
            try {
                List<ViewInfo> roots = session.getRootViews();
                if (roots == null) {
                    return;
                }
                Object targetView = null;
                for (ViewInfo root : roots) {
                    Object rootView = root != null ? root.getViewObject() : null;
                    if (rootView != null) {
                        try {
                            Method findFocus = rootView.getClass().getMethod("findFocus");
                            Object focused = findFocus.invoke(rootView);
                            if (focused != null) {
                                targetView = focused;
                                break;
                            }
                        } catch (Throwable ignored) {
                        }
                    }
                }
                if (targetView == null) {
                    for (ViewInfo root : roots) {
                        targetView = findAndroidComposeView(root);
                        if (targetView != null) {
                            break;
                        }
                    }
                }
                if (targetView == null) {
                    return;
                }
                Class<?> editorInfoClass = Class.forName("android.view.inputmethod.EditorInfo", true, projectClassLoader);
                Object editorInfo = editorInfoClass.getConstructor().newInstance();
                Method onCreateIc = targetView.getClass().getMethod("onCreateInputConnection", editorInfoClass);
                Object ic = onCreateIc.invoke(targetView, editorInfo);
                if (ic == null) {
                    return;
                }
                if (deleteBackward) {
                    Method del = ic.getClass().getMethod("deleteSurroundingText", int.class, int.class);
                    del.invoke(ic, 1, 0);
                    committed.set(true);
                } else if (text != null) {
                    Method commit = ic.getClass().getMethod("commitText", CharSequence.class, int.class);
                    commit.invoke(ic, text, 1);
                    committed.set(true);
                }
            } catch (Throwable t) {
                System.err.println("[preview] commitTextToFocusedInputConnection failed: " + t);
            }
        });
        return committed.get();
    }

    public static long computeImageHash(BufferedImage img) {
        int w = img.getWidth();
        int h = img.getHeight();
        if (img.getType() == BufferedImage.TYPE_INT_ARGB) {
            var db = img.getRaster().getDataBuffer();
            if (db instanceof java.awt.image.DataBufferInt dbi
                    && dbi.getOffset() == 0
                    && dbi.getData().length == w * h) {
                int[] data = dbi.getData();
                long hash = 0xcbf29ce484222325L;
                for (int i = 0, n = data.length; i < n; i++) {
                    hash ^= (data[i] & 0xffffffffL);
                    hash *= 0x100000001b3L;
                }
                return hash;
            }
        }
        long hash = 0xcbf29ce484222325L;
        int[] row = new int[w];
        for (int y = 0; y < h; y++) {
            img.getRGB(0, y, w, 1, row, 0, w);
            for (int x = 0; x < w; x++) {
                hash ^= (row[x] & 0xffffffffL);
                hash *= 0x100000001b3L;
            }
        }
        return hash;
    }

    @Override
    public void close() {
        if (!closed.compareAndSet(false, true)) {
            return;
        }
        pausePump();
        pumpScheduler.shutdownNow();
        // Detach animation listener before ComposeViewAdapter.dispose() notifies unsubscriptions.
        animationSupport.close();
        try {
            renderExecutor.submit(() -> {
                ClassLoader prev = Thread.currentThread().getContextClassLoader();
                try {
                    Thread.currentThread().setContextClassLoader(projectClassLoader);
                    RenderSession s = session;
                    session = null;
                    RenderSessionCleaner.disposeSession(s, projectClassLoader);
                } finally {
                    Thread.currentThread().setContextClassLoader(prev);
                }
                if (frameGraphics != null) {
                    try {
                        frameGraphics.dispose();
                    } catch (Throwable ignored) {
                    }
                    frameGraphics = null;
                }
                frameBuffer = null;
                frameData = null;
                hasFrame = false;
            }).get(3, TimeUnit.SECONDS);
        } catch (Throwable ignored) {
        }
        if (frameServer != null) {
            frameServer.close();
        }
        if (projectClassLoader instanceof java.io.Closeable closeable) {
            try {
                closeable.close();
            } catch (IOException ignored) {
            }
        }
    }
}
