import { describe, expect, it } from "vitest";
import { Constants } from "../spring/endpoints";
import { hostFromConfig, parseYaml, renderRequest } from "../spring/request";
import { parseSource } from "../spring/source";
import { micronautControllersIn, micronautRoutes, readUriTemplate } from "./routes";

const IMPORT = "import io.micronaut.http.annotation.*;\n";

function sources(files: Record<string, string>) {
  return Object.entries(files).map(([path, text]) => ({
    path,
    rel: path,
    module: "",
    isTest: false,
    text,
    file: parseSource(text),
  }));
}
const list = (files: Record<string, string>) =>
  micronautRoutes(sources(files)).map((r) => `${r.method} ${r.url} ${r.controller}.${r.methodName}`);
const inClass = (body: string, controller = '@Controller("/users")') =>
  list({ "A.java": `${IMPORT}${controller} class A {\n${body}\n}` });

describe("readUriTemplate", () => {
  it.each([
    ["/{id:[0-9]+}/{+path}", "/{id}/{path}", ["id", "path"], []],
    ["{/a,b}{.ext}", "/{a}/{b}.{ext}", ["a", "b", "ext"], []],
    ["/list{?q,max*}{&sort}{#part}", "/list", [], ["q", "max", "sort"]],
    ["/${api.version}/x", "/${api.version}/x", [], []],
    ["/open{id", "/open{id", [], []],
  ])("reads %s", (raw, path, variables, query) => {
    expect(readUriTemplate(raw)).toEqual({ path, variables, query });
  });
});

describe("micronautRoutes", () => {
  it("reads every HTTP method, with and without a path", () => {
    expect(
      inClass(`@Get String all() {}
        @Post("/") String save() {}
        @Put("{id}") String put(String id) {}
        @Delete(uri = "/{id}") void del(String id) {}
        @Patch(value = "/{id}") void patch(String id) {}
        @Head("/h") void head() {}
        @Options("/o") void options() {}
        @Trace("/t") void trace() {}
        @CustomHttpMethod(method = "LOCK", value = "/l") void lock() {}
        @Error void failed() {}
        void helper() {}`),
    ).toEqual([
      "GET /users A.all",
      "POST /users A.save",
      "PUT /users/{id} A.put",
      "DELETE /users/{id} A.del",
      "PATCH /users/{id} A.patch",
      "HEAD /users/h A.head",
      "OPTIONS /users/o A.options",
      "TRACE /users/t A.trace",
      "LOCK /users/l A.lock",
    ]);
  });

  it("takes all of uris, the method's name for an empty path and the first of two mappings", () => {
    expect(
      inClass(`@Get(uris = {"/a", "/b"}) void many() {}
        @Get(value = "/v", uris = {"/w"}) void both() {}
        @Get("") void newOnes() {}
        @Get("/first") @Post("/second") void two() {}`),
    ).toEqual([
      "GET /users/a A.many",
      "GET /users/b A.many",
      "GET /users/w A.both",
      "GET /users/v A.both",
      "GET /users/new-ones A.newOnes",
      "GET /users/first A.two",
    ]);
  });

  it("resolves constants and placeholder defaults, and leaves out paths it can't read", () => {
    const files = {
      "A.java": `${IMPORT}@Controller(A.ROOT + "/a") class A { static final String ROOT = "/api"; @Get("/x") void x() {} @Get(Other.PATH) void unknown() {} }`,
      "B.java": `${IMPORT}@Controller("\${b.path:/b}") class B { @Get void x() {} }`,
      "C.java": `${IMPORT}@Controller(Other.PATH) class C { @Get void x() {} }`,
    };
    expect(list(files)).toEqual(["GET /api/a/x A.x", "GET /b B.x"]);
    const other = new Constants(parseSource(`class Other { static final String PATH = "/other"; }`));
    expect(micronautRoutes(sources(files), () => (_, name) => other.named(name)).map((r) => r.url)).toEqual([
      "/api/a/x",
      "/api/a/other",
      "/b",
      "/other",
    ]);
  });

  it("inherits mappings from interfaces and base classes in other files", () => {
    const files = {
      "Ops.java": `package a; ${IMPORT}public interface Ops { @Get("/list") String list(); @Get("/d") default String d() { return ""; } @Get("/abstract") String missing(); }`,
      "Base.java": `package a; ${IMPORT}public abstract class Base { @Get("/base") public String base() {} @Get("/old") public String moved() {} }`,
      "Items.java": `package b; ${IMPORT}import a.*; @Controller("/items") class Items extends Base implements Ops { public String list() {} @Get("/new") public String moved() {} }`,
    };
    expect(list(files)).toEqual([
      "GET /items/list Items.list",
      "GET /items/new Items.moved",
      "GET /items/base Items.base",
      "GET /items/d Items.d",
    ]);
    // A base class shows its handlers under each controller's path.
    files["Items.java"] += `\n@Controller("/more") class More extends Base {}`;
    const [base] = micronautControllersIn("Base.java", sources(files));
    expect(base!.endpoints.map((e) => e.paths)).toEqual([["/items/base", "/more/base"], ["/more/old"]]);
  });

  it("reads Kotlin", () => {
    expect(
      list({
        "K.kt": `import io.micronaut.http.annotation.Controller\nimport io.micronaut.http.annotation.Get\n@Controller("/k")\nclass K(private val s: S) {\n  @Get(uris = ["/a", "/b/{id}"])\n  suspend fun one(id: Long?) = s.one(id)\n}`,
      }),
    ).toEqual(["GET /k/a K.one", "GET /k/b/{id} K.one"]);
  });

  it("ignores clients and other libraries' annotations of the same names", () => {
    expect(
      list({
        "Client.java": `${IMPORT}import io.micronaut.http.client.annotation.Client;\n@Client("/x") interface C { @Get("/y") String y(); }`,
        "Spring.java": `import org.springframework.stereotype.Controller;\nimport io.micronaut.http.annotation.*;\n@Controller("/s") class S { @Get("/y") String y() {} }`,
        "Retrofit.java": `import io.micronaut.http.annotation.Controller;\nimport other.Get;\n@Controller class R { @Get("/y") String y() {} }`,
      }),
    ).toEqual([]);
  });
});

describe("micronautControllersIn", () => {
  const text = `${IMPORT}import io.micronaut.http.MediaType;
@Controller("/users")
@Produces(MediaType.TEXT_PLAIN)
class Users {
  @Get("/{id}{?max}")
  String one(String id, int max, @QueryValue(value = "sort_by", defaultValue = "name") String sort, @QueryValue String id2, @Header String xTraceId, @Header("X-Key") String key) {}
  @Post(consumes = MediaType.APPLICATION_XML, produces = "text/csv")
  String save(@Body User user) {}
  @Put(uris = {"/a" + "b", "/c"}, processes = "text/html")
  String part(@Body("name") String name) {}
}`;
  const [users] = micronautControllersIn("U.java", sources({ "U.java": text }));

  it("reads parameters and media types into the generated request", () => {
    const [one, save, part] = users!.endpoints;
    expect(renderRequest(one!, { host: "http://h" })).toBe(
      "### Users.one\nGET http://h/users/{{id}}?max={{max}}&sort_by=name&id2={{id2}}\nAccept: text/plain\nx-trace-id: {{x-trace-id}}\nX-Key: {{X-Key}}\n",
    );
    expect(save).toMatchObject({ bodyType: "User", consumes: "application/xml", produces: "text/csv" });
    expect(part).toMatchObject({ bodyType: null, consumes: "text/html", produces: "text/html" });
  });

  it("points at each path's string literal", () => {
    const at = (needle: string) => text.indexOf(needle);
    expect(users!.urls).toEqual([at('"/users"')]);
    expect(users!.endpoints.map((e) => e.urls)).toEqual([[at('"/{id}')], [], [at('"/a"'), at('"/c"')]]);
  });
});

describe("inherited declarations", () => {
  const read = (path: string, files: Record<string, string>) =>
    micronautControllersIn(path, sources(files)).flatMap((c) => c.endpoints);

  it("takes annotations of the overriding method first", () => {
    const [save, typed] = read("C.java", {
      "Ops.java": `${IMPORT}interface Ops { @Post("/save") String save(User u, @Header("X-A") String a); @Get(value = "/typed", produces = "text/csv") String typed(); }`,
      "C.java": `${IMPORT}@Controller("/c") class C implements Ops {
        @Consumes(MediaType.APPLICATION_XML) public String save(@Body User u, String a) {}
        @Produces("text/html") public String typed() {}
      }`,
    });
    expect(save).toMatchObject({
      consumes: "application/xml",
      bodyType: "User",
      headers: [{ name: "X-A", value: "{{X-A}}" }],
    });
    expect(typed!.produces).toBe("text/html");
  });

  it("takes media types of the class a method comes from", () => {
    const base = `${IMPORT}@Produces("text/plain") abstract class Base { @Get("/ping") String ping() {} }`;
    const files = {
      "Base.java": base,
      "A.java": `${IMPORT}@Controller("/a") class A extends Base { @Get String own() {} }`,
    };
    expect(read("A.java", files).map((e) => e.produces)).toEqual(["text/plain"]);
    files["A.java"] = files["A.java"].replace('"/a"', 'value = "/a", produces = "text/html"');
    expect(read("A.java", files).map((e) => e.produces)).toEqual(["text/html"]);
    expect(read("Base.java", files).map((e) => e.produces)).toEqual(["text/plain"]);
  });

  it("tells overloads from overrides, also of a type variable", () => {
    expect(
      list({
        "A.java": `${IMPORT}
          class Base { @Get("/by-name/{name}") String find(String name) {} @Get("/n") String n(int a) {} }
          @Controller("/a") class A extends Base { @Get("/by-id/{id}") String find(Long id) {} String n(Integer a) {} }
          abstract class Crud<ID> { @Get("/{id}") abstract String one(ID id); @Get("/old") String old(ID id) {} }
          @Controller("/b") class B extends Crud<Long> { String one(Long id) {} @Get("/new") String old(Long id) {} }`,
      }),
    ).toEqual([
      "GET /a/by-id/{id} A.find",
      "GET /a/n A.n",
      "GET /a/by-name/{name} A.find",
      "GET /b/{id} B.one",
      "GET /b/new B.old",
    ]);
  });

  it("tells type variables from classes by the declaration", () => {
    expect(
      list({
        "A.java": `${IMPORT}
          class Base { @Get("/id/{id}") String find(UUID id) {} }
          @Controller("/a") class A extends Base { @Get("/name/{name}") String find(String name) {} }
          interface Crud<Entity extends Item<Key>, Key> { @Get("/{id}") String one(Key id); }
          @Controller("/b") class B implements Crud<User, Long> { public String one(Long id) {} }`,
        "K.kt": `${IMPORT}interface Ops<in Id> { @Get("/{id}") fun one(id: Id): String }\n@Controller("/k") class K : Ops<Long> { override fun one(id: Long): String = "" }`,
      }),
    ).toEqual(["GET /a/name/{name} A.find", "GET /a/id/{id} A.find", "GET /b/{id} B.one", "GET /k/{id} K.one"]);
  });

  it("prefers base classes to interfaces and an interface to the ones it extends", () => {
    expect(
      list({
        "A.java": `${IMPORT}
          interface Ops { @Get("/o") default String all() {} }
          class Base { @Get("/b") public String all() {} }
          class Mid extends Base {}
          @Controller("/a") class A extends Mid implements Ops {}
          interface V1 { @Get("/v1") String x(); }
          interface V2 extends V1 { @Get("/v2") String x(); }
          @Controller("/d") class D implements V1, V2 { public String x() {} }`,
      }),
    ).toEqual(["GET /a/b A.all", "GET /d/v2 D.x"]);
  });

  it("doesn't map a base class's method by an interface only the controller implements", () => {
    const files = {
      "A.java": `${IMPORT}interface Ops { @Get("/l") String l(); }\nclass Base { public String l() {} }\n@Controller("/a") class A extends Base implements Ops {}`,
    };
    expect(list(files)).toEqual([]);
  });

  it("puts a controller's own path before those of controllers that extend it", () => {
    const [x] = read("Users.java", {
      "Admin.java": `${IMPORT}@Controller("/admin") class Admin extends Users {}`,
      "Users.java": `${IMPORT}@Controller("/users") class Users { @Get("/x") String x() {} }`,
    });
    expect(x!.paths).toEqual(["/users/x", "/admin/x"]);
  });

  it("leaves out an abstract controller", () => {
    expect(
      list({
        "A.java": `${IMPORT}@Controller("/abs") abstract class Abs { @Get("/x") String x() {} }\n@Controller("/a") class A extends Abs {}`,
      }),
    ).toEqual(["GET /a/x A.x"]);
  });
});

describe("Micronaut's constants", () => {
  it.each([
    ["import io.micronaut.http.*;", "MediaType.APPLICATION_YAML", "HttpHeaders.ACCEPT_LANGUAGE"],
    [
      "import static io.micronaut.http.MediaType.*;\nimport static io.micronaut.http.HttpHeaders.ACCEPT_LANGUAGE;",
      "APPLICATION_YAML",
      "ACCEPT_LANGUAGE",
    ],
  ])("are read with %s", (imports, type, header) => {
    const text = `${imports}\n${IMPORT}@Controller class A { @Get(produces = ${type}) String x(@Header(${header}) String lang) {} }`;
    expect(micronautControllersIn("A.java", sources({ "A.java": text }))[0]!.endpoints[0]).toMatchObject({
      produces: "application/x-yaml",
      headers: [{ name: "Accept-Language", value: "{{Accept-Language}}" }],
    });
  });
});

describe("hostFromConfig", () => {
  it("reads Micronaut's port, context path and TLS", () => {
    const host = (yaml: string) => hostFromConfig([parseYaml(yaml)]);
    expect(host("micronaut:\n  server:\n    port: 8085\n    context-path: /shop\n")).toBe("http://localhost:8085/shop");
    expect(host("micronaut:\n  server:\n    port: -1\n")).toBe("http://localhost:8080");
    expect(host("micronaut:\n  server:\n    port: 8085\n    ssl:\n      enabled: true\n")).toBe(
      "https://localhost:8443",
    );
    expect(host("micronaut:\n  ssl:\n    enabled: true\n    port: 9443\n")).toBe("https://localhost:9443");
    expect(host("micronaut:\n  server:\n    port: 8085\n    ssl:\n      enabled: false\n")).toBe(
      "http://localhost:8085",
    );
  });
});
