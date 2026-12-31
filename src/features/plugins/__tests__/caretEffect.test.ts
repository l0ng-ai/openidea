import { EditorSelection, EditorState, StateEffect } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { fireEvent, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { PluginInfo, UiContribution } from "@/bindings";
import { editorContributions, useEditorRegistry } from "@/editor/api";
import { setContext } from "@/platform/context";
import { useProject } from "@/platform/project";
import { createMemoryPluginsBackend, setPluginsBackend } from "../backend";
import { clearUiContributions, syncUiContributions } from "../projection";
import { usePlugins } from "../store";
import { watchCaretDrag } from "../views/caretDrag";
import { defineCaretEffectUiPoint } from "../views/caretEffect";
import { measureCarets, sameCaretSnapshot } from "../views/caretGeometry";
import { CaretOrigins } from "../views/caretOrigin";
import { FRAME_TAG, frameDocument } from "../views/frame";

const disposers: (() => void)[] = [];

afterEach(() => {
  clearUiContributions();
  for (const dispose of disposers.splice(0).reverse()) dispose();
  setPluginsBackend(null);
  vi.restoreAllMocks();
});

const contribution = () => editorContributions().find((c) => c.id === "plugins.caretEffect");
const ctx = { doc: 1, path: "/test.txt", language: "text", uiMode: null, readOnly: false };

function project(items: UiContribution[]) {
  syncUiContributions(
    items,
    items.map(({ pluginId }) => ({ id: pluginId }) as PluginInfo),
  );
}

const probe = { pluginId: "example", point: "caretEffects", key: "probe", decl: { id: "probe" } };

function editor(doc = "abc\ndef") {
  const view = new EditorView({
    parent: document.body,
    doc,
    extensions: [EditorState.allowMultipleSelections.of(true), contribution()?.extensions(ctx) ?? []],
  });
  disposers.push(() => view.destroy());
  const layer = view.scrollDOM.appendChild(document.createElement("div"));
  layer.className = "cm-cursorLayer";
  const marker = layer.appendChild(document.createElement("div"));
  marker.className = "cm-cursor";
  marker.style.marginLeft = "-1px";
  vi.spyOn(marker, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 4, 32));
  vi.spyOn(view, "hasFocus", "get").mockReturnValue(true);
  vi.spyOn(view, "scaleX", "get").mockReturnValue(2);
  vi.spyOn(view, "scaleY", "get").mockReturnValue(2);
  vi.spyOn(view.dom, "getBoundingClientRect").mockReturnValue(new DOMRect(100, 50, 800, 700));
  vi.spyOn(view.scrollDOM, "getBoundingClientRect").mockReturnValue(new DOMRect(100, 90, 800, 600));
  vi.spyOn(view, "coordsAtPos").mockImplementation((pos) => {
    const top = 96 + Math.floor(pos / 4) * 32;
    const left = 140 + (pos % 4) * 14;
    return { left, right: left, top, bottom: top + 32 };
  });
  return { view, layer };
}

it("measures multiple carets relative to the scroller in CSS pixels, without document positions", () => {
  const { view } = editor();
  view.dispatch({ selection: EditorSelection.create([EditorSelection.cursor(0), EditorSelection.cursor(4)], 1) });
  view.scrollDOM.scrollTop = 48;
  const { top, snapshot } = measureCarets(view);
  expect(top).toBe(20);
  expect(snapshot.scrollTop).toBe(48);
  expect(snapshot.carets).toEqual([
    { x: 19, y: 3, width: 2, height: 16, primary: false },
    { x: 19, y: 19, width: 2, height: 16, primary: true },
  ]);
  vi.mocked(view.coordsAtPos).mockReturnValueOnce(null);
  expect(measureCarets(view)).toMatchObject({ retry: true, snapshot: { carets: [] } });
  vi.mocked(view.coordsAtPos).mockReturnValueOnce({ left: 140, right: 140, top: 10, bottom: 42 });
  expect(measureCarets(view).snapshot.carets).toEqual([{ x: 19, y: 19, width: 2, height: 16, primary: true }]);
  view.dispatch({ selection: { anchor: 0, head: 3 } });
  expect(measureCarets(view)).toMatchObject({ retry: false, snapshot: { carets: [] } });
  view.dispatch({ selection: { anchor: 2 } });
  vi.spyOn(view, "compositionStarted", "get").mockReturnValue(true);
  expect(measureCarets(view).snapshot).toMatchObject({ composing: true, carets: [] });
});

it("distinguishes duplicate layout passes from real changes in position, scroll and focus", () => {
  const { view } = editor();
  const first = measureCarets(view).snapshot;
  expect(sameCaretSnapshot(first, measureCarets(view).snapshot)).toBe(true);
  expect(sameCaretSnapshot(first, { ...first, scrollTop: 2 })).toBe(false);
  expect(sameCaretSnapshot(first, { ...first, focused: false })).toBe(false);
  expect(sameCaretSnapshot(first, { ...first, dragging: true })).toBe(false);
  view.dispatch({ selection: { anchor: 6 } });
  expect(sameCaretSnapshot(first, measureCarets(view).snapshot)).toBe(false);
});

it.each([
  { dx: 800, dy: 0, x: 0, y: 3 },
  { dx: -800, dy: 0, x: 398, y: 3 },
  { dx: 0, dy: 600, x: 19, y: 0 },
  { dx: 0, dy: -600, x: 19, y: 284 },
])("hands a click into a scaled split at ($dx, $dy) its entry point once", ({ dx, dy, x, y }) => {
  const source = editor().view;
  const target = editor().view;
  const origins = new CaretOrigins();
  const a = origins.watch(source);
  const b = origins.watch(target);
  disposers.push(a.destroy, b.destroy);
  a.update(measureCarets(source));
  source.contentDOM.tabIndex = 0;
  source.contentDOM.focus();
  const line = target.contentDOM.firstElementChild!;
  fireEvent.mouseDown(line, { button: 0, bubbles: false });
  fireEvent.blur(source.contentDOM);
  const measure = () => {
    const m = measureCarets(target);
    m.clientX += dx;
    m.clientY += dy;
    m.snapshot.width = 400;
    m.snapshot.height = 300;
    b.update(m);
    return m.snapshot.carets[0]!;
  };
  expect(measure().fromX).toBeUndefined();
  b.select(true);
  const caret = measure();
  expect(caret.fromX).toBeCloseTo(x);
  expect(caret.fromY).toBeCloseTo(y);
  expect(measure().fromX).toBeUndefined();
  fireEvent.mouseDown(line, { button: 0, bubbles: false });
  b.select(true);
  expect(measure().fromX).toBeUndefined();
});

it("hands a rapid return click back to the first pane before the other pane measures", () => {
  const left = editor().view;
  const right = editor().view;
  const origins = new CaretOrigins();
  const a = origins.watch(left);
  const b = origins.watch(right);
  disposers.push(a.destroy, b.destroy);
  left.contentDOM.tabIndex = 0;
  right.contentDOM.tabIndex = 0;
  left.contentDOM.focus();
  const measure = () => {
    const m = measureCarets(left);
    m.snapshot.width = 400;
    m.snapshot.height = 300;
    a.update(m);
    return m.snapshot.carets[0]!;
  };
  measure();
  const press = (view: EditorView, clientX: number) => {
    fireEvent.mouseDown(view.contentDOM.firstElementChild!, { button: 0, clientX, clientY: 112, bubbles: false });
    view.contentDOM.focus();
  };
  for (let i = 0; i < 3; i++) {
    press(right, 940);
    b.select(true);
    // Return to the identical position before B has had a measure or paint pass.
    press(left, 140);
    a.select(true);
    vi.mocked(left.coordsAtPos).mockReturnValueOnce(null);
    const missing = measureCarets(left);
    expect(missing.retry).toBe(true);
    a.update(missing);
    expect(measure()).toMatchObject({ fromX: 398, fromY: 3 });
    expect(measure()).not.toHaveProperty("fromX");
  }
  press(right, 940);
  b.select(true);
  right.contentDOM.blur();
  press(left, 140);
  a.select(true);
  expect(measure()).not.toHaveProperty("fromX");
});

it("keeps the split origin when focus moves before mousedown and the target selection is unchanged", () => {
  const source = editor().view;
  const target = editor().view;
  const origins = new CaretOrigins();
  const schedule = vi.fn();
  const a = origins.watch(source);
  const b = origins.watch(target, schedule);
  disposers.push(a.destroy, b.destroy);
  source.contentDOM.tabIndex = 0;
  target.contentDOM.tabIndex = 0;
  source.contentDOM.focus();
  a.update(measureCarets(source));
  const line = target.contentDOM.firstElementChild!;
  fireEvent.pointerDown(line, { button: 0, bubbles: false });
  target.contentDOM.focus();
  fireEvent.mouseDown(line, { button: 0, bubbles: false });
  fireEvent.mouseUp(line, { button: 0, bubbles: false });
  expect(schedule).toHaveBeenCalledOnce();
  const m = measureCarets(target);
  m.clientX += 800;
  m.snapshot.width = 400;
  m.snapshot.height = 300;
  b.update(m);
  expect(m.snapshot.carets[0]).toMatchObject({ fromX: 0, fromY: 3 });
});

it.each([
  { anchor: 0, head: 10, dx: 0, dy: -600, edge: "fromY", limit: 284 },
  { anchor: 10, head: 0, dx: 800, dy: 0, edge: "fromX", limit: 0 },
])("hands a settled selection at $head to a split at ($dx, $dy) without drawing over the selection", (test) => {
  const { anchor, head, dx, dy, edge, limit } = test;
  const source = editor("abc\ndef\nghi\njkl").view;
  const target = editor().view;
  const origins = new CaretOrigins();
  const a = origins.watch(source);
  const b = origins.watch(target);
  disposers.push(a.destroy, b.destroy);
  source.contentDOM.tabIndex = 0;
  source.contentDOM.focus();
  source.dispatch({ selection: { anchor, head } });
  a.select(false);
  const selected = measureCarets(source);
  expect(selected.snapshot.carets).toEqual([]);
  expect(selected.snapshot).not.toHaveProperty("selectionPoint");
  const pos = source.coordsAtPos(head)!;
  expect(selected.selectionPoint).toEqual({ x: pos.left, y: (pos.top + pos.bottom) / 2 });
  a.update(selected);
  const dest = target.contentDOM.firstElementChild!;
  fireEvent.pointerDown(dest, { button: 0, bubbles: false });
  source.contentDOM.blur();
  fireEvent.mouseDown(dest, { button: 0, bubbles: false });
  b.select(true);
  const read = () => {
    const measurement = measureCarets(target);
    measurement.clientX += dx;
    measurement.clientY += dy;
    measurement.snapshot.width = 400;
    measurement.snapshot.height = 300;
    b.update(measurement);
    return measurement.snapshot.carets[0]!;
  };
  expect(read()).toHaveProperty(edge, limit);
  expect(read()).not.toHaveProperty(edge);
  expect(source.state.selection.main).toMatchObject({ anchor, head });
});

it("keeps the last position when switching panes before a new selection is measured", () => {
  const source = editor().view;
  const target = editor().view;
  const origins = new CaretOrigins();
  const a = origins.watch(source);
  const b = origins.watch(target);
  disposers.push(a.destroy, b.destroy);
  source.contentDOM.tabIndex = 0;
  source.contentDOM.focus();
  a.update(measureCarets(source));
  source.dispatch({ selection: { anchor: 0, head: 6 }, userEvent: "select.pointer" });
  a.select(true);
  fireEvent.mouseDown(target.contentDOM.firstElementChild!, { button: 0, bubbles: false });
  b.select(true);
  const measurement = measureCarets(target);
  measurement.clientX += 800;
  b.update(measurement);
  expect(measurement.snapshot.carets[0]).toMatchObject({ fromX: 0, fromY: 3 });
});

it.each([
  { anchor: 1, head: 10, click: 13, fromX: 33, fromY: 35, y: 51 },
  { anchor: 10, head: 0, click: 5, fromX: 19, fromY: 3, y: 19 },
])("resumes once from selection head $head when clicking at $click", ({ anchor, head, click, fromX, fromY, y }) => {
  const { view } = editor("abc\ndef\nghi\njkl");
  const origin = new CaretOrigins().watch(view);
  disposers.push(origin.destroy);
  const read = () => {
    const measurement = measureCarets(view, false, undefined, origin.previousSelection);
    origin.update(measurement);
    return measurement.snapshot.carets;
  };
  view.contentDOM.tabIndex = 0;
  view.contentDOM.focus();
  view.dispatch({ selection: { anchor, head } });
  expect(read()).toEqual([]);
  fireEvent.mouseDown(view.contentDOM.firstElementChild!, { button: 0, bubbles: false });
  // Hit testing can measure the old selection before the click is dispatched.
  expect(read()).toEqual([]);
  view.dispatch({ selection: { anchor: click }, userEvent: "select.pointer" });
  origin.select(true);
  expect(read()).toEqual([{ x: 26, y, width: 2, height: 16, primary: true, fromX, fromY }]);
  expect(read()[0]).not.toHaveProperty("fromY");
});

it("keeps an offscreen selection head out of the click snapshot", () => {
  const { view } = editor();
  const previous = EditorSelection.range(6, 0);
  view.dispatch({ selection: { anchor: 5 } });
  vi.mocked(view.coordsAtPos).mockReturnValueOnce({ left: 154, right: 154, top: 128, bottom: 160 });
  vi.mocked(view.coordsAtPos).mockReturnValueOnce({ left: 140, right: 140, top: 50, bottom: 82 });
  expect(measureCarets(view, false, undefined, previous).snapshot.carets).toEqual([
    { x: 26, y: 19, width: 2, height: 16, primary: true },
  ]);
});

it("drops the origin when the click extends a selection, focus moves or a keyboard action collapses it", () => {
  const { view } = editor();
  const origin = new CaretOrigins().watch(view);
  disposers.push(origin.destroy);
  view.contentDOM.tabIndex = 0;
  view.contentDOM.focus();
  const press = () => fireEvent.mouseDown(view.contentDOM.firstElementChild!, { button: 0, bubbles: false });
  view.dispatch({ selection: { anchor: 0, head: 5 } });
  press();
  view.dispatch({ selection: { anchor: 0, head: 6 } });
  origin.select(true);
  expect(origin.previousSelection).toBeUndefined();
  press();
  view.dispatch({ selection: { anchor: 1 } });
  origin.select(false);
  expect(origin.previousSelection).toBeUndefined();
  view.dispatch({ selection: { anchor: 0, head: 5 } });
  press();
  fireEvent.blur(view.contentDOM);
  view.dispatch({ selection: { anchor: 1 } });
  origin.select(true);
  expect(origin.previousSelection).toBeUndefined();
});

it("projects only the moving ends during a drag, including reversed and mixed rectangular ranges", () => {
  const { view } = editor();
  const drag = () => measureCarets(view, true).snapshot;
  view.dispatch({ selection: { anchor: 1, head: 6 } });
  expect(drag()).toMatchObject({ dragging: true, carets: [{ y: 19, primary: true }] });
  view.dispatch({ selection: { anchor: 6, head: 1 } });
  expect(drag().carets).toMatchObject([{ y: 3, primary: true }]);
  view.dispatch({ selection: EditorSelection.create([EditorSelection.cursor(2), EditorSelection.range(4, 6)], 1) });
  expect(drag().carets).toMatchObject([
    { y: 3, primary: false },
    { y: 19, primary: true },
  ]);
  expect(measureCarets(view).snapshot).toMatchObject({ dragging: false, carets: [] });
  vi.spyOn(view, "compositionStarted", "get").mockReturnValue(true);
  expect(drag().carets).toEqual([]);
});

it.each([
  { button: 0, buttons: 1 },
  { button: 1, buttons: 4 },
])("observes button $button outside the editor until release, cancellation or teardown", ({ button, buttons }) => {
  const { view } = editor();
  const changes: boolean[] = [];
  const drag = watchCaretDrag(view, () => changes.push(drag.dragging));
  disposers.push(drag.destroy);
  const down = () => fireEvent.mouseDown(view.dom, { button, buttons, clientX: 10 });
  const move = () => fireEvent.mouseMove(document, { buttons, clientX: 10, clientY: 40 });
  down();
  fireEvent.mouseMove(document, { buttons, clientX: 10 });
  expect(changes).toEqual([]);
  move();
  move();
  fireEvent.mouseUp(document, { button });
  move();
  expect(changes).toEqual([true, false]);
  down();
  move();
  fireEvent.pointerCancel(document);
  expect(changes).toEqual([true, false, true, false]);
  down();
  move();
  fireEvent.blur(view.contentDOM);
  expect(changes).toEqual([true, false, true, false, true, false]);
  down();
  drag.destroy();
  move();
  expect(changes).toHaveLength(6);
});

function lineGesture() {
  const { view } = editor("abc\ndef\nghi\njkl");
  const gutter = view.scrollDOM.appendChild(document.createElement("div"));
  gutter.className = "cm-lineNumbers";
  const number = gutter.appendChild(document.createElement("div"));
  const drag = watchCaretDrag(view, vi.fn());
  disposers.push(drag.destroy);
  const down = () => fireEvent.mouseDown(number, { button: 0, buttons: 1, clientY: 20 });
  const move = (anchor: number, head: number) => {
    fireEvent.mouseMove(document, { buttons: 1, clientY: 60 });
    view.dispatch({ selection: { anchor, head }, userEvent: "select.pointer" });
    drag.select(true);
  };
  const up = () => fireEvent.mouseUp(document, { button: 0 });
  const read = () => measureCarets(view, drag.dragging, drag.line).snapshot.carets;
  return { view, drag, down, move, up, read };
}

it("retains the latest whole-line movement across mouseup before the first paint, including a temporary blur", () => {
  const { view, drag, down, move, up, read } = lineGesture();
  view.dispatch({ selection: { anchor: 0, head: 4 } });
  down();
  fireEvent.blur(view.contentDOM);
  move(4, 12);
  up();
  expect(drag.dragging).toBe(false);
  expect(read()).toMatchObject([{ x: 19, y: 51, fromX: 19, fromY: 19 }]);
  drag.markSent();
  expect(read()[0]).not.toHaveProperty("fromY");
  down();
  move(12, 4);
  move(12, 0);
  up();
  expect(read()).toMatchObject([{ y: 3, fromY: 51 }]);
  drag.cancelRelease();
  expect(read()).toEqual([]);
  expect(view.state.selection.main).toMatchObject({ anchor: 12, head: 0 });
});

it("does not restart a visible drag on release, or animate a breakpoint click or cancelled drag", () => {
  const { view, drag, down, move, up, read } = lineGesture();
  down();
  move(0, 8);
  expect(drag.dragging).toBe(true);
  expect(read()[0]?.fromY).toBe(3);
  drag.markSent();
  move(0, 12);
  up();
  expect(read()[0]?.y).toBe(51);
  expect(read()[0]).not.toHaveProperty("fromY");
  down();
  fireEvent.mouseMove(document, { buttons: 1, clientY: 21 });
  expect(read()).toEqual([]);
  up();
  expect(read()).toEqual([]);
  down();
  move(12, 4);
  fireEvent.pointerCancel(document);
  expect(read()).toEqual([]);
  expect(view.state.selection.main).toMatchObject({ anchor: 12, head: 4 });
});

it("lets a long gutter motion finish, but still expires a renderer that never releases the caret", () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  disposers.push(() => vi.useRealTimers());
  const { view, drag, down, move, up, read } = lineGesture();
  down();
  move(4, 12);
  up();
  vi.advanceTimersByTime(200);
  down();
  move(12, 0);
  up();
  vi.advanceTimersByTime(1_850);
  expect(read()).toMatchObject([{ y: 3, fromY: 51 }]);
  vi.advanceTimersByTime(200);
  expect(read()).toEqual([]);
  expect(view.state.selection.main).toMatchObject({ anchor: 12, head: 0 });
  down();
  move(0, 8);
  drag.finishRelease();
  expect(drag.dragging).toBe(true);
  up();
  drag.finishRelease();
  expect(read()).toEqual([]);
  expect(view.state.selection.main).toMatchObject({ anchor: 0, head: 8 });
});

it.each([true, false])("uses current snapshot order after swaps and edits (same plugin: %s)", async (samePlugin) => {
  disposers.push(defineCaretEffectUiPoint());
  const webPageUrl = vi.fn(async () => "about:blank");
  setPluginsBackend({ ...createMemoryPluginsBackend([]), webPageUrl });
  const other = { ...probe, pluginId: samePlugin ? probe.pluginId : "second", key: "other", decl: { id: "other" } };
  project([probe, other]);
  const { view } = editor();
  const title = () => view.dom.querySelector("iframe")?.title;
  await waitFor(() => expect(title()).toBe("probe"));
  project([other, probe]);
  await waitFor(() => expect(title()).toBe("other"));
  project([probe, other]);
  await waitFor(() => expect(title()).toBe("probe"));
  project([{ ...probe, decl: { ...probe.decl, when: "!plugin.example.hidden" } }, other]);
  await waitFor(() => expect(title()).toBe("probe"));
  expect(webPageUrl).toHaveBeenLastCalledWith(probe.pluginId, "probe");
});

it("switches or suspends the active page without reconfiguring editor contributions", async () => {
  const when = "plugin.example.showing";
  const other = "plugin.example.fallback";
  disposers.push(
    () => setContext(when, false),
    () => setContext(other, false),
    defineCaretEffectUiPoint(),
  );
  setPluginsBackend({ ...createMemoryPluginsBackend([]), webPageUrl: async () => "about:blank" });
  setContext(when, true);
  setContext(other, true);
  project([
    { ...probe, decl: { ...probe.decl, when } },
    { ...probe, pluginId: "second", decl: { ...probe.decl, when: other } },
  ]);
  const panes = [editor(), editor()];
  const active = () => panes.map(({ view }) => view.dom.querySelector("iframe")?.dataset.pluginWebview);
  const registryChanges = vi.fn();
  disposers.push(
    useEditorRegistry.subscribe((state, previous) => {
      if (state.contributions !== previous.contributions) {
        registryChanges();
      }
    }),
  );
  await waitFor(() => expect(active()).toEqual(["example", "example"]));
  setContext(when, false);
  await waitFor(() => expect(active()).toEqual(["second", "second"]));
  setContext(other, false);
  await waitFor(() => expect(active()).toEqual([undefined, undefined]));
  setContext(when, true);
  await waitFor(() => expect(active()).toEqual(["example", "example"]));
  expect(registryChanges).not.toHaveBeenCalled();
  project([]);
  expect(contribution()).toBeUndefined();
  expect(active()).toEqual([undefined, undefined]);
});

it("installs only the first eligible effect and removes the contribution in Restricted Mode", async () => {
  const previous = useProject.getState();
  const when = "plugin.example.showing";
  disposers.push(
    () => useProject.setState(previous, true),
    () => setContext(when, false),
    defineCaretEffectUiPoint(),
  );
  const webPageUrl = vi.fn(async () => "about:blank");
  setPluginsBackend({ ...createMemoryPluginsBackend([]), webPageUrl });
  expect(contribution()).toBeUndefined();
  setContext(when, false);
  project([
    { ...probe, decl: { ...probe.decl, when } },
    { ...probe, pluginId: "second" },
  ]);
  editor();
  expect(webPageUrl).toHaveBeenLastCalledWith("second", "probe");
  setContext(when, true);
  await Promise.resolve();
  editor();
  expect(webPageUrl).toHaveBeenLastCalledWith("example", "probe");
  useProject.setState({ project: { trusted: false } as NonNullable<typeof previous.project> });
  expect(contribution()).toBeUndefined();
  useProject.setState({ project: null });
  expect(contribution()).toBeDefined();
  project([]);
  expect(contribution()).toBeUndefined();
});

it("updates an open caret page on package replacement and ignores stale lookups", async () => {
  const { plugins } = usePlugins.getState();
  disposers.push(() => usePlugins.setState({ plugins }), defineCaretEffectUiPoint());
  const install = (version: string) => {
    usePlugins.setState({ plugins: [{ id: probe.pluginId, version } as PluginInfo] });
    project([probe]);
  };
  const webPageUrl = vi.fn(async () => "/v1/index.html");
  setPluginsBackend({ ...createMemoryPluginsBackend([]), webPageUrl });
  install("1.0.0");
  const { view } = editor();
  const src = () => view.dom.querySelector("iframe")?.getAttribute("src");
  await waitFor(() => expect(src()).toBe("/v1/index.html?openidea=caret"));
  const initial = view.dom.querySelector("iframe")!.contentWindow;
  install("1.0.0");
  await waitFor(() => expect(webPageUrl).toHaveBeenCalledTimes(2));
  expect(view.dom.querySelector("iframe")!.contentWindow).toBe(initial);

  let finish!: (url: string) => void;
  const pending = new Promise<string>((resolve) => {
    finish = resolve;
  });
  webPageUrl.mockReturnValueOnce(pending);
  install("1.1.0");
  webPageUrl.mockResolvedValue("/v3/index.html");
  install("1.2.0");
  await waitFor(() => expect(src()).toBe("/v3/index.html?openidea=caret"));
  expect(view.dom.querySelector("iframe")!.contentWindow).not.toBe(initial);
  finish("/v2/index.html");
  await pending;
  await Promise.resolve();
  expect(src()).toBe("/v3/index.html?openidea=caret");
  webPageUrl.mockRejectedValueOnce(new Error("disabled"));
  install("1.2.0");
  await waitFor(() => expect(view.dom.querySelector("iframe")).toBeNull());
});

it("applies only the owner's declared controls to the same caret frame, with validated defaults", async () => {
  const previous = useProject.getState();
  const ui = usePlugins.getState().ui;
  disposers.push(
    () => useProject.setState(previous, true),
    () => usePlugins.setState({ ui }),
    defineCaretEffectUiPoint(),
  );
  const color = { key: "ink", type: "string", presentation: "color", default: "#AAbbCC" };
  const controls = [
    color,
    { key: "mode", type: "string", options: ["soft", "sharp"], default: "soft" },
    { key: "enabled", type: "boolean", default: true },
    { key: "strength", type: "number", presentation: "slider", minimum: 0, maximum: 1, default: 0.5 },
    { key: "delay", type: "integer", minimum: 1, maximum: 100, default: 50 },
    { key: "label", type: "string", default: "private" },
    { key: "items", type: "array", default: [] },
  ];
  const settings = (pluginId: string, properties: unknown[]) => ({
    pluginId,
    point: "settings",
    key: "settings",
    decl: { properties },
  });
  usePlugins.setState({
    ui: [settings("other", [{ ...color, key: "foreign" }]), settings("example", controls)],
  });
  const change = (values: Record<string, unknown>) =>
    useProject.setState({
      settings: { plugins: { example: { ...values, label: "#112233", extra: "#445566", items: ["private"] } } },
    });
  change({ ink: "invalid" });
  setPluginsBackend({ ...createMemoryPluginsBackend([]), webPageUrl: async () => "about:blank" });
  project([probe]);
  const { view } = editor();
  const frame = await waitFor(() => {
    const node = view.dom.querySelector("iframe");
    expect(node).not.toBeNull();
    return node!;
  });
  const send = vi.spyOn(frame.contentWindow!, "postMessage");
  fireEvent.load(frame);
  const port: MessagePort = send.mock.calls.find(([msg]) => msg?.caret === true)?.at(2)?.[0];
  disposers.push(() => port.close());
  const colors = () => {
    const vars = send.mock.calls.at(-1)?.[0]?.theme.vars;
    return Object.fromEntries(Object.entries(vars).filter(([key]) => key.startsWith("--openidea-plugin-color-")));
  };
  const values = () => send.mock.calls.at(-1)?.[0]?.caretSettings;
  const defaults = { ink: "#AAbbCC", mode: "soft", enabled: true, strength: 0.5, delay: 50 };
  expect(send.mock.calls.find(([msg]) => msg?.caret === true)?.[0]?.caretSettings).toEqual(defaults);
  expect(values()).toEqual(defaults);
  expect(colors()).toEqual({ "--openidea-plugin-color-ink": "#AAbbCC" });
  const custom = { ink: "#01ab23", mode: "sharp", enabled: false, strength: 0, delay: 25 };
  change(custom);
  expect(values()).toEqual(custom);
  expect(colors()).toEqual({ "--openidea-plugin-color-ink": "#01ab23" });
  change({ ink: "#aabbcc; background: red", mode: "unknown", enabled: "false", strength: 1.1, delay: 2.5 });
  expect(values()).toEqual(defaults);
  expect(colors()).toEqual({ "--openidea-plugin-color-ink": "#AAbbCC" });
  change({ strength: Number.NaN, delay: -1 });
  expect(values()).toEqual(defaults);
  change({});
  expect(values()).toEqual(defaults);
  expect(view.dom.querySelector("iframe")).toBe(frame);
});

async function connectedEditor() {
  disposers.push(defineCaretEffectUiPoint());
  setPluginsBackend({ ...createMemoryPluginsBackend([]), webPageUrl: async () => "about:blank" });
  project([probe]);
  const { view, layer } = editor();
  const frame = await waitFor(() => {
    const node = view.dom.querySelector("iframe");
    expect(node).not.toBeNull();
    return node!;
  });
  expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
  expect(frame.hasAttribute("inert")).toBe(true);
  const load = async () => {
    const receive = vi.spyOn(frame.contentWindow!, "postMessage");
    fireEvent.load(frame);
    const call = receive.mock.calls.find(([message]) => message?.caret === true);
    receive.mockRestore();
    const port: MessagePort = call?.at(2)?.[0];
    disposers.push(() => port.close());
    let sequence = 0;
    let snapshot: ReturnType<typeof measureCarets>["snapshot"] | undefined;
    port.onmessage = ({ data }) => {
      sequence = data.sequence;
      snapshot = data.snapshot;
    };
    await waitFor(() => expect(sequence).toBeGreaterThan(0));
    return {
      version: () => sequence,
      snapshot: () => snapshot,
      reply: (ready: boolean) => port.postMessage({ sequence, ready }),
    };
  };
  const native = () => expect(layer.className).toBe("cm-cursorLayer");
  return { view, layer, frame, load, native };
}

it("ignores a late gutter release during a reverse drag and keeps the final selection at rest", async () => {
  const { view, frame, load, native } = await connectedEditor();
  const renderer = await load();
  renderer.reply(true);
  await waitFor(() => expect(frame.hasAttribute("data-active")).toBe(true));
  const gutter = view.scrollDOM.appendChild(document.createElement("div"));
  gutter.className = "cm-lineNumbers";
  const drag = (anchor: number, head: number) => {
    fireEvent.mouseDown(gutter, { button: 0, buttons: 1 });
    view.dispatch({ selection: { anchor, head }, userEvent: "select.pointer" });
    fireEvent.mouseUp(document, { button: 0 });
  };
  drag(0, 4);
  await waitFor(() => expect(renderer.snapshot()?.carets[0]).toMatchObject({ fromY: 3, y: 19 }));
  const first = renderer.version();
  drag(4, 0);
  // Let the reverse movement reach the queue before the first reply arrives.
  await new Promise<void>((resolve) => view.requestMeasure({ read: () => undefined, write: () => resolve() }));
  expect(renderer.version()).toBe(first);
  renderer.reply(false);
  await waitFor(() => expect(renderer.snapshot()?.carets[0]).toMatchObject({ fromY: 19, y: 3 }));
  renderer.reply(true);
  await waitFor(() => expect(frame.hasAttribute("data-active")).toBe(true));
  renderer.reply(false);
  await waitFor(() => expect(renderer.snapshot()?.carets).toEqual([]), { timeout: 1_000 });
  native();
  expect(view.state.selection.main).toMatchObject({ anchor: 4, head: 0 });
});

it("binds readiness to the loaded document and restores the native layer on IME, scroll and teardown", async () => {
  const { view, layer, frame, load, native } = await connectedEditor();
  const first = await load();
  native();
  first.reply(true);
  await waitFor(() => expect(frame.hasAttribute("data-active")).toBe(true));
  expect(layer.className).not.toBe("cm-cursorLayer");
  const second = await load();
  native();
  first.reply(true);
  second.reply(false);
  native();
  second.reply(true);
  await waitFor(() => expect(frame.hasAttribute("data-active")).toBe(true));
  const marker = layer.querySelector<HTMLElement>(".cm-cursor")!;
  vi.mocked(marker.getBoundingClientRect).mockReturnValueOnce(new DOMRect());
  const before = second.version();
  view.dispatch({ selection: { anchor: 6 } });
  await waitFor(() => expect(second.snapshot()?.carets[0]).toMatchObject({ x: 33, y: 19 }));
  // The unmeasurable pass must not send an empty snapshot between the two positions.
  expect(second.version()).toBe(before + 1);
  second.reply(true);
  await waitFor(() => expect(frame.hasAttribute("data-active")).toBe(true));
  const version = second.version();
  view.dispatch({ selection: { anchor: 2 } });
  await waitFor(() => expect(second.version()).toBeGreaterThan(version));
  // No reply for the new position: a stalled renderer cannot keep the layer hidden.
  await waitFor(native);
  second.reply(true);
  await waitFor(() => expect(frame.hasAttribute("data-active")).toBe(true));
  fireEvent.compositionStart(view.contentDOM);
  native();
  fireEvent.compositionUpdate(view.contentDOM, { data: "ni hao" });
  await waitFor(() => expect(second.snapshot()).toMatchObject({ composing: true, carets: [] }));
  second.reply(true);
  view.dispatch({ changes: { from: 2, insert: "你好" }, selection: { anchor: 4 }, userEvent: "input.type.compose" });
  fireEvent.compositionEnd(view.contentDOM, { data: "你好" });
  await waitFor(() => expect(second.snapshot()).toMatchObject({ composing: false, carets: [{ y: 19 }] }));
  expect(JSON.stringify(second.snapshot())).not.toContain("你好");
  second.reply(true);
  await waitFor(() => expect(frame.hasAttribute("data-active")).toBe(true));
  fireEvent.scroll(view.scrollDOM);
  native();
  view.dispatch({ effects: StateEffect.reconfigure.of([]) });
  expect(frame.isConnected).toBe(false);
  native();
});

it("exposes a drawing-only bridge, replays the latest geometry and releases the caret on unsubscribe", () => {
  const script = /<script>([\s\S]*)<\/script>/.exec(frameDocument("", { dark: true, vars: {} }))![1]!;
  const handlers = new Map<string, (event: unknown) => void>();
  const frame = { parent: {}, addEventListener: handlers.set.bind(handlers), openidea: undefined as unknown };
  new Function("window", "document", "location", script)(
    frame,
    { documentElement: document.createElement("html") },
    {
      search: "?openidea=caret",
    },
  );
  const api = frame.openidea as {
    caret: { settings: Record<string, unknown>; render(fn: (value: unknown) => boolean): () => void };
    onThemeChange(fn: () => void): void;
  };
  expect(api).not.toHaveProperty("document");
  expect(api).not.toHaveProperty("editor");
  expect(api.caret.settings).toEqual({});
  const refreshed = vi.fn();
  api.onThemeChange(() => refreshed(api.caret.settings));
  const update = {
    data: { tag: FRAME_TAG, theme: { dark: true, vars: {} }, caretSettings: { speed: 1.5, glow: false } },
  };
  handlers.get("message")!({ ...update, source: {} });
  expect(refreshed).not.toHaveBeenCalled();
  handlers.get("message")!({ ...update, source: frame.parent });
  const initial = api.caret.settings;
  expect(refreshed).toHaveBeenLastCalledWith({ speed: 1.5, glow: false });
  expect(Object.isFrozen(initial)).toBe(true);
  handlers.get("message")!({ source: frame.parent, data: { ...update.data, caretSettings: { speed: 2 } } });
  expect(refreshed).toHaveBeenLastCalledWith({ speed: 2 });
  expect(initial).toEqual({ speed: 1.5, glow: false });
  const port = { postMessage: vi.fn(), close: vi.fn(), onmessage: null as null | ((e: unknown) => void) };
  const message = { data: { tag: FRAME_TAG, caret: true }, ports: [port] };
  handlers.get("message")!({ ...message, source: {} });
  expect(port.onmessage).toBeNull();
  handlers.get("message")!({ ...message, source: frame.parent });
  const snapshot = { carets: [{ x: 1, y: 2 }] };
  port.onmessage!({ data: { sequence: 7, snapshot } });
  expect(port.postMessage).toHaveBeenLastCalledWith({ sequence: 7, ready: false });
  const draw = vi.fn(() => true);
  const off = api.caret.render(draw);
  expect(draw).toHaveBeenCalledWith(snapshot);
  expect(Object.isFrozen(snapshot.carets[0])).toBe(true);
  expect(port.postMessage).toHaveBeenLastCalledWith({ sequence: 7, ready: true });
  off();
  expect(port.postMessage).toHaveBeenLastCalledWith({ sequence: 7, ready: false });
  vi.spyOn(console, "error").mockImplementation(() => {});
  api.caret.render(() => {
    throw new Error("failed to draw");
  });
  expect(port.postMessage).toHaveBeenLastCalledWith({ sequence: 7, ready: false });
  handlers.get("pagehide")!({});
  expect(port.postMessage).toHaveBeenLastCalledWith(null);
  expect(port.close).toHaveBeenCalled();
});
