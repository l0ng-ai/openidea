// A CPU-bound program for Run with Profiler (.NET): most samples land in CountPrimes / IsPrime.
using System;

namespace Primes;

public static class Program
{
    public static void Main(string[] args)
    {
        var limit = args.Length > 0 ? int.Parse(args[0]) : 3_000_000;
        Console.WriteLine($"{CountPrimes(limit)} primes below {limit}");
    }

    static int CountPrimes(int limit)
    {
        var count = 0;
        for (var n = 2; n < limit; n++)
        {
            if (IsPrime(n)) count++;
        }
        return count;
    }

    static bool IsPrime(int n)
    {
        for (var d = 2; d * d <= n; d++)
        {
            if (n % d == 0) return false;
        }
        return true;
    }
}
