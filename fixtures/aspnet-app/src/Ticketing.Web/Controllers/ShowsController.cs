using Microsoft.AspNetCore.Mvc;
using Ticketing.Web.Models;

namespace Ticketing.Web.Controllers;

public sealed class ShowsController(IShowStore store, ILogger<ShowsController> logger) : Controller
{
    public IActionResult Index(string? q)
    {
        // TODO: page the list once there are more than a handful of shows.
        var pageSize = 20; // Intentional warning: assigned but never used (CS0219).
        var shows = store.All()
            .Where(s => string.IsNullOrWhiteSpace(q) || s.Title.Contains(q, StringComparison.OrdinalIgnoreCase))
            .ToList();
        ViewData["Query"] = q;
        return View(shows);
    }

    public IActionResult Details(string id)
    {
        var show = store.Find(id); // Set a breakpoint here (QA: debugger) and inspect `show`.
        return show is null ? NotFound() : View(show);
    }

    [HttpGet]
    public IActionResult Book(string id) =>
        store.Find(id) is { } show ? View(new BookingForm(show, new TicketOrder())) : NotFound();

    [HttpPost, ValidateAntiForgeryToken]
    public IActionResult Book(string id, [Bind(Prefix = "Order")] TicketOrder order)
    {
        if (store.Find(id) is not { } show)
        {
            return NotFound();
        }
        if (!ModelState.IsValid)
        {
            return View(new BookingForm(show, order));
        }
        if (!store.TryBook(id, order.Quantity, out var seatsLeft))
        {
            ModelState.AddModelError("Order.Quantity", $"Only {seatsLeft} seats are left.");
            return View(new BookingForm(show, order));
        }
        logger.LogInformation("{Name} booked {Quantity} seats for {Show}", order.Name, order.Quantity, show.Slug);
        return RedirectToAction("Confirmation", new { id, quantity = order.Quantity });
    }

    public IActionResult Confirmation(string id, int quantity) =>
        store.Find(id) is { } show ? View("Confirmation", new BookingConfirmation(show, quantity)) : NotFound();
}
