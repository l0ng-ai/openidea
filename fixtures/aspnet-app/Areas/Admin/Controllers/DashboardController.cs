using Microsoft.AspNetCore.Mvc;
using Ticketing.Models;

namespace Ticketing.Areas.Admin.Controllers;

[Area("Admin")]
public sealed class DashboardController : Controller
{
    public IActionResult Index() => View(Show.All);
}
