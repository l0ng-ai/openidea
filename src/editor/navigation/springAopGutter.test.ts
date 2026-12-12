import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent } from "@testing-library/react";

const ipc = vi.hoisted(() => ({
  lspSpringAopMarkers: vi.fn(),
  lspSpringAopAdvised: vi.fn(),
  cancelRequest: vi.fn(async () => ({ status: "ok" })),
}));
const sync = vi.hoisted(() => ({ whenAllSynced: vi.fn(() => Promise.resolve()) }));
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
  whenAllSynced: sync.whenAllSynced,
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
  locationItems: vi.fn(async (locs: { name?: string; path: string }[]) =>
    locs.map((l, i) => ({ id: `${i}`, label: l.name ?? l.path })),
  ),
}));
vi.mock("@/editor/lsp/popupStore", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/editor/lsp/popupStore")>()),
  openPopup: nav.openPopup,
}));

import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { iconAreaExtension } from "@/editor/core/cm/iconArea";
import type { SpringAopMarker, SpringAopTarget } from "@/platform/ipc";
import { locationItems } from "@/editor/lsp/navigation";
import { foregroundStarted } from "@/editor/lsp/foreground";
import { useI18n } from "@/platform/i18n";
import { useProject } from "@/platform/project";
import { aopTooltip, springAopGutter } from "./springAopGutter";

// An aspect with one advice, a service whose `place` has two advices (the toAdvice chooser) and
// whose `cancel` has one (a direct jump).
const SOURCE = [
  "@Aspect", //                                     0
  "class AuditAspect {", //                         1
  '  @Before("execution(* Service.place(..))")', // 2
  "  void before() {}", //                         3  advice, advises two methods
  "}", //                                           4
  "class Service {", //                             5
  "  void place() {}", //                           6  advised by two advices
  "  void cancel() {}", //                          7  advised by one advice
  "}", //                                           8
].join("\n");

const range = (line: number, col: number, len: number) => ({
  start: { line, col },
  end: { line, col: col + len },
});
const target = (
  path: string,
  line: number,
  label: string,
  adviceKind: SpringAopTarget["adviceKind"],
  order: number | null,
): SpringAopTarget => ({ location: { path, range: range(line, 6, 4) }, label, adviceKind, order });
const marker = (
  line: number,
  col: number,
  name: string,
  direction: SpringAopMarker["direction"],
  targets: SpringAopTarget[],
  targetCount = targets.length,
): SpringAopMarker => ({ range: range(line, col, name.length), name, direction, targetCount, targets });

const BEFORE = target("/p/AuditAspect.java", 3, "before · AuditAspect.before()", "before", 1);
const AROUND = target("/p/TimingAspect.java", 4, "timed · TimingAspect.timed()", "around", null);
const AFTER = target("/p/NotificationAspect.java", 3, "sent · NotificationAspect.sent()", "after", 2);
const PLACE = target("/p/Service.java", 6, "place · Service.place()", null, null);
const CANCEL = target("/p/Service.java", 7, "cancel · Service.cancel()", null, null);

const MARKERS: SpringAopMarker[] = [
  // Unsorted on purpose: the gutter orders icons by line.
  marker(6, 7, "place", "toAdvice", [AROUND, BEFORE]),
  marker(7, 7, "cancel", "toAdvice", [AFTER]),
  // An advice's advised methods are fetched lazily; only its count is inline.
  marker(3, 7, "before", "toAdvised", [], 2),
  // No target and a line past the end of the text: no icon.
  marker(2, 20, "unmatched", "toAdvice", []),
  marker(4, 4, "muted", "toAdvised", [], 0),
  marker(99, 0, "gone", "toAdvised", [], 1),
];

const answer = (markers: SpringAopMarker[] | null) => ({ status: "ok", data: markers });
const advisedAnswer = (targets: SpringAopTarget[] | null) => ({ status: "ok", data: targets });

describe("spring AOP gutter", () => {
  let view: EditorView | null = null;
  afterEach(() => {
    view?.destroy();
    view = null;
    vi.clearAllMocks();
  });

  function open(language = "java", doc = 1, text = SOURCE) {
    const ctx = { doc, path: "/p/AuditAspect.java", language, virtual: false } as Parameters<typeof springAopGutter>[0];
    view = new EditorView({
      state: EditorState.create({ doc: text, extensions: [springAopGutter(ctx), iconAreaExtension] }),
      parent: document.body,
    });
    return view;
  }

  const buttons = () => [...view!.dom.querySelectorAll<HTMLButtonElement>("[data-spring-aop]")];
  const advisedButton = () => buttons().find((b) => b.dataset.springAop === "toAdvised")!;
  const button = (row: string) =>
    buttons().find((b) =>
      b.title
        .split("\n")
        .slice(1)
        .some((r) => r.startsWith(row)),
    )!;

  it("puts an icon on each advised method and advice, in line order", async () => {
    ipc.lspSpringAopMarkers.mockResolvedValue(answer(MARKERS));
    open();
    await vi.waitFor(() => expect(buttons()).toHaveLength(3), { timeout: 2000 });
    expect(ipc.lspSpringAopMarkers).toHaveBeenCalledExactlyOnceWith(7, 1);
    expect(buttons().map((b) => b.dataset.springAop)).toEqual(["toAdvised", "toAdvice", "toAdvice"]);
    expect(buttons().map((b) => b.title.split("\n")[0])).toEqual([
      "Navigate to Advised Methods (2 found)",
      "Navigate to AOP Advices",
      "Navigate to AOP Advices",
    ]);
    // An advice's targets are only fetched when its icon is clicked.
    expect(ipc.lspSpringAopAdvised).not.toHaveBeenCalled();
  });

  it("navigates to a single advice or advised method directly", async () => {
    ipc.lspSpringAopMarkers.mockResolvedValue(answer(MARKERS));
    open();
    await vi.waitFor(() => expect(buttons()).toHaveLength(3), { timeout: 2000 });
    fireEvent.click(button("sent · NotificationAspect.sent()"));
    await vi.waitFor(() =>
      expect(nav.navigateTo).toHaveBeenCalledWith({ ...AFTER.location, name: "sent · NotificationAspect.sent()" }),
    );
    // An advice with one advised method fetches it lazily and navigates there too.
    ipc.lspSpringAopMarkers.mockResolvedValue(
      answer([marker(3, 7, "before", "toAdvised", [], 1), marker(7, 7, "cancel", "toAdvice", [AFTER])]),
    );
    ipc.lspSpringAopAdvised.mockResolvedValue(advisedAnswer([CANCEL]));
    refresh.listeners.forEach((l) => l());
    await vi.waitFor(() => expect(buttons()).toHaveLength(2), { timeout: 2000 });
    fireEvent.click(advisedButton());
    await vi.waitFor(() => expect(nav.navigateTo).toHaveBeenCalledTimes(2));
    expect(ipc.lspSpringAopAdvised).toHaveBeenCalledExactlyOnceWith(7, 1, { line: 3, col: 7 });
    expect(nav.navigateTo.mock.calls[1]![0]).toEqual({ ...CANCEL.location, name: CANCEL.label });
    expect(nav.openPopup).not.toHaveBeenCalled();
  });

  it("opens the chooser with the exact titles, advice rows saying kind and order", async () => {
    ipc.lspSpringAopMarkers.mockResolvedValue(answer(MARKERS));
    open();
    await vi.waitFor(() => expect(buttons()).toHaveLength(3), { timeout: 2000 });
    fireEvent.click(button("timed · TimingAspect.timed()"));
    await vi.waitFor(() => expect(nav.openPopup).toHaveBeenCalledOnce());
    const chooser = nav.openPopup.mock.calls[0]![0];
    expect(chooser.title).toBe("Navigate to AOP Advices");
    expect(chooser.items).toEqual([
      { id: "0", label: "timed · TimingAspect.timed()", detail: "Around advice" },
      { id: "1", label: "before · AuditAspect.before()", detail: "Before advice · order 1" },
    ]);
    expect(nav.pinToFind).toHaveBeenCalledWith("place", expect.any(Array), undefined);
    expect(nav.navigateTo).not.toHaveBeenCalled();
  });

  it("lists advised methods by their label only", async () => {
    ipc.lspSpringAopMarkers.mockResolvedValue(answer(MARKERS));
    ipc.lspSpringAopAdvised.mockResolvedValue(advisedAnswer([PLACE, CANCEL]));
    open();
    await vi.waitFor(() => expect(buttons()).toHaveLength(3), { timeout: 2000 });
    fireEvent.click(advisedButton());
    await vi.waitFor(() => expect(nav.openPopup).toHaveBeenCalledOnce());
    // The lazy answer is fetched for the advice marker's own position.
    expect(ipc.lspSpringAopAdvised).toHaveBeenCalledExactlyOnceWith(7, 1, { line: 3, col: 7 });
    const chooser = nav.openPopup.mock.calls[0]![0];
    expect(chooser.title).toBe("Navigate to Advised Methods");
    expect(chooser.items).toEqual([
      { id: "0", label: "place · Service.place()" },
      { id: "1", label: "cancel · Service.cancel()" },
    ]);
  });

  it("shares one icon between the advices of one line, asking each for its advised methods", async () => {
    const lines = SOURCE.split("\n");
    lines[3] = "  void before() {} void after() {}";
    const afterCol = lines[3].indexOf("after");
    ipc.lspSpringAopMarkers.mockResolvedValue(
      answer([marker(3, afterCol, "after", "toAdvised", [], 1), marker(3, 7, "before", "toAdvised", [], 2)]),
    );
    ipc.lspSpringAopAdvised.mockImplementation(async (_request: number, _doc: number, pos: { col: number }) =>
      advisedAnswer(pos.col === 7 ? [PLACE] : [CANCEL]),
    );
    open("java", 1, lines.join("\n"));
    await vi.waitFor(() => expect(buttons()).toHaveLength(1), { timeout: 2000 });
    expect(advisedButton().title).toBe("Navigate to Advised Methods (3 found)");
    fireEvent.click(advisedButton());
    await vi.waitFor(() => expect(nav.openPopup).toHaveBeenCalledOnce());
    expect(ipc.lspSpringAopAdvised.mock.calls.map((c) => c[2])).toEqual([
      { line: 3, col: 7 },
      { line: 3, col: afterCol },
    ]);
    expect(nav.openPopup.mock.calls[0]![0].items).toEqual([
      { id: "0", label: "place · Service.place()" },
      { id: "1", label: "cancel · Service.cancel()" },
    ]);
  });

  it("queries each overloaded advice at its own UTF-16 offset after an edit", async () => {
    const lines = SOURCE.split("\n");
    lines[3] = "  /* audit before 😀 */ void before() {} void before(String value) {}";
    const first = lines[3].indexOf("before()");
    const second = lines[3].indexOf("before(String");
    ipc.lspSpringAopMarkers.mockResolvedValueOnce(
      answer([marker(3, first, "before", "toAdvised", [], 1), marker(3, second, "before", "toAdvised", [], 1)]),
    );
    ipc.lspSpringAopMarkers.mockReturnValue(new Promise(() => {}));
    ipc.lspSpringAopAdvised.mockImplementation(async (_request: number, _doc: number, pos: { col: number }) =>
      advisedAnswer(pos.col === second + 2 ? [CANCEL] : [PLACE]),
    );
    const view = open("java", 1, lines.join("\n"));
    await vi.waitFor(() => expect(buttons()).toHaveLength(1), { timeout: 2000 });
    view.dispatch({ changes: { from: view.state.doc.line(4).from, insert: "  " } });
    fireEvent.click(advisedButton());
    await vi.waitFor(() => expect(nav.openPopup).toHaveBeenCalledOnce());
    expect(ipc.lspSpringAopAdvised.mock.calls.map((c) => c[2])).toEqual([
      { line: 3, col: first + 2 },
      { line: 3, col: second + 2 },
    ]);
    expect(nav.openPopup.mock.calls[0]![0].items.map((item: { label: string }) => item.label)).toEqual([
      PLACE.label,
      CANCEL.label,
    ]);
  });

  it("keeps the advised methods of the advices that answered when another fails", async () => {
    const lines = SOURCE.split("\n");
    lines[3] = "  void before() {} void after() {}";
    const afterCol = lines[3].indexOf("after");
    ipc.lspSpringAopMarkers.mockResolvedValue(
      answer([marker(3, 7, "before", "toAdvised", [], 2), marker(3, afterCol, "after", "toAdvised", [], 1)]),
    );
    ipc.lspSpringAopAdvised.mockImplementation(async (_request: number, _doc: number, pos: { col: number }) =>
      pos.col === 7
        ? advisedAnswer([PLACE, CANCEL])
        : { status: "error", error: { kind: "internal", message: "timed out" } },
    );
    open("java", 1, lines.join("\n"));
    await vi.waitFor(() => expect(buttons()).toHaveLength(1), { timeout: 2000 });
    fireEvent.click(advisedButton());
    await vi.waitFor(() => expect(nav.openPopup).toHaveBeenCalledOnce());
    expect(ipc.lspSpringAopAdvised).toHaveBeenCalledTimes(2);
    expect(nav.openPopup.mock.calls[0]![0].items).toEqual([
      { id: "0", label: "place · Service.place()" },
      { id: "1", label: "cancel · Service.cancel()" },
    ]);
    // One answer cancelled by an edit: the others are stale too, nothing opens.
    ipc.lspSpringAopAdvised.mockImplementation(async (_request: number, _doc: number, pos: { col: number }) =>
      pos.col === 7 ? advisedAnswer([PLACE]) : { status: "error", error: { kind: "cancelled", message: "cancelled" } },
    );
    fireEvent.click(advisedButton());
    await vi.waitFor(() => expect(ipc.lspSpringAopAdvised).toHaveBeenCalledTimes(4));
    await new Promise((r) => setTimeout(r, 20));
    expect(nav.openPopup).toHaveBeenCalledOnce();
    expect(nav.navigateTo).not.toHaveBeenCalled();
    // An edit while they were asked, then one fails: the answer that came is stale too.
    let fail!: (v: unknown) => void;
    ipc.lspSpringAopAdvised.mockImplementation(async (_request: number, _doc: number, pos: { col: number }) =>
      pos.col === 7 ? advisedAnswer([PLACE]) : new Promise((r) => (fail = r)),
    );
    fireEvent.click(advisedButton());
    await vi.waitFor(() => expect(ipc.lspSpringAopAdvised).toHaveBeenCalledTimes(6));
    view!.dispatch({ changes: { from: view!.state.doc.length, insert: "\n" } });
    fail({ status: "error", error: { kind: "internal", message: "timed out" } });
    await new Promise((r) => setTimeout(r, 20));
    expect(nav.openPopup).toHaveBeenCalledOnce();
    expect(nav.navigateTo).not.toHaveBeenCalled();
  });

  it("clicks the advice whose line the icon moved to, not its position before the edit", async () => {
    const text = [
      "@Aspect", //             0
      "class AuditAspect {", // 1
      "  void before() {}", //  2  an advice, advising one method
      "  void after() {}", //   3  another, on the next line
      "}", //                   4
    ].join("\n");
    const advices = [marker(2, 7, "before", "toAdvised", [], 1), marker(3, 7, "after", "toAdvised", [], 1)];
    ipc.lspSpringAopMarkers.mockResolvedValueOnce(answer(advices));
    // The refresh after the edit never answers: the icons keep the lines the edit moved them to.
    ipc.lspSpringAopMarkers.mockReturnValue(new Promise(() => {}));
    ipc.lspSpringAopAdvised.mockResolvedValue(advisedAnswer([PLACE]));
    const view = open("java", 1, text);
    await vi.waitFor(() => expect(buttons()).toHaveLength(2), { timeout: 2000 });
    // A line inserted above both advices moves them down; the icons follow their lines at once,
    // while the markers' own ranges still hold the positions the server answered for.
    view.dispatch({ changes: { from: 0, insert: "\n" } });
    fireEvent.click(buttons()[1]!);
    await vi.waitFor(() => expect(ipc.lspSpringAopAdvised).toHaveBeenCalledOnce());
    // The advice's current position, line 4, not the old line 3 the marker still says.
    expect(advices[1]!.range.start).toEqual({ line: 3, col: 7 });
    expect(ipc.lspSpringAopAdvised).toHaveBeenCalledExactlyOnceWith(7, 1, { line: 4, col: 7 });
    await vi.waitFor(() => expect(nav.navigateTo).toHaveBeenCalledWith({ ...PLACE.location, name: PLACE.label }));
    // Renamed under the icon: the line no longer names the advice, so nothing is asked.
    const line = view.state.doc.line(5);
    view.dispatch({ changes: { from: line.from + 7, to: line.from + 12, insert: "later" } });
    fireEvent.click(buttons()[1]!);
    await new Promise((r) => setTimeout(r, 20));
    expect(ipc.lspSpringAopAdvised).toHaveBeenCalledOnce();
    expect(nav.navigateTo).toHaveBeenCalledOnce();
  });

  it("does not query a stale advice after a Java currency-prefix rename", async () => {
    ipc.lspSpringAopMarkers.mockResolvedValueOnce(answer(MARKERS));
    ipc.lspSpringAopMarkers.mockReturnValue(new Promise(() => {}));
    ipc.lspSpringAopAdvised.mockResolvedValue(advisedAnswer([PLACE]));
    const editor = open();
    await vi.waitFor(() => expect(buttons()).toHaveLength(3), { timeout: 2000 });
    const line = editor.state.doc.line(4);
    editor.dispatch({ changes: { from: line.from + 7, insert: "€" } });
    expect(editor.state.doc.line(4).text).toBe("  void €before() {}");
    fireEvent.click(advisedButton());
    await new Promise((r) => setTimeout(r, 20));
    expect(ipc.lspSpringAopAdvised).not.toHaveBeenCalled();
    expect(nav.navigateTo).not.toHaveBeenCalled();
  });

  it("drops a chooser when the document changes during target row loading", async () => {
    ipc.lspSpringAopMarkers.mockResolvedValue(answer(MARKERS));
    ipc.lspSpringAopAdvised.mockResolvedValue(advisedAnswer([PLACE, CANCEL]));
    let finish!: (items: Awaited<ReturnType<typeof locationItems>>) => void;
    const itemLoading = vi.mocked(locationItems).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const editor = open();
    await vi.waitFor(() => expect(buttons()).toHaveLength(3), { timeout: 2000 });
    fireEvent.click(advisedButton());
    await vi.waitFor(() => expect(itemLoading).toHaveBeenCalledOnce());
    editor.dispatch({ changes: { from: 0, insert: "\n" } });
    finish([
      { id: "0", label: PLACE.label, run: vi.fn() },
      { id: "1", label: CANCEL.label, run: vi.fn() },
    ]);
    await new Promise((r) => setTimeout(r, 20));
    expect(nav.openPopup).not.toHaveBeenCalled();
  });

  it("does not send an advice query if an edit supersedes it while sync is pending", async () => {
    ipc.lspSpringAopMarkers.mockResolvedValue(answer(MARKERS));
    const editor = open();
    await vi.waitFor(() => expect(buttons()).toHaveLength(3), { timeout: 2000 });
    let resume!: () => void;
    sync.whenAllSynced.mockImplementationOnce(() => new Promise<void>((resolve) => (resume = resolve)));
    fireEvent.click(advisedButton());
    editor.dispatch({ changes: { from: 0, insert: "\n" } });
    resume();
    await new Promise((r) => setTimeout(r, 20));
    expect(ipc.lspSpringAopAdvised).not.toHaveBeenCalled();
  });

  it("jumps directly when grouped advices point to the same method", async () => {
    const lines = SOURCE.split("\n");
    lines[3] = "  void before() {} void after() {}";
    ipc.lspSpringAopMarkers.mockResolvedValue(
      answer([
        marker(3, 7, "before", "toAdvised", [], 1),
        marker(3, lines[3].indexOf("after"), "after", "toAdvised", [], 1),
      ]),
    );
    ipc.lspSpringAopAdvised.mockResolvedValue(advisedAnswer([PLACE]));
    open("java", 1, lines.join("\n"));
    await vi.waitFor(() => expect(buttons()).toHaveLength(1), { timeout: 2000 });
    fireEvent.click(advisedButton());
    await vi.waitFor(() => expect(ipc.lspSpringAopAdvised).toHaveBeenCalledTimes(2));
    await new Promise((r) => setTimeout(r, 20));
    expect(nav.openPopup).not.toHaveBeenCalled();
    expect(nav.navigateTo).toHaveBeenCalledExactlyOnceWith({ ...PLACE.location, name: PLACE.label });
  });

  it("navigates nowhere when the lazy answer is empty, null or fails", async () => {
    ipc.lspSpringAopMarkers.mockResolvedValue(answer(MARKERS));
    open();
    await vi.waitFor(() => expect(buttons()).toHaveLength(3), { timeout: 2000 });
    // The position is not an advice's name any more.
    ipc.lspSpringAopAdvised.mockResolvedValue(advisedAnswer([]));
    fireEvent.click(advisedButton());
    await vi.waitFor(() => expect(ipc.lspSpringAopAdvised).toHaveBeenCalledTimes(1));
    await new Promise((r) => setTimeout(r, 20));
    expect(nav.navigateTo).not.toHaveBeenCalled();
    expect(nav.openPopup).not.toHaveBeenCalled();
    // No capable server is left: `null`, not an empty list.
    ipc.lspSpringAopAdvised.mockResolvedValue(advisedAnswer(null));
    fireEvent.click(advisedButton());
    await vi.waitFor(() => expect(ipc.lspSpringAopAdvised).toHaveBeenCalledTimes(2));
    await new Promise((r) => setTimeout(r, 20));
    expect(nav.navigateTo).not.toHaveBeenCalled();
    expect(nav.openPopup).not.toHaveBeenCalled();
    // An edit while the answer was on its way: the guard cancels it.
    ipc.lspSpringAopAdvised.mockResolvedValue({
      status: "error",
      error: { kind: "cancelled", message: "cancelled" },
    });
    fireEvent.click(advisedButton());
    await vi.waitFor(() => expect(ipc.lspSpringAopAdvised).toHaveBeenCalledTimes(3));
    await new Promise((r) => setTimeout(r, 20));
    expect(nav.navigateTo).not.toHaveBeenCalled();
    expect(nav.openPopup).not.toHaveBeenCalled();
    // The server went away: no navigation, and the marker refresh clears the icon.
    ipc.lspSpringAopAdvised.mockResolvedValue({
      status: "error",
      error: { kind: "internal", message: "no server" },
    });
    fireEvent.click(advisedButton());
    await vi.waitFor(() => expect(ipc.lspSpringAopAdvised).toHaveBeenCalledTimes(4));
    await new Promise((r) => setTimeout(r, 20));
    expect(nav.navigateTo).not.toHaveBeenCalled();
    expect(nav.openPopup).not.toHaveBeenCalled();
  });

  it("writes each tooltip row like the chooser, kind and order included", async () => {
    ipc.lspSpringAopMarkers.mockResolvedValue(answer(MARKERS));
    open();
    await vi.waitFor(() => expect(buttons()).toHaveLength(3), { timeout: 2000 });
    expect(button("timed · TimingAspect.timed()").title).toBe(
      "Navigate to AOP Advices\ntimed · TimingAspect.timed() — Around advice\nbefore · AuditAspect.before() — Before advice · order 1",
    );
    expect(button("sent · NotificationAspect.sent()").title).toBe(
      "Navigate to AOP Advices\nsent · NotificationAspect.sent() — After advice · order 2",
    );
    expect(advisedButton().title).toBe("Navigate to Advised Methods (2 found)");
    // The accessible name is the tooltip, so the icon works from the keyboard.
    expect(button("timed · TimingAspect.timed()").getAttribute("aria-label")).toBe(
      button("timed · TimingAspect.timed()").title,
    );
  });

  it("names the advised count in the current locale", async () => {
    const texts = { "Navigate to Advised Methods ({count} found)": "导航到被通知的方法（找到 {count} 个）" };
    useI18n.setState({ locale: "zh", texts });
    try {
      ipc.lspSpringAopMarkers.mockResolvedValue(answer(MARKERS));
      open();
      await vi.waitFor(() => expect(buttons()).toHaveLength(3), { timeout: 2000 });
      expect(advisedButton().title).toBe("导航到被通知的方法（找到 2 个）");
    } finally {
      useI18n.setState({ locale: "en", texts: {} });
    }
  });

  it("names advice kinds and orders in the current locale", async () => {
    const texts = { "Before advice": "前置通知", "order {n}": "顺序 {n}" };
    useI18n.setState({ locale: "zh", texts });
    try {
      ipc.lspSpringAopMarkers.mockResolvedValue(answer([MARKERS[0]!]));
      open();
      await vi.waitFor(() => expect(buttons()).toHaveLength(1), { timeout: 2000 });
      expect(buttons()[0]!.title).toBe(
        "Navigate to AOP Advices\ntimed · TimingAspect.timed() — Around advice\nbefore · AuditAspect.before() — 前置通知 · 顺序 1",
      );
      fireEvent.click(buttons()[0]!);
      await vi.waitFor(() => expect(nav.openPopup).toHaveBeenCalledOnce());
      expect(nav.openPopup.mock.calls[0]![0].items[1]).toEqual({
        id: "1",
        label: "before · AuditAspect.before()",
        detail: "前置通知 · 顺序 1",
      });
    } finally {
      useI18n.setState({ locale: "en", texts: {} });
    }
  });

  it("keeps a late answer for older text from replacing the current one", async () => {
    let first!: (v: unknown) => void;
    ipc.lspSpringAopMarkers.mockReturnValueOnce(new Promise((r) => (first = r)));
    open();
    await vi.waitFor(() => expect(ipc.lspSpringAopMarkers).toHaveBeenCalledOnce(), { timeout: 2000 });
    ipc.lspSpringAopMarkers.mockResolvedValue(answer([MARKERS[1]!]));
    view!.dispatch({ changes: { from: 0, insert: " " } });
    await vi.waitFor(() => expect(buttons()).toHaveLength(1), { timeout: 2000 });
    first(answer(MARKERS));
    await new Promise((r) => setTimeout(r, 50));
    expect(buttons()).toHaveLength(1);
    expect(ipc.cancelRequest).toHaveBeenCalled();
  });

  it("asks again when the server says the markers changed, clearing stale icons", async () => {
    ipc.lspSpringAopMarkers.mockResolvedValue(answer(MARKERS));
    open();
    await vi.waitFor(() => expect(buttons()).toHaveLength(3), { timeout: 2000 });
    // The advice's pointcut was narrowed in another file.
    ipc.lspSpringAopMarkers.mockResolvedValue(answer(MARKERS.filter((m) => m.name !== "place")));
    refresh.listeners.forEach((l) => l());
    await vi.waitFor(() => expect(buttons()).toHaveLength(2), { timeout: 2000 });
    // No source any more (another server took over): no icons.
    ipc.lspSpringAopMarkers.mockResolvedValue(answer(null));
    refresh.listeners.forEach((l) => l());
    await vi.waitFor(() => expect(buttons()).toHaveLength(0), { timeout: 2000 });
  });

  it("drops an answer already on its way when the markers changed", async () => {
    ipc.lspSpringAopMarkers.mockResolvedValue(answer(MARKERS));
    open();
    await vi.waitFor(() => expect(buttons()).toHaveLength(3), { timeout: 2000 });
    let late!: (v: unknown) => void;
    ipc.lspSpringAopMarkers.mockReturnValueOnce(new Promise((r) => (late = r)));
    refresh.listeners.forEach((l) => l());
    await vi.waitFor(() => expect(ipc.lspSpringAopMarkers).toHaveBeenCalledTimes(2), { timeout: 2000 });
    ipc.lspSpringAopMarkers.mockResolvedValue(answer([MARKERS[1]!]));
    refresh.listeners.forEach((l) => l());
    late(answer(MARKERS.slice(0, 2)));
    await new Promise((r) => setTimeout(r, 50));
    expect(buttons()).toHaveLength(3);
    await vi.waitFor(() => expect(buttons()).toHaveLength(1), { timeout: 2000 });
  });

  it("asks again when the source server stops, clearing its icons", async () => {
    ipc.lspSpringAopMarkers.mockResolvedValue(answer(MARKERS));
    open();
    await vi.waitFor(() => expect(buttons()).toHaveLength(3), { timeout: 2000 });
    ipc.lspSpringAopMarkers.mockResolvedValue(answer(null));
    for (const { event, fn } of refresh.ide) if (event === "languageServer") fn({ status: "stopped" });
    await vi.waitFor(() => expect(buttons()).toHaveLength(0), { timeout: 2000 });
  });

  it("asks nothing and shows nothing while Gutter Icons are off, then asks when turned on", async () => {
    const settings = useProject.getState().settings;
    const withIcons = (on: boolean) =>
      useProject.setState({ settings: { ...(settings as object), editor: { showGutterIcons: on } } as never });
    try {
      withIcons(false);
      ipc.lspSpringAopMarkers.mockResolvedValue(answer(MARKERS));
      open();
      await new Promise((r) => setTimeout(r, 700));
      expect(ipc.lspSpringAopMarkers).not.toHaveBeenCalled();
      expect(buttons()).toHaveLength(0);
      withIcons(true);
      await vi.waitFor(() => expect(buttons()).toHaveLength(3), { timeout: 2000 });
    } finally {
      useProject.setState({ settings });
    }
  });

  it("asks nothing for a document in an excluded folder", async () => {
    ipc.lspSpringAopMarkers.mockResolvedValue(answer(MARKERS));
    library.excluded = true;
    try {
      open();
      await new Promise((r) => setTimeout(r, 700));
      expect(ipc.lspSpringAopMarkers).not.toHaveBeenCalled();
    } finally {
      library.excluded = false;
    }
  });

  it("waits for a navigation the user started before asking", async () => {
    ipc.lspSpringAopMarkers.mockResolvedValue(answer(MARKERS));
    const done = foregroundStarted();
    open();
    await new Promise((r) => setTimeout(r, 700));
    expect(ipc.lspSpringAopMarkers).not.toHaveBeenCalled();
    done();
    await vi.waitFor(() => expect(buttons()).toHaveLength(3), { timeout: 2000 });
  });

  it("registers nothing for other languages or virtual documents", async () => {
    open("kotlin");
    view!.destroy();
    open("java", -1);
    await new Promise((r) => setTimeout(r, 700));
    expect(ipc.lspSpringAopMarkers).not.toHaveBeenCalled();
    expect(buttons()).toHaveLength(0);
  });
});

describe("aopTooltip", () => {
  it("names the method of each advice when markers share the icon, and adds up the counts", () => {
    expect(aopTooltip([MARKERS[0]!, MARKERS[1]!])).toBe(
      "Navigate to AOP Advices\n" +
        "place: timed · TimingAspect.timed() — Around advice\n" +
        "place: before · AuditAspect.before() — Before advice · order 1\n" +
        "cancel: sent · NotificationAspect.sent() — After advice · order 2",
    );
    expect(aopTooltip([MARKERS[2]!, marker(3, 20, "after", "toAdvised", [], 3)])).toBe(
      "Navigate to Advised Methods (5 found)",
    );
  });

  it("counts an advice's advised methods, and names each advice's kind and order", () => {
    expect(aopTooltip([MARKERS[2]!])).toBe("Navigate to Advised Methods (2 found)");
    expect(aopTooltip([MARKERS[1]!])).toBe(
      "Navigate to AOP Advices\nsent · NotificationAspect.sent() — After advice · order 2",
    );
  });
});
