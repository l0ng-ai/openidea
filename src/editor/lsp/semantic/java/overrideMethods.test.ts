import { afterEach, describe, expect, it, vi } from "vitest";
import { javaLanguage } from "@codemirror/lang-java";
import { indentUnit } from "@codemirror/language";
import { EditorState, Text } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { commands, type HierarchyItem } from "@/platform/ipc";
import { lspDoc } from "../../lsp";
import { chooseMembers } from "../../memberChooser";
import { offsetsToRange } from "../../positions";
import { overrideJavaMethods } from "./overrideMethods";

vi.mock("../../lsp", async (orig) => ({
  ...(await orig<typeof import("../../lsp")>()),
  lspRequest: async (run: () => Promise<{ data: unknown }>) => (await run()).data,
}));
vi.mock("../../files", () => ({
  readFileLines: async (path: string) => files.get(path)?.lines ?? null,
  readManyFileLines: async (paths: string[]) => new Map(paths.map((path) => [path, files.get(path)?.lines ?? null])),
  withDocument: (path: string, fn: (doc: number) => unknown) => fn(files.get(path)!.doc),
}));
vi.mock("../../memberChooser", () => ({ chooseMembers: vi.fn() }));

const files = new Map<string, { doc: number; lines: string[] }>();
const parents = new Map<number, HierarchyItem[]>();
let view: EditorView;

function base(name: string, source: string, ...supers: HierarchyItem[]): HierarchyItem {
  const path = `/p/${name}.java`;
  const lines = source.split("\n");
  const doc = files.size + 2;
  files.set(path, { doc, lines });
  parents.set(doc, supers);
  const text = Text.of(lines);
  const start = source.indexOf(name, source.search(/\b(?:class|interface)\s/));
  return {
    name,
    kind: source.includes("interface ") ? "interface" : "class",
    path,
    detail: null,
    range: offsetsToRange(text, 0, text.length),
    selectionRange: offsetsToRange(text, start, start + name.length),
    fromRanges: [],
  };
}

function open(marked: string, ...supers: HierarchyItem[]) {
  parents.set(1, supers);
  vi.spyOn(commands, "lspGotos").mockResolvedValue({ status: "ok", data: [] });
  vi.spyOn(commands, "lspTypeHierarchy").mockImplementation(async (_id, doc, _pos, direction) => ({
    status: "ok",
    data: direction === "incoming" ? (parents.get(doc) ?? []) : [],
  }));
  vi.mocked(chooseMembers).mockImplementation(async (_view, { members }) => members.map((m) => m.id));
  const state = EditorState.create({
    doc: marked.replace("|", ""),
    selection: { anchor: marked.indexOf("|") },
    extensions: [
      javaLanguage,
      indentUnit.of("    "),
      lspDoc.of({ doc: 1, path: "/p/Bird.java", language: "java", uiMode: "java", readOnly: false }),
    ],
  });
  view = new EditorView({ state });
}

const offered = () => vi.mocked(chooseMembers).mock.calls[0]![1].members;

afterEach(() => {
  view.destroy();
  files.clear();
  parents.clear();
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

describe("Java Override Methods", () => {
  it("finds the closing brace before a long interface has finished parsing", async () => {
    const a = base("A", "interface A { void testA(); }");
    const methods = Array.from({ length: 400 }, (_, i) => `    void f${i}();`).join("\n");
    open(`interface Bird extends A {\n    |\n${methods}\n}`, a);
    expect(await overrideJavaMethods(view)).toBe(true);
    expect(view.state.doc.toString()).toContain("void testA();\n    void f0();");
  });

  it("redeclares an inherited abstract method and delegates a default method in a subinterface", async () => {
    const a = base(
      "A",
      `interface A {
    void testA();
    default void eat() {}
    private void hidden() {}
    static void helper() {}
    void existing();
}`,
    );
    open("interface Bird extends A {\n    void existing();\n    |\n}", a);
    expect(await overrideJavaMethods(view)).toBe(true);
    expect(offered()).toHaveLength(2);
    const result = view.state.doc.toString().replace(/\s+/g, " ");
    expect(result).toContain("@Override void testA();");
    expect(result).toContain("@Override default void eat() { A.super.eat(); }");
  });

  it("keeps eligible overloads and calls an inherited default through the direct interface", async () => {
    const other = base(
      "Other",
      `package lib;
public class Other {
    public void test() {}
    public void test(int value) {}
    public void test(String value) {}
    public final void fixed() {}
    void packageOnly() {}
}`,
    );
    const a = base("A", "package p; interface A { void testA(); default void eat() {} }");
    const flyable = base("Flyable", "package p; interface Flyable extends A {}", a);
    open(
      `package p;
import lib.Other;
class Bird extends Other implements Flyable {
    public void test(int n) {}
    public void testA() {}
    |
}`,
      other,
      flyable,
    );
    expect(await overrideJavaMethods(view)).toBe(true);
    expect(offered()).toHaveLength(3);
    const result = view.state.doc.toString().replace(/\s+/g, " ");
    expect(result).toContain("@Override public void test() { super.test(); }");
    expect(result).toContain("@Override public void test(String value) { super.test(value); }");
    expect(result).toContain("@Override public void eat() { Flyable.super.eat(); }");
  });

  it("shows a shared ancestor once and leaves the editor untouched on cancel", async () => {
    const a = base("A", "interface A { void testA(); }");
    const left = base("Left", "interface Left extends A {}", a);
    const right = base("Right", "interface Right extends A {}", a);
    open("interface Bird extends Left, Right { | }", left, right);
    vi.mocked(chooseMembers).mockResolvedValueOnce(null);
    const before = view.state.doc;
    await overrideJavaMethods(view);
    expect(offered()).toHaveLength(1);
    expect(view.state.doc).toBe(before);
  });

  it("uses the most specific direct interface for defaults even when its parent is listed first", async () => {
    const a = base("A", "interface A { default void eat() {} default void fly() {} }");
    const b = base("B", "interface B extends A { @Override void fly(); }", a);
    open("interface Bird extends A, B { | }", a, b);
    await overrideJavaMethods(view);
    expect(offered()).toHaveLength(2);
    const result = view.state.doc.toString().replace(/\s+/g, " ");
    expect(result).toContain("@Override default void eat() { B.super.eat(); }");
    expect(result).toContain("@Override void fly();");
  });

  it("combines covariant returns and compatible throws clauses across unrelated interfaces", async () => {
    const a = base("A", "interface A { Number get(); void close() throws Exception; }");
    const b = base("B", "interface B { Integer get(); void close(); }");
    const number = base("Number", "class Number {}");
    open("interface Bird extends A, B { | }", a, b);
    const hierarchy = vi.mocked(commands.lspTypeHierarchy);
    const original = hierarchy.getMockImplementation()!;
    hierarchy.mockImplementation(async (id, doc, pos, direction) => {
      if (doc === files.get(b.path)!.doc && pos.col === "interface B { ".length)
        return { status: "ok", data: [number] };
      return original(id, doc, pos, direction);
    });
    await overrideJavaMethods(view);
    expect(offered()).toHaveLength(2);
    const result = view.state.doc.toString();
    expect(result).toContain("Integer get();");
    expect(result).toContain("void close();");
  });

  it("specializes inherited signatures before checking existing overloads", async () => {
    const parent = base("Parent", "interface Parent<T> { void save(T value); T load(String key) throws Exception; }");
    const middle = base("Middle", "import java.util.List; interface Middle<V> extends Parent<List<V>> {}", parent);
    open("interface Bird extends Middle<String> { void save(java.util.List<String> names); |}", middle);
    await overrideJavaMethods(view);
    expect(offered().map((m) => m.label)).toEqual(["load"]);
    expect(view.state.doc.toString()).toContain("java.util.List<String> load(String key) throws Exception;");
  });

  it("compares qualified and imported types and method type parameters independently of their spelling", async () => {
    const parent = base(
      "Parent",
      "interface Parent { void save(java.util.List<String> items); <T> T get(T key); void save(java.awt.List items); }",
    );
    open(
      "import java.util.List; interface Bird extends Parent { void save(List<String> names); <U> U get(U key); |}",
      parent,
    );
    await overrideJavaMethods(view);
    expect(offered().map((m) => m.detail)).toEqual(["(java.awt.List items): void"]);
  });

  it("resolves wildcard imports and package-local names in inherited signatures before comparing them", async () => {
    const source =
      "package api; import java.util.*; public interface Parent { List<Message> list(); void send(Message arg); }";
    const parent = base("Parent", source);
    const message = base("Message", "package api; public class Message {}");
    const list = "jdt://contents/java.base/java.util/List.class";
    open("package p; interface Bird extends api.Parent { void send(api.Message arg); | }", parent);
    vi.spyOn(commands, "lspGotos").mockImplementation(async (_request, doc, _kind, positions) => ({
      status: "ok",
      data: positions.map(({ col }) => {
        if (doc !== files.get(parent.path)!.doc) return [];
        if (source.startsWith("List", col)) return [{ path: list, uri: list, range: parent.range }];
        return source.startsWith("Message", col) ? [message] : [];
      }),
    }));
    await overrideJavaMethods(view);
    expect(offered().map((m) => m.label)).toEqual(["list"]);
    expect(view.state.doc.toString()).toContain("java.util.List<api.Message> list();");
  });

  it("locates a decompiled superinterface when jdtls reports an empty range", async () => {
    const parent = base(
      "Parent",
      "package lib; public interface Parent { String /* result */ read(final /* id */ int n); }",
    );
    const path = "jdt://contents/lib/Parent.class";
    files.set(path, files.get(parent.path)!);
    vi.spyOn(commands, "docOutline").mockResolvedValue({
      status: "ok",
      data: [{ ...parent, selection_range: parent.selectionRange, children: [] }],
    });
    const start = { line: 0, col: 0 };
    open("interface Bird extends lib.Parent { | }", {
      ...parent,
      path,
      uri: path,
      selectionRange: { start, end: start },
    });
    expect(await overrideJavaMethods(view)).toBe(true);
    expect(view.state.doc.toString()).toContain("String read(int n);");
  });

  it("offers direct constructors and overridable Object methods once", async () => {
    const object = base(
      "Object",
      "package java.lang; public class Object { public Object() {} public native int hashCode(); protected void finalize() {} }",
    );
    const other = base(
      "Other",
      "class Other { public Other(String type) {} public Other() {} private Other(int n) {} }",
      object,
    );
    open("class Bird extends Other { public Bird() {} | }", other);
    await overrideJavaMethods(view);
    expect(offered().map((m) => m.label)).toEqual(["Other", "hashCode"]);
    const code = view.state.doc.toString().replace(/\s+/g, " ");
    expect(code).toContain("public Bird(String type) { super(type); }");
    expect(code).toContain("@Override public int hashCode() { return super.hashCode(); }");
  });

  it("inserts just the selection outside the current method and ignores already overridden signatures", async () => {
    const parent = base("Parent", "interface Parent { void done(); int read(); default void other() {} }");
    open("class Bird implements Parent {\n    public void done() {\n        |\n    }\n}", parent);
    vi.mocked(chooseMembers).mockImplementationOnce(async (_view, { members }) => [members[0]!.id]);
    await overrideJavaMethods(view);
    expect(offered().map((m) => m.label)).toEqual(["read", "other"]);
    expect(view.state.doc.toString()).toContain("    }\n\n    @Override\n    public int read()");
    expect(view.state.doc.toString()).not.toContain("other()");
  });
});
