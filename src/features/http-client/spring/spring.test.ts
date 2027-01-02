import { describe, expect, it } from "vitest";
import { controllersOf, mappedInterfaces, springAt, springControllers, type Endpoint } from "./endpoints";
import {
  appendRequests,
  bodyLookup,
  findHost,
  hostFromConfig,
  parseProperties,
  parseYaml,
  renderRequest,
  skeleton,
  type SourceReader,
} from "./request";
import { parseSource } from "./source";

const JAVA = `package com.example.demo.web;

import com.example.demo.dto.CreateUser;
import org.springframework.http.MediaType;
import org.springframework.web.bind.annotation.*;

/** Users { not a brace } */
@RestController
@RequestMapping(UserController.BASE + "/users")
public class UserController {
    static final String BASE = "/api";
    private static final String BY_ID = "/{id}";
    private final UserService service;

    public UserController(UserService service) { this.service = service; }

    @GetMapping
    public List<User> list(@RequestParam(defaultValue = "0") int page, @RequestParam("q") String query,
                           @RequestParam Map<String, String> all) {
        return service.list(); // "}" in a comment
    }

    @GetMapping(BY_ID)
    public User get(@PathVariable Long id, @RequestHeader("X-Trace") String trace) {
        if (id == null) { throw new IllegalArgumentException("{"); }
        return service.get(id);
    }

    @PostMapping(value = {"", "/new"}, consumes = MediaType.APPLICATION_JSON_VALUE, produces = "application/json")
    public User create(@Valid @RequestBody CreateUser body) { return service.create(body); }

    @RequestMapping(path = "/{id:\\\\d+}/avatar", method = RequestMethod.PUT)
    public void avatar(@PathVariable("id") long id, @RequestBody byte[] data) {}

    @DeleteMapping(path = BY_ID, params = "force=true", headers = "X-Api=1")
    public void delete(@PathVariable Long id) {}

    @org.springframework.web.bind.annotation.PatchMapping("/{id}/name")
    public void rename(@PathVariable Long id, @RequestBody Rename rename) {}

    public void helper() {}

    record Rename(String name, boolean notify) {}
}
`;

const KOTLIN = `package com.example.demo.web

import org.springframework.web.bind.annotation.*

const val API = "/api/v2"

@RestController
@RequestMapping(API)
class OrderController(private val service: OrderService) {
    companion object {
        const val ORDERS = "/orders"
    }

    @GetMapping("\${ORDERS}/{id}", ORDERS + "/by-id/{id}")
    fun get(@PathVariable id: Long): Order = service.get(id)

    @PostMapping(ORDERS)
    suspend fun create(@RequestBody order: NewOrder, @RequestParam(required = false) dryRun: Boolean?): Order {
        return service.create(order)
    }

    @RequestMapping(value = [ORDERS + "/search"], method = [RequestMethod.POST, RequestMethod.GET])
    fun search(@RequestParam("q") query: String) = service.search(query)
}

data class NewOrder(val item: String, val quantity: Int, val tags: List<String> = emptyList())
`;

function byMethod(endpoints: Endpoint[], name: string): Endpoint {
  const e = endpoints.find((x) => x.methodName === name);
  if (!e) throw new Error(`no endpoint ${name}`);
  return e;
}

describe("Spring mappings (Java)", () => {
  const [ctrl] = springControllers(JAVA);
  const eps = ctrl!.endpoints;

  it("finds the controller and its mapped methods only", () => {
    expect(ctrl!.name).toBe("UserController");
    expect(eps.map((e) => e.methodName)).toEqual(["list", "get", "create", "avatar", "delete", "rename"]);
    expect(JAVA.slice(byMethod(eps, "get").offset).startsWith("get(")).toBe(true);
    expect(JAVA.slice(ctrl!.offset).startsWith("UserController {")).toBe(true);
  });

  it("preserves explicit trailing slashes on Spring request mappings", () => {
    const [items, docs] = springControllers(`
@RestController
@RequestMapping("/api")
class ItemController {
    @GetMapping("items/") String list() { return ""; }
    @GetMapping("/") String root() { return ""; }
    @GetMapping String index() { return ""; }
    @GetMapping("items") String plain() { return ""; }
}
@RestController
@RequestMapping("/docs/")
class DocsController {
    @GetMapping String docs() { return ""; }
}`);
    expect(items!.endpoints.map((e) => e.paths[0])).toEqual(["/api/items/", "/api/", "/api", "/api/items"]);
    expect(docs!.paths).toEqual(["/docs/"]);
    expect(docs!.endpoints[0]!.paths).toEqual(["/docs/"]);
    expect(renderRequest(byMethod(items!.endpoints, "list"), { host: "http://localhost" })).toContain(
      "GET http://localhost/api/items/\n",
    );
  });

  it("combines class and method paths, resolving constants of the file", () => {
    expect(byMethod(eps, "list").paths).toEqual(["/api/users"]);
    expect(byMethod(eps, "get").paths).toEqual(["/api/users/{id}"]);
    expect(byMethod(eps, "create").paths).toEqual(["/api/users", "/api/users/new"]);
    expect(byMethod(eps, "rename").paths).toEqual(["/api/users/{id}/name"]);
  });

  it("resolves repeated constants in a mapping without following cycles", () => {
    const [controller] = springControllers(`
@RestController
class Users {
    static final String SEP = "/";
    static final String ROOT = SEP + "users";
    static final String CYCLE = Users.CYCLE;

    @GetMapping(ROOT + SEP + "me") String profile() { return ""; }
    @GetMapping(CYCLE) String cyclic() { return ""; }
}`);
    expect(byMethod(controller!.endpoints, "profile").paths).toEqual(["/users/me"]);
    expect(byMethod(controller!.endpoints, "cyclic").paths).toEqual(["/"]);
  });

  it("reads HTTP methods from shortcuts and RequestMapping#method", () => {
    expect(eps.map((e) => e.httpMethod)).toEqual(["GET", "GET", "POST", "PUT", "DELETE", "PATCH"]);
  });

  it("reads request parameters, headers, bodies, consumes and produces", () => {
    expect(byMethod(eps, "list").query).toEqual([
      { name: "page", value: "0" },
      { name: "q", value: null },
    ]);
    expect(byMethod(eps, "get").headers).toEqual([{ name: "X-Trace", value: "{{X-Trace}}" }]);
    const create = byMethod(eps, "create");
    expect(create).toMatchObject({
      bodyType: "CreateUser",
      consumes: "application/json",
      produces: "application/json",
    });
    expect(byMethod(eps, "delete")).toMatchObject({
      query: [{ name: "force", value: "true" }],
      headers: [{ name: "X-Api", value: "1" }],
    });
  });

  it("renders named Map request parameters but skips maps that collect all values", () => {
    const [controller] = springControllers(`@RestController
class SearchController {
    @GetMapping("/search")
    String search(@RequestParam("filter") Map<String, String> filters,
                  @RequestParam(name = "sort", defaultValue = "id:asc") java.util.Map<String, String> order,
                  @RequestParam Map<String, String> all,
                  @RequestHeader Map<String, String> headers) { return ""; }
}`);
    expect(renderRequest(controller!.endpoints[0]!, { host: "http://localhost:8080" })).toBe(
      "### SearchController.search\nGET http://localhost:8080/search?filter={{filter}}&sort=id%3Aasc\n",
    );
  });

  it("skips fully qualified Spring map collectors but keeps named parameters", () => {
    const [controller] = springControllers(`@RestController
class SearchController {
    @GetMapping("/search")
    String search(@RequestParam org.springframework.util.MultiValueMap<String, String> params,
                  @RequestHeader org.springframework.http.HttpHeaders headers,
                  @RequestHeader org.springframework.util.LinkedMultiValueMap<String, String> values,
                  @RequestParam("filter") org.springframework.util.MultiValueMap<String, String> filter) { return ""; }
}`);
    expect(renderRequest(controller!.endpoints[0]!, { host: "http://localhost:8080" })).toBe(
      "### SearchController.search\nGET http://localhost:8080/search?filter={{filter}}\n",
    );
  });

  it("encodes literal query parameters without escaping request variables", () => {
    const [controller] = springControllers(`@RestController
class SearchController {
    @GetMapping(path = "/search", params = "tag=R&D")
    String search(@RequestParam(name = "lang+id", defaultValue = "C++ #1") String lang,
                  @RequestParam("q") String q) { return ""; }
}`);
    expect(renderRequest(controller!.endpoints[0]!, { host: "http://localhost:8080" })).toBe(
      "### SearchController.search\nGET http://localhost:8080/search?lang%2Bid=C%2B%2B%20%231&q={{q}}&tag=R%26D\n",
    );
  });

  it("keeps DTO properties whose names are inherited from Object.prototype", () => {
    const file = parseSource(`record Payload(String constructor, Details details) {}
class Details {
  public int valueOf;
  public boolean __proto__;
}`);
    const body = skeleton("Payload", (name) => file.classes.find((c) => c.name === name) ?? null);
    expect(JSON.stringify(body)).toBe('{"constructor":"","details":{"valueOf":0,"__proto__":false}}');
  });

  it("renders requests with path variables, query and JSON body", () => {
    const host = "http://localhost:8080";
    expect(renderRequest(byMethod(eps, "list"), { host })).toBe(
      "### UserController.list\nGET http://localhost:8080/api/users?page=0&q={{q}}\n",
    );
    expect(renderRequest(byMethod(eps, "get"), { host })).toBe(
      "### UserController.get\nGET http://localhost:8080/api/users/{{id}}\nX-Trace: {{X-Trace}}\n",
    );
    expect(renderRequest(byMethod(eps, "avatar"), { host })).toBe(
      "### UserController.avatar\nPUT http://localhost:8080/api/users/{{id}}/avatar\nContent-Type: application/json\n\n{}\n",
    );
    const file = parseSource(JAVA);
    const lookup = (n: string) => file.classes.flatMap((c) => c.classes).find((c) => c.name === n) ?? null;
    const rename = byMethod(eps, "rename");
    expect(renderRequest(rename, { host, body: skeleton(rename.bodyType!, lookup) })).toBe(
      [
        "### UserController.rename",
        "PATCH http://localhost:8080/api/users/{{id}}/name",
        "Content-Type: application/json",
        "",
        "{",
        '  "name": "",',
        '  "notify": false',
        "}",
        "",
      ].join("\n"),
    );
    expect(renderRequest(byMethod(eps, "create"), { host, path: "/api/users/new" })).toBe(
      [
        "### UserController.create",
        "POST http://localhost:8080/api/users/new",
        "Accept: application/json",
        "Content-Type: application/json",
        "",
        "{}",
        "",
      ].join("\n"),
    );
  });
});

describe("Spring mappings (Kotlin)", () => {
  const [ctrl] = springControllers(KOTLIN);
  const eps = ctrl!.endpoints;

  it("finds mappings with companion and top-level constants, arrays and suspend functions", () => {
    expect(ctrl!.name).toBe("OrderController");
    expect(eps.map((e) => [e.methodName, e.httpMethod, e.paths])).toEqual([
      ["get", "GET", ["/api/v2/orders/{id}", "/api/v2/orders/by-id/{id}"]],
      ["create", "POST", ["/api/v2/orders"]],
      ["search", "POST", ["/api/v2/orders/search"]],
    ]);
    expect(byMethod(eps, "create")).toMatchObject({ bodyType: "NewOrder", query: [{ name: "dryRun", value: null }] });
    expect(byMethod(eps, "search").query).toEqual([{ name: "q", value: null }]);
  });

  it("builds the body from a data class of the file", async () => {
    const file = parseSource(KOTLIN);
    const lookup = await bodyLookup("/p/src/main/kotlin/com/example/demo/web/OrderController.kt", file, eps, {
      read: async () => null,
    });
    expect(skeleton("NewOrder", lookup)).toEqual({ item: "", quantity: 0, tags: [] });
  });
});

describe("mapping conditions", () => {
  it("omits bound parameters and headers that the mapping requires to be absent", () => {
    const [controller] = springControllers(`
@RestController
@RequestMapping(params = "!debug")
class ItemController {
    @GetMapping(path = "/items", headers = "!X-Legacy")
    String list(@RequestParam(name = "debug", defaultValue = "false") boolean debug,
                @RequestParam(name = "page", defaultValue = "1") int page,
                @RequestHeader(name = "x-legacy", required = false) String legacy,
                @RequestHeader(name = "X-Mode", defaultValue = "brief") String mode) { return ""; }
}`);
    expect(renderRequest(controller!.endpoints[0]!, { host: "http://localhost" })).toBe(
      "### ItemController.list\nGET http://localhost/items?page=1\nX-Mode: brief\n",
    );
  });

  it("omits defaults excluded by a mapping before Spring binds the arguments", () => {
    const [controller] = springControllers(`
@RestController
@RequestMapping(params = "mode!=test")
class ItemController {
    @GetMapping(path = "/items", headers = "X-Mode!=test")
    String list(@RequestParam(name = "mode", defaultValue = "test") String mode,
                @RequestHeader(name = "x-mode", defaultValue = "test") String header) { return ""; }
}`);
    expect(renderRequest(controller!.endpoints[0]!, { host: "http://localhost" })).toBe(
      "### ItemController.list\nGET http://localhost/items\n",
    );
  });

  it("still supplies required names when their defaults are excluded", () => {
    const [controller] = springControllers(`
@RestController
@RequestMapping(params = "mode", headers = "X-Token!=a=b")
class ItemController {
    @GetMapping(params = "mode!=test", headers = "X-Token")
    String list(@RequestParam(defaultValue = "test") String mode,
                @RequestHeader(name = "X-Token", defaultValue = "a=b") String token) { return ""; }
}`);
    expect(renderRequest(controller!.endpoints[0]!, { host: "http://localhost" })).toBe(
      "### ItemController.list\nGET http://localhost/?mode={{mode}}\nX-Token: {{X-Token}}\n",
    );
  });

  it("keeps differently cased query parameters and allowed defaults for unequal values", () => {
    const [controller] = springControllers(`
@RestController
@RequestMapping(headers = {"!X-Old", "X-Mode!=test", "!Accept"})
class ReportController {
    @GetMapping(params = {"!debug", "mode!=test"})
    String list(@RequestParam(name = "Debug", defaultValue = "no") String debug,
                @RequestParam(defaultValue = "live") String mode,
                @RequestHeader(name = "X-Old", defaultValue = "1") int old,
                @RequestHeader(name = "X-Mode", defaultValue = "live") String header,
                @RequestHeader(name = "Accept", defaultValue = "text/plain") String accept) { return ""; }
}`);
    expect(renderRequest(controller!.endpoints[0]!, { host: "http://localhost" })).toBe(
      "### ReportController.list\nGET http://localhost/?Debug=no&mode=live\nX-Mode: live\nAccept: text/plain\n",
    );
  });

  it("keeps literal exclamation marks in required values and skips negated conditions", () => {
    const [controller] = springControllers(`
@RestController
@RequestMapping(params = {"tag=go!", "!debug", "type!=test"})
class ItemController {
    @GetMapping(path = "/items", headers = {"X-Mode=!live", "!X-Skip", "X-Id!=bad"})
    String list() { return ""; }
}`);
    expect(renderRequest(controller!.endpoints[0]!, { host: "http://localhost" })).toBe(
      "### ItemController.list\nGET http://localhost/items?tag=go!\nX-Mode: !live\n",
    );
  });

  it("includes headers required by name while keeping bound defaults", () => {
    const [controller] = springControllers(`
@RestController
@RequestMapping(headers = "X-Tenant")
class ItemController {
    @GetMapping(path = "/items",
        headers = {"X-Scope", "X-Trace", "!X-Deprecated", "X-Mode!=test", "Accept", "Content-Type"})
    String list(@RequestHeader(name = "x-trace", defaultValue = "brief") String trace) { return ""; }
}`);
    expect(renderRequest(controller!.endpoints[0]!, { host: "http://localhost" })).toBe(
      "### ItemController.list\nGET http://localhost/items\nx-trace: brief\nX-Tenant: {{X-Tenant}}\nX-Scope: {{X-Scope}}\n",
    );
  });

  it("uses required mapping values for bound request parameters and headers", () => {
    const [controller] = springControllers(`
@RestController
@RequestMapping(params = {"mode=preview", "page"}, headers = "X-Format=short")
class ReportController {
    @GetMapping(path = "/report", params = "type=csv")
    String report(@RequestParam(defaultValue = "all") String mode, @RequestParam("type") String kind,
                  @RequestParam(defaultValue = "1") int page, @RequestHeader("x-format") String format) {
        return "";
    }
}`);
    expect(renderRequest(controller!.endpoints[0]!, { host: "http://localhost:8080" })).toBe(
      "### ReportController.report\nGET http://localhost:8080/report?mode=preview&type=csv&page=1\nx-format: short\n",
    );
  });

  it("uses a mapped Content-Type for the body instead of appending a JSON default", () => {
    const [controller] = springControllers(`
@RestController
class FormController {
    @PostMapping(path = "/form", headers = "content-type=application/x-www-form-urlencoded")
    void submit(@RequestBody MultiValueMap<String, String> form) {}
}`);
    expect(renderRequest(controller!.endpoints[0]!, { host: "http://localhost", body: { name: "" } })).toBe(
      "### FormController.submit\nPOST http://localhost/form\ncontent-type: application/x-www-form-urlencoded\n\nname=\n",
    );
  });

  it("keeps form media parameters in the header and renders form fields for a mixed-case type", () => {
    const [controller] = springControllers(`
@RestController
class FormController {
    @PostMapping(path = "/form", consumes = "Application/X-WWW-Form-Urlencoded; charset=UTF-8")
    void submit(@RequestBody MultiValueMap<String, String> form) {}
}`);
    const endpoint = controller!.endpoints[0]!;
    const host = "http://localhost";
    const header =
      "### FormController.submit\nPOST http://localhost/form\nContent-Type: Application/X-WWW-Form-Urlencoded; charset=UTF-8\n\n";
    expect(renderRequest(endpoint, { host, body: { name: "", age: 0 } })).toBe(header + "name=&age=\n");
    expect(renderRequest(endpoint, { host })).toBe(header + "\n");
  });

  it("emits consumes and produces once when the method also binds those headers", () => {
    const [controller] = springControllers(`
@RestController
class ReportController {
    @PostMapping(path = "/report", consumes = "text/plain", produces = "application/json")
    String report(@RequestHeader("accept") String accept, @RequestHeader("CONTENT-TYPE") String type,
                  @RequestHeader("X-Trace") String trace, @RequestBody String report) { return ""; }
}`);
    expect(renderRequest(controller!.endpoints[0]!, { host: "http://localhost" })).toBe(
      "### ReportController.report\nPOST http://localhost/report\nAccept: application/json\nX-Trace: {{X-Trace}}\nContent-Type: text/plain\n\n{}\n",
    );
  });

  it("keeps a value that has its own '='", () => {
    const [controller] = springControllers(`package demo;
import org.springframework.web.bind.annotation.*;

@RestController
public class ReportController {
    @GetMapping(path = "/report", headers = "Accept=text/plain;charset=UTF-8", params = "range=a=b")
    public String report() { return ""; }

    @PostMapping(path = "/upload", headers = {"Content-Type=multipart/form-data; boundary=xyz", "X-Token=YWJj=="})
    public void upload() {}
}
`);
    const [report, upload] = controller!.endpoints;
    expect(report).toMatchObject({
      query: [{ name: "range", value: "a=b" }],
      headers: [{ name: "Accept", value: "text/plain;charset=UTF-8" }],
    });
    expect(upload!.headers).toEqual([
      { name: "Content-Type", value: "multipart/form-data; boundary=xyz" },
      { name: "X-Token", value: "YWJj==" },
    ]);
  });
});

describe("non-controllers", () => {
  it("ignores classes that are not controllers and files without any", () => {
    expect(springControllers('@Service class A { @GetMapping("/x") void a() {} }')).toEqual([]);
    expect(springControllers("class A {}")).toEqual([]);
    expect(
      springControllers('@FeignClient interface C { @GetMapping("/x") String a(); }\n@Controller class B {}'),
    ).toEqual([
      { name: "B", offset: expect.any(Number), range: expect.any(Object), endpoints: [], paths: [], urls: [] },
    ]);
  });

  it("uses GET for a RequestMapping without method and the class-level method otherwise", () => {
    const [c] = springControllers(
      '@Controller @RequestMapping(value="/a", method=RequestMethod.POST) class A { @RequestMapping("/b") String b() { return ""; } }',
    );
    expect(c!.endpoints[0]).toMatchObject({ httpMethod: "POST", paths: ["/a/b"] });
    const [d] = springControllers('@RestController class D { @RequestMapping("/b") String b() { return ""; } }');
    expect(d!.endpoints[0]).toMatchObject({ httpMethod: "GET", paths: ["/b"] });
  });
});

describe("server address", () => {
  it("reads server.port and the context path from properties", () => {
    const props = parseProperties(
      "# comment\nserver.port=9090\nserver.servlet.context-path = /shop/\nspring.application.name: demo\n",
    );
    expect(hostFromConfig([props])).toBe("http://localhost:9090/shop");
  });

  it("decodes escaped server properties as written by Properties.store", () => {
    const props = parseProperties(String.raw`server.port=9191
server.servlet.context-path=/api\:v2/\u5546\u5E97`);
    expect(hostFromConfig([props])).toBe("http://localhost:9191/api:v2/商店");
  });

  it("compares decoded keys and decodes each properties value only once", () => {
    const props = parseProperties(String.raw`server.port=8081
server.\u0070ort=\u0039\u0030\u0030\u0031
server.servlet.context-path=/v1\\u0032`);
    expect(hostFromConfig([props])).toBe("http://localhost:9001/v1\\u0032");
  });

  it("keeps malformed escapes and decoded line breaks out of request URLs", () => {
    for (const path of ["/bad\\u00", "/one\\ntwo", "/one\\u000dtwo"]) {
      expect(hostFromConfig([parseProperties("server.servlet.context-path=" + path)])).toBe("http://localhost:8080");
    }
  });

  it("uses the last value of a repeated property within its document", () => {
    const file =
      "server.port=8000\n# changed\nserver.port: 9090\nserver.servlet.context-path=/old\nserver.servlet.context-path=";
    expect(hostFromConfig([parseProperties(file)])).toBe("http://localhost:9090");
    for (const marker of ["#---", "!---"]) {
      const config = parseProperties(file + `\n${marker}\nspring.config.activate.on-profile=dev\nserver.port=7000`);
      expect(hostFromConfig([config])).toBe("http://localhost:9090");
    }
    expect(parseProperties("server.port=8000\n# note\n#---\nserver.port=9000").get("server.port")).toBe("9000");
    expect(parseProperties("server.port=8000\n#---\n\n! note\nserver.port=9000").get("server.port")).toBe("9000");
  });

  it("only continues a properties line after an unescaped trailing backslash", () => {
    const host = (suffix: string) => {
      const text = [`workspace=cache${suffix}`, "server.port=9191", "server.servlet.context-path=/sto\\", "  re"].join(
        "\r\n",
      );
      return hostFromConfig([parseProperties(text)]);
    };
    for (const n of [2, 4]) expect(host("\\".repeat(n))).toBe("http://localhost:9191/store");
    for (const n of [1, 3]) expect(host("\\".repeat(n))).toBe("http://localhost:8080/store");
    expect(host("\\ ")).toBe("http://localhost:9191/store");
  });

  it("reads nested and flattened keys from YAML's first document", () => {
    const yml = parseYaml(
      'spring:\n  application:\n    name: demo # x\nserver:\n  port: ${PORT:8181}\n  servlet:\n    context-path: "/api"\n---\nserver:\n  port: 1\n',
    );
    expect(hostFromConfig([yml])).toBe("http://localhost:8181/api");
    expect(hostFromConfig([parseYaml("server.port: 7070\n")])).toBe("http://localhost:7070");
  });

  it("defaults to localhost:8080 and keeps unknown placeholders out", () => {
    expect(hostFromConfig([])).toBe("http://localhost:8080");
    expect(hostFromConfig([parseProperties("server.port=${PORT}\n")])).toBe("http://localhost:8080");
    expect(hostFromConfig([parseProperties("server.port=0\n")])).toBe("http://localhost:8080");
    expect(hostFromConfig([parseProperties("server.port=8443\nserver.ssl.enabled=true\n")])).toBe(
      "https://localhost:8443",
    );
    expect(hostFromConfig([parseYaml("spring:\n  webflux:\n    base-path: /rx\n")])).toBe("http://localhost:8080/rx");
  });

  it("takes the default of nested placeholders", () => {
    const host = (port: string, path = "") =>
      hostFromConfig([parseProperties(`server.port=${port}\nserver.servlet.context-path=${path}\n`)]);
    expect(host("${PORT:${SERVER_PORT:8181}}")).toBe("http://localhost:8181");
    expect(host("${A:${B:${C:8181}}}", "${BASE:/${NAME:shop}/v1}")).toBe("http://localhost:8181/shop/v1");
    expect(host("${PORT_${ENV:dev}:8181}")).toBe("http://localhost:8181");
    expect(host("8181", "${BASE:/{tenant}}/${VERSION:v1}")).toBe("http://localhost:8181/{tenant}/v1");
    expect(host("8181", "${BASE:/{id:[0-9]{3}}}")).toBe("http://localhost:8181/{id:[0-9]{3}}");
    // The innermost placeholder has no default.
    expect(host("${PORT:${SERVER_PORT}}", "${BASE:/${NAME}}")).toBe("http://localhost:8080");
  });

  it("lets a profile clear the base context path without losing the inherited port", () => {
    const base = parseProperties("server.port=9090\nserver.servlet.context-path=/api");
    for (const profile of [
      parseProperties("server.servlet.context-path="),
      parseProperties("server.servlet.context-path=${CONTEXT_PATH:}"),
      parseYaml('server:\n  servlet:\n    contextPath: ""'),
    ]) {
      expect(hostFromConfig([profile, base])).toBe("http://localhost:9090");
    }
    expect(hostFromConfig([parseProperties("server.port=9191"), base])).toBe("http://localhost:9191/api");
  });

  it("reads relaxed Spring Boot names before falling back to a lower-priority file", () => {
    const base = parseProperties("server.port=8443\nserver.servlet.context-path=/base\n");
    const profile = parseYaml(
      "server:\n  servlet:\n    contextPath: /shop\n  ssl:\n    key_store: classpath:shop.p12\n",
    );
    expect(hostFromConfig([profile, base])).toBe("https://localhost:8443/shop");
    expect(hostFromConfig([parseProperties("server.servlet.context_path=/api")])).toBe("http://localhost:8080/api");
    expect(hostFromConfig([parseProperties("spring.webflux.basepath=/rx")])).toBe("http://localhost:8080/rx");
    expect(hostFromConfig([parseProperties("server.servlet.context.path=/extra")])).toBe("http://localhost:8080");
  });

  it("binds Spring boolean values for server.ssl.enabled before inferring TLS from a key store", () => {
    const keyStore = parseProperties("server.port=8443\nserver.ssl.key-store=classpath:server.p12");
    for (const value of ["off", "No", "0"]) {
      const profile = parseProperties(`server.ssl.enabled=${value}`);
      expect(hostFromConfig([profile, keyStore])).toBe("http://localhost:8443");
    }
    for (const value of ["ON", "yes", "1"]) {
      const config = parseYaml(`server:\n  ssl:\n    enabled: "${value}"`);
      expect(hostFromConfig([config])).toBe("https://localhost:8080");
    }
  });

  it("uses HTTPS for a server SSL bundle or PEM certificate unless explicitly disabled", () => {
    const bundle = parseProperties("server.port=8443\nserver.ssl.bundle=web");
    const pem = parseYaml(
      "server:\n  port: 8443\n  ssl:\n    certificate: classpath:server.crt\n    certificate-private-key: classpath:server.key",
    );
    for (const config of [bundle, pem]) {
      expect(hostFromConfig([config])).toBe("https://localhost:8443");
      expect(hostFromConfig([parseProperties("server.ssl.enabled=off"), config])).toBe("http://localhost:8443");
    }
    const unused = parseProperties("spring.ssl.bundle.pem.web.keystore.certificate=classpath:server.crt");
    expect(hostFromConfig([unused])).toBe("http://localhost:8080");
  });

  it("uses https for a key store unless server.ssl.enabled is false", () => {
    const keyStore = "server.port=8443\nserver.ssl.key-store=classpath:keystore.p12\n";
    expect(hostFromConfig([parseProperties(keyStore)])).toBe("https://localhost:8443");
    expect(hostFromConfig([parseProperties(`${keyStore}server.ssl.enabled=false\n`)])).toBe("http://localhost:8443");
    expect(
      hostFromConfig([parseYaml("server:\n  ssl:\n    enabled: false\n    key-store: classpath:keystore.p12\n")]),
    ).toBe("http://localhost:8080");
    // A profile that turns TLS off over a base file that configures it.
    expect(hostFromConfig([parseProperties("server.ssl.enabled=false\n"), parseProperties(keyStore)])).toBe(
      "http://localhost:8443",
    );
  });

  it("reads Spring Boot's classpath config directory before the resource root for base and profile files", async () => {
    const dir = "/ws/api/src/main/resources";
    const files: Record<string, string> = {
      [`${dir}/application.properties`]: "server.port=7000\nserver.servlet.context-path=/root\n",
      [`${dir}/config/application.properties`]: "spring.profiles.active=dev\nserver.servlet.context-path=/api\n",
      [`${dir}/application-dev.properties`]: "server.port=8000\n",
      [`${dir}/config/application-dev.yml`]: "server:\n  port: 9100\n",
    };
    const fs: SourceReader = { read: async (p) => files[p] ?? null };
    const source = "/ws/api/src/main/java/a/A.java";
    expect(await findHost(source, "/ws", fs)).toBe("http://localhost:9100/api");
    expect(await findHost(source, "/ws", fs, false)).toBe("http://localhost:7000/root");
  });

  it("looks in the module's src/main/resources", async () => {
    const files: Record<string, string> = {
      "/ws/api/src/main/resources/application.yml": "server:\n  port: 8001\n",
      "/ws/src/main/resources/application.properties": "server.port=9000\n",
    };
    const fs: SourceReader = { read: async (p) => files[p] ?? null };
    expect(await findHost("/ws/api/src/main/java/a/A.java", "/ws", fs)).toBe("http://localhost:8001");
    expect(await findHost("/ws/other/A.java", "/ws", fs)).toBe("http://localhost:9000");
  });

  it("reads the active profiles' files over the base ones", async () => {
    const files: Record<string, string> = {
      "/ws/api/src/main/resources/application.yml":
        "server:\n  port: 8001\n  servlet:\n    context-path: /api\nspring:\n  profiles:\n    active: ${PROFILE:local}, dev\n",
      "/ws/api/src/main/resources/application-local.properties": "server.port=7000\n",
      "/ws/api/src/main/resources/application-dev.yml": "server:\n  port: 9100\n",
    };
    const fs: SourceReader = { read: async (p) => files[p] ?? null };
    expect(await findHost("/ws/api/src/main/java/a/A.java", "/ws", fs)).toBe("http://localhost:9100/api");
    delete files["/ws/api/src/main/resources/application-dev.yml"];
    expect(await findHost("/ws/api/src/main/java/a/A.java", "/ws", fs)).toBe("http://localhost:7000/api");
  });

  it.each(["dev+blue", "eu@west", "测试2"])(
    "reads the Spring Boot profile %s for generated requests",
    async (profile) => {
      const base = "/ws/src/main/resources/application";
      const files: Record<string, string> = {
        [`${base}.properties`]: `server.port=7000\nspring.profiles.active=${profile}\n`,
        [`${base}-${profile}.properties`]: "server.port=9333\nserver.servlet.context-path=/team",
      };
      const fs: SourceReader = { read: async (p) => files[p] ?? null };
      expect(await findHost("/ws/src/main/java/a/A.java", "/ws", fs)).toBe("http://localhost:9333/team");
    },
  );

  it("does not treat a Spring profile as a path", async () => {
    const fs: SourceReader = {
      read: async (p) => {
        if (p.endsWith("/application.properties")) return "server.port=7000\nspring.profiles.active=dev/team";
        return p.includes("dev/team") ? "server.port=9333" : null;
      },
    };
    expect(await findHost("/ws/src/main/java/a/A.java", "/ws", fs)).toBe("http://localhost:7000");
  });

  it("uses configured default profiles only when no profile is active", async () => {
    const base = "/ws/src/main/resources/application";
    const files: Record<string, string> = {
      [`${base}.properties`]:
        "server.port=7000\nserver.servlet.context-path=/api\nspring.profiles.default=local,team\n",
      [`${base}-local.properties`]: "server.port=9000",
      [`${base}-team.properties`]: "server.port=9100",
      [`${base}-default.properties`]: "server.port=8000",
      [`${base}-prod.properties`]: "server.port=9200",
    };
    const fs: SourceReader = { read: async (p) => files[p] ?? null };
    const host = () => findHost("/ws/src/main/java/a/A.java", "/ws", fs);
    expect(await host()).toBe("http://localhost:9100/api");
    files[`${base}.properties`] += "spring.profiles.active=prod\n";
    expect(await host()).toBe("http://localhost:9200/api");
    delete files[`${base}-prod.properties`];
    expect(await host()).toBe("http://localhost:7000/api");
  });
});

describe("body types from other files", () => {
  it("uses JSON strings for byte arrays but keeps boxed and nested arrays as lists", () => {
    const java = parseSource("record Upload(byte[] data, Byte[] boxed, int[] counts, byte[][] parts) {}");
    const kotlin = parseSource("data class Attachment(val bytes: ByteArray?, val counts: IntArray)");
    const lookup = (name: string) => [...java.classes, ...kotlin.classes].find((c) => c.name === name) ?? null;
    expect(skeleton("Upload", lookup)).toEqual({ data: "", boxed: [], counts: [], parts: [] });
    expect(skeleton("Attachment", lookup)).toEqual({ bytes: "", counts: [] });
  });

  it("follows the import to the same source root, then the controller's directory", async () => {
    const files: Record<string, string> = {
      "/p/src/main/java/com/example/demo/dto/CreateUser.java":
        "package com.example.demo.dto;\npublic class CreateUser {\n  public static final int MAX = 3;\n  private String name;\n  private int age;\n  private Address address;\n  private List<String> roles;\n}\n",
      "/p/src/main/java/com/example/demo/dto/Address.java":
        "package com.example.demo.dto;\npublic record Address(String city, String zip) {}\n",
    };
    const fs: SourceReader = { read: async (p) => files[p] ?? null };
    const file = parseSource(JAVA);
    const eps = springControllers(JAVA)[0]!.endpoints;
    const lookup = await bodyLookup("/p/src/main/java/com/example/demo/web/UserController.java", file, eps, fs);
    expect(skeleton("CreateUser", lookup)).toEqual({ name: "", age: 0, address: { city: "", zip: "" }, roles: [] });
    expect(skeleton("Mono<CreateUser>", lookup)).toMatchObject({ name: "" });
    expect(skeleton("List<CreateUser>", lookup)).toEqual([]);
    expect(skeleton("Unknown", lookup)).toEqual({});
  });

  it("finds a DTO in another module through the index, with its superclass fields", async () => {
    const files: Record<string, string> = {
      "/ws/common/src/main/java/com/example/demo/dto/CreateUser.java":
        "package com.example.demo.dto;\nimport com.example.base.BaseEntity;\n@Data\npublic class CreateUser extends BaseEntity<Long> implements Serializable {\n  private String name;\n  private Address address;\n}\n",
      "/ws/common/src/main/java/com/example/demo/dto/Address.java":
        "package com.example.demo.dto;\npublic class Address { private String city; }\n",
      "/ws/base/src/main/java/com/example/base/BaseEntity.java":
        "package com.example.base;\npublic abstract class BaseEntity<ID> { private ID id; private LocalDateTime createdAt; }\n",
      // Same name, other package: not the imported class.
      "/ws/legacy/src/main/java/com/legacy/CreateUser.java":
        "package com.legacy;\npublic class CreateUser { int old; }\n",
    };
    const fs: SourceReader = {
      read: async (p) => files[p] ?? null,
      filesNamed: async (name) => Object.keys(files).filter((p) => p.endsWith(`/${name}`)),
    };
    const eps = springControllers(JAVA)[0]!.endpoints;
    const lookup = await bodyLookup(
      "/ws/web/src/main/java/com/example/demo/web/UserController.java",
      parseSource(JAVA),
      eps,
      fs,
    );
    expect(skeleton("CreateUser", lookup)).toEqual({ id: {}, createdAt: "", name: "", address: { city: "" } });
  });

  it("reads Java and Kotlin superclasses", () => {
    const java = parseSource("class A extends com.x.Base<T> implements I { }\ninterface J extends K {}");
    expect(java.classes.map((c) => c.superclass)).toEqual(["com.x.Base<T>", "K"]);
    const kotlin = parseSource(
      "class A(val a: Int) : Base(a), Serializable\nclass B : Serializable, Other()\nclass C : I",
    );
    expect(kotlin.classes.map((c) => c.superclass)).toEqual(["Base", "Other", undefined]);
  });
});

describe("appending to the request file", () => {
  const block = "### A.a\nGET http://localhost:8080/a\n";
  it("starts an empty file with the request", () => {
    expect(appendRequests("", [block])).toEqual({ insert: block, from: 0, caret: 8 });
  });

  it("separates from existing requests with a blank line before ###", () => {
    const existing = "### X\nGET http://x\n";
    const r = appendRequests(existing, [block, block]);
    expect(existing + r.insert).toBe(`${existing}\n${block}\n${block}`);
    expect((existing + r.insert).slice(r.caret).startsWith("GET http://localhost:8080/a")).toBe(true);
    expect(appendRequests("GET http://x", [block]).insert.startsWith("\n\n###")).toBe(true);
    expect(appendRequests("GET http://x\n\n", [block]).insert.startsWith("###")).toBe(true);
  });
});

describe("caret lookup", () => {
  it("finds the endpoint whose declaration (annotations included) holds the caret, and its controller", () => {
    const controllers = springControllers(JAVA);
    const at = (needle: string) => springAt(controllers, JAVA.indexOf(needle));
    expect(at("@GetMapping(BY_ID)").endpoint?.methodName).toBe("get");
    expect(at("service.get(id)").endpoint?.methodName).toBe("get");
    expect(at("public void helper").endpoint).toBeNull();
    expect(at("public void helper").controller?.name).toBe("UserController");
    expect(springAt(controllers, 0)).toEqual({ controller: null, endpoint: null });
  });
});

describe("mappings inherited from an interface", () => {
  // An OpenAPI-generated contract: the controller implements it and declares no mapping itself (#8110).
  const api = parseSource(`
package org.example.api;
import org.springframework.web.bind.annotation.*;
@RequestMapping("/fallback")
public interface OwnersApi {
    String PATH_LIST_OWNERS = "/owners";
    @RequestMapping(method = RequestMethod.GET, value = OwnersApi.PATH_LIST_OWNERS, produces = { "application/json" })
    default ResponseEntity<List<OwnerDto>> listOwners(@RequestParam(value = "lastName", required = false) String lastName) {
        return null;
    }
    @RequestMapping(method = RequestMethod.GET, value = PATH_LIST_OWNERS + "/{ownerId}")
    ResponseEntity<OwnerDto> getOwner(@PathVariable("ownerId") Integer ownerId);
    @PostMapping("/owners")
    ResponseEntity<OwnerDto> addOwner(@RequestBody OwnerFieldsDto owner);
}
`);
  const controller = (classMapping: string) =>
    parseSource(`
package org.example.rest;
import org.example.api.OwnersApi;
import org.springframework.web.bind.annotation.*;
@RestController
${classMapping}
public class OwnerRestController implements OwnersApi, java.io.Serializable {
    @Override
    public ResponseEntity<List<OwnerDto>> listOwners(String lastName) { return null; }
    @Override
    public ResponseEntity<OwnerDto> getOwner(Integer ownerId) { return null; }
    @Override
    public ResponseEntity<OwnerDto> addOwner(OwnerFieldsDto owner) { return null; }
    @GetMapping("/owners/count")
    public int count() { return 0; }
    public void helper() {}
}
`);

  it("records the supertypes a class implements", () => {
    expect(controller("").classes[0]!.supertypes).toEqual(["OwnersApi", "java.io.Serializable"]);
  });

  it("gives the controller's methods the interface's mappings, under the controller's prefix", () => {
    const file = controller('@RequestMapping("/api")');
    const [ctrl] = controllersOf(file, undefined, mappedInterfaces([api]));
    const routes = ctrl!.endpoints.map((e) => `${e.httpMethod} ${e.paths.join(",")} ${e.methodName}`);
    expect(routes).toEqual([
      "GET /api/owners listOwners",
      "GET /api/owners/{ownerId} getOwner",
      "POST /api/owners addOwner",
      "GET /api/owners/count count",
    ]);
    const list = ctrl!.endpoints[0]!;
    // The controller's method is the target; the interface's parameter annotations still count.
    expect(file.classes[0]!.methods[0]!.nameStart).toBe(list.offset);
    expect(list.query).toEqual([{ name: "lastName", value: null }]);
    expect(list.produces).toBe("application/json");
  });

  it("uses the interface's class mapping when the controller has none", () => {
    const [ctrl] = controllersOf(controller(""), undefined, mappedInterfaces([api]));
    expect(ctrl!.endpoints[0]!.paths).toEqual(["/fallback/owners"]);
  });

  it("finds nothing extra without the interface", () => {
    const [ctrl] = controllersOf(controller('@RequestMapping("/api")'));
    expect(ctrl!.endpoints.map((e) => e.methodName)).toEqual(["count"]);
  });
});

describe("custom route annotations composed from @RequestMapping", () => {
  const OPEN_API = `
@RequestMapping
@Target(ElementType.METHOD)
@Retention(RetentionPolicy.RUNTIME)
public @interface OpenApi {
    @AliasFor(annotation = RequestMapping.class)
    String name() default "";

    String desc() default "";

    @AliasFor(annotation = RequestMapping.class, attribute = "value")
    String[] value() default {};

    @AliasFor(annotation = RequestMapping.class, attribute = "path")
    String[] path() default {};

    @AliasFor(annotation = RequestMapping.class)
    RequestMethod[] method() default RequestMethod.POST;
}`;
  const CONTROLLER = `
@RestController
@RequestMapping({"/api/open/v2"})
class ExampleController {
    @OpenApi("/seal/fetchSignResult")
    public void fetchSignResult() {}
}`;

  it("uses the annotation declaration's @AliasFor path and default POST method", () => {
    const [controller] = springControllers(CONTROLLER + OPEN_API);
    expect(controller!.endpoints.map((e) => `${e.httpMethod} ${e.paths.join(",")} ${e.methodName}`)).toEqual([
      "POST /api/open/v2/seal/fetchSignResult fetchSignResult",
    ]);
  });

  it("honours explicit path and method arguments over the defaults", () => {
    const controller = `
@RestController
@RequestMapping("/api")
class Items {
    @OpenApi(path = "/items/{id}", method = RequestMethod.GET)
    public void item() {}
}`;
    const [ctrl] = springControllers(controller + OPEN_API);
    expect(ctrl!.endpoints.map((e) => `${e.httpMethod} ${e.paths[0]}`)).toEqual(["GET /api/items/{id}"]);
  });

  it("ignores annotations that are not composed from @RequestMapping", () => {
    const [ctrl] = springControllers(`
public @interface Marker {}
@RestController
@RequestMapping("/api")
class MarkerController {
    @Marker
    public void notRouted() {}
}`);
    expect(ctrl!.endpoints).toEqual([]);
  });
});

describe("generic return types", () => {
  it("marks mappings whose return types have comma-separated type arguments", () => {
    const [controller] = springControllers(`package demo;

import java.util.List;
import java.util.Map;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;

@RestController
@RequestMapping("/demo")
public class DriverConnectionController {
    @PostMapping("/driver/connect")
    public ResponseEntity<String> connect() {
        return ResponseEntity.ok("");
    }

    @PostMapping("/driver/connect2")
    public Map<String, Object> connect2() {
        return ResponseEntity.ok(new HashMap<>());
    }

    @PostMapping("/driver/connect3")
    public List<String> list() {
        return ResponseEntity.ok(Collections.emptyList());
    }
}
`);
    expect(controller!.endpoints.map((e) => [e.httpMethod, e.paths[0], e.methodName])).toEqual([
      ["POST", "/demo/driver/connect", "connect"],
      ["POST", "/demo/driver/connect2", "connect2"],
      ["POST", "/demo/driver/connect3", "list"],
    ]);
  });
});
