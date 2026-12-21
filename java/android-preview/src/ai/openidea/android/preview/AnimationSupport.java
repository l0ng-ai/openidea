package ai.openidea.android.preview;

import com.android.ide.common.rendering.api.RenderSession;
import com.android.ide.common.rendering.api.ViewInfo;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.util.ArrayList;
import java.util.Collection;
import java.util.Collections;
import java.util.IdentityHashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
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
    private final Map<String, Boolean> toggleFlipped = new ConcurrentHashMap<>();
    private volatile Object primaryClock;
    private volatile Object attachedAdapter;
    private volatile Field cachedSlotTableRecordField;
    private volatile Method cachedAsTreeMethod;
    private volatile long lastClockTimeMs = 0L;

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
            toggleFlipped.remove(id);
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
        cachedSlotTableRecordField = null;
        cachedAsTreeMethod = null;
        Object clock = readClockFromAdapter(adapter);
        if (clock != null) {
            this.primaryClock = clock;
        }
        attachTrackedToolingOverrides();
    }

    /**
     * ComposeViewAdapter re-runs {@code findAndTrackAnimations} on every layout pass, which
     * attaches a fresh {@code ToolingState} to each {@code AnimateValueAsStateToolingHandle}
     * while {@code PreviewAnimationClock} keeps controlling the originally tracked animation's
     * {@code ToolingState}. Match each handle by {@code Animatable} object identity so every
     * tracked {@code animate*AsState} animation receives its own {@code ToolingState}.
     */
    private void attachTrackedToolingOverrides() {
        Object adapter = attachedAdapter;
        if (adapter == null || byId.isEmpty()) {
            return;
        }
        try {
            IdentityHashMap<Object, Object> animatableToToolingState = new IdentityHashMap<>();
            for (TrackedAnimation anim : byId.values()) {
                Object animObj = anim.animationObject;
                if (animObj == null) {
                    continue;
                }
                try {
                    Method gts = animObj.getClass().getMethod("getToolingState");
                    Object ts = gts.invoke(animObj);
                    if (ts == null) {
                        continue;
                    }
                    Method getAnimObj = animObj.getClass().getMethod("getAnimationObject");
                    Object animatable = getAnimObj.invoke(animObj);
                    if (animatable != null) {
                        animatableToToolingState.put(animatable, ts);
                    }
                } catch (Throwable ignored) {
                }
            }
            if (animatableToToolingState.isEmpty()) {
                return;
            }
            Field recField = cachedSlotTableRecordField;
            if (recField == null) {
                recField = adapter.getClass().getDeclaredField("slotTableRecord");
                recField.setAccessible(true);
                cachedSlotTableRecordField = recField;
            }
            Object record = recField.get(adapter);
            Method getStore = record.getClass().getMethod("getStore");
            getStore.setAccessible(true);
            Object store = getStore.invoke(record);
            if (!(store instanceof Collection<?> compositionData)) {
                return;
            }
            Method asTree = cachedAsTreeMethod;
            if (asTree == null) {
                ClassLoader loader = adapter.getClass().getClassLoader();
                Class<?> slotTree = loader.loadClass("androidx.compose.ui.tooling.data.SlotTreeKt");
                Class<?> compData =
                        loader.loadClass("androidx.compose.runtime.tooling.CompositionData");
                asTree = slotTree.getMethod("asTree", compData);
                asTree.setAccessible(true);
                cachedAsTreeMethod = asTree;
            }
            for (Object data : compositionData) {
                Object group = asTree.invoke(null, data);
                attachInGroup(group, animatableToToolingState);
            }
        } catch (Throwable ignored) {
        }
    }

    static int attachInGroup(Object group, IdentityHashMap<Object, Object> animatableToToolingState)
            throws Exception {
        if (group == null || animatableToToolingState.isEmpty()) {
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
                Method setter = null;
                Method animatableGetter = null;
                for (Method m : item.getClass().getMethods()) {
                    String name = m.getName();
                    if ("setToolingOverrideState".equals(name) && m.getParameterCount() == 1) {
                        setter = m;
                    } else if ("getAnimatable".equals(name) && m.getParameterCount() == 0) {
                        animatableGetter = m;
                    }
                }
                if (setter != null && animatableGetter != null) {
                    animatableGetter.setAccessible(true);
                    Object animatable = animatableGetter.invoke(item);
                    Object matchingState = animatable != null ? animatableToToolingState.get(animatable) : null;
                    if (matchingState != null) {
                        setter.setAccessible(true);
                        setter.invoke(item, matchingState);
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
                count += attachInGroup(child, animatableToToolingState);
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
        lastClockTimeMs = clampedMs;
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
            // PreviewAnimationClock.setClockTime(long) expects milliseconds and converts to nanos internally.
            Method setClockTime = clock.getClass().getMethod("setClockTime", long.class);
            setClockTime.invoke(clock, clampedMs);
            return true;
        } catch (Throwable t) {
            System.err.println("[preview] Failed to invoke PreviewAnimationClock.setClockTime: " + t);
            return false;
        }
    }

    public long getLastClockTimeMs() {
        return lastClockTimeMs;
    }

    /**
     * Updates the state of a tracked animation:
     * - For {@code ANIMATED_VISIBILITY}: calls {@code PreviewAnimationClock.updateAnimatedVisibilityState}
     *   with a boxed {@code AnimatedVisibilityState} (Enter/Exit).
     * - For {@code ANIMATE_X_AS_STATE} and {@code TRANSITION}: calls {@code updateFromAndToStates},
     *   auto-generating a contrasting pair when no explicit target pair is supplied (e.g. single-state
     *   {@code animate*AsState} animations).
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
        attachTrackedToolingOverrides();

        if ("ANIMATED_VISIBILITY".equals(tracked.type)) {
            return updateAnimatedVisibility(clock, tracked, fromState, toState);
        }

        boolean autoToggle = isAutoToggleRequest(fromState, toState);
        Object resolvedFrom;
        Object resolvedTo;
        if (autoToggle) {
            Object[] pair = contrastingStatePair(tracked.id);
            if (pair == null) {
                return false;
            }
            boolean flipped = toggleFlipped.compute(tracked.id, (k, v) -> Boolean.FALSE.equals(v));
            resolvedFrom = flipped ? pair[1] : pair[0];
            resolvedTo = flipped ? pair[0] : pair[1];
        } else {
            resolvedFrom = resolveStateObject(tracked.animationObject, fromState);
            resolvedTo = resolveStateObject(tracked.animationObject, toState);
        }

        try {
            for (Method m : clock.getClass().getMethods()) {
                if ("updateFromAndToStates".equals(m.getName()) && m.getParameterCount() == 3) {
                    m.invoke(clock, tracked.animationObject, resolvedFrom, resolvedTo);
                    Map<Object, Long> syncTimes = new LinkedHashMap<>();
                    syncTimes.put(tracked.animationObject, lastClockTimeMs);
                    invokeSetClockTimes(clock, syncTimes);
                    return true;
                }
            }
        } catch (Throwable t) {
            System.err.println("[preview] updateFromAndToStates failed: " + t);
        }
        return false;
    }

    private static boolean isAutoToggleRequest(Object fromState, Object toState) {
        if (fromState == null && toState == null) {
            return true;
        }
        if (fromState instanceof String s && (s.isBlank() || "__toggle__".equals(s))) {
            return toState == null || (toState instanceof String t && (t.isBlank() || "__toggle__".equals(t)));
        }
        return false;
    }

    private boolean updateAnimatedVisibility(
            Object clock, TrackedAnimation tracked, Object fromState, Object toState) {
        try {
            Object desiredState = resolveAnimatedVisibilityState(clock, tracked, fromState, toState);
            if (desiredState == null) {
                return false;
            }
            for (Method m : clock.getClass().getMethods()) {
                if ("updateAnimatedVisibilityState".equals(m.getName()) && m.getParameterCount() == 2) {
                    m.invoke(clock, tracked.animationObject, desiredState);
                    Map<Object, Long> syncTimes = new LinkedHashMap<>();
                    syncTimes.put(tracked.animationObject, lastClockTimeMs);
                    invokeSetClockTimes(clock, syncTimes);
                    return true;
                }
            }
        } catch (Throwable t) {
            System.err.println("[preview] updateAnimatedVisibilityState failed: " + t);
        }
        return false;
    }

    private Object resolveAnimatedVisibilityState(
            Object clock, TrackedAnimation tracked, Object fromState, Object toState) {
        String wanted = null;
        if (!isAutoToggleRequest(fromState, toState)) {
            if (fromState != null && !String.valueOf(fromState).isBlank()) {
                wanted = String.valueOf(fromState).trim();
            } else if (toState != null && !String.valueOf(toState).isBlank()) {
                wanted = String.valueOf(toState).trim();
            }
        }
        if (wanted == null) {
            String current = readAnimatedVisibilityCurrentState(clock, tracked.animationObject);
            wanted = (current != null && current.toLowerCase(Locale.ROOT).contains("enter")) ? "Exit" : "Enter";
        }
        try {
            Method getStates = tracked.animationObject.getClass().getMethod("getStates");
            Object statesObj = getStates.invoke(tracked.animationObject);
            if (statesObj instanceof Collection<?> col) {
                for (Object st : col) {
                    if (st != null && wanted.equalsIgnoreCase(String.valueOf(st))) {
                        return st;
                    }
                }
                for (Object st : col) {
                    if (st != null && String.valueOf(st).toLowerCase(Locale.ROOT).contains(wanted.toLowerCase(Locale.ROOT))) {
                        return st;
                    }
                }
            }
        } catch (Throwable ignored) {
        }
        try {
            ClassLoader loader = clock.getClass().getClassLoader();
            Class<?> avsClass = loader.loadClass("androidx.compose.ui.tooling.animation.states.AnimatedVisibilityState");
            Method box = avsClass.getMethod("box-impl", String.class);
            String canonical = wanted.toLowerCase(Locale.ROOT).contains("exit") ? "Exit" : "Enter";
            return box.invoke(null, canonical);
        } catch (Throwable ignored) {
            return null;
        }
    }

    private static String readAnimatedVisibilityCurrentState(Object clock, Object animationObject) {
        try {
            for (Method m : clock.getClass().getMethods()) {
                String name = m.getName();
                if ((name.equals("getAnimatedVisibilityState") || name.startsWith("getAnimatedVisibilityState-"))
                        && m.getParameterCount() == 1) {
                    m.setAccessible(true);
                    Object current = m.invoke(clock, animationObject);
                    return current != null ? String.valueOf(current) : null;
                }
            }
        } catch (Throwable ignored) {
        }
        return null;
    }

    /**
     * Returns a {@code [fromState, toState]} pair for an {@code animate*AsState} animation so
     * Animation Preview can scrub between two distinct values across Color, Dp, Float, Int,
     * Boolean, and common Compose geometry value types.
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
        Object alternate = computeAlternateValue(current);
        if (alternate == null || alternate.equals(current)) {
            return null;
        }
        return new Object[] {current, alternate};
    }

    static Object computeAlternateValue(Object current) {
        if (current instanceof Boolean b) {
            return !b;
        }
        if (current instanceof Float f) {
            if (Math.abs(f) < 0.001f) {
                return 1.0f;
            }
            if (Math.abs(f - 1.0f) < 0.001f) {
                return 0.0f;
            }
            return f * 0.5f;
        }
        if (current instanceof Integer i) {
            return i == 0 ? 100 : 0;
        }
        if (current instanceof Double d) {
            return Math.abs(d) < 0.001 ? 1.0 : 0.0;
        }
        Class<?> cls = current.getClass();
        String name = cls.getName();
        try {
            Method unbox = cls.getMethod("unbox-impl");
            Object packedObj = unbox.invoke(current);
            if (packedObj instanceof Long packed) {
                if (name.endsWith(".Color")) {
                    // sRGB Color packs ARGB in bits 32..63 and keeps the color-space id in bits 0..5.
                    long currentArgb = (packed >>> 32) & 0xFFFFFFFFL;
                    long alternateArgb = currentArgb == 0xFFFF6B35L ? 0xFF2563EBL : 0xFFFF6B35L;
                    long alternateValue = (packed & 0xFFFFFFFFL) | (alternateArgb << 32);
                    Method box = cls.getMethod("box-impl", long.class);
                    return box.invoke(null, alternateValue);
                }
                if (name.endsWith(".IntOffset") || name.endsWith(".IntSize")) {
                    int x = (int) (packed >> 32);
                    int y = (int) (long) packed;
                    int nx = x == 0 ? 48 : 0;
                    int ny = y == 0 ? 48 : 0;
                    long alt = (((long) nx) << 32) | (ny & 0xFFFFFFFFL);
                    Method box = cls.getMethod("box-impl", long.class);
                    return box.invoke(null, alt);
                }
                if (name.endsWith(".Offset") || name.endsWith(".Size")) {
                    float x = Float.intBitsToFloat((int) (packed >> 32));
                    float y = Float.intBitsToFloat((int) (long) packed);
                    float nx = Math.abs(x) < 0.001f ? 48f : 0f;
                    float ny = Math.abs(y) < 0.001f ? 48f : 0f;
                    long alt = (((long) Float.floatToRawIntBits(nx)) << 32)
                            | (Float.floatToRawIntBits(ny) & 0xFFFFFFFFL);
                    Method box = cls.getMethod("box-impl", long.class);
                    return box.invoke(null, alt);
                }
            } else if (packedObj instanceof Float v && name.endsWith(".Dp")) {
                float altDp = v >= 24f ? Math.max(0f, v * 0.5f) : (v + 24f);
                Method box = cls.getMethod("box-impl", float.class);
                return box.invoke(null, altDp);
            }
        } catch (Throwable ignored) {
        }
        return null;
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
        for (Method getter : adapter.getClass().getMethods()) {
            String name = getter.getName();
            if ((name.equals("getClock") || name.startsWith("getClock$"))
                    && !name.contains("Initialized")
                    && getter.getParameterCount() == 0) {
                try {
                    getter.setAccessible(true);
                    Object clock = getter.invoke(adapter);
                    if (clock != null) {
                        return clock;
                    }
                } catch (Throwable ignored) {
                }
            }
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
        toggleFlipped.clear();
        primaryClock = null;
        attachedAdapter = null;
        cachedSlotTableRecordField = null;
        cachedAsTreeMethod = null;
    }
}
