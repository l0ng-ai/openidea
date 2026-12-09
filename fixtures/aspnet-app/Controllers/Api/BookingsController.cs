using Microsoft.AspNetCore.Mvc;
using Ticketing.Models;

namespace Ticketing.Controllers.Api;

/// <summary>Bookings as JSON, for the box office app.</summary>
[ApiController]
[Route("api/[controller]")]
public sealed class BookingsController : ControllerBase
{
    private static readonly List<BookingConfirmation> Bookings = [];

    [HttpGet]
    public IEnumerable<BookingConfirmation> List() => Bookings;

    [HttpGet("{show}")]
    public ActionResult<IEnumerable<BookingConfirmation>> ForShow(string show) =>
        Show.Find(show) is null ? NotFound() : Ok(Bookings.Where(b => b.Show.Slug == show));

    [HttpPost("{show}")]
    public ActionResult<BookingConfirmation> Create(string show, [FromBody] TicketOrder order)
    {
        if (Show.Find(show) is not { } found)
        {
            return NotFound();
        }
        var booking = new BookingConfirmation(found, order.Quantity);
        Bookings.Add(booking);
        return CreatedAtAction(nameof(ForShow), new { show }, booking);
    }

    [HttpDelete("{show}/[action]")]
    public IActionResult CancelAllAsync(string show)
    {
        Bookings.RemoveAll(b => b.Show.Slug == show);
        return NoContent();
    }
}
