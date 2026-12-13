import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent } from "@testing-library/react";

const ipc = vi.hoisted(() => ({
  lspSpringEventMarkers: vi.fn(),
  cancelRequest: vi.fn(async () => ({ status: "ok" })),
}));
const nav = vi.hoisted(() => ({ navigateTo: vi.fn(), openPopup: vi.fn() }));
const items = vi.hoisted(() => ({ wait: Promise.resolve() }));
const refresh = vi.hoisted(() => ({ listeners: new Map<string, () => void>() }));

vi.mock("@/platform/ipc", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform/ipc")>()),
  isTauri: () => true,
  nextRequestId: () => 7,
  onIdeEvent: () => () => {},
  commands: ipc,
}));
vi.mock("@/editor/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/editor/api")>()),
  whenAllSynced: () => Promise.resolve(),
  isLibrarySource: () => false,
}));
vi.mock("@/editor/lsp/availability", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/editor/lsp/availability")>()),
  onLspRefresh: (kind: string, fn: () => void) => refresh.listeners.set(kind, fn),
  onServerSettled: () => () => {},
}));
vi.mock("@/editor/lsp/navigation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/editor/lsp/navigation")>()),
  navigateTo: nav.navigateTo,
  pinToFind: (symbol: string) => symbol,
  locationItems: async (locs: { name?: string; path: string }[]) => {
    await items.wait;
    return locs.map((l, i) => ({ id: `${i}`, label: l.name ?? l.path }));
  },
}));
vi.mock("@/editor/lsp/popupStore", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/editor/lsp/popupStore")>()),
  openPopup: nav.openPopup,
}));

import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { iconAreaExtension } from "@/editor/core/cm/iconArea";
import type { SpringEventMarker, SpringEventTarget } from "@/platform/ipc";
import { eventTooltip, springEventGutter } from "./springEventGutter";

const SOURCE = [
  "class Orders {", //                                                     0
  "  void place() { events.publishEvent(new Placed()); }", //              1  → Mail.onPlaced
  "  void both() { e.publishEvent(a); e.publishEvent(b); }", //            2  two calls, one shared listener
  "  @EventListener Shipped ship(Placed event) { return null; }", //       3  listener that publishes its result
  "}",
].join("\n");

const range = (line: number, col: number, len: number) => ({ start: { line, col }, end: { line, col: col + len } });
const target = (path: string, line: number, label: string): SpringEventTarget => ({
  location: { path, range: range(line, 6, 4) },
  label,
});
const marker = (
  line: number,
  col: number,
  name: string,
  direction: SpringEventMarker["direction"],
  targets: SpringEventTarget[],
): SpringEventMarker => ({ range: range(line, col, name.length), name, direction, targets });

const MAIL = target("/p/Mail.java", 3, "Mail.onPlaced");
const AUDIT = target("/p/Audit.java", 5, "Audit.onAny");
const MARKERS: SpringEventMarker[] = [
  marker(1, 24, "publishEvent", "toListener", [MAIL]),
  marker(2, 18, "publishEvent", "toListener", [MAIL, AUDIT]),
  marker(2, 37, "publishEvent", "toListener", [AUDIT]),
  marker(3, 25, "ship", "toPublisher", [
    target("/p/Orders.java", 1, "Orders.place"),
    target("/p/Shop.java", 9, "Shop.buy"),
  ]),
  marker(3, 25, "ship", "toListener", [target("/p/Parcel.java", 2, "Parcel.on")]),
];
const answer = (markers: SpringEventMarker[] | null) => ({ status: "ok", data: markers });

describe("spring event gutter", () => {
  let view: EditorView | null = null;
  afterEach(() => {
    view?.destroy();
    view = null;
    vi.clearAllMocks();
    items.wait = Promise.resolve();
  });

  function open(language = "java", doc = 1) {
    const ctx = { doc, path: "/p/Orders.java", language, virtual: false } as Parameters<typeof springEventGutter>[0];
    view = new EditorView({
      state: EditorState.create({ doc: SOURCE, extensions: [springEventGutter(ctx), iconAreaExtension] }),
      parent: document.body,
    });
  }
  const buttons = () => [...view!.dom.querySelectorAll<HTMLButtonElement>("[data-spring-event]")];
  const shown = async (markers: SpringEventMarker[], count: number) => {
    ipc.lspSpringEventMarkers.mockResolvedValue(answer(markers));
    open();
    await vi.waitFor(() => expect(buttons()).toHaveLength(count), { timeout: 2000 });
  };

  it("puts an icon on each publishing line and listener, both on a listener that publishes", async () => {
    await shown(MARKERS, 4);
    expect(ipc.lspSpringEventMarkers).toHaveBeenCalledExactlyOnceWith(7, 1);
    expect(buttons().map((b) => [b.dataset.springEvent, b.title])).toEqual([
      ["toListener", "Navigate to Event Listeners\nMail.onPlaced"],
      ["toListener", "Navigate to Event Listeners\nMail.onPlaced\nAudit.onAny"],
      ["toPublisher", "Navigate to Event Publishers\nOrders.place\nShop.buy"],
      ["toListener", "Navigate to Event Listeners\nParcel.on"],
    ]);
    expect(buttons().every((b) => b.getAttribute("aria-label") === b.title && b.querySelector("svg, img"))).toBe(true);
  });

  it("opens a single target, and several in a chooser", async () => {
    await shown(MARKERS, 4);
    fireEvent.click(buttons()[0]!);
    await vi.waitFor(() => expect(nav.navigateTo).toHaveBeenCalledWith({ ...MAIL.location, name: MAIL.label }));
    expect(nav.openPopup).not.toHaveBeenCalled();

    fireEvent.click(buttons()[2]!);
    await vi.waitFor(() => expect(nav.openPopup).toHaveBeenCalledOnce());
    expect(nav.openPopup.mock.calls[0]![0]).toMatchObject({
      title: "Choose Event Publisher (2 found)",
      items: [{ label: "Orders.place" }, { label: "Shop.buy" }],
      pin: "ship",
    });
  });

  it("lists a listener shared by two calls of a line once", async () => {
    await shown(MARKERS, 4);
    fireEvent.click(buttons()[1]!);
    await vi.waitFor(() => expect(nav.openPopup).toHaveBeenCalledOnce());
    expect(nav.openPopup.mock.calls[0]![0]).toMatchObject({
      title: "Choose Event Listener (2 found)",
      items: [{ label: "Mail.onPlaced" }, { label: "Audit.onAny" }],
      pin: "publishEvent",
    });
  });

  it.each([
    ["the editor closes", () => view!.destroy()],
    ["the text changes", () => view!.dispatch({ changes: { from: 0, insert: "// edited\n" } })],
  ])("drops the chooser when %s while its targets load", async (_, outdate) => {
    await shown(MARKERS, 4);
    let loaded = () => {};
    items.wait = new Promise((resolve) => (loaded = resolve));
    fireEvent.click(buttons()[2]!);
    outdate();
    loaded();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(nav.openPopup).not.toHaveBeenCalled();
  });

  it("asks again when the server says the markers changed", async () => {
    await shown(MARKERS, 4);
    ipc.lspSpringEventMarkers.mockResolvedValue(answer([MARKERS[0]!]));
    refresh.listeners.get("springEventMarkers")!();
    await vi.waitFor(() => expect(buttons()).toHaveLength(1), { timeout: 2000 });
  });

  it("shows nothing without a server that provides them", async () => {
    ipc.lspSpringEventMarkers.mockResolvedValue(answer(null));
    open();
    await vi.waitFor(() => expect(ipc.lspSpringEventMarkers).toHaveBeenCalledOnce(), { timeout: 2000 });
    expect(buttons()).toHaveLength(0);
  });

  it.each([
    ["kotlin", 1],
    ["java", -1],
  ])("asks nothing for %s documents with id %i", async (language, doc) => {
    open(language, doc);
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(ipc.lspSpringEventMarkers).not.toHaveBeenCalled();
  });

  it("names at most 20 targets in the tooltip", () => {
    const targets = Array.from({ length: 25 }, (_, i) => target(`/p/P${i}.java`, i, `P${i}.publish`));
    const lines = eventTooltip([marker(1, 0, "onAny", "toPublisher", targets)]).split("\n");
    expect(lines).toHaveLength(22);
    expect(lines.at(-1)).toBe("…");
  });
});
