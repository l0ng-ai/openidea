package com.example.shop;

import org.aspectj.lang.JoinPoint;
import org.aspectj.lang.annotation.After;
import org.aspectj.lang.annotation.Aspect;
import org.springframework.stereotype.Component;

/**
 * No order, so its rows show the advice kind only. {@code Notifier+} matches both
 * implementations: the advice's chooser has two targets, and each notifier has this one advice.
 */
@Aspect
@Component
public class NotificationAspect {

    @After("execution(* com.example.shop.Notifier+.send(..))")
    public void afterEverySend(JoinPoint joinPoint) {
        System.out.println("sent " + joinPoint.getSignature().toShortString());
    }
}
