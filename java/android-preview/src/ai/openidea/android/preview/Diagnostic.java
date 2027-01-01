package ai.openidea.android.preview;

public final class Diagnostic {
    public final String level;
    public final String code;
    public final String message;

    public Diagnostic(String level, String code, String message) {
        this.level = level;
        this.code = code;
        this.message = message;
    }
}
