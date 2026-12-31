import { Text } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import type { EndpointEntry } from "@/workbench/contributions";
import { endpointsFor, requestPathAt } from "./urlNavigation";

const entry = (method: string, url: string, methodName = "handler"): EndpointEntry => ({
  method,
  url,
  controller: "C",
  methodName,
  path: "/p/C.java",
  rel: "C.java",
  line: 3,
  col: 4,
});

describe("request URL navigation", () => {
  const doc = Text.of([
    "### 读取本区配置",
    "GET http://localhost:19210/api/cockpit/config?x=1",
    "Content-Type: application/json",
    "",
    "###",
    "POST {{host}}/api/orders/{{id}}/items",
    "http://localhost:8080/health",
    "GET /relative/path",
  ]);
  const at = (line: number, col: number) => doc.line(line).from + col;

  it("finds the method and the path of the URL under the caret", () => {
    const get = requestPathAt(doc, at(2, 30));
    expect(get).toMatchObject({ method: "GET", path: "/api/cockpit/config" });
    expect(doc.sliceString(get!.from, get!.to)).toBe("/api/cockpit/config");
    expect(requestPathAt(doc, at(6, 20))).toMatchObject({ method: "POST", path: "/api/orders/{{id}}/items" });
    expect(requestPathAt(doc, at(7, 5))).toMatchObject({ method: "GET", path: "/health" });
    expect(requestPathAt(doc, at(8, 8))).toMatchObject({ method: "GET", path: "/relative/path" });
    expect(requestPathAt(doc, at(1, 5))).toBeNull();
    expect(requestPathAt(doc, at(3, 5))).toBeNull();
    expect(requestPathAt(doc, at(2, 1))).toBeNull();
  });

  it("matches the endpoint by method, path variables and a context path", () => {
    const endpoints = [
      entry("GET", "/api/cockpit/config", "getConfig"),
      entry("POST", "/api/cockpit/config", "saveConfig"),
      entry("POST", "/api/orders/{id}/items", "addItem"),
      entry("GET", "/files/**", "file"),
      entry("*", "/any", "any"),
    ];
    const names = (method: string, path: string) => endpointsFor(endpoints, method, path).map((e) => e.methodName);
    expect(names("GET", "/api/cockpit/config")).toEqual(["getConfig"]);
    expect(names("POST", "/api/orders/{{id}}/items")).toEqual(["addItem"]);
    expect(names("POST", "/api/orders/42/items")).toEqual(["addItem"]);
    expect(names("GET", "/files/a/b.txt")).toEqual(["file"]);
    expect(names("DELETE", "/any")).toEqual(["any"]);
    expect(names("GET", "/app/api/cockpit/config")).toEqual(["getConfig"]);
    expect(names("PUT", "/api/cockpit/config")).toEqual([]);
    expect(names("GET", "/api/cockpit")).toEqual([]);
  });

  it("matches a path whose % isn't valid percent-encoding", () => {
    const endpoints = [
      entry("GET", "/api/discounts/active", "active"),
      entry("GET", "/api/discounts/{name}", "discount"),
      entry("GET", "/api/discounts/{name}/items", "items"),
      entry("GET", "/reports/100%/summary", "summary"),
      entry("GET", "/a b", "space"),
    ];
    const names = (path: string) => endpointsFor(endpoints, "GET", path).map((e) => e.methodName);
    expect(names("/api/discounts/50%")).toEqual(["discount"]);
    expect(names("/api/discounts/50%/items")).toEqual(["items"]);
    expect(names("/shop/api/discounts/50%/items")).toEqual(["items"]);
    // `%D6%D0` is GBK, not UTF-8.
    expect(names("/api/discounts/%D6%D0")).toEqual(["discount"]);
    expect(names("/reports/100%/summary")).toEqual(["summary"]);
    expect(names("/reports/99%/summary")).toEqual([]);
    expect(names("/50%/unknown")).toEqual([]);
    // Valid escapes are still decoded.
    expect(names("/a%20b")).toEqual(["space"]);
    expect(names("/%61pi/discounts/active")).toEqual(["active", "discount"]);
  });

  it("matches path variables that are only a part of their segment", () => {
    const endpoints = [
      entry("GET", "/reports/{name}.json", "json"),
      entry("GET", "/calendar/{year}-{month}/events", "month"),
      entry("GET", "/archive/{year:\\d{4}}-{month:\\d{2}}", "archive"),
      entry("GET", "/years/{year:\\d{4}}", "year"),
      entry("GET", "/tags/{name:[^{]+}", "tag"),
      entry("GET", "/jobs/{id}:cancel", "cancel"),
      entry("GET", "/pages/*.html", "page"),
      entry("GET", "/c++/{id}(draft)", "draft"),
      entry("GET", "/open/{id", "unclosed"),
    ];
    const names = (path: string) => endpointsFor(endpoints, "GET", path).map((e) => e.methodName);
    expect(names("/reports/sales.json")).toEqual(["json"]);
    expect(names("/shop/reports/sales.json")).toEqual(["json"]);
    expect(names("/reports/{{name}}.json")).toEqual(["json"]);
    expect(names("/reports/{{report}}")).toEqual(["json"]);
    expect(names("/reports/%D0%B8%D1%8E%D0%BB%D1%8C.json")).toEqual(["json"]);
    expect(names("/reports/50%.json")).toEqual(["json"]);
    expect(names("/calendar/2026-12/events")).toEqual(["month"]);
    expect(names("/archive/2026-12")).toEqual(["archive"]);
    expect(names("/years/2026")).toEqual(["year"]);
    expect(names("/tags/java")).toEqual(["tag"]);
    expect(names("/jobs/42:cancel")).toEqual(["cancel"]);
    expect(names("/pages/index.html")).toEqual(["page"]);
    expect(names("/c++/7(draft)")).toEqual(["draft"]);
    expect(names("/open/{id")).toEqual(["unclosed"]);

    // The text around the variables is literal, and a variable is never empty.
    expect(names("/reports/sales.xml")).toEqual([]);
    expect(names("/reports/sales-json")).toEqual([]);
    expect(names("/reports/sales.json.bak")).toEqual([]);
    expect(names("/reports/.json")).toEqual([]);
    expect(names("/reports/2026/sales.json")).toEqual([]);
    expect(names("/calendar/2026/events")).toEqual([]);
    expect(names("/ccc/7(draft)")).toEqual([]);
    expect(names("/open/42")).toEqual([]);
  });
});
