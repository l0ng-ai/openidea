import { describe, expect, it } from "vitest";
import { actionAt, actionPosition, aspNetFile, aspNetTargets, findPage, findView, type AspNetFs } from "./conventions";
import { aspNetReferenceAt, resolveAspNetReference } from "./references";

const HOME = `using Microsoft.AspNetCore.Mvc;

namespace Shop.Controllers;

public class HomeController(ILogger<HomeController> logger) : Controller
{
    public IActionResult Index()
    {
        return View();
    }

    [HttpGet("privacy")]
    [ActionName("Privacy")]
    public async Task<IActionResult> PrivacyAsync(int id)
    {
        return View("Privacy");
    }

    public IActionResult Save() => RedirectToAction("Index", "Orders");
}
`;

const ORDERS = `public class OrdersController : Controller
{
    public ActionResult<Order> Index() => View();
}
`;

/** Methods and members around and between the actions, and bodies with braces in strings and comments. */
const SHOWS = `using Microsoft.AspNetCore.Mvc;

namespace Shop.Controllers
{
    /// <summary>Shows.</summary>
    public class ShowsController : Controller
    {
        private const string Brace = "}";

        public int PageSize { get; set; } = 20;

        public IActionResult Index()
        {
            var text = $"{{ {Brace} }}"; // }
            /* } */ var hint = "PartialView(\\"_Row\\")"; // return View("Confirmation");
            if (Mobile) return View("Confirmation" + "_Mobile");
            return View(Sort());
        }

        private List<string> Sort()
        {
            return [];
        }

        public IActionResult Book(int id,
            string? note)
        {
            if (id < 0) return PartialView("_Row");
            return View("Confirmation", id);
        }

        [HttpGet]
        public IActionResult Book() => View();

        [NonAction]
        public string Helper() => "x";

        public static IActionResult Create() => new OkResult();

        public IActionResult Confirm() =>
            View("~/Views/Shared/Done.cshtml");
    }
}
`;

/** ASP.NET Core drops `Async` from an action's name, unless the app or an `[ActionName]` keeps it. */
const NEWS = `public class NewsController : Controller
{
    public async Task<IActionResult> IndexAsync() => View(await Load());

    public async Task<IActionResult> LatestAsync() => View(await Load());

    [ActionName("ListAsync")]
    public IActionResult Kept() => View();

    [ActionName("Archive")]
    public async Task<IActionResult> OldAsync() => View(await Load());

    public IActionResult EditAsync() => View();

    public IActionResult Edit(int id) => View();

    [NonAction]
    public Task<string> TitleAsync() => null!;
}
`;

const files: Record<string, string[]> = {
  "/s": ["Shop.csproj", "Program.cs"],
  "/s/Controllers": ["HomeController.cs", "NewsController.cs", "OrdersController.cs", "ShowsController.cs"],
  "/s/Controllers/Api/Reports": ["ReportsController.cs"],
  "/s/Views/Home": ["Index.cshtml", "Privacy.cshtml", "Index.cshtml.css", "_Hero.cshtml"],
  "/s/Views/Shows": ["Book.cshtml", "Confirmation.cshtml", "Index.cshtml"],
  "/s/Views/News": [
    "Archive.cshtml",
    "Edit.cshtml",
    "Index.cshtml",
    "Latest.cshtml",
    "LatestAsync.cshtml",
    "ListAsync.cshtml",
  ],
  "/s/Views/Reports": ["Index.cshtml"],
  "/s/Views/Shared": ["_Layout.cshtml", "_Nav.cshtml", "_Hero.cshtml", "_Row.cshtml", "Done.cshtml"],
  "/s/Views": ["_ViewStart.cshtml", "_ViewImports.cshtml"],
  "/s/Views/Orders": ["Index.cshtml"],
  "/s/Areas/Admin/Controllers": ["UsersController.cs"],
  "/s/Areas/Admin/Views/Users": ["Index.cshtml"],
  "/s/Areas/Admin/Views/Shared": ["_AdminNav.cshtml"],
  "/s/Areas/Admin/Pages": ["Index.cshtml", "Users.cshtml"],
  "/s/Pages": ["Index.cshtml", "Index.cshtml.cs", "Privacy.cshtml"],
  "/s/Pages/Orders": ["Edit.cshtml", "Edit.cshtml.cs", "Edit.cshtml.css", "_Row.cshtml", "Index.cshtml"],
  "/s/Pages/Shared": ["_Banner.cshtml"],
  "/s/Components": ["Counter.razor", "Counter.razor.cs", "Counter.razor.css", "Counter.razor.js"],
};
const texts: Record<string, string> = {
  "/s/Controllers/HomeController.cs": HOME,
  "/s/Controllers/NewsController.cs": NEWS,
  "/s/Controllers/OrdersController.cs": ORDERS,
  "/s/Controllers/ShowsController.cs": SHOWS,
  "/s/Controllers/Api/Reports/ReportsController.cs":
    "public class ReportsController : Controller\n{\n    public IActionResult Index() => View();\n}\n",
  "/s/Areas/Admin/Controllers/UsersController.cs":
    "public class UsersController : Controller\n{\n    public IActionResult Index() => View();\n}\n",
};
const fs: AspNetFs = {
  list: async (d) => files[d] ?? null,
  dirs: async (d) => [
    ...new Set(
      Object.keys(files)
        .filter((k) => k.startsWith(`${d}/`))
        .map((k) => k.slice(d.length + 1).split("/")[0]!),
    ),
  ],
  read: async (p) => texts[p] ?? null,
};

describe("ASP.NET Core conventions", () => {
  it("places files in the project", () => {
    expect(aspNetFile("/s/Controllers/HomeController.cs")).toEqual({
      kind: "controller",
      root: "/s",
      area: null,
      controller: "Home",
    });
    expect(aspNetFile("/s/Controllers/Api/v1/OrdersController.cs")).toMatchObject({ controller: "Orders", root: "/s" });
    expect(aspNetFile("/s/Areas/Admin/Controllers/UsersController.cs")).toMatchObject({ root: "/s", area: "Admin" });
    expect(aspNetFile("/s/Views/Home/Index.cshtml")).toMatchObject({ kind: "view", controller: "Home" });
    expect(aspNetFile("/s/Views/Shared/_Layout.cshtml")).toMatchObject({ kind: "view", controller: null });
    expect(aspNetFile("/s/Views/_ViewStart.cshtml")).toMatchObject({ kind: "view", controller: null, dir: "/s/Views" });
    expect(aspNetFile("/s/Pages/Orders/Edit.cshtml")).toMatchObject({ kind: "page", dir: "/s/Pages/Orders" });
    expect(aspNetFile("/s/Services/OrderService.cs")).toBeNull();
  });

  it("finds the action at the caret and its method", () => {
    expect(actionAt(HOME, HOME.indexOf("return View();"))).toBe("Index");
    expect(actionAt(HOME, HOME.indexOf('View("Privacy")'))).toBe("Privacy");
    // On the method's own name, and on the attributes above it.
    expect(actionAt(HOME, HOME.indexOf("Index()"))).toBe("Index");
    expect(actionAt(HOME, HOME.indexOf("PrivacyAsync(int"))).toBe("Privacy");
    expect(actionAt(HOME, HOME.indexOf('[HttpGet("privacy")]'))).toBe("Privacy");
    expect(actionAt(HOME, HOME.indexOf("RedirectToAction"))).toBe("Save");
    expect(actionAt(HOME, HOME.indexOf("namespace"))).toBeNull();
    // Not the primary constructor, which comes before any method.
    expect(actionAt(HOME, HOME.indexOf("{"))).toBeNull();
    const at = actionPosition(HOME, "Privacy")!;
    expect(HOME.split("\n")[at.line]!.slice(at.col)).toMatch(/^PrivacyAsync\(/);
    expect(actionPosition(HOME, "PrivacyAsync")).toBeUndefined();
    expect(actionPosition(ORDERS, "Index")).toEqual({ line: 2, col: ORDERS.split("\n")[2]!.indexOf("Index") });
  });

  it("relates a controller and its action to their views", async () => {
    const path = "/s/Controllers/HomeController.cs";
    const all = await aspNetTargets(path, HOME, 0, fs);
    expect(all.map((t) => t.path)).toEqual([
      "/s/Views/Home/Index.cshtml",
      "/s/Views/Home/Privacy.cshtml",
      "/s/Views/Home/_Hero.cshtml",
    ]);
    const index = await aspNetTargets(path, HOME, HOME.indexOf("return View();"), fs);
    expect(index).toEqual([{ path: "/s/Views/Home/Index.cshtml", group: "view" }]);
  });

  it("relates a view to its controller action and its scoped CSS", async () => {
    const targets = await aspNetTargets("/s/Views/Home/Index.cshtml", "", 0, fs);
    expect(targets).toEqual([
      expect.objectContaining({
        path: "/s/Controllers/HomeController.cs",
        group: "controller",
        label: "HomeController.Index",
        line: 6,
      }),
      { path: "/s/Views/Home/Index.cshtml.css", group: "styles" },
    ]);
    // A partial has no action; the controller itself.
    const partial = await aspNetTargets("/s/Views/Home/_Hero.cshtml", "", 0, fs);
    expect(partial).toEqual([
      { path: "/s/Controllers/HomeController.cs", group: "controller", label: "HomeController" },
    ]);
    // From the CSS, the view and its controller.
    const css = await aspNetTargets("/s/Views/Home/Index.cshtml.css", "", 0, fs);
    expect(css.map((t) => t.group)).toEqual(["controller", "view"]);
  });

  it("relates a page, its page model and its CSS, and a component and its files", async () => {
    const page = await aspNetTargets("/s/Pages/Orders/Edit.cshtml", "", 0, fs);
    expect(page).toEqual([
      { path: "/s/Pages/Orders/Edit.cshtml.cs", group: "pageModel" },
      { path: "/s/Pages/Orders/Edit.cshtml.css", group: "styles" },
    ]);
    const model = await aspNetTargets("/s/Pages/Orders/Edit.cshtml.cs", "", 0, fs);
    expect(model.map((t) => `${t.path}:${t.group}`)).toEqual([
      "/s/Pages/Orders/Edit.cshtml:page",
      "/s/Pages/Orders/Edit.cshtml.css:styles",
    ]);
    const component = await aspNetTargets("/s/Components/Counter.razor", "", 0, fs);
    expect(component.map((t) => t.group)).toEqual(["codeBehind", "styles", "script"]);
  });

  it("looks views, partials and layouts up as the view engine does", async () => {
    const home = aspNetFile("/s/Views/Home/Index.cshtml")!;
    expect(await findView(fs, home, "_Hero")).toBe("/s/Views/Home/_Hero.cshtml");
    expect(await findView(fs, home, "_Nav")).toBe("/s/Views/Shared/_Nav.cshtml");
    expect(await findView(fs, home, "~/Views/Shared/_Layout.cshtml")).toBe("/s/Views/Shared/_Layout.cshtml");
    expect(await findView(fs, home, "../Shared/_Nav.cshtml")).toBe("/s/Views/Shared/_Nav.cshtml");
    expect(await findView(fs, home, "_Missing")).toBeNull();
    const start = aspNetFile("/s/Views/_ViewStart.cshtml")!;
    expect(await findView(fs, start, "_Layout")).toBe("/s/Views/Shared/_Layout.cshtml");
    const admin = aspNetFile("/s/Areas/Admin/Views/Users/Index.cshtml")!;
    expect(await findView(fs, admin, "_AdminNav")).toBe("/s/Areas/Admin/Views/Shared/_AdminNav.cshtml");
    expect(await findView(fs, admin, "_Layout")).toBe("/s/Views/Shared/_Layout.cshtml");
    const edit = aspNetFile("/s/Pages/Orders/Edit.cshtml")!;
    expect(await findView(fs, edit, "_Row")).toBe("/s/Pages/Orders/_Row.cshtml");
    expect(await findView(fs, edit, "_Banner")).toBe("/s/Pages/Shared/_Banner.cshtml");
    expect(await findView(fs, edit, "_Layout")).toBe("/s/Views/Shared/_Layout.cshtml");
    expect(await findPage(fs, edit, "/Privacy")).toBe("/s/Pages/Privacy.cshtml");
    expect(await findPage(fs, edit, "./Edit")).toBe("/s/Pages/Orders/Edit.cshtml");
    expect(await findPage(fs, edit, "../Privacy")).toBe("/s/Pages/Privacy.cshtml");
    expect(await findPage(fs, edit, "/Index")).toBe("/s/Pages/Index.cshtml");
  });

  it("finds an action only in its own method: not in helpers, properties or between methods", () => {
    const at = (needle: string, delta = 0) => actionAt(SHOWS, SHOWS.indexOf(needle) + delta);
    // Braces in strings and comments don't end the body.
    expect(at("var text")).toBe("Index");
    expect(at("return View(Sort());")).toBe("Index");
    expect(at("return [];")).toBeNull();
    expect(at("PageSize")).toBeNull();
    expect(at("Brace =")).toBeNull();
    expect(at("/// <summary>")).toBeNull();
    // The blank line after `Index`'s body.
    expect(at("}\n\n        private List", 2)).toBeNull();
    // A signature over two lines, and an expression body on the next one.
    expect(at("string? note")).toBe("Book");
    expect(at('return View("Confirmation", id)')).toBe("Book");
    expect(at('View("~/Views')).toBe("Confirm");
    // Not actions: `[NonAction]`, static.
    expect(at("Helper")).toBeNull();
    expect(at("Create")).toBeNull();
    expect(actionPosition(SHOWS, "Book")).toEqual({ line: 24, col: SHOWS.split("\n")[24]!.indexOf("Book") });
  });

  it("relates an action to the views it names, and those views back to it", async () => {
    const path = "/s/Controllers/ShowsController.cs";
    const book = await aspNetTargets(path, SHOWS, SHOWS.indexOf("if (id < 0)"), fs);
    expect(book.map((t) => t.path)).toEqual([
      "/s/Views/Shows/Book.cshtml",
      "/s/Views/Shared/_Row.cshtml",
      "/s/Views/Shows/Confirmation.cshtml",
    ]);
    // Only real calls: not the ones in `Index`'s comment and string.
    const index = await aspNetTargets(path, SHOWS, SHOWS.indexOf("return View(Sort());"), fs);
    expect(index.map((t) => t.path)).toEqual(["/s/Views/Shows/Index.cshtml"]);
    // The overload at the caret: this `Book` names no other view.
    const get = await aspNetTargets(path, SHOWS, SHOWS.indexOf("public IActionResult Book() => View();"), fs);
    expect(get.map((t) => t.path)).toEqual(["/s/Views/Shows/Book.cshtml"]);
    const confirm = await aspNetTargets(path, SHOWS, SHOWS.indexOf('View("~/Views'), fs);
    expect(confirm.map((t) => t.path)).toEqual(["/s/Views/Shared/Done.cshtml"]);
    // `Confirmation` is no action's own view: the action that renders it.
    expect(await aspNetTargets("/s/Views/Shows/Confirmation.cshtml", "", 0, fs)).toEqual([
      expect.objectContaining({ path, label: "ShowsController.Book", line: 24 }),
    ]);
  });

  it("names an async action without its Async suffix", () => {
    const at = (needle: string) => actionAt(NEWS, NEWS.indexOf(needle));
    expect(at("IndexAsync()")).toBe("Index");
    expect(at("Kept()")).toBe("ListAsync");
    expect(at("OldAsync()")).toBe("Archive");
    expect(at("TitleAsync()")).toBeNull();
    const name = (action: string) => {
      const pos = actionPosition(NEWS, action);
      return pos && /^\w+/.exec(NEWS.split("\n")[pos.line]!.slice(pos.col))![0];
    };
    expect(name("Index")).toBe("IndexAsync");
    expect(name("IndexAsync")).toBe("IndexAsync");
    expect(name("ListAsync")).toBe("Kept");
    // The method of that very name first, wherever it is declared.
    expect(name("Edit")).toBe("Edit");
    expect(name("EditAsync")).toBe("EditAsync");
    expect(name("List")).toBeUndefined();
    expect(name("OldAsync")).toBeUndefined();
    expect(name("Title")).toBeUndefined();
    expect(name("TitleAsync")).toBeUndefined();
  });

  it("relates an async action to its view, with or without the suffix", async () => {
    const path = "/s/Controllers/NewsController.cs";
    const viewsAt = async (needle: string) =>
      (await aspNetTargets(path, NEWS, NEWS.indexOf(needle), fs)).map((t) => t.path);
    expect(await viewsAt("IndexAsync()")).toEqual(["/s/Views/News/Index.cshtml"]);
    // `Latest.cshtml` is there too: the app keeps the suffix.
    expect(await viewsAt("LatestAsync()")).toEqual(["/s/Views/News/LatestAsync.cshtml"]);
    expect(await viewsAt("OldAsync()")).toEqual(["/s/Views/News/Archive.cshtml"]);
    const action = async (view: string) => (await aspNetTargets(`/s/Views/News/${view}.cshtml`, "", 0, fs))[0];
    expect(await action("Index")).toMatchObject({ path, label: "NewsController.Index", line: 2 });
    expect(await action("LatestAsync")).toMatchObject({ path, label: "NewsController.LatestAsync", line: 4 });
  });

  it("finds controllers in folders below Controllers", async () => {
    expect(await aspNetTargets("/s/Views/Reports/Index.cshtml", "", 0, fs)).toEqual([
      expect.objectContaining({
        path: "/s/Controllers/Api/Reports/ReportsController.cs",
        label: "ReportsController.Index",
        line: 2,
      }),
    ]);
    const views = await aspNetTargets("/s/Controllers/Api/Reports/ReportsController.cs", "", 0, fs);
    expect(views.map((t) => t.path)).toEqual(["/s/Views/Reports/Index.cshtml"]);
  });

  it("finds pages in the area asp-area names, or the file's own, and only pages that are named", async () => {
    const home = aspNetFile("/s/Views/Home/Index.cshtml")!;
    expect(await findPage(fs, home, "/Index", "Admin")).toBe("/s/Areas/Admin/Pages/Index.cshtml");
    expect(await findPage(fs, home, "/Index")).toBe("/s/Pages/Index.cshtml");
    // Relative names are relative to the current page: a view has none.
    expect(await findPage(fs, home, "Privacy")).toBeNull();
    const users = aspNetFile("/s/Areas/Admin/Pages/Users.cshtml")!;
    expect(await findPage(fs, users, "/Index")).toBe("/s/Areas/Admin/Pages/Index.cshtml");
    expect(await findPage(fs, users, "./Index")).toBe("/s/Areas/Admin/Pages/Index.cshtml");
    expect(await findPage(fs, users, "/Index", "")).toBe("/s/Pages/Index.cshtml");
    expect(await findPage(fs, users, "/Users", "")).toBeNull();
    // `/Orders` is the page `Orders.cshtml`, not the folder's index page; nothing outside `Pages`.
    const edit = aspNetFile("/s/Pages/Orders/Edit.cshtml")!;
    expect(await findPage(fs, edit, "/Orders")).toBeNull();
    expect(await findPage(fs, edit, "/Orders/Index")).toBe("/s/Pages/Orders/Index.cshtml");
    expect(await findPage(fs, edit, "../../Program")).toBeNull();
  });
});

describe("ASP.NET Core references", () => {
  /** The reference at `|` in `marked`. */
  const at = (marked: string) => {
    const pos = marked.indexOf("|");
    const text = marked.slice(0, pos) + marked.slice(pos + 1);
    const ref = aspNetReferenceAt(text, pos);
    if (!ref) return null;
    const { from, to, ...rest } = ref;
    return { ...rest, text: text.slice(from, to) };
  };

  it("finds names in tag helpers and Layout", () => {
    expect(at('<partial name="_N|av" />')).toEqual({ kind: "view", name: "_Nav", text: "_Nav" });
    expect(at('<a asp-controller="Orders" asp-action="In|dex">x</a>')).toEqual({
      kind: "action",
      action: "Index",
      controller: "Orders",
      area: undefined,
      text: "Index",
    });
    expect(at('<a asp-area="Admin" asp-controller="Us|ers">')).toEqual({
      kind: "action",
      action: null,
      controller: "Users",
      area: "Admin",
      text: "Users",
    });
    expect(at('<form asp-page="/Ord|ers/Edit" method="post">')).toEqual({
      kind: "page",
      page: "/Orders/Edit",
      text: "/Orders/Edit",
    });
    expect(at('@{\n    Layout = "_La|yout";\n}')).toEqual({ kind: "view", name: "_Layout", text: "_Layout" });
    // Other attributes and values with Razor in them are not names.
    expect(at('<a class="b|tn" asp-action="Index">')).toBeNull();
    expect(at('<a asp-action="@na|me">')).toBeNull();
    expect(at('<input asp-for="Em|ail" />')).toBeNull();
  });

  it("finds names in calls", () => {
    expect(at('@await Html.PartialAsync("_He|ro")')).toEqual({ kind: "view", name: "_Hero", text: "_Hero" });
    expect(at('return View("Priv|acy", model);')).toEqual({ kind: "view", name: "Privacy", text: "Privacy" });
    expect(at('return View(model, "x|");')).toBeNull();
    expect(at('return RedirectToAction("In|dex", "Orders");')).toMatchObject({ action: "Index", controller: "Orders" });
    expect(at('return RedirectToAction("Index", "Ord|ers");')).toMatchObject({ action: null, controller: "Orders" });
    expect(at('@Html.ActionLink("Ho|me", "Index", "Home")')).toBeNull();
    expect(at('@Html.ActionLink("Home", "Ind|ex", "Home")')).toMatchObject({ action: "Index", controller: "Home" });
    expect(at('<a href="@Url.Action("Det|ails", new { id = 1 })">')).toMatchObject({
      action: "Details",
      controller: null,
    });
    expect(at('<a href="@Url.Action("Details", new { id = 1 })" class="b|tn">')).toBeNull();
    expect(at('Url.Action(actionName: "Det|ails", controllerName: "Orders")')).toMatchObject({
      action: "Details",
      controller: "Orders",
    });
    expect(at('return RedirectToPage("./Ind|ex");')).toEqual({ kind: "page", page: "./Index", text: "./Index" });
    expect(at('return RedirectToPage("/Ind|ex", new { area = "Admin" });')).toEqual({
      kind: "page",
      page: "/Index",
      area: "Admin",
      text: "/Index",
    });
    expect(at('RedirectToAction("In|dex", "Users", new { area = "Admin", id = 1 })')).toMatchObject({
      action: "Index",
      controller: "Users",
      area: "Admin",
    });
    expect(at('logger.LogInformation("Ind|ex");')).toBeNull();
  });

  it("resolves references to files and methods", async () => {
    const view = "/s/Views/Home/Index.cshtml";
    const resolve = async (path: string, marked: string) => {
      const pos = marked.indexOf("|");
      const ref = aspNetReferenceAt(marked.slice(0, pos) + marked.slice(pos + 1), pos)!;
      return resolveAspNetReference(path, ref, fs);
    };
    expect(await resolve(view, '<partial name="_N|av" />')).toEqual({
      path: "/s/Views/Shared/_Nav.cshtml",
      group: "view",
    });
    expect(await resolve(view, '<a asp-action="Priv|acy">')).toMatchObject({
      path: "/s/Controllers/HomeController.cs",
      label: "HomeController.Privacy",
    });
    expect(await resolve(view, '<a asp-controller="Orders" asp-action="In|dex">')).toMatchObject({
      path: "/s/Controllers/OrdersController.cs",
      line: 2,
    });
    expect(await resolve(view, '<a asp-controller="News" asp-action="In|dex">')).toMatchObject({
      path: "/s/Controllers/NewsController.cs",
      line: 2,
    });
    expect(await resolve(view, '<a asp-area="Admin" asp-controller="Us|ers">')).toMatchObject({
      path: "/s/Areas/Admin/Controllers/UsersController.cs",
    });
    expect(await resolve("/s/Controllers/HomeController.cs", 'return View("Priv|acy");')).toEqual({
      path: "/s/Views/Home/Privacy.cshtml",
      group: "view",
    });
    expect(await resolve("/s/Pages/Orders/Edit.cshtml.cs", 'return RedirectToPage("/Pri|vacy");')).toEqual({
      path: "/s/Pages/Privacy.cshtml",
      group: "page",
    });
    expect(await resolve(view, '<partial name="_Mis|sing" />')).toBeNull();
    expect(await resolve(view, '<a asp-area="Admin" asp-page="/Ind|ex">')).toEqual({
      path: "/s/Areas/Admin/Pages/Index.cshtml",
      group: "page",
    });
    expect(await resolve("/s/Areas/Admin/Pages/Users.cshtml", '<a asp-area="" asp-page="/Ind|ex">')).toEqual({
      path: "/s/Pages/Index.cshtml",
      group: "page",
    });
    expect(await resolve(view, '<a asp-controller="Rep|orts" asp-action="Index">')).toMatchObject({
      path: "/s/Controllers/Api/Reports/ReportsController.cs",
    });
  });
});
