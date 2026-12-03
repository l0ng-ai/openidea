import { describe, expect, it, vi } from "vitest";
import { indentUnit } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import {
  baseName,
  cppGenerateEntries,
  enclosingRecord,
  generateCppConstructor,
  generateCppEquality,
  generateCppGetters,
  generateCppGettersAndSetters,
  generateCppSetters,
  generateCppStreamOutput,
  recordFields,
} from "./generate";
import { maskCode } from "./scan";

// The chooser picks every member offered.
vi.mock("../../memberChooser", () => ({
  chooseMembers: async (_view: unknown, { members }: { members: Array<{ id: string }> }) => members.map((m) => m.id),
}));

const fieldsOf = (src: string, at = src.indexOf("@")) => {
  const text = src.replace("@", " ");
  const masked = maskCode(text);
  const rec = enclosingRecord(masked, at);
  return rec ? { rec, fields: recordFields(masked, rec) } : null;
};

const view = (doc: string) => {
  const at = doc.indexOf("@");
  const v = new EditorView({
    state: EditorState.create({ doc: doc.replace("@", ""), extensions: indentUnit.of("    ") }),
  });
  v.dispatch({ selection: { anchor: at } });
  return v;
};

const run = async (doc: string, generate: (view: EditorView) => Promise<void>) => {
  const v = view(doc);
  await generate(v);
  return v.state.doc.toString();
};

describe("C++ class reading", () => {
  it("masks comments, literals and preprocessor lines without moving offsets", () => {
    const src = "int a; // {\n#define X {\nconst char *s = \"}\";\n/* { */ char c = '{';";
    const masked = maskCode(src);
    expect(masked.length).toBe(src.length);
    expect(masked).not.toMatch(/[{}]/);
    expect(masked).toContain("int a;");
  });

  it("finds the class around the caret, not a function or namespace", () => {
    const src = "namespace ns {\nclass Outer : public Base {\n  struct Inner { int x; };\n  void f() { @ }\n};\n}";
    expect(fieldsOf(src)?.rec).toMatchObject({ kind: "class", name: "Outer" });
    expect(fieldsOf("namespace ns { @ }")).toBeNull();
    expect(fieldsOf("void f() { @ }")).toBeNull();
    expect(fieldsOf("template <typename T>\nstruct Box final { T value; @ };")?.rec.name).toBe("Box");
  });

  it("lists non-static data members, leaving out methods, types and statics", () => {
    const src = `class Person {
public:
    Person() : age_(0), tags_{} {}
    explicit Person(int a) : age_(a) { if (a) {} }
    std::string name() const;
    using Id = int;
    enum class Kind { A, B };
    static int count;
    static constexpr int max = 3;
private:
    std::string name_; // the name
    int age_ = 0;
    const int id_{1};
    double x, *y;
    std::vector<std::pair<int, int>> pairs_;
    std::function<void(int)> callback_;
    int &ref_;
    unsigned flags : 3;
    int arr_[4];
    mutable bool cached_ = false;
    @
};`;
    expect(fieldsOf(src)!.fields).toEqual([
      { name: "name_", type: "std::string", readOnly: false },
      { name: "age_", type: "int", readOnly: false },
      { name: "id_", type: "const int", readOnly: true },
      { name: "x", type: "double", readOnly: false },
      { name: "y", type: "double *", readOnly: false },
      { name: "pairs_", type: "std::vector<std::pair<int, int>>", readOnly: false },
      { name: "ref_", type: "int &", readOnly: true },
      { name: "flags", type: "unsigned", readOnly: false },
      { name: "cached_", type: "bool", readOnly: false },
    ]);
  });

  it("strips member prefixes and suffixes from accessor names", () => {
    expect(["m_value", "mValue", "_value", "value_", "value", "m", "_"].map(baseName)).toEqual([
      "value",
      "value",
      "value",
      "value",
      "value",
      "m",
      "_",
    ]);
  });
});

describe("C++ Generate", () => {
  it("writes a constructor initializing the fields", async () => {
    const out = await run("class Point {\n    int x_;\n    std::string name_;\n@\n};", generateCppConstructor);
    expect(out).toBe(
      [
        "class Point {",
        "    int x_;",
        "    std::string name_;",
        "",
        "public:",
        "    Point(int x, const std::string &name) : x_(x), name_(name) {}",
        "};",
      ].join("\n"),
    );
  });

  it("makes a one-argument constructor explicit", async () => {
    const out = await run("struct Id {\n    long value;@\n};", generateCppConstructor);
    expect(out).toContain("    explicit Id(long value) : value(value) {}\n};");
    expect(out).not.toContain("public:");
  });

  it("writes getters by value for scalars and by const reference otherwise", async () => {
    const out = await run(
      "class C {\npublic:\n    int count_;\n    bool enabled;\n    std::string name_;\n    const char *label;@\n};",
      generateCppGetters,
    );
    expect(out).toContain("    int getCount() const {\n        return count_;\n    }");
    expect(out).toContain("    bool isEnabled() const {\n        return enabled;\n    }");
    expect(out).toContain("    const std::string &getName() const {\n        return name_;\n    }");
    expect(out).toContain("    const char *getLabel() const {\n        return label;\n    }");
    expect(out).not.toContain("public:\n    int getCount");
  });

  it("writes setters, using this-> when the parameter has the field's name, and none for const fields", async () => {
    const out = await run(
      "struct S {\n    int value;\n    std::string name_;\n    const int id = 1;@\n};",
      generateCppSetters,
    );
    expect(out).toContain("    void setValue(int value) {\n        this->value = value;\n    }");
    expect(out).toContain("    void setName(const std::string &name) {\n        name_ = name;\n    }");
    expect(out).not.toContain("setId");
  });

  it("skips accessors that already exist", async () => {
    const out = await run(
      "struct S {\n    int a;\n    int b;\n    int getA() const { return a; }@\n};",
      generateCppGettersAndSetters,
    );
    expect(out).not.toMatch(/getA\(\) const \{\n/);
    expect(out).toContain("void setA(int a)");
    expect(out).toContain("int getB() const");
    expect(out).toContain("void setB(int b)");
  });

  it("writes equality operators", async () => {
    const out = await run("struct P {\n    int x;\n    int y;@\n};", generateCppEquality);
    expect(out).toContain(
      "    bool operator==(const P &other) const {\n        return x == other.x &&\n            y == other.y;\n    }",
    );
    expect(out).toContain("    bool operator!=(const P &other) const {\n        return !(*this == other);\n    }");
  });

  it("writes a stream output operator and includes <ostream>", async () => {
    const out = await run('#include "p.h"\n\nstruct P {\n    int x;\n    int y;@\n};', generateCppStreamOutput);
    expect(out.startsWith('#include "p.h"\n#include <ostream>\n')).toBe(true);
    expect(out).toContain(
      '    friend std::ostream &operator<<(std::ostream &os, const P &obj) {\n        return os << "x: " << obj.x << " y: " << obj.y;\n    }',
    );
    const kept = await run("#include <iostream>\nstruct P {\n    int x;@\n};", generateCppStreamOutput);
    expect(kept.match(/#include/g)).toHaveLength(1);
  });

  it("keeps the fields after a constructor with brace initializers", () => {
    const src = "class P {\n    P(int a, int b) : a_{a}, b_{b} {}\n    int a_;\n    int b_;\n@\n};";
    expect(fieldsOf(src)!.fields.map((f) => f.name)).toEqual(["a_", "b_"]);
  });

  it("offers nothing inside an enum class", () => {
    expect(fieldsOf("enum class Color {\n    Red, @Green\n};")).toBeNull();
    expect(cppGenerateEntries(view("enum struct E { A,@ B };"), "cpp")).toEqual([]);
  });

  it("includes <ostream> after a header's #pragma once or include guard", async () => {
    const pragma = await run("#pragma once\n\nstruct P {\n    int x;@\n};", generateCppStreamOutput);
    expect(pragma.startsWith("#pragma once\n#include <ostream>\n\nstruct P {")).toBe(true);
    const guard = await run("#ifndef P_H\n#define P_H\nstruct P {\n    int x;@\n};\n#endif", generateCppStreamOutput);
    expect(guard.startsWith("#ifndef P_H\n#define P_H\n#include <ostream>\nstruct P {")).toBe(true);
  });

  it("puts members of a one-line struct on lines of their own", async () => {
    const out = await run("struct P { int x;@ };", generateCppGetters);
    expect(out).toBe("struct P { int x; \n\n    int getX() const {\n        return x;\n    }\n};");
  });

  it("offers its entries in C++ classes, and in headers opened as C only for C++ code", () => {
    expect(cppGenerateEntries(view("class A {\n    int x;@\n};"), "cpp").map((e) => e.id)).toContain(
      "cpp.generateGetter",
    );
    expect(cppGenerateEntries(view("int main() {@}"), "cpp")).toEqual([]);
    expect(cppGenerateEntries(view("struct A {\n    int x;@\n};"), "c")).toEqual([]);
    expect(cppGenerateEntries(view("class A {\n    int x;@\n};"), "c")).not.toEqual([]);
  });

  it("greys out the accessors no field needs", () => {
    const disabled = (doc: string) =>
      Object.fromEntries(
        cppGenerateEntries(view(doc), "cpp").map((e) => [e.id.replace("cpp.generate", ""), e.disabled]),
      );
    // No fields: only the accessors are disabled (a constructor or operator== of nothing still compiles).
    expect(disabled("class A {\npublic:\n    void run();@\n};")).toEqual({
      Constructor: undefined,
      Getter: "No fields to generate getters for",
      Setter: "No fields to generate setters for",
      GetterAndSetter: "No fields to generate getters and setters for",
      Equality: undefined,
      StreamOutput: undefined,
    });
    // A const field has a getter already and can't have a setter.
    expect(disabled("struct A {\n    const int id = 1;\n    int getId() const { return id; }@\n};")).toMatchObject({
      Getter: "No fields to generate getters for",
      Setter: "No fields to generate setters for",
      GetterAndSetter: "No fields to generate getters and setters for",
    });
    // A call to getName() in a method body is not a getName member.
    expect(
      disabled("class P {\n    int name_;\n    bool same(const P &o) const { return o.getName() == getName(); }@\n};"),
    ).toMatchObject({ Getter: undefined });
    // A field with a getter still needs its setter.
    expect(disabled("struct A {\n    int x;\n    int getX() const { return x; }@\n};")).toMatchObject({
      Getter: "No fields to generate getters for",
      Setter: undefined,
      GetterAndSetter: undefined,
    });
  });
});
