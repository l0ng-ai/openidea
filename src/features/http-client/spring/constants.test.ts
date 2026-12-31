import { describe, expect, it, vi } from "vitest";
import { ConstantPool, type ConstantFiles } from "./constants";
import { controllersOf } from "./endpoints";
import { parseSource } from "./source";

function project(files: Record<string, string>): ConstantFiles & { reads: string[] } {
  const reads: string[] = [];
  return {
    reads,
    filesNamed: vi.fn(async (name: string) => Object.keys(files).filter((p) => p.endsWith(`/${name}`))),
    read: async (path) => {
      reads.push(path);
      return files[path] ?? null;
    },
  };
}

async function paths(text: string, files: ConstantFiles) {
  const file = parseSource(text);
  const pool = new ConstantPool(files);
  await pool.load([file]);
  return controllersOf(file, pool.resolverFor(file), new Map(), pool.metaResolver()).flatMap((c) =>
    c.endpoints.map((e) => `${e.httpMethod} ${e.paths}`),
  );
}

const defines = {
  "/p/common/src/main/java/com/acme/common/AppServiceDefine.java": `package com.acme.common;
public interface AppServiceDefine {
    String API_WEBAPI_PREFIX = "/api";
}`,
  "/p/cockpit/src/main/java/com/acme/cockpit/CockpitApiDefine.java": `package com.acme.cockpit;
public interface CockpitApiDefine {
    String API_COCKPIT_PREFIX = "/cockpit";
    String PATH_MAP = "/map";
}`,
};

describe("mapping constants of other classes", () => {
  it("joins constants of interfaces in other files and modules", async () => {
    const files = project(defines);
    const text = `package com.acme.cockpit.web;
import com.acme.common.AppServiceDefine;
import com.acme.cockpit.CockpitApiDefine;
@RestController
@RequestMapping(AppServiceDefine.API_WEBAPI_PREFIX + CockpitApiDefine.API_COCKPIT_PREFIX)
public class CockpitMapController {
    @GetMapping(CockpitApiDefine.PATH_MAP + "/layers")
    public MapLayerVO layers(@RequestParam(required = false) String type) { return null; }
}`;
    expect(await paths(text, files)).toEqual(["GET /api/cockpit/map/layers"]);
  });

  it("reads the constants of a dependency's class it imports (#8847)", async () => {
    const library = vi.fn(async (fqn: string) =>
      fqn === "com.example.api.ApiConstant"
        ? `package com.example.api;
public final class ApiConstant {
  public static final String API_MANAGE = "/manage/api";
  public static final String API_V1 = "/1";
}`
        : null,
    );
    const files = { ...project({}), libraryClass: library };
    const text = `package com.acme.web;
import com.example.api.ApiConstant;
import static com.example.api.ApiConstant.API_V1;
@RestController
@RequestMapping(ApiConstant.API_MANAGE + "/ruleFactor")
public class FactorController {
    @PostMapping(ApiConstant.API_V1 + "/insert") public void insert() {}
    @GetMapping(API_V1 + "/queryById") public void queryById() {}
}`;
    expect(await paths(text, files)).toEqual([
      "POST /manage/api/ruleFactor/1/insert",
      "GET /manage/api/ruleFactor/1/queryById",
    ]);
    expect(library).toHaveBeenCalledWith("com.example.api.ApiConstant", expect.any(Number));
    // A class it doesn't import is never looked up in the libraries.
    expect(library.mock.calls.every(([fqn]) => fqn.startsWith("com.example.api."))).toBe(true);
  });

  it("reads the declaration the backend writes for a class file, and spares the budget for constants", async () => {
    const declaration = `package com.example.annotation;
@org.springframework.web.bind.annotation.RequestMapping
@java.lang.annotation.Target(value = {java.lang.annotation.ElementType.METHOD})
public @interface OpenApi {
  @org.springframework.core.annotation.AliasFor(annotation = org.springframework.web.bind.annotation.RequestMapping.class, attribute = "value")
  java.lang.String[] value() default {};
  @org.springframework.core.annotation.AliasFor(annotation = org.springframework.web.bind.annotation.RequestMapping.class)
  org.springframework.web.bind.annotation.RequestMethod[] method() default {org.springframework.web.bind.annotation.RequestMethod.POST};
}
`;
    const library = vi.fn(async (fqn: string) => (fqn === "com.example.annotation.OpenApi" ? declaration : null));
    const files = {
      ...project({ "/p/Paths.java": 'package com.acme; class Paths { static final String A = "/a"; }' }),
    };
    const others = Array.from({ length: 120 }, (_, i) => `@Note${i} void n${i}() {}`).join("\n");
    const text = `package com.acme.web;
import com.example.annotation.OpenApi;
@RestController
@RequestMapping(Paths.A)
class ExampleController {
    @OpenApi("/send") public void send() {}
}`;
    const pool = new ConstantPool({ ...files, libraryClass: library });
    const [noisy, file] = [parseSource(`class Noisy { ${others} }`), parseSource(text)];
    await pool.load([noisy, file]);
    const [found] = controllersOf(file, pool.resolverFor(file), new Map(), pool.metaResolver());
    expect(found!.endpoints[0]!.paths).toEqual(["/a/send"]);
  });

  it("reads a custom route annotation's declaration from a dependency jar (#15257)", async () => {
    const annotationSource = `package com.example.annotation;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestMethod;
import org.springframework.core.annotation.AliasFor;
@RequestMapping
public @interface OpenApi {
    @AliasFor(annotation = RequestMapping.class)
    String name() default "";
    @AliasFor(annotation = RequestMapping.class, attribute = "value")
    String[] value() default {};
    @AliasFor(annotation = RequestMapping.class, attribute = "path")
    String[] path() default {};
    @AliasFor(annotation = RequestMapping.class)
    RequestMethod[] method() default RequestMethod.POST;
}`;
    const library = vi.fn(async (fqn: string) => (fqn === "com.example.annotation.OpenApi" ? annotationSource : null));
    const files = { ...project({}), libraryClass: library };
    const text = `package com.acme.web;
import com.example.annotation.OpenApi;
@RestController
@RequestMapping({"/api/open/v2"})
class ExampleController {
    @OpenApi("/seal/fetchSignResult") public void fetchSignResult() {}
    @OpenApi(value = "/other", method = RequestMethod.GET) public void other() {}
}`;
    expect(await paths(text, files)).toEqual(["POST /api/open/v2/seal/fetchSignResult", "GET /api/open/v2/other"]);
    expect(library).toHaveBeenCalledWith("com.example.annotation.OpenApi", expect.any(Number));
  });

  it("looks up a load's library classes as one resolution, apart from a load that overlaps it", async () => {
    const library = vi.fn(async (_fqn: string, _resolution: number) => null);
    const pool = new ConstantPool({ ...project({}), libraryClass: library });
    const using = (...names: string[]) =>
      parseSource(`package a;
${names.map((n) => `import lib.${n};`).join("\n")}
@RestController
@RequestMapping(${names.map((n) => `${n}.X`).join(" + ")})
public class C {}`);
    await Promise.all([pool.load([using("One", "Two")]), pool.load([using("Three")])]);
    await pool.load([using("Four")]);
    const ids = new Map(library.mock.calls);
    expect([...ids.keys()].sort()).toEqual(["lib.Four", "lib.One", "lib.Three", "lib.Two"]);
    expect(ids.get("lib.Two")).toBe(ids.get("lib.One"));
    expect(new Set(["lib.One", "lib.Three", "lib.Four"].map((c) => ids.get(c))).size).toBe(3);
  });

  it("reads a dependency's class imported with its package's wildcard, asking each wildcard package until one has it", async () => {
    const library = vi.fn(async (fqn: string) =>
      fqn === "com.example.api.ApiConstant"
        ? `package com.example.api;
public final class ApiConstant { public static final String API_MANAGE = "/manage/api"; }`
        : null,
    );
    const text = `package com.acme.web;
import org.springframework.web.bind.annotation.*;
import com.example.api.*;
import com.example.later.*;
import static com.example.api.Other.*;
@RestController
@RequestMapping(ApiConstant.API_MANAGE + "/ruleFactor")
public class FactorController {
    @PostMapping("/insert") public void insert() {}
}`;
    expect(await paths(text, { ...project({}), libraryClass: library })).toEqual([
      "POST /manage/api/ruleFactor/insert",
    ]);
    // Its own package first, as Java does; the class of the static wildcard is looked up as on main.
    expect(library.mock.calls.map(([fqn]) => fqn)).toEqual([
      "com.example.api.Other",
      "com.acme.web.ApiConstant",
      "org.springframework.web.bind.annotation.ApiConstant",
      "com.example.api.ApiConstant",
    ]);
  });

  it("asks wildcard packages only for classes named on their own, after the unnamed package", async () => {
    const library = vi.fn(async (fqn: string) => {
      const [pkg, name] = fqn.includes(".") ? [fqn.slice(0, fqn.lastIndexOf(".")), fqn.split(".").pop()] : ["", fqn];
      const value = { "other.V1": "/other", Paths: "/unnamed", "other.Paths": "/other", "UPPER.Api": "/upper" }[fqn];
      return value
        ? `${pkg ? `package ${pkg};\n` : ""}public final class ${name} { public static final String X = "${value}"; }`
        : null;
    });
    const files = { ...project({}), libraryClass: library };
    // `V1` of `Paths.V1.X` is a member of `Paths`, not `other.V1`.
    const member = `package api;
import other.*;
@RestController
public class C {
    @GetMapping(Paths.V1.X) public void get() {}
}`;
    expect(await paths(member, files)).toEqual(["GET /"]);
    expect(library.mock.calls.map(([fqn]) => fqn)).not.toContain("other.V1");
    // The unnamed package comes before the wildcard; `UPPER.*` is a package, not a static import.
    const unnamed = `import other.*;
import UPPER.*;
@RestController
public class C {
    @GetMapping(Paths.X + Api.X) public void get() {}
}`;
    expect(await paths(unnamed, files)).toEqual(["GET /unnamed/upper"]);
  });

  it("lets a project class's nested class replace a jar's class found through a wildcard, not an imported one", async () => {
    const files = {
      ...project({
        "/p/src/main/java/api/Paths.java": `package api;
public final class Paths {
    public static final class V1 { public static final String X = "/nested"; }
}`,
      }),
      libraryClass: async (fqn: string) =>
        fqn === "other.V1"
          ? `package other;\npublic final class V1 { public static final String X = "/other"; }`
          : null,
    };
    // The jar's `other.V1` loads first, then `api.Paths` from the project brings its own `V1`.
    const top = parseSource(`package web;
import other.*;
@RestController
public class A { @GetMapping(V1.X) public void get() {} }`);
    const nested = parseSource(`package web;
import api.Paths;
@RestController
public class B { @GetMapping(Paths.V1.X) public void get() {} }`);
    const pool = new ConstantPool(files);
    await pool.load([top, nested]);
    const urls = controllersOf(nested, pool.resolverFor(nested)).flatMap((c) => c.endpoints.map((e) => e.paths));
    expect(urls).toEqual([["/nested"]]);

    // An explicit import of the jar's class keeps it, as before.
    const explicit = parseSource(`package web;
import other.V1;
@RestController
public class A { @GetMapping(V1.X) public void get() {} }`);
    const pool2 = new ConstantPool(files);
    await pool2.load([explicit, nested]);
    const kept = controllersOf(explicit, pool2.resolverFor(explicit)).flatMap((c) => c.endpoints.map((e) => e.paths));
    expect(kept).toEqual([["/other"]]);
  });

  it("takes a class of its own package before one a wildcard imports", async () => {
    const library = vi.fn(async (fqn: string) =>
      fqn === "api.Paths" || fqn === "other.Paths"
        ? `package ${fqn.split(".")[0]};
public final class Paths { public static final String ROOT = "/${fqn.split(".")[0]}"; }`
        : null,
    );
    const text = `package api;
import other.*;
@RestController
public class C {
    @GetMapping(Paths.ROOT) public void get() {}
}`;
    expect(await paths(text, { ...project({}), libraryClass: library })).toEqual(["GET /api"]);
  });

  it("follows static imports, superclasses and constants built from other classes", async () => {
    const files = project({
      ...defines,
      "/p/web/src/main/java/com/acme/web/Routes.java": `package com.acme.web;
import com.acme.common.AppServiceDefine;
public final class Routes {
    public static final String ORDERS = AppServiceDefine.API_WEBAPI_PREFIX + "/orders";
}`,
      "/p/web/src/main/java/com/acme/web/BaseController.java": `package com.acme.web;
public abstract class BaseController {
    protected static final String ITEMS = "/items";
}`,
    });
    const text = `package com.acme.web;
import static com.acme.web.Routes.ORDERS;
@RestController
@RequestMapping(ORDERS)
public class OrderController extends BaseController {
    @GetMapping(ITEMS + "/{id}")
    public Item item(@PathVariable String id) { return null; }
}`;
    expect(await paths(text, files)).toEqual(["GET /api/orders/items/{id}"]);
  });

  it("prefers the imported package when several classes share the name", async () => {
    const files = project({
      "/p/a/src/main/java/com/a/Paths.java": `package com.a;\npublic interface Paths { String ROOT = "/a"; }`,
      "/p/b/src/main/java/com/b/Paths.java": `package com.b;\npublic interface Paths { String ROOT = "/b"; }`,
    });
    const text = `package com.app;
import com.b.Paths;
@RestController
class C {
    @GetMapping(Paths.ROOT)
    String get() { return ""; }
}`;
    expect(await paths(text, files)).toEqual(["GET /b"]);
  });

  describe("when several files are loaded at the same time", () => {
    const constants = (name: string, value: string) =>
      `package com.acme;\npublic interface ${name} { String X = ${value}; }`;
    const controller = (name: string, constant: string) =>
      parseSource(`package com.acme;
@RestController
class ${name} { @GetMapping(${constant}.X) String get() { return ""; } }`);
    const pathOf = (pool: ConstantPool, file: ReturnType<typeof parseSource>) =>
      controllersOf(file, pool.resolverFor(file)).flatMap((c) => c.endpoints.flatMap((e) => e.paths));
    const chain = (names: string[], end = `"/end"`) =>
      Object.fromEntries(
        names.map((name, i) => [
          `/p/src/main/java/com/acme/${name}.java`,
          constants(name, names[i + 1] ? `${names[i + 1]}.X` : end),
        ]),
      );
    /** Loads again as long as something was found, as the editor does. */
    const loadFor = async (pool: ConstantPool, file: ReturnType<typeof parseSource>) => {
      let drawn = pathOf(pool, file);
      // oxlint-disable-next-line no-await-in-loop -- one load after the other
      while (await pool.load([file])) drawn = pathOf(pool, file);
      return drawn;
    };
    const lookups = (files: ConstantFiles) => vi.mocked(files.filesNamed).mock.calls.map(([name]) => name);

    it("completes each of them, looking each class up once", async () => {
      const files = project(chain(["One", "Two", "Three"]));
      const pool = new ConstantPool(files);
      const [a, b, c] = [controller("A", "One"), controller("B", "One"), controller("C", "Two")];
      expect(await Promise.all([a, b, c].map((file) => loadFor(pool, file)))).toEqual([["/end"], ["/end"], ["/end"]]);
      expect(lookups(files)).toEqual(["One.java", "Two.java", "Three.java"]);
      expect(await pool.load([a, b, c])).toBe(false);
      expect(lookups(files)).toHaveLength(3);
    });

    it("completes one that starts while a class further on is being looked up", async () => {
      const files = project(chain(["One", "Two"]));
      const read = files.read;
      let answer = () => {};
      files.read = async (path) => {
        if (path.endsWith("Two.java")) await new Promise<void>((resolve) => (answer = resolve));
        return read(path);
      };
      const pool = new ConstantPool(files);
      const first = pool.load([controller("A", "One")]);
      await vi.waitFor(() => expect(lookups(files)).toContain("Two.java"));
      const b = controller("B", "One");
      const second = loadFor(pool, b);
      await Promise.resolve();
      answer();
      expect(await Promise.all([first, second])).toEqual([true, ["/end"]]);
      expect(lookups(files)).toHaveLength(2);
    });

    it("completes one that waits for a class that does not exist meanwhile", async () => {
      const files = project(chain(["One", "Two"]));
      const names = vi.mocked(files.filesNamed);
      const find = names.getMockImplementation()!;
      let answer = () => {};
      names.mockImplementation(async (name) => {
        if (name === "Missing.java") await new Promise<void>((resolve) => (answer = resolve));
        return find(name);
      });
      const pool = new ConstantPool(files);
      const b = parseSource(`package com.acme;
@RestController
class B extends Missing { @GetMapping(One.X) String get() { return ""; } }`);
      const first = loadFor(pool, controller("A", "One"));
      const second = loadFor(pool, b);
      expect(await first).toEqual(["/end"]);
      answer();
      expect(await second).toEqual(["/end"]);
      expect(lookups(files).toSorted()).toEqual(["Missing.java", "Missing.kt", "One.java", "Two.java"]);
    });

    it.each(["Three.X + Other.X", "Other.X + Three.X"])(
      "waits for whichever call looks a class up: %s",
      async (path) => {
        const files = project({
          ...chain(["One", "Two", "Three", "Four"]),
          ...chain(["Other"], "Four.X"),
          ...chain(["Slow"], `"/s"`),
        });
        const names = vi.mocked(files.filesNamed);
        const find = names.getMockImplementation()!;
        let answer = () => {};
        names.mockImplementation(async (name) => {
          if (name === "Slow.java") await new Promise<void>((resolve) => (answer = resolve));
          return find(name);
        });
        const pool = new ConstantPool(files);
        const using = (name: string, constant: string) =>
          parseSource(`package com.acme;
@RestController
class ${name} { @GetMapping(${constant}) String get() { return ""; } }`);
        // Stops at the limit, before `Four`.
        await pool.load([using("A", "One.X")]);
        const other = pool.load([using("C", "Other.X + Slow.X")]);
        await vi.waitFor(() => expect(lookups(files)).toContain("Slow.java"));
        const b = loadFor(pool, using("B", path));
        await new Promise((resolve) => setTimeout(resolve));
        answer();
        expect(await b).toEqual(["/end/end"]);
        await other;
        expect(lookups(files).filter((name) => name === "Four.java")).toHaveLength(1);
      },
    );

    it("completes a caller that looks only once", async () => {
      const files = project(chain(["One", "Two", "Three"]));
      const pool = new ConstantPool(files);
      const b = controller("B", "One");
      const first = pool.load([controller("A", "One")]);
      await pool.loadAll([b]);
      expect(pathOf(pool, b)).toEqual(["/end"]);
      await first;
      expect(lookups(files)).toEqual(["One.java", "Two.java", "Three.java"]);
    });

    it("ends for classes that use each other", async () => {
      const files = project({ ...chain(["One", "Two"], "One.X"), ...chain(["Three"], "Three.X") });
      const pool = new ConstantPool(files);
      const all = [controller("A", "One"), controller("B", "Two"), controller("C", "Three")];
      expect(await Promise.all(all.map((file) => loadFor(pool, file)))).toEqual([["/"], ["/"], ["/"]]);
      expect(lookups(files).toSorted()).toEqual(["One.java", "Three.java", "Two.java"]);
    });

    it("follows no further than a single load does", async () => {
      const files = project(chain(["One", "Two", "Three", "Four", "Five"]));
      const pool = new ConstantPool(files);
      await Promise.all([pool.load([controller("A", "One")]), pool.load([controller("B", "One")])]);
      expect(lookups(files)).toEqual(["One.java", "Two.java", "Three.java"]);
      await pool.load([controller("C", "Three")]);
      expect(lookups(files)).toHaveLength(3);
    });

    it("does not ask again for a class whose lookup failed", async () => {
      const files = project(chain(["One", "Two"]));
      vi.mocked(files.filesNamed).mockImplementation(async (name) => {
        if (name === "Two.java") throw new Error("lost");
        return [`/p/src/main/java/com/acme/${name}`].filter((p) => p.endsWith("/One.java"));
      });
      const pool = new ConstantPool(files);
      const [a, b] = [controller("A", "One"), controller("B", "One")];
      expect(await Promise.all([pool.load([a]), pool.load([b])])).toEqual([true, true]);
      expect(await pool.load([a, b])).toBe(false);
      expect(lookups(files)).toEqual(["One.java", "Two.java"]);
      expect(pathOf(pool, b)).toEqual(["/"]);
    });
  });

  it("looks each class up once, and leaves out a constant no project file declares", async () => {
    const files = project(defines);
    const text = `@RestController
class C {
    @GetMapping(Missing.PATH)
    String a() { return ""; }
    @GetMapping(CockpitApiDefine.PATH_MAP)
    String b() { return ""; }
    @PostMapping(CockpitApiDefine.PATH_MAP + "/x")
    String c() { return ""; }
}`;
    expect(await paths(text, files)).toEqual(["GET /", "GET /map", "POST /map/x"]);
    expect(files.reads).toEqual(["/p/cockpit/src/main/java/com/acme/cockpit/CockpitApiDefine.java"]);
  });
});
