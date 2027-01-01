import { describe, expect, it } from "vitest";
import { EditorSelection, EditorState } from "@codemirror/state";
import { selectionExpression } from "../editor/valueTooltip";
import {
  classifyValue,
  identifiersIn,
  inlineValue,
  pythonCollectionSize,
  shownValue,
  sortVariables,
  withoutNullElements,
} from "../values";
import { inlineValuesFor } from "../editor/execution";
import { frameLabel, frameName, groupFrames, isLibraryFrame, withoutArguments } from "../frames";
import type { StackFrame } from "@/platform/ipc";

describe("value classification", () => {
  it.each([
    ["42", "number"],
    ["-3.5e10", "number"],
    ["0x1F", "number"],
    ["297.00", "number"],
    ["10u32", "number"],
    ['"hello"', "string"],
    ["'x'", "string"],
    ["b'bytes'", "string"],
    ["null", "keyword"],
    ["None", "keyword"],
    ["true", "keyword"],
    ["undefined", "keyword"],
    ["{CreateOrderRequest@4127}", "object"],
    ["CreateOrderRequest@4127", "object"],
    ["[1, 2, 3]", "object"],
    ["Vec(3)", "object"],
    ["<function main at 0x10>", "object"],
    ["some text", "plain"],
    ["", "plain"],
  ])("%s → %s", (value, kind) => {
    expect(classifyValue(value)).toBe(kind);
  });

  it("uses the type name as a fallback for strings", () => {
    expect(classifyValue("hello", "str")).toBe("string");
    expect(classifyValue("hello", "Order")).toBe("plain");
  });

  it("flattens and truncates inline values", () => {
    expect(inlineValue("a\n  b")).toBe("a b");
    expect(inlineValue("x".repeat(80), 10)).toBe("xxxxxxxxx…");
  });

  it("finds identifiers outside string literals", () => {
    expect(identifiersIn('log.info("total " + total)')).toEqual(["log", "info", "total"]);
  });

  it("reads names in any script as one identifier", () => {
    expect(identifiersIn("größe = имя + 数量2 + 𝒳y")).toEqual(["größe", "имя", "数量2", "𝒳y"]);
    expect(identifiersIn('print("имя", e\u0301t)')).toEqual(["print", "e\u0301t"]);
  });

  it("formats inline values for known locals on a line", () => {
    const values = {
      req: "CreateOrderRequest@4127",
      total: "3",
      unused: "1",
    };
    const locals = (v: Record<string, string>) =>
      Object.fromEntries(
        Object.entries(v).map(([name, value]) => [
          name,
          { name, value, typeName: null, variablesReference: 0, evaluateName: name },
        ]),
      );
    expect(
      inlineValuesFor("fun create(req: CreateOrderRequest): OrderDto {", locals(values))
        ?.map((p) => p.text)
        .join(", "),
    ).toBe("req: CreateOrderRequest@4127");
    expect(inlineValuesFor("return 1", locals(values))).toBeNull();
  });

  it.each(Object.getOwnPropertyNames(Object.prototype))("only displays an own local named %s", (name) => {
    const variable = (value: string) => ({ name, value, typeName: null, variablesReference: 0, evaluateName: name });
    expect(inlineValuesFor(name, Object.fromEntries([["count", variable("40")]]))).toBeNull();
    expect(inlineValuesFor(name, Object.fromEntries([[name, variable("known")]]))?.[0]?.text).toBe(`${name}: known`);
    expect(inlineValuesFor(name, Object.create(Object.fromEntries([[name, variable("inherited")]])))).toBeNull();
  });
});

const frame = (id: number, path: string | null, hint: string | null = null, line = 9): StackFrame => ({
  id,
  name: `f${id}`,
  path,
  line,
  column: 0,
  presentationHint: hint,
});

describe("frames", () => {
  const root = "/proj";
  it("detects library frames", () => {
    expect(isLibraryFrame(frame(1, "/proj/src/a.py"), root)).toBe(false);
    expect(isLibraryFrame(frame(1, "/proj/node_modules/x/i.js"), root)).toBe(true);
    expect(isLibraryFrame(frame(1, "/usr/lib/python3/x.py"), root)).toBe(true);
    expect(isLibraryFrame(frame(1, null), root)).toBe(true);
    expect(isLibraryFrame(frame(1, "/proj/a.py", "subtle"), root)).toBe(true);
    expect(isLibraryFrame(frame(1, "/elsewhere/a.py"), root)).toBe(true);
  });

  it.each([
    "/usr/src/app",
    "/opt/shop",
    "/Library/WebServer/Documents/shop",
    "/home/me/go/pkg/mod/example.com/lib@v1.2.0",
  ])("shows the frames of a project in %s", (dir) => {
    expect(isLibraryFrame(frame(1, `${dir}/src/a.py`), dir)).toBe(false);
    expect(isLibraryFrame(frame(1, `${dir}/node_modules/x/i.js`), dir)).toBe(true);
    expect(isLibraryFrame(frame(1, `${dir}/.venv/lib/python3.12/site-packages/x.py`), dir)).toBe(true);
    expect(isLibraryFrame(frame(1, `${dir}-other/a.py`), dir)).toBe(true);
    expect(isLibraryFrame(frame(1, "/usr/lib/python3/x.py"), dir)).toBe(true);
  });

  it("shows the frames of a project's own usr folder", () => {
    expect(isLibraryFrame(frame(1, "/proj/usr/share/a.py"), root)).toBe(false);
  });

  it.each([
    ["/home/me/go", "/home/me/go/pkg/mod/example.com/lib@v1.2.0/a.go"],
    ["/home/me/.cargo", "/home/me/.cargo/registry/src/index/serde-1.0.0/lib.rs"],
    ["/home/me/go/pkg/mod/lib@v1.2.0", "/home/me/go/pkg/mod/lib@v1.2.0/go/pkg/mod/x/a.go"],
    ["/w/node_modules", "/w/node_modules/node_modules/x/i.js"],
  ])("detects packages below the project folder %s", (dir, path) => {
    expect(isLibraryFrame(frame(1, path), dir)).toBe(true);
    expect(isLibraryFrame(frame(1, `${dir}/src/a.go`), dir)).toBe(false);
  });

  it("detects library frames without a project folder", () => {
    expect(isLibraryFrame(frame(1, "/usr/lib/python3/x.py"), null)).toBe(true);
    expect(isLibraryFrame(frame(1, "/home/me/node_modules/x/i.js"), null)).toBe(true);
    expect(isLibraryFrame(frame(1, "/home/me/a.py"), null)).toBe(false);
  });

  it("collapses runs of library frames but keeps the top and selected frames", () => {
    const frames = [
      frame(1, "/proj/a.py"),
      frame(2, null),
      frame(3, null),
      frame(4, null),
      frame(5, "/proj/b.py"),
      frame(6, null),
    ];
    const items = groupFrames(frames, root, 1, false);
    expect(items.map((i) => (i.kind === "hidden" ? `hidden${i.count}` : i.frame.id))).toEqual([1, "hidden3", 5, 6]);
    const selected = groupFrames(frames, root, 3, false);
    expect(selected.map((i) => (i.kind === "hidden" ? `hidden${i.count}` : i.frame.id))).toEqual([1, 2, 3, 4, 5, 6]);
    expect(groupFrames(frames, root, 1, true)).toHaveLength(6);
  });

  it("labels frames with 1-based lines", () => {
    expect(frameLabel(frame(1, "/proj/a.py", null, 21))).toBe("f1:22");
    expect(frameLabel(frame(1, null))).toBe("f1");
  });

  it.each([
    ["Cart.add(Item,int)", "Cart.add"],
    ["Cart.main(String[])", "Cart.main"],
    ["Cart.<init>()", "Cart.<init>"],
    ["Shop.Cart.Add<T>(System.Func<int, (int, string)> f)", "Shop.Cart.Add<T>"],
    ["each(void (*)(int))", "each"],
    ["Adder::operator()(int)", "Adder::operator()"],
    ["Money::operator==(Money const&)", "Money::operator=="],
    ["operator<<(std::ostream&, Money const&)", "operator<<"],
    ["Money::operator bool()", "Money::operator bool"],
    ["Cart::total(int) const", "Cart::total const"],
    ["Cart::take() &&", "Cart::take &&"],
    ["main(int, char**) [opt]", "main [opt]"],
    ["Object.wait0(long)[native method]", "Object.wait0[native method]"],
  ])("drops the argument list of %s", (name, short) => {
    expect(withoutArguments(name)).toBe(short);
  });

  it.each([
    "main",
    "<module>",
    "main.(*Server).Handle",
    "com.shop.AppKt.main(App.kt:13)",
    "Adder::operator()",
    "(anonymous function)",
    "(anonymous)",
    "size(of:) -> ()",
    "Money::operator&",
    "a + (b)",
    "broken)",
    "",
  ])("keeps the frame name '%s'", (name) => {
    expect(withoutArguments(name)).toBe(name);
  });

  it.each([
    [true, true, "/p/App.kt", "AppKt.main(App.kt:13)"],
    [false, true, "/p/App.kt", "AppKt.main"],
    [true, false, "/p/App.kt", "AppKt.main"],
    [false, false, "/p/App.kt", "AppKt.main"],
    [false, true, null, "AppKt.main, App.kt"],
    [true, false, null, "AppKt.main:13"],
    [false, false, null, "AppKt.main"],
  ])("with lines %s and files %s, kotlin-lsp's position in a frame at %s", (lineNumbers, fileNames, path, shown) => {
    const f = { ...frame(1, path), name: "AppKt.main(App.kt:13)" };
    expect(frameName(f, { lineNumbers, fileNames, argumentTypes: true })).toBe(shown);
  });
});

describe("sortVariables", () => {
  const names = (vs: { name: string }[]) => vs.map((v) => v.name);
  it("sorts by name, case-insensitively and with numbers compared numerically", () => {
    expect(names(sortVariables([{ name: "b" }, { name: "item10" }, { name: "A" }, { name: "item2" }]))).toEqual([
      "A",
      "b",
      "item2",
      "item10",
    ]);
  });
  it("keeps array elements in index order", () => {
    const items = [{ name: "[0]" }, { name: "[1]" }, { name: "[10]" }, { name: "[2]" }];
    expect(names(sortVariables(items))).toEqual(["[0]", "[1]", "[10]", "[2]"]);
  });
});

describe("selectionExpression", () => {
  const at = (doc: string, from: number, to: number) =>
    selectionExpression(EditorState.create({ doc, selection: EditorSelection.single(from, to) }));
  it("takes a one-line selection", () => {
    expect(at("total += item.price", 9, 19)).toEqual({ from: 9, text: "item.price" });
  });
  it("ignores empty, blank, multi-line and multiple selections", () => {
    expect(at("a + b", 2, 2)).toBeNull();
    expect(at("a   b", 1, 4)).toBeNull();
    expect(at("a\nb", 0, 3)).toBeNull();
    const multi = EditorState.create({
      doc: "a + b",
      selection: EditorSelection.create([EditorSelection.range(0, 1), EditorSelection.range(4, 5)]),
      extensions: EditorState.allowMultipleSelections.of(true),
    });
    expect(selectionExpression(multi)).toBeNull();
  });
});

describe("shown values", () => {
  it.each([
    ["String[0]@9", "String[]", { label: "{String[0]@9}", text: "[]" }],
    ["int[3]@12", "int[]", { label: "{int[3]@12}", text: "" }],
    ["HashMap@10 size=1", "HashMap", { label: "{HashMap@10}", text: "size = 1" }],
    ["ArrayList@15 size=0", "java.util.ArrayList", { label: "{ArrayList@15}", text: "size = 0" }],
    ["Db@21", "Db", { label: "{Db@21}", text: "" }],
    ["com.example.Library@1", "Library", { label: "{Library@1}", text: "" }],
    ['HashMap$Node@31 "a":"b"', "HashMap$Node", { label: null, text: '"a" -> "b"', entry: true }],
    ['HashMap$Node@32 "a:b":"c"', "HashMap$Node", { label: null, text: '"a:b" -> "c"', entry: true }],
    ['TreeMap$Entry@33 1:"x"', "TreeMap$Entry", { label: null, text: '1 -> "x"', entry: true }],
    ['"hello"', "String", { label: null, text: '"hello"' }],
    ["42", "int", { label: "{int}", text: "42" }],
    // Other debuggers' values keep their text and type.
    ["Foo@1", "Bar", { label: "{Bar}", text: "Foo@1" }],
    ["{'a': 1}", "dict", { label: "{dict}", text: "{'a': 1}" }],
    ["0x1000", null, { label: null, text: "0x1000" }],
  ])("%s {%s}", (value, type, shown) => {
    expect(shownValue(value, type)).toEqual(shown);
  });
});

describe("withoutNullElements", () => {
  it("counts Python containers only when their repr is complete", () => {
    expect(pythonCollectionSize("{'a': 1, 'b': 2}", "dict")).toBe(2);
    expect(pythonCollectionSize("['x', 'y', [1, 2]]", "list")).toBe(3);
    expect(pythonCollectionSize("(1,)", "tuple")).toBe(1);
    expect(pythonCollectionSize("()", "tuple")).toBe(0);
    expect(pythonCollectionSize("{1, 2}", "set")).toBe(2);
    expect(pythonCollectionSize("set()", "set")).toBe(0);
    expect(pythonCollectionSize("{'a': [1, 2], 'b': {'c': 3}}", "dict")).toBe(2);
    expect(pythonCollectionSize("{'a': 'x, y', 'b': '['}", "dict")).toBe(2);
    expect(pythonCollectionSize('["a, b", "c"]', "list")).toBe(2);
    expect(pythonCollectionSize("[1, 2, 3, ...]", "list")).toBeNull();
    expect(pythonCollectionSize("[1, 2", "list")).toBeNull();
    expect(pythonCollectionSize("1, 2", "tuple")).toBeNull();
    expect(pythonCollectionSize("'a:b'", "str")).toBeNull();
    expect(pythonCollectionSize("{'a': 1}", null)).toBeNull();
  });

  const row = (ownerType: string | null, name: string, value: string, typeName: string | null = null) => ({
    name,
    value,
    typeName,
    ownerType,
  });
  const hidden = (...args: Parameters<typeof row>) => withoutNullElements([row(...args)]).length === 0;

  it("drops the nulls of each debugger", () => {
    expect(hidden("Order[]", "0", "null", "Order")).toBe(true);
    expect(hidden("ArrayList", "0", "null", "Object")).toBe(true);
    expect(hidden("list", "00", "None", "NoneType")).toBe(true);
    expect(hidden("[]*main.Order", "[0]", "*main.Order nil", "*main.Order")).toBe(true);
    expect(hidden("[]interface {}", "[0]", "interface {} nil", "interface {}")).toBe(true);
    const order = "*github.com/acme/shop/order.Order";
    expect(hidden(`[]${order}`, "[0]", "*order.Order nil", order)).toBe(true);
    expect(hidden("[]func(int) error", "[0]", "nil", "func(int) error")).toBe(true);
    for (const type of ["chan func()", "map[string]func(int) (int, error)", "interface { Read() int }"])
      expect(hidden(`[]${type}`, "[0]", `${type} nil`, type), type).toBe(true);
    expect(hidden("Order *[4]", "[0]", "0x0000000000000000", "Order *")).toBe(true);
    expect(hidden("Order *const[8]", "[0]", "0x0000000000000000", "Order *const")).toBe(true);
    expect(hidden("void (*[32])(int)", "[0]", "0x0000000000000000", "void (*)(int)")).toBe(true);
    expect(hidden("*mut Order[2]", "[0]", "<null>", "*mut Order")).toBe(true);
    expect(hidden("string[,]", "[0, 1]", "null", "string")).toBe(true);
    // Dart sends no types.
    expect(hidden(null, "[0]", "null")).toBe(true);
    expect(hidden("std::vector<Order *>", "[0]", "nullptr", "Order *")).toBe(true);
  });

  it("keeps values that only look like null", () => {
    expect(hidden("String[]", "0", '"null"', "String")).toBe(false);
    expect(hidden("list", "0", "'None'", "str")).toBe(false);
    expect(hidden("int[]", "0", "0", "int")).toBe(false);
    expect(hidden("unsigned long[2]", "[0]", "0x0", "unsigned long")).toBe(false);
    expect(hidden("Array", "0", "undefined", "undefined")).toBe(false);
    expect(hidden("[]main.Err", "[0]", "main.Err nil pointer", "main.Err")).toBe(false);
    expect(hidden("std::vector<Align>", "[0]", "None", "Align")).toBe(false);
    expect(hidden("[]error", "[0]", "error(*main.MyErr) nil", "error(*main.MyErr)")).toBe(false);
    const repo = "main.Repo[int](*main.MemRepo)";
    expect(hidden("[]main.Repo[int]", "[0]", `${repo} nil`, repo)).toBe(false);
    expect(hidden("[]interface {}", "[0]", "interface {}(func()) nil", "interface {}(func())")).toBe(false);
  });

  it("keeps null fields and the null values of maps", () => {
    expect(hidden("Order", "customer", "null", "Customer")).toBe(false);
    expect(hidden(null, "0", "null", "Order")).toBe(false);
    for (const map of [
      "dict",
      "defaultdict",
      "map[int]*main.Order",
      "*map[int][2]string",
      "Hash",
      "Object",
      "java.util.HashMap",
      "Dictionary<int, string[]>",
      "Map<int, List<String>>",
    ])
      expect(hidden(map, "1", "null"), map).toBe(false);
  });

  it("keeps nulls under numbers that don't count from 0, except in an array", () => {
    expect(hidden("Cache", "42", "None", "NoneType")).toBe(false);
    expect(hidden("main.Orders", "42", "*main.Order nil", "int: *main.Order")).toBe(false);
    expect(hidden("MoreItemsRange", "100", "None", "NoneType")).toBe(true);
    // A sparse JavaScript array has no rows for its holes.
    expect(hidden("Array", "2", "null", "object")).toBe(true);
  });

  it("drops the nulls of lists and arrays of maps", () => {
    for (const list of [
      "HashMap[]",
      "Object[3]",
      "[]map[int]string",
      "[2]map[int]string",
      "List<Map<String, String>>",
      "Dictionary<int, string>[]",
      "HashSet",
    ])
      expect(hidden(list, "0", "null"), list).toBe(true);
  });

  it("keeps the other rows in order", () => {
    const rows = [
      row("list", "special variables", ""),
      row("list", "0", "None", "NoneType"),
      row("list", "1", "5"),
      row("list", "2", "None", "NoneType"),
      row("list", "len()", "3"),
    ];
    expect(withoutNullElements(rows).map((r) => r.name)).toEqual(["special variables", "1", "len()"]);
    expect(withoutNullElements([])).toEqual([]);
  });
});
