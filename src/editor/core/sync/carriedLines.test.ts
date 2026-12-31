import { ChangeSet, Text } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import { changedRegion, lineRegions } from "@/test/reload";
import { carriedLines, minimalChanges } from "./diff";

/** Where each line of `before` goes: sent as one region, as the backend sends it, and as a resync does. */
function carry(before: string, after: string) {
  const [a, b] = [Text.of(before.split("\n")), Text.of(after.split("\n"))];
  return [changedRegion(before, after), lineRegions(before, after), minimalChanges(before, after)].map((changes) => {
    const set = ChangeSet.of(changes, a.length);
    expect(set.apply(a).toString()).toBe(after);
    const to = carriedLines(a, set, b);
    return Array.from({ length: a.lines }, (_, line) => to(line));
  });
}

describe("where the lines of a reloaded file went", () => {
  it.each<[string, string, string, (number | null)[]]>([
    ["lines removed around one", "A\nB\nC\nD\nE", "A\nC\nE", [0, null, 1, null, 2]],
    ["the first and the last lines removed", "a1\na2\nb1\nb2\nc1\nc2", "b1\nb2", [null, null, 0, 1, null, null]],
    ["lines added above", "a()\nb()", "x()\ny()\na()\nb()", [2, 3]],
    ["a line like the removed one stays", "x\nlog1()\nlog2()", "x\nlog2()", [0, null, 1]],
    ["only the indentation tells lines apart", "x\n  log()\n    log()", "x\n    log()", [0, null, 1]],
    ["the last line, without a line break", "a()\nb()", "a()\n", [0, null]],
    ["other lines, more than before", "run()\nb()\nc()\nend()", "run()\nxx()\nyy()\nzz()\nend()", [0, null, null, 4]],
    ["lines rewritten in place", "a\nb1()\nc1()\nd", "a\nxx()\nyy()\nd", [0, 1, 2, 3]],
    ["an edit and a new line above", "v = 1\nend()", "# note\nv = 2\nend()", [null, 2]],
    ["an edit and a new line below", "total = 1\nend()", "total = 2\nmore()\nend()", [null, 2]],
    ["a short line that could be either of two", "a\ni = 1\nb", "a\nq\nindex = 10\nb", [0, null, 3]],
    ["a removed line above an edit", "skip()\nvalue = 1", "value = 2", [null, null]],
    ["a call put on one line", "call(\n  first,\n  second\n)", "call(first, second)", [null, null, null, null]],
    ["a call split into lines", "x\ncall(first, second)\ny", "x\ncall(\n  first,\n  second,\n)\ny", [0, null, 5]],
    ["lines wrapped in a block", "x\nfoo()\nbar()\ny", "x\nif (ok) {\n  foo()\n  bar()\n}\ny", [0, null, null, 5]],
    ["a block moved down", "m1()\nm2()\nk1()\nk2()\nk3()", "k1()\nk2()\nk3()\nm1()\nm2()", [null, null, 0, 1, 2]],
    ["repeated lines", "a {\n}\nb {\n}\nc {\n}", "a {\n}\nc {\n}", [0, 1, null, null, 2, 3]],
    ["a line emptied", "a()\nb()\nc()", "a()\n\nc()", [0, null, 2]],
    ["nothing left", "a()\nb()", "", [null, null]],
  ])("%s", (_, before, after, want) => {
    expect(carry(before, after)).toEqual([want, want, want]);
  });

  it("keeps the lines outside a region that is too large to compare", () => {
    const old = (n: number) => Array.from({ length: n }, (_, i) => `old ${i}`);
    const before = ["a", "gone", "b", ...old(40_000), "c", "d"];
    const after = ["a", "b", ...old(30_000).map((text) => `new ${text}`), "c", "d"];
    const [a, b] = [Text.of(before), Text.of(after)];
    const [from, to] = [a.line(4).from, a.line(40_003).to];
    const changes = [
      { from: 2, to: 7, insert: "" },
      { from, to, insert: after.slice(2, -2).join("\n") },
    ];
    const at = carriedLines(a, ChangeSet.of(changes, a.length), b);
    expect([0, 1, 2, 20_000, 40_003, 40_004].map(at)).toEqual([0, null, 1, null, 30_002, 30_003]);
  });

  const gone = Array.from({ length: 60_000 }, (_, i) => `    gone${i}()`);
  it.each<[string, string[], string[], (number | null)[]]>([
    ["after it", ["head"], ["    keep()", "tail"], [0, 1, 2]],
    ["before it", ["head", "    keep()"], ["tail"], [0, 1, 2]],
    ["around it, all alike", ["a {", "    }", ""], ["", "    }", "b {", "}"], [0, 1, 2, 3, 4, 5, 6]],
    ["on both sides of what was removed", ["    }", "", "    }"], ["    }", "", "    }"], [0, 1, 2, 3, 4, 5]],
  ])("keeps the lines next to 60,000 removed ones: %s", (_, above, below, want) => {
    const [before, after] = [[...above, ...gone, ...below].join("\n"), [...above, ...below].join("\n")];
    const [a, b] = [Text.of(before.split("\n")), Text.of(after.split("\n"))];
    for (const changes of [changedRegion(before, after), lineRegions(before, after)]) {
      const at = carriedLines(a, ChangeSet.of(changes, a.length), b);
      const kept = [...above.keys(), ...below.map((_, i) => above.length + gone.length + i)];
      expect(kept.map(at)).toEqual(want);
      expect(at(above.length + 30_000)).toBeNull();
    }
  });
});
