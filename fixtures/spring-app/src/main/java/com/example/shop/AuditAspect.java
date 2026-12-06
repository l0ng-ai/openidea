package com.example.shop;

import org.aspectj.lang.JoinPoint;
import org.aspectj.lang.annotation.After;
import org.aspectj.lang.annotation.Aspect;
import org.aspectj.lang.annotation.Before;
import org.aspectj.lang.annotation.Pointcut;
import org.springframework.core.Ordered;
import org.springframework.stereotype.Component;

/**
 * Order from {@link Ordered#getOrder()}, so {@code audit} is second in {@code place}'s chooser.
 * {@code trace} matches {@code @annotation} on the method and {@code @within} on the class, and
 * references {@link LoggingAspect}'s pointcut by its qualified name.
 */
@Aspect
@Component
public class AuditAspect implements Ordered {

    @Pointcut("execution(* com.example.shop.OrderService.place(..))")
    public void orderPlacement() {}

    @Override
    public int getOrder() {
        return 2;
    }

    @After("orderPlacement()")
    public void audit(JoinPoint joinPoint) {
        System.out.println("audit " + joinPoint.getSignature().toShortString());
    }

    @Before("com.example.shop.LoggingAspect.serviceLayer() && (@annotation(com.example.shop.Audited) || @within(com.example.shop.Audited))")
    public void trace(JoinPoint joinPoint) {
        System.out.println("traced " + joinPoint.getSignature().toShortString());
    }
}
