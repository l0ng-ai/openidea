import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { commands, Location } from "@/platform/ipc";

const { lspGoto, lspGotoImplementation, findSymbols, navIndexDefinitions } = vi.hoisted(() => ({
  lspGoto: vi.fn<typeof commands.lspGoto>(),
  lspGotoImplementation: vi.fn<typeof commands.lspGotoImplementation>(),
  findSymbols: vi.fn<typeof commands.findSymbols>(),
  navIndexDefinitions: vi.fn<typeof commands.navIndexDefinitions>(),
}));
vi.mock("@/platform/ipc", async (orig) => {
  const real = await orig<typeof import("@/platform/ipc")>();
  const fsReadText: typeof commands.fsReadText = async () => ({
    status: "error",
    error: { kind: "notFound", message: "not found" },
  });
  const navInheritance: typeof commands.navInheritance = async () => ({ status: "ok", data: [] });
  return {
    ...real,
    isTauri: () => true,
    commands: {
      ...real.commands,
      lspGoto,
      lspGotoDefinition: async (
        doc: Parameters<typeof lspGoto>[0],
        pos: Parameters<typeof lspGoto>[1],
        exact: Parameters<typeof lspGoto>[3],
      ) => {
        const answer = await lspGoto(doc, pos, "definition", exact);
        if (answer.status !== "ok") return answer;
        return { status: "ok" as const, data: { targets: answer.data, origin: null } };
      },
      lspGotoImplementation,
      findSymbols,
      navIndexDefinitions,
      fsReadText,
      navInheritance,
    },
  };
});
vi.mock("@tauri-apps/api/core", async (orig) => ({
  ...(await orig<object>()),
  Channel: class {
    onmessage = () => {};
  },
}));

const { gotoTargets } = await import("./navigation");
const { useProject } = await import("@/platform/project");
const { lspDoc } = await import("./lsp");
const { closePopup } = await import("./popupStore");
const { invalidateConfigurationNavigation } = await import("./configurationNavigation");
const { provideEditorService } = await import("@/workbench/contributions");
const openFile = vi.fn(async (_path: string, _opts: unknown) => {});
provideEditorService({ openFile } as never);

const loc = (path: string, line = 1, col = 2): Location => ({
  path,
  uri: null,
  range: { start: { line, col }, end: { line, col: col + 3 } },
});
const ok = (data: Location[]) => ({ status: "ok" as const, data });
const declared = loc("/p/store.go");
const implementation = loc("/p/iface.go");

const TEXT = "package p\n\nfunc (s *Store) Search() {}\n";
const editor = (text: string, language: string, path: string) =>
  new EditorView({
    state: EditorState.create({
      doc: text,
      extensions: [lspDoc.of({ doc: 1, path, language, uiMode: language, readOnly: false })],
    }),
    parent: document.body,
  });

let view: EditorView;
beforeEach(() => {
  vi.clearAllMocks();
  invalidateConfigurationNavigation();
  lspGoto.mockResolvedValue(ok([]));
  lspGotoImplementation.mockResolvedValue(ok([]));
  findSymbols.mockResolvedValue({ status: "ok", data: [] });
  navIndexDefinitions.mockResolvedValue({ status: "ok", data: [] });
  view = editor(TEXT, "go", "/p/store.go");
});
afterEach(() => {
  view.destroy();
  closePopup();
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

/** Go to Implementation on `Search`, at the method's name. */
const gotoSearch = () => gotoTargets(view, "implementation", TEXT.indexOf("Search") + 2);

it("keeps manual Java implementation navigation with both arrows and Inheritors off", async () => {
  const text = "interface Store { void search(); }";
  view.destroy();
  view = editor(text, "java", "/p/Store.java");
  const editorSettings = {
    gutterIconsDisabled: ["inheritors", "supers"],
    inlay: { codeVision: true, codeVisionInheritors: false },
  };
  const previous = useProject.getState().settings;
  try {
    useProject.setState({ settings: { editor: editorSettings } as never });
    lspGotoImplementation.mockResolvedValue(ok([loc("/p/StoreImpl.java", 2, 14)]));
    await gotoTargets(view, "implementation", text.indexOf("search") + 1);
    expect(lspGotoImplementation).toHaveBeenCalledOnce();
    expect(openFile).toHaveBeenCalledWith("/p/StoreImpl.java", { selection: { line: 2, col: 14 }, focus: true });
  } finally {
    useProject.setState({ settings: previous });
  }
});

describe("Go to Implementation on a symbol nothing implements", () => {
  it("navigates to the declaration, like IDEA", async () => {
    lspGoto.mockResolvedValue(ok([declared]));
    await gotoSearch();
    expect(openFile.mock.calls.map(([path]) => path)).toEqual(["/p/store.go"]);
    expect(lspGotoImplementation).toHaveBeenCalledOnce();
    expect(lspGoto.mock.calls.map(([, , kind]) => kind)).toEqual(["definition"]);
  });

  it("navigates when the server reports its failed search as an error", async () => {
    lspGotoImplementation.mockResolvedValue({
      status: "error",
      error: { kind: "protocol", message: "no interfaces implemented by this method" },
    });
    lspGoto.mockResolvedValue(ok([declared]));
    await gotoSearch();
    expect(openFile.mock.calls.map(([path]) => path)).toEqual(["/p/store.go"]);
  });

  it("still navigates to the implementations when there are some", async () => {
    lspGotoImplementation.mockResolvedValue(ok([implementation]));
    await gotoSearch();
    expect(openFile.mock.calls.map(([path]) => path)).toEqual(["/p/iface.go"]);
    expect(lspGoto).not.toHaveBeenCalled();
  });

  it("does not navigate onto the declaration the caret is already on", async () => {
    const at = TEXT.indexOf("Search");
    const col = at - (TEXT.lastIndexOf("\n", at) + 1);
    lspGoto.mockResolvedValue(
      ok([{ ...declared, range: { start: { line: 2, col }, end: { line: 2, col: col + 6 } } }]),
    );
    await gotoSearch();
    expect(openFile).not.toHaveBeenCalled();
    expect(document.querySelector(".cm-lsp-hint")?.textContent).toBe("No implementations found");
  });

  it("keeps the not-found hint when the declaration request fails", async () => {
    lspGoto.mockRejectedValue(new Error("timeout"));
    await gotoSearch();
    expect(openFile).not.toHaveBeenCalled();
    expect(document.querySelector(".cm-lsp-hint")?.textContent).toBe("No implementations found");
  });

  it("ignores the caret's own declaration among several targets", async () => {
    const at = TEXT.indexOf("Search");
    const col = at - (TEXT.lastIndexOf("\n", at) + 1);
    const self = { ...declared, range: { start: { line: 2, col }, end: { line: 2, col: col + 6 } } };
    lspGoto.mockResolvedValue(ok([self, loc("/p/other.go")]));
    await gotoSearch();
    expect(openFile.mock.calls.map(([path]) => path)).toEqual(["/p/other.go"]);
  });

  it("keeps an unavailable server's error instead of inventing a target", async () => {
    lspGotoImplementation.mockResolvedValue({
      status: "error",
      error: { kind: "unavailable", message: "no implementation provider" },
    });
    lspGoto.mockResolvedValue(ok([declared]));
    await gotoSearch();
    expect(lspGoto).not.toHaveBeenCalled();
    expect(openFile).not.toHaveBeenCalled();
    expect(document.querySelector(".cm-lsp-hint")).not.toBeNull();
  });

  it("navigates to a type's declaration from a usage", async () => {
    const text = "package p\n\nvar s Store\n";
    view.destroy();
    view = editor(text, "go", "/p/store.go");
    lspGoto.mockResolvedValue(ok([loc("/p/store.go", 0, 5)]));
    await gotoTargets(view, "implementation", text.indexOf("Store") + 2);
    expect(openFile).toHaveBeenCalledWith("/p/store.go", { selection: { line: 0, col: 5 }, focus: true });
  });

  it("covers Python, whose servers have no type hierarchy", async () => {
    const text = "class Order:\n    pass\n\nuse = Order\n";
    view.destroy();
    view = editor(text, "python", "/p/order.py");
    lspGoto.mockResolvedValue(ok([loc("/p/order.py", 0, 6)]));
    await gotoTargets(view, "implementation", text.lastIndexOf("Order") + 2);
    expect(openFile).toHaveBeenCalledWith("/p/order.py", { selection: { line: 0, col: 6 }, focus: true });
  });

  it("finds a C source definition from the project index when clangd only returns the header", async () => {
    const name = "verify_firmware";
    const text = `int ${name}(const char *signed_fw_path);\n`;
    const col = text.indexOf(name);
    const range = { start: { line: 0, col }, end: { line: 0, col: col + name.length } };
    const symbol = (path: string, line: number, definition = true) => ({
      name,
      kind: "function" as const,
      container: null,
      path,
      relPath: path.slice(1),
      range: { start: { line, col }, end: { line, col: col + name.length } },
      definition,
      score: 1,
      indices: [],
    });
    view.destroy();
    view = editor(text, "c", "/p/pki_check_bin.h");
    lspGoto.mockResolvedValue(ok([{ path: "/p/pki_check_bin.h", range }]));
    findSymbols.mockResolvedValue({
      status: "ok",
      data: [symbol("/p/pki_check_bin.h", 0, false), symbol("/p/pki_check_bin.c", 190)],
    });
    await gotoTargets(view, "implementation", col + 2);
    expect(findSymbols).toHaveBeenCalledWith(name, "all", 500);
    expect(openFile).toHaveBeenCalledWith("/p/pki_check_bin.c", { selection: { line: 190, col }, focus: true });
    expect(navIndexDefinitions).not.toHaveBeenCalled();
  });

  it("does not treat another header declaration as a C implementation", async () => {
    const name = "verify_firmware";
    const text = `int ${name}(const char *signed_fw_path);\n`;
    const col = text.indexOf(name);
    const range = { start: { line: 0, col }, end: { line: 0, col: col + name.length } };
    view.destroy();
    view = editor(text, "c", "/p/pki_check_bin.h");
    lspGoto.mockResolvedValue(ok([{ path: "/p/pki_check_bin.h", range }]));
    findSymbols.mockResolvedValue({
      status: "ok",
      data: [
        {
          name,
          kind: "function" as const,
          container: null,
          path: "/p/other.h",
          relPath: "p/other.h",
          range,
          definition: false,
          score: 1,
          indices: [],
        },
      ],
    });
    await gotoTargets(view, "implementation", col + 2);
    expect(openFile).not.toHaveBeenCalled();
    expect(document.querySelector(".cm-lsp-hint")?.textContent).toBe("No implementations found");
  });

  it("prefers the header's own source among same-name definitions elsewhere", async () => {
    const name = "verify_firmware";
    const text = `int ${name}(const char *signed_fw_path);\n`;
    const col = text.indexOf(name);
    const range = { start: { line: 0, col }, end: { line: 0, col: col + name.length } };
    const symbol = (path: string, line: number, definition = true) => ({
      name,
      kind: "function" as const,
      container: null,
      path,
      relPath: path.slice(1),
      range: { start: { line, col }, end: { line, col: col + name.length } },
      definition,
      score: 1,
      indices: [],
    });
    view.destroy();
    view = editor(text, "c", "/p/pki_check_bin.h");
    lspGoto.mockResolvedValue(ok([{ path: "/p/pki_check_bin.h", range }]));
    findSymbols.mockResolvedValue({
      status: "ok",
      data: [
        symbol("/p/pki_check_bin.h", 0, false),
        symbol("/p/pki_check_bin.c", 190),
        symbol("/kernel/5.15/gvt/firmware.c", 149),
        symbol("/kernel/5.4/gvt/firmware.c", 154),
      ],
    });
    await gotoTargets(view, "implementation", col + 2);
    expect(openFile).toHaveBeenCalledExactlyOnceWith("/p/pki_check_bin.c", {
      selection: { line: 190, col },
      focus: true,
    });
  });

  it("finds a static inline definition in the header clangd points at", async () => {
    const name = "clamp_value";
    const text = `#include "util.h"\nint main(void) { return ${name}(1, 0, 10); }\n`;
    const range = { start: { line: 0, col: 0 }, end: { line: 0, col: 4 } };
    view.destroy();
    view = editor(text, "c", "/p/main.c");
    lspGoto.mockResolvedValue(ok([{ path: "/p/util.h", range }]));
    findSymbols.mockResolvedValue({
      status: "ok",
      data: [
        {
          name,
          kind: "function" as const,
          container: null,
          path: "/p/util.h",
          relPath: "p/util.h",
          range: { start: { line: 5, col: 23 }, end: { line: 5, col: 23 + name.length } },
          definition: true,
          score: 1,
          indices: [],
        },
      ],
    });
    await gotoTargets(view, "implementation", text.indexOf(name) + 2);
    expect(openFile).toHaveBeenCalledWith("/p/util.h", { selection: { line: 5, col: 23 }, focus: true });
  });

  it("picks the included header's definition among arch copies", async () => {
    const name = "in_compat_syscall";
    const text = `#include <linux/compat.h>\nint main(void) { return ${name}(); }\n`;
    const definition = (path: string, line: number) => ({
      name,
      kind: "function" as const,
      container: null,
      path,
      relPath: path.slice(1),
      range: { start: { line, col: 19 }, end: { line, col: 19 + name.length } },
      definition: true,
      score: 1,
      indices: [],
    });
    view.destroy();
    view = editor(text, "c", "/p/net/core/sock.c");
    findSymbols.mockResolvedValue({
      status: "ok",
      data: [
        definition("/p/arch/sparc/include/asm/compat.h", 182),
        definition("/p/include/linux/compat.h", 936),
        definition("/p/include/linux/compat.h", 944),
        definition("/p/arch/x86/include/asm/compat.h", 171),
      ],
    });
    await gotoTargets(view, "implementation", text.indexOf(name) + 2);
    expect(openFile).toHaveBeenCalledWith("/p/include/linux/compat.h", {
      selection: { line: 936, col: 19 },
      focus: true,
    });
  });

  it("finds a static inline definition when clangd answers nothing", async () => {
    const name = "clamp_value";
    const text = `#include "util.h"\nint main(void) { return ${name}(1, 0, 10); }\n`;
    view.destroy();
    view = editor(text, "c", "/p/main.c");
    findSymbols.mockResolvedValue({
      status: "ok",
      data: [
        {
          name,
          kind: "function" as const,
          container: null,
          path: "/p/common.h",
          relPath: "p/common.h",
          range: { start: { line: 5, col: 23 }, end: { line: 5, col: 23 + name.length } },
          definition: true,
          score: 1,
          indices: [],
        },
      ],
    });
    await gotoTargets(view, "implementation", text.indexOf(name) + 2);
    expect(openFile).toHaveBeenCalledWith("/p/common.h", { selection: { line: 5, col: 23 }, focus: true });
  });
});
