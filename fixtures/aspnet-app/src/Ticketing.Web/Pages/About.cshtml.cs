using Microsoft.AspNetCore.Mvc.RazorPages;
using Ticketing.Web.Models;

namespace Ticketing.Web.Pages;

public sealed class AboutModel(IShowStore store) : PageModel
{
    public IReadOnlyList<string> Venues { get; private set; } = [];

    public void OnGet() => Venues = store.All().Select(s => s.Venue).Distinct().Order().ToList();
}
