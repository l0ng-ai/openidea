package com.example.shop;

import org.aspectj.lang.JoinPoint;
import org.aspectj.lang.annotation.AfterReturning;
import org.aspectj.lang.annotation.AfterThrowing;
import org.aspectj.lang.annotation.Aspect;
import org.aspectj.lang.annotation.Before;
import org.aspectj.lang.annotation.Pointcut;
import org.springframework.core.annotation.Order;
import org.springframework.stereotype.Component;

/**
 * AOP navigation: {@code place} is advised by four advices (the chooser), {@code checkout} by
 * two, {@code SmsNotifier.send} by one (a direct jump). {@code serviceLayer} is the named
 * pointcut another aspect references; the after advices use Spring's {@code pointcut} alias.
 */
@Aspect
@Component
@Order(1)
public class LoggingAspect {

    @Pointcut("within(com.example.shop..*)")
    public void serviceLayer() {}

    @Before("serviceLayer() && execution(* com.example.shop.OrderService.*(..))")
    public void beforeOrder(JoinPoint joinPoint) {
        System.out.println("before " + joinPoint.getSignature().toShortString());
    }

    @AfterReturning(pointcut = "execution(* com.example.shop.Checkout.checkout(..))", returning = "order")
    public void afterCheckout(Object order) {
        System.out.println("checkout returned " + order);
    }

    @AfterThrowing(pointcut = "execution(* com.example.shop.EmailNotifier.send(..))", throwing = "error")
    public void afterSendFailure(Throwable error) {
        System.out.println("email failed: " + error);
    }
}
