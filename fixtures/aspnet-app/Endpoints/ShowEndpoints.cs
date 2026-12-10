using Ticketing.Models;

namespace Ticketing.Endpoints;

/// <summary>The show catalogue as a Minimal API.</summary>
public static class ShowEndpoints
{
    public static RouteGroupBuilder MapShowEndpoints(this RouteGroupBuilder group)
    {
        group.MapGet("/", () => Show.All);
        group.MapGet("/{slug}", GetShow).WithName("GetShow");
        group.MapMethods("/{slug}/seats", ["GET", "HEAD"], (string slug) =>
            Show.Find(slug) is { } show ? Results.Ok(show.Capacity) : Results.NotFound());
        return group;
    }

    private static IResult GetShow(string slug) =>
        Show.Find(slug) is { } show ? Results.Ok(show) : Results.NotFound();
}
