using NUnit.Framework;

namespace Shop.Billing.Tests
{
    public class InvoiceTests
    {
        [Test]
        public void SumsLines() => Assert.That(Cart.Total(2, 3), Is.EqualTo(5m));

        [TestCase(1)]
        [TestCase(2)]
        public void KeepsPositiveTotals(int price) => Assert.That(Cart.Total(price), Is.GreaterThan(0m));
    }
}
