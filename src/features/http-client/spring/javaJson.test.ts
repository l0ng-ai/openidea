import { java } from "@codemirror/lang-java";
import { EditorState } from "@codemirror/state";
import { expect, it } from "vitest";
import { javaJson, selectedJavaType, selectedKotlinType } from "./javaJson";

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

it("recognizes Kotlin declarations and type references without treating arbitrary selections as types", () => {
  const doc = `data class Order(val id: Long)
    fun read(order: Order?, list: List<Order>) = Order(1)
    val label = "Order" // Order
    /* class Order */
    fun compare(a: Int, order: Int, b: Int) = maxOf(a, order, b)
    @field:JsonProperty("id") val id = 0
    val lookup: Map<String, Order> = emptyMap()
    val Order = 1`;
  const selected = (start: number, length = 5) => {
    const state = EditorState.create({ doc, selection: { anchor: start, head: start + length } });
    return selectedKotlinType(state);
  };
  expect(selected(doc.indexOf("Order"))).toBe("Order");
  expect(selected(doc.indexOf("Order?"))).toBe("Order");
  expect(selected(doc.indexOf("Order>"))).toBe("Order");
  expect(selected(doc.indexOf("Order(1"))).toBe("Order");
  expect(selected(doc.indexOf("order:"))).toBeNull();
  expect(selected(doc.indexOf("Order"), 3)).toBeNull();
  expect(selected(doc.indexOf('"Order"') + 1)).toBeNull();
  expect(selected(doc.indexOf("// Order") + 3)).toBeNull();
  expect(selected(doc.indexOf("Order */"))).toBeNull();
  expect(selected(doc.indexOf("order, b"))).toBeNull();
  expect(selected(doc.indexOf("JsonProperty"), 12)).toBeNull();
  expect(selected(doc.indexOf("Order> ="))).toBe("Order");
  expect(selected(doc.lastIndexOf("Order"))).toBeNull();
});

it.each([
  ["fun f(v: demo.Order) {}", "demo.Order"],
  ["fun f(v: Any) = v as? Order", "Order"],
  ["val v: Triple<Int, Order, String>? = null", "Order"],
  ["val v: Triple<List<Int>, Order?, String>? = null", "Order"],
  ["/* outer /* inner */ class Order */", null],
  ["/* outer /* inner */ class Order", null],
  ["fun f() = call(a, Order, b)", null],
  ["fun f() = service.Order()", null],
  ["@field:demo.Order val x = 1", null],
  ["val v: Order.Item? = null", null],
])("checks the Kotlin type context in %s", (doc, expected) => {
  const anchor = doc.indexOf("Order");
  const state = EditorState.create({ doc, selection: { anchor, head: anchor + 5 } });
  expect(selectedKotlinType(state)).toBe(expected);
});

it("resolves a qualified Kotlin type before same-named local and imported classes", async () => {
  const text = `package app
    import other.Order
    fun f(v: demo.Order) {}`;
  const reader = {
    read: async (file: string) =>
      file === "/src/demo/Order.kt"
        ? "package demo\n/* outer /* nested */ class Order(val fake: String) */\ndata class Order(val id: Long)"
        : null,
  };
  const json = await javaJson("/src/app/Service.kt", text, "demo.Order", reader);
  expect(json).toBe(JSON.stringify({ id: 0 }, null, 2));
  const local = "package app\nclass Order(val local: Boolean)";
  expect(await javaJson("/src/app/Service.kt", local, "demo.Order", reader)).toBe(json);
  expect(await javaJson("/src/app/Service.kt", local, "missing.Order", reader)).toBeNull();
});

it("skips nested comments only in Kotlin sources", async () => {
  const text = "/* outer /* inner */ class Order {}";
  expect(await javaJson("/src/Order.kt", text, "Order", empty)).toBeNull();
  expect(await javaJson("/src/Order.java", text, "Order", empty)).toBe("{}");
});

it("renders Kotlin data classes, nullable nested DTOs and collection placeholders", async () => {
  const text = `package demo
    import model.Buyer
    data class Order(
      @field:JsonProperty("order_id") val id: Long,
      var buyer: Buyer? = null,
      val tags: List<String> = emptyList(),
      val attributes: Map<String, String>,
      @get:JsonIgnore val secret: String,
      @Transient val cache: String = "",
      val avatar: ByteArray?
    )`;
  const json = await javaJson("/src/demo/Order.kt", text, "Order", {
    read: async (file) =>
      file === "/src/model/Buyer.kt" ? "package model\ndata class Buyer(val name: String, val member: Boolean)" : null,
  });
  expect(JSON.parse(json!)).toEqual({
    order_id: 0,
    buyer: { name: "", member: false },
    tags: [],
    attributes: {},
    avatar: "",
  });
});

it("skips Kotlin constructor inputs that are not properties and honors body annotations", async () => {
  const text = `class Message(raw: String, val value: String) {
    @JsonIgnore var internalNote: String = ""
    @field:JsonProperty("retry_count") var retries: Int = 0
    companion object { const val CODE = "demo" }
  }`;
  const json = await javaJson("/src/Message.kt", text, "Message", empty);
  expect(JSON.parse(json!)).toEqual({ value: "", retry_count: 0 });
});

it("limits recursive Kotlin properties and skips non-class declarations", async () => {
  const text = `data class Node(val value: Int, val next: Node?)
    annotation class Marker(val label: String)
    interface Api
    object Registry`;
  const json = await javaJson("/src/Node.kt", text, "Node", empty);
  expect(JSON.parse(json!)).toEqual({ value: 0, next: { value: 0, next: {} } });
  expect(await javaJson("/src/Node.kt", text, "Marker", empty)).toBeNull();
  expect(await javaJson("/src/Node.kt", text, "Api", empty)).toBeNull();
  expect(await javaJson("/src/Node.kt", text, "Registry", empty)).toBeNull();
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
