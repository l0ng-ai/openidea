package com.example;

import org.testng.Assert;
import org.testng.annotations.DataProvider;
import org.testng.annotations.Test;

public class CartNgTest {
    @DataProvider
    public Object[][] prices() {
        return new Object[][] {{1}, {20}};
    }

    @Test(dataProvider = "prices")
    public void addsOnePrice(int price) {
        Cart cart = new Cart();
        cart.add(price);
        Assert.assertEquals(cart.total(), price);
    }
}
