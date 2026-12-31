import { beforeEach, describe, expect, it, vi } from "vitest";
import { detectRunTargets } from "./targets";
import { inTripleQuotes, pythonTargets } from "./pythonTargets";

vi.mock("./pythonTargets", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./pythonTargets")>();
  return {
    ...actual,
    inTripleQuotes: vi.fn(actual.inTripleQuotes),
    pythonTargets: vi.fn(actual.pythonTargets),
  };
});

describe("Python run-target gates", () => {
  beforeEach(() => {
    vi.mocked(inTripleQuotes).mockClear();
    vi.mocked(pythonTargets).mockClear();
  });

  it("skips the per-line passes when a file has nothing to report", () => {
    expect(detectRunTargets("x = 1\nprint(x)\n", "app.py")).toEqual([]);
    expect(vi.mocked(inTripleQuotes)).not.toHaveBeenCalled();
    expect(vi.mocked(pythonTargets)).not.toHaveBeenCalled();
  });

  it("scans declarations and keeps a doctest-only file off pythonTargets", () => {
    const declared = detectRunTargets("def test_x():\n    pass\n", "test_app.py");
    expect(vi.mocked(pythonTargets)).toHaveBeenCalledTimes(1);
    expect(declared.map((t) => [t.line, t.kind, t.path.join("/")])).toEqual([[0, "test", "test_x"]]);

    vi.mocked(pythonTargets).mockClear();
    vi.mocked(inTripleQuotes).mockClear();
    const doc = detectRunTargets('"""\n>>> 1 + 1\n2\n"""\n', "calc.py");
    expect(vi.mocked(inTripleQuotes)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(pythonTargets)).not.toHaveBeenCalled();
    expect(doc).toMatchObject([{ line: 0, kind: "suite", name: "calc", doctest: true }]);
  });
});
