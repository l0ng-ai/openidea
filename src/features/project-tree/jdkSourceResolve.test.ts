import { afterEach, describe, expect, it, vi } from "vitest";
import type { SymbolKind, WorkspaceSymbol } from "@/platform/ipc";

const ipc = vi.hoisted(() => ({ lspWorkspaceSymbols: vi.fn() }));
vi.mock("@/bindings", async (original) => {
  const real = await original<typeof import("@/bindings")>();
  return { ...real, commands: { ...real.commands, ...ipc } };
});

import { resolveJdkSource } from "./jdkSource";

const ok = <T>(data: T) => ({ status: "ok" as const, data });

const sym = (name: string, kind: SymbolKind, container: string | null, path: string): WorkspaceSymbol => ({
  name,
  kind,
  container,
  location: { path, uri: path, range: { start: { line: 3, col: 0 }, end: { line: 3, col: 0 } } },
});

const JDK = "/jdk21/lib/src.zip!/java.base/java/lang/String.java";
const JDT_URI = "jdt://contents/java.base/java.lang/String.class?=demo/%5C/jdk%5C/lib%5C/jrt-fs.jar%60java.base=x";

describe("resolveJdkSource", () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it("opens the jdt document the server indexes for the JDK class", async () => {
    ipc.lspWorkspaceSymbols.mockResolvedValue(
      ok([
        sym("StringBuilder", "class", "java.lang", "jdt://contents/java.base/java.lang/StringBuilder.class?=x"),
        sym("String", "class", "java.lang", JDT_URI),
      ]),
    );
    expect(await resolveJdkSource(JDK)).toEqual({ path: JDT_URI, line: 3, col: 0 });
    expect(ipc.lspWorkspaceSymbols.mock.calls[0]![1]).toBe("String");
  });

  it("matches the package even when the server prefixes a module or archive", async () => {
    ipc.lspWorkspaceSymbols.mockResolvedValue(ok([sym("String", "class", "java.base java.lang", JDT_URI)]));
    expect(await resolveJdkSource(JDK)).toMatchObject({ path: JDT_URI });
  });

  it("prefers a type kind over a same-named method or field", async () => {
    ipc.lspWorkspaceSymbols.mockResolvedValue(
      ok([
        sym("String", "method", "java.lang.Object", "file:///project/src/Main.java"),
        sym("String", "class", "java.lang", JDT_URI),
      ]),
    );
    expect(await resolveJdkSource(JDK)).toMatchObject({ path: JDT_URI });
  });

  it("uses java-analyzer's materialized source path when that is what the server returns", async () => {
    const cached = "/Users/me/Library/Caches/java-analyzer/sources/src/0123456789abcdef/java/lang/String.java";
    ipc.lspWorkspaceSymbols.mockResolvedValue(ok([sym("String", "class", "java.lang", cached)]));
    expect(await resolveJdkSource(JDK)).toMatchObject({ path: cached });
  });

  it("returns null for a class not found in the index", async () => {
    ipc.lspWorkspaceSymbols.mockResolvedValue(
      ok([sym("String", "class", "com.example", "jdt://contents/app.jar/com.example/String.class?=x")]),
    );
    expect(await resolveJdkSource(JDK)).toBeNull();
  });

  it("returns null when the query fails so the caller falls back to the archive text", async () => {
    ipc.lspWorkspaceSymbols.mockRejectedValue(new Error("no server"));
    expect(await resolveJdkSource(JDK)).toBeNull();
  });

  it("does not query for paths that are not JDK classes", async () => {
    expect(await resolveJdkSource("/project/src/main/java/App.java")).toBeNull();
    expect(ipc.lspWorkspaceSymbols).not.toHaveBeenCalled();
  });
});
