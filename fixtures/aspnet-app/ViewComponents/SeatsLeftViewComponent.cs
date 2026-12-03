using Microsoft.AspNetCore.Mvc;
using Ticketing.Models;

namespace Ticketing.ViewComponents;

/// <summary>A badge with the seats of a show, used as <c>&lt;vc:seats-left show="…" /&gt;</c>.</summary>
public sealed class SeatsLeftViewComponent : ViewComponent
{
    public IViewComponentResult Invoke(Show show) => View(show.Capacity);
}
