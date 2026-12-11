package com.example.shop;

import org.springframework.stereotype.Service;

@Service
public class OrderService {
    /** {@code @annotation(Audited)} in AuditAspect.trace matches this method. */
    @Audited
    public String place(String item) {
        return "order:" + item;
    }
}
