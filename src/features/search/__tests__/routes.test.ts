import { describe, expect, it } from "vitest";
import type { EndpointEntry } from "@/workbench/contributions";
import { matchRoutes } from "../everywhere/routes";

const route = (over: Partial<EndpointEntry> = {}): EndpointEntry => ({
  method: "POST",
  url: "/deeplink/menu/search",
  controller: "DeepLinkController",
  methodName: "searchMenus",
  path: "/p/tg-tenant-server/src/main/java/DeepLinkController.java",
  rel: "tg-tenant-server/src/main/java/DeepLinkController.java",
  line: 45,
  col: 4,
  ...over,
});

const routes: EndpointEntry[] = [
  route(),
  route({
    method: "GET",
    url: "/deeplink/menu/{menuId}",
    methodName: "getMenuDetail",
    line: 52,
    col: 4,
  }),
];

describe("endpoints in Search Everywhere", () => {
  it("finds any-method plugin routes and displays an optional handler or framework", () => {
    const entry = route({ method: "*", controller: "Rails", methodName: "", framework: "Rails", handler: undefined });
    expect(matchRoutes([entry], "GET /deeplink/menu/search", 5).items[0]?.container).toBe("Rails");
    expect(matchRoutes([{ ...entry, handler: "Menus#search" }], "Menus#search", 5).items[0]?.container).toBe(
      "Menus#search",
    );
  });
  it("finds a controller method by the request path it answers", () => {
    for (const query of [
      "/deeplink/menu/search",
      "deeplink/menu/search",
      "/tg-tenant/deeplink/menu/search",
      "POST /tg-tenant/deeplink/menu/search",
      "post /deeplink/menu/search",
    ]) {
      const { items } = matchRoutes(routes, query, 5);
      expect(items[0]?.container, query).toBe("DeepLinkController.searchMenus");
      expect(items[0]?.display, query).toBe("POST /deeplink/menu/search");
    }
  });

  it("honours an HTTP method prefix", () => {
    expect(matchRoutes(routes, "GET /deeplink/menu/x", 5).items).toEqual([]);
    expect(matchRoutes(routes, "GET /deeplink/menu", 5).items[0]?.container).toBe("DeepLinkController.getMenuDetail");
  });

  it("finds it by controller or method name too", () => {
    expect(matchRoutes(routes, "searchMenus", 5).items[0]?.container).toBe("DeepLinkController.searchMenus");
    expect(matchRoutes(routes, "DeepLinkController.getMenuDetail", 5).items[0]?.container).toBe(
      "DeepLinkController.getMenuDetail",
    );
    expect(matchRoutes(routes, "deeplink", 5).items).toHaveLength(2);
  });

  it("ranks a full path match ahead of another controller with the same method name", () => {
    const sameMethod = [
      route({
        url: "/api/open/v1/seal/fetchSignResult",
        controller: "LegacyController",
        methodName: "fetchSignResult",
        path: "/p/src/LegacyController.java",
      }),
      route({
        url: "/api/open/v2/seal/fetchSignResult",
        controller: "ExampleController",
        methodName: "fetchSignResult",
        path: "/p/src/ExampleController.java",
      }),
    ];
    expect(matchRoutes(sameMethod, "/api/open/v2/seal/fetchSignResult", 5).items[0]?.container).toBe(
      "ExampleController.fetchSignResult",
    );
    expect(matchRoutes(sameMethod, "fetchSignResult", 5).items).toHaveLength(2);
  });

  it("highlights the matched path after a letter that lower-cases to two code units", () => {
    // "İ".toLowerCase() is "i̇" (two code units), which shifted the highlight one letter right.
    const turkish = [route({ method: "GET", url: "/api/İller/{id}/ilçeler", methodName: "ilceler" })];
    const highlighted = (query: string) => {
      const hit = matchRoutes(turkish, query, 5).items[0]!;
      return hit.indices.map((i) => hit.display[i]).join("");
    };
    expect(highlighted("ilçeler")).toBe("ilçeler");
    expect(highlighted("/api/İller")).toBe("api/İller");
    expect(highlighted("iller")).toBe("İller");
    expect(highlighted("GET /api/İller/{id}/ilçeler")).toBe("api/İller/{id}/ilçeler");
  });

  it("says nothing for an empty or unrelated query", () => {
    expect(matchRoutes(routes, "", 5).items).toEqual([]);
    expect(matchRoutes(routes, "   ", 5).items).toEqual([]);
    expect(matchRoutes(routes, "unrelated-thing", 5).items).toEqual([]);
  });
});
