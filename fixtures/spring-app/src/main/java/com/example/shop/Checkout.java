package com.example.shop;

import java.time.Clock;
import java.util.List;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.stereotype.Component;

/**
 * Bean navigation: each injection point has a gutter icon to its bean, and each bean one back to
 * where it is injected. Remove {@code @Qualifier("sms")} and both notifiers become candidates for
 * {@code channel}; remove {@code @Component} from SmsNotifier and its icons go away.
 * AOP navigation: the class-level {@code @Audited} makes {@code checkout} an {@code @within}
 * target of AuditAspect.trace.
 */
@Audited
@Component
public class Checkout {
    @Autowired
    @Qualifier("sms")
    private Notifier channel;

    @Autowired
    private List<Notifier> everyNotifier;

    private final OrderService service;
    private final Clock clock;

    // Two injection points on one line, each with its own icon.
    public Checkout(OrderService service, Clock clock) {
        this.service = service;
        this.clock = clock;
    }

    public String checkout(String item) {
        String order = service.place(item);
        channel.send(order + " at " + clock.instant());
        everyNotifier.forEach(n -> n.send("audit " + order));
        return order;
    }
}
