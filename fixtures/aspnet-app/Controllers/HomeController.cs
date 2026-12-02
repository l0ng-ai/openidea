using System.Diagnostics;
using Microsoft.AspNetCore.Mvc;
using Ticketing.Models;

namespace Ticketing.Controllers;

public sealed class HomeController : Controller
{
    public IActionResult Index() => View(Show.All.Take(3).ToList());

    [ResponseCache(Duration = 0, Location = ResponseCacheLocation.None, NoStore = true)]
    public IActionResult Error() => View(new ErrorViewModel(Activity.Current?.Id ?? HttpContext.TraceIdentifier));
}
