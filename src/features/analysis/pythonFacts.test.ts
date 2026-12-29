import { Text } from "@codemirror/state";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PythonFacts } from "@/platform/ipc";
import { pythonFactsOf } from "./pythonFacts";

const ipc = vi.hoisted(() => ({
  docPythonFacts: vi.fn<(doc: number) => Promise<PythonFacts>>(),
}));
vi.mock("@/platform/ipc", async (orig) => {
  const actual = await orig<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    isTauri: () => true,
    commands: { ...actual.commands, docPythonFacts: ipc.docPythonFacts },
  };
});
vi.mock("@tauri-apps/api/core", () => ({ Channel: class {} }));
vi.mock("@/editor/lsp/lsp", () => ({
  lspRequest: (run: () => Promise<unknown>) => run(),
}));

const DOC = 7;
const factsOf = (): PythonFacts => ({ classes: [], suppressions: [], shadowings: [] });

describe("pythonFactsOf", () => {
  beforeEach(() => {
    ipc.docPythonFacts.mockReset();
  });

  it("sends one request for concurrent calls with the same text and document", async () => {
    let resolve!: (facts: PythonFacts) => void;
    const pending = new Promise<PythonFacts>((r) => {
      resolve = r;
    });
    ipc.docPythonFacts.mockImplementationOnce(() => pending);
    const text = Text.of(["x = 1"]);
    const first = pythonFactsOf(DOC, text);
    const second = pythonFactsOf(DOC, text);
    expect(second).toBe(first);
    expect(ipc.docPythonFacts).toHaveBeenCalledTimes(1);
    expect(ipc.docPythonFacts).toHaveBeenCalledWith(DOC);
    const facts = factsOf();
    resolve(facts);
    await expect(first).resolves.toBe(facts);
    await expect(second).resolves.toBe(facts);
    expect(ipc.docPythonFacts).toHaveBeenCalledTimes(1);
  });

  it("reuses the resolved facts for the same text", async () => {
    const text = Text.of(["x = 1"]);
    const facts = factsOf();
    ipc.docPythonFacts.mockResolvedValue(facts);
    await expect(pythonFactsOf(DOC, text)).resolves.toBe(facts);
    await expect(pythonFactsOf(DOC, text)).resolves.toBe(facts);
    expect(ipc.docPythonFacts).toHaveBeenCalledTimes(1);
  });

  it("requests again when an edit replaces the text", async () => {
    const before = Text.of(["x = 1"]);
    const after = before.replace(0, before.length, Text.of(["x = 2"]));
    const first = factsOf();
    const second = factsOf();
    ipc.docPythonFacts.mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    await expect(pythonFactsOf(DOC, before)).resolves.toBe(first);
    await expect(pythonFactsOf(DOC, after)).resolves.toBe(second);
    expect(ipc.docPythonFacts).toHaveBeenCalledTimes(2);
  });

  it("requests separately for another document with the same text", async () => {
    const text = Text.of(["x = 1"]);
    const first = factsOf();
    const second = factsOf();
    ipc.docPythonFacts.mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    await expect(pythonFactsOf(1, text)).resolves.toBe(first);
    await expect(pythonFactsOf(2, text)).resolves.toBe(second);
    expect(ipc.docPythonFacts).toHaveBeenNthCalledWith(1, 1);
    expect(ipc.docPythonFacts).toHaveBeenNthCalledWith(2, 2);
  });

  it("does not cache a failed request", async () => {
    const text = Text.of(["x = 1"]);
    const facts = factsOf();
    ipc.docPythonFacts.mockRejectedValueOnce(new Error("boom")).mockResolvedValueOnce(facts);
    await expect(pythonFactsOf(DOC, text)).rejects.toThrow("boom");
    await expect(pythonFactsOf(DOC, text)).resolves.toBe(facts);
    expect(ipc.docPythonFacts).toHaveBeenCalledTimes(2);
  });

  it("keeps a newer entry when an older request fails", async () => {
    const text = Text.of(["x = 1"]);
    let rejectFirst!: (error: Error) => void;
    const first = new Promise<PythonFacts>((_, reject) => {
      rejectFirst = reject;
    });
    const second = factsOf();
    ipc.docPythonFacts.mockImplementationOnce(() => first).mockResolvedValueOnce(second);
    const stale = pythonFactsOf(1, text);
    const current = pythonFactsOf(2, text);
    rejectFirst(new Error("boom"));
    await expect(stale).rejects.toThrow("boom");
    await expect(current).resolves.toBe(second);
    await expect(pythonFactsOf(2, text)).resolves.toBe(second);
    expect(ipc.docPythonFacts).toHaveBeenCalledTimes(2);
  });

  it("returns the facts object unchanged", async () => {
    const range = { start: { line: 0, col: 0 }, end: { line: 0, col: 1 } };
    const facts: PythonFacts = {
      classes: [{ name: "A", selection: range, definitionLine: 1, bases: ["B"], attributes: [], methods: [] }],
      suppressions: [{ ids: ["PyUnusedLocal"], range }],
      shadowings: [{ name: "x", selection: range, statement: range }],
    };
    const text = Text.of(["class A(B): pass"]);
    ipc.docPythonFacts.mockResolvedValue(facts);
    const result = await pythonFactsOf(DOC, text);
    expect(result).toBe(facts);
    expect(result).toEqual(facts);
  });
});
