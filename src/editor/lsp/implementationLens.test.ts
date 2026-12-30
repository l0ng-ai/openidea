import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { iconAreaExtension, iconAreaSource } from "@/editor/core/cm/iconArea";
import type { Location, OutlineItem, Pos } from "@/platform/ipc";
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
const { implementationGutter, noteOtherChanges } = await import("@/editor/navigation/implementationGutter");
const { foregroundStarted } = await import("./foreground");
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

  it("refreshes implementations on codeLens and javaClasspath without reopening closed supertype files", async () => {
    const superFile = "/p/Base.java";
    const superRange = loc(superFile, 0).range;
    ipc.docOpen.mockResolvedValue(ok({ id: 99 }));
    ipc.lspTypeHierarchy.mockImplementation(async (_req: number, doc: number, _pos: Pos, direction: string) =>
      direction === "incoming" && doc === ctx.doc
        ? ok([{ name: "Base", kind: "interface", path: superFile, range: superRange, selectionRange: superRange }])
        : ok([]),
    );
    ipc.lspImplementations.mockResolvedValueOnce(ok([]));
    const view = new EditorView({
      state: EditorState.create({
        doc: DOC,
        extensions: [lspDoc.of(ctx), iconAreaExtension, implementationGutter(ctx), implementationsLens()],
      }),
      parent: document.body,
    });
    views.push(view);
    await settle();
    expect(titles(view)).toEqual([]);
    const closedOpens = ipc.docOpen.mock.calls.filter((c) => c[0] === superFile).length;
    expect(closedOpens).toBeGreaterThan(0);

    ipc.lspImplementations.mockImplementation(async (_req: number, _doc: number, positions: []) =>
      ok(positions.map(() => [loc("/p/impl.java", 0)])),
    );
    emitLocalIdeEvent({ type: "lspRefresh", server: 1, kind: "codeLens" });
    await settle();
    expect(titles(view)).toContain("1 implementation");
    expect(ipc.docOpen.mock.calls.filter((c) => c[0] === superFile)).toHaveLength(closedOpens);

    ipc.lspImplementations.mockImplementation(async (_req: number, _doc: number, positions: []) =>
      ok(positions.map(() => [loc("/p/impl1.java", 0), loc("/p/impl2.java", 0)])),
    );
    emitLocalIdeEvent({ type: "lspRefresh", server: 1, kind: "javaClasspath" });
    await settle();
    expect(titles(view)).toContain("2 implementations");
    expect(ipc.docOpen.mock.calls.filter((c) => c[0] === superFile)).toHaveLength(closedOpens);
  });

  it("does not freeze empty implementations computed while a server is busy indexing", async () => {
    emitLocalIdeEvent({ type: "languageServer", server: 42, name: "java-analyzer", status: "busy", message: null });
    ipc.lspImplementations.mockResolvedValueOnce(ok([]));
    const view = editor();
    await settle();
    expect(titles(view)).toEqual([]);

    ipc.lspImplementations.mockImplementation(async (_req: number, _doc: number, positions: []) =>
      ok(positions.map(() => [loc("/p/impl.java", 0)])),
    );
    await vi.advanceTimersByTimeAsync(2000);
    emitLocalIdeEvent({ type: "languageServer", server: 42, name: "java-analyzer", status: "ready", message: null });
    await settle();
    expect(titles(view)).toContain("1 implementation");
  });
});

describe("the lens and the gutter markers of one document", () => {
  type Answer = Awaited<ReturnType<typeof ipc.lspImplementations>>;
  const cancelled = { status: "error" as const, error: { kind: "cancelled", message: "" } };
  const failed = { status: "error" as const, error: { kind: "internal", message: "server error" } };

  /** Requests stay open until answered; cancelling one answers it as the backend does. */
  function holdRequests() {
    const open: { request: number; positions: Pos[]; answer: (a: Answer) => void }[] = [];
    ipc.lspImplementations.mockImplementation(
      (request: number, _doc: number, positions: Pos[]) =>
        new Promise((answer) => open.push({ request, positions, answer })),
    );
    ipc.cancelRequest.mockImplementation(async (id) => {
      open.find((r) => r.request === id)?.answer(cancelled);
    });
    return open;
  }
  const answered = (positions: Pos[]) => ok(positions.map(() => [loc("/p/one.rs", 0)]));
  const lines = (positions: Pos[]) => positions.map((p) => p.line);
  const markers = (view: EditorView) => view.dom.querySelectorAll('[class*="cm-openidea-lineMarker-"]').length;
  /** Also those outside the rendered lines. */
  const placedMarkers = (view: EditorView) =>
    view.state.facet(iconAreaSource).reduce((n, s) => n + s.markers(view).size, 0);
  const ALL_LINES = [0, 1, 3, 4, 5, 6];

  /** `gutterFirst`: which of the two starts its pass, and so asks, first. */
  function both(gutterFirst = true, doc = DOC) {
    const gutter = [iconAreaExtension, implementationGutter(ctx)];
    const view = new EditorView({
      state: EditorState.create({
        doc,
        extensions: [lspDoc.of(ctx), gutterFirst ? [gutter, implementationsLens()] : [implementationsLens(), gutter]],
      }),
      parent: document.body,
    });
    views.push(view);
    return view;
  }

  beforeEach(() => {
    useProject.setState({
      settings: {
        editor: {
          showGutterIcons: true,
          gutterIconsDisabled: [],
          inlay: { codeVision: true, codeVisionInheritors: true },
        },
      } as never,
    });
  });
  afterEach(() => {
    ipc.cancelRequest.mockReset().mockImplementation(async () => {});
  });

  it.each([{ first: "gutter" }, { first: "lens" }])(
    "ask for each declaration once when the $first starts first",
    async ({ first }) => {
      ipc.lspImplementations.mockImplementation(async (_req: number, _doc: number, positions: Pos[]) => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return answered(positions);
      });
      const view = both(first === "gutter");
      await settle();
      const asked = ipc.lspImplementations.mock.calls.flatMap((c) => lines(c[2] as Pos[]));
      expect(asked.sort()).toEqual(ALL_LINES);
      expect(titles(view)).toHaveLength(6);
      expect(markers(view)).toBe(6);
    },
  );

  it("shows the lens without waiting for the gutter's super methods", async () => {
    ipc.lspTypeHierarchy.mockImplementation((_req: number, _doc: number, _pos: Pos, direction: string) =>
      direction === "incoming" ? new Promise(() => {}) : Promise.resolve(ok([])),
    );
    const view = both();
    await settle();
    expect(ipc.lspTypeHierarchy.mock.calls.some((c) => c[3] === "incoming")).toBe(true);
    expect(titles(view)).toHaveLength(6);
    expect(markers(view)).toBe(0);
  });

  it.each([{ first: "gutter" }, { first: "lens" }])(
    "take turns batch by batch when the $first starts first",
    async ({ first }) => {
      const n = 150;
      const text = Array.from({ length: n }, (_, i) => `class C${i} {}`).join("\n");
      ipc.docOutline.mockImplementation(async () =>
        ok(Array.from({ length: n }, (_, i) => ({ ...item("C", "class", 0, 6), ...at(i) }))),
      );
      const at = (line: number) => ({
        range: { start: { line, col: 0 }, end: { line, col: 10 } },
        selection_range: { start: { line, col: 6 }, end: { line, col: 7 } },
      });
      const open = holdRequests();
      const view = both(first === "gutter", text);
      await vi.advanceTimersByTimeAsync(600);
      expect(open).toHaveLength(1);
      open[0]!.answer(answered(open[0]!.positions));
      await flush();
      // The first batch answered both: they show it, and only one of them asks for the second.
      expect(titles(view)).toHaveLength(60);
      expect(placedMarkers(view)).toBe(60);
      expect(open).toHaveLength(2);
    },
  );

  it("the lens asks itself when the gutter's request is cancelled", async () => {
    const open = holdRequests();
    const view = both();
    await vi.advanceTimersByTimeAsync(600);
    expect(open).toHaveLength(1);
    open[0]!.answer(cancelled);
    await flush();
    expect(open).toHaveLength(2);
    expect(lines(open[1]!.positions)).toEqual(ALL_LINES);
    open[1]!.answer(answered(open[1]!.positions));
    await flush();
    expect(titles(view)).toHaveLength(6);
  });

  it("the lens asks itself when the gutter's request fails", async () => {
    const open = holdRequests();
    const view = both();
    await vi.advanceTimersByTimeAsync(600);
    expect(open).toHaveLength(1);
    open[0]!.answer(failed);
    await flush();
    expect(open).toHaveLength(2);
    expect(lines(open[1]!.positions)).toEqual(ALL_LINES);
    open[1]!.answer(answered(open[1]!.positions));
    await flush();
    expect(titles(view)).toHaveLength(6);
  });

  it("a pass that waited asks nothing about text edited meanwhile", async () => {
    const open = holdRequests();
    const view = both();
    await vi.advanceTimersByTimeAsync(600);
    expect(open).toHaveLength(1);
    view.dispatch({ changes: { from: view.state.doc.length, insert: "\n" } });
    await vi.advanceTimersByTimeAsync(400);
    expect(open).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(open).toHaveLength(2);
    open[1]!.answer(answered(open[1]!.positions));
    await flush();
    expect(titles(view)).toHaveLength(6);
    expect(markers(view)).toBe(6);
  });

  it("cancels the subtypes walk of a lens pass that an edit made stale, so the gutter need not wait for it", async () => {
    const asked: number[] = [];
    ipc.docOutline.mockImplementation(async () => {
      // Two methods of one type with their signatures: its subtypes are walked first.
      const [foo, bar, baz, qux, base] = outline;
      const children = base!.children.map((m) => ({ ...m, name: `${m.name}()` }));
      return ok([foo, bar, baz, qux, { ...base!, children }]);
    });
    ipc.lspTypeHierarchy.mockImplementation((request: number) => {
      asked.push(request);
      return new Promise(() => {});
    });
    const view = both(false);
    await vi.advanceTimersByTimeAsync(600);
    expect(asked).toHaveLength(1);
    view.dispatch({ changes: { from: view.state.doc.length, insert: "\n" } });
    await flush();
    expect(ipc.cancelRequest).toHaveBeenCalledWith(asked[0]);
  });

  it("ask once more after yielding to a request the user waits for", async () => {
    const open = holdRequests();
    const view = both();
    await vi.advanceTimersByTimeAsync(600);
    expect(open).toHaveLength(1);
    const done = foregroundStarted();
    await vi.advanceTimersByTimeAsync(1000);
    expect(open).toHaveLength(1);
    done();
    await vi.advanceTimersByTimeAsync(600);
    expect(open).toHaveLength(2);
    open[1]!.answer(answered(open[1]!.positions));
    await flush();
    expect(titles(view)).toHaveLength(6);
    expect(markers(view)).toBe(6);
  });
});
