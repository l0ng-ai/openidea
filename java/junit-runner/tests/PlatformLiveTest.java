package sample;

import org.junit.jupiter.api.Test;

/** A prompt printed without a newline shows when flushed: the JVM stops inside the test. */
class PlatformLiveTest {
    @Test
    void prompts() {
        System.out.print("Input: ");
        System.out.flush();
        Runtime.getRuntime().halt(3);
    }
}
