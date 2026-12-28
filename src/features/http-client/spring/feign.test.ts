import { describe, expect, it } from "vitest";
import { callsEndpoint, controllerMethods, feignMethods, inheritedMethods, interfacesIn, sameHttpPath } from "./feign";
import { parseSource } from "./source";

const imports = `import org.springframework.cloud.openfeign.FeignClient;
import org.springframework.web.bind.annotation.*;\n`;
const client = (
  annotation = '@FeignClient(name="users", path="/api")',
  mapping = '@GetMapping("/users/{id}")',
) => `${imports}${annotation}
interface Client { ${mapping} String find(); }`;
const server = (mapping = '@GetMapping("/{user}")', prefix = '@RequestMapping("/api/users")') => `${imports}
@RestController ${prefix} class Users { ${mapping} String get() { return ""; } }`;

describe("literal source Feign navigation", () => {
  it("reads Java and Kotlin methods, including literal name/value aliases and exact link spans", () => {
    for (const annotation of [
      '@FeignClient(name="users",path="/api")',
      '@FeignClient(value="users",path="/api")',
      '@FeignClient("users")',
    ]) {
      const text = client(annotation);
      const method = feignMethods(text)[0]!;
      expect(method.service).toBe("users");
      expect(method.name).toBe("Client.find");
      expect(text.slice(method.links[0]!.from, method.links[0]!.to)).toBe("/users/{id}");
      expect(text.slice(method.nameFrom, method.nameFrom + 4)).toBe("find");
    }
    const kotlin = `${imports.replaceAll(";", "")}@FeignClient(value="users",path="/api")\ninterface Users {\n @GetMapping("/users/{id}")\n fun find(): String\n}`;
    expect(feignMethods(kotlin)[0]).toMatchObject({ service: "users", methods: ["GET"], paths: ["/api/users/{id}"] });
  });

  it("keeps unresolved discovery names and explicit URLs as method/path candidates", () => {
    for (const args of [
      'name="${service}"',
      "name=NAME",
      'name="users",value="admin"',
      'name="users",url="http://localhost"',
      'name="users",url="${url:}"',
    ]) {
      expect(feignMethods(client(`@FeignClient(${args})`))[0]?.service).toBeNull();
    }
    expect(feignMethods(client('@FeignClient(name="users",contextId="admin")'))[0]?.service).toBe("users");
  });

  it("rejects foreign/shadowed annotations, malformed aliases, dynamic paths and default methods", () => {
    expect(
      feignMethods(client().replace("org.springframework.cloud.openfeign.FeignClient", "other.FeignClient")),
    ).toEqual([]);
    expect(feignMethods(client() + " class FeignClient {} ")).toEqual([]);
    expect(feignMethods(client('@FeignClient(name="users",name="admin")'))).toEqual([]);
    expect(feignMethods(client('@FeignClient(name="users",path=PREFIX)'))).toEqual([]);
    expect(feignMethods(client(undefined, "@GetMapping(PATH)"))).toEqual([]);
    expect(feignMethods(client(undefined, '@GetMapping("/${path}")'))).toEqual([]);
    expect(feignMethods(client().replace("String find();", 'default String find() { return ""; }'))).toEqual([]);
    expect(feignMethods(client().replace("interface Client", "class Client"))).toEqual([]);
  });

  it("supports fully qualified annotations and preserves UTF-16 offsets", () => {
    const text =
      '// 😀\n@org.springframework.cloud.openfeign.FeignClient("users") interface Client { @org.springframework.web.bind.annotation.GetMapping("/users") String find(); }';
    const method = feignMethods(text)[0]!;
    expect(method.service).toBe("users");
    expect(method.nameFrom).toBe(text.indexOf("find()"));
  });

  it("handles multiple server methods and unconstrained mappings without inventing GET-only semantics", () => {
    const get = feignMethods(client())[0]!;
    expect(callsEndpoint(get, controllerMethods(server())[0]!)).toBe(true);
    expect(callsEndpoint(get, controllerMethods(server('@PostMapping("/{user}")'))[0]!)).toBe(false);
    for (const verb of ["POST", "PATCH", "GET"]) {
      const c = feignMethods(
        client(undefined, `@RequestMapping(value="/users/{id}",method=RequestMethod.${verb})`),
      )[0]!;
      expect(callsEndpoint(c, controllerMethods(server('@RequestMapping("/{user}")'))[0]!)).toBe(true);
    }
    const c = feignMethods(client(undefined, '@PostMapping("/users/{id}")'))[0]!;
    expect(
      callsEndpoint(
        c,
        controllerMethods(server('@RequestMapping(path="/{user}",method={RequestMethod.GET,RequestMethod.POST})'))[0]!,
      ),
    ).toBe(true);
    expect(
      callsEndpoint(
        c,
        controllerMethods(
          server('@RequestMapping("/{user}")', '@RequestMapping(path="/api/users",method=RequestMethod.GET)'),
        )[0]!,
      ),
    ).toBe(false);
    const combined = controllerMethods(
      server('@PostMapping("/{user}")', '@RequestMapping(path="/api/users",method=RequestMethod.GET)'),
    )[0]!;
    expect(combined.methods).toEqual(["GET", "POST"]);
    expect(callsEndpoint(get, combined)).toBe(true);
    expect(callsEndpoint(c, combined)).toBe(true);
  });

  it("matches each path alternative, HEAD-to-GET and only supported whole path segments", () => {
    const c = feignMethods(client(undefined, '@GetMapping({"/other", "/users/{id}"})'))[0]!;
    expect(callsEndpoint(c, controllerMethods(server())[0]!)).toBe(true);
    const head = { ...c, methods: ["HEAD"] };
    expect(callsEndpoint(head, controllerMethods(server())[0]!)).toBe(true);
    for (const [a, b, expected] of [
      ["/a/{id}", "/a/{name}", true],
      ["/a/{id}", "/a/b/c", false],
      ["/a/**", "/a/b", false],
      ["/a/{id:[0-9]+}", "/a/1", false],
      ["/a/${id}", "/a/1", false],
    ] as const) {
      expect(sameHttpPath(a, b)).toBe(expected);
    }
  });
});

describe("mappings a controller takes from its interfaces", () => {
  const web = "import org.springframework.web.bind.annotation.*;\n";
  const shapes = (controller: string, sources: Record<string, string>, path = "/p/svc/C.java") => {
    const all = Object.entries({ ...sources, [path]: controller }).flatMap(([p, text]) =>
      interfacesIn(p, parseSource(text)),
    );
    return inheritedMethods(path, controller, (name) => all.filter((i) => i.cls.name === name)).map(
      (m) => `${m.name} ${m.methods.join("|")} ${m.paths.join("|")}`,
    );
  };
  const api = (body: string, prefix = "") => `package api;\n${web}${prefix} public interface Api { ${body} }`;
  const controller = (body: string, head = "@RestController class C implements Api", imports = "import api.Api;") =>
    `package svc;\n${imports}\n${web}${head} { ${body} }`;
  const get = '@GetMapping("/{id}") String get(@PathVariable Long id);';
  const impl = 'public String get(Long id) { return ""; }';

  it("combines the method mapping with the class-level one of the controller, else of the interface", () => {
    const files = { "/p/api/Api.java": api(get, '@RequestMapping("/api")') };
    expect(shapes(controller(impl), files)).toEqual(["C.get GET /api/{id}"]);
    expect(shapes(controller(impl, '@RestController @RequestMapping("/own") class C implements Api'), files)).toEqual([
      "C.get GET /own/{id}",
    ]);
    expect(shapes(controller(impl, "@RestController @RequestMapping(BASE) class C implements Api"), files)).toEqual([]);
  });

  it("leaves out methods with a mapping of their own and classes that are no controller", () => {
    const files = { "/p/api/Api.java": api(get) };
    expect(shapes(controller(`@GetMapping("/mine") ${impl}`), files)).toEqual([]);
    expect(shapes(controller(impl, "@Component class Fallback implements Api"), files)).toEqual([]);
    expect(shapes(controller('public String other(Long id) { return ""; }'), files)).toEqual([]);
    expect(shapes(controller('public String get() { return ""; }'), files)).toEqual([]);
    // A mapping of another framework is not Spring's.
    expect(
      shapes(controller(impl), { "/p/api/Api.java": api(get).replace(web, "import other.GetMapping;\n") }),
    ).toEqual([]);
  });

  it("tells overloads apart by parameter types", () => {
    const files = {
      "/p/api/Api.java": api(
        '@GetMapping("/id") String get(Long id); @GetMapping("/tags") String get(java.util.List<String> tags); String get(int n);',
      ),
    };
    expect(
      shapes(
        controller(
          'public String get(List<String> t) { return ""; } public String get(final Long id) { return ""; } public String get(int n) { return ""; }',
        ),
        files,
      ),
    ).toEqual(["C.get GET /tags", "C.get GET /id"]);
    expect(
      shapes(controller(`${impl} String get(Integer own) { return ""; }`), { "/p/api/Api.java": api(get) }),
    ).toEqual(["C.get GET /{id}"]);
    const kotlin = `package svc\nimport api.Api\n${web}@RestController class C : Api {\n  override fun get(id: Long?): String = ""\n  fun get(name: String) = name\n}`;
    expect(shapes(kotlin, { "/p/api/Api.java": api(get) }, "/p/svc/C.kt")).toEqual(["C.get GET /{id}"]);
    // A type parameter is implemented by any type.
    expect(shapes(controller(impl), { "/p/api/Api.java": api('@GetMapping("/t") String get(T id);') })).toEqual([
      "C.get GET /t",
    ]);
  });

  it("follows the interface the name stands for, not one that only shares it", () => {
    const other = api(get.replace("/{id}", "/other")).replace("package api", "package other");
    const files = { "/p/api/Api.java": api(get), "/p/other/Api.java": other };
    expect(shapes(controller(impl), files)).toEqual(["C.get GET /{id}"]);
    expect(shapes(controller(impl, undefined, "import other.*;"), files)).toEqual(["C.get GET /other"]);
    expect(shapes(controller(impl, undefined, "import missing.Api;"), files)).toEqual([]);
    expect(shapes(controller(impl, undefined, ""), files)).toEqual([]);
    expect(shapes(controller(impl, "@RestController class C implements other.Api", ""), files)).toEqual([
      "C.get GET /other",
    ]);
    const nested = `package svc;\n${web}class Outer { interface Api { ${get} } @RestController static class C implements Api { ${impl} } }`;
    expect(shapes(nested, files)).toEqual(["C.get GET /{id}"]);
  });

  it("prefers the copy of an interface nearest to the controller", () => {
    const files = {
      "/p/a/api/Api.java": api(get.replace("/{id}", "/a")),
      "/p/b/api/Api.java": api(get.replace("/{id}", "/b")),
    };
    expect(shapes(controller(impl), files, "/p/b/svc/C.java")).toEqual(["C.get GET /b"]);
  });

  it("reads mappings of extended interfaces and Kotlin controllers, and survives a cycle", () => {
    const files = {
      "/p/api/Api.java": `package api;\n${web}public interface Api extends Base { @PostMapping("/save") void save(); }`,
      "/p/api/Base.java": `package api;\n${web}public interface Base extends Api { ${get} }`,
    };
    const kotlin = `package svc\nimport api.Api\nimport org.springframework.web.bind.annotation.*\n@RestController\nclass C(private val s: Service) : Api {\n  override fun get(id: Long): String = ""\n  override fun save() {}\n}`;
    expect(shapes(kotlin, files, "/p/svc/C.kt")).toEqual(["C.get GET /{id}", "C.save POST /save"]);
  });
});
