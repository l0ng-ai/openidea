package com.example.shop;

import org.aspectj.lang.JoinPoint;
import org.aspectj.lang.annotation.Aspect;
import org.aspectj.lang.annotation.Before;
import org.springframework.stereotype.Component;

/**
 * {@code args(...)} is outside the first slice: this advice method and the methods its pointcut
 * names show no AOP icon.
 */
@Aspect
@Component
public class UnsupportedAspect {

    @Before("execution(* com.example.shop..*.*(..)) && args(java.lang.String)")
    public void logArgument(JoinPoint joinPoint) {
        System.out.println("argument " + joinPoint.getArgs()[0]);
    }
}
