package com.example.shop;

import org.aspectj.lang.ProceedingJoinPoint;
import org.aspectj.lang.annotation.Around;
import org.aspectj.lang.annotation.Aspect;
import org.springframework.core.annotation.Order;
import org.springframework.stereotype.Component;

/**
 * {@code execution} with {@code *} (return type and method) and {@code ..} (package and
 * arguments), and {@code @Order(3)}: its advice is last in {@code place}'s chooser.
 */
@Aspect
@Component
@Order(3)
public class TimingAspect {

    @Around("execution(* com.example.shop..*Service.*(..))")
    public Object timed(ProceedingJoinPoint joinPoint) throws Throwable {
        long start = System.nanoTime();
        try {
            return joinPoint.proceed();
        } finally {
            System.out.println(joinPoint.getSignature().toShortString() + " took " + (System.nanoTime() - start) + " ns");
        }
    }
}
