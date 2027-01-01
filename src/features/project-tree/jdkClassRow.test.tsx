import { afterEach, describe, expect, it, vi } from "vitest";
import type { SymbolKind, WorkspaceSymbol } from "@/platform/ipc";
import { provideEditorService, type EditorService } from "@/workbench/contributions";
import { openClassRow } from "./ProjectView";
import type { ProjectNode } from "./model";

const ipc = vi.hoisted(() => ({
  lspWorkspaceSymbols: vi.fn(),
  lspResolveClassFile: vi.fn(),
  docOpen: vi.fn(),
  docClose: vi.fn(),
  docOutline: vi.fn(),
}));
vi.mock("@/bindings", async (original) => {
  const real = await original<typeof import("@/bindings")>();
  return { ...real, commands: { ...real.commands, ...ipc } };
});

const ok = <T,>(data: T) => ({ status: "ok" as const, data });
const sym = (name: string, kind: SymbolKind, container: string | null, path: string): WorkspaceSymbol => ({
  name,
  kind,
  container,
  location: { path, uri: path, range: { start: { line: 7, col: 0 }, end: { line: 7, col: 0 } } },
});

const JDK = "/jdk21/lib/src.zip!/java.base/java/lang/String.java";
const JDT_URI = "jdt://contents/java.base/java.lang/String.class?=demo/jdk/lib/jrt-fs.jar`java.base=x";
const node = { key: JDK, path: JDK, readOnly: true, dir: false, label: "String.java" } as ProjectNode;

describe("openClassRow on a JDK source", () => {
  afterEach(() => {
    vi.resetAllMocks();
  });

  it("opens the server-indexed source instead of the src.zip text", async () => {
    ipc.lspResolveClassFile.mockRejectedValue(new Error("no class-file route"));
    ipc.lspWorkspaceSymbols.mockResolvedValue(ok([sym("String", "class", "java.lang", JDT_URI)]));
    const openFile = vi.fn(async () => {});
    provideEditorService({ openFile, activePath: () => null } as unknown as EditorService);

    await openClassRow(node, { focus: true });

    expect(ipc.lspWorkspaceSymbols).toHaveBeenCalled();
    expect(openFile).toHaveBeenCalledWith(JDT_URI, expect.objectContaining({ focus: true }));
    expect(openFile).not.toHaveBeenCalledWith(JDK, expect.anything());
  });

  it("resolves through lspResolveClassFile first and lands on the class declaration", async () => {
    // The class-file route is the same one Maven classes use; java-analyzer answers it for
    // JDK src.zip sources. It must win over workspace symbols.
    const cached = "/Users/me/Caches/java-analyzer/sources/src/abcdef0123456789/java/lang/String.java";
    ipc.lspResolveClassFile.mockResolvedValue(ok(cached));
    ipc.docOpen.mockResolvedValue(ok({ id: 12 }));
    ipc.docClose.mockResolvedValue(ok(null));
    ipc.docOutline.mockResolvedValue(
      ok([
        { name: "String", kind: "class", selection_range: { start: { line: 41, col: 0 }, end: { line: 41, col: 0 } } },
      ]),
    );
    const openFile = vi.fn(async () => {});
    provideEditorService({ openFile, activePath: () => null } as unknown as EditorService);
    const win = window as unknown as Record<string, unknown>;
    win.__TAURI_INTERNALS__ = {};
    try {
      await openClassRow(node, { focus: true });
      expect(ipc.lspResolveClassFile).toHaveBeenCalledWith(JDK);
      expect(ipc.lspWorkspaceSymbols).not.toHaveBeenCalled();
      expect(openFile).toHaveBeenCalledWith(
        cached,
        expect.objectContaining({ selection: expect.objectContaining({ line: 41 }) }),
      );
    } finally {
      delete win.__TAURI_INTERNALS__;
    }
  });

  it("falls back to workspace symbols when class-file resolution fails", async () => {
    ipc.lspResolveClassFile.mockRejectedValue(new Error("jdtls rejects .java"));
    ipc.lspWorkspaceSymbols.mockResolvedValue(ok([sym("String", "class", "java.lang", JDT_URI)]));
    const openFile = vi.fn(async () => {});
    provideEditorService({ openFile, activePath: () => null } as unknown as EditorService);

    await openClassRow(node);

    expect(ipc.lspResolveClassFile).toHaveBeenCalledWith(JDK);
    expect(openFile).toHaveBeenCalledWith(JDT_URI, expect.anything());
  });

  it("opens java-analyzer's materialized source path", async () => {
    ipc.lspResolveClassFile.mockRejectedValue(new Error("no class-file route"));
    const cached = "/Users/me/Caches/java-analyzer/sources/src/abcdef0123456789/java/lang/String.java";
    ipc.lspWorkspaceSymbols.mockResolvedValue(ok([sym("String", "class", "java.lang", cached)]));
    const openFile = vi.fn(async () => {});
    provideEditorService({ openFile, activePath: () => null } as unknown as EditorService);

    await openClassRow(node);

    expect(openFile).toHaveBeenCalledWith(cached, expect.anything());
  });

  it("falls back to the src.zip text when no server indexes the class", async () => {
    ipc.lspResolveClassFile.mockRejectedValue(new Error("no class-file route"));
    ipc.lspWorkspaceSymbols.mockResolvedValue(ok([]));
    const openFile = vi.fn(async () => {});
    provideEditorService({ openFile, activePath: () => null } as unknown as EditorService);

    await openClassRow(node);

    expect(openFile).toHaveBeenCalledWith(JDK, expect.anything());
  });

  it("does not touch project source files", async () => {
    const projectNode = {
      key: "/p/src/App.java",
      path: "/p/src/App.java",
      readOnly: false,
      dir: false,
      label: "App.java",
    } as ProjectNode;
    ipc.lspWorkspaceSymbols.mockResolvedValue(ok([sym("App", "class", "app", "jdt://contents/x")]));
    const openFile = vi.fn(async () => {});
    provideEditorService({ openFile, activePath: () => null } as unknown as EditorService);

    await openClassRow(projectNode);

    expect(ipc.lspWorkspaceSymbols).not.toHaveBeenCalled();
    expect(openFile).toHaveBeenCalledWith("/p/src/App.java", expect.anything());
  });
});
