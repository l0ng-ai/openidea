package com.example.common;

public final class Greeting {
    private static final String VERSION = "v1";

    private Greeting() {}

    public static String message(String name) {
        return "Hello, " + name + " from common " + VERSION;
    }
}
