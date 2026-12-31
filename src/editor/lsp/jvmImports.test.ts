import { describe, expect, it } from "vitest";
import { declaredNames, importedNames, narrowByImports, packageOf, receiverTypes } from "./jvmImports";

const classes = ["com.example.a.User", "com.example.b.User", "com.example.User"];
const narrow = (text: string, language = "java", candidates = classes) =>
  narrowByImports(language, text, "User", candidates, (fqn) => fqn);

describe("narrowByImports", () => {
  it("takes the class a single-type import names", () => {
    expect(narrow("package com.example;\n\nimport com.example.a.User;\n")).toEqual(["com.example.a.User"]);
    expect(narrow("package other\n\nimport com.example.b.User\n", "kotlin")).toEqual(["com.example.b.User"]);
  });

  it("then the file's own package, then an on-demand import", () => {
    expect(narrow("package com.example;\nimport com.example.a.*;\n")).toEqual(["com.example.User"]);
    expect(narrow("package other;\nimport com.example.b.*;\n")).toEqual(["com.example.b.User"]);
  });

  it("keeps every candidate when nothing singles one out", () => {
    expect(narrow("package other;\n")).toEqual(classes);
    // An imported class the candidates lack shadows the package's own one.
    expect(narrow("package com.example;\nimport org.acme.User;\n")).toEqual(classes);
    expect(narrow("import com.example.a.User;", "typescript")).toEqual(classes);
    // Unknown packages can't match.
    expect(narrowByImports("java", "import com.example.a.User;", "User", ["x", "y"], () => null)).toEqual(["x", "y"]);
  });

  it("ignores static imports", () => {
    expect(narrow("package other;\nimport static com.example.a.User;\nimport com.example.b.*;\n")).toEqual([
      "com.example.b.User",
    ]);
  });

  it("reads Scala's import selectors", () => {
    const scala = (text: string) => narrow(`package other\n\n${text}\n`, "scala");
    expect(scala("import com.example.b.{Order, User}")).toEqual(["com.example.b.User"]);
    expect(scala("import com.example.b.{\n  Order, // the {new} one, moved\n  User,\n}")).toEqual([
      "com.example.b.User",
    ]);
    expect(scala("import com.example.a.Order, com.example.b.{Item, User}")).toEqual(["com.example.b.User"]);
    expect(scala("import com.example.b.{Order => _, _}")).toEqual(["com.example.b.User"]);
    expect(scala("import com.example.b.{given, *}")).toEqual(["com.example.b.User"]);
    // Not the classes the import leaves out or hides.
    expect(scala("import com.example.b.{Order}")).toEqual(classes);
    expect(scala("import com.example.a.{User => _, _}\nimport com.example.b._")).toEqual(["com.example.b.User"]);
    // An unfinished selector list doesn't swallow the imports below it.
    expect(scala("import com.example.a.{Order\nimport com.example.b.User\nclass X { User }")).toEqual([
      "com.example.b.User",
    ]);
  });

  it("doesn't take a renamed import for the class's own name", () => {
    const text = "package com.example\n\nimport com.example.a.User as Person\n";
    expect(narrow(text, "kotlin")).toEqual(["com.example.User"]);
    expect(narrow("import com.example.a.{User => Person, _}\nimport com.example.b._\n", "scala")).toEqual([
      "com.example.b.User",
    ]);
  });

  it("reads names in any script", () => {
    expect(packageOf("package com.範例;\n")).toBe("com.範例");
    expect(importedNames("import com.範例.École;\n", "École")).toEqual(["com.範例.École"]);
    expect(importedNames("import com.example.{École => É}\n", "É")).toEqual(["com.example.École"]);
  });

  it("reads an import with a comment after it", () => {
    expect(narrow("package other;\nimport com.example.a.User; // the old one\n")).toEqual(["com.example.a.User"]);
    expect(narrow("package other\nimport com.example.a.User /* old */\n", "kotlin")).toEqual(["com.example.a.User"]);
  });

  it("isn't thrown off by the code around an import", () => {
    expect(narrow("package com.example;\nimport \nimport com.example.b.User;\n")).toEqual(["com.example.b.User"]);
    const script = '@file:DependsOn("libs/*.jar")\nimport com.example.b.User\n/** Docs. */\nclass X\n';
    expect(narrow(script, "kotlin")).toEqual(["com.example.b.User"]);
    expect(narrow("/*\nimport com.example.b.User;\n*/\nimport com.example.a.User;\n")).toEqual(["com.example.a.User"]);
  });

  it("knows what a renamed import stands for", () => {
    for (const statement of [
      "import com.example.a.User as Person",
      "import com.example.a.User /* legacy */ as Person",
      "import com.example.a.{User => Person}",
      "import com.example.a.{Order, User as Person}",
    ]) {
      const imported = importedNames(statement, "Person");
      expect(imported).toEqual(["com.example.a.User"]);
      expect(declaredNames(imported, "Person")).toEqual(["User"]);
      // The class's own name means it only inside the import itself.
      expect(importedNames(statement, "User")).toEqual([]);
      expect(importedNames(statement, "User", statement.indexOf("User"))).toEqual(["com.example.a.User"]);
    }
    expect(declaredNames([], "Person")).toEqual(["Person"]);
    // Kotlin overloads can share a name.
    const overloads = importedNames("import b.serialize as encode\nimport a.encode\n", "encode");
    expect(declaredNames(overloads, "encode")).toEqual(["serialize", "encode"]);
  });

  it("reads a name in an import by that import alone", () => {
    const swap = "import com.example.a.{User => Person, Person => Human}";
    expect(importedNames(swap, "Person", swap.indexOf("Person"))).toEqual(["com.example.a.User"]);
    expect(importedNames(swap, "Person", swap.lastIndexOf("Person"))).toEqual(["com.example.a.Person"]);
    const hidden = "import com.example.a.{User => _, _}";
    expect(importedNames(hidden, "User", hidden.indexOf("User"))).toEqual(["com.example.a.User"]);
    const segment = "import com.x.toJson as json\nimport com.example.json.Mapper";
    expect(importedNames(segment, "json", segment.lastIndexOf("json"))).toEqual([]);
  });

  it("reads the package declaration", () => {
    expect(packageOf("// header\npackage com.example.a;\n\nclass X {}")).toBe("com.example.a");
    expect(packageOf("class X {}")).toBe("");
  });
});

describe("receiverTypes", () => {
  const types = (marked: string, language = "java") =>
    receiverTypes(language, marked.replace("|", ""), marked.indexOf("|"));

  it("reads the declared types of the variable before the dot", () => {
    expect(types("class C { @Autowired private LineService service; void f() { service.|run(); } }")).toEqual([
      "LineService",
    ]);
    expect(types("class C { LineService service; void f() { return this.service\n  .|run(); } }")).toEqual([
      "LineService",
    ]);
    expect(types("void f(final a.b.Repo<User, Long> repo) { repo.|find(); }")).toEqual(["Repo"]);
    expect(types("for (Order o : orders) o.|pay();")).toEqual(["Order"]);
    expect(types("class C(private val service: LineService) { fun f() = service?.|run() }", "kotlin")).toEqual([
      "LineService",
    ]);
    expect(types("void f() { LineService.|run(); }")).toEqual(["LineService"]);
  });

  it("keeps every type a name is declared with", () => {
    expect(types("class C { A x; void f(B x) {} void g() { x.|run(); } }")).toEqual(["A", "B"]);
  });

  it("gives up when the file doesn't tell", () => {
    expect(types("var service = find(); service.|run();")).toBeNull();
    expect(types("A x; void f() { var x = find(); x.|run(); }")).toBeNull();
    expect(types("// LineService service;\nreturn service; service.|run();")).toBeNull();
    expect(types("LineService service; other().service.|run();")).toBeNull();
    expect(types("this.|run();")).toBeNull();
    expect(types("find().|run();")).toBeNull();
  });
});
