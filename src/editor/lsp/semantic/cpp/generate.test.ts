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
      { name: "callback_", type: "std::function<void(int)>", readOnly: false },
      { name: "ref_", type: "int &", readOnly: true },
      { name: "flags", type: "unsigned", readOnly: false },
      { name: "arr_", type: "int", array: "[4]", readOnly: false },
      { name: "cached_", type: "bool", readOnly: false },
    ]);
  });

  it("reads fields with brackets in their type, size or initializer", () => {
    const names = (body: string) =>
      fieldsOf(`struct S {\n${body}\n@\n};`)!.fields.map((f) => [f.type, f.name, f.array ?? ""].join("|"));
    expect(names("int a[1 << 3], b, *c[N > 2 ? 4 : 2];")).toEqual([
      "int|a|[1 << 3]",
      "int|b|",
      "int *|c|[N > 2 ? 4 : 2]",
    ]);
    expect(names("char buf[sizeof(int)] = {0};\nfloat m[2][3], w;")).toEqual(["char|buf|[sizeof(int)]", "float|w|"]);
    expect(names("std::function<void()> f = [this](int a) { run(a); };\nint n;")).toEqual([
      "std::function<void()>|f|",
      "int|n|",
    ]);
    expect(names("std::unique_ptr<FILE, int (*)(FILE *)> file;")).toEqual([
      "std::unique_ptr<FILE, int (*)(FILE *)>|file|",
    ]);
  });

  it("leaves out functions, operators, pointers to functions and arrays without a size", () => {
    const src = `struct S {
    std::function<void()> handler() const;
    std::vector<int> items(int n = 1 < 2);
    bool operator<(const S &o) const;
    std::ostream &operator<<(int n);
    std::array<int, 1 << 4> data() const;
    std::array<int, 1 << 4> more() noexcept override;
    boost::signals2::signal<void(int)> sig;
    std::vector<absl::AnyInvocable<void()>> calls;
    S *operator->() const;
    void (*fn)(int);
    void (*table[3])(int);
    int (&ref)[3];
    int len;
    char tail[];
    char old[0];
    @
};`;
    expect(fieldsOf(src)!.fields.map((f) => f.name)).toEqual(["len"]);
  });

  it.each([
    "bool operator<(const S &o) const { return a < o.a; }",
    "bool operator <= (const S &o) const { return a <= o.a; }",
    "S &operator<<(int n) { a <<= n; return *this; }",
    "S &operator<<=(int n) { a <<= n; return *this; }",
    "friend std::ostream &operator<<(std::ostream &os, const S &s) { return os << s.a; }",
    "template <typename T> S &operator<<(const T &v) { return *this; }",
    "auto operator<=>(const S &o) const { return a <=> o.a; }",
    "bool operator>(const S &o) const { return a > o.a; }",
    "S &operator>>=(int n) { a >>= n; return *this; }",
    "S *operator->() { return this; }",
    "bool operator()(int x) const { return x < a; }",
    "operator std::vector<int>() const { return {a}; }",
    "bool operator<(const S &o) const { return a < o.a; };",
  ])("lists the field after %s", (operator) => {
    const src = `struct S {\n    int a;\n    ${operator}\n    int b;\n    std::vector<int> c{1}, d;\n    @\n};`;
    expect(fieldsOf(src)!.fields.map((f) => `${f.type} ${f.name}`)).toEqual([
      "int a",
      "int b",
      "std::vector<int> c",
      "std::vector<int> d",
    ]);
  });

  it.each([
    "void f(Options o = {}) { run(o); }",
    "void f(Options o = {}, int n = 1) { run(o); }",
    "void f(std::vector<int> v = {1, 2}) const;",
    "S(T n) requires requires { n.x; } : a{n.x} {}",
    "S(Options o = {}) : a(o.a) {}",
    "S() : a(Options{}.a) {}",
    "S() : a(sum({1, 2})), b{0} { run({}); }",
    "S(int n) noexcept(noexcept(T{})) : a(n) {}",
    "void each(std::function<void()> f = [] { run(); }) { f(); }",
    "std::array<int, 1 << 4> table() { return {}; }",
    "std::array<int, 1 << 4> table() const { return {}; }",
    "void f(Options o = {}, std::bitset<1 << 4> b = {}) { run(o); }",
  ])("lists the field after %s", (member) => {
    const src = `struct S {\n    int a;\n    ${member}\n    int b;\n    @\n};`;
    expect(fieldsOf(src)!.fields.map((f) => `${f.type} ${f.name}`)).toEqual(["int a", "int b"]);
  });

  it("lists a field initialized with braces in parentheses or with a shift in its type", () => {
    const src = `struct S {
    std::vector<int> made = make({1, 2});
    int sum = add(Point{1, 2}, {3, 4}), other = 0;
    std::array<int, 1 << 4> table = {};
    std::bitset<1 << 4> bits{0};
    unsigned mask = uint32_t{1} << pos(3) | uint32_t{1} << 4;
    unsigned flags = 1u << bit(2) | Flags{3}.value;
    int called = 1 << [](int x) { return x; }(3);
    int chosen = pick(1) ? Point{1}.x : Point{2}[0];
    int last;
    @
};`;
    expect(fieldsOf(src)!.fields.map((f) => `${f.type} ${f.name}`)).toEqual([
      "std::vector<int> made",
      "int sum",
      "int other",
      "std::array<int, 1 << 4> table",
      "std::bitset<1 << 4> bits",
      "unsigned mask",
      "unsigned flags",
      "int called",
      "int chosen",
      "int last",
    ]);
  });

  it.each(["::ns::T b;", "[[maybe_unused]] ::ns::T b;", "~S() {}\n::ns::T b;"])(
    "ends a function body before %j",
    (next) => {
      const src = `struct S {\nint a;\nvoid f(int n) { run(n); }\n${next}\n@\n};`;
      expect(fieldsOf(src)!.fields.map((f) => `${f.type} ${f.name}`)).toEqual(["int a", "::ns::T b"]);
    },
  );

  it.each([
    "void f(\nvoid g() {}",
    "void f(\nprivate:\nvoid g() {}",
    "void f(int x { }",
    "void f(\nint a;\nvoid g(Options o = {}) {}",
    "#if X\nvoid f(int a,\n#else\nvoid f(\n#endif\nint b) { run(b); }",
  ])("lists the fields after the unclosed parenthesis in %j", (member) => {
    const src = `struct S {\n${member}\nint c;\nint d;\n@\n};`;
    expect(fieldsOf(src)!.fields.map((f) => f.name)).toEqual(["c", "d"]);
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
  it("compares the field declared after an operator", async () => {
    const doc =
      "struct Version {\n    int major;\n    bool operator<(const Version &o) const { return major < o.major; }\n    int minor;@\n};";
    expect(await run(doc, generateCppEquality)).toContain(
      "return major == other.major &&\n            minor == other.minor;",
    );
  });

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

  it("names a parameter after the field when the short name is a keyword", async () => {
    const doc =
      "class Token {\n    int class_;\n    std::unique_ptr<int> m_new;\n    bool mDefault;\n    bool not_;@\n};";
    expect(await run(doc, generateCppConstructor)).toContain(
      "    Token(int class_, std::unique_ptr<int> m_new, bool mDefault, bool not_) : " +
        "class_(class_), m_new(std::move(m_new)), mDefault(mDefault), not_(not_) {}",
    );
    const setters = await run(doc, generateCppSetters);
    expect(setters).toContain("    void setClass(int class_) {\n        this->class_ = class_;\n    }");
    expect(setters).toContain(
      "    void setNew(std::unique_ptr<int> m_new) {\n        this->m_new = std::move(m_new);\n    }",
    );
  });

  it("keeps the short name of a parameter that only contains a keyword", async () => {
    const doc = "struct S {\n    int classes_;\n    int type_;\n    int final_;@\n};";
    expect(await run(doc, generateCppConstructor)).toContain("S(int classes, int type, int final) :");
  });

  it("gives the parameters of a constructor different names", async () => {
    const short = "struct S {\n    int x_;\n    int m_x;\n    int y;@\n};";
    expect(await run(short, generateCppConstructor)).toContain("S(int x, int m_x, int y) : x_(x), m_x(m_x), y(y) {}");
    // The field that has the short name keeps it, wherever it is declared.
    const own = "struct S {\n    int _x;\n    int x;@\n};";
    expect(await run(own, generateCppConstructor)).toContain("S(int _x, int x) : _x(_x), x(x) {}");
    expect(await run(own, generateCppSetters)).toContain("void setX(int x) {\n        _x = x;\n    }");
  });

  it("doesn't hide the type of a later parameter", async () => {
    const doc =
      "struct S {\n    state state_;\n    state last_;\n    std::string string_;\n    std::string name_;@\n};";
    expect(await run(doc, generateCppConstructor)).toContain(
      "S(const state &state_, const state &last, const std::string &string, const std::string &name) :",
    );
    // A name before `::` is not looked up among the parameters.
    const scoped = "struct S {\n    int state_;\n    state::Kind kind_;@\n};";
    expect(await run(scoped, generateCppConstructor)).toContain("S(int state, const state::Kind &kind) :");
  });

  it("passes move-only fields by value and moves them into place", async () => {
    const doc = `class Pool {
    std::unique_ptr<Engine> engine_;
    std::vector<std::unique_ptr<Task>> tasks_;
    const std::unique_ptr<int> id_;
    std::shared_ptr<Log> log_;@
};`;
    expect(await run(doc, generateCppConstructor)).toContain(
      "    Pool(std::unique_ptr<Engine> engine, std::vector<std::unique_ptr<Task>> tasks, std::unique_ptr<int> id, " +
        "const std::shared_ptr<Log> &log) : engine_(std::move(engine)), tasks_(std::move(tasks)), id_(std::move(id)), log_(log) {}",
    );
    const setters = await run(doc, generateCppSetters);
    expect(setters).toContain(
      "void setEngine(std::unique_ptr<Engine> engine) {\n        engine_ = std::move(engine);\n    }",
    );
    expect(setters).toContain("void setLog(const std::shared_ptr<Log> &log) {\n        log_ = log;\n    }");
    expect(setters).not.toContain("setId");
    expect(await run(doc, generateCppGetters)).toContain("const std::unique_ptr<Engine> &getEngine() const {");
  });

  it("leaves fields that can be neither copied nor moved out of constructors and setters", async () => {
    const doc =
      "class C {\n    mutable std::mutex mutex_;\n    std::atomic<int> hits_;\n    std::shared_ptr<std::mutex> shared_;\n    int n_;@\n};";
    expect(await run(doc, generateCppConstructor)).toContain(
      "    C(const std::shared_ptr<std::mutex> &shared, int n) : shared_(shared), n_(n) {}",
    );
    const setters = await run(doc, generateCppSetters);
    expect(setters.match(/set\w+/g)).toEqual(["setShared", "setN"]);
    const both = await run(doc, generateCppGettersAndSetters);
    expect(both).toContain("const std::atomic<int> &getHits() const");
    expect(both).not.toContain("setHits");
    expect(await run("class L {\n    std::mutex mutex_;@\n};", generateCppConstructor)).toContain("    L() {}");
  });

  it("copies pointers and references to such types", async () => {
    const doc =
      "class C {\n    std::atomic<Node *> head_;\n    std::mutex *mutex_;\n    std::mutex *const lock_;\n    std::mutex &ref_;\n    std::unique_ptr<A> *out_;@\n};";
    expect(await run(doc, generateCppConstructor)).toContain(
      "    C(std::mutex *mutex, std::mutex *lock, std::mutex &ref, std::unique_ptr<A> *out) : " +
        "mutex_(mutex), lock_(lock), ref_(ref), out_(out) {}",
    );
    expect((await run(doc, generateCppSetters)).match(/set\w+/g)).toEqual(["setMutex", "setOut"]);
  });

  it("copies the member types of such classes", async () => {
    const doc =
      "class W {\n    std::thread::id owner_;\n    std::mutex::native_handle_type handle_;\n    std::atomic<int>::value_type hits_;@\n};";
    const out = await run(doc, generateCppSetters);
    expect(out).toContain("void setOwner(const std::thread::id &owner) {\n        owner_ = owner;\n    }");
    expect(out.match(/set\w+/g)).toEqual(["setOwner", "setHandle", "setHits"]);
  });

  it("binds reference fields to the constructor's argument, not to a copy of it", async () => {
    const out = await run(
      "class V {\n    Model &model_;\n    int &count_;\n    const Theme &theme_;\n    Node *&head_;\n    Buf &&buf_;@\n};",
      generateCppConstructor,
    );
    expect(out).toContain(
      "    V(Model &model, int &count, const Theme &theme, Node *&head, Buf &&buf) : " +
        "model_(model), count_(count), theme_(theme), head_(head), buf_(std::move(buf)) {}",
    );
    const getters = await run(
      "class V {\n    Model &model_;\n    int &count_;\n    Buf &&buf_;@\n};",
      generateCppGetters,
    );
    expect(getters).toContain("const Model &getModel() const");
    expect(getters).toContain("int getCount() const");
    expect(getters).toContain("const Buf &getBuf() const");
  });

  it("reads a const written after the type", async () => {
    const doc =
      "struct S {\n    char *const buf;\n    const char *const label;\n    std::string const name;\n    int const id;\n    int const *p;@\n};";
    expect(await run(doc, generateCppConstructor)).toContain(
      "    S(char *buf, const char *label, const std::string &name, int id, int const *p) :",
    );
    expect((await run(doc, generateCppSetters)).match(/set\w+/g)).toEqual(["setP"]);
    const getters = await run(doc, generateCppGetters);
    expect(getters).toContain("    char *getBuf() const");
    expect(getters).toContain("    const std::string &getName() const");
  });

  it("returns every spelling of the built-in integer types by value", async () => {
    const types = ["unsigned", "signed", "unsigned long long", "long long int", "unsigned short int", "long unsigned"];
    const getters = await Promise.all(types.map((t) => run(`struct S {\n    ${t} n : 3;@\n};`, generateCppGetters)));
    getters.forEach((out, i) => expect(out).toContain(`    ${types[i]} getN() const`));
    expect(await run("struct S {\n    unsigned_t n;@\n};", generateCppGetters)).toContain("const unsigned_t &getN()");
  });

  it("takes std::function fields in constructors and accessors, but not in operators", async () => {
    const doc =
      "class C {\n    std::function<void(int)> cb_;\n    std::move_only_function<int()> once_;\n    std::shared_ptr<std::function<void()>> shared_;\n    std::function<void()> *ptr_;@\n};";
    expect(await run(doc, generateCppConstructor)).toContain(
      "    C(const std::function<void(int)> &cb, std::move_only_function<int()> once, " +
        "const std::shared_ptr<std::function<void()>> &shared, std::function<void()> *ptr) : " +
        "cb_(cb), once_(std::move(once)), shared_(shared), ptr_(ptr) {}",
    );
    expect(await run(doc, generateCppGetters)).toContain("const std::function<void(int)> &getCb() const {");
    expect(await run(doc, generateCppSetters)).toContain("void setCb(const std::function<void(int)> &cb) {");
    expect(await run(doc, generateCppEquality)).toContain(
      "return shared_ == other.shared_ &&\n            ptr_ == other.ptr_;",
    );
    expect(await run(doc, generateCppStreamOutput)).toContain(
      'return os << "shared_: " << obj.shared_ << " ptr_: " << obj.ptr_;',
    );
  });

  it("returns an array field as a pointer to const elements", async () => {
    const out = await run(
      "struct S {\n    int a[4];\n    const char *names[2];\n    char *const args[2];\n    const int ids[2];\n    bool flags[8];\n    std::string s[2];@\n};",
      generateCppGetters,
    );
    expect(out.match(/.*\bget\w+\(\) const/g)!.map((l) => l.trim())).toEqual([
      "const int *getA() const",
      "const char *const *getNames() const",
      "char *const *getArgs() const",
      "const int *getIds() const",
      "const bool *getFlags() const",
      "const std::string *getS() const",
    ]);
  });

  it("leaves array fields out of constructors and setters", async () => {
    const doc = "class C {\n    int a_[4];\n    int n_;@\n};";
    expect(await run(doc, generateCppConstructor)).toContain("    explicit C(int n) : n_(n) {}");
    expect((await run(doc, generateCppSetters)).match(/set\w+/g)).toEqual(["setN"]);
    const both = await run(doc, generateCppGettersAndSetters);
    expect(both).toContain("const int *getA() const");
    expect(both).not.toContain("setA");
  });

  it("compares array fields element by element and includes what that needs", async () => {
    const out = await run("#include <cstdio>\nstruct S {\n    int a[4];\n    int n;@\n};", generateCppEquality);
    expect(out).toContain(
      "return std::equal(std::begin(a), std::end(a), std::begin(other.a)) &&\n            n == other.n;",
    );
    expect(out.startsWith("#include <cstdio>\n#include <algorithm>\n#include <iterator>\nstruct S {")).toBe(true);
    const kept = await run(
      "#include <algorithm>\n#include <vector>\nstruct S {\n    int a[4];@\n};",
      generateCppEquality,
    );
    expect(kept.match(/#include/g)).toHaveLength(2);
    expect(await run("struct S {\n    int n;@\n};", generateCppEquality)).not.toContain("#include");
  });

  it("leaves array fields out of the stream output operator", async () => {
    const out = await run("struct S {\n    char magic[4];\n    int n;@\n};", generateCppStreamOutput);
    expect(out).toContain('return os << "n: " << obj.n;');
  });

  it("recognizes callables whose signature names a member type of a template", async () => {
    const doc =
      "struct S {\n    std::function<void(std::vector<int>::iterator)> f;\n    std::move_only_function<std::vector<int>::iterator()> g;\n    std::function<int()>::result_type r;@\n};";
    expect(await run(doc, generateCppConstructor)).toContain(
      "std::move_only_function<std::vector<int>::iterator()> g,",
    );
    expect(await run(doc, generateCppEquality)).toContain("return r == other.r;");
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
