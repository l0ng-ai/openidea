import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StackFrame } from "@/platform/ipc";

const ipc = vi.hoisted(() => {
  const ok = <T>(data: T) => ({ status: "ok" as const, data });
  return {
    ok,
    debugCapabilities: vi.fn(async () => ok(null)),
    debugThreads: vi.fn(async () => ok([{ id: 1, name: "main" }])),
    debugStackTrace: vi.fn(async () => ok([] as StackFrame[])),
    debugScopes: vi.fn(async () => ok([])),
    debugVariables: vi.fn(async () => ok([])),
    debugFetchSource: vi.fn(async (_request: number, _url: string) => ok("") as unknown),
    cancelRequest: vi.fn(async (_request: number) => ok(null)),
  };
});
vi.mock("@/platform/ipc", async (orig) => {
  const real = await orig<typeof import("@/platform/ipc")>();
  const { ok: _ok, ...commands } = ipc;
  return { ...real, commands: { ...real.commands, ...commands } };
});
const opened = vi.hoisted(() => ({ files: [] as string[], library: [] as Array<[string, unknown, unknown]> }));
vi.mock("@/workbench/contributions", async (orig) => ({
  ...(await orig<typeof import("@/workbench/contributions")>()),
  maybeEditorService: () => ({ openFile: async (path: string) => void opened.files.push(path) }),
}));
vi.mock("@/editor/api", async (orig) => ({
  ...(await orig<typeof import("@/editor/api")>()),
  openCodeLocation: async (path: string, selection: unknown, options: unknown) =>
    void opened.library.push([path, selection, options]),
}));
import { useProject } from "@/platform/project";
import { frameSourceNote } from "../frames";
import { adoptSession, handleDebugEvent, revealFrame, selectFrame, useDebug, useExecutionPoint } from "../state";

const cached = "/cache/OpenIDEA/sourcelink/raw.githubusercontent.com/JamesNK/Newtonsoft.Json/0a2e/Src/JsonConvert.cs";
const url = "https://raw.githubusercontent.com/JamesNK/Newtonsoft.Json/0a2e/Src/JsonConvert.cs";
const external: StackFrame = {
  id: 1,
  name: "Newtonsoft.Json.JsonConvert.SerializeObject()",
  path: cached,
  line: 611,
  column: 12,
  presentationHint: null,
  sourceUrl: url,
};
const noSymbols: StackFrame = {
  id: 2,
  name: "System.Collections.Generic.List<int>.Sort()",
  path: null,
  line: 0,
  column: 0,
  presentationHint: "subtle",
  missingSource: "symbols",
  module: "System.Private.CoreLib.dll",
};
const own: StackFrame = {
  id: 3,
  name: "Orders.Program.Main()",
  path: "/proj/Program.cs",
  line: 11,
  column: 8,
  presentationHint: null,
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const session = () => useDebug.getState().sessions[1]!;

beforeEach(() => {
  vi.clearAllMocks();
  opened.files.length = 0;
  opened.library.length = 0;
  useDebug.setState({ sessions: {}, active: null, stopSeq: 0, variablesEpoch: 0 });
  adoptSession(1, { adapter: "netcoredbg" });
  ipc.debugStackTrace.mockResolvedValue(ipc.ok([external, noSymbols, own]));
  ipc.debugFetchSource.mockImplementation(async () => ipc.ok(cached));
});

const stop = async () => {
  handleDebugEvent(1, { kind: "stopped", threadId: 1, allThreadsStopped: true, reason: "step", description: null });
  await settle();
  await settle();
};

it("reveals the adapter's library source read-only and highlights the stopped line", async () => {
  const path = "/cache/demo/OrderBook.java";
  const frame: StackFrame = { ...own, id: 1, name: "OrderBook.place", path, line: 13, column: 0, adapterSource: true };
  ipc.debugStackTrace.mockResolvedValueOnce(ipc.ok([frame, own]));
  await stop();
  expect(opened.library).toEqual([[path, { line: 13, col: 0 }, { focus: false, scroll: "visible" }]]);
  expect(useExecutionPoint.getState()).toMatchObject({ path, line: 13, top: true });
});

describe("external .NET frames", () => {
  it("downloads a Source Link frame's file and opens it read-only at the frame's line", async () => {
    await stop();
    expect(ipc.debugFetchSource).toHaveBeenCalledWith(expect.any(Number), url);
    expect(opened.library).toEqual([[cached, { line: 611, col: 12 }, { focus: false, scroll: "visible" }]]);
    expect(opened.files).toEqual([]);
    expect(frameSourceNote(session())).toBeNull();
  });

  it("says why a download failed instead of opening nothing", async () => {
    ipc.debugFetchSource.mockResolvedValueOnce({
      status: "error",
      error: { kind: "unavailable", message: "Could not reach raw.githubusercontent.com (offline?)" },
    } as never);
    await stop();
    expect(opened.library).toEqual([]);
    expect(frameSourceNote(session())).toBe(
      "Could not download the source: Could not reach raw.githubusercontent.com (offline?)",
    );
    // Another frame clears it.
    selectFrame(1, 3);
    await settle();
    expect(session().sourceError).toBeNull();
    expect(opened.files).toEqual(["/proj/Program.cs"]);
  });

  it("cancels a download another frame superseded, and doesn't open it when it finishes", async () => {
    let finish!: () => void;
    ipc.debugFetchSource.mockImplementationOnce(
      () => new Promise((resolve) => (finish = () => resolve(ipc.ok(cached)))),
    );
    await stop();
    const request = ipc.debugFetchSource.mock.calls[0]![0];
    selectFrame(1, 3);
    expect(ipc.cancelRequest).toHaveBeenCalledWith(request);
    finish();
    await settle();
    expect(opened.library).toEqual([]);
    expect(opened.files).toEqual(["/proj/Program.cs"]);
  });

  it("opens nothing for a frame without symbols and says how to get them", async () => {
    await stop();
    opened.library.length = 0;
    selectFrame(1, 2);
    await revealFrame(noSymbols, true);
    expect(opened.library).toEqual([]);
    expect(opened.files).toEqual([]);
    useProject.setState({ settings: { debugger: { skipLibraryCode: true } } } as never);
    expect(frameSourceNote(session())).toBe(
      'No symbols loaded for System.Private.CoreLib.dll. Turn off "Do not step into library scripts" to download them from the symbol servers.',
    );
    useProject.setState({ settings: { debugger: { skipLibraryCode: false } } } as never);
    expect(frameSourceNote(session())).toBe(
      "No symbols loaded for System.Private.CoreLib.dll. The Console shows what the symbol download found.",
    );
  });

  it("opens a decompiled frame read-only at its line and says where it came from", async () => {
    const decompiled: StackFrame = {
      id: 5,
      name: "Ext.Calc.Twice()",
      path: "/cache/OpenIDEA/dotnet-decompiled/lib.pdb/0A1BFFFFFFFF/Ext/Calc.cs",
      line: 8,
      column: 2,
      presentationHint: null,
      module: "Lib.dll",
      decompiled: true,
    };
    ipc.debugStackTrace.mockResolvedValueOnce(ipc.ok([decompiled, own]));
    await stop();
    expect(ipc.debugFetchSource).not.toHaveBeenCalled();
    expect(opened.library).toEqual([[decompiled.path, { line: 8, col: 2 }, { focus: false, scroll: "visible" }]]);
    expect(opened.files).toEqual([]);
    expect(frameSourceNote(session())).toBe("Decompiled from Lib.dll by ILSpy: it has no symbols or source.");
  });

  it("names the file of a frame whose symbols give no download", async () => {
    const lost: StackFrame = {
      ...external,
      id: 4,
      sourceUrl: null,
      missingSource: "source",
      path: "/_/src/Lib/Thing.cs",
    };
    ipc.debugStackTrace.mockResolvedValueOnce(ipc.ok([lost, own]));
    await stop();
    expect(ipc.debugFetchSource).not.toHaveBeenCalled();
    expect(opened.files).toEqual([]);
    expect(frameSourceNote(session())).toBe("No source for Thing.cs: its symbols don't say where to download it.");
  });
});
