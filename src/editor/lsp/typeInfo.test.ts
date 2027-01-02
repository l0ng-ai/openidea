import { describe, expect, it } from "vitest";
import { extractTypeInfo, typeFromSignature } from "./typeInfo";
import { IMPLEMENT_TITLE, OVERRIDE_TITLE } from "./actions";

const md = (value: string) => ({ kind: "markdown", value });

describe("expression type info", () => {
  it("splits the type off variable signatures", () => {
    expect(typeFromSignature("(local var) x: number")).toBe("number");
    expect(typeFromSignature("let mut v: Vec<i32>")).toBe("Vec<i32>");
    expect(typeFromSignature("(property) a.b?: string")).toBe("string");
    expect(typeFromSignature("const f: (a: number) => void")).toBe("(a: number) => void");
    expect(typeFromSignature("x: int = 3")).toBe("int");
    expect(typeFromSignature("var count int")).toBe("int");
    expect(typeFromSignature("fn add(a: i32, b: i32) -> i32")).toBe("fn add(a: i32, b: i32) -> i32");
    expect(typeFromSignature("String name")).toBe("String name");
  });

  it("reads the signature block of a hover, skipping module paths", () => {
    expect(extractTypeInfo(md("```rust\ncrate::util\n```\n\n```rust\nlet n: usize\n```\n---\nDocs"))).toEqual({
      text: "usize",
      language: "rust",
    });
    expect(extractTypeInfo(md("```typescript\nconst a: string[]\n```"))).toEqual({
      text: "string[]",
      language: "typescript",
    });
    expect(extractTypeInfo(md("```java\npublic static int foo(String name)\n```"))).toEqual({
      text: "int",
      language: "java",
    });
    expect(extractTypeInfo(md("```csharp\npublic async Task<List<int>> GetAsync(int id)\n```"))).toEqual({
      text: "Task<List<int>>",
      language: "csharp",
    });
    expect(extractTypeInfo(md("```cpp\nconst std::string& name() const\n```"))).toEqual({
      text: "const std::string&",
      language: "cpp",
    });
    expect(extractTypeInfo(md("Just prose with `T` inline"))).toEqual({ text: "T", language: null });
    expect(extractTypeInfo({ kind: "plaintext", value: "\nint x\nmore" })).toEqual({ text: "int x", language: null });
    expect(extractTypeInfo(md("   "))).toBeNull();
    expect(extractTypeInfo(null)).toBeNull();
  });

  it("splits the return or field type off Java signatures", () => {
    expect(typeFromSignature("public static int foo(String name)", "java")).toBe("int");
    expect(typeFromSignature("private final Map<String, Integer> cache = new HashMap<>()", "java")).toBe(
      "Map<String, Integer>",
    );
    expect(typeFromSignature("java.util.List<String> items", "java")).toBe("java.util.List<String>");
    expect(typeFromSignature("@Override public <T extends Number> T get(Class<T> c)", "java")).toBe("T");
    expect(typeFromSignature("public String read() throws IOException", "java")).toBe("String");
    expect(typeFromSignature("int values[]", "java")).toBe("int[]");
    expect(typeFromSignature("public void run()", "java")).toBe("void");
    // Constructors have no return type: the class name is the type.
    expect(typeFromSignature("public Foo(int a)", "java")).toBe("Foo");
    // Declarations and whole expressions stay as written.
    expect(typeFromSignature("public class Foo", "java")).toBe("public class Foo");
    expect(typeFromSignature("return foo(x)", "java")).toBe("return foo(x)");
  });

  it("splits the return or field type off C# signatures", () => {
    expect(typeFromSignature("public async Task<List<int>> GetAsync(int id)", "csharp")).toBe("Task<List<int>>");
    expect(typeFromSignature("public string? Name { get; set; }", "csharp")).toBe("string?");
    expect(typeFromSignature("public Dictionary<string, int> Map", "csharp")).toBe("Dictionary<string, int>");
    expect(typeFromSignature("public (int, string) Tuple()", "csharp")).toBe("(int, string)");
    expect(typeFromSignature("public int[][] Jagged", "csharp")).toBe("int[][]");
    expect(typeFromSignature("public event EventHandler Clicked", "csharp")).toBe("EventHandler");
    expect(typeFromSignature("public const int Max = 3", "csharp")).toBe("int");
    expect(typeFromSignature('public string Name => "x";', "csharp")).toBe("string");
    expect(typeFromSignature("namespace Foo.Bar", "csharp")).toBe("namespace Foo.Bar");
  });

  it("splits the return or field type off C and C++ signatures", () => {
    expect(typeFromSignature("std::vector<int> foo(int a) const", "cpp")).toBe("std::vector<int>");
    expect(typeFromSignature("const char *name", "cpp")).toBe("const char *");
    expect(typeFromSignature("std::string& ref", "cpp")).toBe("std::string&");
    expect(typeFromSignature("static constexpr int kMax = 10", "cpp")).toBe("int");
    expect(typeFromSignature("auto f() -> int", "cpp")).toBe("int");
    expect(typeFromSignature("std::map<int, std::string> f()", "cpp")).toBe("std::map<int, std::string>");
    expect(typeFromSignature("void Foo::bar(int x)", "cpp")).toBe("void");
    expect(typeFromSignature("Foo::Foo(int x)", "cpp")).toBe("Foo");
    expect(typeFromSignature("std::function<void(int)> cb", "cpp")).toBe("std::function<void(int)>");
    expect(typeFromSignature("const std::string& get() const", "cpp")).toBe("const std::string&");
    expect(typeFromSignature("template <typename T> T id(T x)", "cpp")).toBe("T");
    // Function pointers and declarations stay as written.
    expect(typeFromSignature("int (*fp)(int)", "cpp")).toBe("int (*fp)(int)");
    expect(typeFromSignature("class Foo", "cpp")).toBe("class Foo");
    expect(typeFromSignature("return x", "cpp")).toBe("return x");
  });
});

describe("implement / override titles", () => {
  it.each([
    ["Implement missing members", true, false],
    ["Implement interface 'Runnable'", true, false],
    ["Add missing trait items", true, false],
    ["Add unimplemented methods", true, false],
    ["Add all missing methods", true, false],
    ["Override/Implement Methods...", true, true],
    ["Override toString()", false, true],
    ["Extract method", false, false],
    ["Add import", false, false],
    ["Add missing imports", false, false],
    ["Add all missing imports", false, false],
  ])("%s", (title, implement, override) => {
    expect(IMPLEMENT_TITLE.test(title)).toBe(implement);
    expect(OVERRIDE_TITLE.test(title)).toBe(override);
  });
});
