import { describe, expect, it } from "vitest";
import { indentUnit } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { EditorDocContext } from "@/editor/api";
import { lspDoc } from "../../lsp";
import {
  definitionText,
  functionPrototypes,
  implementInline,
  onlyItself,
  rememberUnimplemented,
} from "./unimplemented";

const names = (src: string) => functionPrototypes(src).map((p) => p.name);

describe("C / C++ function prototypes", () => {
  it("finds declarations without a body in headers, namespaces and classes", () => {
    const src = `#pragma once
#include <optional>

int add(int a, int b);
extern "C" void c_api(const char *name);

namespace net {
[[nodiscard]] std::optional<QString> addressIn(QStringView text);
template <typename T> std::vector<T> collect(const T &value);

class Bluetooth : public QObject {
    Q_OBJECT
public:
    explicit Bluetooth(QObject *parent = nullptr);
    ~Bluetooth() override;
    [[nodiscard]] quint8 getCapacity(QStringView& uid) const noexcept;
    virtual void scan() = 0;
    Bluetooth(const Bluetooth &) = delete;
    Bluetooth &operator=(const Bluetooth &) = default;
    auto level() const -> int;
    void inline_defined() { scan(); }
    static int count;
    int value_{0};
    std::function<void(int)> callback_;
public slots:
    void onFound(int id);
signals:
    void found(int id);
    void lost();
private:
    void helper() const;
    friend void swap(Bluetooth &, Bluetooth &);
};
} // namespace net
`;
    expect(names(src)).toEqual([
      "add",
      "c_api",
      "addressIn",
      "collect",
      "Bluetooth",
      "~Bluetooth",
      "getCapacity",
      "level",
      "onFound",
      "helper",
    ]);
  });

  it("leaves out definitions, macros, calls and variables", () => {
    const src = `Q_DECLARE_METATYPE(Foo);
static Foo foo(1, "x");
int (*handler)(int);
using Callback = void (*)(int);
typedef int (*Fn)(int);
void defined(int x) {
  helper(x);
  int local(int);
}
void Foo::bar();
enum class E { A, B };
auto lambda = [](int) { return 0; };
`;
    expect(names(src)).toEqual([]);
  });

  it("tells variables initialized with parentheses from prototypes", () => {
    const src = `static Logger logger(kName);
Logger channel(LOG_CHANNEL);
std::vector<int> table(size);
const QFont font(QStringLiteral("x"));
QString title(QString);
void open(std::string, int flags = 0);
quint8 capacity(qint64 id, const char *name = "x");
`;
    expect(names(src)).toEqual(["title", "open", "capacity"]);
  });

  it("leaves out Qt signals declared one by one, and checks template class constructors", () => {
    const src = `class W : public QObject {
    Q_OBJECT
public:
    Q_SIGNAL void changed();
    void apply();
};
template <class T> class Box {
public:
    Box(T v);
    ~Box();
};
`;
    expect(names(src)).toEqual(["apply", "Box", "~Box"]);
  });

  it("gives the offsets of the name, past comments and strings", () => {
    const src = `// void commented();\nconst char *s = "void inString();";\n  void real(int);`;
    const [p] = functionPrototypes(src);
    expect(p).toMatchObject({ name: "real" });
    expect(src.slice(p!.from, p!.to)).toBe("real");
  });

  it("matches a long tail of a declaration in linear time", () => {
    // A run of spaces used to be split among repetitions of `\s+` in every possible way: 24 spaces
    // already took seconds, and a chain of Q_PROPERTY macros (no `;` between them) never finished.
    const src = `void f(int)${" ".repeat(24)}x;`;
    const t0 = performance.now();
    expect(names(src)).toEqual([]);
    expect(performance.now() - t0).toBeLessThan(250);
  });
});

describe("definition answers", () => {
  const at = (path: string, line: number) => ({
    path,
    range: { start: { line, col: 0 }, end: { line, col: 4 } },
  });
  it("counts a prototype as defined nowhere only when it is its own answer", () => {
    expect(onlyItself([at("/p/a.h", 3)], "/p/a.h", 3)).toBe(true);
    expect(onlyItself([at("C:\\p\\a.h", 3)], "C:/p/a.h", 3)).toBe(true);
    expect(onlyItself([at("c:/P/A.h", 3)], "C:/p/a.h", 3)).toBe(true);
    expect(onlyItself([at("/p/A.h", 3)], "/p/a.h", 3)).toBe(false);
    expect(onlyItself([at("/p/a.cpp", 10)], "/p/a.h", 3)).toBe(false);
    expect(onlyItself([at("/p/a.h", 3), at("/p/a.h", 20)], "/p/a.h", 3)).toBe(false);
    // No answer (no server, no compile flags): nothing is claimed.
    expect(onlyItself([], "/p/a.h", 3)).toBe(false);
  });
});

describe("fixes", () => {
  const header = `#pragma once
namespace net {
class Bluetooth {
public:
    explicit Bluetooth(QObject *parent = nullptr);
    [[nodiscard]] static std::optional<QString> addressIn(QStringView text, int from = 0) noexcept;
    virtual quint8 capacity(const QString &uid = QStringLiteral("x"), std::pair<int, int> r = {1, 2}) const override;
    const char *label() const &;
};
template <class T> class Box { public: void put(T v); };
}
int add(int a, int b = 1);
static int helper(int);
`;
  const defs = () => {
    const protos = functionPrototypes(header);
    return Object.fromEntries(protos.map((p) => [p.name, { text: definitionText(header, p), templated: p.templated }]));
  };

  it("writes a qualified definition without default arguments or declaration-only specifiers", () => {
    const d = defs();
    expect(d.Bluetooth!.text).toBe("net::Bluetooth::Bluetooth(QObject *parent) {\n}\n");
    expect(d.addressIn!.text).toBe(
      "std::optional<QString> net::Bluetooth::addressIn(QStringView text, int from) noexcept {\n}\n",
    );
    expect(d.capacity!.text).toBe(
      "quint8 net::Bluetooth::capacity(const QString &uid, std::pair<int, int> r) const {\n}\n",
    );
    expect(d.label!.text).toBe("const char *net::Bluetooth::label() const & {\n}\n");
    expect(d.add!.text).toBe("int add(int a, int b) {\n}\n");
    // A free function keeps `static`: its definition must have internal linkage too.
    expect(d.helper!.text).toBe("static int helper(int) {\n}\n");
    expect(d.put!.templated).toBe(true);
    expect(d.add!.templated).toBe(false);
  });

  const definition = (src: string) => definitionText(src, functionPrototypes(src)[0]!);

  it("keeps the parameters after a line comment", () => {
    expect(
      definition(
        "void resize(int w, // the width, in px\n            int h = 0, // the height\n            bool a = true);",
      ),
    ).toBe("void resize(int w, int h, bool a) {\n}\n");
    expect(definition("int area(int w, int h // in px\n);")).toBe("int area(int w, int h) {\n}\n");
    expect(definition("struct S {\n    int // px\n    area() // cached\n        const;\n};")).toBe(
      "int S::area() const {\n}\n",
    );
    expect(definition("void idle(\n    // nothing yet\n);")).toBe("void idle() {\n}\n");
  });

  it("keeps block comments, also one with // in it", () => {
    expect(definition("void open(int /* unused */, char *url /* http://… */, int n);")).toBe(
      "void open(int /* unused */, char *url /* http://… */, int n) {\n}\n",
    );
  });

  it("reads // in a string as text", () => {
    expect(definition('int f(int a, int b) API_DOC("https://example.com");')).toBe(
      'int f(int a, int b) API_DOC("https://example.com") {\n}\n',
    );
    expect(definition('int f([[deprecated("https://example.com")]] int a, int b);')).toBe(
      'int f([[deprecated("https://example.com")]] int a, int b) {\n}\n',
    );
  });

  it("qualifies with a class whose name is in capitals", () => {
    for (const header of [
      "class URL : public Base",
      "class URL final : Base",
      "class URL final",
      "class API URL : Base",
    ])
      expect(definition(`${header} {\n    int port() const;\n};`)).toBe("int URL::port() const {\n}\n");
  });

  /** The definition of the last prototype in `src`, without its body. */
  const signature = (src: string) => definitionText(src, functionPrototypes(src).at(-1)!).replace(" {\n}\n", "");

  it("qualifies a return type declared in the class", () => {
    const inClass = (member: string, fn: string) => signature(`struct Net {\n    ${member}\n    ${fn}\n};`);
    for (const member of [
      "struct Item { int id; };",
      "struct Item;",
      "class API Item final : Base {};",
      "struct alignas(8) Item { int id; };",
      "struct __attribute__((packed)) Item { int id; };",
      "union Item { int a; float b; };",
      "enum Item { A, B };",
      "enum class Item : int { A, B };",
      "enum class Item : int;",
      "using Item = std::vector<int>;",
      "using Base::Item;",
      "using typename Base<int>::Item;",
      "typedef std::map<int, int> Item;",
      "typedef struct { int id; } Item;",
      "typedef struct Tag { int id; } Item, *ItemPtr;",
      "typedef enum { A, B } Item;",
      "typedef void (*Item)(int);",
      "typedef int Other, Item;",
    ])
      expect(inClass(member, "Item find() const;"), member).toBe("Net::Item Net::find() const");
    const item = "struct Item {};";
    expect(inClass(item, "const Item *find();")).toBe("const Net::Item *Net::find()");
    expect(inClass(item, "Item::Kind kind();")).toBe("Net::Item::Kind Net::kind()");
    expect(inClass(item, "std::map<Item, std::vector<Item>> all();")).toBe(
      "std::map<Net::Item, std::vector<Net::Item>> Net::all()",
    );
    expect(inClass(item, "struct Item find();")).toBe("struct Net::Item Net::find()");
    expect(inClass("template <class T> struct Item {};", "Item<int> find();")).toBe("Net::Item<int> Net::find()");
  });

  it("qualifies constants in a return type's template arguments", () => {
    for (const member of [
      "static constexpr int kSize = 4;",
      "static constexpr int kSize{4};",
      "static const int kSize;",
      "enum { kOther = 1, kSize = 4 };",
    ])
      expect(signature(`struct Net {\n    ${member}\n    std::array<int, kSize> data();\n};`), member).toBe(
        "std::array<int, Net::kSize> Net::data()",
      );
  });

  it("qualifies a return type with the innermost scope that declares it", () => {
    expect(signature("namespace a {\nstruct T {};\nT make();\n}")).toBe("a::T a::make()");
    expect(signature("namespace a {\nstruct T {};\n}\nnamespace a::b {\nT make();\n}")).toBe("a::T a::b::make()");
    expect(signature("namespace a {\nclass Vec {\n    Vec clone() const;\n};\n}")).toBe("a::Vec a::Vec::clone() const");
    expect(signature("namespace a {\nstruct T {};\nclass C {\n    struct T {};\n    T get();\n};\n}")).toBe(
      "a::C::T a::C::get()",
    );
  });

  it("leaves the parameters, trailing return types and names of other scopes as they are", () => {
    const inClass = (fn: string) =>
      signature(`struct Net {\n    struct Item {};\n    struct string {};\n    ${fn}\n};`);
    expect(inClass("void put(const Item &item);")).toBe("void Net::put(const Item &item)");
    expect(inClass("auto find() -> Item;")).toBe("auto Net::find() -> Item");
    expect(inClass("std::string name();")).toBe("std::string Net::name()");
    expect(inClass("std :: string name();")).toBe("std :: string Net::name()");
    expect(inClass("::Item find();")).toBe("::Item Net::find()");
    expect(inClass("typename Traits::template Item<int> find();")).toBe(
      "typename Traits::template Item<int> Net::find()",
    );
    expect(inClass("Tag<'\\'', 'Item', \"Item\"> tag();")).toBe("Tag<'\\'', 'Item', \"Item\"> Net::tag()");
    expect(signature("namespace app {\nusing namespace gfx::ui;\nui::Button make();\n}")).toBe(
      "ui::Button app::make()",
    );
    expect(inClass("int /* Item */ count();")).toBe("int /* Item */ Net::count()");
    // Declared elsewhere, later, or only named by a declaration.
    expect(signature("struct Item {};\nstruct Net {\n    Item find();\n};")).toBe("Item Net::find()");
    expect(signature("struct Other { struct Item {}; };\nstruct Net {\n    Item find();\n};")).toBe("Item Net::find()");
    const later = "namespace a {\nItem find();\nstruct Item {};\n}";
    expect(signature(later)).toBe("Item a::find()");
    expect(signature("struct Net {\n    struct Item *next;\n    friend class Item;\n    Item find();\n};")).toBe(
      "Item Net::find()",
    );
  });

  it('leaves out extern "C" and Qt\'s override macros', () => {
    expect(definition('extern "C" int c_api(const char *name);')).toBe("int c_api(const char *name) {\n}\n");
    expect(definition("extern int plain(int a);")).toBe("int plain(int a) {\n}\n");
    expect(definition("struct S {\n    void run() const Q_DECL_OVERRIDE;\n};")).toBe("void S::run() const {\n}\n");
    expect(definition("struct S {\n    void run() Q_DECL_NOEXCEPT;\n};")).toBe("void S::run() Q_DECL_NOEXCEPT {\n}\n");
  });

  const inline = (path: string, src: string, name: string) => {
    const ctx = { doc: 1, path, language: "cpp", uiMode: "C++", readOnly: false } as unknown as EditorDocContext;
    const view = new EditorView({
      state: EditorState.create({ doc: src, extensions: [indentUnit.of("    "), lspDoc.of(ctx)] }),
    });
    implementInline(
      view,
      functionPrototypes(src).find((p) => p.name === name)!,
    );
    return { text: view.state.doc.toString(), caret: view.state.selection.main.head };
  };

  it("gives a declaration an empty body, inline for a free function in a header", () => {
    const member = inline("/p/a.h", "struct S {\n    void run() const;\n};\n", "run");
    expect(member.text).toBe("struct S {\n    void run() const {\n        \n    }\n};\n");
    expect(member.text.slice(0, member.caret)).toBe("struct S {\n    void run() const {\n        ");
    expect(inline("/p/a.h", "int add(int a);\n", "add").text).toBe("inline int add(int a) {\n    \n}\n");
    expect(inline("/p/a.cpp", "int add(int a);\n", "add").text).toBe("int add(int a) {\n    \n}\n");
    const attribute = inline("/p/a.h", "[[nodiscard]] int add(int a);\n", "add");
    expect(attribute.text).toBe("[[nodiscard]] inline int add(int a) {\n    \n}\n");
    expect(attribute.text.slice(0, attribute.caret)).toBe("[[nodiscard]] inline int add(int a) {\n    ");
    expect(inline("/p/a.h", 'extern "C" [[nodiscard]] int add(int a);\n', "add").text).toBe(
      'extern "C" [[nodiscard]] inline int add(int a) {\n    \n}\n',
    );
    expect(inline("/p/a.h", "constexpr int one();\n", "one").text).toBe("constexpr int one() {\n    \n}\n");
  });
});

describe("fixes at the caret", () => {
  it("lists Create Definition and Implement Inline in the caret's intentions, as on the problem", async () => {
    const { languageSemantics } = await import("../languages");
    const src = "struct S {\n    void run();\n    template <class T> void put(T v);\n};\n";
    const ctx = {
      doc: 1,
      path: "/p/s.h",
      language: "cpp",
      uiMode: "C++",
      readOnly: false,
    } as unknown as EditorDocContext;
    const view = new EditorView({ state: EditorState.create({ doc: src, extensions: [lspDoc.of(ctx)] }) });
    rememberUnimplemented(view.state.doc, functionPrototypes(src));
    const at = (name: string) => {
      view.dispatch({ selection: { anchor: src.indexOf(name) + 1 } });
      return languageSemantics("cpp")!.intentions!(view).map((i) => i.id);
    };
    expect(at("run")).toEqual(["cpp.createDefinition", "cpp.implementInline"]);
    // A template's definition stays in the header: only Implement Inline.
    expect(at("put")).toEqual(["cpp.implementInline"]);
    view.dispatch({ selection: { anchor: 0 } });
    expect(languageSemantics("cpp")!.intentions!(view)).toEqual([]);
    const fixes = languageSemantics("cpp")!.quickFixes!(view, src.indexOf("run"), src.indexOf("run") + 3);
    expect(fixes.map((f) => f.id)).toEqual(["cpp.createDefinition", "cpp.implementInline"]);
  });
});
