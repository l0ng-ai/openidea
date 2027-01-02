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
import { frameLabel, frameSourceNote, isLibraryFrame } from "../frames";
import {
  adoptSession,
  handleDebugEvent,
  resumeExecution,
  revealFrame,
  selectFrame,
  selectSession,
  topFrame,
  useDebug,
  useExecutionPoint,
} from "../state";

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

/** A Java library caller: java-analyzer has its source, the stack no file. */
const caller: StackFrame = {
  id: 7,
  name: "SpringApplication.refreshContext",
  path: null,
  line: 242,
  column: 0,
  presentationHint: "subtle",
  sourceUrl: "dap-source:1/3",
};
const callerFile = "/tmp/.tmpA1/SpringApplication.java";

describe("a Java library caller", () => {
  it("is read when it is clicked, not when the program stops, and is highlighted then", async () => {
    ipc.debugStackTrace.mockResolvedValueOnce(ipc.ok([own, caller]));
    ipc.debugFetchSource.mockImplementation(async () => ipc.ok(callerFile));
    await stop();
    expect(opened.files).toEqual(["/proj/Program.cs"]);
    expect(ipc.debugFetchSource).not.toHaveBeenCalled();
    selectFrame(1, 7);
    await settle();
    expect(ipc.debugFetchSource).toHaveBeenCalledWith(expect.any(Number), "dap-source:1/3");
    expect(opened.library).toEqual([[callerFile, { line: 242, col: 0 }, { focus: false, scroll: "center" }]]);
    expect(useExecutionPoint.getState()).toMatchObject({ path: callerFile, line: 242, top: false });
    // Also back from another session, and not for the frames around it.
    adoptSession(2, { adapter: "netcoredbg" });
    selectSession(2);
    expect(useExecutionPoint.getState().path).toBeNull();
    selectSession(1);
    expect(useExecutionPoint.getState()).toMatchObject({ path: callerFile, line: 242 });
    selectFrame(1, 3);
    expect(useExecutionPoint.getState().path).toBe("/proj/Program.cs");
  });

  it("looks to the page like a frame without a source, before and after it was opened", async () => {
    const plain: StackFrame = { ...caller, sourceUrl: null };
    const native: StackFrame = { ...plain, id: 6, name: "sun.misc.Unsafe.park" };
    ipc.debugStackTrace.mockResolvedValueOnce(ipc.ok([native, caller, own]));
    ipc.debugFetchSource.mockImplementation(async () => ipc.ok(callerFile));
    await stop();
    // A pause in a native method goes to the project's own frame.
    expect(session().selectedFrame).toBe(own.id);
    selectFrame(1, 7);
    await settle();
    const now = session().frames[1]!;
    expect(frameLabel(now)).toBe(frameLabel(plain));
    expect(isLibraryFrame(now, "/proj")).toBe(true);
    expect(topFrame(session().frames)).toBe(session().frames[2]);
  });

  it("says that the debugger has no source for it", async () => {
    ipc.debugStackTrace.mockResolvedValueOnce(ipc.ok([own, caller]));
    ipc.debugFetchSource.mockImplementation(async () => ({
      status: "error",
      error: { kind: "protocol", message: "debug adapter connection closed" },
    }));
    await stop();
    selectFrame(1, 7);
    await settle();
    expect(opened.library).toEqual([]);
    expect(frameSourceNote(session())).toBe("The debugger did not provide the source: debug adapter connection closed");
  });
});

describe.each([
  ["a Java library caller", caller],
  ["a Source Link frame", external],
])("a late source of %s", (_, frame) => {
  const moves: Array<[string, () => void]> = [
    ["Resume", () => void resumeExecution(1, async () => {})],
    ["the end of the session", () => handleDebugEvent(1, { kind: "terminated" } as never)],
    [
      "a switch to another session",
      () => {
        adoptSession(2, { adapter: "netcoredbg" });
        selectSession(2);
      },
    ],
    ["a right click on another frame", () => selectFrame(1, own.id, false)],
  ];
  it.each(moves)("opens nothing and shows no error after %s", async (_, move) => {
    for (const answer of [ipc.ok("/tmp/late"), { status: "error", error: { kind: "timedOut", message: "late" } }]) {
      useDebug.setState({ sessions: {}, active: null });
      adoptSession(1, { adapter: "netcoredbg" });
      let finish!: () => void;
      ipc.debugStackTrace.mockResolvedValueOnce(ipc.ok([own, frame]));
      ipc.debugFetchSource.mockImplementation(() => new Promise((resolve) => (finish = () => resolve(answer))));
      // oxlint-disable-next-line no-await-in-loop -- one session after the other
      await stop();
      selectFrame(1, frame.id);
      move();
      finish();
      // oxlint-disable-next-line no-await-in-loop -- one session after the other
      await settle();
      expect(opened.library).toEqual([]);
      expect(session().sourceError ?? null).toBeNull();
    }
  });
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
