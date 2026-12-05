package com.example.shop;

/** Two beans implement it: injection points pick one with {@code @Qualifier}. */
public interface Notifier {
    void send(String message);
}
