import { describe, expect, it, vi } from "vitest";
import { EditorState, Text } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { cyclicExpandWord, expandCandidates, prefixStart } from "./wordCompletion";
import type { OutlineItem } from "@/platform/ipc";
import {
  copyReferenceToClipboard,
  declaredName,
  jsonPathAt,
  jsonPointer,
  jsonReference,
  propertiesKey,
  propertiesKeyAt,
  pythonModulePath,
  qualifiedReference,
  referenceOffset,
  rustImplType,
  rustModulePath,
} from "./copyReference";
import { writeClipboardText } from "@/platform/clipboard";
import { declarationChain } from "./view/outline";

vi.mock("@/platform/clipboard", () => ({ writeClipboardText: vi.fn(async () => {}) }));

describe("cyclic expand word", () => {
  const text = "alphaOne x alphaTwo y al| alphaThree alphaOne";
  const caret = text.indexOf("|");
  const clean = text.replace("|", "");

  it("finds the prefix", () => {
    expect(prefixStart(clean, caret)).toBe(caret - 2);
    expect(prefixStart("a.b", 2)).toBe(2);
  });

  it("orders nearest first in the search direction, then other editors", () => {
    expect(expandCandidates(clean, caret - 2, caret, "backward", ["alphaZed"])).toEqual([
      "alphaTwo",
      "alphaOne",
      "alphaThree",
      "alphaZed",
    ]);
    expect(expandCandidates(clean, caret - 2, caret, "forward")).toEqual(["alphaThree", "alphaOne", "alphaTwo"]);
    expect(expandCandidates(clean, caret, caret, "backward")).toEqual([]);
  });

  it("cycles through candidates and back to the prefix", () => {
    const state = EditorState.create({ doc: "foo fooBar fooBaz\nfo", selection: { anchor: 20 } });
    const view = new EditorView({ state });
    const word = () => view.state.doc.line(2).text;
    expect(cyclicExpandWord(view, "backward", () => [])).toBeNull();
    expect(word()).toBe("fooBaz");
    cyclicExpandWord(view, "backward", () => []);
    expect(word()).toBe("fooBar");
    cyclicExpandWord(view, "backward", () => []);
    expect(word()).toBe("foo");
    cyclicExpandWord(view, "backward", () => []);
    expect(word()).toBe("fo");
    view.destroy();
  });

  it("reports when nothing matches", () => {
    const view = new EditorView({ state: EditorState.create({ doc: "zzz q", selection: { anchor: 5 } }) });
    expect(cyclicExpandWord(view, "backward", () => [])).toBe("No suitable completions found");
    view.destroy();
  });
});

describe("copy reference", () => {
  const base = { root: "/p", line: 4 };

  it("writes the resolved reference through the shared clipboard helper", async () => {
    vi.mocked(writeClipboardText).mockClear();
    let finish!: (value: string) => void;
    const reference = new Promise<string>((resolve) => {
      finish = resolve;
    });
    const result = copyReferenceToClipboard(reference);
    expect(writeClipboardText).not.toHaveBeenCalled();
    finish("coordination_layer.db.key_scope.load_scoped");
    await result;
    expect(writeClipboardText).toHaveBeenCalledExactlyOnceWith("coordination_layer.db.key_scope.load_scoped");
  });

  it("does not overwrite the clipboard when reference resolution fails", async () => {
    vi.mocked(writeClipboardText).mockClear();
    await expect(copyReferenceToClipboard(Promise.reject(new Error("no symbol")))).rejects.toThrow("no symbol");
    expect(writeClipboardText).not.toHaveBeenCalled();
  });

  it("qualifies Java members with the package", () => {
    const text = "package com.acme.util;\n\nclass Strings {}";
    expect(
      qualifiedReference({ ...base, language: "java", path: "/p/src/Strings.java", text, chain: ["Strings", "trim"] }),
    ).toBe("com.acme.util.Strings#trim");
    expect(
      qualifiedReference({ ...base, language: "java", path: "/p/src/Strings.java", text, chain: ["Strings"] }),
    ).toBe("com.acme.util.Strings");
    expect(
      qualifiedReference({ ...base, language: "java", path: "/p/src/A.java", text: "", chain: ["A", "B", "m"] }),
    ).toBe("A.B#m");
  });

  it("qualifies Kotlin and Scala members like IDEA", () => {
    const text = "package com.acme.util";
    expect(
      qualifiedReference({ ...base, language: "kotlin", path: "/p/src/Svc.kt", text, chain: ["Svc", "get"] }),
    ).toBe("com.acme.util.Svc#get");
    expect(
      qualifiedReference({ ...base, language: "scala", path: "/p/src/Svc.scala", text, chain: ["Svc", "get"] }),
    ).toBe("com.acme.util.Svc#get");
  });

  it.each([
    ["kotlin", "package com.acme.`in`.api\n", "com.acme.in.api.Svc#get"],
    ["scala", "package com.acme.`type`\n", "com.acme.type.Svc#get"],
    ["kotlin", "package `my app`.api // `x`\n", "my app.api.Svc#get"],
    ["kotlin", '@file:JvmName("S")\n\npackage com.магазин.été\n', "com.магазин.été.Svc#get"],
    ["java", "package com.acme.größe;\n", "com.acme.größe.Svc#get"],
    ["groovy", "package com.my$app\n", "com.my$app.Svc#get"],
    ["go", "package größe\n", "größe.Svc.get"],
    ["php", "<?php\nnamespace App\\Größe;\n", "\\App\\Größe\\Svc::get"],
  ])("keeps every segment of a %s package: %j", (language, text, reference) => {
    expect(qualifiedReference({ ...base, language, path: "/p/src/Svc.x", text, chain: ["Svc", "get"] })).toBe(
      reference,
    );
  });

  it.each([
    ["kotlin", "/*\n package `api` holds x\n*/\npackage com.acme\n", "com.acme.Svc#get"],
    ["java", "/*\n  package является частью проекта\n*/\n/* a */ package com.acme;\n", "com.acme.Svc#get"],
    ["go", "/*\npackage größe is old\n*/\npackage server\n", "server.Svc.get"],
    ["php", "<?php\n/*\nnamespace Größe;\n*/\nnamespace App;\n", "\\App\\Svc::get"],
    // `/*` in a `#` comment or in quotes opens no comment.
    ["php", "<?php\n# Handles /api/* routes\nnamespace App;\n/** Doc */\nclass Svc {}", "\\App\\Svc::get"],
    ["kotlin", '@file:Suppress("/*", "\\"//")\npackage com.acme\n/** Doc */\nclass Svc', "com.acme.Svc#get"],
    ["groovy", "@Foo('/*')\npackage com.acme\n/** Doc */\nclass Svc", "com.acme.Svc#get"],
    ["kotlin", "package com.`c#`.api\n", "com.c#.api.Svc#get"],
  ])("doesn't take a %s package from a comment: %j", (language, text, reference) => {
    expect(qualifiedReference({ ...base, language, path: "/p/src/Svc.x", text, chain: ["Svc", "get"] })).toBe(
      reference,
    );
  });

  it("strips a language server's signature from a callable's name", () => {
    expect(declaredName({ name: "getUserById(int)", kind: "method" })).toBe("getUserById");
    expect(declaredName({ name: "UserService(int)", kind: "constructor" })).toBe("UserService");
    expect(declaredName({ name: "run()", kind: "function" })).toBe("run");
    // No signature, or a non-callable kind: the name is kept as is.
    expect(declaredName({ name: "trim", kind: "method" })).toBe("trim");
    expect(declaredName({ name: "Strings", kind: "class" })).toBe("Strings");
  });

  it("builds Rust paths from the module tree", () => {
    expect(rustModulePath("/p/crates/x/src/lib.rs")).toBe("crate");
    expect(rustModulePath("/p/src/a/b.rs")).toBe("crate::a::b");
    expect(rustModulePath("/p/src/a/mod.rs")).toBe("crate::a");
    expect(rustImplType("impl<T> fmt::Display for Foo<T>")).toBe("Foo");
    expect(rustImplType("impl Bar")).toBe("Bar");
    expect(
      qualifiedReference({
        ...base,
        language: "rust",
        path: "/p/src/net/http.rs",
        text: "",
        chain: ["impl Client", "get"],
      }),
    ).toBe("crate::net::http::Client::get");
  });

  it("uses dotted module paths for Python and package names for Go", () => {
    expect(pythonModulePath("/p/src/pkg/mod.py", "/p")).toBe("pkg.mod");
    expect(pythonModulePath("/p/services/live/src/coordination_layer/db/key_scope.py", "/p")).toBe(
      "coordination_layer.db.key_scope",
    );
    expect(pythonModulePath("/p/pkg/__init__.py", "/p")).toBe("pkg");
    expect(
      qualifiedReference({ ...base, language: "python", path: "/p/pkg/mod.py", text: "", chain: ["C", "m"] }),
    ).toBe("pkg.mod.C.m");
    expect(
      qualifiedReference({ ...base, language: "go", path: "/p/x.go", text: "package server\n", chain: ["Run"] }),
    ).toBe("server.Run");
  });

  it("qualifies PHP members with the file's namespace, as PhpStorm does (#9072)", () => {
    const text = "<?php\n\nnamespace App\\Http\\Controllers;\n\nclass Controller {}\n";
    const php = { ...base, language: "php", path: "/p/app/Http/Controllers/Controller.php", text };
    expect(qualifiedReference({ ...php, chain: ["Controller", "beforeAction"] })).toBe(
      "\\App\\Http\\Controllers\\Controller::beforeAction",
    );
    expect(qualifiedReference({ ...php, chain: ["Controller"] })).toBe("\\App\\Http\\Controllers\\Controller");
    expect(
      qualifiedReference({ ...php, text: "<?php\nnamespace App { function helper() {} }", chain: ["helper"] }),
    ).toBe("\\App\\helper");
    expect(qualifiedReference({ ...php, text: "<?php\nclass Plain {}", chain: ["Plain", "run"] })).toBe("\\Plain::run");
  });

  it("copies a configuration key in YAML and .properties, as IDEA does (#9286)", () => {
    expect(
      qualifiedReference({
        ...base,
        language: "yaml",
        path: "/p/application.yml",
        text: "",
        chain: ["server", "port"],
      }),
    ).toBe("server.port");
    expect(propertiesKey("task.pool.corePoolSize=8")).toBe("task.pool.corePoolSize");
    expect(propertiesKey("  server.port : 8001")).toBe("server.port");
    expect(propertiesKey("spring.application.name demo")).toBe("spring.application.name");
    expect(propertiesKey("key\\ with\\:colon=1")).toBe("key with:colon");
    for (const line of ["", "   ", "# server.port=1", "! note"]) expect(propertiesKey(line)).toBeNull();
  });

  it("copies the .properties key from any line of its entry, unicode escapes resolved", () => {
    const doc = Text.of([
      "greeting.text=Hello, \\",
      "    world and \\",
      "  everyone",
      "after=1",
      "# note \\",
      "not.continued=2",
      "path=C:\\\\",
      "next.key=3",
      "long.\\",
      "   key = 4",
      "caf\\u00e9\\u0020bar\\r\\f=5",
      "bad\\u12=6",
      "value=a \\",
      "# still the value",
      "\\",
      "#hash.key=7",
      "",
    ]);
    const keys = Array.from({ length: doc.lines }, (_, i) => propertiesKeyAt(doc, i + 1));
    expect(keys).toEqual([
      "greeting.text",
      "greeting.text",
      "greeting.text",
      "after",
      null,
      "not.continued",
      "path",
      "next.key",
      "long.key",
      "long.key",
      "caf\u00e9 bar\r\f",
      null,
      "value",
      "value",
      null,
      null,
      null,
    ]);
  });

  describe("in JSON", () => {
    /** The reference and the pointer at `|`. */
    const at = (marked: string) => {
      const path = jsonPathAt(marked.replace("|", ""), marked.indexOf("|"));
      return [jsonReference(path), jsonPointer(path)];
    };

    it.each([
      ["a name", '{"servers": [{"po|rt": 80}]}'],
      ["the end of a name", '{"servers": [{"port"|: 80}]}'],
      ["the gap before a value", '{"servers": [{"port": | 80}]}'],
      ["a value", '{"servers": [{"port": 8|0}]}'],
      ["the end of a value", '{"servers": [{"port": 80|}]}'],
      ["a comma at the end of a line", '{"servers": [{"port": 80,|\n"tls": true}]}'],
      ["a trailing comment", '{"servers": [{"port": 80 // |default\n}]}'],
    ])("names the property with the caret on %s", (_, text) => {
      expect(at(text)).toEqual(["servers[0].port", "/servers/0/port"]);
    });

    it("counts array elements, nested and closed ones included", () => {
      expect(at('{"a": [[1, 2], {"b": [3]}, [4, |5]]}')).toEqual(["a[2][1]", "/a/2/1"]);
      expect(at('{"a": [1,|2]}')).toEqual(["a[1]", "/a/1"]);
      expect(at('{"a": [|1, 2]}')).toEqual(["a[0]", "/a/0"]);
    });

    it("starts from $ when the root is an array", () => {
      expect(at('[{"id": 1}, {"id": |2}]')).toEqual(["$[1].id", "/1/id"]);
    });

    it("names the object or array around the caret between entries", () => {
      for (const text of [
        '{"a": {\n  |\n  "b": 1\n}}',
        '{"a": {"b": 1,\n  |\n  "c": 2}}',
        '{"a": {"b": 1\n  |\n}}',
        '{"a": {"b": 1\n|}}',
        '{"a": |{"b": 1}}',
        '{"a": {"b": 1}|}',
        '{"a": [ | ]}',
      ])
        expect(at(text), text).toEqual(["a", "/a"]);
    });

    it("has no path at the root", () => {
      for (const text of ["|", "|{}", "{|}", '{"a": 1}|', '{"a": 1}\n|', "tr|ue"])
        expect(at(text), text).toEqual(["", ""]);
    });

    it("ignores brackets, quotes and commas in strings and comments", () => {
      expect(at('{"x": "}],\\"{", /* "y": [ */ "z": 1, // "n": {\n "a": |1}')).toEqual(["a", "/a"]);
      expect(at("[/* , */ 1, // , \n |2]")).toEqual(["$[1]", "/1"]);
    });

    it("keeps names as written in the reference and escapes them in the pointer", () => {
      expect(at('{"paths": {"@/*": [|"src/*"]}}')).toEqual(["paths.@/*[0]", "/paths/@~1*/0"]);
      expect(at('{"m~n": {"caf\\u00e9 \\"x\\"": |1}}')).toEqual(['m~n.café "x"', '/m~0n/café "x"']);
      expect(at('{"[json]": {"": |1}}')).toEqual(["[json].", "/[json]/"]);
    });

    it("reads a document that is still being typed", () => {
      expect(at('{"a": {"b": 1 "c": |2')).toEqual(["a.c", "/a/c"]);
      expect(at('{"a": {"unclosed|\n  "b": 1')).toEqual(["a.unclosed", "/a/unclosed"]);
      expect(at('{\n  "a":\n  "b": {"c": |1}\n}')).toEqual(["b.c", "/b/c"]);
      expect(at('{\n  "a":\n  "|b": 1\n}')).toEqual(["b", "/b"]);
      expect(at("}] , |")).toEqual(["", ""]);
    });

    it("reads bare and single-quoted JSON5 names", () => {
      expect(at('{sourceMaps: "in|line"}')).toEqual(["sourceMaps", "/sourceMaps"]);
      expect(at("{'my, presets': ['a', '|b']}")).toEqual(["my, presets[1]", "/my, presets/1"]);
      expect(at('{pre|sets: ["a"]}')).toEqual(["presets", "/presets"]);
    });

    it("reads past a very long escaped string", () => {
      expect(at(`{"a": "${"b\\n".repeat(700_000)}", "c": |1}`)).toEqual(["c", "/c"]);
    });

    it("has a pointer but no reference for an empty name at the root", () => {
      expect(at('{"": |1}')).toEqual(["", "/"]);
    });

    it("takes each JSON Lines record on its own", () => {
      expect(at('{"a": 1}\n{"b": {"c": |2}}\n')).toEqual(["b.c", "/b/c"]);
    });
  });

  it("falls back to path:line", () => {
    expect(qualifiedReference({ ...base, language: "python", path: "/p/a.py", text: "", chain: [] })).toBe("a.py:5");
    expect(qualifiedReference({ ...base, language: "rust", path: "/p/src/a.rs", text: "", chain: [] })).toBe(
      "src/a.rs:5",
    );
    expect(qualifiedReference({ ...base, language: "java", path: "/p/src/A.java", text: "", chain: [] })).toBe(
      "src/A.java:5",
    );
    expect(qualifiedReference({ ...base, language: "typescript", path: "/p/a.ts", text: "", chain: ["C", "m"] })).toBe(
      "a.ts:C.m",
    );
    expect(
      qualifiedReference({ ...base, root: null, language: "markdown", path: "/x/a.md", text: "", chain: [] }),
    ).toBe("/x/a.md:5");
    expect(qualifiedReference({ ...base, language: "python", path: "/p/pkg/mod.py", text: "", chain: [] })).toBe(
      "pkg/mod.py:5",
    );
    expect(qualifiedReference({ ...base, language: "rust", path: "/p/src/a.rs", text: "", chain: [] })).toBe(
      "src/a.rs:5",
    );
  });

  it("names a symbol only with the caret on its name, like IDEA", () => {
    const item = (name: string, range: number[], sel: number[], children: OutlineItem[] = []): OutlineItem => ({
      name,
      detail: null,
      kind: "class",
      range: { start: { line: range[0]!, col: range[1]! }, end: { line: range[2]!, col: range[3]! } },
      selection_range: { start: { line: sel[0]!, col: sel[1]! }, end: { line: sel[2]!, col: sel[3]! } },
      children,
    });
    // class Book {        line 0, name at cols 6-10
    //   void sum() {      line 1, name at cols 7-10
    //     total += 1;     line 2
    const outline = [item("Book", [0, 0, 4, 1], [0, 6, 0, 10], [item("sum", [1, 2, 3, 3], [1, 7, 1, 10])])];
    const names = (line: number, col: number) => declarationChain(outline, line, col).map((i) => i.name);
    expect(names(1, 8)).toEqual(["Book", "sum"]);
    expect(names(1, 10)).toEqual(["Book", "sum"]);
    expect(names(0, 6)).toEqual(["Book"]);
    expect(names(2, 6)).toEqual([]);
    expect(names(1, 2)).toEqual([]);
    expect(names(5, 0)).toEqual([]);
  });

  it("only resolves a selected identifier or an identifier under the caret", () => {
    expect(referenceOffset("  load_scoped(x)", 2, 13)).toBe(2);
    expect(referenceOffset("  load_scoped(x)", 5, 5)).toBe(5);
    expect(referenceOffset("  load_scoped(x)", 0, 0)).toBeNull();
    expect(referenceOffset("  load_scoped(x)", 2, 16)).toBeNull();
    expect(referenceOffset("𠮷野(x)", 0, 0)).toBe(0);
    expect(referenceOffset("😀 x", 0, 0)).toBeNull();
  });
});
