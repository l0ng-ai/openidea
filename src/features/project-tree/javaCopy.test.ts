import { afterEach, describe, expect, it, vi } from "vitest";
import { commands, type DocumentInfo } from "@/platform/ipc";
import { copiedJavaType, renameCopiedJavaType, renameJavaTypeEdits } from "./javaCopy";

const SOURCE = `package a;

/** Foo, the original. */
public class Foo extends Base<Foo> {
  static final Foo INSTANCE = new Foo();
  private Foo() { this(1); }
  Foo(int x) {}
  static Foo of() { return Foo.INSTANCE; }
  Object me() { return Foo.this; }
  String s = "Foo"; // Foo
  List<Foo> all = Foo.list(Foo::of);
  void Foo() {}
}
class Helper { Foo f; }
`;

function apply(text: string, edits: { from: number; to: number; insert: string }[]): string {
  return [...edits].reverse().reduce((t, e) => t.slice(0, e.from) + e.insert + t.slice(e.to), text);
}

describe("copying a Java source (#5647)", () => {
  afterEach(() => vi.restoreAllMocks());

  it("renames the type, its constructors and references, not strings, comments or a same-named method", () => {
    const out = apply(SOURCE, renameJavaTypeEdits(SOURCE, "Foo", "Bar"));
    expect(out).toContain("public class Bar extends Base<Bar> {");
    expect(out).toContain("static final Bar INSTANCE = new Bar();");
    expect(out).toContain("private Bar() { this(1); }");
    expect(out).toContain("  Bar(int x) {}");
    expect(out).toContain("static Bar of() { return Bar.INSTANCE; }");
    expect(out).toContain("return Bar.this;");
    expect(out).toContain('String s = "Foo"; // Foo');
    expect(out).toContain("/** Foo, the original. */");
    expect(out).toContain("List<Bar> all = Bar.list(Bar::of);");
    expect(out).toContain("void Foo() {}");
    expect(out).toContain("class Helper { Bar f; }");
  });

  const rename = (text: string) => apply(text, renameJavaTypeEdits(text, "Foo", "Bar"));

  it("renames an annotation type with its uses, not an element of the same name", () => {
    const source = `package a;
@Foo(1) @a.Foo @other.Foo public @interface Foo {
  int value() default Foo.ONE;
  int ONE = 1;
  Foo[] all() default {@Foo, @Foo(2)};
  String Foo() default "";
  @Foo.In @interface In {}
}`;
    expect(rename(source)).toBe(`package a;
@Bar(1) @a.Bar @other.Foo public @interface Bar {
  int value() default Bar.ONE;
  int ONE = 1;
  Bar[] all() default {@Bar, @Bar(2)};
  String Foo() default "";
  @Bar.In @interface In {}
}`);
  });

  it("renames an annotation type that declares an enum", () => {
    expect(rename("@interface Foo { enum Mode { A } Mode value() default Foo.Mode.A; Foo[] all(); }")).toBe(
      "@interface Bar { enum Mode { A } Mode value() default Bar.Mode.A; Bar[] all(); }",
    );
  });

  it("renames the compact constructor of a record", () => {
    expect(rename("record Foo(int x) { @A public Foo { check(x); } Foo() { this(1); } }")).toBe(
      "record Bar(int x) { @A public Bar { check(x); } Bar() { this(1); } }",
    );
  });

  it("renames a qualifier whose dot is further on", () => {
    const source = `class Foo {
  Object a = Foo
          .builder()
          .build();
  Object b = Foo /* the type */ // here
    .X;
  Object c = a.Foo
          .X;
  int Foo = 1;
  int d = Foo /* . */ + 1;
}`;
    expect(rename(source)).toBe(
      source.replace("class Foo", "class Bar").replace("a = Foo", "a = Bar").replace("b = Foo", "b = Bar"),
    );
  });

  describe("types of the same name declared elsewhere", () => {
    it.each([
      ["a superclass", "class Foo extends other.Foo {}", "class Bar extends other.Foo {}"],
      ["a generic superclass", "class Foo extends other.Foo<Foo> {}", "class Bar extends other.Foo<Bar> {}"],
      ["an annotated type", "class Foo { other.@A Foo f; }", "class Bar { other.@A Foo f; }"],
      ["a constructor call", "class Foo { Object o = new other.Foo(); }", "class Bar { Object o = new other.Foo(); }"],
      ["a static member", "class Foo { int i = other.Foo.X; }", "class Bar { int i = other.Foo.X; }"],
      ["a method reference", "class Foo { F f = other.Foo::of; }", "class Bar { F f = other.Foo::of; }"],
      ["a class literal", "class Foo { Class<?> c = other.Foo.class; }", "class Bar { Class<?> c = other.Foo.class; }"],
      ["a static import", "import static other.Foo.X;\nclass Foo {}", "import static other.Foo.X;\nclass Bar {}"],
      ["a nested type's import", "import other.Foo.In;\nclass Foo {}", "import other.Foo.In;\nclass Bar {}"],
      ["a field", "class Foo { int i = this.Foo.x; }", "class Bar { int i = this.Foo.x; }"],
      ["a member class", "class Foo { Object o = p.new Foo(); }", "class Bar { Object o = p.new Foo(); }"],
      [
        "a generic member class",
        "class Foo { Object o = p.new Foo<A>(); }",
        "class Bar { Object o = p.new Foo<A>(); }",
      ],
      [
        "a generic constructor of a member class",
        "class Foo { Object o = p.new <A>Foo(); }",
        "class Bar { Object o = p.new <A>Foo(); }",
      ],
      ["a package", "package Foo.x;\nimport Foo.y.Z;\nclass Foo {}", "package Foo.x;\nimport Foo.y.Z;\nclass Bar {}"],
    ])("keeps %s", (_, source, renamed) => {
      expect(rename(source)).toBe(renamed);
    });

    it("renames the type qualified with the file's own package", () => {
      const source = `package a.b;
import static a.b.Foo.X;
class Foo extends Base<a.b.Foo> { Object o = a . /* c */ b.Foo.of(new a.b.Foo(), a.b.@A Foo::new, a.Foo.X); }`;
      expect(rename(source)).toBe(`package a.b;
import static a.b.Bar.X;
class Bar extends Base<a.b.Bar> { Object o = a . /* c */ b.Bar.of(new a.b.Bar(), a.b.@A Bar::new, a.Foo.X); }`);
    });

    it("keeps a nested or local type of the same name with its references", () => {
      const source = `class Foo { Helper.Foo h; Foo f; }
class Helper { static class Foo { Foo() {} } Foo f = new Foo(); }
enum E { A { Foo f; }; class Foo {} }
class Local { Foo f; void m() { class Foo {} new Foo(); } }`;
      expect(rename(source)).toBe(`class Bar { Helper.Foo h; Bar f; }
class Helper { static class Foo { Foo() {} } Foo f = new Foo(); }
enum E { A { Foo f; }; class Foo {} }
class Local { Bar f; void m() { class Foo {} new Foo(); } }`);
    });

    it("keeps a nested annotation type or record of the same name with its references", () => {
      const source = `class Foo { Foo f; }
class Helper { @interface Foo {} @Foo int x; }
class Point { record Foo(int x) { Foo { } } Foo f; }
record Header(@Foo int x, Foo y) { @interface Foo {} }`;
      expect(rename(source)).toBe(source.replace("class Foo { Foo f; }", "class Bar { Bar f; }"));
    });

    it("renames what a nested or local type does not hide", () => {
      const source = `package a;
class Foo {}
class Helper { static class Foo {} a.Foo outer = new a.Foo(); }
class Local { void m() { Foo.of(); class Foo {} new Foo(); } Local() { Foo.of(); class Foo {} new Foo(); } }`;
      expect(rename(source)).toBe(`package a;
class Bar {}
class Helper { static class Foo {} a.Bar outer = new a.Bar(); }
class Local { void m() { Bar.of(); class Foo {} new Foo(); } Local() { Bar.of(); class Foo {} new Foo(); } }`);
    });
  });

  it("leaves a file that declares no top-level type of the old name", () => {
    expect(renameJavaTypeEdits("class Other { Foo f; }", "Foo", "Bar")).toEqual([]);
  });

  it("renames only between two Java names that differ", () => {
    expect(copiedJavaType("Foo.java", "FooCopy.java")).toEqual({ oldName: "Foo", newName: "FooCopy" });
    expect(copiedJavaType("Foo.java", "Foo copy.java")).toBeNull();
    expect(copiedJavaType("Foo.java", "Foo.java")).toBeNull();
    expect(copiedJavaType("Foo.kt", "Bar.kt")).toBeNull();
    expect(copiedJavaType("Foo.java", "Bar.txt")).toBeNull();
  });

  it("saves the renamed copy through a document", async () => {
    const info = { id: 4, version: 1, text: "public class Foo { Foo() {} }\n" } as DocumentInfo;
    const open = vi.spyOn(commands, "docOpen").mockResolvedValue({ status: "ok", data: info });
    const edit = vi.spyOn(commands, "docEdit").mockResolvedValue({ status: "ok", data: 2 } as never);
    const save = vi.spyOn(commands, "docSave").mockResolvedValue({ status: "ok", data: null } as never);
    const close = vi.spyOn(commands, "docClose").mockResolvedValue({ status: "ok", data: null } as never);
    await renameCopiedJavaType("/p/src/Foo.java", "/p/src/FooCopy.java");
    expect(open).toHaveBeenCalledWith("/p/src/FooCopy.java");
    expect(edit).toHaveBeenCalledWith(4, 1, {
      changes: [
        { from: 13, to: 16, insert: "FooCopy" },
        { from: 19, to: 22, insert: "FooCopy" },
      ],
    });
    expect(save).toHaveBeenCalledWith(4);
    expect(close).toHaveBeenCalledWith(4);
  });

  it("does not open a copy that keeps its name", async () => {
    const open = vi.spyOn(commands, "docOpen");
    await renameCopiedJavaType("/p/a/Foo.java", "/p/b/Foo.java");
    expect(open).not.toHaveBeenCalled();
  });
});
