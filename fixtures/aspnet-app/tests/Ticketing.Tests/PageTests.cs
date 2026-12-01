using System.Net;
using Microsoft.AspNetCore.Mvc.Testing;

namespace Ticketing.Tests;

/// <summary>Renders the views, the Razor Page and the admin area through the whole app.</summary>
public sealed class PageTests(WebApplicationFactory<Program> factory) : IClassFixture<WebApplicationFactory<Program>>
{
    [Theory]
    [InlineData("/", "Coming up")]
    [InlineData("/Shows", "Jazz Night")]
    [InlineData("/Shows?q=tempest", "seats left")]
    [InlineData("/Shows/Details/jazz-night", "CHF 25.00")]
    [InlineData("/Shows/Details/stand-up-sunday", "Free")]
    [InlineData("/Shows/Book/the-tempest", "Your name")]
    [InlineData("/About", "Lindenhof Theatre")]
    [InlineData("/Admin", "Revenue so far")]
    public async Task Pages_render(string url, string expected)
    {
        var html = await factory.CreateClient().GetStringAsync(url, TestContext.Current.CancellationToken);

        Assert.Contains(expected, html);
    }

    [Fact]
    public async Task Unknown_show_is_not_found()
    {
        var response = await factory.CreateClient()
            .GetAsync("/Shows/Details/opera-gala", TestContext.Current.CancellationToken);

        Assert.Equal(HttpStatusCode.NotFound, response.StatusCode);
    }

    [Fact]
    public async Task Intentionally_failing()
    {
        Assert.SkipUnless(Environment.GetEnvironmentVariable("OPENIDEA_FAIL") is not null, "Opt-in: set OPENIDEA_FAIL=1.");

        // FIXME: the opt-in failing test, for the test runner's failure views.
        var html = await factory.CreateClient().GetStringAsync("/Shows", TestContext.Current.CancellationToken);
        Assert.Contains("Opera Gala", html);
    }
}
