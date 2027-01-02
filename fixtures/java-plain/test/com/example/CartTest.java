package com.example;

import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;

class CartTest {
    @Test
    void sumsPrices() {
        Cart cart = new Cart();
        cart.add(2);
        cart.add(3);
        assertEquals(5, cart.total());
    }

    @Test
    void rejectsNegativePrices() {
        assertThrows(IllegalArgumentException.class, () -> new Cart().add(-1));
    }

    @Test
    void intentionallyFails() {
        assertEquals(0, Boolean.getBoolean("openideaFail") ? 1 : 0, "switched on by -DopenideaFail=true");
    }
}
