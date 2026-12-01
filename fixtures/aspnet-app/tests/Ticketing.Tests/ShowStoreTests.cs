using Ticketing.Web.Models;

namespace Ticketing.Tests;

public sealed class ShowStoreTests
{
    private readonly InMemoryShowStore _store = new();

    [Fact]
    public void Booking_takes_seats()
    {
        var show = _store.Find("the-tempest")!;

        Assert.True(_store.TryBook(show.Slug, 3, out var left));
        Assert.Equal(5, left);
        Assert.Equal(5, _store.SeatsLeft(show));
    }

    [Fact]
    public void Overbooking_takes_no_seats()
    {
        Assert.False(_store.TryBook("the-tempest", 9, out var left));
        Assert.Equal(8, left);
    }

    [Theory]
    [InlineData("jazz-night", true)]
    [InlineData("opera-gala", false)]
    public void Finds_shows_by_slug(string slug, bool found) => Assert.Equal(found, _store.Find(slug) is not null);
}
