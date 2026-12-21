using Xunit;

namespace Shop.Tests;

public class CartTests
{
    [Fact]
    public void SumsPrices() => Assert.Equal(6m, Cart.Total(1, 2, 3));

    [Theory]
    [InlineData(1)]
    [InlineData(2)]
    public void KeepsPositiveTotals(int price) => Assert.True(Cart.Total(price) > 0);

    [Fact(Skip = "Shows a skipped test")]
    public void Skipped() { }

    public class Discounts
    {
        [Fact]
        public void TakesTenPercentFromHundred() => Assert.Equal(90m, Cart.Discount(100));

        // Fails on purpose: shows a failed test in the Unit Tests and Run windows.
        [Fact]
        public void KeepsSmallTotals() => Assert.Equal(10m, Cart.Discount(11));
    }
}
