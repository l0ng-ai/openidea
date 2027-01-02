package ai.openidea.android.preview;

import com.android.ide.common.rendering.api.ILayoutLog;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;

public final class PreviewLayoutLog implements ILayoutLog {
    private final List<Diagnostic> diagnostics = Collections.synchronizedList(new ArrayList<>());

    public List<Diagnostic> snapshot() {
        synchronized (diagnostics) {
            return new ArrayList<>(diagnostics);
        }
    }

    public void clear() {
        diagnostics.clear();
    }

    public void add(String level, String code, String message) {
        diagnostics.add(new Diagnostic(level, code, message));
    }

    @Override
    public void warning(String tag, String message, Object viewCookie, Object data) {
        String code = tag != null ? tag : "LAYOUTLIB_WARN";
        diagnostics.add(new Diagnostic("warn", code, message != null ? message : ""));
        System.err.println("[layoutlib WARN " + code + "] " + message);
    }

    @Override
    public void fidelityWarning(String tag, String message, Throwable throwable, Object viewCookie, Object data) {
        String code = tag != null ? tag : "FIDELITY_WARN";
        String msg = message != null ? message : (throwable != null ? throwable.toString() : "");
        diagnostics.add(new Diagnostic("warn", code, msg));
        System.err.println("[layoutlib FIDELITY " + code + "] " + msg);
    }

    @Override
    public void error(String tag, String message, Object viewCookie, Object data) {
        String code = tag != null ? tag : "LAYOUTLIB_ERROR";
        diagnostics.add(new Diagnostic("error", code, message != null ? message : ""));
        System.err.println("[layoutlib ERROR " + code + "] " + message);
    }

    @Override
    public void error(String tag, String message, Throwable throwable, Object viewCookie, Object data) {
        String code = tag != null ? tag : "LAYOUTLIB_ERROR";
        String msg = message != null ? message : "";
        if (throwable != null) {
            msg = msg.isEmpty() ? throwable.toString() : (msg + ": " + throwable);
        }
        diagnostics.add(new Diagnostic("error", code, msg));
        System.err.println("[layoutlib ERROR " + code + "] " + msg);
        if (throwable != null) {
            throwable.printStackTrace(System.err);
        }
    }

    @Override
    public void logAndroidFramework(int priority, String tag, String message) {
        if (priority >= 5) { // WARN or ERROR
            System.err.println("[android " + tag + "] " + message);
        }
    }
}
