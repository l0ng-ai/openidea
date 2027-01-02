import { java } from "@codemirror/lang-java";
import { EditorState } from "@codemirror/state";
import { expect, it } from "vitest";
import { javaJson, selectedJavaType } from "./javaJson";

const path = "/app/src/demo/Service.java";
const empty = { read: async () => null };

it("accepts Java class declarations and references but not a variable, comment or partial name", () => {
  const doc = 'class Order { Order order; String label = "Order"; /* Order */ }';
  const selected = (from: number, length = 5) =>
    selectedJavaType(
      EditorState.create({ doc, selection: { anchor: from, head: from + length }, extensions: [java()] }),
    );
  expect(selected(doc.indexOf("Order"))).toBe("Order");
  expect(selected(doc.indexOf("Order order"))).toBe("Order");
  expect(selected(doc.indexOf("order"))).toBeNull();
  expect(selected(doc.indexOf("Order"), 3)).toBeNull();
  expect(selected(doc.indexOf('"Order"') + 1)).toBeNull();
  expect(selected(doc.lastIndexOf("Order"))).toBeNull();
});

it("resolves an imported DTO across modules with inherited fields and nested records", async () => {
  const files: Record<string, string> = {
    "/app/src/demo/Order.java": "package demo; class Order { int unrelated; }",
    "/api/src/model/Order.java": `package model;
      public class Order extends Base {
        private static final long serialVersionUID = 42;
        String title = "example";
        boolean valid;
        int min, max;
        String[] codes;
        List<String> tags;
        Address address;
        Map<String, String> attributes;
      }`,
    "/api/src/model/Base.java": "package model; class Base { long id; }",
    "/api/src/model/Address.java": "package model; record Address(String street, int zip) {}",
  };
  const json = await javaJson(path, "package demo; import model.Order; class Service { Order order; }", "Order", {
    read: async (file) => files[file] ?? null,
    filesNamed: async (name) => Object.keys(files).filter((file) => file.endsWith("/" + name)),
  });
  expect(JSON.parse(json!)).toEqual({
    id: 0,
    title: "",
    valid: false,
    min: 0,
    max: 0,
    codes: [],
    tags: [],
    address: { street: "", zip: 0 },
    attributes: {},
  });
});

it("does not copy unresolved types and terminates on recursive model fields", async () => {
  expect(await javaJson(path, "class Service {}", "Unknown", empty)).toBeNull();
  const text = "class Node { int id; Node next; }";
  expect(JSON.parse((await javaJson(path, text, "Node", empty))!)).toEqual({ id: 0, next: { id: 0, next: {} } });
});

it("uses JSON field names and excludes ignored, static and transient fields", async () => {
  const text = `class User {
    @JsonProperty("user_id") long id;
    @JsonIgnore String secret;
    @JsonIgnore(false) boolean visible;
    @JsonProperty("constructor") String label;
    transient String cache;
    static String shared;
  }`;
  const reads: string[] = [];
  const json = await javaJson(path, text, "User", {
    read: async (file) => {
      reads.push(file);
      return null;
    },
  });
  expect(JSON.parse(json!)).toEqual({ user_id: 0, visible: false, constructor: "" });
  expect(reads).toEqual([]);
});
