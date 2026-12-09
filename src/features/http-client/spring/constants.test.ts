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
