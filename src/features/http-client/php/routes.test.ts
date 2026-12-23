import { describe, expect, it } from "vitest";
import { mentionsRoutes, parsePhpRoutes, type PhpRoute } from "./routes";

const parse = (rel: string, text: string) => parsePhpRoutes({ path: `/p/${rel}`, rel, text });
const shown = (routes: PhpRoute[]) =>
  routes.map((r) => `${r.method} ${r.url}${r.controller ? ` ${r.controller}::${r.handler}` : ""}`);

describe("Laravel routes", () => {
  it("reads the facade's calls with their controllers", () => {
    const routes = parse(
      "routes/web.php",
      `<?php
use App\\Http\\Controllers\\OrderController;
use Illuminate\\Support\\Facades\\Route;

Route::get('/', fn () => view('welcome'));
Route::get('/orders', [OrderController::class, 'index'])->name('orders.index');
Route::post("orders", 'OrderController@store');
Route::delete('/orders/{order}', \\App\\Http\\Controllers\\DeleteOrder::class);
Route::match(['get', 'post'], '/search', [SearchController::class, 'run']);
Route::any('/hook', function () { return 'ok'; });
Route::view('/about', 'pages.about');
`,
    );
    expect(shown(routes)).toEqual([
      "GET /",
      "GET /orders OrderController::index",
      "POST /orders OrderController::store",
      "DELETE /orders/{order} DeleteOrder::__invoke",
      "GET /search SearchController::run",
      "POST /search SearchController::run",
      "* /hook",
      "GET /about",
    ]);
    expect(routes[1]).toMatchObject({ framework: "Laravel", path: "/p/routes/web.php", line: 5, col: 0 });
  });

  it("adds the prefixes and controllers of the groups around a route", () => {
    const routes = parse(
      "routes/web.php",
      `<?php
Route::prefix('admin')->middleware('auth')->group(function () {
    Route::get('/', [DashboardController::class, 'show']);
    Route::controller(UserController::class)->prefix('users')->group(function () {
        Route::get('/{user?}', 'show');
        Route::put('{user:slug}/roles', 'roles');
    });
    Route::group(['prefix' => 'reports', 'middleware' => ['can:read']], function () {
        Route::get('monthly', MonthlyReport::class);
    });
});
Route::prefix('v2')->get('/ping', fn () => 'pong');
Route::get('/after', fn () => 1);
`,
    );
    expect(shown(routes)).toEqual([
      "GET /admin DashboardController::show",
      "GET /admin/users/{user} UserController::show",
      "PUT /admin/users/{user}/roles UserController::roles",
      "GET /admin/reports/monthly MonthlyReport::__invoke",
      "GET /v2/ping",
      "GET /after",
    ]);
    expect(routes[1]!.line).toBe(4);
    expect(routes[1]!.col).toBe(8);
  });

  it("puts the routes of routes/api.php under /api and expands resources", () => {
    const routes = parse(
      "routes/api.php",
      `<?php
Route::apiResource('photos', PhotoController::class)->only(['index', 'show']);
Route::resource('photos.comments', CommentController::class)->except('create', 'edit', 'index', 'store');
Route::apiResource('categories', CategoryController::class);
`,
    );
    expect(shown(routes)).toEqual([
      "GET /api/photos PhotoController::index",
      "GET /api/photos/{photo} PhotoController::show",
      "GET /api/photos/{photo}/comments/{comment} CommentController::show",
      "PUT /api/photos/{photo}/comments/{comment} CommentController::update",
      "DELETE /api/photos/{photo}/comments/{comment} CommentController::destroy",
      "GET /api/categories CategoryController::index",
      "POST /api/categories CategoryController::store",
      "GET /api/categories/{category} CategoryController::show",
      "PUT /api/categories/{category} CategoryController::update",
      "DELETE /api/categories/{category} CategoryController::destroy",
    ]);
  });

  it("reads a resource's parameter names, shallow nesting and options array", () => {
    const routes = parse(
      "routes/web.php",
      `<?php
Route::resource('photos.comments', CommentController::class)->shallow()->only(['index', 'show', 'edit']);
Route::resource('admin/teams.user-roles', RoleController::class, ['only' => ['show'], 'parameters' => ['teams' => 'group']]);
Route::resource('users', UserController::class)->parameters(['users' => 'admin-user'])->only('show');
Route::resource('posts.tags', TagController::class)->parameter('posts', 'article')->only('show');
Route::resource('files.versions', VersionController::class, ['shallow' => false, 'only' => 'show']);
Route::apiResource('songs', SongController::class)->only(['index', 'edit']);
Route::apiResource('notes', NoteController::class, ['only' => null, 'except' => ['store', 'show', 'update', 'destroy']]);
Route::resource('drafts', DraftController::class, ['only' => self::ACTIONS])->except('create', 'store', 'edit', 'update', 'destroy');
Route::resource('v1.0/items', ItemController::class)->only('index');
`,
    );
    expect(shown(routes)).toEqual([
      "GET /photos/{photo}/comments CommentController::index",
      "GET /comments/{comment} CommentController::show",
      "GET /comments/{comment}/edit CommentController::edit",
      "GET /admin/teams/{group}/user-roles/{user_role} RoleController::show",
      "GET /users/{admin_user} UserController::show",
      "GET /posts/{article}/tags/{tag} TagController::show",
      "GET /files/{file}/versions/{version} VersionController::show",
      "GET /songs SongController::index",
      "GET /songs/{song}/edit SongController::edit",
      "GET /notes NoteController::index",
      "GET /drafts DraftController::index",
      "GET /drafts/{draft} DraftController::show",
      "GET /v1.0/items ItemController::index",
    ]);
  });

  it("names a resource's parameter as Str::singular does", () => {
    const names = {
      addresses: "address",
      statuses: "status",
      status: "status",
      access: "access",
      categories: "category",
      boxes: "box",
      buses: "bus",
      houses: "house",
      courses: "course",
      caches: "cache",
      cookies: "cookie",
      movies: "movie",
      archives: "archive",
      wives: "wife",
      shelves: "shelf",
      people: "person",
      children: "child",
      media: "medium",
      data: "data",
      series: "series",
      analyses: "analysis",
      indices: "index",
      graves: "grave",
      alumni: "alumnus",
      "user-data": "user_datum",
      nurseries: "nursery",
    };
    for (const [name, parameter] of Object.entries(names)) {
      const routes = parse("routes/web.php", `<?php\nRoute::resource('${name}', C::class)->only('show');`);
      expect(shown(routes)).toEqual([`GET /${name}/{${parameter}} C::show`]);
    }
  });

  it("reads lists of resources, each where it is declared", () => {
    const routes = parse(
      "routes/api.php",
      `<?php
Route::apiResources([
    'photos' => PhotoController::class,
    // 'old' => OldController::class,
    "posts" => PostController::class,
    $name => DynamicController::class,
], ['only' => ['index']]);
Route::resources(array('tags' => TagController::class), ['except' => ['index', 'create', 'store', 'edit', 'update']]);
Route::apiResources($resources);
`,
    );
    expect(shown(routes)).toEqual([
      "GET /api/photos PhotoController::index",
      "GET /api/posts PostController::index",
      "GET /api/tags/{tag} TagController::show",
      "DELETE /api/tags/{tag} TagController::destroy",
    ]);
    expect(routes.map((r) => [r.line, r.col])).toEqual([
      [2, 4],
      [4, 4],
      [7, 23],
      [7, 23],
    ]);
  });

  it("reads singletons and redirects", () => {
    const routes = parse(
      "routes/web.php",
      `<?php
Route::singleton('profile', ProfileController::class);
Route::singleton('photos.thumbnail', ThumbnailController::class)->creatable()->except('edit');
Route::apiSingleton('avatar', AvatarController::class)->destroyable();
Route::singleton('users.badge', BadgeController::class, ['shallow' => true]);
Route::apiSingletons(['cover' => CoverController::class]);
Route::redirect('/here', '/there');
Route::permanentRedirect('/old', '/new');
`,
    );
    expect(shown(routes)).toEqual([
      "GET /profile ProfileController::show",
      "GET /profile/edit ProfileController::edit",
      "PUT /profile ProfileController::update",
      "GET /photos/{photo}/thumbnail ThumbnailController::show",
      "PUT /photos/{photo}/thumbnail ThumbnailController::update",
      "GET /photos/{photo}/thumbnail/create ThumbnailController::create",
      "POST /photos/{photo}/thumbnail ThumbnailController::store",
      "DELETE /photos/{photo}/thumbnail ThumbnailController::destroy",
      "GET /avatar AvatarController::show",
      "PUT /avatar AvatarController::update",
      "DELETE /avatar AvatarController::destroy",
      "GET /users/{user}/badge BadgeController::show",
      "GET /badge/edit BadgeController::edit",
      "PUT /badge BadgeController::update",
      "GET /cover CoverController::show",
      "PUT /cover CoverController::update",
      "* /here",
      "* /old",
    ]);
  });

  it("leaves out the routes under a prefix known only at runtime", () => {
    const routes = parse(
      "routes/web.php",
      `<?php
Route::prefix(config('admin.path'))->group(function () {
    Route::get('/users', [UserController::class, 'index']);
    Route::prefix('reports')->group(function () {
        Route::get('/daily', DailyReport::class);
    });
});
Route::group(['prefix' => $locale], function () {
    Route::resource('pages', PageController::class);
});
Route::group(['prefix' => 'v' . VERSION], function () { Route::get('/ping', fn () => 1); });
Route::group($attributes, function () { Route::get('/unknown', fn () => 1); });
Route::group([...$attributes, 'as' => 'x.'], function () { Route::get('/unknown', fn () => 1); });
Route::group(['as' => 'x.'] + $attributes, function () { Route::get('/unknown', fn () => 1); });
Route::group([Key::PREFIX => 'x'], function () { Route::get('/unknown', fn () => 1); });
Route::group(['prefix' => null], function () { Route::get('/null', fn () => 1); });
Route::group(attributes: ['middleware' => ['auth']], routes: function () { Route::get('/named', fn () => 1); });
Route::group(array_merge(['prefix' => 'a'], ['prefix' => 'b']), function () { Route::get('/last', fn () => 1); });
Route::group(array_merge($attributes, ['prefix' => $x]), function () { Route::get('/unknown', fn () => 1); });
Route::group(array_merge($attributes, ['prefix' => 'merged']), function () { Route::get('/kept', fn () => 1); });
Route::prefix("$tenant/api")->get('/status', fn () => 1);
Route::group(['middleware' => ['prefix' => $x]], function () { Route::get('/kept', fn () => 1); });
Route::group(array('prefix' => 'legacy'), function () { Route::get('/kept', fn () => 1); });
Route::get('/after', fn () => 1);
`,
    );
    expect(shown(routes)).toEqual([
      "GET /null",
      "GET /named",
      "GET /b/last",
      "GET /merged/kept",
      "GET /kept",
      "GET /legacy/kept",
      "GET /after",
    ]);
  });

  it("gives a resource the prefix of its group, not one chained before it, as Laravel does", () => {
    const routes = parse(
      "routes/web.php",
      `<?php
Route::prefix('admin')->resource('photos', PhotoController::class)->only('index');
Route::prefix($locale)->singleton('profile', ProfileController::class)->only('show');
Route::prefix('admin')->group(function () {
    Route::resource('posts', PostController::class)->only('index');
});
`,
    );
    expect(shown(routes)).toEqual([
      "GET /photos PhotoController::index",
      "GET /profile ProfileController::show",
      "GET /admin/posts PostController::index",
    ]);
  });

  it("leaves out what a comment, a string or another class named Route holds, and paths known only at runtime", () => {
    const routes = parse(
      "routes/web.php",
      `<?php
// Route::get('/commented', fn () => 1);
/* Route::get('/block', fn () => 1); */
# Route::get('/hash', fn () => 1);
$help = "Route::get('/in-a-string', …)";
Route::get($prefix . '/dynamic', fn () => 1);
Route::get("/users/$id", fn () => 1);
Route::get('/kept', fn () => ')' . "(");
Route::middleware('web')->group(base_path('routes/extra.php'));
`,
    );
    expect(shown(routes)).toEqual(["GET /kept"]);
    // Outside a routes folder, only a file that imports the facade.
    const other = `<?php\nnamespace App;\nclass Map { function a() { Route::get('/x', 1); } }\n`;
    expect(parse("app/Map.php", other)).toEqual([]);
    const provider = `<?php\nuse Illuminate\\Support\\Facades\\Route;\nRoute::get('/health', fn () => 'ok');\n`;
    expect(shown(parse("app/Providers/AppServiceProvider.php", provider))).toEqual(["GET /health"]);
  });
});

describe("Symfony routes", () => {
  it("reads the attributes of a controller and its methods", () => {
    const routes = parse(
      "src/Controller/BlogController.php",
      `<?php
namespace App\\Controller;

use Symfony\\Component\\Routing\\Attribute\\Route;

#[Route('/blog', name: 'blog_')]
final class BlogController extends AbstractController
{
    #[Route('', name: 'index', methods: ['GET'])]
    public function index(): Response {}

    #[Route(path: '/{slug}', name: 'show', requirements: ['slug' => '[a-z-]+'], methods: ['GET', 'HEAD'])]
    #[IsGranted('ROLE_USER')]
    public function show(string $slug): Response {}

    #[Route('/{id}/edit', 'edit')]
    public function edit(int $id): Response {}

    private function helper(): void {}
}
`,
    );
    expect(shown(routes)).toEqual([
      "GET /blog BlogController::index",
      "GET /blog/{slug} BlogController::show",
      "HEAD /blog/{slug} BlogController::show",
      "* /blog/{id}/edit BlogController::edit",
    ]);
    expect(routes[0]).toMatchObject({ framework: "Symfony", line: 8, col: 4 });
  });

  it("shows a placeholder by its name, without its requirement, default or entity", () => {
    const routes = parse(
      "src/Controller/BlogController.php",
      `<?php
#[Route('/{_locale<en|nl>}/blog')]
class BlogController {
    #[Route('/{page<\\d+>?1}', methods: ['GET'])]
    public function index() {}
    #[Route('/{year<\\d{4}>}/{slug:post.slug}.{_format<html|rss>?html}')]
    public function show() {}
    #[Route('/files/{path<.+/[^/]+>}/raw')]
    public function raw() {}
    #[Route('/{!sort?}/{größe}')]
    public function sorted() {}
}
`,
    );
    expect(shown(routes)).toEqual([
      "GET /{_locale}/blog/{page} BlogController::index",
      "* /{_locale}/blog/{year}/{slug}.{_format} BlogController::show",
      "* /{_locale}/blog/files/{path}/raw BlogController::raw",
      "* /{_locale}/blog/{sort}/{größe} BlogController::sorted",
    ]);
    const older = `<?php\nclass Old {\n  /** @Route("/old/{id<\\d+>?1}") */\n  public function show() {}\n}\n`;
    expect(shown(parse("src/Controller/Old.php", older))).toEqual(["* /old/{id} Old::show"]);
  });

  it("reads the methods named by the constants of Request", () => {
    const routes = parse(
      "src/Controller/Api.php",
      `<?php
class Api {
    #[Route('/a', methods: [Request::METHOD_POST])]
    public function a() {}
    #[Route('/b', methods: ['GET', \\Symfony\\Component\\HttpFoundation\\Request::METHOD_PUT])]
    public function b() {}
    #[Route('/c', methods: Request::METHOD_DELETE)]
    public function c() {}
    #[Route('/d', methods: self::METHOD_LIST)]
    public function d() {}
}
`,
    );
    expect(shown(routes)).toEqual([
      "POST /a Api::a",
      "GET /b Api::b",
      "PUT /b Api::b",
      "DELETE /c Api::c",
      "* /d Api::d",
    ]);
    const laravel = `<?php\nRoute::match([Request::METHOD_GET, 'post'], '/x', [X::class, 'run']);\n`;
    expect(shown(parse("routes/web.php", laravel))).toEqual(["GET /x X::run", "POST /x X::run"]);
  });

  it("reads the localized paths of a route and of its class", () => {
    const inClass = (prefix: string, route: string) =>
      parse("src/C.php", `<?php\n${prefix}\nclass C {\n  #[Route(${route})]\n  public function a() {}\n}\n`).map(
        (r) => r.url,
      );
    const about = `['en' => '/about-us', "nl" => '/over-ons'], name: 'about'`;
    expect(inClass("", about)).toEqual(["/about-us", "/over-ons"]);
    expect(inClass("", `name: 'about', path: ${about}`)).toEqual(["/about-us", "/over-ons"]);
    expect(inClass("#[Route('/site')]", about)).toEqual(["/site/about-us", "/site/over-ons"]);
    const prefix = "#[Route(['en' => '/en', 'nl' => '/nl'])]";
    expect(inClass(prefix, "'/contact'")).toEqual(["/en/contact", "/nl/contact"]);
    expect(inClass(prefix, about)).toEqual(["/en/about-us", "/nl/over-ons"]);
    expect(inClass("", "['en' => '/{page<[a-z]{1,2}>}', 'nl' => '/{page<[a-z]{1,2}>}']")).toEqual(["/{page}"]);
    // A path only known at runtime is left out, alone or with the others.
    expect(inClass("", "['en' => self::EN, 'nl' => '/over-ons']")).toEqual(["/over-ons"]);
    expect(inClass("", "['en' => self::EN]")).toEqual([]);
    expect(inClass("", "self::PATHS")).toEqual([]);
    // Symfony 5's array of options has no locales.
    expect(inClass("", "['path' => '/foo', 'name' => 'app_foo']")).toEqual([]);
    const annotation = `<?php\nclass Old {\n  /** @Route(path={"en": "/a", "nl": "/b"}) */\n  public function a() {}\n}\n`;
    expect(parse("src/Old.php", annotation)).toEqual([]);
  });

  it("adds a class's methods to those of its routes, and reads an invokable controller", () => {
    const api = parse(
      "src/Controller/Api.php",
      `<?php
#[\\Symfony\\Component\\Routing\\Attribute\\Route('/api', methods: 'POST')]
class Api {
    #[Route('/orders')]
    public function create() {}
    #[Route('/orders/{id}', methods: ['DELETE'])]
    public function remove() {}
}
`,
    );
    expect(shown(api)).toEqual([
      "POST /api/orders Api::create",
      "POST /api/orders/{id} Api::remove",
      "DELETE /api/orders/{id} Api::remove",
    ]);
    const repeated = `<?php
#[Route('/api', methods: ['GET', 'HEAD'])]
class Api {
    #[Route('/a', methods: ['HEAD', 'POST'])]
    public function a() {}
}
`;
    expect(shown(parse("src/Api.php", repeated))).toEqual([
      "GET /api/a Api::a",
      "HEAD /api/a Api::a",
      "POST /api/a Api::a",
    ]);
    const invokable = parse(
      "src/Controller/Health.php",
      `<?php\n#[AsController]\n#[Route('/health', methods: ['GET'])]\nclass Health { public function __invoke() { return new class extends Base {}; } }\n`,
    );
    expect(shown(invokable)).toEqual(["GET /health Health::__invoke"]);
    // A prefix on a class without routed methods or `__invoke` is no route.
    expect(parse("src/A.php", `<?php\n#[Route('/a')]\nclass A { public function b() {} }\n`)).toEqual([]);
  });

  it("reads the annotations of older controllers", () => {
    const routes = parse(
      "src/Controller/LegacyController.php",
      `<?php
/**
 * @Route("/legacy")
 */
class LegacyController
{
    /**
     * Lists them.
     *
     * @Route("/items", name="legacy_items", methods={"GET", "POST"})
     */
    public function items() {}

    /** @Route("/items/{id}") */
    public function item() {}
}
`,
    );
    expect(shown(routes)).toEqual([
      "GET /legacy/items LegacyController::items",
      "POST /legacy/items LegacyController::items",
      "* /legacy/items/{id} LegacyController::item",
    ]);
    expect(routes[0]!.line).toBe(9);
    const methods = (value: string) =>
      parse(
        "src/A.php",
        `<?php\nclass A {\n  /** @Route("/a", methods=${value}) */\n  public function a() {}\n}\n`,
      ).map((r) => r.method);
    expect(methods('{Request::METHOD_POST, "put"}')).toEqual(["POST", "PUT"]);
    expect(methods('"DELETE"')).toEqual(["DELETE"]);
    expect(methods("Request::METHOD_PATCH")).toEqual(["PATCH"]);
    expect(methods("{Request::ANY}")).toEqual(["*"]);
    expect(methods('{"GET",\n   *   "POST"\n   * }, options={"x"="y"}')).toEqual(["GET", "POST"]);
    const nested = `requirements={"methods"="GET|POST"}, options={"d"="methods=""GET"" here"},\n   *   methods={"PUT"}`;
    expect(
      parse("src/A.php", `<?php\nclass A {\n  /** @Route("/a", ${nested}) */\n  public function a() {}\n}\n`).map(
        (r) => r.method,
      ),
    ).toEqual(["PUT"]);
    const both = `<?php\n/** @Route("/api", methods={"GET"}) */\nclass A {\n  /** @Route("/a", methods={"POST"}) */\n  public function a() {}\n}\n`;
    expect(shown(parse("src/A.php", both))).toEqual(["GET /api/a A::a", "POST /api/a A::a"]);
  });

  it("reads an annotation's path wherever it is among the arguments", () => {
    const annotated = (args: string) =>
      shown(
        parse(
          "src/A.php",
          `<?php\n/** @Route("/api") */\nclass A {\n  /**\n   * @Route(${args})\n   */\n  public function a() {}\n}\n`,
        ),
      );
    const multiline = `\n   *     "/{id}",\n   *     name="show",\n   *     requirements={"id"="\\d+"},\n   *     methods={"GET"}\n   * `;
    expect(annotated(multiline)).toEqual(["GET /api/{id} A::a"]);
    expect(annotated(multiline.replaceAll("\n", "\r\n"))).toEqual(["GET /api/{id} A::a"]);
    expect(annotated(`\n   *     "/a"\n   * `)).toEqual(["* /api/a A::a"]);
    expect(annotated(`\n   *     path="/a",\n   *     name="a",\n   * `)).toEqual(["* /api/a A::a"]);
    expect(annotated(`name="a", path="/a"`)).toEqual(["* /api/a A::a"]);
    expect(annotated(`name="a", methods={"POST"}, path="/a"`)).toEqual(["POST /api/a A::a"]);
    expect(annotated(`\n   *     name="a",\n   *     "/a"\n   * `)).toEqual(["* /api/a A::a"]);
    expect(annotated(`"/a", path="/b"`)).toEqual(["* /api/a A::a"]);
    // Symfony 4's other name for it.
    expect(annotated(`name="a", value="/a"`)).toEqual(["* /api/a A::a"]);
    // `path` inside another argument is not the route's path.
    expect(annotated(`name="a", defaults={"path"="/b"}, options={"c"="path=""/d"""}`)).toEqual(["* /api A::a"]);
    // A path only known at runtime is left out, not listed as the class's.
    expect(annotated(`name="a", path=A::PATH`)).toEqual([]);
    expect(annotated(`\n   *     A::PATH,\n   *     name="a"\n   * `)).toEqual([]);
    expect(annotated(`name="a", path={"en": "/a", "nl": "/b"}`)).toEqual([]);
    expect(annotated("")).toEqual([]);
    expect(annotated("\n   * ")).toEqual([]);
    const onClass = `<?php\n/**\n * @Route(\n *     name="blog_",\n *     path="/blog"\n * )\n */\nclass B {\n  /** @Route("/a") */\n  public function a() {}\n}\n`;
    expect(shown(parse("src/B.php", onClass))).toEqual(["* /blog/a B::a"]);
  });

  it("reads the routes of config/routes.yaml that name a controller", () => {
    const text = `# Routes
home:
    path: /
    controller: App\\Controller\\HomeController::index

blog_show:
    path: '/blog/{slug}'   # one post
    controller: 'App\\Controller\\BlogController::show'
    methods: GET|HEAD

api_orders:
    path: /api/orders
    controller: App\\Controller\\Api\\OrderController
    methods: [POST, put]

listed:
    path: /listed
    controller: App\\Controller\\Listed::run
    methods:
        - GET
        - DELETE
    defaults:
        _format: json

controllers:
    resource:
        path: ../src/Controller/
        namespace: App\\Controller
    type: attribute

redirect:
    path: /old
`;
    const routes = parse("config/routes.yaml", text);
    expect(shown(routes)).toEqual([
      "* / HomeController::index",
      "GET /blog/{slug} BlogController::show",
      "HEAD /blog/{slug} BlogController::show",
      "POST /api/orders OrderController::__invoke",
      "PUT /api/orders OrderController::__invoke",
      "GET /listed Listed::run",
      "DELETE /listed Listed::run",
    ]);
    expect(routes[1]).toMatchObject({ framework: "Symfony", line: 5, col: 0, rel: "config/routes.yaml" });
    expect(parse("config/routes.yaml", text.replaceAll("\n", "\r\n"))).toEqual(routes);
    expect(shown(parse("config/routes/admin.yml", "admin:\n  path: /admin\n  controller: App\\Admin::home\n"))).toEqual(
      ["* /admin Admin::home"],
    );
    const localized = `about:
    path:
        # One for each locale.
        en: /about-us

        'nl': "/over-ons"
        pt_BR : /{page<\\d+>?1}
    controller: App\\About::show
    methods: [GET]
everything:
    path: /{path}
    controller: App\\Spa::index
    requirements:
        path: .+
    defaults:
        controller: x
flow:
    path: { en: /a, nl: /b }
    controller: App\\Flow::index
json:
    path: {"en":"/a","nl":"/b"}
    controller: App\\Flow::json
quoted:
    path: '{slug}'
    controller: App\\Page::show
`;
    const more = parse("config/routes.yaml", localized);
    expect(shown(more)).toEqual([
      "GET /about-us About::show",
      "GET /over-ons About::show",
      "GET /{page} About::show",
      "* /{path} Spa::index",
      "* /{slug} Page::show",
    ]);
    expect(shown(parse("config/routes.yaml", localized.replaceAll("\n", "\r\n")))).toEqual(shown(more));
    // Other YAML that happens to say `controller:` is not a routes file.
    expect(parse("config/services.yaml", "home:\n  path: /\n  controller: App\\Home::index\n")).toEqual([]);
  });
});

describe("the route source filter", () => {
  it("matches what the backend picks files by", () => {
    for (const text of ["Route::get('/')", "#[Route('/')]", '@Route("/")', "controller: App\\Home::index"])
      expect(mentionsRoutes(text), text).toBe(true);
    expect(mentionsRoutes("<?php class Post {}")).toBe(false);
  });
});
