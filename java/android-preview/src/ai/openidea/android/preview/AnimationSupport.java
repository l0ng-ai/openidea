package ai.openidea.android.preview;

import com.android.ide.common.rendering.api.RenderSession;
import com.android.ide.common.rendering.api.ViewInfo;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.util.ArrayList;
import java.util.Collection;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * Tracks Compose animations subscribed via ASM-instrumented {@code PreviewAnimationClock}
 * and exposes reflective clock/state controls for Animation Preview (M0b / M3).
 */
public final class AnimationSupport implements AnimationHook.Listener, AutoCloseable {
    public static final class TrackedAnimation {
        public final String id;
        public final String label;
        public final String type;
        public final List<String> states;
        public final Object animationObject;
        public final Object clockObject;

        public TrackedAnimation(
                String id,
                String label,
                String type,
                List<String> states,
                Object animationObject,
                Object clockObject) {
            this.id = id;
            this.label = label;
            this.type = type;
            this.states = Collections.unmodifiableList(states);
            this.animationObject = animationObject;
            this.clockObject = clockObject;
        }
    }

    public interface EventSink {
        void onAnimationSubscribed(TrackedAnimation animation, long maxDurationMs);

        void onAnimationUnsubscribed(String animationId);
    }

    private final EventSink eventSink;
    private final AtomicInteger idSeq = new AtomicInteger(1);
    private final Map<String, TrackedAnimation> byId = new ConcurrentHashMap<>();
    private final Map<Integer, String> identityToId = new ConcurrentHashMap<>();
    private volatile Object primaryClock;
    private volatile Object attachedAdapter;
    private volatile boolean toolingOverridesDirty = true;

    public AnimationSupport(EventSink eventSink) {
        this.eventSink = eventSink;
        AnimationHook.addListener(this);
    }

    @Override
    public void onSubscribe(Object clock, Object animation) {
        if (clock != null) {
            this.primaryClock = clock;
        }
        int identity = System.identityHashCode(animation);
        String existingId = identityToId.get(identity);
        if (existingId != null && byId.containsKey(existingId)) {
            return;
        }

        String label = readLabel(animation);
        String type = readType(animation);
        List<String> states = readStateLabels(animation);
        String id = "anim_" + idSeq.getAndIncrement();
        TrackedAnimation tracked = new TrackedAnimation(id, label, type, states, animation, clock);
        identityToId.put(identity, id);
        byId.put(id, tracked);
        toolingOverridesDirty = true;

        if (eventSink != null) {
            eventSink.onAnimationSubscribed(tracked, getMaxDurationMs());
        }
    }

    @Override
    public void onUnsubscribe(Object clock, Object animation) {
        int identity = System.identityHashCode(animation);
        String id = identityToId.remove(identity);
        if (id != null) {
            byId.remove(id);
            toolingOverridesDirty = true;
            if (eventSink != null) {
                eventSink.onAnimationUnsubscribed(id);
            }
        }
    }

    /**
     * Reflectively locates {@code ComposeViewAdapter.clock} inside the inflated view tree
     * in case the clock was instantiated without triggering a subscription yet.
     */
    public void attachSession(RenderSession session) {
        if (session == null) {
            return;
        }
        Object adapter = findComposeViewAdapter(session);
        if (adapter == null) {
            return;
        }
        attachedAdapter = adapter;
        toolingOverridesDirty = true;
        Object clock = readClockFromAdapter(adapter);
        if (clock != null) {
            this.primaryClock = clock;
        }
        attachTrackedToolingOverrides();
    }

    /**
     * ComposeViewAdapter re-runs {@code findAndTrackAnimations} on every layout pass, which attaches
     * a fresh {@code ToolingState} to the {@code AnimateValueAsStateToolingHandle} while the clock
     * keeps controlling the first animation's state. Re-point each handle at the tracked animation's
     * state so scrubbing the clock actually updates the composed value.
     */
    private void attachTrackedToolingOverrides() {
        if (!toolingOverridesDirty) {
            return;
        }
        Object adapter = attachedAdapter;
        if (adapter == null || byId.isEmpty()) {
            return;
        }
        try {
            Object toolingState = null;
            for (TrackedAnimation anim : byId.values()) {
                Method gts = anim.animationObject.getClass().getMethod("getToolingState");
                Object ts = gts.invoke(anim.animationObject);
                if (ts != null) {
                    toolingState = ts;
                    break;
                }
            }
            if (toolingState == null) {
                return;
            }
            Field recField = adapter.getClass().getDeclaredField("slotTableRecord");
            recField.setAccessible(true);
            Object record = recField.get(adapter);
            Method getStore = record.getClass().getMethod("getStore");
            getStore.setAccessible(true);
            Object store = getStore.invoke(record);
            if (!(store instanceof Collection<?> compositionData)) {
                System.err.println("[preview] attach overrides: empty composition record");
                return;
            }
            ClassLoader loader = adapter.getClass().getClassLoader();
            Class<?> slotTree = loader.loadClass("androidx.compose.ui.tooling.data.SlotTreeKt");
            Class<?> compData =
                    loader.loadClass("androidx.compose.runtime.tooling.CompositionData");
            Method asTree = slotTree.getMethod("asTree", compData);
            asTree.setAccessible(true);
            for (Object data : compositionData) {
                Object group = asTree.invoke(null, data);
                attachInGroup(group, toolingState);
            }
            toolingOverridesDirty = false;
        } catch (Throwable ignored) {
        }
    }

    private static int attachInGroup(Object group, Object toolingState) throws Exception {
        if (group == null) {
            return 0;
        }
        int count = 0;
        Method getData = group.getClass().getMethod("getData");
        getData.setAccessible(true);
        Object data = getData.invoke(group);
        if (data instanceof Collection<?> items) {
            for (Object item : items) {
                if (item == null) {
                    continue;
                }
                for (Method m : item.getClass().getMethods()) {
                    if ("setToolingOverrideState".equals(m.getName()) && m.getParameterCount() == 1) {
                        m.setAccessible(true);
                        m.invoke(item, toolingState);
                        count++;
                    }
                }
            }
        }
        Method getChildren = group.getClass().getMethod("getChildren");
        getChildren.setAccessible(true);
        Object children = getChildren.invoke(group);
        if (children instanceof Collection<?> childGroups) {
            for (Object child : childGroups) {
                count += attachInGroup(child, toolingState);
            }
        }
        return count;
    }

    public boolean hasClock() {
        return primaryClock != null;
    }

    public List<TrackedAnimation> listAnimations() {
        return new ArrayList<>(byId.values());
    }

    public long getMaxDurationMs() {
        Object clock = primaryClock;
        if (clock == null) {
            return 0L;
        }
        try {
            Method m = clock.getClass().getMethod("getMaxDuration");
            Object res = m.invoke(clock);
            if (res instanceof Number n) {
                return Math.max(0L, n.longValue());
            }
        } catch (Throwable ignored) {
        }
        return 0L;
    }

    public long getMaxDurationPerIterationMs() {
        Object clock = primaryClock;
        if (clock == null) {
            return 0L;
        }
        try {
            Method m = clock.getClass().getMethod("getMaxDurationPerIteration");
            Object res = m.invoke(clock);
            if (res instanceof Number n) {
                return Math.max(0L, n.longValue());
            }
        } catch (Throwable ignored) {
        }
        return getMaxDurationMs();
    }

    /**
     * Updates one or all tracked animations to {@code timeMs} inside the Compose preview clock.
     * Supports both {@code setClockTimes(Map)} and {@code setClockTime(long)} signatures.
     */
    public boolean setClockTimeMs(String animationId, long timeMs) {
        Object clock = primaryClock;
        if (clock == null) {
            return false;
        }
        long clampedMs = Math.max(0L, timeMs);
        attachTrackedToolingOverrides();

        if (animationId != null && !animationId.isBlank()) {
            TrackedAnimation target = byId.get(animationId);
            if (target != null) {
                Map<Object, Long> times = new LinkedHashMap<>();
                times.put(target.animationObject, clampedMs);
                if (invokeSetClockTimes(target.clockObject != null ? target.clockObject : clock, times)) {
                    return true;
                }
            }
        }

        if (!byId.isEmpty()) {
            Map<Object, Long> allTimes = new LinkedHashMap<>();
            for (TrackedAnimation anim : byId.values()) {
                allTimes.put(anim.animationObject, clampedMs);
            }
            if (invokeSetClockTimes(clock, allTimes)) {
                return true;
            }
        }

        try {
            Method setClockTime = clock.getClass().getMethod("setClockTime", long.class);
            setClockTime.invoke(clock, TimeUnit.MILLISECONDS.toNanos(clampedMs));
            return true;
        } catch (Throwable t) {
            System.err.println("[preview] Failed to invoke PreviewAnimationClock.setClockTime: " + t);
            return false;
        }
    }

    /**
     * Updates the from/to states of a tracked animation by matching state string labels
     * (or passing raw values when exact objects are provided).
     */
    public boolean updateStates(String animationId, Object fromState, Object toState) {
        TrackedAnimation tracked = animationId != null ? byId.get(animationId) : null;
        if (tracked == null && !byId.isEmpty()) {
            tracked = byId.values().iterator().next();
        }
        if (tracked == null) {
            return false;
        }
        Object clock = tracked.clockObject != null ? tracked.clockObject : primaryClock;
        if (clock == null) {
            return false;
        }
        Object resolvedFrom = resolveStateObject(tracked.animationObject, fromState);
        Object resolvedTo = resolveStateObject(tracked.animationObject, toState);
        try {
            for (Method m : clock.getClass().getMethods()) {
                if ("updateFromAndToStates".equals(m.getName()) && m.getParameterCount() == 3) {
                    m.invoke(clock, tracked.animationObject, resolvedFrom, resolvedTo);
                    return true;
                }
            }
        } catch (Throwable t) {
            System.err.println("[preview] updateFromAndToStates failed: " + t);
        }
        return false;
    }

    /**
     * Returns a {@code [fromState, toState]} pair for an {@code animate*AsState} animation so
     * Animation Preview can scrub between two distinct values. The current Animatable value is
     * kept as the start state; for Compose {@code Color} (inline long value class) a visibly
     * different opaque color is boxed as the end state.
     */
    public Object[] contrastingStatePair(String animationId) {
        TrackedAnimation tracked = animationId != null ? byId.get(animationId) : null;
        if (tracked == null && !byId.isEmpty()) {
            tracked = byId.values().iterator().next();
        }
        if (tracked == null) {
            return null;
        }
        Object current = null;
        try {
            Method getStates = tracked.animationObject.getClass().getMethod("getStates");
            Object res = getStates.invoke(tracked.animationObject);
            if (res instanceof Collection<?> col && !col.isEmpty()) {
                current = col.iterator().next();
            }
        } catch (Throwable ignored) {
        }
        if (current == null) {
            return null;
        }
        Object alternate = null;
        try {
            Class<?> cls = current.getClass();
            Method unbox = cls.getMethod("unbox-impl");
            Object packedObj = unbox.invoke(current);
            if (packedObj instanceof Long packed) {
                // sRGB Color packs ARGB in bits 32..63 and keeps the color-space id in bits 0..5.
                long alternateArgb = 0xFFFF6B35L;
                long alternateValue = (packed & 0xFFFFFFFFL) | (alternateArgb << 32);
                Method box = cls.getMethod("box-impl", long.class);
                Object boxed = box.invoke(null, alternateValue);
                if (boxed != null && !boxed.equals(current)) {
                    alternate = boxed;
                }
            }
        } catch (Throwable ignored) {
        }
        if (alternate == null) {
            return null;
        }
        return new Object[] {current, alternate};
    }

    private static boolean invokeSetClockTimes(Object clock, Map<Object, Long> timesMs) {
        try {
            Method m = clock.getClass().getMethod("setClockTimes", Map.class);
            m.invoke(clock, timesMs);
            return true;
        } catch (Throwable ignored) {
            return false;
        }
    }

    private static Object resolveStateObject(Object animation, Object candidate) {
        if (candidate == null) {
            return null;
        }
        if (!(candidate instanceof String wanted)) {
            return candidate;
        }
        try {
            Method getStates = animation.getClass().getMethod("getStates");
            Object statesObj = getStates.invoke(animation);
            if (statesObj instanceof Collection<?> col) {
                for (Object st : col) {
                    if (st != null && wanted.equals(String.valueOf(st))) {
                        return st;
                    }
                }
            }
        } catch (Throwable ignored) {
        }
        return candidate;
    }

    private static String readLabel(Object animation) {
        try {
            Method m = animation.getClass().getMethod("getLabel");
            Object res = m.invoke(animation);
            if (res != null && !res.toString().isBlank()) {
                return res.toString();
            }
        } catch (Throwable ignored) {
        }
        return animation.getClass().getSimpleName();
    }

    private static String readType(Object animation) {
        try {
            Method m = animation.getClass().getMethod("getType");
            Object res = m.invoke(animation);
            if (res != null) {
                return res.toString();
            }
        } catch (Throwable ignored) {
        }
        return "UNKNOWN";
    }

    private static List<String> readStateLabels(Object animation) {
        List<String> out = new ArrayList<>();
        try {
            Method m = animation.getClass().getMethod("getStates");
            Object res = m.invoke(animation);
            if (res instanceof Collection<?> col) {
                for (Object item : col) {
                    if (item != null) {
                        out.add(String.valueOf(item));
                    }
                }
            }
        } catch (Throwable ignored) {
        }
        return out;
    }

    static Object findComposeViewAdapter(RenderSession session) {
        List<ViewInfo> roots = session.getRootViews();
        if (roots == null) {
            return null;
        }
        for (ViewInfo info : roots) {
            Object found = findAdapterInTree(info);
            if (found != null) {
                return found;
            }
        }
        return null;
    }

    private static Object findAdapterInTree(ViewInfo info) {
        if (info == null) {
            return null;
        }
        Object view = info.getViewObject();
        if (view != null && ComposeSession.COMPOSE_VIEW_ADAPTER_CLASS.equals(view.getClass().getName())) {
            return view;
        }
        List<ViewInfo> children = info.getChildren();
        if (children != null) {
            for (ViewInfo child : children) {
                Object found = findAdapterInTree(child);
                if (found != null) {
                    return found;
                }
            }
        }
        return null;
    }

    private static Object readClockFromAdapter(Object adapter) {
        try {
            Method getter = adapter.getClass().getMethod("getClock$ui_tooling_release");
            getter.setAccessible(true);
            Object clock = getter.invoke(adapter);
            if (clock != null) {
                return clock;
            }
        } catch (Throwable ignored) {
        }
        try {
            Method getter = adapter.getClass().getMethod("getClock");
            getter.setAccessible(true);
            Object clock = getter.invoke(adapter);
            if (clock != null) {
                return clock;
            }
        } catch (Throwable ignored) {
        }
        try {
            Field f = adapter.getClass().getDeclaredField("clock");
            f.setAccessible(true);
            return f.get(adapter);
        } catch (Throwable ignored) {
            return null;
        }
    }

    @Override
    public void close() {
        AnimationHook.removeListener(this);
        byId.clear();
        identityToId.clear();
        primaryClock = null;
    }
}
