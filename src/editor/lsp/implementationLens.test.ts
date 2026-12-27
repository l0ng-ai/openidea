import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { Location, OutlineItem } from "@/platform/ipc";
import { codeLenses, type EditorDocContext } from "@/editor/api";
import { lspDoc } from "./lsp";

const ipc = vi.hoisted(() => ({
  docOutline: vi.fn(),
  docOpen: vi.fn(),
  docClose: vi.fn(async () => ({ status: "ok" as const, data: null })),
  lspImplementations: vi.fn(),
  lspTypeHierarchy: vi.fn(),
  findSymbols: vi.fn(),
  fsReadTexts: vi.fn(),
  fsReadText: vi.fn(),
  cancelRequest: vi.fn<(id: number) => Promise<void>>(async () => {}),
}));
vi.mock("@/platform/ipc", async (orig) => {
  const real = await orig<typeof import("@/platform/ipc")>();
  return { ...real, isTauri: () => true, commands: { ...real.commands, ...ipc } };
});
vi.mock("@tauri-apps/api/core", async (orig) => ({
  ...(await orig<object>()),
  Channel: class {
    onmessage = () => {};
  },
}));

const { implementationsLens } = await import("./implementationLens");
const { useLspPopup } = await import("./popupStore");
const { useProject } = await import("@/platform/project");
const { noteOtherChanges } = await import("@/editor/navigation/implementationGutter");
const { emitLocalIdeEvent } = await import("@/platform/ipc");

const ctx = { doc: 7, path: "/p/A.java", language: "java", uiMode: "Java", readOnly: false };
const views: EditorView[] = [];
const ok = <T>(data: T) => ({ status: "ok" as const, data });

const DOC = [
  "interface Foo {}",
  "abstract class Bar {}",
  "final class Baz {}",
  "class Qux extends Bar {}",
  "abstract class Base {",
  "  void run() {}",
  "  abstract void go();",
  "  final void stop() {}",
  "}",
].join("\n");

const item = (name: string, kind: OutlineItem["kind"], line: number, col: number): OutlineItem => {
  const range = { start: { line, col: 0 }, end: { line, col: DOC.split("\n")[line]!.length } };
  return {
    name,
    kind,
    detail: null,
    range,
    selection_range: { start: { line, col }, end: { line, col: col + name.length } },
    children: [],
  };
};

const outline: OutlineItem[] = [
  item("Foo", "interface", 0, 10),
  item("Bar", "class", 1, 15),
  item("Baz", "class", 2, 12),
  item("Qux", "class", 3, 6),
  {
    ...item("Base", "class", 4, 15),
    range: { start: { line: 4, col: 0 }, end: { line: 8, col: 1 } },
    children: [item("run", "method", 5, 7), item("go", "method", 6, 16), item("stop", "method", 7, 13)],
  },
];

const loc = (path: string, line: number): Location => ({
  path,
  range: { start: { line, col: 0 }, end: { line, col: 10 } },
});

function editor(docCtx: EditorDocContext = ctx) {
  const view = new EditorView({
    state: EditorState.create({
      doc: DOC,
      extensions: [lspDoc.of(docCtx), implementationsLens()],
    }),
    parent: document.body,
  });
  views.push(view);
  return view;
}

const settle = () => vi.advanceTimersByTimeAsync(1200);
const titles = (view: EditorView) =>
  view.state
    .facet(codeLenses)
    .filter((l) => l.kind === "inheritors")
    .map((l) => l.title);

async function flush() {
  await vi.advanceTimersByTimeAsync(1);
}

beforeEach(() => {
  vi.useFakeTimers();
  ipc.docOutline.mockReset().mockImplementation(async () => ok(outline));
  ipc.docOpen.mockReset().mockImplementation(async () => ok({ id: 99 }));
  ipc.lspTypeHierarchy.mockReset().mockResolvedValue(ok([]));
  ipc.findSymbols.mockReset().mockResolvedValue(ok([]));
  ipc.fsReadTexts.mockReset().mockImplementation(async (paths: string[]) => ok(paths.map(() => "class Impl {}")));
  ipc.fsReadText.mockReset().mockRejectedValue(new Error("no file"));
  ipc.cancelRequest.mockClear();
  ipc.lspImplementations
    .mockReset()
    .mockImplementation(async (_req: number, _doc: number, positions: []) =>
      ok(
        positions.map((p: { line: number }) =>
          p.line === 0 ? [loc("/p/one.rs", 0), loc("/p/two.rs", 0)] : [loc("/p/three.rs", 0)],
        ),
      ),
    );
  useProject.setState({
    settings: { editor: { inlay: { codeVision: true, codeVisionInheritors: true } } } as never,
  });
});

afterEach(() => {
  views.splice(0).forEach((v) => v.destroy());
  useLspPopup.setState({ popup: null, seq: 0, focusSeq: 0 });
  useProject.setState({ settings: null });
  vi.useRealTimers();
});

describe("implementationsLens", () => {
  it("counts the inheritors of every extensible class and the overriders of its methods, worded as IntelliJ IDEA's", async () => {
    const view = editor();
    await settle();
    // Foo (interface): implementations. Bar, Qux, Base (classes, abstract or not): inheritors. Baz is final.
    // run(): overrides; go() (abstract): implementations; stop() is final.
    expect(titles(view)).toEqual([
      "2 implementations",
      "1 inheritor",
      "1 inheritor",
      "1 inheritor",
      "1 override",
      "1 implementation",
    ]);
  });

  it("shows no lens without implementations", async () => {
    ipc.lspImplementations.mockResolvedValue(ok([]));
    const view = editor();
    await settle();
    expect(titles(view)).toEqual([]);
  });

  it("shows the lens with Gutter Icons off", async () => {
    useProject.setState({
      settings: {
        editor: {
          showGutterIcons: false,
          gutterIconsDisabled: ["inheritors"],
          inlay: { codeVision: true, codeVisionInheritors: true },
        },
      } as never,
    });
    const view = editor();
    await settle();
    expect(titles(view)).toEqual([
      "2 implementations",
      "1 inheritor",
      "1 inheritor",
      "1 inheritor",
      "1 override",
      "1 implementation",
    ]);
  });

  it("hides the lens when the Code Vision Inheritors setting is off", async () => {
    useProject.setState({
      settings: { editor: { inlay: { codeVision: true, codeVisionInheritors: false } } } as never,
    });
    const view = editor();
    await settle();
    expect(titles(view)).toEqual([]);
  });

  it("stops automatic implementation and hierarchy requests after disabling Inheritors", async () => {
    const setInheritors = (codeVisionInheritors: boolean) => {
      const inlay = { codeVision: true, codeVisionInheritors, codeVisionUsages: true, codeVisionAuthor: true };
      useProject.setState({ settings: { editor: { inlay, gutterIconsDisabled: ["inheritors", "supers"] } } as never });
    };
    const refresh = async () => {
      ipc.lspImplementations.mockClear();
      ipc.lspTypeHierarchy.mockClear();
      for (let n = 0; n < 12; n++) {
        noteOtherChanges();
        emitLocalIdeEvent({ type: "fsChanged", created: [], modified: ["/p/Another.java"], removed: [] });
        // oxlint-disable-next-line no-await-in-loop -- let the editor settle between distinct refreshes
        await vi.advanceTimersByTimeAsync(5000);
      }
      return ipc.lspImplementations.mock.calls.length;
    };
    setInheritors(true);
    const view = editor();
    await settle();
    expect(await refresh()).toBe(12);
    setInheritors(false);
    await settle();
    expect(await refresh()).toBe(0);
    expect(titles(view)).toEqual([]);
    expect(ipc.lspTypeHierarchy).not.toHaveBeenCalled();
    setInheritors(true);
    await settle();
    expect(ipc.lspImplementations).toHaveBeenCalledOnce();
    expect(titles(view)).toContain("2 implementations");
  });

  it("recomputes when another file changes", async () => {
    editor();
    await settle();
    expect(ipc.lspImplementations).toHaveBeenCalledTimes(1);
    noteOtherChanges();
    emitLocalIdeEvent({ type: "fsChanged", created: ["/p/one.rs"], modified: [], removed: [] });
    await settle();
    expect(ipc.lspImplementations.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it("asks nothing when its own file is saved, and asks again when another file changes", async () => {
    editor();
    await settle();
    ipc.lspImplementations.mockClear();
    emitLocalIdeEvent({ type: "fsChanged", created: [], modified: [ctx.path], removed: [] });
    await settle();
    expect(ipc.lspImplementations).not.toHaveBeenCalled();
    emitLocalIdeEvent({ type: "fsChanged", created: [], modified: ["/p/Other.java"], removed: [] });
    await settle();
    expect(ipc.lspImplementations).toHaveBeenCalledOnce();
  });

  it("asks again when saved after the server withdrew its answer", async () => {
    ipc.lspImplementations.mockResolvedValueOnce({ status: "error", error: { kind: "cancelled", message: "" } });
    const view = editor();
    await settle();
    expect(titles(view)).toEqual([]);
    emitLocalIdeEvent({ type: "fsChanged", created: [], modified: [ctx.path], removed: [] });
    await settle();
    expect(titles(view)).toContain("2 implementations");
  });

  it("opens the gutter marker's chooser on click", async () => {
    const view = editor();
    await settle();
    const lens = view.state.facet(codeLenses).find((l) => l.kind === "inheritors");
    expect(lens).toBeDefined();
    const target = document.createElement("button");
    vi.spyOn(target, "getBoundingClientRect").mockReturnValue({
      left: 5,
      bottom: 7,
      top: 0,
      right: 0,
      width: 0,
      height: 0,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect);
    lens!.run!(view, { currentTarget: target } as unknown as MouseEvent);
    await flush();
    const popup = useLspPopup.getState().popup;
    expect(popup?.kind).toBe("list");
    if (popup?.kind === "list") {
      expect(popup.title).toContain("Choose Implementation");
      expect(popup.items.map((i) => i.location?.path)).toEqual(["/p/one.rs", "/p/two.rs"]);
    }
  });
});
