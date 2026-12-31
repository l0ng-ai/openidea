import { describe, expect, it } from "vitest";
import { goTypeFromJson, isGoTypeName } from "./jsonType";

const type = (json: string) => goTypeFromJson(json, "T");
/** The type of a field `v` holding each of `values` in turn, in an array of objects. */
const fieldType = (...values: string[]) =>
  type(`[${values.map((v) => `{"v": ${v}}`).join()}]`)!.match(/V +(\S+) +`json:"v"`/)?.[1];

describe("goTypeFromJson", () => {
  it("lays out nested structs, slices and tags like gofmt", () => {
    expect(
      type(`{
        "id": 7, "full_name": "Ann", "score": 1.5, "active": true,
        "address": {"city": "Oslo", "postalCode": "0150"},
        "tags": ["a"],
        "orders": [{"sku": "x", "qty": 1}, {"sku": "y", "note": "gift"}]
      }`),
    ).toBe(`type T struct {
	ID       int     \`json:"id"\`
	FullName string  \`json:"full_name"\`
	Score    float64 \`json:"score"\`
	Active   bool    \`json:"active"\`
	Address  struct {
		City       string \`json:"city"\`
		PostalCode string \`json:"postalCode"\`
	} \`json:"address"\`
	Tags   []string \`json:"tags"\`
	Orders []struct {
		Sku  string \`json:"sku"\`
		Qty  int    \`json:"qty,omitempty"\`
		Note string \`json:"note,omitempty"\`
	} \`json:"orders"\`
}`);
  });

  it("makes a slice type for an array", () => {
    expect(type(`[{"a": 1}]`)).toBe('type T []struct {\n\tA int `json:"a"`\n}');
    expect(type("[1, 2.5]")).toBe("type T []float64");
    expect(type("[]")).toBe("type T []any");
    expect(type("[[1], []]")).toBe("type T [][]int");
  });

  it("picks a number type that holds every value", () => {
    expect(fieldType("1", "-2")).toBe("int");
    expect(fieldType("2147483647")).toBe("int");
    expect(fieldType("1700000000000")).toBe("int64");
    expect(fieldType("18446744073709551615")).toBe("uint64");
    expect(fieldType("18446744073709551615", "-1")).toBe("float64");
    expect(fieldType("18446744073709551616")).toBe("float64");
    // encoding/json doesn't decode these into an int.
    expect(fieldType("1.0")).toBe("float64");
    expect(fieldType("1e3")).toBe("float64");
  });

  it("uses a pointer for a value that can be null, and any for null alone or mixed types", () => {
    expect(fieldType('"a"', "null")).toBe("*string");
    expect(type(`[{"v": null}, {"v": {"a": 1}}]`)).toContain("V *struct {");
    expect(fieldType("null", "[1]")).toBe("[]int");
    expect(fieldType("null")).toBe("any");
    expect(fieldType("1", '"a"')).toBe("any");
    expect(fieldType("{}")).toBe("map[string]any");
  });

  it("names the fields in Go style, exported and distinct", () => {
    const names = (json: string) => [...type(json)!.matchAll(/^\t(\S+) /gm)].map((m) => m[1]);
    expect(names(`{"userId": 1, "html_url": 1, "HTTPServer": 1, "FIRST_NAME": 1, "SKU": 1, "@type": 1}`)).toEqual([
      "UserID",
      "HTMLURL",
      "HTTPServer",
      "FirstName",
      "SKU",
      "Type",
    ]);
    expect(names(`{"2fa": 1, "имя": 1, "名前": 1, "$": 1}`)).toEqual(["X2fa", "Имя", "X名前", "X"]);
    expect(names(`{"MÜŞTERİ_ADI": 1}`)).toEqual(["MüşteriAdi"]);
    expect(names(`{"a_b": 1, "aB": 1, "a-b": 1, "AB2": 1}`)).toEqual(["AB", "AB2", "AB3", "AB22"]);
  });

  it("keeps the member order, repeated keys and escapes", () => {
    expect(type(`{"b": 1, "2": 1, "1": 1}`)).toMatch(/"b"[^]*"2"[^]*"1"/);
    expect(type(`{"a": 1, "a": "x"}`)).toBe('type T struct {\n\tA any `json:"a"`\n}');
    expect(type(String.raw`{"\u0061": "}\"]"}`)).toBe('type T struct {\n\tA string `json:"a"`\n}');
  });

  it("writes tags encoding/json reads back, or a map when a key fits in none", () => {
    expect(type(`{"-": 1}`)).toContain('`json:"-,"`');
    expect(type(`{"a,b": 1, "c": 2.5}`)).toBe("type T map[string]float64");
    expect(type(`{"": {"a": 1}, "x": {"b": 1}}`)).toBe(
      'type T map[string]struct {\n\tA int `json:"a,omitempty"`\n\tB int `json:"b,omitempty"`\n}',
    );
    expect(type(`{"a\`b": 1}`)).toBe("type T map[string]int");
  });

  it("reads strings of any length", () => {
    expect(type(JSON.stringify({ a: '\\"'.repeat(1_000_000), b: 1 }))).toMatch(/A string .*\n\tB int /);
  });

  it("rejects bare values and invalid JSON", () => {
    expect(type("1")).toBeNull();
    expect(type("null")).toBeNull();
    expect(() => type("{a: 1}")).toThrow(SyntaxError);
    expect(() => type("")).toThrow(SyntaxError);
  });
});

it("accepts Go identifiers as type names", () => {
  expect(["User", "user2", "_x", "Имя"].filter(isGoTypeName)).toHaveLength(4);
  expect(["", "2x", "a b", "a-b", "type", "_"].filter(isGoTypeName)).toEqual([]);
});
