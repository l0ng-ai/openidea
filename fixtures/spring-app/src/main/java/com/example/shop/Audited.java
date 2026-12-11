package com.example.shop;

import java.lang.annotation.ElementType;
import java.lang.annotation.Retention;
import java.lang.annotation.RetentionPolicy;
import java.lang.annotation.Target;

/**
 * Method-level {@code @annotation} and type-level {@code @within} target for AOP navigation:
 * {@link OrderService#place(String)} and {@link Inventory#reconcile()} carry it on the method,
 * {@link Checkout} on the class.
 */
@Retention(RetentionPolicy.RUNTIME)
@Target({ElementType.METHOD, ElementType.TYPE})
public @interface Audited {}
