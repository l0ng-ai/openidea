import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Location, OutlineItem, Pos, Range, References } from "@/platform/ipc";
import { IpcError } from "@/platform/ipc";

const ipc = vi.hoisted(() => ({
  docOutline: vi.fn(),
  docPythonOutlineAt: vi.fn(),
  docOpen: vi.fn(),
  docClose: vi.fn(),
  fsReadFileLines: vi.fn(),
}));
vi.mock("@/platform/ipc", async (orig) => {
  const real = await orig<typeof import("@/platform/ipc")>();
  return { ...real, isTauri: () => true, commands: { ...real.commands, ...ipc } };
});
const python = vi.hoisted(() => ({ hierarchy: null as unknown }));
vi.mock("@/editor/navigation/pythonHierarchy", async (orig) => ({
  ...(await orig<object>()),
  projectPythonHierarchy: async () => python.hierarchy,
}));
vi.mock("@tauri-apps/api/core", async (orig) => ({
  ...(await orig<object>()),
  Channel: class {
    onmessage = () => {};
  },
}));

const { overriddenMethods, overriddenReferences } = await import("./overriddenReferences");
const { pythonHierarchy } = await import("@/editor/navigation/pythonHierarchy");

const ok = <T>(data: T) => ({ status: "ok" as const, data });
const span = (line: number, col: number, len: number): Range => ({
  start: { line, col },
  end: { line, col: col + len },
});
const item = (
  name: string,
  kind: OutlineItem["kind"],
  line: number,
  end: number,
  children: OutlineItem[] = [],
): OutlineItem => ({
  name,
  kind,
  detail: null,
  range: { start: { line, col: 0 }, end: { line: end, col: 1 } },
  selection_range: span(line, kind === "class" ? 6 : 8, name.length),
  children,
});
const loc = (path: string, line: number, col = 8): Location => ({ path, range: span(line, col, 4) });
const refsOf = (locations: Location[] = [], incomplete: References["incomplete"] = null): References => ({
  locations,
  incomplete,
});

beforeEach(() => {
  ipc.docOutline.mockReset();
  ipc.docPythonOutlineAt.mockReset();
  ipc.docOpen.mockReset();
  ipc.docClose.mockReset().mockResolvedValue(ok(null));
  ipc.fsReadFileLines.mockReset();
});

afterEach(() => {
  python.hierarchy = null;
});

describe("overriddenMethods", () => {
  it("reads a Python base's outline by path without opening its document", async () => {
    python.hierarchy = pythonHierarchy(
      [
        { path: "/p/base.py", line: 0, col: 6, name: "Repository", bases: [] },
        { path: "/p/impl.py", line: 0, col: 6, name: "MysqlRepository", bases: ["Repository"] },
      ],
      { readFiles: async (paths) => new Map(paths.map((p) => [p, null])) },
    );
    const implOutline = [item("MysqlRepository", "class", 0, 2, [item("save", "method", 1, 2)])];
    const baseOutline = [item("Repository", "class", 0, 5, [item("save", "method", 1, 2)])];
    ipc.docOutline.mockResolvedValue(ok(implOutline));
    ipc.docPythonOutlineAt.mockResolvedValue(ok(baseOutline));

    const found = await overriddenMethods("/p/impl.py", 9, { line: 1, col: 8 });

    expect(found).toEqual([{ path: "/p/base.py", range: span(1, 8, 4) }]);
    expect(ipc.docOutline).toHaveBeenCalledWith(9);
    expect(ipc.docPythonOutlineAt).toHaveBeenCalledWith("/p/base.py");
    expect(ipc.docOpen).not.toHaveBeenCalled();
    expect(ipc.docClose).not.toHaveBeenCalled();
  });
});

describe("overriddenReferences", () => {
  it("opens a base document once for all its methods, in method order", async () => {
    ipc.docOpen.mockResolvedValue(ok({ id: 10 }));
    let active = 0;
    let maxActive = 0;
    const requested: [number, number][] = [];
    const references = vi.fn(async (doc: number, pos: Pos) => {
      active++;
      maxActive = Math.max(maxActive, active);
      await Promise.resolve();
      active--;
      requested.push([doc, pos.line]);
      return refsOf([{ path: "/p/use.py", range: span(pos.line, 0, 1), uri: "jdt://use" }]);
    });

    const found = await overriddenReferences([loc("/p/base.py", 1), loc("/p/base.py", 4)], references);

    expect(ipc.docOpen).toHaveBeenCalledTimes(1);
    expect(ipc.docOpen).toHaveBeenCalledWith("/p/base.py");
    expect(ipc.docClose).toHaveBeenCalledTimes(1);
    expect(ipc.docClose).toHaveBeenCalledWith(10);
    expect(maxActive).toBe(1);
    expect(requested).toEqual([
      [10, 1],
      [10, 4],
    ]);
    expect(found.map((r) => r.locations[0]!.range.start.line)).toEqual([1, 4]);
  });

  it("keeps results aligned when methods on two base paths interleave", async () => {
    const ids: Record<string, number> = { "/p/a.py": 10, "/p/b.py": 11 };
    ipc.docOpen.mockImplementation(async (path: string) => ok({ id: ids[path] }));
    const references = vi.fn(async (doc: number, pos: Pos) =>
      refsOf([{ path: "/p/use.py", range: span(doc * 100 + pos.line, 0, 1), uri: "jdt://use" }]),
    );

    const found = await overriddenReferences([loc("/p/a.py", 1), loc("/p/b.py", 3), loc("/p/a.py", 5)], references);

    expect(ipc.docOpen.mock.calls.map(([p]) => p).sort()).toEqual(["/p/a.py", "/p/b.py"]);
    const closed = ipc.docClose.mock.calls.map(([id]) => id as number);
    expect(closed.sort((a, b) => a - b)).toEqual([10, 11]);
    const linesFor = (doc: number) =>
      references.mock.calls.filter(([d]) => d === doc).map(([, pos]) => (pos as Pos).line);
    expect(linesFor(10)).toEqual([1, 5]);
    expect(linesFor(11)).toEqual([3]);
    expect(found.map((r) => r.locations[0]!.range.start.line)).toEqual([1001, 1103, 1005]);
  });

  it("marks one method's non-cancel failure incomplete and still closes the document", async () => {
    ipc.docOpen.mockResolvedValue(ok({ id: 10 }));
    const references = vi.fn(async (_doc: number, pos: Pos) => {
      if (pos.line === 1) throw new Error("boom");
      return refsOf([{ path: "/p/use.py", range: span(pos.line, 0, 1), uri: "jdt://use" }]);
    });

    const found = await overriddenReferences([loc("/p/base.py", 1), loc("/p/base.py", 4)], references);

    expect(found).toEqual([
      { locations: [], incomplete: "serverFailed" },
      { locations: [{ path: "/p/use.py", range: span(4, 0, 1), uri: "jdt://use" }], incomplete: null },
    ]);
    expect(ipc.docOpen).toHaveBeenCalledTimes(1);
    expect(ipc.docClose).toHaveBeenCalledTimes(1);
    expect(ipc.docClose).toHaveBeenCalledWith(10);
  });

  it("rethrows a cancellation and still closes the document", async () => {
    ipc.docOpen.mockResolvedValue(ok({ id: 10 }));
    const references = vi.fn(async (_doc: number, pos: Pos) => {
      if (pos.line === 1) throw new IpcError({ kind: "cancelled", message: "cancelled" });
      return refsOf([]);
    });

    const methods = [loc("/p/base.py", 1), loc("/p/base.py", 4)];
    await expect(overriddenReferences(methods, references)).rejects.toMatchObject({ kind: "cancelled" });
    expect(ipc.docOpen).toHaveBeenCalledTimes(1);
    expect(ipc.docClose).toHaveBeenCalledTimes(1);
    expect(ipc.docClose).toHaveBeenCalledWith(10);
  });

  it("leaves out super() calls among the references", async () => {
    ipc.docOpen.mockResolvedValue(ok({ id: 10 }));
    const call: Location = { path: "/p/service.py", range: span(1, 9, 4) };
    const superCall: Location = { path: "/p/other.py", range: span(2, 16, 4) };
    const FILES: Record<string, string[]> = {
      "/p/service.py": ["def use(repo: Repository):", "    repo.save()"],
      "/p/other.py": ["class Other(Repository):", "    def save(self):", "        super().save()"],
    };
    ipc.fsReadFileLines.mockImplementation(async (_request: number, queries: { path: string; lines: number[] }[]) =>
      ok(queries.map((q) => q.lines.map((line) => FILES[q.path]?.[line] ?? ""))),
    );
    const references = vi.fn(async () => refsOf([call, superCall]));

    const found = await overriddenReferences([loc("/p/base.py", 1)], references);

    expect(found).toEqual([{ locations: [call], incomplete: null }]);
  });
});
