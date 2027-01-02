package com.example;

import org.junit.Test;

import static org.junit.Assert.assertEquals;

public class LegacyCartTest {
    @Test
    public void startsEmpty() {
        assertEquals(0, new Cart().total());
    }
}
