import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent } from "@testing-library/react";

const ipc = vi.hoisted(() => ({ lspSpringBeanMarkers: vi.fn(), cancelRequest: vi.fn(async () => ({ status: "ok" })) }));
const nav = vi.hoisted(() => ({
  navigateTo: vi.fn(),
  openPopup: vi.fn(),
  pinToFind: vi.fn((symbol: string) => ({ label: "Open in Find Tool Window", run: () => symbol })),
}));
const library = vi.hoisted(() => ({ excluded: false }));
const refresh = vi.hoisted(() => ({
  listeners: [] as (() => void)[],
  ide: [] as { event: string; fn: (e: { status?: string }) => void }[],
}));

vi.mock("@/platform/ipc", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform/ipc")>()),
  isTauri: () => true,
  nextRequestId: () => 7,
  onIdeEvent: (event: string, fn: (e: { status?: string }) => void) => {
    refresh.ide.push({ event, fn });
    return () => {};
  },
  commands: ipc,
}));
vi.mock("@/editor/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/editor/api")>()),
  whenAllSynced: () => Promise.resolve(),
  isLibrarySource: () => library.excluded,
}));
vi.mock("@/editor/lsp/availability", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/editor/lsp/availability")>()),
  onLspRefresh: (_: string, fn: () => void) => refresh.listeners.push(fn),
  onServerSettled: () => () => {},
}));
vi.mock("@/editor/lsp/navigation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/editor/lsp/navigation")>()),
  navigateTo: nav.navigateTo,
  pinToFind: nav.pinToFind,
  locationItems: async (locs: { name?: string; path: string }[]) =>
    locs.map((l, i) => ({ id: `${i}`, label: l.name ?? l.path })),
}));
vi.mock("@/editor/lsp/popupStore", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/editor/lsp/popupStore")>()),
  openPopup: nav.openPopup,
}));

import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { iconAreaExtension } from "@/editor/core/cm/iconArea";
import type { SpringBeanMarker, SpringBeanTarget } from "@/platform/ipc";
import { foregroundStarted } from "@/editor/lsp/foreground";
import { useProject } from "@/platform/project";
import { beanTooltip, springBeanGutter } from "./springBeanGutter";

// The acceptance fixture: one interface with two implementations and `@Qualifier`, constructor
// parameters (two on one line), a bean declaration with its injection point.
const SOURCE = [
  "@Component", //                                         0
  "class Checkout {", //                                   1  bean, injected into Shop's constructor
  '  @Autowired @Qualifier("sms") Notifier channel;', //   2  → SmsNotifier only
  "  @Autowired Notifier any;", //                         3  → EmailNotifier, SmsNotifier (candidates)
  "  Checkout(OrderService service, Clock clock) {}", //   4  two injection points on one line
  "}",
].join("\n");

const range = (line: number, col: number, len: number) => ({
  start: { line, col },
  end: { line, col: col + len },
});
const target = (
  path: string,
  line: number,
  label: string,
  resolution: SpringBeanTarget["resolution"] = "resolved",
): SpringBeanTarget => ({ location: { path, range: range(line, 6, 4) }, label, resolution });
const marker = (
  line: number,
  col: number,
  name: string,
  direction: SpringBeanMarker["direction"],
  targets: SpringBeanTarget[],
): SpringBeanMarker => ({ range: range(line, col, name.length), name, direction, targets });

const SMS = target("/p/SmsNotifier.java", 3, "sms · SmsNotifier");
const EMAIL = target("/p/EmailNotifier.java", 4, "email · EmailNotifier");
const MARKERS: SpringBeanMarker[] = [
  // Unsorted on purpose: the gutter orders a line's icons by column.
  marker(4, 40, "clock", "toBean", [target("/p/AppConfig.java", 9, "clock · AppConfig.clock()")]),
  marker(4, 24, "service", "toBean", [target("/p/OrderService.java", 2, "orderService · OrderService")]),
  marker(1, 6, "Checkout", "toInjectionPoint", [target("/p/Shop.java", 5, "Shop.checkout")]),
  marker(2, 40, "channel", "toBean", [SMS]),
  marker(3, 23, "any", "toBean", [
    { ...EMAIL, resolution: "candidate" },
    { ...SMS, resolution: "candidate" },
  ]),
];

const answer = (markers: SpringBeanMarker[] | null) => ({ status: "ok", data: markers });

describe("spring bean gutter", () => {
  let view: EditorView | null = null;
  afterEach(() => {
    view?.destroy();
    view = null;
    vi.clearAllMocks();
  });

  function open(language = "java") {
    const ctx = { doc: 1, path: "/p/Checkout.java", language, virtual: false } as Parameters<
      typeof springBeanGutter
    >[0];
    view = new EditorView({
      state: EditorState.create({ doc: SOURCE, extensions: [springBeanGutter(ctx), iconAreaExtension] }),
      parent: document.body,
    });
    return view;
  }

  const buttons = () => [...view!.dom.querySelectorAll<HTMLButtonElement>("[data-spring-bean]")];
  const button = (name: string) => buttons().find((b) => b.title.includes(` ${name}\n`))!;

  it("puts one icon on each injection point and bean, a line's icons in column order", async () => {
    ipc.lspSpringBeanMarkers.mockResolvedValue(answer(MARKERS));
    open();
    await vi.waitFor(() => expect(buttons()).toHaveLength(5), { timeout: 2000 });
    expect(ipc.lspSpringBeanMarkers).toHaveBeenCalledExactlyOnceWith(7, 1);
    expect(buttons().map((b) => b.title.split("\n")[0])).toEqual([
      "Navigate to the injection points of Checkout",
      "Navigate to the beans injected into channel",
      "Navigate to the beans injected into any",
      "Navigate to the beans injected into service",
      "Navigate to the beans injected into clock",
    ]);
    expect(buttons().map((b) => b.dataset.springBean)).toEqual([
      "toInjectionPoint",
      "toBean",
      "toBean",
      "toBean",
      "toBean",
    ]);
    // Both parameters of the constructor line keep their own icon.
    const line4 = view!.dom.querySelectorAll(".cm-openidea-iconArea .cm-gutterElement")[4]!;
    expect(line4.querySelectorAll("[data-spring-bean]")).toHaveLength(2);
  });

  it("navigates to a single target, from either parameter on a shared line", async () => {
    ipc.lspSpringBeanMarkers.mockResolvedValue(answer(MARKERS));
    open();
    await vi.waitFor(() => expect(buttons()).toHaveLength(5), { timeout: 2000 });
    fireEvent.click(button("clock"));
    await vi.waitFor(() =>
      expect(nav.navigateTo).toHaveBeenCalledWith({
        ...MARKERS[0]!.targets[0]!.location,
        name: "clock · AppConfig.clock()",
      }),
    );
    fireEvent.click(button("service"));
    await vi.waitFor(() => expect(nav.navigateTo).toHaveBeenCalledTimes(2));
    expect(nav.navigateTo.mock.calls[1]![0].path).toBe("/p/OrderService.java");
    fireEvent.click(button("Checkout"));
    await vi.waitFor(() => expect(nav.navigateTo).toHaveBeenCalledTimes(3));
    expect(nav.navigateTo.mock.calls[2]![0].path).toBe("/p/Shop.java");
    expect(nav.openPopup).not.toHaveBeenCalled();
  });

  it("lists several beans in the chooser, each marked when it is only a candidate", async () => {
    ipc.lspSpringBeanMarkers.mockResolvedValue(answer(MARKERS));
    open();
    await vi.waitFor(() => expect(buttons()).toHaveLength(5), { timeout: 2000 });
    expect(button("any").title).toBe(
      "Navigate to the beans injected into any\nemail · EmailNotifier — candidate\nsms · SmsNotifier — candidate",
    );
    fireEvent.click(button("any"));
    await vi.waitFor(() => expect(nav.openPopup).toHaveBeenCalledOnce());
    const popup = nav.openPopup.mock.calls[0]![0];
    expect(popup.title).toBe("Choose Bean for any (2 found)");
    expect(popup.items).toEqual([
      { id: "0", label: "email · EmailNotifier", detail: "candidate" },
      { id: "1", label: "sms · SmsNotifier", detail: "candidate" },
    ]);
    expect(nav.navigateTo).not.toHaveBeenCalled();
  });

  it("clears an icon when the server no longer reports its relation", async () => {
    ipc.lspSpringBeanMarkers.mockResolvedValue(answer(MARKERS));
    open();
    await vi.waitFor(() => expect(buttons()).toHaveLength(5), { timeout: 2000 });
    // `@Qualifier("sms")` removed in another file: the server says markers changed.
    ipc.lspSpringBeanMarkers.mockResolvedValue(answer(MARKERS.filter((m) => m.name !== "channel")));
    refresh.listeners.forEach((l) => l());
    await vi.waitFor(() => expect(buttons()).toHaveLength(4), { timeout: 2000 });
    expect(buttons().some((b) => b.title.includes("channel"))).toBe(false);
    // No source any more (another server took over): no icons.
    ipc.lspSpringBeanMarkers.mockResolvedValue(answer(null));
    refresh.listeners.forEach((l) => l());
    await vi.waitFor(() => expect(buttons()).toHaveLength(0), { timeout: 2000 });
  });

  it("keeps a late answer for older text from replacing the current one", async () => {
    let first!: (v: unknown) => void;
    ipc.lspSpringBeanMarkers.mockReturnValueOnce(new Promise((r) => (first = r)));
    open();
    await vi.waitFor(() => expect(ipc.lspSpringBeanMarkers).toHaveBeenCalledOnce(), { timeout: 2000 });
    ipc.lspSpringBeanMarkers.mockResolvedValue(answer([MARKERS[3]!]));
    view!.dispatch({ changes: { from: 0, insert: " " } });
    await vi.waitFor(() => expect(buttons()).toHaveLength(1), { timeout: 2000 });
    first(answer(MARKERS));
    await new Promise((r) => setTimeout(r, 50));
    expect(buttons()).toHaveLength(1);
    expect(ipc.cancelRequest).toHaveBeenCalled();
  });

  it("drops an answer already on its way when the server says markers changed", async () => {
    ipc.lspSpringBeanMarkers.mockResolvedValue(answer(MARKERS));
    open();
    await vi.waitFor(() => expect(buttons()).toHaveLength(5), { timeout: 2000 });
    let late!: (v: unknown) => void;
    ipc.lspSpringBeanMarkers.mockReturnValueOnce(new Promise((r) => (late = r)));
    refresh.listeners.forEach((l) => l());
    await vi.waitFor(() => expect(ipc.lspSpringBeanMarkers).toHaveBeenCalledTimes(2), { timeout: 2000 });
    // `@Component` removed from SmsNotifier meanwhile: the answer in flight is stale.
    ipc.lspSpringBeanMarkers.mockResolvedValue(answer([MARKERS[0]!]));
    refresh.listeners.forEach((l) => l());
    late(answer(MARKERS.slice(0, 2)));
    await new Promise((r) => setTimeout(r, 50));
    expect(buttons()).toHaveLength(5);
    await vi.waitFor(() => expect(buttons()).toHaveLength(1), { timeout: 2000 });
  });

  it("asks again when the source server stops, clearing its icons", async () => {
    ipc.lspSpringBeanMarkers.mockResolvedValue(answer(MARKERS));
    open();
    await vi.waitFor(() => expect(buttons()).toHaveLength(5), { timeout: 2000 });
    ipc.lspSpringBeanMarkers.mockResolvedValue(answer(null));
    for (const { event, fn } of refresh.ide) if (event === "languageServer") fn({ status: "stopped" });
    await vi.waitFor(() => expect(buttons()).toHaveLength(0), { timeout: 2000 });
  });

  it("asks again when Gutter Icons are turned back on", async () => {
    const settings = useProject.getState().settings;
    const withIcons = (on: boolean) =>
      useProject.setState({ settings: { ...(settings as object), editor: { showGutterIcons: on } } as never });
    try {
      withIcons(false);
      ipc.lspSpringBeanMarkers.mockResolvedValue(answer(MARKERS));
      open();
      await new Promise((r) => setTimeout(r, 700));
      expect(ipc.lspSpringBeanMarkers).not.toHaveBeenCalled();
      withIcons(true);
      await vi.waitFor(() => expect(buttons()).toHaveLength(5), { timeout: 2000 });
    } finally {
      useProject.setState({ settings });
    }
  });

  it("waits for a navigation the user started before asking", async () => {
    ipc.lspSpringBeanMarkers.mockResolvedValue(answer(MARKERS));
    const done = foregroundStarted();
    open();
    await new Promise((r) => setTimeout(r, 700));
    expect(ipc.lspSpringBeanMarkers).not.toHaveBeenCalled();
    done();
    await vi.waitFor(() => expect(buttons()).toHaveLength(5), { timeout: 2000 });
  });

  it("marks candidates when the chooser's results are pinned to Find", async () => {
    ipc.lspSpringBeanMarkers.mockResolvedValue(answer(MARKERS));
    open();
    await vi.waitFor(() => expect(buttons()).toHaveLength(5), { timeout: 2000 });
    fireEvent.click(button("any"));
    await vi.waitFor(() => expect(nav.openPopup).toHaveBeenCalledOnce());
    expect(nav.openPopup.mock.calls[0]![0].pin.label).toBe("Open in Find Tool Window");
    expect(nav.pinToFind).toHaveBeenCalledWith(
      "any",
      expect.any(Array),
      "Candidates, not certain: email · EmailNotifier, sms · SmsNotifier",
    );
  });

  it("follows the folder being excluded and included again without reopening", async () => {
    ipc.lspSpringBeanMarkers.mockResolvedValue(answer(MARKERS));
    library.excluded = true;
    try {
      open();
      await new Promise((r) => setTimeout(r, 700));
      expect(ipc.lspSpringBeanMarkers).not.toHaveBeenCalled();
      // Project Structure › the folder is a source root again: settings change.
      library.excluded = false;
      useProject.setState({ settings: { ...(useProject.getState().settings as object) } as never });
      await vi.waitFor(() => expect(buttons()).toHaveLength(5), { timeout: 2000 });
      library.excluded = true;
      useProject.setState({ settings: { ...(useProject.getState().settings as object) } as never });
      await vi.waitFor(() => expect(buttons()).toHaveLength(0), { timeout: 2000 });
    } finally {
      library.excluded = false;
    }
  });

  it("asks nothing for other languages", async () => {
    open("kotlin");
    await new Promise((r) => setTimeout(r, 700));
    expect(ipc.lspSpringBeanMarkers).not.toHaveBeenCalled();
  });
});

describe("beanTooltip", () => {
  it("names the injection points of a bean", () => {
    expect(beanTooltip(MARKERS[2]!)).toBe("Navigate to the injection points of Checkout\nShop.checkout");
  });
});
