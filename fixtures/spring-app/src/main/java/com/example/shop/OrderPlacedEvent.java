package com.example.shop;

/** Published as a plain object: Spring wraps it in a PayloadApplicationEvent. */
public record OrderPlacedEvent(String item) {}
