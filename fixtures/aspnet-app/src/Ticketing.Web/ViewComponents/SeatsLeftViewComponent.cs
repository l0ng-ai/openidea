using Microsoft.AspNetCore.Mvc;
using Ticketing.Web.Models;

namespace Ticketing.Web.ViewComponents;

/// <summary>A badge with the seats left, used as <c>&lt;vc:seats-left show="…" /&gt;</c>.</summary>
public sealed class SeatsLeftViewComponent(IShowStore store) : ViewComponent
{
    public IViewComponentResult Invoke(Show show) => View(store.SeatsLeft(show));
}
