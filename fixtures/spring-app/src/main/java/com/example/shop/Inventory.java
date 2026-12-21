package com.example.shop;

import org.springframework.stereotype.Component;

/**
 * Negation demo with {@link NegationAspect}: {@code stock} carries no {@code @Audited}, so that
 * aspect's advice matches it; {@code reconcile} is annotated, so {@code !@annotation} excludes it.
 */
@Component
public class Inventory {
    public String stock(String item) {
        return "stock:" + item;
    }

    @Audited
    public void reconcile() {}
}
