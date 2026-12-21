package com.example.shop;

import org.springframework.context.ApplicationListener;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.context.event.EventListener;
import org.springframework.transaction.event.TransactionalEventListener;

/** The listeners of OrderEvents; {@code reserveStock} publishes its return value as an event. */
@Configuration
public class OrderListeners {
    @EventListener
    public StockReservedEvent reserveStock(OrderPlacedEvent event) {
        System.out.println("reserveStock " + event);
        return new StockReservedEvent(event.item());
    }

    @TransactionalEventListener(fallbackExecution = true)
    public void sendInvoice(OrderPlacedEvent event) {
        System.out.println("sendInvoice " + event);
    }

    @EventListener(classes = {StockReservedEvent.class, GiftOrderPlacedEvent.class})
    public void pack() {
        System.out.println("pack");
    }

    @Bean
    public ApplicationListener<GiftOrderPlacedEvent> wrapGift() {
        return event -> System.out.println("wrapGift " + event.getClass().getSimpleName());
    }
}
