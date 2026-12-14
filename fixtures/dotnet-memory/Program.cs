// A program for .NET Counters and heap snapshots: it keeps orders alive, collects garbage and
// throws exceptions for the given number of seconds (until stopped without one).
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Threading;

namespace Shop;

public record Order(int Id, string Item);

public static class Program
{
    public static void Main(string[] args)
    {
        var seconds = args.Length > 0 ? int.Parse(args[0]) : int.MaxValue;
        var orders = new List<Order>();
        var clock = Stopwatch.StartNew();
        Console.WriteLine("ready");
        while (clock.Elapsed.TotalSeconds < seconds)
        {
            for (var i = 0; i < 2_000; i++)
            {
                orders.Add(new Order(orders.Count, $"item-{orders.Count}"));
            }
            if (orders.Count > 100_000)
            {
                orders.RemoveRange(0, 50_000);
            }
            try
            {
                throw new InvalidOperationException("out of stock");
            }
            catch (InvalidOperationException)
            {
            }
            Thread.Sleep(50);
        }
        Console.WriteLine($"{orders.Count} orders kept");
    }
}
