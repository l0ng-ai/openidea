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
  return controllersOf(file, pool.resolverFor(file)).flatMap((c) =>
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
    expect(library).toHaveBeenCalledWith("com.example.api.ApiConstant");
    // A class it doesn't import is never looked up in the libraries.
    expect(library.mock.calls.every(([fqn]) => fqn.startsWith("com.example.api."))).toBe(true);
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
