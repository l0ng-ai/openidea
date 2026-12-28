import { describe, expect, it } from "vitest";
import { mentionsGoRoutes, routesOf } from "./routes";
import { parseGo } from "./source";

/** The routes of a project of `files`, as `METHOD url`. */
const all = (files: Record<string, string>) =>
  routesOf(Object.entries(files).map(([rel, text]) => parseGo({ path: `/p/${rel}`, rel, text })));
const urls = (files: Record<string, string>) => all(files).map((r) => `${r.method} ${r.url}`);
const go = (imports: string[], body: string) =>
  `package main\n\nimport (\n${imports.map((i) => `\t${i.includes('"') ? i : `"${i}"`}\n`).join("")})\n\n${body}`;
const gin = (body: string, ...more: string[]) => go(["github.com/gin-gonic/gin", ...more], body);
const chi = (body: string, ...more: string[]) => go(["net/http", "github.com/go-chi/chi/v5", ...more], body);
const gorilla = (body: string) => go(["net/http", "github.com/gorilla/mux"], body);
const std = (body: string) => go(["net/http"], body);

describe("net/http", () => {
  it("reads the patterns of a ServeMux and of the default one", () => {
    const text = std(`func main() {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /tasks/{id}/", getTask)
	mux.HandleFunc("POST  example.com/tasks", h.create)
	mux.Handle("/files/{path...}", http.HandlerFunc(files))
	mux.HandleFunc("GET /{$}", home)
	http.HandleFunc("/ping", func(w http.ResponseWriter, r *http.Request) {})
	var other http.ServeMux
	other.HandleFunc("/zero", zero)
	handlers.HandleFunc("/not-a-router", nope)
}`);
    expect(urls({ "main.go": text })).toEqual([
      "GET /tasks/{id}/",
      "POST /tasks",
      "* /files/{path}",
      "GET /",
      "* /ping",
      "* /zero",
    ]);
  });

  it("adds what StripPrefix cuts off, and nothing for a router that sees the whole path", () => {
    const text = std(`func main() {
	api := http.NewServeMux()
	api.HandleFunc("/users", users)
	whole := http.NewServeMux()
	whole.HandleFunc("/admin/stats", stats)
	root := http.NewServeMux()
	root.Handle("/api/", logging(http.StripPrefix("/api", api)))
	root.Handle("/admin/", whole)
	http.ListenAndServe(":80", root)
}`);
    expect(urls({ "main.go": text })).toEqual(["* /api/users", "* /admin/stats"]);
  });

  it("follows a handler that hands requests to its routers itself", () => {
    const text = std(`type Handler struct { users *Users }
type Users struct { *http.ServeMux }
func NewUsers() *Users {
	u := &Users{ServeMux: http.NewServeMux()}
	u.HandleFunc("/users", u.list)
	return u
}
func (h *Handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	http.StripPrefix("/api", h.users).ServeHTTP(w, r)
}
func New() *Handler { return &Handler{users: NewUsers()} }`);
    expect(urls({ "main.go": text })).toEqual(["* /api/users"]);
  });
});

describe("Gin", () => {
  it("reads verbs, Any, Handle and Match under nested groups", () => {
    const text = gin(
      `const v1 = "/v" + "1"
func main() {
	r := gin.Default()
	r.RedirectTrailingSlash = false
	r.GET("/ping", func(c *gin.Context) {})
	api := r.Group("/api", auth())
	{
		users := api.Group(v1).Group("users/")
		users.GET("", list).POST("/", auth(), create)
		users.DELETE("/:id/files/*path", h.remove)
		users.Any("any", list)
		users.Handle(http.MethodPatch, "/:id", list)
		users.Match([]string{"GET", http.MethodPut}, "/match", list)
	}
	r.Static("/assets", "./assets")
}`,
      "net/http",
    );
    expect(urls({ "main.go": text })).toEqual([
      "GET /ping",
      "GET /api/v1/users/",
      "POST /api/v1/users/",
      "DELETE /api/v1/users/{id}/files/{path}",
      "* /api/v1/users/any",
      "PATCH /api/v1/users/{id}",
      "GET /api/v1/users/match",
      "PUT /api/v1/users/match",
    ]);
  });

  it("follows a group into another package's functions and methods", () => {
    const main = gin(
      `func main() {
	r := gin.New()
	users.NewHandler(db).Register(r.Group("/users"))
	postHandler := posts.NewHandler()
	postHandler.Register(r.Group("/posts"))
	users.Admin(r.Group("/admin"))
	users.Admin(r.Group("/ops"))
}`,
      "example.com/shop/internal/users",
      "example.com/shop/internal/posts",
    );
    const handler = (pkg: string) => `package ${pkg}
import "github.com/gin-gonic/gin"
type Handler struct{}
func (h *Handler) Register(rg *gin.RouterGroup) { rg.GET("/${pkg}", h.list) }
func Admin(rg *gin.RouterGroup) { rg.GET("/stats", stats) }`;
    const files = { "backend/cmd/main.go": main, "backend/internal/users/h.go": handler("users") };
    // `NewHandler` is in a file that names no route.
    expect(urls({ ...files, "backend/internal/posts/h.go": handler("posts") })).toEqual([
      "GET /users/users",
      "GET /admin/stats",
      "GET /ops/stats",
      "GET /posts/posts",
    ]);
    expect(all(files).map((r) => `${r.controller}.${r.handler}`)).toEqual([
      "users.Handler.list",
      "users.stats",
      "users.stats",
    ]);
  });

  it("follows struct fields, package variables, results and a range over an interface", () => {
    const text = gin(`var root = gin.New()
type Server struct { api *gin.RouterGroup; *gin.Engine }
func NewServer(rg *gin.RouterGroup) *Server { return &Server{api: rg} }
func (s *Server) routes() { s.api.GET("/field", f) }
func group() (*gin.RouterGroup, error) { return root.Group("/result"), nil }
type Module interface { Mount(r *gin.Engine) }
type A struct{}
type B struct{}
func (A) Mount(r *gin.Engine) { r.GET("/a", f) }
func (B) Mount(r *gin.Engine) { r.GET("/b", f) }
func main() {
	NewServer(root.Group("/srv")).routes()
	g, err := group()
	g.GET("/x", f)
	for _, m := range []Module{A{}, B{}} { m.Mount(root) }
	s := &Server{Engine: gin.New()}
	s.GET("/embedded", f)
}`);
    expect(urls({ "main.go": text }).toSorted()).toEqual([
      "GET /a",
      "GET /b",
      "GET /embedded",
      "GET /result/x",
      "GET /srv/field",
    ]);
  });

  it("takes each assignment for what follows it, and both sides of a branch", () => {
    const text = gin(`func main() {
	r := gin.New()
	g := r.Group("/a")
	g.GET("/1", f)
	g = g.Group("/b")
	g.GET("/2", f)
	if debug { g = r.Group("/debug") }
	g.GET("/3", f)
}`);
    expect(urls({ "main.go": text })).toEqual(["GET /a/1", "GET /a/b/2", "GET /a/b/3", "GET /debug/3"]);
  });
});

describe("Chi", () => {
  it("reads Route, Group, With, Method and Mount", () => {
    const text = chi(`func main() {
	r := chi.NewRouter()
	r.Get("/", home)
	r.Route("/articles", func(r chi.Router) {
		r.With(paginate).Get("/", list)
		r.Route("/{id:[0-9]{1,3}}", func(r chi.Router) {
			r.Put("/", update)
			r.Method("DELETE", "/", http.HandlerFunc(remove))
			r.Get("/files/*", files)
		})
		r.Group(func(r chi.Router) { r.HandleFunc("/any", any) })
	})
	r.Mount("/admin", admin())
	r.Route("/named", named)
}
func named(r chi.Router) { r.Post("/x", x) }
func admin() http.Handler {
	r := chi.NewRouter()
	r.Get("/", adminIndex)
	r.Get("/accounts", accounts)
	return logger(r)
}`);
    expect(urls({ "main.go": text })).toEqual([
      "GET /",
      "GET /articles",
      "PUT /articles/{id}",
      "DELETE /articles/{id}",
      "GET /articles/{id}/files/*",
      "* /articles/any",
      "POST /named/x",
      "GET /admin",
      "GET /admin/accounts",
    ]);
  });

  it("mounts the routes of a resource in another package", () => {
    const main = chi(
      `func main() { r := chi.NewRouter(); r.Mount("/users", users.Resource{}.Routes()) }`,
      "example.com/shop/users",
    );
    const users = chi(`type Resource struct{}
func (rs Resource) Routes() chi.Router { r := chi.NewRouter(); r.Get("/{id}", rs.Get); return r }`);
    expect(urls({ "main.go": main, "users/users.go": users })).toEqual(["GET /users/{id}"]);
  });
});

describe("Gorilla mux", () => {
  it("reads methods before and after the handler, subrouters and routes built from Path", () => {
    const text = gorilla(`func main() {
	r := mux.NewRouter().StrictSlash(true)
	r.HandleFunc("/health", health)
	s := r.PathPrefix("/products").Subrouter()
	s.HandleFunc("", list).Methods("GET", http.MethodPost).Name("products")
	s.HandleFunc("/{id:[0-9]+}", get).
		Methods(http.MethodDelete)
	gets := r.Methods("GET").Subrouter()
	gets.HandleFunc("/feed", feed)
	r.Path("/one").Methods("put").HandlerFunc(one)
	r.PathPrefix("/static/").Handler(http.FileServer(http.Dir(".")))
}`);
    expect(urls({ "main.go": text })).toEqual([
      "* /health",
      "GET /products",
      "POST /products",
      "DELETE /products/{id}",
      "GET /feed",
      "PUT /one",
    ]);
  });
});

describe("across functions", () => {
  it("reads each branch from the value before it", () => {
    const text = gin(`func main() {
	r := gin.New()
	g := r.Group("/x")
	if a { g = g.Group("/a") } else if b { g = g.Group("/b") } else { g = g.Group("/c") }
	g.GET("/1", f)
	h := r
	switch mode {
	case 1:
		h = r.Group("/one")
	default:
		h = r.Group("/two")
	}
	h.GET("/2", f)
}`);
    expect(urls({ "main.go": text })).toEqual(["GET /x/a/1", "GET /x/b/1", "GET /x/c/1", "GET /one/2", "GET /two/2"]);
  });

  it("keeps the routers a helper makes apart", () => {
    const text = chi(`func newRouter() *chi.Mux { r := chi.NewRouter(); r.Get("/healthz", ok); return r }
func users() chi.Router { r := newRouter(); r.Get("/u", f); return r }
func posts() (r chi.Router) { r = newRouter(); r.Get("/p", f); return }
func main() {
	r := newRouter()
	r.Mount("/users", users())
	r.Mount("/posts", posts())
}`);
    expect(urls({ "main.go": text }).toSorted()).toEqual([
      "GET /healthz",
      "GET /posts/healthz",
      "GET /posts/p",
      "GET /users/healthz",
      "GET /users/u",
    ]);
  });

  it("reads what a helper returns with the arguments of each call", () => {
    const text =
      gin(`func secured(g *gin.RouterGroup, path string) *gin.RouterGroup { s := g.Group(path); s.Use(auth); return s }
func main() {
	r := gin.New()
	secured(r.Group("/a"), "/x").GET("/1", f)
	secured(r.Group("/b"), "/y").GET("/2", f)
}`);
    expect(urls({ "main.go": text })).toEqual(["GET /a/x/1", "GET /b/y/2"]);
  });

  it("keeps the routers behind one middleware apart", () => {
    const text = std(`func logged(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { next.ServeHTTP(w, r) })
}
func main() {
	a := http.NewServeMux()
	a.HandleFunc("/1", f)
	b := http.NewServeMux()
	b.HandleFunc("/2", f)
	b.HandleFunc("/routes", dump(a))
	http.Handle("/a/", logged(http.StripPrefix("/a", a)))
	http.Handle("/b/", http.StripPrefix("/b", logged(b)))
}
func dump(m *http.ServeMux) http.HandlerFunc { return func(w http.ResponseWriter, r *http.Request) {} }`);
    expect(urls({ "main.go": text })).toEqual(["* /a/1", "* /b/2", "* /b/routes"]);
  });

  it("finds the router behind a type's own ServeHTTP", () => {
    const text = chi(`type S struct { m *http.ServeMux }
func (s *S) ServeHTTP(w http.ResponseWriter, r *http.Request) { s.m.ServeHTTP(w, r) }
func New() *S { s := &S{m: http.NewServeMux()}; s.m.HandleFunc("/u", f); return s }
type C struct { r chi.Router }
func (c *C) ServeHTTP(w http.ResponseWriter, r *http.Request) { c.r.ServeHTTP(w, r) }
func NewC() *C { c := &C{r: chi.NewRouter()}; c.r.Get("/v", f); return c }
func main() {
	http.Handle("/api/", http.StripPrefix("/api", New()))
	r := chi.NewRouter()
	r.Mount("/chi", NewC())
}`);
    expect(urls({ "main.go": text })).toEqual(["* /api/u", "GET /chi/v"]);
  });

  it("does not repeat the prefix for a mux that a nested Chi router hands the whole path", () => {
    const text = chi(`func api() chi.Router {
	r := chi.NewRouter()
	d := http.NewServeMux()
	d.HandleFunc("/api/debug/vars", vars)
	r.Mount("/debug", d)
	return r
}
func main() { r := chi.NewRouter(); r.Mount("/api", api()) }`);
    expect(urls({ "main.go": text })).toEqual(["* /api/debug/vars"]);
  });

  it("follows the callback a function returns", () => {
    const text = chi(`func users(db *DB) func(chi.Router) { return func(r chi.Router) { r.Get("/", list) } }
func main() { r := chi.NewRouter(); r.Route("/users", users(db)) }`);
    expect(urls({ "main.go": text })).toEqual(["GET /users"]);
  });

  it("follows a loop over registration functions", () => {
    const text = chi(`func users(r chi.Router) { r.Get("/users", f) }
func posts(r chi.Router) { r.Get("/posts", f) }
func main() {
	r := chi.NewRouter()
	r.Route("/api", func(r chi.Router) {
		for _, register := range []func(chi.Router){users, posts} { register(r) }
	})
}`);
    expect(urls({ "main.go": text })).toEqual(["GET /api/users", "GET /api/posts"]);
  });

  it("takes a type's own methods before those of the router it embeds", () => {
    const text = gin(`type S struct { *gin.Engine }
func (s *S) api() *gin.RouterGroup { return s.Engine.Group("/api") }
func (s *S) GET(path string, h gin.HandlerFunc) { s.Engine.GET("/own"+path, h) }
func main() { s := &S{Engine: gin.New()}; s.api().POST("/y", f); s.GET("/x", f); s.PUT("/z", f) }`);
    expect(urls({ "main.go": text })).toEqual(["POST /api/y", "GET /own/x", "PUT /z"]);
  });

  it("finds the type a constructor returns as an interface", () => {
    const pkg = (name: string) => `package ${name}
import "github.com/gin-gonic/gin"
type Handler interface { Register(rg *gin.RouterGroup) }
type handler struct{}
func NewHandler() Handler { return &handler{} }
func (h *handler) Register(rg *gin.RouterGroup) { rg.GET("/${name}", h.list) }
`;
    const text = gin(
      `func main() {
	v1 := gin.New().Group("/v1")
	users.NewHandler().Register(v1.Group("/u"))
	h := orders.NewHandler()
	h.Register(v1.Group("/o"))
}`,
      "ex.com/shop/users",
      "ex.com/shop/orders",
    );
    expect(
      urls({ "main.go": text, "users/users.go": pkg("users"), "orders/orders.go": pkg("orders") }).toSorted(),
    ).toEqual(["GET /v1/o/orders", "GET /v1/u/users"]);
  });

  it("gives each loop over controllers its own", () => {
    const text = gin(`type C interface { Register(rg *gin.RouterGroup) }
func (u *Users) Register(rg *gin.RouterGroup) { rg.GET("/users", f) }
func (a *Admin) Register(rg *gin.RouterGroup) { rg.GET("/stats", f) }
type Users struct{}
type Admin struct{}
func main() {
	r := gin.New()
	for _, c := range []C{&Users{}} { c.Register(r.Group("/api")) }
	for _, c := range []C{&Admin{}} { c.Register(r.Group("/admin")) }
}`);
    expect(urls({ "main.go": text })).toEqual(["GET /api/users", "GET /admin/stats"]);
  });

  it("leaves out what a callback of an unknown type may be", () => {
    const text = chi(`func (u *Users) Routes(r chi.Router) { r.Get("/list", f) }
func (p *Posts) Routes(r chi.Router) { r.Get("/all", f) }
func (a *App) routes(r *chi.Mux) { r.Route("/users", a.deps.users.Routes); r.Route("/posts", a.deps.posts.Routes) }`);
    expect(urls({ "main.go": text })).toEqual([]);
  });

  it("leaves out a ServeMux from an unknown caller when one is behind StripPrefix", () => {
    const text = std(`func (u *Users) Register(mux *http.ServeMux) { mux.HandleFunc("/users", f) }
func (p *Posts) Register(mux *http.ServeMux) { mux.HandleFunc("/posts", f) }
func (a *App) routes() {
	api := http.NewServeMux()
	a.deps.users.Register(api)
	a.deps.posts.Register(api)
	http.Handle("/api/", http.StripPrefix("/api", api))
}`);
    expect(urls({ "main.go": text })).toEqual([]);
  });

  it("keeps the routes of a router that one of its handlers calls again", () => {
    const text = chi(`type S struct { router *chi.Mux }
func main() {
	r := chi.NewRouter()
	r.Get("/users", list)
	r.Post("/batch", func(w http.ResponseWriter, req *http.Request) { r.ServeHTTP(w, req) })
	s := &S{router: chi.NewRouter()}
	s.router.Get("/x", f)
	s.router.Post("/again", s.again)
}
func (s *S) again(w http.ResponseWriter, req *http.Request) { s.router.ServeHTTP(w, req) }`);
    expect(urls({ "main.go": text })).toEqual(["GET /users", "POST /batch", "GET /x", "POST /again"]);
  });

  it("reads a router field or package variable made from itself", () => {
    const text = gorilla(`type S struct { router *mux.Router }
var root = mux.NewRouter()
func (s *S) routes() {
	s.router = mux.NewRouter()
	s.router = s.router.PathPrefix("/api").Subrouter()
	s.router.HandleFunc("/users", list)
	root = root.PathPrefix("/v1").Subrouter()
	root.HandleFunc("/posts", list)
}`);
    expect(urls({ "main.go": text })).toEqual(["* /api/users", "* /v1/posts"]);
  });

  it("reads the routes a project's own wrapper registers, where it is called", () => {
    const text = gorilla(`type App struct { Router *mux.Router }
func (a *App) Get(path string, f http.HandlerFunc) { a.Router.HandleFunc(path, f).Methods("GET") }
func (a *App) routes() {
	a.Router = mux.NewRouter()
	a.Get("/projects", a.list)
	a.Get("/projects/{id}", a.show)
}`);
    expect(all({ "main.go": text }).map((r) => `${r.method} ${r.url} ${r.handler} ${r.line}`)).toEqual([
      "GET /projects list 11",
      "GET /projects/{id} show 12",
    ]);
  });

  it("reads the paths a generic helper is given, at the call that gives them", () => {
    const text = std(`func register[T any](mux *http.ServeMux, value T, paths ...string) {
	for _, path := range paths {
		mux.Handle("GET "+path, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}))
	}
}

func registerDomain(mux *http.ServeMux) {
	const prefix = "/api/items"
	register(mux, 1, prefix, prefix+"/{id}")
	register[int](mux, 2)
	register(mux, 3, paths...)
	register(mux, 4, os.Args...)
	register(mux, 5, "/known", os.Getenv("ROUTE"))
}

var paths = []string{"/a", "/b"}

func main() {
	mux := http.NewServeMux()
	registerDomain(mux)
}`);
    const found = all({ "main.go": text });
    expect(found.map((r) => `${r.method} ${r.url} ${text.split("\n")[r.line]!.trim()}`)).toEqual([
      'GET /api/items register(mux, 1, prefix, prefix+"/{id}")',
      'GET /api/items/{id} register(mux, 1, prefix, prefix+"/{id}")',
      "GET /a register(mux, 3, paths...)",
      "GET /b register(mux, 3, paths...)",
      'GET /known register(mux, 5, "/known", os.Getenv("ROUTE"))',
    ]);
  });

  it("follows a path through several wrappers", () => {
    const text = std(`func handle(mux *http.ServeMux, method, path string, h http.HandlerFunc) {
	mux.HandleFunc(method+" "+path, h)
}

func resource(mux *http.ServeMux, path string, list, get http.HandlerFunc) {
	handle(mux, "GET", path, list)
	handle(mux, "GET", path+"/{id}", get)
	handle(mux, "GET", "/health", health)
}

func again(mux *http.ServeMux, path string) { again(mux, path+"/x"); resource(mux, path, nil, nil) }

func main() {
	mux := http.NewServeMux()
	resource(mux, "/users", listUsers, getUser)
	resource(mux, "/posts", listPosts, getPost)
}`);
    const found = all({ "main.go": text });
    expect(found.map((r) => `${r.url} ${r.handler} ${text.split("\n")[r.line]!.trim().slice(0, 23)}`)).toEqual([
      '/health health handle(mux, "GET", "/he',
      '/users listUsers resource(mux, "/users",',
      '/users/{id} getUser resource(mux, "/users",',
      '/posts listPosts resource(mux, "/posts",',
      '/posts/{id} getPost resource(mux, "/posts",',
    ]);
  });

  it("goes through each item of a list, the same one wherever it is used", () => {
    const text = gin(`func main() {
	r := gin.New()
	for _, name := range []string{"users", "posts"} {
		for _, method := range []string{"GET", "POST"} {
			r.Handle(method, "/"+name+"/by-"+name, h)
		}
	}
	for i := range []string{"/index"} {
		r.GET(i, h)
	}
	some := []string{"/x"}
	some = append(some, os.Args...)
	for _, path := range some {
		r.GET(path, h)
	}
}`);
    expect(urls({ "main.go": text })).toEqual([
      "GET /users/by-users",
      "GET /posts/by-posts",
      "POST /users/by-users",
      "POST /posts/by-posts",
    ]);
  });

  it("reads a prefix passed as an argument", () => {
    const text = gin(`func register(r *gin.Engine, prefix string) { r.Group(prefix).GET("/users", list) }
func main() { r := gin.New(); register(r, "/api"); register(r, os.Getenv("PREFIX")) }`);
    expect(all({ "main.go": text }).map((r) => `${r.method} ${r.url} ${r.line}`)).toEqual(["GET /api/users 6"]);
  });

  it("prefers a folder's own name over what a versioned import may be called", () => {
    const text = gin(
      `func main() { r := gin.New(); v1.Register(r.Group("/v1")); users.Register(r.Group("/now")) }`,
      "ex.com/shop/internal/users/v1",
      "ex.com/shop/users",
    );
    const pkg = (name: string, path: string) =>
      `package ${name}
import "github.com/gin-gonic/gin"
func Register(g *gin.RouterGroup) { g.GET("${path}", f) }
`;
    expect(
      urls({ "main.go": text, "internal/users/v1/a.go": pkg("v1", "/old"), "users/a.go": pkg("users", "/new") }),
    ).toEqual(["GET /v1/old", "GET /now/new"]);
  });

  it("reads a file that only makes subrouters", () => {
    expect(mentionsGoRoutes("package a\nfunc (s *S) f() { u.Register(s.r.PathPrefix(p).Subrouter()) }\n")).toBe(true);
  });
});

describe("packages", () => {
  const register = (path: string) =>
    `package x\nimport "github.com/gin-gonic/gin"\nfunc Register(r *gin.RouterGroup) { r.GET("${path}", f) }`;

  it("finds an imported package by go.mod, not by a folder of the same name", () => {
    const files = {
      "go.mod": "module ex.com/shop\n\ngo 1.25\n",
      "users/r.go": register("/a"),
      "admin/users/r.go": register("/b"),
      "handlers/r.go": register("/c"),
    };
    const main = gin(
      `func main() { r := gin.New(); users.Register(r.Group("/u")); handlers.Register(r.Group("/h")) }`,
      "ex.com/shop/users",
      "github.com/x/handlers",
    );
    expect(urls({ ...files, "admin/main.go": main })).toEqual(["GET /u/a"]);
  });

  it("knows packages in version folders and in folders a Go name can't have", () => {
    const main = gin(
      `func main() { r := gin.New(); v1.Register(r.Group("/v1")); v2.Register(r.Group("/v2")); userapi.Register(r.Group("/u")) }`,
      "ex.com/shop/api/v1",
      "ex.com/shop/api/v2",
      "ex.com/shop/user-api",
    );
    const files = {
      "main.go": main,
      "api/v1/r.go": register("/a"),
      "api/v2/r.go": register("/b"),
      "user-api/r.go": register("/c"),
    };
    expect(urls(files)).toEqual(["GET /v1/a", "GET /v2/b", "GET /u/c"]);
  });

  it("reads the constants of a file without routes", () => {
    const paths = `package main\nconst (\n\tapi = "/api"\n\tUsersPath = api + "/users"\n)\n`;
    expect(mentionsGoRoutes(paths)).toBe(true);
    const main = gin(`func main() { r := gin.New(); r.GET(UsersPath, list) }`);
    expect(urls({ "main.go": main, "paths.go": paths })).toEqual(["GET /api/users"]);
  });
});

describe("what is left out", () => {
  it("has no route whose path, method or prefix is only known at runtime", () => {
    const text = gin(`func main() {
	r := gin.New()
	r.GET(path(), f)
	r.GET("/"+name, f)
	r.Handle(method, "/x", f)
	r.Group(cfg.Prefix).GET("/y", f)
	for _, route := range routes { r.GET(route.Path, f) }
}
func register(rg *gin.RouterGroup) { rg.GET("/uncalled", f) }`);
    expect(urls({ "main.go": text })).toEqual([]);
  });

  it("does not guess between same-named methods of receivers it knows nothing about", () => {
    const text = gin(`type A struct{}
type B struct{}
func (A) Register(rg *gin.RouterGroup) { rg.GET("/a", f) }
func (B) Register(rg *gin.RouterGroup) { rg.GET("/b", f) }
func main() { r := gin.New(); deps.a.Register(r.Group("/x")); deps.b.Register(r.Group("/y")) }`);
    expect(urls({ "main.go": text })).toEqual([]);
  });

  it("has no route of a router mounted where nothing tells which one it is", () => {
    const text = chi(`type Users struct{}
type Posts struct{}
func (Users) Routes() chi.Router { r := chi.NewRouter(); r.Get("/{id}", f); return r }
func (Posts) Routes() chi.Router { r := chi.NewRouter(); r.Get("/all", f); return r }
func (a *App) routes() {
	r := chi.NewRouter()
	r.Mount("/users", a.deps.users.Routes())
	r.Mount("/posts", a.deps.posts.Routes())
}`);
    expect(urls({ "routes.go": text })).toEqual([]);
  });

  it("has no route of a function passed on as a value", () => {
    const text = chi(`func versioned(r chi.Router, fn func(chi.Router)) { r.Route("/v1", fn) }
func users(r chi.Router) { r.Get("/users", list) }
func main() { versioned(chi.NewRouter(), users) }`);
    expect(urls({ "main.go": text })).toEqual([]);
  });

  it("ignores the same method names on anything else", () => {
    const text = chi(`func main() {
	resp := client.Get("/users", nil)
	r.Header.Get("X-Id")
	cache.Delete("/users", 1)
}`);
    expect(urls({ "main.go": text })).toEqual([]);
  });

  it("reads a long chain of optional middleware in reasonable time", () => {
    const wrap = Array.from({ length: 60 }, (_, i) => `\tif c${i} { h = wrap${i}(h); r = r.With(m${i}) }\n`).join("");
    const text = chi(`func main() {
	var r chi.Router = chi.NewRouter()
	var h http.Handler = api()
${wrap}	r.Get("/x", f)
	http.Handle("/api/", http.StripPrefix("/api", h))
}
func api() http.Handler { m := http.NewServeMux(); m.HandleFunc("/y", f); return m }`);
    expect(urls({ "main.go": text })).toEqual(["GET /x", "* /api/y"]);
  });

  it("ends on values defined by themselves", () => {
    const text = gin(`var log = newLog()
var r = r.Group("/r")
func newLog() *Log { return log.With("a") }
func again(g *gin.RouterGroup) { g.GET("/x", f); again(g.Group("/y")) }
func main() { log = log.With("b"); log.GET("/z", f); r.GET("/w", f); again(gin.New().Group("/g")) }`);
    expect(urls({ "main.go": text })).toContain("GET /g/x");
  });
});

describe("source", () => {
  it("places a route on its own line of a chain, after code the grammar has no rule for", () => {
    const text = gin(`func main() {
	r := gin.New()
	r.UseRawPath = true
	for range ticks { tick() }
	r.
		GET("/a", f).
		POST("/b", f)
}`);
    const lines = text.split("\n");
    expect(all({ "main.go": text }).map((r) => lines[r.line]!.slice(r.col, r.col + 9))).toEqual([
      'GET("/a",',
      'POST("/b"',
    ]);
  });

  it("reads a file with a byte order mark", () => {
    const text = `\uFEFF${gin(`func main() { gin.New().GET("/x", f) }`)}`;
    expect(urls({ "main.go": text })).toEqual(["GET /x"]);
  });

  it("knows an import by its alias and package name, and a local variable that hides it", () => {
    const aliased = go(['web "github.com/gin-gonic/gin"'], `func main() { r := web.New(); r.GET("/alias", f) }`);
    const hidden = gorilla(`func main() { mux := http.NewServeMux(); mux.HandleFunc("GET /hidden", f) }`);
    expect(urls({ "a/main.go": aliased, "b/main.go": hidden })).toEqual(["GET /alias", "GET /hidden"]);
  });

  it("picks files that register a route without importing a router", () => {
    expect(mentionsGoRoutes('func (s *server) routes() { s.router.Get("/users", s.users()) }')).toBe(true);
    expect(mentionsGoRoutes('func id(r *http.Request) string { return r.Header.Get("X-Id") }')).toBe(false);
  });
});
