using Microsoft.AspNetCore.Mvc;
using Ticketing.Web.Models;

namespace Ticketing.Web.Areas.Admin.Controllers;

[Area("Admin")]
public sealed class DashboardController(IShowStore store) : Controller
{
    public IActionResult Index()
    {
        var rows = store.All().Select(s => new SalesRow(s, s.Capacity - store.SeatsLeft(s))).ToList();
        return View(rows);
    }
}
