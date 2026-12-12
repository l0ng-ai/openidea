package com.example.shop;

import org.springframework.context.ApplicationEvent;

public class GiftOrderPlacedEvent extends ApplicationEvent {
    public GiftOrderPlacedEvent(Object source) {
        super(source);
    }
}
