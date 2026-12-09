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

const { implementationsLens, implementationsLabel } = await import("./implementationLens");
const { useLspPopup } = await import("./popupStore");
const { useProject } = await import("@/platform/project");
const { noteOtherChanges } = await import("@/editor/navigation/implementationGutter");
const { emitLocalIdeEvent } = await import("@/platform/ipc");

const ctx = { doc: 7, path: "/p/a.rs", language: "rust", uiMode: "Rust", readOnly: false };
const views: EditorView[] = [];
const ok = <T>(data: T) => ({ status: "ok" as const, data });

const DOC = ["interface Foo {}", "abstract class Bar {}", "final class Baz {}", "class Qux extends Bar {}"].join("\n");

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
    .filter((l) => l.kind === "implementations")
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
    settings: { editor: { inlay: { codeVision: true, codeVisionImplementations: true } } } as never,
  });
});

afterEach(() => {
  views.splice(0).forEach((v) => v.destroy());
  useLspPopup.setState({ popup: null, seq: 0, focusSeq: 0 });
  useProject.setState({ settings: null });
  vi.useRealTimers();
});

describe("implementationsLabel", () => {
  it("sings plurals", () => {
    expect(implementationsLabel(1)).toBe("1 implementation");
    expect(implementationsLabel(3)).toBe("3 implementations");
  });
});

describe("implementationsLens", () => {
  it("shows counts above interfaces and abstract classes only", async () => {
    const view = editor();
    await settle();
    expect(titles(view)).toEqual(["2 implementations", "1 implementation"]);
    const lenses = view.state.facet(codeLenses).filter((l) => l.kind === "implementations");
    expect(lenses.every((l) => l.tooltip?.includes("Foo") || l.tooltip?.includes("Bar"))).toBe(true);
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
          inlay: { codeVision: true, codeVisionImplementations: true },
        },
      } as never,
    });
    const view = editor();
    await settle();
    expect(titles(view)).toEqual(["2 implementations", "1 implementation"]);
  });

  it("hides the lens when the Code Vision implementations setting is off", async () => {
    useProject.setState({
      settings: { editor: { inlay: { codeVision: true, codeVisionImplementations: false } } } as never,
    });
    const view = editor();
    await settle();
    expect(titles(view)).toEqual([]);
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

  it("opens the popup with every implementation on click, one result included", async () => {
    ipc.lspImplementations.mockImplementation(async (_req: number, _doc: number, positions: []) =>
      ok(positions.map((p: { line: number }) => (p.line === 0 ? [loc("/p/one.rs", 0)] : []))),
    );
    const view = editor();
    await settle();
    const lens = view.state.facet(codeLenses).find((l) => l.kind === "implementations");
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
      expect(popup.items).toHaveLength(1);
      expect(popup.items[0]!.location).toEqual({ path: "/p/one.rs", line: 0 });
    }
  });
});
