package com.example.shop;

import org.springframework.stereotype.Component;

@Component("email")
public class EmailNotifier implements Notifier {
    @Override
    public void send(String message) {
        System.out.println("email: " + message);
    }
}
