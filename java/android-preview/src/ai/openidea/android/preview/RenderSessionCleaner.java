package ai.openidea.android.preview;

import com.android.ide.common.rendering.api.RenderSession;
import com.android.ide.common.rendering.api.ViewInfo;
import com.android.layoutlib.bridge.Bridge;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.lang.reflect.Modifier;
import java.util.ArrayList;
import java.util.Collection;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ExecutorService;

/**
 * Clean-room session lifecycle helper for layoutlib + Jetpack Compose previews:
 * 1. Enables Compose Recomposer hot-reload error collection so composition failures surface
 *    cleanly instead of leaving Recomposer in a broken state.
 * 2. Disposes ComposeViewAdapter instances before RenderSession.dispose() and clears static
 *    and ThreadLocal caches that would otherwise leak coroutines or pin closed ProjectClassLoaders.
 */
public final class RenderSessionCleaner {
    private static final String COMPOSE_VIEW_ADAPTER_FQN = "androidx.compose.ui.tooling.ComposeViewAdapter";
    private static final String RECOMPOSER_FQN = "androidx.compose.runtime.Recomposer";
    private static final String WINDOW_RECOMPOSER_FQN = "androidx.compose.ui.platform.WindowRecomposer_androidKt";
    private static final String SNAPSHOT_KT_FQN = "androidx.compose.runtime.snapshots.SnapshotKt";
    private static final String ANDROID_UI_DISPATCHER_FQN = "androidx.compose.ui.platform.AndroidUiDispatcher";
    private static final String ANDROID_COMPOSE_VIEW_FQN = "androidx.compose.ui.platform.AndroidComposeView";
    private static final String FONT_REQUEST_WORKER_FQN = "androidx.core.provider.FontRequestWorker";
    private static final String TYPEFACE_COMPAT_FQN = "androidx.core.graphics.TypefaceCompat";
    private static final String LOCAL_BROADCAST_MANAGER_FQN =
            "androidx.localbroadcastmanager.content.LocalBroadcastManager";
    private static final String WINDOW_MANAGER_GLOBAL_FQN = "android.view.WindowManagerGlobal";
    private static final String[] GAP_WORKER_CLASS_NAMES = {
        "androidx.recyclerview.widget.GapWorker",
        "android.support.v7.widget.GapWorker",
    };

    private RenderSessionCleaner() {}

    /**
     * Enables Compose Recomposer hot-reload mode on the given project class loader so
     * recoverable composition errors are recorded and can be drained after each render.
     */
    public static void enableComposeHotReloadMode(ClassLoader classLoader) {
        if (classLoader == null) {
            return;
        }
        try {
            Class<?> recomposerClass = classLoader.loadClass(RECOMPOSER_FQN);
            Object companion = recomposerClass.getField("Companion").get(null);
            if (companion == null) {
                return;
            }
            for (Method m : companion.getClass().getMethods()) {
                if ((m.getName().equals("setHotReloadEnabled")
                                || m.getName().startsWith("setHotReloadEnabled$"))
                        && m.getParameterCount() == 1
                        && m.getParameterTypes()[0] == boolean.class) {
                    m.setAccessible(true);
                    m.invoke(companion, Boolean.TRUE);
                    return;
                }
            }
        } catch (Throwable ignored) {
        }
    }

    /**
     * Drains recorded Compose Recomposer hot-reload errors into the preview diagnostic log.
     */
    public static void collectHotReloadErrors(ClassLoader classLoader, PreviewLayoutLog log) {
        if (classLoader == null || log == null || !isLoaded(classLoader, RECOMPOSER_FQN)) {
            return;
        }
        try {
            Class<?> recomposerClass = classLoader.loadClass(RECOMPOSER_FQN);
            Object companion = recomposerClass.getField("Companion").get(null);
            if (companion == null) {
                return;
            }
            Method clearErrors = null;
            for (Method m : companion.getClass().getMethods()) {
                if ((m.getName().equals("clearErrors") || m.getName().startsWith("clearErrors$"))
                        && m.getParameterCount() == 0) {
                    clearErrors = m;
                    break;
                }
            }
            if (clearErrors == null) {
                return;
            }
            clearErrors.setAccessible(true);
            Object result = clearErrors.invoke(companion);
            if (!(result instanceof Collection<?> errors)) {
                return;
            }
            for (Object entry : errors) {
                if (entry == null) {
                    continue;
                }
                Throwable cause = null;
                if (entry instanceof Throwable t) {
                    cause = t;
                } else {
                    try {
                        Method getCause = entry.getClass().getMethod("getCause");
                        getCause.setAccessible(true);
                        Object c = getCause.invoke(entry);
                        if (c instanceof Throwable t) {
                            cause = t;
                        }
                    } catch (Throwable ignored) {
                    }
                }
                String msg = cause != null && cause.getMessage() != null
                        ? cause.getMessage()
                        : String.valueOf(entry);
                log.error("COMPOSE_RECOMPOSITION_ERROR", msg, cause, null, null);
            }
        } catch (Throwable ignored) {
        }
    }

    /**
     * Disposes a layoutlib {@link RenderSession} cleanly on the render thread:
     * 1. Invokes {@code ComposeViewAdapter.dispose$*()} inside {@code session.execute(...)} so
     *    Compose compositions, PreviewAnimationClock subscriptions, LifecycleRegistry, and
     *    ViewModelStore shut down cleanly before window detachment.
     * 2. Releases and disposes the layoutlib {@link RenderSession}.
     * 3. Clears static/ThreadLocal state across Compose, AndroidX, and layoutlib WindowManagerGlobal
     *    so background coroutines stop and closed {@link ProjectClassLoader} instances can be GC'd.
     */
    public static void disposeSession(RenderSession session, ClassLoader classLoader) {
        if (session != null) {
            disposeComposeViewAdapters(session, classLoader);
            try {
                session.releaseRender();
            } catch (Throwable ignored) {
            }
            try {
                session.dispose();
            } catch (Throwable ignored) {
            }
        }
        clearWindowManagerGlobal(classLoader);
        if (classLoader != null) {
            clearComposeStaticState(classLoader);
            clearFontRequestWorker(classLoader);
            clearTypefaceCompatCache(classLoader);
            clearLocalBroadcastManager(classLoader);
            clearGapWorkerThreadLocal(classLoader);
        }
    }

    private static boolean isLoaded(ClassLoader classLoader, String className) {
        if (classLoader instanceof ProjectClassLoader pcl) {
            return pcl.hasLoadedClass(className);
        }
        return true;
    }

    private static void disposeComposeViewAdapters(RenderSession session, ClassLoader classLoader) {
        if (classLoader != null && !isLoaded(classLoader, COMPOSE_VIEW_ADAPTER_FQN)) {
            return;
        }
        try {
            session.execute(() -> {
                List<ViewInfo> roots = session.getRootViews();
                if (roots == null || roots.isEmpty()) {
                    return;
                }
                for (ViewInfo root : roots) {
                    disposeComposeAdaptersInTree(root);
                }
            });
        } catch (Throwable ignored) {
        }
    }

    private static void disposeComposeAdaptersInTree(ViewInfo info) {
        if (info == null) {
            return;
        }
        Object view = info.getViewObject();
        if (view != null && COMPOSE_VIEW_ADAPTER_FQN.equals(view.getClass().getName())) {
            invokeAdapterDispose(view);
        }
        List<ViewInfo> children = info.getChildren();
        if (children != null) {
            for (ViewInfo child : children) {
                disposeComposeAdaptersInTree(child);
            }
        }
    }

    private static void invokeAdapterDispose(Object adapter) {
        try {
            for (Method m : adapter.getClass().getMethods()) {
                String name = m.getName();
                if ((name.equals("dispose") || name.startsWith("dispose$")) && m.getParameterCount() == 0) {
                    m.setAccessible(true);
                    m.invoke(adapter);
                    return;
                }
            }
        } catch (Throwable ignored) {
        }
    }

    private static void clearComposeStaticState(ClassLoader classLoader) {
        clearRunningRecomposers(classLoader);
        clearWindowRecomposerAnimationScale(classLoader);
        clearSnapshotObservers(classLoader, "applyObservers");
        clearSnapshotObservers(classLoader, "globalWriteObservers");
        clearAndroidUiDispatcherTrampoline(classLoader);
        clearAndroidComposeViewStatics(classLoader);
    }

    private static void clearRunningRecomposers(ClassLoader classLoader) {
        if (!isLoaded(classLoader, RECOMPOSER_FQN)) {
            return;
        }
        try {
            Class<?> recomposerClass = classLoader.loadClass(RECOMPOSER_FQN);
            if (recomposerClass.getClassLoader() != classLoader) {
                return;
            }
            Field runningField = recomposerClass.getDeclaredField("_runningRecomposers");
            runningField.setAccessible(true);
            Object flow = runningField.get(null);
            if (flow == null) {
                return;
            }
            Method getValue = flow.getClass().getMethod("getValue");
            getValue.setAccessible(true);
            Object current = getValue.invoke(flow);
            if (!(current instanceof Set<?> running) || running.isEmpty()) {
                return;
            }
            Object companion = recomposerClass.getField("Companion").get(null);
            if (companion == null) {
                return;
            }
            Method removeRunning = null;
            for (Method m : companion.getClass().getDeclaredMethods()) {
                if (m.getName().contains("removeRunning") && m.getParameterCount() == 1) {
                    removeRunning = m;
                    break;
                }
            }
            if (removeRunning == null) {
                for (Method m : recomposerClass.getDeclaredMethods()) {
                    if (Modifier.isStatic(m.getModifiers())
                            && m.getName().contains("removeRunning")
                            && m.getParameterCount() == 2) {
                        removeRunning = m;
                        break;
                    }
                }
            }
            if (removeRunning == null) {
                return;
            }
            removeRunning.setAccessible(true);
            List<Object> snapshot = new ArrayList<>(running);
            for (Object info : snapshot) {
                if (Modifier.isStatic(removeRunning.getModifiers()) && removeRunning.getParameterCount() == 2) {
                    removeRunning.invoke(null, companion, info);
                } else {
                    removeRunning.invoke(companion, info);
                }
            }
        } catch (Throwable ignored) {
        }
    }

    private static void clearWindowRecomposerAnimationScale(ClassLoader classLoader) {
        if (!isLoaded(classLoader, WINDOW_RECOMPOSER_FQN)) {
            return;
        }
        try {
            Class<?> cls = classLoader.loadClass(WINDOW_RECOMPOSER_FQN);
            if (cls.getClassLoader() != classLoader) {
                return;
            }
            Field f = cls.getDeclaredField("animationScale");
            f.setAccessible(true);
            Object value = f.get(null);
            if (value instanceof Map<?, ?> map) {
                map.clear();
            }
        } catch (Throwable ignored) {
        }
    }

    private static void clearSnapshotObservers(ClassLoader classLoader, String fieldName) {
        if (!isLoaded(classLoader, SNAPSHOT_KT_FQN)) {
            return;
        }
        try {
            Class<?> cls = classLoader.loadClass(SNAPSHOT_KT_FQN);
            if (cls.getClassLoader() != classLoader) {
                return;
            }
            Field f = cls.getDeclaredField(fieldName);
            f.setAccessible(true);
            Object value = f.get(null);
            if (value instanceof Collection<?> col) {
                col.clear();
            }
        } catch (Throwable ignored) {
        }
    }

    private static void clearAndroidUiDispatcherTrampoline(ClassLoader classLoader) {
        if (!isLoaded(classLoader, ANDROID_UI_DISPATCHER_FQN)) {
            return;
        }
        try {
            Class<?> uiDispatcher = classLoader.loadClass(ANDROID_UI_DISPATCHER_FQN);
            if (uiDispatcher.getClassLoader() != classLoader) {
                return;
            }
            Field delegateField = uiDispatcher.getDeclaredField("Main$delegate");
            delegateField.setAccessible(true);
            Object mainDelegate = delegateField.get(null);
            if (mainDelegate == null) {
                return;
            }
            Method isInitialized = mainDelegate.getClass().getMethod("isInitialized");
            isInitialized.setAccessible(true);
            if (!Boolean.TRUE.equals(isInitialized.invoke(mainDelegate))) {
                return;
            }
            Object companion = uiDispatcher.getField("Companion").get(null);
            Method getMain = companion.getClass().getDeclaredMethod("getMain");
            getMain.setAccessible(true);
            Object mainContext = getMain.invoke(companion);
            if (mainContext == null) {
                return;
            }
            Object dispatcherInstance = unwrapUiDispatcher(mainContext, uiDispatcher);
            if (dispatcherInstance == null) {
                return;
            }
            Field trampolineField = uiDispatcher.getDeclaredField("toRunTrampolined");
            trampolineField.setAccessible(true);
            Object queue = trampolineField.get(dispatcherInstance);
            if (queue instanceof Collection<?> col) {
                Field lockField = null;
                try {
                    lockField = uiDispatcher.getDeclaredField("lock");
                    lockField.setAccessible(true);
                } catch (Throwable ignored) {
                }
                Object lock = lockField != null ? lockField.get(dispatcherInstance) : null;
                if (lock != null) {
                    synchronized (lock) {
                        col.clear();
                    }
                } else {
                    col.clear();
                }
            }
        } catch (Throwable ignored) {
        }
    }

    private static Object unwrapUiDispatcher(Object context, Class<?> uiDispatcherClass) {
        if (uiDispatcherClass.isInstance(context)) {
            return context;
        }
        Object cur = context;
        for (int depth = 0; depth < 6 && cur != null; depth++) {
            try {
                Field elementField = cur.getClass().getDeclaredField("element");
                elementField.setAccessible(true);
                Object elem = elementField.get(cur);
                if (uiDispatcherClass.isInstance(elem)) {
                    return elem;
                }
                Field leftField = cur.getClass().getDeclaredField("left");
                leftField.setAccessible(true);
                Object left = leftField.get(cur);
                if (uiDispatcherClass.isInstance(left)) {
                    return left;
                }
                cur = left;
            } catch (Throwable ignored) {
                break;
            }
        }
        return null;
    }

    private static void clearAndroidComposeViewStatics(ClassLoader classLoader) {
        if (!isLoaded(classLoader, ANDROID_COMPOSE_VIEW_FQN)) {
            return;
        }
        try {
            Class<?> cls = classLoader.loadClass(ANDROID_COMPOSE_VIEW_FQN);
            if (cls.getClassLoader() != classLoader) {
                return;
            }
            clearMutableStaticCollections(cls);
            String companionFqn = ANDROID_COMPOSE_VIEW_FQN + "$Companion";
            if (isLoaded(classLoader, companionFqn)) {
                Class<?> companion = classLoader.loadClass(companionFqn);
                if (companion.getClassLoader() == classLoader) {
                    clearMutableStaticCollections(companion);
                }
            }
        } catch (Throwable ignored) {
        }
    }

    private static void clearMutableStaticCollections(Class<?> clazz) {
        for (Field field : clazz.getDeclaredFields()) {
            int mods = field.getModifiers();
            if (!Modifier.isStatic(mods)) {
                continue;
            }
            try {
                field.setAccessible(true);
                Object value = field.get(null);
                if (value == null) {
                    continue;
                }
                if (value instanceof Collection<?> col) {
                    col.clear();
                } else if (value instanceof Map<?, ?> map) {
                    map.clear();
                } else if (value.getClass().getName().startsWith("androidx.collection.Mutable")) {
                    try {
                        Method clear = value.getClass().getMethod("clear");
                        clear.setAccessible(true);
                        clear.invoke(value);
                    } catch (Throwable ignored) {
                    }
                }
                if (!Modifier.isFinal(mods) && !field.getType().isPrimitive()) {
                    field.set(null, null);
                }
            } catch (Throwable ignored) {
            }
        }
    }

    private static void clearFontRequestWorker(ClassLoader classLoader) {
        if (!isLoaded(classLoader, FONT_REQUEST_WORKER_FQN)) {
            return;
        }
        try {
            Class<?> cls = classLoader.loadClass(FONT_REQUEST_WORKER_FQN);
            if (cls.getClassLoader() != classLoader) {
                return;
            }
            try {
                Field pendingField = cls.getDeclaredField("PENDING_REPLIES");
                pendingField.setAccessible(true);
                Object pending = pendingField.get(null);
                if (pending != null) {
                    pending.getClass().getMethod("clear").invoke(pending);
                }
            } catch (Throwable ignored) {
            }
            try {
                Method reset = cls.getDeclaredMethod("resetTypefaceCache");
                reset.setAccessible(true);
                reset.invoke(null);
            } catch (Throwable ignored) {
            }
            try {
                Field execField = cls.getDeclaredField("DEFAULT_EXECUTOR_SERVICE");
                execField.setAccessible(true);
                Object exec = execField.get(null);
                if (exec instanceof ExecutorService service) {
                    service.shutdownNow();
                }
            } catch (Throwable ignored) {
            }
        } catch (Throwable ignored) {
        }
    }

    private static void clearTypefaceCompatCache(ClassLoader classLoader) {
        if (!isLoaded(classLoader, TYPEFACE_COMPAT_FQN)) {
            return;
        }
        try {
            Class<?> cls = classLoader.loadClass(TYPEFACE_COMPAT_FQN);
            if (cls.getClassLoader() != classLoader) {
                return;
            }
            Method clearCache = cls.getDeclaredMethod("clearCache");
            clearCache.setAccessible(true);
            clearCache.invoke(null);
        } catch (Throwable ignored) {
        }
    }

    private static void clearLocalBroadcastManager(ClassLoader classLoader) {
        if (!isLoaded(classLoader, LOCAL_BROADCAST_MANAGER_FQN)) {
            return;
        }
        try {
            Class<?> cls = classLoader.loadClass(LOCAL_BROADCAST_MANAGER_FQN);
            if (cls.getClassLoader() != classLoader) {
                return;
            }
            Field instanceField = cls.getDeclaredField("mInstance");
            instanceField.setAccessible(true);
            instanceField.set(null, null);
        } catch (Throwable ignored) {
        }
    }

    /**
     * Trims layoutlib's {@code WindowManagerGlobal.mWindowViewsListenerGroup.mLastValue} so
     * detached Views from closed sessions cannot pin private {@link ProjectClassLoader}s in heap.
     */
    @SuppressWarnings("unchecked")
    private static void clearWindowManagerGlobal(ClassLoader classLoader) {
        try {
            ClassLoader loader = classLoader != null ? classLoader : Bridge.class.getClassLoader();
            Class<?> wmgClass = loader.loadClass(WINDOW_MANAGER_GLOBAL_FQN);
            Field defaultField = wmgClass.getDeclaredField("sDefaultWindowManager");
            defaultField.setAccessible(true);
            Object global = defaultField.get(null);
            if (global == null) {
                return;
            }
            Field lockField = wmgClass.getDeclaredField("mLock");
            lockField.setAccessible(true);
            Object lock = lockField.get(global);
            if (lock == null) {
                lock = global;
            }
            Field viewsField = wmgClass.getDeclaredField("mViews");
            viewsField.setAccessible(true);
            Field groupField = wmgClass.getDeclaredField("mWindowViewsListenerGroup");
            groupField.setAccessible(true);
            Object group = groupField.get(global);
            if (group == null) {
                return;
            }
            Field lastValueField = group.getClass().getDeclaredField("mLastValue");
            lastValueField.setAccessible(true);
            Collection<Object> oldLastValue = null;
            List<Object> currentViews;
            synchronized (lock) {
                Object viewsObj = viewsField.get(global);
                currentViews = viewsObj instanceof Collection<?> c ? new ArrayList<>(c) : new ArrayList<>();
                Object prev = lastValueField.get(group);
                if (prev instanceof Collection<?> c) {
                    oldLastValue = (Collection<Object>) c;
                }
                lastValueField.set(group, currentViews);
            }
            if (oldLastValue != null) {
                try {
                    oldLastValue.retainAll(currentViews);
                } catch (UnsupportedOperationException ignored) {
                }
            }
        } catch (Throwable ignored) {
        }
    }

    private static void clearGapWorkerThreadLocal(ClassLoader classLoader) {
        for (String name : GAP_WORKER_CLASS_NAMES) {
            if (!isLoaded(classLoader, name)) {
                continue;
            }
            try {
                Class<?> gapWorkerClass = classLoader.loadClass(name);
                if (gapWorkerClass.getClassLoader() != classLoader) {
                    continue;
                }
                Field sGapWorker = gapWorkerClass.getDeclaredField("sGapWorker");
                sGapWorker.setAccessible(true);
                Object tlObj = sGapWorker.get(null);
                if (tlObj instanceof ThreadLocal<?> tl) {
                    Object worker = tl.get();
                    if (worker != null) {
                        try {
                            Field rvField = worker.getClass().getDeclaredField("mRecyclerViews");
                            rvField.setAccessible(true);
                            Object rvList = rvField.get(worker);
                            if (rvList instanceof Collection<?> c) {
                                c.clear();
                            }
                        } catch (Throwable ignored) {
                        }
                    }
                    tl.remove();
                }
            } catch (Throwable ignored) {
            }
        }
    }
}
