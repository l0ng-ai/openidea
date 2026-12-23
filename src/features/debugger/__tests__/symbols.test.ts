import { describe, expect, it } from "vitest";
import { fieldAt, methodAt, startsMethod } from "../breakpoints/symbols";

const java = `package com.shop;

import java.util.List;

public class Orders {
    private int count = 0;
    static final String NAME = "x"; // not a { brace

    public Orders() {
        count = 1;
    }

    @Override
    public List<String> load(int id) {
        int local = 2;
        helper(local);
        return List.of();
    }

    static class Line {
        long total;
        void add(long n) { total += n; }
    }
}
`;

describe("method / field declarations", () => {
  it("names Java methods the way java-debug expects (pkg.Class#method)", () => {
    expect(methodAt("java", java, 13)).toEqual({ name: "com.shop.Orders#load", label: "Orders.load()" });
    expect(methodAt("java", java, 8)).toEqual({ name: "com.shop.Orders#<init>", label: "Orders.Orders()" });
    expect(methodAt("java", java, 21)).toEqual({ name: "com.shop.Orders$Line#add", label: "Line.add()" });
    // Calls and statements are not declarations.
    expect(methodAt("java", java, 14)).toBeNull();
    expect(methodAt("java", java, 15)).toBeNull();
    expect(methodAt("java", java, 16)).toBeNull();
  });

  it("tells Java method declarations from statements, anonymous classes, records and text", () => {
    const src = `package com.shop;

class Orders {
    static final String HELP = """
        It's a {
        usage of load(id)
        """;
    /*
    void old(int id) {
    */
    record Line(int id) {
        int doubled(int n) { return n; }
    }

    boolean same(Object object) {
        return object instanceof Orders;
    }

    void run(int id) {
        if (id < 0)
            throw failure(id);
        else log(id);
        assert valid(id);
        new Thread(new Runnable() {
            int runs = 0;
            @Override public void run() {
                yield compute(id);
            }
        });
    }

    enum Kind {
        SMALL {
            int size(int n) { return n; }
        };
        abstract int size(int n);
    }

    void stop(int id) {
    }
}
`;
    const lines = src.split("\n");
    const at = (text: string) =>
      methodAt(
        "java",
        src,
        lines.findIndex((l) => l.includes(text)),
      )?.name;
    expect(at("boolean same")).toBe("com.shop.Orders#same");
    expect(at("void run(int")).toBe("com.shop.Orders#run");
    expect(at("int doubled")).toBe("com.shop.Orders$Line#doubled");
    expect(at("abstract int size")).toBe("com.shop.Orders$Kind#size");
    expect(at("void stop")).toBe("com.shop.Orders#stop");
    const others = [
      "usage of load",
      "void old",
      "record Line",
      "throw failure",
      "else log",
      "assert valid",
      "public void run()",
      "yield compute",
      " int size(int n) {",
    ];
    for (const text of others) expect([text, at(text)]).toEqual([text, undefined]);
    // Jump to Source looks for a variable up to the start of its method, whether or not it has a name for the adapter.
    const starts = (text: string) =>
      startsMethod(
        "java",
        lines,
        lines.findIndex((l) => l.includes(text)),
      );
    for (const text of ["void run(int", "public void run()", " int size(int n) {"])
      expect([text, starts(text)]).toEqual([text, true]);
    for (const text of ["throw failure", "else log", "assert valid", "yield compute", "record Line"])
      expect([text, starts(text)]).toEqual([text, false]);
    const field = (text: string) =>
      fieldAt(
        "java",
        src,
        lines.findIndex((l) => l.includes(text)),
      );
    expect(field("String HELP")?.dataId).toBe("com.shop.Orders#HELP");
    expect(field("int runs")).toBeNull();
  });

  it("doesn't take Java enum constants and calls with a space before the parenthesis for methods", () => {
    const src = `package com.shop;

enum Kind {
    SMALL (1),
    @Deprecated MEDIUM(2),
    @Label(text = "l") LARGE (3) {
        int size() { return 3; }
    },
    HUGE, GIANT(4);

    Kind (int size) {
        register (size);
    }

    @Inject Kind() {
    }

    int next (int n) { return n; }
    static <K, V> Map<K, List<V>> group (List<V> all) { return null; }
    static Map<String,
        List<String>, Kind> wrapped(int n) {
        return null;
    }
    @Label(text = "t") public void tagged(int n) {
    }
}
`;
    const lines = src.split("\n");
    const at = (text: string) => {
      const line = lines.findIndex((l) => l.includes(text));
      return [text, methodAt("java", src, line)?.name, startsMethod("java", lines, line)];
    };
    for (const text of ["SMALL", "MEDIUM", "LARGE", "GIANT", "register"])
      expect(at(text)).toEqual([text, undefined, false]);
    expect(at("Kind (int size)")).toEqual(["Kind (int size)", "com.shop.Kind#<init>", true]);
    expect(at("@Inject")).toEqual(["@Inject", "com.shop.Kind#<init>", true]);
    expect(at("int next")).toEqual(["int next", "com.shop.Kind#next", true]);
    expect(at("group")).toEqual(["group", "com.shop.Kind#group", true]);
    expect(at("wrapped")).toEqual(["wrapped", "com.shop.Kind#wrapped", true]);
    expect(at("tagged")).toEqual(["tagged", "com.shop.Kind#tagged", true]);
  });

  it("reads qualified types in front of a Java method name", () => {
    const src = `package com.shop;

class Orders<K, V> {
    Map.Entry<K, V> first() { return null; }
    public java.sql.Date placed(int id) { return null; }
    static Set<Map.Entry<String, Integer>> totals(int id) { return null; }
    Node.OfInt[] nodes(int id) { return null; }
    Table<K>.Row<V> row(int id) { return null; }
    public static <T> List< Map.Entry<T, ?> > entries(int id) { return null; }
    <T extends Map.Entry<K, V>> void add(int id) { }
    List< String > names(int id) { return null; }

    boolean fits(Rect rect) {
        this.count(rect);
        rect.owner.count (rect);
        return rect.width > 0 &&
            rect.width < limit(rect) &&
            rect.height > floor(rect) &&
            rect.flags >> shift(rect) > 0 &&
            rect.shape instanceof Circle(double r) &&
            rect.fixed ? wide(rect) : tall(rect);
    }

    void load() {
        Collections.<String> emptyList();
        query("""
            JOIN shop.items USING (id)
            o.id IN (1, 2)
            """);
    }
}
`;
    const lines = src.split("\n");
    const at = (text: string) => {
      const line = lines.findIndex((l) => l.includes(text));
      return [text, methodAt("java", src, line)?.name, startsMethod("java", lines, line)];
    };
    for (const name of ["first", "placed", "totals", "nodes", "row", "entries", "add", "names"])
      expect(at(`${name}(`)).toEqual([`${name}(`, `com.shop.Orders#${name}`, true]);
    for (const text of [
      "this.count",
      "owner.count",
      "limit(",
      "floor(",
      "shift(",
      "Circle(",
      "wide(",
      "emptyList(",
      "USING (",
      "IN (",
    ])
      expect(at(text)).toEqual([text, undefined, false]);
  });

  it("finds Java fields (not locals) as watchpoint ids", () => {
    expect(fieldAt("java", java, 5)).toEqual({ dataId: "com.shop.Orders#count", label: "Orders.count" });
    expect(fieldAt("java", java, 6)).toEqual({ dataId: "com.shop.Orders#NAME", label: "Orders.NAME" });
    expect(fieldAt("java", java, 20)).toEqual({ dataId: "com.shop.Orders$Line#total", label: "Line.total" });
    expect(fieldAt("java", java, 14)).toBeNull();
    expect(fieldAt("java", java, 13)).toBeNull();
    expect(fieldAt("python", "x = 1", 0)).toBeNull();
  });

  it("names functions for debugpy, Delve, LLDB and js-debug", () => {
    expect(methodAt("python", "class A:\n    async def run(self, n):\n        pass", 1)?.name).toBe("run");
    const go =
      "package shop\n\nfunc Parse(s string) int {\n}\nfunc (o *Order) Total() int {\n}\nfunc (o Order) Name() string {\n}";
    expect(methodAt("go", go, 2)?.name).toBe("shop.Parse");
    expect(methodAt("go", go, 4)?.name).toBe("shop.(*Order).Total");
    expect(methodAt("go", go, 6)?.name).toBe("shop.Order.Name");
    expect(methodAt("rust", "pub(crate) async fn parse(text: &str) -> i32 {", 0)?.name).toBe("parse");
    expect(methodAt("c", "static int parse(const char *text) {", 0)?.name).toBe("parse");
    expect(methodAt("c", "    if (x) {", 0)).toBeNull();
    expect(methodAt("c", "    total += parse(buf);", 0)).toBeNull();
    expect(methodAt("typescript", "export async function load(id: number) {", 0)?.name).toBe("load");
    expect(methodAt("plaintext", "def x():", 0)).toBeNull();
  });
});
