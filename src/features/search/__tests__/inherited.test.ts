import { describe, expect, it } from "vitest";
import { Text } from "@codemirror/state";
import type { ClassInheritance, HierarchyItem, OutlineItem, Pos } from "@/platform/ipc";
import { pythonHierarchy, pythonSupertypeItems } from "@/editor/navigation/pythonHierarchy";
import { inheritedMembers, typeKey, typesIn } from "../structure/inherited";
import { javaRecordComponents } from "../structure/javaRecords";
import { groupByDefiningType, keyOutline, symbolPathAt, withInherited } from "../structure/outline";

const item = (
  name: string,
  kind: OutlineItem["kind"],
  line: number,
  children: OutlineItem[] = [],
  detail: string | null = null,
): OutlineItem => ({
  name,
  detail,
  kind,
  range: { start: { line, col: 0 }, end: { line: line + 5, col: 1 } },
  selection_range: { start: { line, col: 6 }, end: { line, col: 6 + name.length } },
  children,
});

const hier = (name: string, path: string, line: number): HierarchyItem => ({
  name,
  kind: "class",
  detail: null,
  path,
  range: { start: { line, col: 0 }, end: { line: line + 5, col: 1 } },
  selectionRange: { start: { line, col: 6 }, end: { line, col: 6 + name.length } },
  fromRanges: [],
});

const dog = item("Dog", "class", 0, [item("bark", "method", 1), item("eat()", "method", 2)]);
const outlines: Record<string, OutlineItem[]> = {
  "/p/Dog.java": [dog],
  "/p/Animal.java": [
    item("Animal", "class", 0, [
      item("Animal", "constructor", 1),
      item("eat(String)", "method", 2),
      item("sleep()", "method", 3),
      item("sleep(int)", "method", 4),
    ]),
  ],
  "/p/Living.java": [item("Living", "interface", 0, [item("sleep()", "method", 1), item("age", "field", 2)])],
};
const supers: Record<string, HierarchyItem[]> = {
  "/p/Dog.java:0": [hier("Animal", "/p/Animal.java", 0)],
  "/p/Animal.java:0": [hier("Living", "/p/Living.java", 0)],
};
const deps = {
  supertypes: async (path: string, pos: Pos) => supers[`${path}:${pos.line}`] ?? [],
  outline: async (path: string) => outlines[path] ?? [],
};

describe("Show Inherited", () => {
  it("collects supertype members level by level, without overridden ones or constructors", async () => {
    const members = await inheritedMembers("/p/Dog.java", dog, deps, true);
    // Dog.eat() leaves the overload eat(String); Animal.sleep() hides the farther Living.sleep().
    expect(members.map((m) => `${m.owner}.${m.item.name}`)).toEqual([
      "Animal.eat(String)",
      "Animal.sleep()",
      "Animal.sleep(int)",
      "Living.age",
    ]);
    expect(members[0]!.path).toBe("/p/Animal.java");
  });

  it("collects those of a class jdtls decompiles, which it gives no place", async () => {
    const start = { start: { line: 0, col: 0 }, end: { line: 0, col: 0 } };
    const path = "jdt://contents/lib.jar/p/Animal.java?=demo/lib.jar%3Cp%28Animal.class";
    const members = await inheritedMembers(
      "/p/Dog.java",
      item("Dog", "class", 0, [item("put(Entry<String, Integer>)", "method", 1)]),
      {
        supertypes: async (from) =>
          from === path
            ? [hier("Living", "/p/Living.java", 2)]
            : from === "/p/Dog.java"
              ? [{ ...hier("Animal", path, 0), range: start, selectionRange: start }]
              : [],
        outline: async (from) =>
          from !== path
            ? [item("Living", "class", 2, [item("copy(Entry<String, Integer>)", "method", 3)])]
            : [
                item("Animal", "class", 3, [
                  item("sleep()", "method", 4),
                  item("put(Map.Entry<String,Integer>)", "method", 5),
                  item("copy(Map.Entry<String,Integer>)", "method", 6),
                ]),
              ],
      },
      true,
    );
    // Dog's own put(Entry) and Living's copy(Entry) are the same methods, named without `Map.`.
    expect(members.map((m) => `${m.owner}.${m.item.name}`)).toEqual([
      "Animal.sleep()",
      "Animal.copy(Map.Entry<String,Integer>)",
    ]);
    expect(members[0]!.path).toBe(path);
  });

  it("finds nested types and appends inherited members after a type's own ones", async () => {
    const outline = [item("Outer", "class", 0, [item("Inner", "class", 1)])];
    expect(typesIn(outline).map((t) => t.name)).toEqual(["Outer", "Inner"]);

    const members = await inheritedMembers("/p/Dog.java", dog, deps, true);
    const nodes = withInherited(keyOutline([dog]), new Map([[typeKey(dog), members]]));
    expect(nodes[0]!.children.map((c) => [c.item.name, c.inherited?.owner ?? null])).toEqual([
      ["bark", null],
      ["eat()", null],
      ["eat(String)", "Animal"],
      ["sleep()", "Animal"],
      ["sleep(int)", "Animal"],
      ["age", "Living"],
    ]);
    // Inherited members live in other files: the caret never selects them.
    const empty = item("Puppy", "class", 0);
    const bare = withInherited(keyOutline([empty]), new Map([[typeKey(empty), members]]));
    expect(bare[0]!.children).toHaveLength(4);
    expect(symbolPathAt(bare, { line: 3, col: 0 })).toEqual([bare[0]!.key]);
  });

  it("records each supertype's kind and declaration and groups members by it", async () => {
    const members = await inheritedMembers("/p/Dog.java", dog, deps, true);
    expect(members[0]).toMatchObject({
      owner: "Animal",
      ownerKind: "class",
      ownerSelection: { line: 0, col: 6 },
    });
    expect(members.at(-1)).toMatchObject({
      owner: "Living",
      ownerKind: "interface",
      ownerSelection: { line: 0, col: 6 },
    });

    const nodes = groupByDefiningType(withInherited(keyOutline([dog]), new Map([[typeKey(dog), members]])));
    expect(nodes[0]!.children.map((c) => c.item.name)).toEqual(["bark", "eat()", "Animal", "Living"]);
    const animal = nodes[0]!.children[2]!;
    expect(animal.item.kind).toBe("class");
    expect(animal.group).toMatchObject({ owner: "Animal", path: "/p/Animal.java", selection: { line: 0, col: 6 } });
    expect(animal.children.map((c) => c.item.name)).toEqual(["eat(String)", "sleep()", "sleep(int)"]);
    const living = nodes[0]!.children[3]!;
    expect(living.item.kind).toBe("interface");
    expect(living.children.map((c) => c.item.name)).toEqual(["age"]);
  });
});

describe("Show Inherited hides only what the type overrides", () => {
  const animalDeps = (animal: OutlineItem, base = "/p/Dog.java") => ({
    supertypes: async (path: string) => (path === base ? [hier(animal.name, "/p/Super.java", 0)] : []),
    outline: async (path: string) => (path === "/p/Super.java" ? [animal] : []),
  });

  it("keeps an inherited overload, and a method named like an own field (jdtls names)", async () => {
    const own = item("Dog", "class", 0, [item("name", "field", 1), item("eat()", "method", 2)]);
    const animal = item("Animal", "class", 0, [
      item("eat(String)", "method", 1),
      item("name()", "method", 2),
      item("eat()", "method", 3),
    ]);
    const members = await inheritedMembers("/p/Dog.java", own, animalDeps(animal), true);
    expect(members.map((m) => m.item.name)).toEqual(["eat(String)", "name()"]);
  });

  it("compares parameters from the detail (java-analyzer names)", async () => {
    const own = item("Dog", "class", 0, [item("eat", "method", 2, [], "(): void")]);
    const animal = item("Animal", "class", 0, [
      item("eat", "method", 1, [], "(String food): void"),
      item("eat", "method", 3, [], "(): void"),
    ]);
    const members = await inheritedMembers("/p/Dog.java", own, animalDeps(animal), true);
    expect(members.map((m) => `${m.item.name}${m.item.detail}`)).toEqual(["eat(String food): void"]);
  });

  it("lists a generic supertype method next to the type's own method of the same name", async () => {
    const own = item("OrderRepo", "class", 0, [item("save(Order)", "method", 1)]);
    const repo = item("Repo", "interface", 0, [item("save(T)", "method", 1), item("save(Order)", "method", 2)]);
    const members = await inheritedMembers("/p/Dog.java", own, animalDeps(repo), true);
    expect(members.map((m) => m.item.name)).toEqual(["save(T)"]);
  });

  it("shows Enum.name() in an enum with a field called name", async () => {
    const own = item("Color", "enum", 0, [item("RED", "enumMember", 1), item("name", "field", 2)]);
    const base = item("Enum", "class", 0, [item("name()", "method", 1), item("ordinal()", "method", 2)]);
    const members = await inheritedMembers("/p/Dog.java", own, animalDeps(base), true);
    expect(members.map((m) => m.item.name)).toEqual(["name()", "ordinal()"]);
  });

  it("keeps an interface method named like an ordinary class field", async () => {
    const own = item("User", "class", 0, [item("name", "field", 1)]);
    const named = item("Named", "interface", 0, [item("name()", "method", 1)]);
    const recordComponents = javaRecordComponents(Text.of(["class User implements Named { String name; }"]));
    const members = await inheritedMembers("/p/Dog.java", own, { ...animalDeps(named), recordComponents }, true);
    expect(members.map((m) => m.item.name)).toEqual(["name()"]);
  });

  it("compares source-text parameters regardless of spacing and varargs", async () => {
    const own = item("Dog", "class", 0, [
      item("take", "method", 1, [], "(Map<String,Integer> m)"),
      item("all", "method", 2, [], "(String[] xs)"),
      item("rest", "method", 3, [], "(String...xs)"),
    ]);
    const animal = item("Animal", "class", 0, [
      item("take", "method", 1, [], "(Map<String, Integer> m)"),
      item("all", "method", 2, [], "(String... xs)"),
      item("rest", "method", 3, [], "(String[] xs)"),
    ]);
    expect(await inheritedMembers("/p/Dog.java", own, animalDeps(animal), true)).toEqual([]);
  });

  it("hides only the interface method implemented by a record component accessor", async () => {
    const user = item("User", "class", 0, [item("name", "field", 1), item("flag", "field", 2)]);
    user.selection_range = { start: { line: 0, col: 7 }, end: { line: 0, col: 11 } };
    const named = item("Named", "interface", 0, [
      item("name()", "method", 1),
      item("name(int)", "method", 2),
      item("flag()", "method", 3),
    ]);
    const recordComponents = javaRecordComponents(
      Text.of(["record User(String name) implements Named { static int flag; }"]),
    );
    const members = await inheritedMembers("/p/Dog.java", user, { ...animalDeps(named), recordComponents }, true);
    expect(members.map((m) => m.item.name)).toEqual(["name(int)", "flag()"]);
  });

  it("hides a field by name, whatever its detail", async () => {
    const own = item("Dog", "class", 0, [item("data", "field", 1, [], "(int, int)")]);
    const animal = item("Animal", "class", 0, [item("data", "field", 1, [], "(num, num)")]);
    expect(await inheritedMembers("/p/Dog.java", own, animalDeps(animal), true)).toEqual([]);
  });
});

// Python servers declare no `typeHierarchyProvider`: the IDE's inheritance graph answers instead.
const PY_GRAPH: ClassInheritance[] = [
  { path: "/p/dog.py", line: 0, col: 6, name: "Dog", bases: ["Animal"] },
  { path: "/p/animal.py", line: 0, col: 6, name: "Animal", bases: ["Living"] },
  { path: "/p/living.py", line: 0, col: 6, name: "Living", bases: [] },
];
const pyHierarchy = pythonHierarchy(PY_GRAPH, { readFiles: async () => new Map() });
const pyOutlines: Record<string, OutlineItem[]> = {
  "/p/animal.py": [item("Animal", "class", 0, [item("eat", "method", 2), item("sleep", "method", 3)])],
  "/p/living.py": [item("Living", "class", 0, [item("age", "field", 1)])],
};
const pyDeps = {
  supertypes: (path: string, pos: Pos) => pythonSupertypeItems(pyHierarchy, path, pos),
  outline: async (path: string) => pyOutlines[path] ?? [],
};

describe("Show Inherited without a type hierarchy (Python)", () => {
  it("collects supertype members from the IDE's inheritance graph", async () => {
    const pyDog = item("Dog", "class", 0, [item("bark", "method", 1)]);
    const members = await inheritedMembers("/p/dog.py", pyDog, pyDeps);
    expect(members.map((m) => `${m.owner}.${m.item.name}`)).toEqual(["Animal.eat", "Animal.sleep", "Living.age"]);
    expect(members[0]!.path).toBe("/p/animal.py");
  });

  it("hides a supertype member by name, whatever its parameters", async () => {
    // Python's outline puts the parameters in `detail`, but an override need not repeat them.
    const pyDog = item("Dog", "class", 0, [
      item("eat", "method", 1, [], "(self, food=None)"),
      item("age", "method", 2, [], "(self)"),
    ]);
    const animal = item("Animal", "class", 0, [
      item("eat", "method", 2, [], "(self)"),
      item("sleep", "method", 3, [], "(self)"),
    ]);
    const living = item("Living", "class", 0, [item("age", "field", 1)]);
    const members = await inheritedMembers("/p/dog.py", pyDog, {
      ...pyDeps,
      outline: async (path) => ({ "/p/animal.py": [animal], "/p/living.py": [living] })[path] ?? [],
    });
    expect(members.map((m) => `${m.owner}.${m.item.name}`)).toEqual(["Animal.sleep"]);
  });
});
