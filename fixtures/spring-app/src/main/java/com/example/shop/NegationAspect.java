package com.example.shop;

import org.aspectj.lang.JoinPoint;
import org.aspectj.lang.annotation.Aspect;
import org.aspectj.lang.annotation.Before;
import org.springframework.stereotype.Component;

/**
 * Negation: {@code !@annotation(com.example.shop.Audited)} excludes {@link Inventory#reconcile()}
 * from this advice, while {@link Inventory#stock(String)} carries no annotation and is matched:
 * the advice method's icon navigates to {@code stock} only, and {@code reconcile} shows just
 * {@link AuditAspect#trace}, the {@code @annotation} advice it still matches.
 */
@Aspect
@Component
public class NegationAspect {

    @Before("execution(* com.example.shop.Inventory.*(..)) && !@annotation(com.example.shop.Audited)")
    public void beforeUnannotated(JoinPoint joinPoint) {
        System.out.println("unannotated " + joinPoint.getSignature().toShortString());
    }
}
