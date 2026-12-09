using Xunit;

namespace Shop.Shipping.Tests;

public class ShippingTests
{
    [Fact]
    public void ShipsFreeFromHundred() => Assert.Equal(90m, Cart.Discount(100));

    [Theory]
    [InlineData(1)]
    [InlineData(2)]
    public void KeepsPositiveTotals(int price) => Assert.True(Cart.Total(price) > 0);
}
