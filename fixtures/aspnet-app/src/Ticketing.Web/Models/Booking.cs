using System.ComponentModel.DataAnnotations;

namespace Ticketing.Web.Models;

public sealed class TicketOrder
{
    [Required, StringLength(80), Display(Name = "Your name")]
    public string Name { get; set; } = "";

    [Required, EmailAddress, Display(Name = "E-mail")]
    public string Email { get; set; } = "";

    [Range(1, 10)]
    public int Quantity { get; set; } = 1;
}

public sealed record BookingForm(Show Show, TicketOrder Order);

public sealed record BookingConfirmation(Show Show, int Quantity)
{
    public decimal Total => Show.Price * Quantity;
}

public sealed record SalesRow(Show Show, int Sold);

public sealed record ErrorViewModel(string RequestId);
