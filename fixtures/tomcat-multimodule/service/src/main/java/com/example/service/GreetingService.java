package com.example.service;

import com.example.common.Greeting;

public class GreetingService {
    private final Greeting greeting = new Greeting();

    public String greet(String name) {
        return greeting.message(name);
    }
}
