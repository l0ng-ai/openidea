using Microsoft.VisualStudio.TestTools.UnitTesting;

namespace Shop.Stock.Tests;

[TestClass]
public class StockTests
{
    [TestMethod]
    public void CountsItems() => Assert.AreEqual(3m, Cart.Total(1, 1, 1));

    [DataTestMethod]
    [DataRow(1)]
    [DataRow(2)]
    public void KeepsPositiveTotals(int price) => Assert.IsTrue(Cart.Total(price) > 0);
}
