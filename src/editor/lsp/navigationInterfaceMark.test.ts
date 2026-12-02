/** Interface markers in the implementation chooser (`locationItems(..., true)`). */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OutlineItem } from "@/bindings";

const { readManyFileLines, withDocument, docOutline } = vi.hoisted(() => ({
  readManyFileLines: vi.fn<() => Promise<Map<string, string[] | null>>>(async () => new Map()),
  withDocument: vi.fn<(path: string, fn: (doc: number) => Promise<unknown>) => Promise<unknown>>(async (_path, fn) =>
    fn(1),
  ),
  docOutline: vi.fn<(doc: number) => Promise<OutlineItem[]>>(async () => []),
}));

vi.mock("./files", async (orig) => {
  const real = await orig<typeof import("./files")>();
  return { ...real, readManyFileLines, withDocument };
});
vi.mock("@/platform/ipc", async (orig) => {
  const real = await orig<typeof import("@/platform/ipc")>();
  return { ...real, call: (p: Promise<unknown>) => p, commands: { ...real.commands, docOutline } };
});
vi.mock("./lsp", async (orig) => {
  const real = await orig<typeof import("./lsp")>();
  return { ...real, lspRequest: (run: () => Promise<unknown>) => run() };
});

const { locationItems } = await import("./navigation");
const { useProject } = await import("@/platform/project");

const PATH = "/p/svc.go";
const item = (
  name: string,
  kind: OutlineItem["kind"],
  line: number,
  col: number,
  children: OutlineItem[] = [],
): OutlineItem => ({
  name,
  detail: null,
  kind,
  range: { start: { line, col }, end: { line, col: col + name.length } },
  selection_range: { start: { line, col }, end: { line, col: col + name.length } },
  children,
  visibility: null,
});
const target = (line: number, col: number): Parameters<typeof locationItems>[0][number] => ({
  path: PATH,
  uri: null,
  range: { start: { line, col }, end: { line, col: col + 11 } },
});

const OUTLINE: OutlineItem[] = [
  item("Pet", "interface", 4, 5, [item("Speak", "method", 7, 1)]),
  item("(*base).Wake", "method", 12, 18),
  item("Cat", "struct", 16, 5, [item("Speak", "method", 19, 25)]),
];

const SOURCE = [
  "",
  "",
  "",
  "",
  "type Pet interface {",
  "",
  "",
  "  Speak(text string) (bool, error)",
  "}",
  "",
  "",
  "",
  "func (b *base) Wake() error { return nil }",
  "",
  "",
  "",
  "type Cat struct{}",
  "",
  "",
  "func (c *Cat) Speak(text string) (bool, error) { return false, nil }",
];

beforeEach(() => {
  useProject.setState({ project: { root: "/p" } as never, settings: null });
  readManyFileLines.mockResolvedValue(new Map([[PATH, SOURCE]]));
  withDocument.mockImplementation(async (_path, fn) => fn(1));
  docOutline.mockResolvedValue(OUTLINE);
});
afterEach(() => {
  useProject.setState({ project: null, settings: null });
  vi.clearAllMocks();
});

describe("implementation chooser interface markers", () => {
  it("replaces the file icon with the badge for an interface method", async () => {
    const rows = await locationItems([target(7, 1), target(12, 18)], true);
    expect(rows.map((r) => r.symbol)).toEqual(["interface", undefined]);
    // One icon per row: the badge stands in for the file icon, it does not join it.
    expect(rows[0]!.icon).toBeUndefined();
    expect(rows[1]!.icon).toBeTruthy();
  });

  it("marks an interface type itself", async () => {
    const rows = await locationItems([target(4, 5)], true);
    expect(rows[0]!.symbol).toBe("interface");
    expect(rows[0]!.icon).toBeUndefined();
  });

  it("does not mark a concrete method of a struct", async () => {
    const rows = await locationItems([target(19, 25)], true);
    expect(rows[0]!.symbol).toBeUndefined();
    expect(rows[0]!.icon).toBeTruthy();
  });

  it("does nothing without the flag (other choosers)", async () => {
    const rows = await locationItems([target(7, 1), target(12, 18)]);
    expect(rows.map((r) => r.symbol)).toEqual([undefined, undefined]);
    expect(rows.map((r) => !!r.icon)).toEqual([true, true]);
    expect(docOutline).not.toHaveBeenCalled();
  });

  it("reads no outlines when the targets span many files", async () => {
    const many = Array.from({ length: 9 }, (_, i) => ({ ...target(7, 1), path: `/p/f${i}.go` }));
    readManyFileLines.mockResolvedValue(new Map(many.map((t) => [t.path, SOURCE])));
    const rows = await locationItems(many, true);
    expect(rows.every((r) => r.symbol === undefined && !!r.icon)).toBe(true);
    expect(docOutline).not.toHaveBeenCalled();
    expect(withDocument).not.toHaveBeenCalled();
  });

  it("leaves rows unmarked when the target outline is unavailable", async () => {
    docOutline.mockRejectedValueOnce(new Error("no document symbols"));
    const rows = await locationItems([target(7, 1)], true);
    expect(rows[0]!.symbol).toBeUndefined();
    expect(rows[0]!.icon).toBeTruthy();
  });
});
