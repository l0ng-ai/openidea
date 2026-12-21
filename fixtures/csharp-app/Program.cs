using Newtonsoft.Json;

namespace Orders;

public record Order(string Customer, int Quantity);

public static class Program
{
    public static void Main()
    {
        var order = new Order("alice", 3);
        var json = JsonConvert.SerializeObject(order); // Set a breakpoint here
        var count = int.Parse("42");
        var totals = new List<int> { 3, 1, 2 };
        totals.Sort((a, b) =>
        {
            return a.CompareTo(b); // Called from the framework's sort
        });
        Console.WriteLine($"{json} {count} {string.Join(",", totals)}");
    }
}
