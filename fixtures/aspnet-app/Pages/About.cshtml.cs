using Microsoft.AspNetCore.Mvc.RazorPages;
using Ticketing.Models;

namespace Ticketing.Pages;

public sealed class AboutModel : PageModel
{
    public IReadOnlyList<string> Venues { get; private set; } = [];

    public void OnGet() => Venues = Show.All.Select(s => s.Venue).Distinct().Order().ToList();
}
