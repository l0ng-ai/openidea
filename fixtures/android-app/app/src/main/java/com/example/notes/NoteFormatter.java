package com.example.notes;

/** Java source in the Kotlin app: a breakpoint target for Java debugging. */
public final class NoteFormatter {
    private NoteFormatter() {}

    public static String format(String title, int count) {
        String plural = count == 1 ? "note" : "notes";
        String line = title + " · " + count + " " + plural;
        return line;
    }
}
