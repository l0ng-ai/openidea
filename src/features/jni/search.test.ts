import { beforeEach, describe, expect, it, vi } from "vitest";

const project = vi.hoisted(() => ({
  symbols: [] as { name: string; path: string }[],
  files: {} as Record<string, string>,
}));

vi.mock("@/platform/ipc", () => ({
  call: (result: unknown) => result,
  commands: {
    findSymbols: async (query: string) =>
      project.symbols.filter((s) => s.name.includes(query)).map((s) => ({ ...s, range: s.name })),
  },
  nextRequestId: () => 1,
}));
vi.mock("@/platform/textSearch", () => ({
  streamSearch: async (_id: number, { pattern }: { pattern: string }, onFile: (file: unknown) => void) => {
    const re = new RegExp(pattern, "g");
    for (const [path, text] of Object.entries(project.files)) {
      const matches = text.split("\n").flatMap((lineText, line) => {
        const ranges = [...lineText.matchAll(re)].map((m) => [m.index, m.index + m[0].length]);
        return ranges.length ? [{ line, textOffset: 0, ranges }] : [];
      });
      if (matches.length) onFile({ path, matches });
    }
  },
}));

import { findCppTargets, findJavaTargets, invalidateJniCache } from "./search";

const OVERLOADS = ["Java_a_Codec_open__", "Java_a_Codec_open__I", "Java_a_Codec_open___3I"];
/** `openFile`, `open_`, `open1` and the `_run` of a class `open` in the package `a.Codec`. */
const OTHERS = ["Java_a_Codec_openFile", "Java_a_Codec_open_1", "Java_a_Codec_open1", "Java_a_Codec_open__1run"];

const define = (names: string[]) => names.map((name) => `JNIEXPORT void JNICALL ${name}(JNIEnv *env) {}`).join("\n");

beforeEach(() => {
  project.symbols = [];
  project.files = {};
  invalidateJniCache();
});

describe("findCppTargets", () => {
  it("finds every overload, and no other method, when the index knows only some", async () => {
    project.symbols = [...OTHERS, OVERLOADS[0]!].map((name) => ({ name, path: "/p/codec.cpp" }));
    project.files = { "/p/codec.cpp": define([...OTHERS, ...OVERLOADS]) };
    const lines = (await findCppTargets("Java_a_Codec_open")).map((t) => t.range.start.line);
    expect(lines).toEqual([4, 5, 6]);
  });

  it("finds a method without overloads", async () => {
    project.files = { "/p/codec.cpp": define(["Java_a_Codec_open", ...OTHERS]) };
    expect((await findCppTargets("Java_a_Codec_open")).map((t) => t.range)).toEqual([
      { start: { line: 0, col: 23 }, end: { line: 0, col: 40 } },
    ]);
  });

  it("finds nothing for a method that only shares its start with others", async () => {
    project.symbols = OTHERS.map((name) => ({ name, path: "/p/codec.cpp" }));
    project.files = { "/p/codec.cpp": define(OTHERS) };
    expect(await findCppTargets("Java_a_Codec_open")).toEqual([]);
  });
});

describe("findJavaTargets", () => {
  it("finds the declarations of a method, and no other method", async () => {
    project.files = {
      "/p/a/Codec.java": "native void open();\nnative void open(int fd);\nnative void openFile();",
      "/p/a/Other.java": "native void open();",
    };
    const found = await findJavaTargets("a.Codec", "open");
    expect(found.map((t) => [t.path, t.range.start.line])).toEqual([
      ["/p/a/Codec.java", 0],
      ["/p/a/Codec.java", 1],
    ]);
  });
});
