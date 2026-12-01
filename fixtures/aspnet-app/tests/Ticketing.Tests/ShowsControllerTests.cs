using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Logging.Abstractions;
using Ticketing.Web.Controllers;
using Ticketing.Web.Models;

namespace Ticketing.Tests;

public sealed class ShowsControllerTests
{
    private readonly ShowsController _controller = new(new InMemoryShowStore(), NullLogger<ShowsController>.Instance);

    [Fact]
    public void Booking_redirects_to_the_confirmation()
    {
        var order = new TicketOrder { Name = "Ada", Email = "ada@example.com", Quantity = 2 };

        var result = Assert.IsType<RedirectToActionResult>(_controller.Book("jazz-night", order));

        Assert.Equal("Confirmation", result.ActionName);
        Assert.Equal(2, Assert.IsType<int>(result.RouteValues?["quantity"]));
    }

    [Fact]
    public void Booking_more_seats_than_are_left_shows_the_form_again()
    {
        var order = new TicketOrder { Name = "Ada", Email = "ada@example.com", Quantity = 9 };

        Assert.IsType<ViewResult>(_controller.Book("the-tempest", order));
        Assert.False(_controller.ModelState.IsValid);
    }

    [Fact]
    public void Unknown_show_is_not_found() => Assert.IsType<NotFoundResult>(_controller.Details("opera-gala"));
}
