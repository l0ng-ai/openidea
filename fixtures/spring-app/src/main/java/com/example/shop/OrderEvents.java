package com.example.shop;

import org.springframework.context.ApplicationEventPublisher;
import org.springframework.stereotype.Component;

/**
 * Event navigation: each {@code publishEvent} call has a gutter icon to the listeners that receive
 * its event, and each listener in OrderListeners one back. Nobody listens for a String, so
 * {@code publishUnheard} has none.
 */
@Component
public class OrderEvents {
    private final ApplicationEventPublisher publisher;

    public OrderEvents(ApplicationEventPublisher publisher) {
        this.publisher = publisher;
    }

    public void publishPlaced(String item) {
        publisher.publishEvent(new OrderPlacedEvent(item));
    }

    public void publishAgain(OrderPlacedEvent event) {
        publisher.publishEvent(event);
    }

    public void publishGift() {
        publisher.publishEvent(new GiftOrderPlacedEvent(this));
    }

    public void publishUnheard() {
        publisher.publishEvent("nobody listens");
    }
}
