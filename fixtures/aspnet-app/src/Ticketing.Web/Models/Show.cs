namespace Ticketing.Web.Models;

public enum Genre
{
    Jazz,
    Comedy,
    Theatre,
}

/// <summary>A show on sale. <see cref="Slug"/> is its id in URLs.</summary>
public sealed record Show(
    string Slug,
    string Title,
    Genre Genre,
    DateOnly Date,
    string Venue,
    decimal Price,
    int Capacity);
