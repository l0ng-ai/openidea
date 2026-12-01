using System.Diagnostics;
using Microsoft.AspNetCore.Mvc;
using Ticketing.Web.Models;

namespace Ticketing.Web.Controllers;

public sealed class HomeController(IShowStore store) : Controller
{
    public IActionResult Index() => View(store.All().Take(3).ToList());

    [ResponseCache(Duration = 0, Location = ResponseCacheLocation.None, NoStore = true)]
    public IActionResult Error() => View(new ErrorViewModel(Activity.Current?.Id ?? HttpContext.TraceIdentifier));
}
