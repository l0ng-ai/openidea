import { describe, expect, it } from "vitest";
import type { Profile, ProfileFrame, ProfileMode } from "@/platform/ipc";
import { comparable, compareMethods, formatChange, sortByChange } from "./compare";

type Method = [name: string, self: number, total: number, frame?: Partial<ProfileFrame>];

function profile(methods: Method[], over: Partial<Profile> = {}): Profile {
  return {
    profiler: "yappi",
    unit: "ms",
    mode: "cpu",
    total: 100,
    frames: methods.map(([name, , , frame]) => ({ name, file: "/p/a.py", line: 0, kind: "code", ...frame })),
    nodes: [],
    methods: methods.map(([, selfWeight, total], frame) => ({
      frame,
      selfWeight,
      total,
      calls: null,
      primitiveCalls: null,
    })),
    calls: [],
    threads: [],
    ...over,
  };
}

/** `name self/total` of every row, `gone` ones in brackets. */
function changes(now: Profile, base: Profile): string[] {
  return compareMethods(now, base).map((m) => {
    const name = (m.gone ? base : now).frames[m.frame]!.name;
    const change = m.change ? `${m.change.self}/${m.change.total}` : "?";
    return m.gone ? `[${name} ${change}]` : `${name} ${change}`;
  });
}

describe("compareMethods", () => {
  it("tells slower, faster, new and gone methods", () => {
    const base = profile([
      ["old", 40, 45],
      ["parse", 30, 35],
      ["main", 1, 100],
    ]);
    const now = profile([
      ["parse", 50, 55],
      ["fresh", 7, 8],
      ["main", 1, 80],
    ]);
    expect(changes(now, base)).toEqual(["parse 20/20", "fresh 7/8", "main 0/-20", "[old -40/-45]"]);
  });

  it("matches a method that moved within its file, but not one of another file or kind", () => {
    const base = profile([
      ["run", 10, 10, { line: 3 }],
      ["load", 5, 5, { file: "/p/b.py" }],
      ["Item", 4, 4, { file: null, line: null }],
    ]);
    const now = profile([
      ["run", 12, 12, { line: 40 }],
      ["load", 6, 6],
      ["Item", 3, 3, { file: null, line: null, kind: "allocatedType" }],
    ]);
    expect(changes(now, base)).toEqual(["run 2/2", "load 6/6", "Item 3/3", "[load -5/-5]", "[Item -4/-4]"]);
  });

  const at = (name: string, line: number, self: number) => [name, self, self, { line }] satisfies Method;

  it("matches methods of one name in a file by line", () => {
    const base = profile([at("get", 9, 20), at("get", 3, 10)]);
    expect(changes(profile([at("get", 9, 25), at("get", 3, 11)]), base)).toEqual(["get 5/5", "get 1/1"]);
  });

  it("doesn't take one method for another when the code moved", () => {
    // Six lines were added above: the first method is now where the second was.
    const base = [at("get", 9, 500), at("get", 3, 10)];
    const now = [at("get", 15, 500), at("get", 9, 10)];
    expect(changes(profile(now), profile(base))).toEqual(["get ?", "get ?"]);
    // `<module>` is on the first line in any case, and `main` is above the edit.
    for (const other of ["<module>", "main"]) {
      expect(changes(profile([at(other, 0, 1), ...now]), profile([at(other, 0, 1), ...base]))).toEqual([
        `${other} 0/0`,
        "get ?",
        "get ?",
      ]);
    }
    // One function was added before two others.
    expect(
      changes(
        profile([at("main", 2, 1), at("(anonymous)", 10, 1), at("(anonymous)", 20, 5), at("(anonymous)", 30, 6)]),
        profile([at("main", 2, 1), at("(anonymous)", 10, 5), at("(anonymous)", 20, 6)]),
      ),
    ).toEqual(["main 0/0", "(anonymous) ?", "(anonymous) ?", "(anonymous) ?"]);
  });

  it("tells methods apart above one that did not move, though each run samples others", () => {
    expect(
      changes(
        profile([at("last", 99, 1), at("(anonymous)", 10, 5), at("(anonymous)", 20, 6), at("render", 90, 10)]),
        profile([at("last", 99, 1), at("(anonymous)", 10, 4), at("(anonymous)", 30, 7), at("render", 3, 400)]),
      ),
    ).toEqual([
      "last 0/0",
      "(anonymous) 1/1",
      "(anonymous) 6/6",
      "render 10/10",
      "[(anonymous) -7/-7]",
      "[render -400/-400]",
    ]);
  });

  it("goes by name alone when the profiler has no line of the declaration", () => {
    const jfr = (line: number, self: number) => profile([at("com.x.App.run", line, self)], { profiler: "JFR" });
    expect(changes(jfr(12, 5), jfr(30, 3))).toEqual(["com.x.App.run 2/2"]);
    const memray = (line: number, self: number) =>
      profile([at("main", 9, 1), at("<lambda>", line, self)], { profiler: "memray" });
    expect(changes(memray(3, 5), memray(4, 3))).toEqual(["main 0/0", "<lambda> 2/2"]);
  });

  it.each(["(anonymous)", "<lambda>", "App.<genexpr>"])("never takes one %s for another", (name) => {
    const now = profile([at(name, 5, 9)]);
    expect(changes(now, profile([at(name, 5, 4)]))).toEqual([`${name} 5/5`]);
    expect(changes(now, profile([at(name, 8, 4)]))).toEqual([`${name} ?`]);
    expect(changes(now, profile([]))).toEqual([`${name} 9/9`]);
  });

  it("leaves methods of one name without a line unknown", () => {
    const nowhere = { file: null, line: null };
    const base = profile([
      ["(anonymous)", 500, 500, nowhere],
      ["(anonymous)", 2, 2, nowhere],
    ]);
    expect(changes(profile([["(anonymous)", 3, 3, nowhere]]), base)).toEqual(["(anonymous) ?"]);
  });

  it.each([
    ["com.x.App$$Lambda/0x00007f01.run", "com.x.App$$Lambda/0x00007fa2.run"],
    ["com/x/App$$Lambda$14.0x0800.accept", "com/x/App$$Lambda$15.0x0801.accept"],
    ["com.x.App$$Lambda$14/99887.accept", "com.x.App$$Lambda$2/1234.accept"],
    ["java.lang.invoke.LambdaForm$MH/0x01.invoke", "java.lang.invoke.LambdaForm$MH/0x02.invoke"],
    ["<built-in method __new__ of type object at 0x1051f2620>", "<built-in method __new__ of type object at 0x1014>"],
  ])("neither matches %s with one of another run nor calls it new", (a, b) => {
    const nowhere = { file: null, line: null };
    expect(changes(profile([[a, 5, 5, nowhere]]), profile([[b, 3, 3, nowhere]]))).toEqual([`${a} ?`]);
  });

  it.each(["/ci/lib.py", "C:\\ci\\lib.py"])("reads the place out of a name in %s, a file that is not here", (file) => {
    const helper = (line: number, self: number) =>
      [`helper (${file}:${line})`, self, self, { file: null, line: null }] satisfies Method;
    expect(changes(profile([helper(3, 5)]), profile([helper(6, 3)]))).toEqual([`helper (${file}:3) 2/2`]);
  });

  it("keeps the names of different files and lambdas of different classes apart", () => {
    const nowhere = { file: null, line: null };
    const now = profile([
      ["helper (/ci/a.py:3)", 5, 5, nowhere],
      ["A$$Lambda/0x01.run", 5, 5, nowhere],
    ]);
    const base = profile([
      ["helper (/ci/b.py:3)", 3, 3, nowhere],
      ["B$$Lambda/0x01.run", 3, 3, nowhere],
    ]);
    expect(changes(now, base)).toEqual([
      "helper (/ci/a.py:3) 5/5",
      "A$$Lambda/0x01.run 5/5",
      "[helper (/ci/b.py:3) -3/-3]",
      "[B$$Lambda/0x01.run -3/-3]",
    ]);
  });

  it("handles missing weights and empty profiles", () => {
    const empty = profile([]);
    const now = profile([["a", 1, 1]]);
    now.methods[0]!.selfWeight = null;
    expect(changes(now, empty)).toEqual(["a 0/1"]);
    expect(changes(empty, now)).toEqual(["[a 0/-1]"]);
    expect(changes(empty, empty)).toEqual([]);
  });
});

it("sorts by change both ways, unknown changes last", () => {
  const base = profile([
    ["down", 9, 9],
    ["same", 5, 5],
    ["(anonymous)", 5, 5, { line: 1, file: "/p/b.py" }],
  ]);
  const now = profile([
    ["(anonymous)", 50, 50, { line: 2, file: "/p/b.py" }],
    ["up", 8, 8],
    ["same", 5, 5],
    ["down", 1, 1],
  ]);
  const names = (desc: boolean) =>
    sortByChange(compareMethods(now, base), "self", desc).map((m) => now.frames[m.frame]!.name);
  expect(names(true)).toEqual(["up", "same", "down", "(anonymous)"]);
  expect(names(false)).toEqual(["down", "same", "up", "(anonymous)"]);
});

it("compares profiles that measure the same only", () => {
  const cpu = profile([]);
  expect(comparable(cpu, profile([]))).toBe(true);
  // yappi says `App.run` on the wall clock where cProfile says `run`.
  expect(comparable(cpu, profile([], { profiler: "cProfile" }))).toBe(false);
  expect(comparable(profile([], { profiler: "node --cpu-prof" }), profile([], { profiler: "V8 CPU profile" }))).toBe(
    true,
  );
  expect(comparable(cpu, profile([], { unit: "samples" }))).toBe(false);
  const samples = (profiler: string, mode: ProfileMode = "cpu") => profile([], { unit: "samples", profiler, mode });
  expect(comparable(samples("JFR"), samples("JFR"))).toBe(true);
  expect(comparable(samples("JFR"), samples("async-profiler"))).toBe(false);
  expect(comparable(samples("JFR"), samples("JFR", "liveObjects"))).toBe(false);
});

it("signs a change unless it rounds to nothing", () => {
  expect(formatChange(120, "ms")).toBe("+120 ms");
  expect(formatChange(-1500, "ms")).toBe("−1.50 s");
  expect(formatChange(-0.04, "ms")).toBe("0.0 ms");
  expect(formatChange(1, "samples")).toBe("+1 sample");
  expect(formatChange(0, "samples")).toBe("0 samples");
  expect(formatChange(-2048, "bytes")).toBe("−2.0 KB");
});
