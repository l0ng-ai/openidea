using System.Linq;

namespace Shop;

public static class Cart
{
    public static decimal Total(params decimal[] prices) => prices.Sum();

    public static decimal Discount(decimal total) => total >= 100 ? total * 0.9m : total;
}
