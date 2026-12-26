package com.example.common;

public class Greeting {
    public static final String VERSION = "v1";

    public String message(String name) {
        return "Hello, " + name + " from common " + VERSION;
    }
}
