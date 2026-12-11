package sample;

import org.junit.Test;

/** Output a running test reports before it ends: the JVM stops inside the test. */
public class Junit4LiveTest {
    @Test
    public void printsWhileRunning() {
        System.out.println("step 1: started");
        Runtime.getRuntime().halt(3);
    }
}
