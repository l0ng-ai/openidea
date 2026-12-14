import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { aspnetRoutes, maskCSharp, normalizeTemplate, parseAspnet, type AspnetRoute } from "./routes";

const routes = (files: Record<string, string>) =>
  aspnetRoutes(Object.entries(files).map(([rel, text]) => parseAspnet({ path: `/p/${rel}`, rel, text })));
const shown = (list: AspnetRoute[]) =>
  list.map((r) => `${r.method} ${r.url}${r.handler ? ` ${r.controller}.${r.handler}` : ` ${r.controller}`}`);
const one = (text: string, rel = "Controllers/C.cs") => shown(routes({ [rel]: text }));

describe("controllers with attribute routes", () => {
  it("joins the class's route and the actions' with the [controller] and [action] tokens", () => {
    const list = routes({
      "Controllers/TodoItemsController.cs": `
using Microsoft.AspNetCore.Mvc;
namespace Api.Controllers;

[ApiController]
[Route("api/[controller]")]
public class TodoItemsController : ControllerBase
{
    private readonly TodoContext _context;
    public TodoItemsController(TodoContext context) => _context = context;

    [HttpGet]
    public async Task<ActionResult<IEnumerable<TodoItem>>> GetTodoItems() => await _context.TodoItems.ToListAsync();

    [HttpGet("{id:long}")]
    public async Task<ActionResult<TodoItem>> GetTodoItem(long id) { return NotFound(); }

    [HttpPut("{id}")]
    public IActionResult PutTodoItem(long id, [FromBody] TodoItem item) => NoContent();

    [HttpPost, ProducesResponseType(201)]
    public IActionResult PostTodoItem(TodoItem item) => Created();

    [HttpDelete("{id}"), Authorize(Roles = "admin")]
    public IActionResult DeleteTodoItem(long id) => NoContent();

    [HttpGet("[action]/{q?}")]
    public IActionResult SearchAsync(string? q) => Ok();

    private bool Exists(long id) => true;
    public int Count { get; set; }
}
`,
    });
    expect(shown(list)).toEqual([
      "GET /api/TodoItems TodoItemsController.GetTodoItems",
      "GET /api/TodoItems/{id} TodoItemsController.GetTodoItem",
      "PUT /api/TodoItems/{id} TodoItemsController.PutTodoItem",
      "POST /api/TodoItems TodoItemsController.PostTodoItem",
      "DELETE /api/TodoItems/{id} TodoItemsController.DeleteTodoItem",
      "GET /api/TodoItems/Search/{q} TodoItemsController.SearchAsync",
    ]);
    expect(list[1]).toMatchObject({
      framework: "ASP.NET Core",
      path: "/p/Controllers/TodoItemsController.cs",
      rel: "Controllers/TodoItemsController.cs",
      line: 15,
      col: 46,
    });
  });

  it.each([
    [
      "an action [Route] with an [HttpGet] verb",
      `[Route("a")] [HttpGet] public IActionResult A() => Ok();`,
      ["GET /x/a"],
    ],
    ["an action [Route] alone takes any method", `[Route("a")] public IActionResult A() => Ok();`, ["* /x/a"]],
    ["an action without attributes takes the class's route", `public IActionResult A() => Ok();`, ["* /x"]],
    [
      "two verbs with their own templates",
      `[HttpGet("a")] [HttpPost("b")] public IActionResult A() => Ok();`,
      ["GET /x/a", "POST /x/b"],
    ],
    ["a template from the root with /", `[HttpGet("/health")] public IActionResult A() => Ok();`, ["GET /health"]],
    ["a template from the root with ~/", `[HttpGet("~/ping")] public IActionResult A() => Ok();`, ["GET /ping"]],
    ["an empty template", `[HttpGet("")] public IActionResult A() => Ok();`, ["GET /x"]],
    [
      "[AcceptVerbs] with a Route",
      `[AcceptVerbs("GET", "HEAD", Route = "v")] public IActionResult A() => Ok();`,
      ["GET /x/v", "HEAD /x/v"],
    ],
    ["[AcceptVerbs] without a Route", `[AcceptVerbs("PUT")] public IActionResult A() => Ok();`, ["PUT /x"]],
    [
      "a named template argument",
      `[HttpGet(template: "t", Name = "n", Order = 2)] public IActionResult A() => Ok();`,
      ["GET /x/t"],
    ],
    [
      "[ActionName] in [action]",
      `[HttpGet("[action]")] [ActionName("Find")] public IActionResult A() => Ok();`,
      ["GET /x/Find"],
    ],
    [
      "an Async suffix dropped from [action]",
      `[HttpGet("[action]")] public Task<IActionResult> LoadAsync() => null!;`,
      ["GET /x/Load"],
    ],
    [
      "a qualified attribute name",
      `[Microsoft.AspNetCore.Mvc.HttpGetAttribute("q")] public IActionResult A() => Ok();`,
      ["GET /x/q"],
    ],
    [
      "constraints, defaults and catch-alls",
      `[HttpGet("{id:int:min(1)}/{slug=home}/{**rest}")] public IActionResult A() => Ok();`,
      ["GET /x/{id}/{slug}/{rest}"],
    ],
    ["escaped brackets", `[HttpGet("[[literal]]")] public IActionResult A() => Ok();`, ["GET /x/[literal]"]],
    ["[NonAction] left out", `[NonAction] public IActionResult A() => Ok();`, []],
    [
      "static, generic, private and protected methods left out",
      `public static void S() {} public void G<T>() {} private void P() {} protected void Q() {}`,
      [],
    ],
    ["an expression-bodied method's calls are not actions", `public IActionResult A() => View(Model(1));`, ["* /x"]],
    [
      "a method-level attribute on a parameter is not the action's",
      `[HttpPost] public IActionResult A([FromRoute(Name = "id")] int id, [FromBody] B b) => Ok();`,
      ["POST /x"],
    ],
    ["a template only known at runtime", `[HttpGet($"{Prefix}/a")] public IActionResult A() => Ok();`, []],
    ["a verbatim string", `[HttpGet(@"a\\b")] public IActionResult A() => Ok();`, ["GET /x/a\\b"]],
  ])("%s", (_, member, expected) => {
    expect(
      one(`[Route("x")] public class XController : ControllerBase { ${member} }`).map((r) => r.replace(/ X.*$/, "")),
    ).toEqual(expected);
  });

  it("reads route templates from constants, concatenations and other classes' constants", () => {
    const list = routes({
      "Routes.cs": `public static class ApiRoutes { public const string Root = "api/v1"; public static readonly string Users = Root + "/users"; }`,
      "Controllers/UsersController.cs": `
[ApiController, Route(ApiRoutes.Users)]
public class UsersController : ControllerBase
{
    private const string ById = "{id}";
    [HttpGet(ById)] public IActionResult Get(int id) => Ok();
    [HttpGet(ById + "/roles")] public IActionResult Roles(int id) => Ok();
    [HttpGet(Unknown.Value)] public IActionResult Missing() => Ok();
}`,
    });
    expect(shown(list)).toEqual([
      "GET /api/v1/users/{id} UsersController.Get",
      "GET /api/v1/users/{id}/roles UsersController.Roles",
    ]);
  });

  it("tells controllers from other classes", () => {
    const list = routes({
      "A.cs": `
[Route("poco")] public class PocoController { public string Get() => "x"; }
[Route("api")] [ApiController] public class Things : ControllerBase { [HttpGet] public int All() => 1; }
[Route("base")] public abstract class BaseController : ControllerBase { [HttpGet] public int Abstract() => 1; }
[Route("internal")] class HiddenController : ControllerBase { [HttpGet] public int A() => 1; }
[Route("generic")] public class GenericController<T> : ControllerBase { [HttpGet] public int A() => 1; }
[NonController, Route("no")] public class NotController : ControllerBase { [HttpGet] public int A() => 1; }
public class Service { [HttpGet("svc")] public int A() => 1; }
`,
    });
    expect(shown(list)).toEqual(["* /poco PocoController.Get", "GET /api Things.All"]);
  });

  it("inherits the route, area and actions of a base controller in the project", () => {
    const list = routes({
      "Base.cs": `
[ApiController, Route("api/[controller]")]
public abstract class CrudController<T> : ControllerBase
{
    [HttpGet] public IActionResult List() => Ok();
    [HttpGet("{id}")] public virtual IActionResult Get(int id) => Ok();
}`,
      "Orders.cs": `public class OrdersController : CrudController<Order> { [HttpGet("{id}")] public override IActionResult Get(int id) => Ok(); }`,
    });
    expect(shown(list).sort()).toEqual([
      "GET /api/Orders OrdersController.List",
      "GET /api/Orders/{id} OrdersController.Get",
    ]);
    expect(list.find((r) => r.handler === "Get")).toMatchObject({ rel: "Orders.cs" });
    expect(list.find((r) => r.handler === "List")).toMatchObject({ rel: "Base.cs" });
  });

  it("fills [area] from [Area]", () => {
    expect(
      one(
        `[Area("Admin")] [Route("[area]/[controller]")] public class UsersController : Controller { [HttpGet("[action]")] public IActionResult List() => View(); }`,
      ),
    ).toEqual(["GET /Admin/Users/List UsersController.List"]);
  });

  it("keeps several class routes apart", () => {
    expect(
      one(
        `[Route("a")] [Route("b")] public class XController : ControllerBase { [HttpGet("c")] public int C() => 1; }`,
      ),
    ).toEqual(["GET /a/c XController.C", "GET /b/c XController.C"]);
  });

  it("is not misled by comments, strings, attributes in them and primary constructors", () => {
    expect(
      one(`
// [Route("commented")] public class OldController {}
/* [HttpGet("block")] */
[Route("x")]
public sealed partial class XController(ILogger<XController> logger, string s = "class Y { }") : Controller
{
    #region Actions
    [HttpGet("a")] // [HttpPost("b")]
    public IActionResult A() { var t = "[HttpGet(\\"z\\")] public void Z() {}"; var c = '}'; return Ok(t); }
    #endregion
}`),
    ).toEqual(["GET /x/a XController.A"]);
  });
});

describe("conventionally routed controllers", () => {
  const PROGRAM = `
var app = builder.Build();
app.MapControllerRoute(name: "areas", pattern: "{area:exists}/{controller=Dashboard}/{action=Index}/{id?}");
app.MapControllerRoute("default", "{controller=Home}/{action=Index}/{id?}");
`;

  it("follow the app's patterns, areas the area's", () => {
    const list = routes({
      "Program.cs": PROGRAM,
      "Controllers/HomeController.cs": `public class HomeController : Controller { public IActionResult Index() => View(); public IActionResult Privacy() => View(); }`,
      "Controllers/ShowsController.cs": `
public sealed class ShowsController(ILogger<ShowsController> logger) : Controller
{
    public IActionResult Details(string id) => View();
    [HttpGet] public IActionResult Book(string id) => View();
    [HttpPost, ValidateAntiForgeryToken] public IActionResult Book(string id, TicketOrder order) => View();
}`,
      "Areas/Admin/Controllers/DashboardController.cs": `[Area("Admin")] public sealed class DashboardController : Controller { public IActionResult Index() => View(); }`,
    });
    expect(shown(list)).toEqual([
      "* /Home/Index HomeController.Index",
      "* /Home/Privacy HomeController.Privacy",
      "* /Shows/Details ShowsController.Details",
      "GET /Shows/Book ShowsController.Book",
      "POST /Shows/Book ShowsController.Book",
      "* /Admin/Dashboard/Index DashboardController.Index",
    ]);
  });

  it.each([
    ["MapDefaultControllerRoute", `app.MapDefaultControllerRoute();`, "* /Home/Index HomeController.Index"],
    [
      "a required parameter",
      `app.MapControllerRoute("d", "shop/{controller}/{action}/{id}");`,
      "* /shop/Home/Index/{id} HomeController.Index",
    ],
    ["no pattern: unreachable", ``, null],
  ])("%s", (_, program, expected) => {
    const list = shown(
      routes({
        "Program.cs": program,
        "HomeController.cs": `public class HomeController : Controller { public IActionResult Index() => View(); }`,
      }),
    );
    expect(list).toEqual(expected ? [expected] : []);
  });

  it("gives an area's controller the area's own pattern", () => {
    const list = routes({
      "Program.cs": `app.MapAreaControllerRoute("blog", "Blog", "blog/{controller=Posts}/{action=Index}/{id?}"); app.MapDefaultControllerRoute();`,
      "Posts.cs": `[Area("Blog")] public class PostsController : Controller { public IActionResult Index() => View(); }`,
      "Other.cs": `[Area("Shop")] public class CartController : Controller { public IActionResult Index() => View(); }`,
    });
    expect(shown(list)).toEqual(["* /blog/Posts/Index PostsController.Index"]);
  });
});

describe("Minimal APIs", () => {
  it("reads Map calls with their verbs and handlers", () => {
    const list = routes({
      "Program.cs": `
var builder = WebApplication.CreateBuilder(args);
var app = builder.Build();

app.MapGet("/", () => "Hello World!");
app.MapGet("/todos/{id:int}", async (int id, TodoDb db) => await db.Todos.FindAsync(id) is { } todo ? Results.Ok(todo) : Results.NotFound())
   .WithName("GetTodo");
app.MapPost("/todos", TodoHandlers.Create);
app.MapPut("/todos/{id}", Update).RequireAuthorization();
app
    .MapDelete("/todos/{id}", (int id) => Results.NoContent());
app.MapPatch(pattern: "/todos/{id}", handler: Patch);
app.MapMethods("/ping", new[] { "GET", "HEAD" }, () => "pong");
app.MapMethods("/opts", [HttpMethods.Options], () => "");
app.MapGet<string>("/generic", () => "");
app.MapGet(UrlFor(), () => "runtime");
app.Run();
`,
    });
    expect(shown(list)).toEqual([
      "GET / Program",
      "GET /todos/{id} Program",
      "POST /todos TodoHandlers.Create",
      "PUT /todos/{id} Program.Update",
      "DELETE /todos/{id} Program",
      "PATCH /todos/{id} Program.Patch",
      "GET /ping Program",
      "HEAD /ping Program",
      "OPTIONS /opts Program",
      "GET /generic Program",
    ]);
    expect(list[1]).toMatchObject({ line: 5, col: 4 });
  });

  it("adds MapGroup prefixes: assigned, chained, nested and through extension methods", () => {
    const list = routes({
      "Program.cs": `
var app = builder.Build();
var api = app.MapGroup("/api").WithTags("api");
var v1 = api.MapGroup("v1/");
v1.MapGet("/users", () => 1);
app.MapGroup("/chained").RequireAuthorization().MapGet("/", () => 1);
api.MapGroup("/todos").MapTodoEndpoints();
app.MapAdminEndpoints();
`,
      "Endpoints/TodoEndpoints.cs": `
public static class TodoEndpoints
{
    public static RouteGroupBuilder MapTodoEndpoints(this RouteGroupBuilder group)
    {
        group.MapGet("/", GetAll);
        group.MapGet("/{id}", GetById);
        return group;
    }
    public static void MapAdminEndpoints(this IEndpointRouteBuilder routes)
    {
        var admin = routes.MapGroup("/admin");
        admin.MapPost("/reset", () => Results.Ok());
    }
    static IResult GetAll() => Results.Ok();
}`,
    });
    expect(shown(list)).toEqual([
      "GET /api/v1/users Program",
      "GET /chained Program",
      "GET /api/todos TodoEndpoints.GetAll",
      "GET /api/todos/{id} TodoEndpoints.GetById",
      "POST /admin/reset TodoEndpoints",
    ]);
  });

  it("leaves out a route under a prefix only known at runtime", () => {
    expect(
      one(`var g = app.MapGroup(Config.Prefix()); g.MapGet("/x", () => 1); app.MapGet("/y", () => 1);`, "Program.cs"),
    ).toEqual(["GET /y Program"]);
  });

  it("is not misled by other Map methods", () => {
    expect(
      one(
        `var dto = mapper.Map<Dto>(entity); app.MapControllers(); app.MapRazorPages(); app.MapHub<ChatHub>("/chat");`,
        "Program.cs",
      ),
    ).toEqual([]);
  });
});

describe("Razor Pages", () => {
  it.each([
    ["Pages/Index.cshtml", "@page", "GET / IndexModel"],
    ["Pages/About.cshtml", "@page\n@model AboutModel\n<h1>About</h1>", "GET /About AboutModel"],
    ["Pages/Products/Index.cshtml", "@page", "GET /Products IndexModel"],
    [
      "Pages/Products/Edit.cshtml",
      '@page "{id:int}"\n@model Shop.Pages.Products.EditModel',
      "GET /Products/Edit/{id} EditModel",
    ],
    ["Pages/Old.cshtml", '@page "/legacy/{slug?}"', "GET /legacy/{slug} OldModel"],
    ["src/Web/Areas/Identity/Pages/Account/Login.cshtml", "@page", "GET /Identity/Account/Login LoginModel"],
    ["Pages/Shared/_Layout.cshtml", "<html>@RenderBody()</html>", null],
    ["Pages/_Host.cshtml", "@page", null],
    ["Views/Home/Index.cshtml", "@page", null],
    ["Pages/Partial.cshtml", "<p>@page is not first</p>", null],
  ])("%s", (rel, text, expected) => {
    expect(shown(routes({ [rel]: text }))).toEqual(expected ? [expected] : []);
  });
});

describe("the text", () => {
  it("masks comments and literals, keeping offsets", () => {
    const text = `var a = "x\\"y"; // c\nvar b = @"p""q"; /* d */ var c = $"{a}"; var d = """r"""; char e = '"';`;
    const { code, strings } = maskCSharp(text);
    expect(code).toHaveLength(text.length);
    expect(code).not.toMatch(/[cdpqry]"|\/\//);
    expect([...strings.values()].map((s) => s.value)).toEqual(['x"y', 'p"q', null, "r"]);
  });

  it.each([
    ["", "/"],
    ["api/", "/api"],
    ["//a//b/", "/a/b"],
    ["{id:int?}", "/{id}"],
    ["{*path}", "/{path}"],
  ])("normalizes %j", (template, expected) => {
    expect(normalizeTemplate(template)).toBe(expected);
  });
});

describe("the aspnet-app fixture", () => {
  it("lists its controllers, Minimal APIs and Razor Pages", () => {
    const root = resolve(process.cwd(), "fixtures/aspnet-app");
    const walk = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory() ? (["bin", "obj"].includes(e.name) ? [] : walk(join(dir, e.name))) : [join(dir, e.name)],
      );
    const files = walk(root)
      .filter((f) => /\.(cs|cshtml)$/.test(f))
      .sort()
      .map((path) => parseAspnet({ path, rel: relative(root, path), text: readFileSync(path, "utf8") }));
    expect(shown(aspnetRoutes(files)).sort()).toEqual([
      "* /Admin/Dashboard/Index DashboardController.Index",
      "* /Home/Error HomeController.Error",
      "* /Home/Index HomeController.Index",
      "* /Shows/Details ShowsController.Details",
      "* /Shows/Index ShowsController.Index",
      "DELETE /api/Bookings/{show}/CancelAll BookingsController.CancelAllAsync",
      "GET /About AboutModel",
      "GET /Shows/Book ShowsController.Book",
      "GET /api/Bookings BookingsController.List",
      "GET /api/Bookings/{show} BookingsController.ForShow",
      "GET /api/health Program",
      "GET /api/shows ShowEndpoints",
      "GET /api/shows/{slug} ShowEndpoints.GetShow",
      "GET /api/shows/{slug}/seats ShowEndpoints",
      "HEAD /api/shows/{slug}/seats ShowEndpoints",
      "POST /Shows/Book ShowsController.Book",
      "POST /api/Bookings/{show} BookingsController.Create",
    ]);
  });
});

describe("review cases", () => {
  it("takes a conventional pattern only for the actions it reaches", () => {
    const list = routes({
      "Program.cs": `
app.MapControllerRoute("blog", "blog/{*article}", defaults: new { controller = "Blog", action = "Article" });
app.MapControllerRoute("default", "{controller=Home}/{action=Index}/{id?}");`,
      "HomeController.cs": `public class HomeController : Controller { public IActionResult Index() => View(); }`,
      "BlogController.cs": `public class BlogController : Controller { public IActionResult Article() => View(); public IActionResult List() => View(); }`,
    });
    expect(shown(list)).toEqual([
      "* /Home/Index HomeController.Index",
      "* /blog BlogController.Article",
      "* /Blog/List BlogController.List",
    ]);
  });

  it("merges the parts of a partial controller", () => {
    const list = routes({
      "A.cs": `[ApiController, Route("api/orders")] public partial class OrdersController : ControllerBase { }`,
      "B.cs": `public partial class OrdersController { [HttpGet("{id}")] public IActionResult Get(int id) => Ok(); }`,
    });
    expect(shown(list)).toEqual(["GET /api/orders/{id} OrdersController.Get"]);
    expect(list[0]).toMatchObject({ rel: "B.cs" });
  });

  it("applies a project's conventional patterns to its own controllers only", () => {
    const list = routes({
      "A/A.csproj": `<Project Sdk="Microsoft.NET.Sdk.Web"></Project>`,
      "A/Program.cs": `app.MapControllerRoute("api", "api/{controller}/{action}");`,
      "A/Controllers/FooController.cs": `public class FooController : Controller { public IActionResult Bar() => Ok(); }`,
      "B/B.csproj": `<Project Sdk="Microsoft.NET.Sdk.Web"></Project>`,
      "B/Program.cs": `app.MapDefaultControllerRoute();`,
      "B/Controllers/HomeController.cs": `public class HomeController : Controller { public IActionResult Index() => View(); }`,
    });
    expect(shown(list)).toEqual(["* /api/Foo/Bar FooController.Bar", "* /Home/Index HomeController.Index"]);
  });

  it("follows a group passed to a plain method, and leaves out an unknown one", () => {
    const list = routes({
      "Program.cs": `
Register(app.MapGroup("/api"));
static void Register(IEndpointRouteBuilder r) { r.MapGet("/x", () => 1); }
static void Orphan(RouteGroupBuilder g) { g.MapGet("/orphan", () => 1); }
static void Configure(WebApplication web) { web.MapGet("/y", () => 1); }`,
    });
    expect(shown(list)).toEqual(["GET /api/x Program", "GET /y Program"]);
  });

  it("follows a group variable assigned from itself", () => {
    expect(one(`var g = app.MapGroup("/api"); g = g.MapGroup("/v1"); g.MapGet("/x", () => 1);`, "Program.cs")).toEqual([
      "GET /api/v1/x Program",
    ]);
  });

  it("takes a class route from the root with ~/", () => {
    expect(
      one(
        `[Route("~/api/d")] public class DController : ControllerBase { [HttpGet("{id}")] public int Get(int id) => id; }`,
      ),
    ).toEqual(["GET /api/d/{id} DController.Get"]);
  });

  it("routes a template-less verb next to a templated one under the class route", () => {
    expect(
      one(
        `[Route("api/c")] public class CController : ControllerBase { [HttpGet("a")] [HttpPost] public int A() => 1; }`,
      ),
    ).toEqual(["GET /api/c/a CController.A", "POST /api/c CController.A"]);
  });

  it("reads a tuple return type, a regex constraint, inherited [NonController] and an override's base attributes", () => {
    const list = routes({
      "X.cs": `[Route("x")] public class XController : ControllerBase { public (int, string) Pair() => (1, "a"); [HttpGet("{code:regex(^\\\\d{{3}}$)}")] public int Code(string code) => 1; }`,
      "Base.cs": `[NonController] public abstract class HiddenBase : ControllerBase { } public class HiddenController : HiddenBase { [HttpGet("h")] public int H() => 1; }`,
      "Crud.cs": `[Route("crud")] public abstract class CrudBase : ControllerBase { [HttpGet("{id}")] public virtual int Get(int id) => id; } public class ItemsController : CrudBase { public override int Get(int id) => 2; }`,
    });
    expect(shown(list)).toEqual([
      "* /x XController.Pair",
      "GET /x/{code} XController.Code",
      "GET /crud/{id} ItemsController.Get",
    ]);
  });
});
