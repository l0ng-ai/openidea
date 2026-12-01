namespace Ticketing.Web.Models;

public interface IShowStore
{
    IReadOnlyList<Show> All();

    Show? Find(string slug);

    int SeatsLeft(Show show);

    /// <summary>Books <paramref name="quantity"/> seats, or none when fewer are left.</summary>
    bool TryBook(string slug, int quantity, out int seatsLeft);
}

public sealed class InMemoryShowStore : IShowStore
{
    private static readonly Show[] Shows =
    [
        new("jazz-night", "Jazz Night", Genre.Jazz, new DateOnly(2027, 1, 15), "The Cellar", 25m, 120),
        new("stand-up-sunday", "Stand-up Sunday", Genre.Comedy, new DateOnly(2027, 1, 17), "Harbour Hall", 0m, 80),
        new("the-tempest", "The Tempest", Genre.Theatre, new DateOnly(2027, 2, 3), "Lindenhof Theatre", 42.5m, 8),
    ];

    private readonly Lock _lock = new();

    // FIXME: bookings live in memory and are gone after a restart.
    private readonly Dictionary<string, int> _sold = [];

    public IReadOnlyList<Show> All() => Shows;

    public Show? Find(string slug) => Shows.FirstOrDefault(s => s.Slug == slug);

    public int SeatsLeft(Show show)
    {
        lock (_lock)
        {
            return show.Capacity - _sold.GetValueOrDefault(show.Slug);
        }
    }

    public bool TryBook(string slug, int quantity, out int seatsLeft)
    {
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(quantity);
        var show = Find(slug) ?? throw new KeyNotFoundException(slug);
        lock (_lock)
        {
            seatsLeft = show.Capacity - _sold.GetValueOrDefault(slug);
            if (quantity > seatsLeft)
            {
                return false;
            }
            _sold[slug] = _sold.GetValueOrDefault(slug) + quantity;
            seatsLeft -= quantity;
            return true;
        }
    }
}
