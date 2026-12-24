import { beforeEach, describe, expect, it, vi } from "vitest";

/** Paths read from disk, one entry per path per read. */
const reads: string[] = [];
const disk = new Map<string, string>();
let readsHeld: Promise<void> = Promise.resolve();
const fsReadTexts = vi.fn(async (paths: string[]) => {
  reads.push(...paths);
  const data = paths.map((p) => disk.get(p) ?? null);
  await readsHeld;
  return { status: "ok", data };
});
const fsReadFileLines = vi.fn(async (_request: number, files: { path: string; lines: number[] }[]) => {
  reads.push(...files.map((f) => f.path));
  const data = files.map(({ path, lines }) => {
    const text = disk.get(path);
    if (text == null) return null;
    const split = text.split(/\r\n?|\n/);
    return lines.map((n) => (n < split.length ? split[n]! : null));
  });
  await readsHeld;
  return { status: "ok", data };
});
const fsReadText = vi.fn(async (path: string) => {
  reads.push(path);
  const data = disk.get(path);
  await readsHeld;
  return data == null ? { status: "error", error: { kind: "notFound", message: path } } : { status: "ok", data };
});
/** Virtual documents asked of the server; they fail once `readsHeld` resolves. */
const lspVirtualDocument = vi.fn(async (uri: string) => {
  await readsHeld;
  return { status: "error", error: { kind: "notFound", message: uri } };
});
const referenceResponse = vi.fn();
vi.mock("@/platform/ipc", async (orig) => {
  const actual = await orig<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    isTauri: () => true,
    commands: {
      ...actual.commands,
      fsReadTexts,
      fsReadFileLines,
      fsReadText,
      lspVirtualDocument,
      lspReferences: vi.fn(),
    },
  };
});
/** Open editors' text by path. */
const open = new Map<string, string>();
let editorTextTaken = 0;
vi.mock("@/editor/api", async (orig) => ({
  ...(await orig<typeof import("@/editor/api")>()),
  editorsFor: (path: string) => {
    const text = open.get(path);
    const toJSON = () => (editorTextTaken++, text!.split("\n"));
    return text == null ? [] : [{ view: { state: { doc: { toJSON } } } }];
  },
}));
vi.mock("./ipc", async (orig) => ({
  ...(await orig<typeof import("./ipc")>()),
  lspRequest: (request: () => unknown) => {
    request();
    return referenceResponse();
  },
}));
const channels: { onmessage: (refs: unknown) => void }[] = [];
vi.mock("@tauri-apps/api/core", async (orig) => ({
  ...(await orig<object>()),
  Channel: class {
    onmessage = () => {};
    constructor() {
      channels.push(this);
    }
  },
}));

const { fetchUsages } = await import("./usages");

const at = (path: string) => ({ path, range: { start: { line: 1, col: 4 }, end: { line: 1, col: 8 } } });
const refs = (...paths: string[]) => ({ locations: paths.map(at), incomplete: null });
const context = { doc: 1, path: "/p/Main.java", line: 0, col: 0, word: "used", view: null };

/** Starts a search whose server answer waits for the returned `finish`. */
async function search(onPartial: (found: { groups: { path: string; usages: { text: string }[] }[] }) => void) {
  let finish!: (refs: unknown) => void;
  referenceResponse.mockReturnValueOnce(new Promise((r) => (finish = r)));
  const before = channels.length;
  const done = fetchUsages(context, 1, onPartial);
  await vi.waitFor(() => expect(channels.length).toBeGreaterThan(before));
  return { channel: channels.at(-1)!, finish, done };
}

beforeEach(() => {
  reads.length = 0;
  editorTextTaken = 0;
  lspVirtualDocument.mockClear();
  disk.clear();
  open.clear();
  readsHeld = Promise.resolve();
  for (const name of ["A", "B", "C", "D"]) disk.set(`/p/${name}.java`, `class ${name} {\n    used();\n}`);
});

describe("fetchUsages", () => {
  it("reads each file once, though partial results repeat those found before", async () => {
    const partials: unknown[] = [];
    const s = await search((found) => partials.push(found));
    s.channel.onmessage(refs("/p/A.java", "/p/B.java"));
    await vi.waitFor(() => expect(partials).toHaveLength(1));
    s.channel.onmessage(refs("/p/A.java", "/p/B.java", "/p/C.java"));
    await vi.waitFor(() => expect(partials).toHaveLength(2));
    s.finish(refs("/p/A.java", "/p/B.java", "/p/C.java", "/p/D.java"));
    const found = await s.done;
    expect(found.groups.map((g) => g.path)).toEqual(["/p/A.java", "/p/B.java", "/p/C.java", "/p/D.java"]);
    expect(found.groups.every((g) => g.usages[0]!.text === "    used();")).toBe(true);
    expect(reads.sort()).toEqual(["/p/A.java", "/p/B.java", "/p/C.java", "/p/D.java"]);
  });

  it("does not read again the files a partial result is still reading", async () => {
    let release!: () => void;
    readsHeld = new Promise((r) => (release = r));
    const s = await search(() => {});
    s.channel.onmessage(refs("/p/A.java", "/p/B.java"));
    await vi.waitFor(() => expect(reads).toHaveLength(2));
    s.finish(refs("/p/A.java", "/p/B.java"));
    await new Promise((r) => setTimeout(r, 10));
    release();
    const found = await s.done;
    expect(found.groups.map((g) => g.usages[0]!.text)).toEqual(["    used();", "    used();"]);
    expect(reads).toHaveLength(2);
  });

  it("shows an editor's text when it opened after a partial result read the file", async () => {
    const partials: unknown[] = [];
    const s = await search((found) => partials.push(found));
    s.channel.onmessage(refs("/p/A.java", "/p/B.java"));
    await vi.waitFor(() => expect(partials).toHaveLength(1));
    open.set("/p/A.java", "class A {\n    used(); // edited\n}");
    s.finish(refs("/p/A.java", "/p/B.java"));
    const found = await s.done;
    expect(found.groups[0]!.usages[0]!.text).toBe("    used(); // edited");
  });

  it("reads again a file a partial result could not read", async () => {
    disk.delete("/p/B.java");
    const partials: unknown[] = [];
    const s = await search((found) => partials.push(found));
    s.channel.onmessage(refs("/p/A.java", "/p/B.java"));
    await vi.waitFor(() => expect(partials).toHaveLength(1));
    disk.set("/p/B.java", "class B {\n    used();\n}");
    s.finish(refs("/p/A.java", "/p/B.java"));
    const found = await s.done;
    expect(found.groups[1]!.usages[0]!.text).toBe("    used();");
  });

  it("reads again a file whose read failed while the final result waited for it", async () => {
    let release!: () => void;
    readsHeld = new Promise((r) => (release = r));
    disk.delete("/p/B.java");
    const s = await search(() => {});
    s.channel.onmessage(refs("/p/A.java", "/p/B.java"));
    await vi.waitFor(() => expect(reads).toHaveLength(2));
    disk.set("/p/B.java", "class B {\n    used();\n}");
    s.finish(refs("/p/A.java", "/p/B.java"));
    await new Promise((r) => setTimeout(r, 10));
    release();
    const found = await s.done;
    expect(found.groups[1]!.usages[0]!.text).toBe("    used();");
  });

  it("does not keep the unsaved text of an editor opened while a partial result read the file", async () => {
    let release!: () => void;
    readsHeld = new Promise((r) => (release = r));
    const partials: unknown[] = [];
    const s = await search((found) => partials.push(found));
    s.channel.onmessage(refs("/p/A.java", "/p/B.java"));
    await vi.waitFor(() => expect(reads).toHaveLength(2));
    open.set("/p/A.java", "class A {\n    used(); // discarded\n}");
    release();
    await vi.waitFor(() => expect(partials).toHaveLength(1));
    open.delete("/p/A.java");
    s.finish(refs("/p/A.java", "/p/B.java"));
    const found = await s.done;
    expect(found.groups[0]!.usages[0]!.text).toBe("    used();");
  });

  it("reads a file whose editor closed while other files were read", async () => {
    open.set("/p/A.java", "class A {\n    used(); // unsaved\n}");
    const partials: unknown[] = [];
    const s = await search((found) => partials.push(found));
    s.channel.onmessage(refs("/p/D.java"));
    await vi.waitFor(() => expect(partials).toHaveLength(1));
    let release!: () => void;
    readsHeld = new Promise((r) => (release = r));
    s.finish(refs("/p/A.java", "/p/B.java", "/p/C.java", "/p/D.java"));
    await vi.waitFor(() => expect(reads).toContain("/p/C.java"));
    open.delete("/p/A.java");
    release();
    const found = await s.done;
    expect(found.groups[0]!.usages[0]!.text).toBe("    used();");
  });

  it("reads a missing file once per result, as before", async () => {
    disk.delete("/p/B.java");
    const partials: unknown[] = [];
    const s = await search((found) => partials.push(found));
    s.channel.onmessage(refs("/p/A.java", "/p/B.java"));
    await vi.waitFor(() => expect(partials).toHaveLength(1));
    s.finish(refs("/p/A.java", "/p/B.java"));
    await s.done;
    expect(reads.filter((p) => p === "/p/B.java")).toHaveLength(2);
  });

  it("shows a file whose editor opened and closed while an earlier result was read", async () => {
    let release!: () => void;
    readsHeld = new Promise((r) => (release = r));
    const s = await search(() => {});
    s.channel.onmessage(refs("/p/B.java"));
    await vi.waitFor(() => expect(reads).toHaveLength(1));
    s.finish(refs("/p/A.java", "/p/B.java"));
    open.set("/p/A.java", disk.get("/p/A.java")!);
    await new Promise((r) => setTimeout(r, 10));
    release();
    open.delete("/p/A.java");
    const found = await s.done;
    expect(found.groups.map((g) => g.usages[0]!.text)).toEqual(["    used();", "    used();"]);
  });

  it("takes an open editor's text once per result, however many usages it has", async () => {
    open.set("/p/A.java", "class A {\n    used(); used(); used();\n}");
    const partials: unknown[] = [];
    const s = await search((found) => partials.push(found));
    s.channel.onmessage(refs("/p/A.java", "/p/A.java", "/p/A.java", "/p/B.java"));
    await vi.waitFor(() => expect(partials).toHaveLength(1));
    s.finish(refs("/p/A.java", "/p/A.java", "/p/A.java", "/p/B.java"));
    await s.done;
    expect(editorTextTaken).toBe(2);
  });

  it("asks for a failing virtual document no more often than before", async () => {
    let release!: () => void;
    readsHeld = new Promise((r) => (release = r));
    const lib = "jdt://contents/lib/Lib.class";
    const s = await search(() => {});
    s.channel.onmessage(refs(lib, "/p/A.java"));
    await vi.waitFor(() => expect(lspVirtualDocument).toHaveBeenCalled());
    s.finish(refs(lib, "/p/A.java"));
    await new Promise((r) => setTimeout(r, 10));
    release();
    await s.done;
    expect(lspVirtualDocument).toHaveBeenCalledTimes(1);
  });

  it("reads again a file whose editor closed after a partial result", async () => {
    open.set("/p/A.java", "class A {\n    used(); // unsaved\n}");
    const partials: unknown[] = [];
    const s = await search((found) => partials.push(found));
    s.channel.onmessage(refs("/p/A.java", "/p/B.java"));
    await vi.waitFor(() => expect(partials).toHaveLength(1));
    open.delete("/p/A.java");
    s.finish(refs("/p/A.java", "/p/B.java"));
    const found = await s.done;
    expect(found.groups[0]!.usages[0]!.text).toBe("    used();");
  });

  it("reads only the usage lines, not whole files", async () => {
    disk.set("/p/A.java", `class A {\n    used();\n${"    extra();\n".repeat(200)}}`);
    disk.set("/p/B.java", `class B {\n    used();\n${"    extra();\n".repeat(200)}}`);
    const s = await search(() => {});
    s.finish(refs("/p/A.java", "/p/B.java"));
    const found = await s.done;
    expect(found.groups.map((g) => g.usages[0]!.text)).toEqual(["    used();", "    used();"]);
    expect(fsReadTexts).not.toHaveBeenCalled();
    expect(fsReadText).not.toHaveBeenCalled();
    expect(fsReadFileLines).toHaveBeenCalled();
    const queries = fsReadFileLines.mock.calls.flatMap((c) => c[1]);
    expect(queries.every((q) => q.lines.every((n) => n === 1))).toBe(true);
  });

  it("loads a new line of a file a partial result already read", async () => {
    disk.set("/p/A.java", "class A {\n    used();\n    used();\n}");
    const atLine = (path: string, line: number) => ({
      path,
      range: { start: { line, col: 4 }, end: { line, col: 8 } },
    });
    const partials: unknown[] = [];
    const s = await search((found) => partials.push(found));
    s.channel.onmessage({ locations: [atLine("/p/A.java", 1)], incomplete: null });
    await vi.waitFor(() => expect(partials).toHaveLength(1));
    s.finish({ locations: [atLine("/p/A.java", 1), atLine("/p/A.java", 2)], incomplete: null });
    const found = await s.done;
    expect(found.groups[0]!.usages.map((u) => u.text)).toEqual(["    used();", "    used();"]);
    expect(fsReadFileLines.mock.calls.map((c) => c[1])).toEqual([
      [{ path: "/p/A.java", lines: [1] }],
      [{ path: "/p/A.java", lines: [2] }],
    ]);
  });

  it("shows the editor's text for usages found after a file read from disk was opened", async () => {
    const atLine = (line: number) => ({ path: "/p/A.java", range: { start: { line, col: 4 }, end: { line, col: 8 } } });
    const partials: unknown[] = [];
    const s = await search((found) => partials.push(found));
    s.channel.onmessage({ locations: [atLine(1)], incomplete: null });
    await vi.waitFor(() => expect(partials).toHaveLength(1));
    open.set("/p/A.java", "class A {\n    used(); // one\n    used(); // two\n}");
    s.finish({ locations: [atLine(1), atLine(2)], incomplete: null });
    const found = await s.done;
    expect(found.groups[0]!.usages.map((u) => u.text)).toEqual(["    used(); // one", "    used(); // two"]);
  });

  it("reads whole files in one batch when the server has no line command", async () => {
    fsReadFileLines.mockResolvedValueOnce({ status: "error", error: { kind: "unsupported", message: "" } } as never);
    const s = await search(() => {});
    s.finish(refs("/p/A.java", "/p/B.java", "/p/C.java"));
    const found = await s.done;
    expect(fsReadTexts.mock.calls).toEqual([[["/p/A.java", "/p/B.java", "/p/C.java"]]]);
    expect(fsReadText).not.toHaveBeenCalled();
    expect(found.groups.map((g) => g.usages[0]!.text)).toEqual(["    used();", "    used();", "    used();"]);
  });

  it("reads the final result under the search's request", async () => {
    referenceResponse.mockResolvedValueOnce(refs("/p/A.java"));
    await fetchUsages(context, 1);
    expect(fsReadFileLines.mock.calls.map((c) => c[0])).toEqual([1]);
  });

  it("gives only the last read the search's request, which a partial read would cancel", async () => {
    const partials: unknown[] = [];
    const s = await search((found) => partials.push(found));
    s.channel.onmessage(refs("/p/A.java"));
    await vi.waitFor(() => expect(partials).toHaveLength(1));
    s.finish(refs("/p/A.java", "/p/B.java"));
    await s.done;
    const requests = fsReadFileLines.mock.calls.map((c) => c[0]);
    expect(requests).toHaveLength(2);
    expect(requests[0]).not.toBe(1);
    expect(requests[1]).toBe(1);
  });

  it("finishes the search when a partial result's read is cancelled", async () => {
    const unhandled: unknown[] = [];
    const note = (reason: unknown) => void unhandled.push(reason);
    process.on("unhandledRejection", note);
    try {
      fsReadFileLines.mockResolvedValueOnce({ status: "error", error: { kind: "cancelled", message: "" } } as never);
      const partials: unknown[] = [];
      const s = await search((found) => partials.push(found));
      s.channel.onmessage(refs("/p/A.java"));
      await vi.waitFor(() => expect(fsReadFileLines).toHaveBeenCalled());
      await new Promise((r) => setTimeout(r, 10));
      s.finish(refs("/p/A.java"));
      const found = await s.done;
      expect(found.groups[0]!.usages[0]!.text).toBe("    used();");
      expect(partials).toHaveLength(0);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", note);
    }
  });
});
